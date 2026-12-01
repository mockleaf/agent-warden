import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentProvider, SessionDailyBucket, SessionSummary } from '../../shared/types.js';
import { getAgentCatalogItem } from '../../shared/agentCatalog.js';
import { FileScanHelper } from './FileScanHelper.js';
import { PricingCalculator } from './PricingCalculator.js';
import { SessionRiskTracker } from './SessionRiskTracker.js';

export interface SqliteDbSource {
  provider: AgentProvider;
  dbPath: string;
}

interface SqliteSessionBatchAccumulator {
  row: Record<string, unknown>;
  createdMs: number;
  updatedMs: number;
  startedAt: string;
  updatedAt: string;
  projectPath: string;
  model: string;
  turnCount: number;
  firstUserPrompt: string;
  uncachedInput: number;
  cachedInput: number;
  outputTokens: number;
  reasoningTokens: number;
  peakContextTokens: number;
  totalCostUsd: number;
  totalSavedUsd: number;
  bucketMap: Map<string, SessionDailyBucket>;
  riskTracker: SessionRiskTracker;
  childTrackers: Map<string, SessionRiskTracker>;
}

/**
 * 基于 Node 内置零外部依赖 node:sqlite 的只读会话解析器：
 * 支持 OpenCode (v1 / v2)、ZCode 与 Hermes 的本地 SQLite 数据库分批流式全量账单与高危工具调用审计，
 * 并自动归并 OpenCode parent_id 子代理会话的 Token 花费与风险记录。
 */
export class SqliteSessionParser {
  private static readonly SESSION_BATCH_SIZE = 500;
  private static readonly DETAIL_PAGE_SIZE = 10_000;
  private readonly homeDir: string;

  constructor(homeDir = os.homedir()) {
    this.homeDir = homeDir;
  }

  /**
   * 发现本机指定工具的 SQLite 会话数据库路径（支持隔离 homeDir 与多平台标准数据目录）
   */
  public listDatabaseSources(provider: 'opencode' | 'zcode' | 'hermes'): SqliteDbSource[] {
    const candidates: string[] = [];
    const isDefaultHome = this.homeDir === os.homedir();
    if (provider === 'opencode') {
      const xdgData = process.env.XDG_DATA_HOME?.trim() || path.join(this.homeDir, '.local', 'share');
      candidates.push(path.join(xdgData, 'opencode', 'opencode.db'));
      candidates.push(path.join(xdgData, 'opencode2', 'opencode.db'));
      if (process.platform === 'win32') {
        const localApp = (isDefaultHome ? process.env.LOCALAPPDATA?.trim() : undefined) || path.join(this.homeDir, 'AppData', 'Local');
        const roamApp = (isDefaultHome ? process.env.APPDATA?.trim() : undefined) || path.join(this.homeDir, 'AppData', 'Roaming');
        candidates.push(path.join(localApp, 'opencode', 'opencode.db'));
        candidates.push(path.join(roamApp, 'opencode', 'opencode.db'));
      }
    } else if (provider === 'zcode') {
      const zcodeHome = (isDefaultHome ? process.env.ZCODE_HOME?.trim() : undefined) || path.join(this.homeDir, '.zcode');
      candidates.push(path.join(zcodeHome, 'cli', 'db', 'db.sqlite'));
    } else if (provider === 'hermes') {
      const hermesHome = (isDefaultHome ? process.env.HERMES_HOME?.trim() : undefined) || path.join(this.homeDir, '.hermes');
      candidates.push(path.join(hermesHome, 'state.db'));
    }

    const seen = new Set<string>();
    const results: SqliteDbSource[] = [];
    for (const dbPath of candidates) {
      const resolved = path.resolve(dbPath);
      if (seen.has(resolved) || !fs.existsSync(resolved)) continue;
      try {
        if (fs.statSync(resolved).isFile()) {
          seen.add(resolved);
          results.push({ provider, dbPath: resolved });
        }
      } catch {
        // 忽略不可读文件
      }
    }
    return results;
  }

