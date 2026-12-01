import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileScanHelper } from './FileScanHelper.js';
import { RiskDetector, ToolCallSample } from './RiskDetector.js';

/**
 * 单次模型响应的 token 用量记录（dedupKey 用于跨文件全局去重；coveredByKeys 记录已被旧版累计快照覆盖的等价键）
 */
export interface CodexUsageRecord {
  dedupKey: string;
  /** 若该条新格式记录是从某条旧版 token_count 累计记录拆分/覆盖而来，则记录对应的旧版 dedupKey 供跨父子文件去重 */
  coveredByKeys?: string[];
  timestamp: string;
  model: string;
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}

/**
 * 单个 Codex 日志文件解析出的原始素材。
 * 分叉子文件会整段复制父会话历史，因此最终账单交给 CodexSessionAssembler 跨文件去重后统一计算。
 */
export interface CodexRawSession {
  fileStem: string;
  isFork: boolean;
  sessionId: string;
  rootSessionId: string;
  projectPath: string;
  model: string;
  title: string;
  firstUserPrompt: string;
  startedAt: string;
  updatedAt: string;
  mtimeMs: number;
  turnCount: number;
  contextWindowLimit: number;
  peakContextTokens: number;
  usages: CodexUsageRecord[];
  toolCalls: ToolCallSample[];
  truncated?: boolean;
  /** 超大文件首尾截断导致缺失的用量（由 thread_token_usage 累计值反推），未截断时全为 0 */
  truncationGap: { input: number; cached: number; output: number; reasoning: number };
}

/**
 * OpenAI Codex 本地会话日志解析器（读取 ~/.codex/sessions 目录下的全部 .jsonl 文件）
 */
export class CodexLogParser {
  // 工具输出、推理内容、加密压缩快照、环境状态等行体积大且用不到，解析前直接跳过
  private static readonly SKIP_LINE_RE =
    /"type":\s*"(?:function_call_output|custom_tool_call_output|reasoning|world_state|additional_tools|compaction)"/;
  private readonly codexHome: string;

  constructor(codexHome = path.join(os.homedir(), '.codex')) {
    this.codexHome = codexHome;
  }

  /**
   * 读取 session_index.jsonl 建立会话 ID 到可读标题的映射表
   */
  public loadThreadTitles(): Map<string, string> {
    const titleMap = new Map<string, string>();
    const indexPath = path.join(this.codexHome, 'session_index.jsonl');
    FileScanHelper.forEachJsonLine(indexPath, (row) => {
      const id = typeof row.id === 'string' ? row.id : '';
      const threadName = typeof row.thread_name === 'string' ? row.thread_name : '';
      if (id && threadName) {
        titleMap.set(id, threadName);
      }
    });
    return titleMap;
  }

  /**
   * 列出所有待扫描的 Codex 会话文件（含 archived_sessions 归档目录，保证历史账单完整）
   */
  public listSessionFiles(): string[] {
    return [
      ...FileScanHelper.collectFilesBySuffix(path.join(this.codexHome, 'sessions'), '.jsonl'),
      ...FileScanHelper.collectFilesBySuffix(path.join(this.codexHome, 'archived_sessions'), '.jsonl'),
    ];
  }

