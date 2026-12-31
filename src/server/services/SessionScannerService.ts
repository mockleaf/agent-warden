import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_CATALOG,
  ALL_AGENT_IDS,
  HookSupportedProvider,
  isHookSupportedProvider,
} from '../../shared/agentCatalog.js';
import {
  AgentProvider,
  DailyUsagePoint,
  DashboardSnapshot,
  FirewallPolicy,
  InterceptEvent,
  ProjectUsageItem,
  ProviderStatusItem,
  RiskFinding,
  SessionSummary,
} from '../../shared/types.js';
import { AntigravityLogParser } from './AntigravityLogParser.js';
import { AgentPaths } from './AgentPaths.js';
import { ClaudeLogParser } from './ClaudeLogParser.js';
import { CodexLogParser, CodexRawSession } from './CodexLogParser.js';
import { CodexSessionAssembler } from './CodexSessionAssembler.js';
import { FileScanHelper } from './FileScanHelper.js';
import { MultiAgentLogParser } from './MultiAgentLogParser.js';
import { PricingCalculator } from './PricingCalculator.js';
import { SqliteSessionParser } from './SqliteSessionParser.js';

interface CachedFileEntry {
  signature: string;
  mtimeMs: number;
  loopThreshold: number;
  pricingVersion: string;
  value: unknown;
}

const GENERIC_FILE_PROVIDERS: readonly AgentProvider[] = [
  'cursor',
  'copilot',
  'cline',
  'omp',
  'pi',
  'prime-agent',
  'openclaw',
  'droid',
  'grok',
  'devin',
  'kimi',
  'trae',
  'dsh',
  'kiro',
  'rovo',
  'muse',
  'jcode',
  'goose',
  'amp',
  'continue',
  'aider',
];

/**
 * 统一会话扫描聚合服务：增量缓存解析结果，支持 Orca 全量 30 款工具扫描、厂商启用开关与多时间窗口聚合
 */
export class SessionScannerService {
  private readonly codexParser: CodexLogParser;
  private readonly claudeParser: ClaudeLogParser;
  private readonly antigravityParser: AntigravityLogParser;
  private readonly codebuddyParser: ClaudeLogParser;
  private readonly qoderParser: ClaudeLogParser;
  private readonly qwenCodeParser: ClaudeLogParser;
  private readonly sqliteParser: SqliteSessionParser;
  private readonly multiAgentParser: MultiAgentLogParser;
  private readonly fileCache = new Map<string, CachedFileEntry>();
  private readonly oversizedSessionFiles = new Set<string>();
  private lastScanState: {
    scannedAtMs: number;
    scanConfigKey: string;
    sessions: SessionSummary[];
    scanDurationMs: number;
  } | null = null;
  private lastSnapshotCache: {
    createdAtMs: number;
    fullStateKey: string;
    snapshot: DashboardSnapshot;
  } | null = null;

  constructor(
    codexParser?: CodexLogParser,
    claudeParser?: ClaudeLogParser,
    antigravityParser?: AntigravityLogParser,
    homeDir?: string
  ) {
    const hasCustomInjectedParsers = Boolean(codexParser || claudeParser || antigravityParser);
    const resolvedHome =
      homeDir ?? (hasCustomInjectedParsers ? path.join(os.tmpdir(), '__warden_isolated_test_home__') : os.homedir());
    const codexRoot = AgentPaths.codexHome(resolvedHome, homeDir === undefined && !hasCustomInjectedParsers);
    this.codexParser = codexParser ?? new CodexLogParser(codexRoot);
    this.claudeParser =
      claudeParser ??
      new ClaudeLogParser(path.join(resolvedHome, '.claude'), 'claude', 'claude-sonnet-4', [
        path.join(resolvedHome, '.openclaude'),
      ]);
    this.antigravityParser =
      antigravityParser ?? new AntigravityLogParser(path.join(resolvedHome, '.gemini', 'antigravity', 'brain'));
    this.codebuddyParser = new ClaudeLogParser(path.join(resolvedHome, '.codebuddy'), 'codebuddy', 'claude-sonnet-4');
    this.qoderParser = new ClaudeLogParser(path.join(resolvedHome, '.qoder'), 'qoder', 'qwen3-coder', [
      path.join(resolvedHome, '.qoder-cn'),
    ]);
    this.qwenCodeParser = new ClaudeLogParser(path.join(resolvedHome, '.qwen'), 'qwen-code', 'qwen3-coder');
    this.sqliteParser = new SqliteSessionParser(resolvedHome);
    this.multiAgentParser = new MultiAgentLogParser(resolvedHome);
  }