  /**
   * 计算 SQLite 数据库及其预写日志 (-wal / -shm) 的联合修改时间签名
   */
  public static getDatabaseMtimeSignature(dbPath: string): number {
    return SqliteSessionParser.getDatabaseCacheSignature(dbPath).mtimeMs;
  }

  /**
   * 计算 SQLite 数据库及伴随 -wal / -shm 文件的 mtimeMs + 字节大小联合缓存签名，消除同毫秒内追加写入命中陈旧缓存
   */
  public static getDatabaseCacheSignature(dbPath: string): { signature: string; mtimeMs: number } {
    let maxMtime = 0;
    const parts: string[] = [];
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        const st = fs.statSync(p, { throwIfNoEntry: false });
        if (st) {
          if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
          parts.push(`${st.mtimeMs}:${st.size}`);
        } else {
          parts.push('none');
        }
      } catch {
        parts.push('err');
      }
    }
    return { signature: `sqlite:${parts.join('|')}`, mtimeMs: maxMtime };
  }

  /**
   * 只读解析单个 SQLite 会话数据库并返回标准化会话摘要列表（包裹在同一只读事务快照中）
   */
  public parseDatabase(source: SqliteDbSource, loopThreshold: number): SessionSummary[] {
    let db: DatabaseSync | null = null;
    let inTx = false;
    try {
      db = new DatabaseSync(source.dbPath, { readOnly: true });
      db.exec('PRAGMA query_only = ON;');
      db.exec('PRAGMA busy_timeout = 300;');
      db.exec('BEGIN;');
      inTx = true;

      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: string }>)
          .map((r) => r.name || '')
          .filter(Boolean)
      );

      if (source.provider === 'hermes') {
        return this.parseHermesTables(db, tables, loopThreshold);
      }
      return this.parseOpenCodeLikeTables(db, tables, source.provider, loopThreshold);
    } catch {
      return [];
    } finally {
      if (db && inTx) {
        try {
          db.exec('COMMIT;');
        } catch {
          // 忽略只读事务结束异常
        }
      }
      try {
        db?.close();
      } catch {
        // 忽略关闭异常
      }
    }
  }

  /**
   * 解析 OpenCode / OpenCode 2 / ZCode 共用的 session + message + part 表结构（含 parent_id 子代理会话归并）
   */
  private parseOpenCodeLikeTables(
    db: DatabaseSync,
    tables: Set<string>,
    provider: AgentProvider,
    loopThreshold: number
  ): SessionSummary[] {
    const sessionTable = tables.has('session_v2') ? 'session_v2' : tables.has('session') ? 'session' : '';
    if (!sessionTable) {
      return [];
    }

    const sessionCols = this.getTableColumns(db, sessionTable);
    if (!sessionCols.has('id')) {
      return [];
    }

    const selectCols = [
      'id',
      sessionCols.has('parent_id') ? 'parent_id' : "NULL AS parent_id",
      sessionCols.has('title') ? 'title' : "'' AS title",
      sessionCols.has('directory') ? 'directory' : "'' AS directory",
      sessionCols.has('model') ? 'model' : "'' AS model",
      sessionCols.has('time_created') ? 'time_created' : '0 AS time_created',
      sessionCols.has('time_updated') ? 'time_updated' : '0 AS time_updated',
      sessionCols.has('tokens_input') ? 'tokens_input' : '0 AS tokens_input',
      sessionCols.has('tokens_output') ? 'tokens_output' : '0 AS tokens_output',
      sessionCols.has('tokens_reasoning') ? 'tokens_reasoning' : '0 AS tokens_reasoning',
      sessionCols.has('tokens_cache_read') ? 'tokens_cache_read' : '0 AS tokens_cache_read',
      sessionCols.has('tokens_cache_write') ? 'tokens_cache_write' : '0 AS tokens_cache_write',
    ];

    // 预构建 parent_id 派生映射，使子代理会话的 message 与 part 全部准确归入顶层主会话（孤立子会话则保留为顶层入口）
    const descendantsByRoot = new Map<string, Array<Record<string, unknown>>>();
    if (sessionCols.has('parent_id')) {
      const allIdRows = db.prepare(`SELECT id, parent_id FROM ${sessionTable}`).all() as Array<{
        id?: unknown;
        parent_id?: unknown;
      }>;
      const existingIds = new Set<string>();
      const parentOf = new Map<string, string>();
      for (const r of allIdRows) {
        const id = typeof r.id === 'string' ? r.id : '';
        if (!id) continue;
        existingIds.add(id);
        const pid = typeof r.parent_id === 'string' && r.parent_id.trim() ? r.parent_id.trim() : '';
        if (pid && pid !== id) {
          parentOf.set(id, pid);
        }
      }
      if (parentOf.size > 0) {
        const resolveRoot = (childId: string): string | null => {
          let cur = childId;
          const seen = new Set<string>([cur]);
          while (parentOf.has(cur)) {
            const next = parentOf.get(cur)!;
            if (!existingIds.has(next) || seen.has(next)) {
              break;
            }
            seen.add(next);
            cur = next;
          }
          return cur !== childId ? cur : null;
        };

        const childStmt = db.prepare(
          `SELECT ${selectCols.join(', ')} FROM ${sessionTable} WHERE parent_id IS NOT NULL AND parent_id != ''`
        );
        const childRows = childStmt.all() as Array<Record<string, unknown>>;
        for (const cRow of childRows) {
          const cid = typeof cRow.id === 'string' ? cRow.id : '';
          if (!cid) continue;
          const rootId = resolveRoot(cid);
          if (rootId) {
            const list = descendantsByRoot.get(rootId) ?? [];
            list.push(cRow);
            descendantsByRoot.set(rootId, list);
          }
        }
      }
    }

    const whereRoot = sessionCols.has('parent_id')
      ? `WHERE parent_id IS NULL OR parent_id = '' OR parent_id = id OR parent_id NOT IN (SELECT id FROM ${sessionTable})`
      : '';
    const orderClause = sessionCols.has('time_updated')
      ? 'ORDER BY time_updated DESC, id DESC'
      : sessionCols.has('time_created')
        ? 'ORDER BY time_created DESC, id DESC'
        : 'ORDER BY id DESC';

    const sessionStmt = db.prepare(
      `SELECT ${selectCols.join(', ')} FROM ${sessionTable} ${whereRoot} ${orderClause} LIMIT ${SqliteSessionParser.SESSION_BATCH_SIZE} OFFSET ?`
    );

    const msgTable = tables.has('session_message') ? 'session_message' : tables.has('message') ? 'message' : '';
    const msgCols = msgTable ? this.getTableColumns(db, msgTable) : new Set<string>();
    const canQueryMsgs = Boolean(msgTable && msgCols.has('session_id') && msgCols.has('data'));

    const partCols = tables.has('part') ? this.getTableColumns(db, 'part') : new Set<string>();
    const canQueryParts = Boolean(tables.has('part') && partCols.has('session_id') && partCols.has('data'));

    const label = getAgentCatalogItem(provider).label;
    const summaries: SessionSummary[] = [];
    const seenSessionIds = new Set<string>();

    for (let sessionOffset = 0; ; sessionOffset += SqliteSessionParser.SESSION_BATCH_SIZE) {
      const sessionRows = sessionStmt.all(sessionOffset) as Array<Record<string, unknown>>;
      if (sessionRows.length === 0) {
        break;
      }

      const accMap = new Map<string, SqliteSessionBatchAccumulator>();
      const sessionOwnerMap = new Map<string, SqliteSessionBatchAccumulator>();
      const childRowLookup = new Map<string, Record<string, unknown>>();
      const orderedIds: string[] = [];
      const querySessionIds: string[] = [];

      for (const row of sessionRows) {
        const sid = typeof row.id === 'string' ? row.id : '';
        if (!sid || seenSessionIds.has(sid) || accMap.has(sid)) continue;
        seenSessionIds.add(sid);
        const createdMs = FileScanHelper.normalizeEpochMs(row.time_created) || Date.now();
        let updatedMs = FileScanHelper.normalizeEpochMs(row.time_updated) || createdMs;

        const descendants = descendantsByRoot.get(sid) ?? [];
        for (const dRow of descendants) {
          const dUpdated = FileScanHelper.normalizeEpochMs(dRow.time_updated);
          if (dUpdated > updatedMs) updatedMs = dUpdated;
        }

        const acc: SqliteSessionBatchAccumulator = {
          row,
          createdMs,
          updatedMs,
          startedAt: new Date(createdMs).toISOString(),
          updatedAt: new Date(updatedMs).toISOString(),
          projectPath: typeof row.directory === 'string' && row.directory.trim() ? row.directory.trim() : 'unknown',
          model: SqliteSessionParser.extractModelName(row.model) || (provider === 'zcode' ? 'glm-4.5' : 'claude-sonnet-4'),
          turnCount: 0,
          firstUserPrompt: '',
          uncachedInput: 0,
          cachedInput: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          peakContextTokens: 0,
          totalCostUsd: 0,
          totalSavedUsd: 0,
          bucketMap: new Map<string, SessionDailyBucket>(),
          riskTracker: new SessionRiskTracker(sid, provider, loopThreshold),
          childTrackers: new Map<string, SessionRiskTracker>(),
        };

        orderedIds.push(sid);
        querySessionIds.push(sid);
        accMap.set(sid, acc);
        sessionOwnerMap.set(sid, acc);

        for (const dRow of descendants) {
          const cid = typeof dRow.id === 'string' ? dRow.id : '';
          if (!cid || sessionOwnerMap.has(cid)) continue;
          seenSessionIds.add(cid);
          querySessionIds.push(cid);
          sessionOwnerMap.set(cid, acc);
          childRowLookup.set(cid, dRow);
          acc.childTrackers.set(cid, new SessionRiskTracker(sid, provider, loopThreshold, 100, cid));
        }
      }

      const sessionHasMsgTokens = new Set<string>();

      // 按最多 500 个会话 ID 一片查询 message 与 part，防止挂载超多子代理时超出 SQLite 参数绑定上限
      for (let qIdx = 0; qIdx < querySessionIds.length; qIdx += 500) {
        const idChunk = querySessionIds.slice(qIdx, qIdx + 500);
        const placeholders = idChunk.map(() => '?').join(',');

        if (canQueryMsgs) {
          const timeCol = msgCols.has('time_created') ? 'time_created' : '0 AS time_created';
          const idTie = msgCols.has('id') ? ', id ASC' : '';
          const orderMsg = msgCols.has('time_created')
            ? `ORDER BY time_created ASC${idTie}`
            : msgCols.has('id')
              ? 'ORDER BY id ASC'
              : '';
          const msgStmt = db.prepare(
            `SELECT session_id, ${timeCol}, data FROM ${msgTable} WHERE session_id IN (${placeholders}) ${orderMsg} LIMIT ${SqliteSessionParser.DETAIL_PAGE_SIZE} OFFSET ?`
          );

          for (let msgOffset = 0; ; msgOffset += SqliteSessionParser.DETAIL_PAGE_SIZE) {
            const rawMsgs = msgStmt.all(...idChunk, msgOffset) as Array<Record<string, unknown>>;
            if (rawMsgs.length === 0) break;

            for (const m of rawMsgs) {
              const sid = typeof m.session_id === 'string' ? m.session_id : '';
              const acc = sid ? sessionOwnerMap.get(sid) : undefined;
              if (!acc) continue;
              const isChild = !accMap.has(sid);
              const data = SqliteSessionParser.safeJsonObject(m.data);
              if (!data) continue;

              const role = typeof data.role === 'string' ? data.role : '';
              if (role === 'user') {
                if (!isChild) {
                  acc.turnCount += 1;
                  if (!acc.firstUserPrompt && typeof data.content === 'string') {
                    acc.firstUserPrompt = data.content;
                  }
                }
                continue;
              }

              const msgModel = SqliteSessionParser.extractModelName(data.modelID ?? data.modelId ?? data.model);
              const stepModel = msgModel || SqliteSessionParser.extractModelName(childRowLookup.get(sid)?.model) || acc.model;
              if (msgModel && !isChild) acc.model = msgModel;

              const pathObj = SqliteSessionParser.safeJsonObject(data.path);
              if (acc.projectPath === 'unknown' && typeof pathObj?.cwd === 'string' && pathObj.cwd) {
                acc.projectPath = pathObj.cwd;
              }

              const tokensObj = SqliteSessionParser.safeJsonObject(data.tokens);
              if (tokensObj) {
                const cacheObj = SqliteSessionParser.safeJsonObject(tokensObj.cache);
                const inp = Math.max(0, Number(tokensObj.input || 0));
                const cacheWrite = Math.max(0, Number(cacheObj?.write || 0));
                const cacheRead = Math.max(0, Number(cacheObj?.read || 0));
                const out = Math.max(0, Number(tokensObj.output || 0));
                const reas = Math.max(0, Number(tokensObj.reasoning || 0));

                const stepUncached = inp + cacheWrite;
                const stepOut = out + reas;
                const stepTotal = stepUncached + cacheRead + stepOut;
                if (stepTotal <= 0) continue;

                sessionHasMsgTokens.add(sid);
                acc.uncachedInput += stepUncached;
                acc.cachedInput += cacheRead;
                acc.outputTokens += stepOut;
                acc.reasoningTokens += reas;
                acc.peakContextTokens = Math.max(acc.peakContextTokens, stepUncached + cacheRead);

                const stepCost = PricingCalculator.calculateRawCost(stepModel, stepUncached, cacheRead, stepOut);
                acc.totalCostUsd += stepCost.estimatedCostUsd;
                acc.totalSavedUsd += stepCost.cacheSavedUsd;

                const timeMs = FileScanHelper.normalizeEpochMs(m.time_created);
                const msgIso = new Date(timeMs || acc.updatedMs).toISOString();
                FileScanHelper.appendDailyBucket(
                  acc.bucketMap,
                  msgIso,
                  stepTotal,
                  stepCost.estimatedCostUsd,
                  stepCost.cacheSavedUsd
                );
              }
            }

            if (rawMsgs.length < SqliteSessionParser.DETAIL_PAGE_SIZE) break;
          }
        }

        if (canQueryParts) {
          const timeCol = partCols.has('time_created') ? 'time_created' : '0 AS time_created';
          const idTie = partCols.has('id') ? ', id ASC' : '';
          const orderPart = partCols.has('time_created')
            ? `ORDER BY time_created ASC${idTie}`
            : partCols.has('id')
              ? 'ORDER BY id ASC'
              : '';
          const partStmt = db.prepare(
            `SELECT session_id, ${timeCol}, data FROM part WHERE session_id IN (${placeholders}) AND data LIKE '%"tool"%' ${orderPart} LIMIT ${SqliteSessionParser.DETAIL_PAGE_SIZE} OFFSET ?`
          );

          for (let partOffset = 0; ; partOffset += SqliteSessionParser.DETAIL_PAGE_SIZE) {
            const rawParts = partStmt.all(...idChunk, partOffset) as Array<Record<string, unknown>>;
            if (rawParts.length === 0) break;

            for (const p of rawParts) {
              const sid = typeof p.session_id === 'string' ? p.session_id : '';
              const acc = sid ? sessionOwnerMap.get(sid) : undefined;
              if (!acc) continue;
              const parsed = SqliteSessionParser.safeJsonObject(p.data);
              if (!parsed || parsed.type !== 'tool') continue;
              const toolName = typeof parsed.tool === 'string' ? parsed.tool : 'tool';
              const stateObj = SqliteSessionParser.safeJsonObject(parsed.state);
              const inputVal = stateObj?.input ?? parsed.input ?? {};
              const rawInput = typeof inputVal === 'string' ? inputVal : JSON.stringify(inputVal);
              const tsIso = new Date(FileScanHelper.normalizeEpochMs(p.time_created) || acc.updatedMs).toISOString();
              const targetTracker = acc.childTrackers.get(sid) ?? acc.riskTracker;
              targetTracker.consume(toolName, rawInput, tsIso);
            }

            if (rawParts.length < SqliteSessionParser.DETAIL_PAGE_SIZE) break;
          }
        }
      }

      const applySessionColumnFallback = (acc: SqliteSessionBatchAccumulator, sRow: Record<string, unknown>) => {
        const colIn = Math.max(0, Number(sRow.tokens_input || 0));
        const colCacheWrite = Math.max(0, Number(sRow.tokens_cache_write || 0));
        const colCacheRead = Math.max(0, Number(sRow.tokens_cache_read || 0));
        const colOut = Math.max(0, Number(sRow.tokens_output || 0));
        const colReas = Math.max(0, Number(sRow.tokens_reasoning || 0));
        const dUnc = colIn + colCacheWrite;
        const dOut = colOut + colReas;
        if (dUnc + colCacheRead + dOut <= 0) return;

        acc.uncachedInput += dUnc;
        acc.cachedInput += colCacheRead;
        acc.outputTokens += dOut;
        acc.reasoningTokens += colReas;
        const rowModel = SqliteSessionParser.extractModelName(sRow.model) || acc.model;
        const cost = PricingCalculator.calculateRawCost(rowModel, dUnc, colCacheRead, dOut);
        acc.totalCostUsd += cost.estimatedCostUsd;
        acc.totalSavedUsd += cost.cacheSavedUsd;
        const rowUpdatedMs = FileScanHelper.normalizeEpochMs(sRow.time_updated ?? sRow.time_created) || acc.updatedMs;
        FileScanHelper.appendDailyBucket(
          acc.bucketMap,
          new Date(rowUpdatedMs).toISOString(),
          dUnc + colCacheRead + dOut,
          cost.estimatedCostUsd,
          cost.cacheSavedUsd
        );
      };

      for (const sid of orderedIds) {
        const acc = accMap.get(sid);
        if (!acc) continue;

        if (!sessionHasMsgTokens.has(sid)) {
          applySessionColumnFallback(acc, acc.row);
        }
        for (const [cid, cTracker] of acc.childTrackers.entries()) {
          if (!sessionHasMsgTokens.has(cid)) {
            const cRow = childRowLookup.get(cid);
            if (cRow) applySessionColumnFallback(acc, cRow);
          }
          acc.riskTracker.mergeFrom(cTracker);
        }
        if (acc.peakContextTokens === 0 && acc.uncachedInput + acc.cachedInput > 0) {
          acc.peakContextTokens = Math.round((acc.uncachedInput + acc.cachedInput) / Math.max(1, acc.turnCount));
        }

        const totalTokens = acc.uncachedInput + acc.cachedInput + acc.outputTokens;
        if (totalTokens <= 0 && acc.riskTracker.getCallCount() === 0) continue;

        const projectName = FileScanHelper.extractProjectName(acc.projectPath);
        const rawTitle =
          typeof acc.row.title === 'string' && acc.row.title.trim() ? acc.row.title : acc.firstUserPrompt;
        const title = FileScanHelper.cleanTitle(rawTitle, `${label} · ${projectName}`);
        const finalizedRisks = acc.riskTracker.finalizeSummaryFields(projectName, sid);
        const rateInfo = PricingCalculator.getRateForModel(acc.model);

        summaries.push({
          id: sid,
          provider,
          title,
          projectPath: acc.projectPath,
          projectName,
          model: acc.model,
          startedAt: acc.startedAt,
          updatedAt: acc.updatedAt,
          isActive: Date.now() - acc.updatedMs < 15 * 60 * 1000,
          turnCount: Math.max(1, acc.turnCount),
          toolCallCount: acc.riskTracker.getCallCount(),
          inputTokens: acc.uncachedInput + acc.cachedInput,
          cachedInputTokens: acc.cachedInput,
          outputTokens: acc.outputTokens,
          reasoningTokens: acc.reasoningTokens,
          totalTokens,
          contextWindowLimit: rateInfo.contextWindow,
          peakContextTokens: acc.peakContextTokens,
          estimatedCostUsd: Number(acc.totalCostUsd.toFixed(4)),
          cacheSavedUsd: Number(acc.totalSavedUsd.toFixed(4)),
          dailyBuckets: Array.from(acc.bucketMap.values()),
          ...finalizedRisks,
        });
      }

      if (sessionRows.length < SqliteSessionParser.SESSION_BATCH_SIZE) {
        break;
      }
    }

    return summaries;
  }

  /**
   * 解析 Hermes Agent 的 state.db (分页全量扫描 sessions / conversations 及其工具调用风险)
   */
  private parseHermesTables(db: DatabaseSync, tables: Set<string>, loopThreshold: number): SessionSummary[] {
    const sessTable = tables.has('sessions') ? 'sessions' : tables.has('conversations') ? 'conversations' : '';
    if (!sessTable) return [];
    const cols = this.getTableColumns(db, sessTable);
    if (!cols.has('id')) return [];

    const hasMessagesTable = tables.has('messages');
    const msgCols = hasMessagesTable ? this.getTableColumns(db, 'messages') : new Set<string>();
    const canQueryHermesMsgs = Boolean(
      hasMessagesTable && msgCols.has('session_id') && (msgCols.has('tool_calls') || msgCols.has('content'))
    );

    const orderHermes = cols.has('updated_at')
      ? 'ORDER BY updated_at DESC, id DESC'
      : cols.has('created_at')
        ? 'ORDER BY created_at DESC, id DESC'
        : 'ORDER BY id DESC';
    const stmt = db.prepare(
      `SELECT * FROM ${sessTable} ${orderHermes} LIMIT ${SqliteSessionParser.SESSION_BATCH_SIZE} OFFSET ?`
    );
    const summaries: SessionSummary[] = [];
    const seenHermesIds = new Set<string>();

    for (let offset = 0; ; offset += SqliteSessionParser.SESSION_BATCH_SIZE) {
      const rows = stmt.all(offset) as Array<Record<string, unknown>>;
      if (rows.length === 0) break;

      const trackersBySid = new Map<string, SessionRiskTracker>();
      const batchSids: string[] = [];
      for (const row of rows) {
        const sid = String(row.id || '');
        if (!sid || seenHermesIds.has(sid)) continue;
        batchSids.push(sid);
        trackersBySid.set(sid, new SessionRiskTracker(sid, 'hermes', loopThreshold));
      }

      if (canQueryHermesMsgs && batchSids.length > 0) {
        const ph = batchSids.map(() => '?').join(',');
        const toolCol = msgCols.has('tool_calls') ? 'tool_calls' : "NULL AS tool_calls";
        const contentCol = msgCols.has('content') ? 'content' : "'' AS content";
        const tsCol = msgCols.has('created_at') ? 'created_at' : '0 AS created_at';
        const mStmt = db.prepare(`SELECT session_id, ${toolCol}, ${contentCol}, ${tsCol} FROM messages WHERE session_id IN (${ph})`);
        const mRows = mStmt.all(...batchSids) as Array<Record<string, unknown>>;
        for (const mr of mRows) {
          const mSid = String(mr.session_id || '');
          const trk = trackersBySid.get(mSid);
          if (!trk) continue;
          const mIso = new Date(FileScanHelper.normalizeEpochMs(mr.created_at) || Date.now()).toISOString();
          if (typeof mr.tool_calls === 'string' && mr.tool_calls.trim().startsWith('[')) {
            try {
              const tcArr = JSON.parse(mr.tool_calls) as Array<Record<string, unknown>>;
              for (const tc of tcArr) {
                const fn = tc?.function && typeof tc.function === 'object' ? (tc.function as Record<string, unknown>) : tc;
                const tName = typeof fn?.name === 'string' ? fn.name : 'tool';
                const tArgs = fn?.arguments ?? fn?.input ?? {};
                trk.consume(tName, typeof tArgs === 'string' ? tArgs : JSON.stringify(tArgs), mIso);
              }
            } catch {
              // 忽略非标准 JSON
            }
          }
        }
      }

      for (const row of rows) {
        const sid = String(row.id || '');
        if (!sid || seenHermesIds.has(sid)) continue;
        seenHermesIds.add(sid);

        const rawIn = Math.max(0, Number(row.input_tokens ?? row.prompt_tokens ?? 0));
        const cached = Math.max(0, Number(row.cache_read_tokens ?? row.cached_tokens ?? 0));
        const cacheWrite = Math.max(0, Number(row.cache_write_tokens ?? row.cache_creation_tokens ?? 0));
        const isOpenAiPrompt = row.input_tokens === undefined && row.prompt_tokens !== undefined && rawIn >= cached;
        const uncached = isOpenAiPrompt ? rawIn - cached : rawIn + cacheWrite;
        const reas = Math.max(0, Number(row.reasoning_tokens ?? 0));
        const out = Math.max(0, Number(row.output_tokens ?? row.completion_tokens ?? 0)) + reas;
        const total = uncached + cached + out;
        const tracker = trackersBySid.get(sid)!;
        if (total <= 0 && tracker.getCallCount() === 0) continue;

        const model = typeof row.model === 'string' && row.model ? row.model : 'claude-sonnet-4';
        const projectPath = typeof row.cwd === 'string' && row.cwd ? row.cwd : 'unknown';
        const projectName = FileScanHelper.extractProjectName(projectPath);
        const updatedMs =
          FileScanHelper.normalizeEpochMs(row.updated_at ?? row.last_active ?? row.created_at) || Date.now();
        const updatedAt = new Date(updatedMs).toISOString();
        const cost = PricingCalculator.calculateCost(model, uncached, cached, out);
        const dayKey = FileScanHelper.toLocalDateKey(updatedAt);
        const title = FileScanHelper.cleanTitle(
          typeof row.title === 'string' ? row.title : '',
          `Hermes · ${projectName}`
        );

        const hermesTurns = Math.max(1, Number(row.turn_count || row.message_count || 1));
        const finalizedRisks = tracker.finalizeSummaryFields(projectName, sid);
        summaries.push({
          id: sid,
          provider: 'hermes',
          title,
          projectPath,
          projectName,
          model,
          startedAt: updatedAt,
          updatedAt,
          isActive: Date.now() - updatedMs < 15 * 60 * 1000,
          turnCount: hermesTurns,
          toolCallCount: Math.max(tracker.getCallCount(), Number(row.tool_call_count || 0)),
          inputTokens: uncached + cached,
          cachedInputTokens: cached,
          outputTokens: out,
          reasoningTokens: reas,
          totalTokens: total,
          contextWindowLimit: PricingCalculator.getRateForModel(model).contextWindow,
          peakContextTokens: Math.round((uncached + cached) / hermesTurns),
          estimatedCostUsd: cost.estimatedCostUsd,
          cacheSavedUsd: cost.cacheSavedUsd,
          dailyBuckets: dayKey && total > 0
            ? [{ date: dayKey, tokens: total, costUsd: cost.estimatedCostUsd, savedUsd: cost.cacheSavedUsd }]
            : [],
          ...finalizedRisks,
        });
      }

      if (rows.length < SqliteSessionParser.SESSION_BATCH_SIZE) {
        break;
      }
    }
    return summaries;
  }

  private getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
    try {
      const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
      return new Set(rows.map((r) => r.name || '').filter(Boolean));
    } catch {
      return new Set();
    }
  }

  private static safeJsonObject(raw: unknown): Record<string, unknown> | null {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
    if (typeof raw !== 'string' || !raw.trim()) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  private static extractModelName(raw: unknown): string {
    if (typeof raw === 'string' && raw.trim()) {
      if (raw.trim().startsWith('{')) {
        const obj = SqliteSessionParser.safeJsonObject(raw);
        if (obj) {
          const mid = obj.modelID ?? obj.modelId ?? obj.id ?? obj.model;
          if (typeof mid === 'string' && mid.trim()) return mid.trim();
        }
      }
      return raw.trim();
    }
    const obj = SqliteSessionParser.safeJsonObject(raw);
    if (obj) {
      const mid = obj.modelID ?? obj.modelId ?? obj.id ?? obj.model;
      if (typeof mid === 'string' && mid.trim()) return mid.trim();
    }
    return '';
  }
}