  /**
   * 解析单个 Codex JSONL 文件，只提取原始用量与工具调用，不在此处计费
   */
  public parseSessionFile(filePath: string, titleMap: Map<string, string>): CodexRawSession | null {
    const fileStem = path.basename(filePath, '.jsonl');
    let isFork = fileStem.includes('_');
    let rootSessionId = fileStem;
    let explicitMetaId = '';
    let forkParentId = '';
    let projectPath = 'unknown';
    let model = 'gpt-5-codex';
    let startedAt = '';
    let updatedAt = '';
    let firstUserPrompt = '';
    let turnCount = 0;
    let contextWindowLimit = 0;
    let peakContextTokens = 0;

    const usages: CodexUsageRecord[] = [];
    const seenInFile = new Set<string>();
    const threadMax = { input: 0, cached: 0, output: 0, reasoning: 0 };
    // 统一维护文件内已入账的累计用量水位，支持旧版 token_count 与新版 token_usage_record 混合续写日志既不漏算历史增量也不重复计费
    const accountedCumulative = { input: 0, cached: 0, output: 0, reasoning: 0 };
    // 记录自上一条旧版 token_count 之后入账的新格式记录下标，当后续累计快照吞并这些增量时补充 coveredByKeys 关联
    const unlinkedModernIndicesSinceLastLegacy: number[] = [];
    let lastTurnLegacySlot: {
      usageIdx: number;
      turnIdx: number;
      ts: string;
      input: number;
      cached: number;
      output: number;
      reasoning: number;
      curTotal: { input: number; cached: number; output: number; reasoning: number };
    } | null = null;
    const getCanonicalRoot = () =>
      forkParentId || (isFork && rootSessionId === fileStem ? fileStem.split('_')[0] : rootSessionId);
    const toolCalls: ToolCallSample[] = [];

    const { rowCount, truncated } = FileScanHelper.forEachJsonLine(
      filePath,
      (row) => {
        const ts = typeof row.timestamp === 'string' ? row.timestamp : '';
        if (ts) {
          if (!startedAt) startedAt = ts;
          updatedAt = ts;
        }

        const type = row.type;
        const payload = (row.payload && typeof row.payload === 'object' ? row.payload : {}) as Record<string, unknown>;

        if (type === 'session_meta') {
          if (typeof payload.id === 'string' && payload.id) {
            rootSessionId = payload.id;
            explicitMetaId = payload.id;
          } else if (typeof payload.session_id === 'string' && payload.session_id) {
            rootSessionId = payload.session_id;
            explicitMetaId = payload.session_id;
          }
          const parentRef = payload.forked_from_id ?? payload.parent_thread_id;
          if (typeof parentRef === 'string' && parentRef) {
            isFork = true;
            forkParentId = parentRef;
          } else if (
            payload.source &&
            typeof payload.source === 'object' &&
            Boolean((payload.source as Record<string, unknown>).subagent)
          ) {
            isFork = true;
          }
          if (typeof payload.cwd === 'string' && payload.cwd) projectPath = payload.cwd;
          if (typeof payload.context_window === 'number' && payload.context_window > 0) {
            contextWindowLimit = payload.context_window;
          }
        } else if (type === 'turn_context') {
          turnCount += 1;
          lastTurnLegacySlot = null;
          if (typeof payload.cwd === 'string' && payload.cwd && projectPath === 'unknown') {
            projectPath = payload.cwd;
          }
          if (typeof payload.model === 'string' && payload.model) {
            model = payload.model;
          }
        } else if (type === 'token_usage_record') {
          const threadUsage = (
            payload.thread_token_usage && typeof payload.thread_token_usage === 'object'
              ? payload.thread_token_usage
              : null
          ) as Record<string, unknown> | null;
          const threadIn = threadUsage ? Math.max(0, Number(threadUsage.input_tokens || 0)) : 0;
          const threadCached = threadUsage ? Math.max(0, Number(threadUsage.cached_input_tokens || 0)) : 0;
          const threadOut = threadUsage ? Math.max(0, Number(threadUsage.output_tokens || 0)) : 0;
          const threadReas = threadUsage ? Math.max(0, Number(threadUsage.reasoning_output_tokens || 0)) : 0;
          if (threadUsage) {
            threadMax.input = Math.max(threadMax.input, threadIn);
            threadMax.cached = Math.max(threadMax.cached, threadCached);
            threadMax.output = Math.max(threadMax.output, threadOut);
            threadMax.reasoning = Math.max(threadMax.reasoning, threadReas);
          }

          const usage = (payload.usage && typeof payload.usage === 'object' ? payload.usage : null) as Record<
            string,
            unknown
          > | null;

          if (usage) {
            const record: CodexUsageRecord = {
              dedupKey: '',
              timestamp: ts,
              model,
              input: Number(usage.input_tokens || 0),
              cached: Number(usage.cached_input_tokens || 0),
              output: Number(usage.output_tokens || 0),
              reasoning: Number(usage.reasoning_output_tokens || 0),
            };
            // 优先使用 response_id；缺失时用时间戳+用量组合，保证复制到子文件的同一条记录仍能被识别为重复
            record.dedupKey =
              typeof payload.response_id === 'string' && payload.response_id
                ? payload.response_id
                : `${ts}|${record.input}|${record.cached}|${record.output}`;

            if (!seenInFile.has(record.dedupKey)) {
              seenInFile.add(record.dedupKey);
              peakContextTokens = Math.max(peakContextTokens, record.input);

              // 无累计字段时只关联同一轮中相邻落盘的记录，不用自然日边界判断响应身份。
              const adjacentOrMissingTs =
                !ts ||
                !lastTurnLegacySlot?.ts ||
                Math.abs(Date.parse(ts) - Date.parse(lastTurnLegacySlot.ts)) <= 60_000;

              const matchesPrecedingLegacyInTurn =
                lastTurnLegacySlot !== null &&
                lastTurnLegacySlot.turnIdx === turnCount &&
                ((threadUsage !== null &&
                  threadIn === lastTurnLegacySlot.curTotal.input &&
                  threadCached === lastTurnLegacySlot.curTotal.cached &&
                  threadOut === lastTurnLegacySlot.curTotal.output &&
                  threadReas === lastTurnLegacySlot.curTotal.reasoning) ||
                  (threadUsage === null &&
                    lastTurnLegacySlot.input === record.input &&
                    lastTurnLegacySlot.cached === record.cached &&
                    lastTurnLegacySlot.output === record.output &&
                    lastTurnLegacySlot.reasoning === record.reasoning &&
                    adjacentOrMissingTs));

              if (matchesPrecedingLegacyInTurn && lastTurnLegacySlot) {
                const legacy = usages[lastTurnLegacySlot.usageIdx];
                // legacy 可能同时补齐更早缺失的历史，单次响应只替换它覆盖的那部分，并记录原 legacy.dedupKey 供跨父子日志去重。
                const matched: CodexUsageRecord = {
                  ...record,
                  coveredByKeys: Array.from(new Set([...(record.coveredByKeys ?? []), legacy.dedupKey])),
                };
                const remainder = { ...legacy };
                for (const key of ['input', 'cached', 'output', 'reasoning'] as const) {
                  matched[key] = Math.min(record[key], legacy[key]);
                  remainder[key] = legacy[key] - matched[key];
                }
                if (remainder.input + remainder.cached + remainder.output + remainder.reasoning > 0) {
                  usages[lastTurnLegacySlot.usageIdx] = remainder;
                  usages.push(matched);
                } else {
                  usages[lastTurnLegacySlot.usageIdx] = matched;
                }
                lastTurnLegacySlot = null;
              } else {
                unlinkedModernIndicesSinceLastLegacy.push(usages.length);
                usages.push(record);
                lastTurnLegacySlot = null;
                // 水位只表示实际加入 usages 的用量；threadMax 是观测累计值，不能冒充已入账历史。
                accountedCumulative.input += record.input;
                accountedCumulative.cached += record.cached;
                accountedCumulative.output += record.output;
                accountedCumulative.reasoning += record.reasoning;
              }
            }
          }
        } else if (type === 'event_msg' && payload.type === 'token_count') {
          const info = (payload.info && typeof payload.info === 'object' ? payload.info : null) as Record<
            string,
            unknown
          > | null;
          if (info && typeof info.model_context_window === 'number' && info.model_context_window > 0) {
            contextWindowLimit = info.model_context_window;
          }
          const total = (info && info.total_token_usage && typeof info.total_token_usage === 'object'
            ? info.total_token_usage
            : null) as Record<string, unknown> | null;
          const last = (info && info.last_token_usage && typeof info.last_token_usage === 'object'
            ? info.last_token_usage
            : null) as Record<string, unknown> | null;
          if (last) {
            peakContextTokens = Math.max(peakContextTokens, Number(last.input_tokens || 0));
          }
          if (total) {
            const curIn = Math.max(0, Number(total.input_tokens || 0));
            const curCached = Math.max(0, Number(total.cached_input_tokens || 0));
            const curOut = Math.max(0, Number(total.output_tokens || 0));
            const curReas = Math.max(0, Number(total.reasoning_output_tokens || 0));

            threadMax.input = Math.max(threadMax.input, curIn);
            threadMax.cached = Math.max(threadMax.cached, curCached);
            threadMax.output = Math.max(threadMax.output, curOut);
            threadMax.reasoning = Math.max(threadMax.reasoning, curReas);

            const prevAccounted = { ...accountedCumulative };
            const dIn = Math.max(0, curIn - accountedCumulative.input);
            const dCached = Math.max(0, curCached - accountedCumulative.cached);
            const dOut = Math.max(0, curOut - accountedCumulative.output);
            const dReas = Math.max(0, curReas - accountedCumulative.reasoning);

            accountedCumulative.input = Math.max(accountedCumulative.input, curIn);
            accountedCumulative.cached = Math.max(accountedCumulative.cached, curCached);
            accountedCumulative.output = Math.max(accountedCumulative.output, curOut);
            accountedCumulative.reasoning = Math.max(accountedCumulative.reasoning, curReas);

            const cumulativeSignature = `${ts}|${accountedCumulative.input}|${accountedCumulative.cached}|${accountedCumulative.output}|${accountedCumulative.reasoning}`;
            const dedupKey = ts
              ? `legacy_tc|${cumulativeSignature}`
              : `legacy_tc|${getCanonicalRoot()}|${cumulativeSignature}`;

            // 若当前累计快照完全覆盖此前新格式增量，为这些新记录补挂等价 legacy key，防止父子分叉文件重复计费
            if (
              unlinkedModernIndicesSinceLastLegacy.length > 0 &&
              curIn >= prevAccounted.input &&
              curCached >= prevAccounted.cached &&
              curOut >= prevAccounted.output &&
              curReas >= prevAccounted.reasoning
            ) {
              for (const idx of unlinkedModernIndicesSinceLastLegacy) {
                const rec = usages[idx];
                if (rec) {
                  rec.coveredByKeys = Array.from(new Set([...(rec.coveredByKeys ?? []), dedupKey]));
                }
              }
              unlinkedModernIndicesSinceLastLegacy.length = 0;
            }

            if (dIn + dCached + dOut + dReas > 0) {
              if (!seenInFile.has(dedupKey)) {
                seenInFile.add(dedupKey);
                const usageIdx = usages.length;
                usages.push({
                  dedupKey,
                  timestamp: ts,
                  model,
                  input: dIn,
                  cached: dCached,
                  output: dOut,
                  reasoning: dReas,
                });
                lastTurnLegacySlot = {
                  usageIdx,
                  turnIdx: turnCount,
                  ts,
                  input: dIn,
                  cached: dCached,
                  output: dOut,
                  reasoning: dReas,
                  curTotal: { ...accountedCumulative },
                };
                if (!last) {
                  peakContextTokens = Math.max(peakContextTokens, dIn);
                }
              }
            }
          }
        } else if (type === 'response_item') {
          const itemType = payload.type;
          if (itemType === 'message' && payload.role === 'user') {
            lastTurnLegacySlot = null;
          }
          if (itemType === 'message' && payload.role === 'user' && !firstUserPrompt && Array.isArray(payload.content)) {
            for (const block of payload.content as Array<Record<string, unknown>>) {
              if (typeof block.text === 'string') {
                const trimmedText = block.text.trim();
                // 跳过系统自动注入的 AGENTS.md 规范块与 XML 环境上下文块，提取用户真实的首句提问
                if (
                  trimmedText &&
                  !trimmedText.startsWith('<') &&
                  !trimmedText.startsWith('# AGENTS.md') &&
                  !trimmedText.includes('<INSTRUCTIONS>')
                ) {
                  firstUserPrompt = trimmedText;
                  break;
                }
              }
            }
          } else if (
            itemType === 'custom_tool_call' ||
            itemType === 'function_call' ||
            itemType === 'local_shell_call'
          ) {
            const toolName =
              typeof payload.name === 'string'
                ? payload.name
                : itemType === 'local_shell_call'
                  ? 'shell'
                  : 'tool';
            const rawArgs =
              typeof payload.input === 'string'
                ? payload.input
                : typeof payload.arguments === 'string'
                  ? payload.arguments
                  : JSON.stringify(payload.action || payload.input || '');
            const callIdVal =
              typeof payload.call_id === 'string' && payload.call_id
                ? payload.call_id
                : typeof payload.id === 'string' && payload.id
                  ? payload.id
                  : undefined;
            toolCalls.push(
              RiskDetector.toSample(
                toolName,
                rawArgs,
                ts || new Date().toISOString(),
                callIdVal
              )
            );
          }
        }
      },
      CodexLogParser.SKIP_LINE_RE
    );

    if (rowCount === 0) {
      return null;
    }

    let mtimeMs = Date.now();
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      // 忽略读取文件状态异常
    }