  /**
   * 面向 HTTP / 托盘高频轮询与策略切换的合并快照入口：
   * - 同一状态在短窗口（2s）内的重复请求（如网页端 + 桌面托盘并发拉取）直接复用已生成快照；
   * - 仅策略开关、审批状态或钩子状态变更时（3s 内），直接复用最近一次会话扫描结果重新聚合，避免重复遍历磁盘。
   */
  public getCoalescedSnapshot(
    policy: FirewallPolicy,
    interceptEvents: InterceptEvent[],
    hookSnippets: DashboardSnapshot['hookSnippets'],
    forceRescan = false
  ): DashboardSnapshot {
    const now = Date.now();
    const pricingVersion = PricingCalculator.refreshOverrides();
    const scanConfigKey = SessionScannerService.buildScanConfigKey(policy, pricingVersion);
    const fullStateKey = SessionScannerService.buildFullStateKey(scanConfigKey, policy, interceptEvents, hookSnippets);

    if (!forceRescan && this.lastSnapshotCache && this.lastSnapshotCache.fullStateKey === fullStateKey) {
      if (now - this.lastSnapshotCache.createdAtMs <= 2_000) {
        return this.lastSnapshotCache.snapshot;
      }
    }

    if (
      !forceRescan &&
      this.lastScanState &&
      this.lastScanState.scanConfigKey === scanConfigKey &&
      now - this.lastScanState.scannedAtMs <= 3_000
    ) {
      const disabledSet = new Set<AgentProvider>(policy.disabledProviders ?? []);
      const snapshot = this.aggregateSnapshot(
        this.lastScanState.sessions,
        policy,
        disabledSet,
        interceptEvents,
        hookSnippets,
        this.lastScanState.scanDurationMs
      );
      this.lastSnapshotCache = { createdAtMs: now, fullStateKey, snapshot };
      return snapshot;
    }

    return this.buildSnapshot(policy, interceptEvents, hookSnippets);
  }

  private static buildScanConfigKey(policy: FirewallPolicy, pricingVersion: string): string {
    const disabledKey = [...(policy.disabledProviders ?? [])].sort().join(',');
    return `${policy.loopThreshold}|${disabledKey}|${pricingVersion}`;
  }

  private static buildFullStateKey(
    scanConfigKey: string,
    policy: FirewallPolicy,
    interceptEvents: InterceptEvent[],
    hookSnippets: DashboardSnapshot['hookSnippets']
  ): string {
    const eventsKey = `${interceptEvents.length}:${interceptEvents
      .map((e) => `${e.id}:${e.status}`)
      .join(',')}`;
    const hooksKey = JSON.stringify(hookSnippets.targets ?? {});
    return `${scanConfigKey}|${JSON.stringify(policy)}|${eventsKey}|${hooksKey}`;
  }

  /**
   * 扫描所有处于启用状态的本地 AI 会话并构建仪表盘完整快照
   */
  public buildSnapshot(
    policy: FirewallPolicy,
    interceptEvents: InterceptEvent[],
    hookSnippets: DashboardSnapshot['hookSnippets']
  ): DashboardSnapshot {
    const { sessions, scanDurationMs, scanConfigKey, disabledSet } = this.scanSessions(policy);
    this.lastScanState = { scannedAtMs: Date.now(), scanConfigKey, sessions, scanDurationMs };
    const snapshot = this.aggregateSnapshot(sessions, policy, disabledSet, interceptEvents, hookSnippets, scanDurationMs);
    const fullStateKey = SessionScannerService.buildFullStateKey(scanConfigKey, policy, interceptEvents, hookSnippets);
    this.lastSnapshotCache = { createdAtMs: Date.now(), fullStateKey, snapshot };
    return snapshot;
  }

  /** 仪表盘和 CLI 共用同一套扫描与去重逻辑，导出不受 recentSessions 的 1500 条上限影响。 */
  public scanSessions(policy: FirewallPolicy) {
    const startMs = Date.now();
    this.oversizedSessionFiles.clear();
    const pricingVersion = PricingCalculator.refreshOverrides();
    const disabledSet = new Set<AgentProvider>(policy.disabledProviders ?? []);
    const sessions: SessionSummary[] = [];
    const visitedCacheKeys = new Set<string>();

    // 1. OpenAI Codex（跨分叉文件全局去重组装）
    if (!disabledSet.has('codex')) {
      const codexTitles = this.codexParser.loadThreadTitles();
      const codexRaws: CodexRawSession[] = [];
      for (const file of this.codexParser.listSessionFiles()) {
        visitedCacheKeys.add(file);
        const raw = this.readWithCache<CodexRawSession>(file, 0, 'raw', () =>
          this.codexParser.parseSessionFile(file, codexTitles)
        );
        if (raw) codexRaws.push(raw);
      }
      for (const summary of CodexSessionAssembler.assemble(codexRaws, policy.loopThreshold, codexTitles)) {
        if (summary.totalTokens > 0 || summary.toolCallCount > 0) sessions.push(summary);
      }
    }

    // 2. Claude Code 及同协议 JSONL 工具（CodeBuddy / Qoder / Qwen Code，精确感知 subagents 增删与修改）
    const claudeFamily: Array<[AgentProvider, ClaudeLogParser]> = [
      ['claude', this.claudeParser],
      ['codebuddy', this.codebuddyParser],
      ['qoder', this.qoderParser],
      ['qwen-code', this.qwenCodeParser],
    ];
    for (const [prov, parser] of claudeFamily) {
      if (disabledSet.has(prov)) continue;
      for (const file of parser.listSessionFiles()) {
        visitedCacheKeys.add(file);
        const effectiveMtime = ClaudeLogParser.getEffectiveMtimeMs(file);
        const cacheSig = ClaudeLogParser.getCacheSignature(file);
        const parsed = this.readWithCacheByPath<SessionSummary>(
          file,
          file,
          policy.loopThreshold,
          pricingVersion,
          () => parser.parseSessionFile(file, policy.loopThreshold),
          SessionScannerService.refreshActiveFlag,
          undefined,
          effectiveMtime,
          cacheSig
        );
        if (parsed && (parsed.totalTokens > 0 || parsed.toolCallCount > 0)) sessions.push(parsed);
      }
    }

    // 3. Google Antigravity / Gemini
    if (!disabledSet.has('antigravity')) {
      for (const file of this.antigravityParser.listSessionFiles()) {
        visitedCacheKeys.add(file);
        const parsed = this.readWithCache<SessionSummary>(
          file,
          policy.loopThreshold,
          pricingVersion,
          () => this.antigravityParser.parseSessionFile(file, policy.loopThreshold),
          SessionScannerService.refreshActiveFlag
        );
        if (parsed && (parsed.totalTokens > 0 || parsed.toolCallCount > 0)) sessions.push(parsed);
      }
    }

    // 4. 本地 SQLite 数据库型工具（OpenCode v1/v2、ZCode、Hermes）
    for (const sqliteProv of ['opencode', 'zcode', 'hermes'] as const) {
      if (disabledSet.has(sqliteProv)) continue;
      for (const src of this.sqliteParser.listDatabaseSources(sqliteProv)) {
        const cacheKey = `sqlite:${src.provider}:${src.dbPath}`;
        visitedCacheKeys.add(cacheKey);
        const dbSig = SqliteSessionParser.getDatabaseCacheSignature(src.dbPath);
        const parsedList = this.readSqliteWithCache(
          cacheKey,
          dbSig.signature,
          dbSig.mtimeMs,
          policy.loopThreshold,
          pricingVersion,
          () => this.sqliteParser.parseDatabase(src, policy.loopThreshold)
        );
        for (const item of parsedList) {
          if (item.totalTokens > 0 || item.toolCallCount > 0) sessions.push(item);
        }
      }
    }

    // 5. 其余 21 款 Orca 生态工具（Cursor / Copilot / Cline / OMP / Pi / Droid / Grok / Devin / Kimi 等）
    for (const prov of GENERIC_FILE_PROVIDERS) {
      if (disabledSet.has(prov)) continue;
      for (const file of this.multiAgentParser.listSessionFiles(prov)) {
        const cacheKey = `${prov}:${file}`;
        visitedCacheKeys.add(cacheKey);
        const sidecar = prov === 'droid' ? file.replace(/\.jsonl$/i, '.settings.json') : undefined;
        const parsed = this.readWithCacheByPath<SessionSummary>(
          cacheKey,
          file,
          policy.loopThreshold,
          pricingVersion,
          () => this.multiAgentParser.parseSessionFile(prov, file, policy.loopThreshold),
          SessionScannerService.refreshActiveFlag,
          sidecar
        );
        if (parsed && (parsed.totalTokens > 0 || parsed.toolCallCount > 0)) sessions.push(parsed);
      }
    }

    // 自动清理已被用户删除或已禁用工具的缓存项
    for (const cachedKey of this.fileCache.keys()) {
      if (!visitedCacheKeys.has(cachedKey)) {
        this.fileCache.delete(cachedKey);
      }
    }

    // 保证跨日志文件合并后的 provider:id 全局唯一
    const seenKeys = new Set<string>();
    for (let i = 0; i < sessions.length; i++) {
      const baseKey = `${sessions[i].provider}:${sessions[i].id}`;
      if (seenKeys.has(baseKey)) {
        sessions[i] = { ...sessions[i], id: `${sessions[i].id}#${i}` };
      }
      seenKeys.add(`${sessions[i].provider}:${sessions[i].id}`);
    }

    sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const scanDurationMs = Date.now() - startMs;
    const scanConfigKey = SessionScannerService.buildScanConfigKey(policy, pricingVersion);
    return { sessions, scanDurationMs, scanConfigKey, disabledSet, oversizedCount: this.oversizedSessionFiles.size };
  }