    for (const u of usages) {
      if (!u.timestamp) {
        u.timestamp = updatedAt || startedAt;
      }
    }

    // 仅当超大文件真正发生截断时，用累计值与文件内已读记录之差补齐缺失部分
    const truncationGap = { input: 0, cached: 0, output: 0, reasoning: 0 };
    if (truncated) {
      const sum = usages.reduce(
        (acc, u) => ({
          input: acc.input + u.input,
          cached: acc.cached + u.cached,
          output: acc.output + u.output,
          reasoning: acc.reasoning + u.reasoning,
        }),
        { input: 0, cached: 0, output: 0, reasoning: 0 }
      );
      truncationGap.input = Math.max(0, threadMax.input - sum.input);
      truncationGap.cached = Math.max(0, threadMax.cached - sum.cached);
      truncationGap.output = Math.max(0, threadMax.output - sum.output);
      truncationGap.reasoning = Math.max(0, threadMax.reasoning - sum.reasoning);
    }

    const projectName = FileScanHelper.extractProjectName(projectPath);
    const fallbackIso = new Date(mtimeMs).toISOString();

    const effectiveTreeRootId = forkParentId || (isFork && rootSessionId === fileStem ? fileStem.split('_')[0] : rootSessionId);
    // 仅当分叉文件缺少独立 session_meta.id，或旧式 <parent>_<seq> 复制了父会话 ID 时才回退 fileStem；独立子代理保留自身唯一 ID 以对齐实时钩子去重
    const sharesLegacyParentId =
      isFork &&
      !forkParentId &&
      fileStem.includes('_') &&
      Boolean(explicitMetaId) &&
      fileStem.split('_')[0].endsWith(explicitMetaId) &&
      fileStem !== explicitMetaId;
    const resolvedSessionId =
      explicitMetaId && explicitMetaId !== forkParentId && !sharesLegacyParentId ? explicitMetaId : fileStem;

    return {
      fileStem,
      isFork,
      sessionId: resolvedSessionId,
      rootSessionId: effectiveTreeRootId,
      projectPath,
      model,
      title: FileScanHelper.cleanTitle(titleMap.get(rootSessionId) || firstUserPrompt, `Codex · ${projectName}`),
      firstUserPrompt,
      startedAt: startedAt || fallbackIso,
      updatedAt: updatedAt || fallbackIso,
      mtimeMs,
      turnCount: Math.max(1, turnCount),
      contextWindowLimit,
      peakContextTokens,
      usages,
      toolCalls,
      truncated: truncated || undefined,
      truncationGap,
    };
  }
}