  private static refreshActiveFlag(summary: SessionSummary, mtimeMs: number): void {
    summary.isActive = Date.now() - mtimeMs < 15 * 60 * 1000;
  }

  private readWithCache<T>(
    filePath: string,
    loopThreshold: number,
    pricingVersion: string,
    parseFn: () => T | null,
    onCacheHit?: (value: T, mtimeMs: number) => void
  ): T | null {
    return this.readWithCacheByPath(filePath, filePath, loopThreshold, pricingVersion, parseFn, onCacheHit);
  }

  private readWithCacheByPath<T>(
    cacheKey: string,
    filePath: string,
    loopThreshold: number,
    pricingVersion: string,
    parseFn: () => T | null,
    onCacheHit?: (value: T, mtimeMs: number) => void,
    sidecarPath?: string,
    precomputedEffectiveMtime?: number,
    precomputedSignature?: string
  ): T | null {
    try {
      const stat = fs.statSync(filePath);
      const sidecarStat = sidecarPath ? fs.statSync(sidecarPath, { throwIfNoEntry: false }) : undefined;
      let effectiveMtime = precomputedEffectiveMtime && precomputedEffectiveMtime > 0 ? precomputedEffectiveMtime : stat.mtimeMs;
      if (sidecarStat && sidecarStat.mtimeMs > effectiveMtime) {
        effectiveMtime = sidecarStat.mtimeMs;
      }
      const signature =
        precomputedSignature ||
        `${stat.mtimeMs}:${stat.size}|${sidecarStat ? `${sidecarStat.mtimeMs}:${sidecarStat.size}` : 'none'}`;

      const cached = this.fileCache.get(cacheKey);
      if (filePath.toLowerCase().endsWith('.json') && FileScanHelper.exceedsJsonReadLimit(stat.size)) {
        this.oversizedSessionFiles.add(filePath);
        // 不覆盖最后一份有效摘要；冷启动无缓存时也通过快照明确提示统计缺失。
        return cached?.value ? { ...(cached.value as T), usageTruncated: true } : null;
      }
      if (
        cached &&
        cached.signature === signature &&
        cached.loopThreshold === loopThreshold &&
        cached.pricingVersion === pricingVersion
      ) {
        const value = cached.value as T | null;
        if (value && onCacheHit) {
          onCacheHit(value, effectiveMtime);
        }
        return value;
      }
      const value = parseFn();
      this.fileCache.set(cacheKey, { signature, mtimeMs: effectiveMtime, loopThreshold, pricingVersion, value });
      return value;
    } catch {
      return null;
    }
  }

  private readSqliteWithCache(
    cacheKey: string,
    signature: string,
    sigMtime: number,
    loopThreshold: number,
    pricingVersion: string,
    parseFn: () => SessionSummary[]
  ): SessionSummary[] {
    const cached = this.fileCache.get(cacheKey);
    if (
      cached &&
      cached.signature === signature &&
      cached.loopThreshold === loopThreshold &&
      cached.pricingVersion === pricingVersion
    ) {
      const list = (cached.value as SessionSummary[]) ?? [];
      for (const s of list) {
        const ms = Date.parse(s.updatedAt);
        s.isActive = !Number.isNaN(ms) && Date.now() - ms < 15 * 60 * 1000;
      }
      return list;
    }
    const list = parseFn();
    this.fileCache.set(cacheKey, { signature, mtimeMs: sigMtime, loopThreshold, pricingVersion, value: list });
    return list;
  }

  private aggregateSnapshot(
    sessions: SessionSummary[],
    policy: FirewallPolicy,
    disabledSet: Set<AgentProvider>,
    interceptEvents: InterceptEvent[],
    hookSnippets: DashboardSnapshot['hookSnippets'],
    scanDurationMs: number
  ): DashboardSnapshot {
    const providerBreakdown = {} as DashboardSnapshot['providerBreakdown'];
    for (const id of ALL_AGENT_IDS) {
      providerBreakdown[id] = { sessions: 0, tokens: 0, costUsd: 0, savedUsd: 0 };
    }

    const projectMap = new Map<string, ProjectUsageItem>();
    const dailyMap = new Map<string, DailyUsagePoint>();
    const allRisks: RiskFinding[] = [];

    // 预填充最近连续 90 个本地自然日，并记录今日键用于拦截异常未来日期冲偏坐标轴
    const todayKey = FileScanHelper.toLocalDateKey(new Date());
    for (let offset = 89; offset >= 0; offset--) {
      const d = new Date();
      d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() - offset);
      const key = FileScanHelper.toLocalDateKey(d);
      dailyMap.set(key, { date: key, costUsd: 0, savedUsd: 0, tokens: 0, sessions: 0 });
    }

    let totalTokens = 0;
    let estimatedCostUsd = 0;
    let cacheSavedUsd = 0;
    let activeSessionCount = 0;
    let loopCount = 0;
    let secretAccessCount = 0;
    let dangerousCommandCount = 0;

    for (const s of sessions) {
      totalTokens += s.totalTokens;
      estimatedCostUsd += s.estimatedCostUsd;
      cacheSavedUsd += s.cacheSavedUsd;
      if (s.isActive) activeSessionCount += 1;

      const pb = providerBreakdown[s.provider] ?? { sessions: 0, tokens: 0, costUsd: 0, savedUsd: 0 };
      pb.sessions += 1;
      pb.tokens += s.totalTokens;
      pb.costUsd = Number((pb.costUsd + s.estimatedCostUsd).toFixed(4));
      pb.savedUsd = Number((pb.savedUsd + s.cacheSavedUsd).toFixed(4));
      providerBreakdown[s.provider] = pb;

      // 同一会话内按从新到旧压入，保证相同秒级时间戳的并发工具调用在稳定排序后仍优先展示最新发生的风险
      for (let rIdx = s.riskFindings.length - 1; rIdx >= 0; rIdx--) {
        allRisks.push(s.riskFindings[rIdx]);
      }

      let sessRiskTotal = 0;
      if (s.riskCounts) {
        loopCount += s.riskCounts.loop_retry;
        secretAccessCount += s.riskCounts.secret_access;
        dangerousCommandCount += s.riskCounts.dangerous_command;
        sessRiskTotal =
          s.riskCounts.loop_retry + s.riskCounts.secret_access + s.riskCounts.dangerous_command;
      } else {
        for (const r of s.riskFindings) {
          if (r.category === 'loop_retry') loopCount += 1;
          else if (r.category === 'secret_access') secretAccessCount += 1;
          else if (r.category === 'dangerous_command') dangerousCommandCount += 1;
        }
        sessRiskTotal = s.riskFindings.length;
      }

      const projKey = s.projectName;
      const existingProj = projectMap.get(projKey);
      if (existingProj) {
        existingProj.sessionCount += 1;
        existingProj.totalTokens += s.totalTokens;
        existingProj.estimatedCostUsd = Number((existingProj.estimatedCostUsd + s.estimatedCostUsd).toFixed(4));
        existingProj.cacheSavedUsd = Number((existingProj.cacheSavedUsd + s.cacheSavedUsd).toFixed(4));
        existingProj.riskCount += sessRiskTotal;
        if (!existingProj.providers.includes(s.provider)) {
          existingProj.providers.push(s.provider);
        }
      } else {
        projectMap.set(projKey, {
          projectName: s.projectName,
          projectPath: s.projectPath,
          sessionCount: 1,
          totalTokens: s.totalTokens,
          estimatedCostUsd: s.estimatedCostUsd,
          cacheSavedUsd: s.cacheSavedUsd,
          riskCount: sessRiskTotal,
          providers: [s.provider],
        });
      }

      if (s.dailyBuckets && s.dailyBuckets.length > 0) {
        const seenDaysInSession = new Set<string>();
        for (const bucket of s.dailyBuckets) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(bucket.date)) continue;
          const clampedDate = todayKey && bucket.date > todayKey ? todayKey : bucket.date;
          const isNewDayForSession = !seenDaysInSession.has(clampedDate);
          seenDaysInSession.add(clampedDate);
          const dayItem = dailyMap.get(clampedDate);
          if (dayItem) {
            dayItem.costUsd = Number((dayItem.costUsd + bucket.costUsd).toFixed(4));
            dayItem.savedUsd = Number((dayItem.savedUsd + bucket.savedUsd).toFixed(4));
            dayItem.tokens += bucket.tokens;
            if (isNewDayForSession) dayItem.sessions += 1;
          } else {
            dailyMap.set(clampedDate, {
              date: clampedDate,
              costUsd: Number(bucket.costUsd.toFixed(4)),
              savedUsd: Number(bucket.savedUsd.toFixed(4)),
              tokens: bucket.tokens,
              sessions: 1,
            });
          }
        }
      } else {
        const rawDayKey = FileScanHelper.toLocalDateKey(s.updatedAt);
        if (/^\d{4}-\d{2}-\d{2}$/.test(rawDayKey)) {
          const clampedDate = todayKey && rawDayKey > todayKey ? todayKey : rawDayKey;
          const dayItem = dailyMap.get(clampedDate);
          if (dayItem) {
            dayItem.costUsd = Number((dayItem.costUsd + s.estimatedCostUsd).toFixed(4));
            dayItem.savedUsd = Number((dayItem.savedUsd + s.cacheSavedUsd).toFixed(4));
            dayItem.tokens += s.totalTokens;
            dayItem.sessions += 1;
          } else {
            dailyMap.set(clampedDate, {
              date: clampedDate,
              costUsd: s.estimatedCostUsd,
              savedUsd: s.cacheSavedUsd,
              tokens: s.totalTokens,
              sessions: 1,
            });
          }
        }
      }
    }

    const realBlockedEvents = interceptEvents.filter(
      (e) => e.status === 'blocked' && e.provider !== 'simulator' && !disabledSet.has(e.provider)
    );

    // 按 provider + sessionId + 本地自然日 + 风险分类精确抵消已被 .jsonl 计入的同次钩子拦截，既消除同日翻倍又绝不跨日吞掉新风险
    const sessionDayCategoryRemaining = new Map<string, number>();
    const addRemaining = (key: string, delta: number) => {
      if (delta > 0) {
        sessionDayCategoryRemaining.set(key, (sessionDayCategoryRemaining.get(key) ?? 0) + delta);
      }
    };
    for (const s of sessions) {
      if (s.dailyRiskBuckets && s.dailyRiskBuckets.some((b) => b.categoryCounts !== undefined)) {
        for (const rb of s.dailyRiskBuckets) {
          const cc = rb.categoryCounts;
          if (!cc) continue;
          const rDay = todayKey && rb.date > todayKey ? todayKey : rb.date;
          addRemaining(`${s.provider}::${s.id}::${rDay}::loop_retry`, cc.loop_retry);
          addRemaining(`${s.provider}::${s.id}::${rDay}::secret_access`, cc.secret_access);
          addRemaining(`${s.provider}::${s.id}::${rDay}::dangerous_command`, cc.dangerous_command);
        }
      } else {
        for (const r of s.riskFindings) {
          const rawRDay = FileScanHelper.toLocalDateKey(r.timestamp);
          const rDay = todayKey && rawRDay > todayKey ? todayKey : rawRDay;
          addRemaining(`${s.provider}::${s.id}::${rDay}::${r.category}`, 1);
        }
      }
    }

    const unloggedBlockedEvents: InterceptEvent[] = [];
    for (const ev of realBlockedEvents) {
      const rawEDay = FileScanHelper.toLocalDateKey(ev.timestamp);
      const eDay = todayKey && rawEDay > todayKey ? todayKey : rawEDay;
      const matchKey = `${ev.provider}::${ev.sessionId}::${eDay}::${ev.category}`;
      const rem = sessionDayCategoryRemaining.get(matchKey) ?? 0;
      if (rem > 0) {
        sessionDayCategoryRemaining.set(matchKey, rem - 1);
        continue;
      }
      unloggedBlockedEvents.push(ev);
      if (ev.category === 'loop_retry') loopCount += 1;
      else if (ev.category === 'secret_access') secretAccessCount += 1;
      else if (ev.category === 'dangerous_command') dangerousCommandCount += 1;
    }

    const topProjects = Array.from(projectMap.values())
      .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd)
      .slice(0, 12);

    const dailyTrend = Array.from(dailyMap.values())
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-90);

    allRisks.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

    const allProviderRows = ALL_AGENT_IDS.map((id) => ({
      id,
      ...(providerBreakdown[id] ?? { sessions: 0, tokens: 0, costUsd: 0, savedUsd: 0 }),
    }))
      .filter((x) => x.sessions > 0 || x.tokens > 0)
      .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens);

    const subtractDaysKey = (daysBack: number): string => {
      const d = new Date();
      d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() - daysBack);
      return FileScanHelper.toLocalDateKey(d);
    };

    const windowSummaries = {
      today: this.buildWindowRollup(sessions, unloggedBlockedEvents, subtractDaysKey(0), todayKey),
      '7d': this.buildWindowRollup(sessions, unloggedBlockedEvents, subtractDaysKey(6), todayKey),
      '14d': this.buildWindowRollup(sessions, unloggedBlockedEvents, subtractDaysKey(13), todayKey),
      '30d': this.buildWindowRollup(sessions, unloggedBlockedEvents, subtractDaysKey(29), todayKey),
      all: {
        estimatedCostUsd: Number(estimatedCostUsd.toFixed(2)),
        cacheSavedUsd: Number(cacheSavedUsd.toFixed(2)),
        totalTokens,
        sessionCount: sessions.length,
        activeSessionCount,
        totalRisks: loopCount + secretAccessCount + dangerousCommandCount,
        topProjects,
        providerRows: allProviderRows,
      },
    };

    const providerStatuses: ProviderStatusItem[] = AGENT_CATALOG.map((item) => {
      const pb = providerBreakdown[item.id];
      const hookSup = isHookSupportedProvider(item.id);
      const hookStatus = hookSup ? hookSnippets.targets?.[item.id as HookSupportedProvider] : undefined;
      return {
        id: item.id,
        enabled: !disabledSet.has(item.id),
        detectedOnDisk: this.multiAgentParser.isProviderDetectedOnDisk(item.id) || pb.sessions > 0,
        sessions: pb.sessions,
        tokens: pb.tokens,
        costUsd: pb.costUsd,
        savedUsd: pb.savedUsd,
        hookSupported: hookSup,
        hookInstalled: Boolean(hookStatus?.installed),
      };
    });

    // 保证所有仍在等待人工点击的 pending 事件 100% 包含在返回给前端的 50 条列表中，防止并发洪峰裁掉待审批弹窗
    const pendingList = interceptEvents.filter((e) => e.status === 'pending');
    const resolvedCap = Math.max(0, 50 - pendingList.length);
    const resolvedList = interceptEvents.filter((e) => e.status !== 'pending').slice(0, resolvedCap);
    const visibleInterceptEvents = [...resolvedList, ...pendingList].sort((a, b) =>
      b.timestamp.localeCompare(a.timestamp)
    );

    return {
      scannedAt: new Date().toISOString(),
      scanDurationMs,
      oversizedSessionFiles: [...this.oversizedSessionFiles],
      totals: {
        sessionCount: sessions.length,
        activeSessionCount,
        totalTokens,
        estimatedCostUsd: Number(estimatedCostUsd.toFixed(2)),
        cacheSavedUsd: Number(cacheSavedUsd.toFixed(2)),
        loopCount,
        secretAccessCount,
        dangerousCommandCount,
        blockedEventsCount: realBlockedEvents.length,
        totalProtectedUsd: Number(cacheSavedUsd.toFixed(2)),
      },
      windowSummaries,
      providerBreakdown,
      providerStatuses,
      topProjects,
      dailyTrend,
      recentSessions: sessions.slice(0, 1500),
      recentRisks: allRisks.slice(0, 60),
      policy,
      interceptEvents: visibleInterceptEvents,
      hookSnippets,
    };
  }

  /**
   * 基于全量未截断会话计算指定起始自然日（含）以来的精确统计汇总，确保卡片总额与趋势图一致
   */
  private buildWindowRollup(
    sessions: SessionSummary[],
    realBlockedEvents: InterceptEvent[],
    cutoffDate: string,
    todayKey: string
  ): NonNullable<DashboardSnapshot['windowSummaries']>['14d'] {
    let estimatedCostUsd = 0;
    let cacheSavedUsd = 0;
    let totalTokens = 0;
    let sessionCount = 0;
    let activeSessionCount = 0;
    let totalRisks = 0;

    const projMap = new Map<string, ProjectUsageItem>();
    const provMap = new Map<
      AgentProvider,
      { id: AgentProvider; sessions: number; tokens: number; costUsd: number; savedUsd: number }
    >();

    const clampDay = (rawDay: string): string => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDay)) return '';
      return todayKey && rawDay > todayKey ? todayKey : rawDay;
    };

    for (const s of sessions) {
      let sessCost = 0;
      let sessSaved = 0;
      let sessTokens = 0;
      let matchedUsage = false;

      if (s.dailyBuckets && s.dailyBuckets.length > 0) {
        for (const b of s.dailyBuckets) {
          const day = clampDay(b.date);
          if (day && day >= cutoffDate && b.tokens > 0) {
            matchedUsage = true;
            sessCost += b.costUsd;
            sessSaved += b.savedUsd;
            sessTokens += b.tokens;
          }
        }
      } else {
        const day = clampDay(FileScanHelper.toLocalDateKey(s.updatedAt));
        if (day && day >= cutoffDate) {
          matchedUsage = true;
          sessCost = s.estimatedCostUsd;
          sessSaved = s.cacheSavedUsd;
          sessTokens = s.totalTokens;
        }
      }

      // 独立统计窗口内发生的风险（即使跨天会话当日尚无 Token 用量记录，当日触发的风险也必须完整计入）
      let risksInWindow = 0;
      if (s.dailyRiskBuckets) {
        for (const rb of s.dailyRiskBuckets) {
          const rDay = clampDay(rb.date);
          if (rDay && rDay >= cutoffDate) {
            risksInWindow += rb.count;
          }
        }
      } else {
        for (const r of s.riskFindings) {
          const rDay = clampDay(FileScanHelper.toLocalDateKey(r.timestamp));
          if (rDay && rDay >= cutoffDate) {
            risksInWindow += 1;
          }
        }
      }

      const updatedDay = clampDay(FileScanHelper.toLocalDateKey(s.updatedAt));
      const activeInWindow = Boolean(s.isActive && updatedDay && updatedDay >= cutoffDate);

      if (!matchedUsage && risksInWindow === 0 && !activeInWindow) continue;

      sessionCount += 1;
      if (s.isActive) activeSessionCount += 1;
      estimatedCostUsd += sessCost;
      cacheSavedUsd += sessSaved;
      totalTokens += sessTokens;
      totalRisks += risksInWindow;

      const prevProv = provMap.get(s.provider) ?? {
        id: s.provider,
        sessions: 0,
        tokens: 0,
        costUsd: 0,
        savedUsd: 0,
      };
      prevProv.sessions += 1;
      prevProv.tokens += sessTokens;
      prevProv.costUsd = Number((prevProv.costUsd + sessCost).toFixed(4));
      prevProv.savedUsd = Number((prevProv.savedUsd + sessSaved).toFixed(4));
      provMap.set(s.provider, prevProv);

      const prevProj = projMap.get(s.projectName);
      if (prevProj) {
        prevProj.sessionCount += 1;
        prevProj.totalTokens += sessTokens;
        prevProj.estimatedCostUsd = Number((prevProj.estimatedCostUsd + sessCost).toFixed(4));
        prevProj.cacheSavedUsd = Number((prevProj.cacheSavedUsd + sessSaved).toFixed(4));
        prevProj.riskCount += risksInWindow;
        if (!prevProj.providers.includes(s.provider)) {
          prevProj.providers.push(s.provider);
        }
      } else {
        projMap.set(s.projectName, {
          projectName: s.projectName,
          projectPath: s.projectPath,
          sessionCount: 1,
          totalTokens: sessTokens,
          estimatedCostUsd: Number(sessCost.toFixed(4)),
          cacheSavedUsd: Number(sessSaved.toFixed(4)),
          riskCount: risksInWindow,
          providers: [s.provider],
        });
      }
    }

    for (const ev of realBlockedEvents) {
      const eDay = clampDay(FileScanHelper.toLocalDateKey(ev.timestamp));
      if (eDay && eDay >= cutoffDate) {
        totalRisks += 1;
      }
    }

    return {
      estimatedCostUsd: Number(estimatedCostUsd.toFixed(2)),
      cacheSavedUsd: Number(cacheSavedUsd.toFixed(2)),
      totalTokens,
      sessionCount,
      activeSessionCount,
      totalRisks,
      topProjects: Array.from(projMap.values())
        .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd)
        .slice(0, 12),
      providerRows: Array.from(provMap.values()).sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens),
    };
  }
}
