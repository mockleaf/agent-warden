import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAgentCatalogItem } from '../../shared/agentCatalog.js';
import { AgentProvider, SessionDailyBucket, SessionSummary } from '../../shared/types.js';
import { FileScanHelper } from './FileScanHelper.js';
import { PricingCalculator } from './PricingCalculator.js';
import { SessionRiskTracker } from './SessionRiskTracker.js';

interface SeenClaudeUsageSnapshot {
  uncached: number;
  cached: number;
  out: number;
  reasoning: number;
}

/**
 * Claude Code 及同源/混合 JSONL 会话日志解析器：
 * - 原生支持 Claude Code (~/.claude/projects)、CodeBuddy、Qoder 以及 Qwen Code（同时兼容 Claude 消息格式与原生 ChatRecordingService 格式）；
 * - 流式同消息多行写入按增量更新（Last-Write-Wins），确保最终完整 output_tokens 不被首行初始值截断；
 * - 递归发现并去重合并同会话目录下的 subagents/** /*.jsonl 子代理账单与风险，签名感知子文件增删。
 */
export class ClaudeLogParser {
  private readonly projectRoots: string[];
  private readonly extraQwenTmpRoots: string[];
  private readonly provider: AgentProvider;
  private readonly defaultModel: string;

  constructor(
    claudeHome = path.join(os.homedir(), '.claude'),
    provider: AgentProvider = 'claude',
    defaultModel = 'claude-sonnet-4',
    extraHomes: string[] = []
  ) {
    this.provider = provider;
    this.defaultModel = defaultModel;
    const homes = [claudeHome, ...extraHomes];
    this.projectRoots = homes.map((h) => path.join(h, 'projects'));
    this.extraQwenTmpRoots = provider === 'qwen-code' ? homes.map((h) => path.join(h, 'tmp')) : [];
  }

  /**
   * 查找主会话文件对应的全部 subagents/*.jsonl 子代理日志（按文件名稳定排序）
   */
  public static findSubagentFiles(parentFilePath: string): string[] {
    if (!parentFilePath.endsWith('.jsonl') || /[\\/]subagents[\\/]/.test(parentFilePath)) {
      return [];
    }
    const stem = path.basename(parentFilePath, '.jsonl');
    const subDir = path.join(path.dirname(parentFilePath), stem, 'subagents');
    if (!fs.existsSync(subDir)) {
      return [];
    }
    return FileScanHelper.collectFilesBySuffix(subDir, '.jsonl', 3)
      .map((f) => path.resolve(f))
      .sort();
  }

  /**
   * 计算主会话及其全部关联 subagents 文件的联合修改时间
   */
  public static getEffectiveMtimeMs(filePath: string): number {
    let maxMtime = 0;
    try {
      maxMtime = fs.statSync(filePath).mtimeMs;
    } catch {
      return 0;
    }
    if (!filePath.endsWith('.jsonl') || /[\\/]subagents[\\/]/.test(filePath)) {
      return maxMtime;
    }
    const stem = path.basename(filePath, '.jsonl');
    const subDir = path.join(path.dirname(filePath), stem, 'subagents');
    try {
      const dirStat = fs.statSync(subDir, { throwIfNoEntry: false });
      if (dirStat) {
        maxMtime = Math.max(maxMtime, dirStat.mtimeMs);
        for (const subFile of ClaudeLogParser.findSubagentFiles(filePath)) {
          const st = fs.statSync(subFile, { throwIfNoEntry: false });
          if (st && st.mtimeMs > maxMtime) {
            maxMtime = st.mtimeMs;
          }
        }
      }
    } catch {
      // 忽略子代理目录状态异常
    }
    return maxMtime;
  }

  /**
   * 生成包含父文件及所有子代理文件列表、大小与修改时间的精确缓存签名（删除子代理目录或嵌套子文件时立即使旧缓存失效）
   */
  public static getCacheSignature(filePath: string): string {
    try {
      const parentStat = fs.statSync(filePath);
      const parts = [`${parentStat.mtimeMs}:${parentStat.size}`];
      for (const subFile of ClaudeLogParser.findSubagentFiles(filePath)) {
        const st = fs.statSync(subFile, { throwIfNoEntry: false });
        if (st) {
          parts.push(`${path.basename(subFile)}:${st.mtimeMs}:${st.size}`);
        }
      }
      return parts.join('|');
    } catch {
      return '';
    }
  }

  /**
   * 列出所有会话入口日志：
   * - 任意层级的 <id>/subagents/** /*.jsonl 若对应父文件 <id>.jsonl 存在则跳过独立扫描，避免嵌套子代理重复计费；
   * - Qwen Code 额外扫描 chats/*.json 与 ~/.qwen/tmp/** /chats/*.json 原生会话格式。
   */
  public listSessionFiles(): string[] {
    const all: string[] = [];
    const seen = new Set<string>();

    const addIfEntry = (rawFile: string) => {
      const resolved = path.resolve(rawFile);
      const subMatch = /^(.*)[\\/]subagents[\\/].+\.jsonl$/.exec(resolved);
      if (subMatch) {
        const parentCandidate = `${subMatch[1]}.jsonl`;
        if (fs.existsSync(parentCandidate)) {
          return;
        }
      }
      if (!seen.has(resolved)) {
        seen.add(resolved);
        all.push(resolved);
      }
    };

    for (const root of this.projectRoots) {
      for (const f of FileScanHelper.collectFilesBySuffix(root, '.jsonl')) {
        addIfEntry(f);
      }
      if (this.provider === 'qwen-code') {
        for (const f of FileScanHelper.collectFilesBySuffix(root, '.json', 5)) {
          if (/[\\/]chats[\\/]/.test(f)) {
            addIfEntry(f);
          }
        }
      }
    }

    for (const tmpRoot of this.extraQwenTmpRoots) {
      for (const f of FileScanHelper.collectFilesBySuffix(tmpRoot, '.jsonl', 5)) {
        if (/[\\/]chats[\\/]/.test(f)) addIfEntry(f);
      }
      for (const f of FileScanHelper.collectFilesBySuffix(tmpRoot, '.json', 5)) {
        if (/[\\/]chats[\\/]/.test(f)) addIfEntry(f);
      }
    }

    return all;
  }

  /**
   * 解析单个会话文件及其关联的所有 subagents 子代理日志
   */
  public parseSessionFile(filePath: string, loopThreshold: number): SessionSummary | null {
    const effectiveMtimeMs = ClaudeLogParser.getEffectiveMtimeMs(filePath);
    const mtimeIso = effectiveMtimeMs > 0 ? new Date(effectiveMtimeMs).toISOString() : new Date().toISOString();

    if (filePath.endsWith('.json')) {
      return this.parseQwenChatJsonFile(filePath, loopThreshold, mtimeIso, effectiveMtimeMs);
    }

    let sessionId = path.basename(filePath, '.jsonl');
    let projectPath = 'unknown';
    let primaryModel = '';
    let fallbackSubModel = '';
    let startedAt = '';
    let updatedAt = '';
    let firstPrompt = '';
    let subFirstPrompt = '';
    let turnCount = 0;
    let uncachedInput = 0;
    let cachedInput = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let peakContextTokens = 0;
    let totalCostUsd = 0;
    let totalSavedUsd = 0;
    let totalRowCount = 0;
    let anyTruncated = false;

    const seenUsageMap = new Map<string, SeenClaudeUsageSnapshot>();
    const seenToolUseIds = new Set<string>();
    const bucketMap = new Map<string, SessionDailyBucket>();
    const riskTracker = new SessionRiskTracker(sessionId, this.provider, loopThreshold);

    const recordStepUsage = (
      usageKey: string,
      stepModel: string,
      stepUncached: number,
      stepCached: number,
      stepOut: number,
      stepReasoning: number,
      rowTs: string
    ) => {
      let dUncached = Math.max(0, stepUncached);
      let dCached = Math.max(0, stepCached);
      let dOut = Math.max(0, stepOut);
      let dReasoning = Math.max(0, stepReasoning);

      if (usageKey) {
        const prev = seenUsageMap.get(usageKey);
        if (prev) {
          // 同一消息流式拆成多行写入时，仅累加比之前更大的新增差值，确保拿到流结束时的完整 output_tokens 与 reasoning
          dUncached = Math.max(0, dUncached - prev.uncached);
          dCached = Math.max(0, dCached - prev.cached);
          dOut = Math.max(0, dOut - prev.out);
          dReasoning = Math.max(0, dReasoning - prev.reasoning);
          prev.uncached = Math.max(prev.uncached, stepUncached);
          prev.cached = Math.max(prev.cached, stepCached);
          prev.out = Math.max(prev.out, stepOut);
          prev.reasoning = Math.max(prev.reasoning, stepReasoning);
        } else {
          seenUsageMap.set(usageKey, { uncached: dUncached, cached: dCached, out: dOut, reasoning: dReasoning });
        }
      }

      peakContextTokens = Math.max(peakContextTokens, stepUncached + stepCached);
      if (dUncached + dCached + dOut <= 0) {
        reasoningTokens += dReasoning;
        return;
      }

      uncachedInput += dUncached;
      cachedInput += dCached;
      outputTokens += dOut;
      reasoningTokens += dReasoning;

      const stepCost = PricingCalculator.calculateRawCost(stepModel, dUncached, dCached, dOut);
      totalCostUsd += stepCost.estimatedCostUsd;
      totalSavedUsd += stepCost.cacheSavedUsd;

      const bucketTs = rowTs || updatedAt || startedAt || mtimeIso;
      FileScanHelper.appendDailyBucket(
        bucketMap,
        bucketTs,
        dUncached + dCached + dOut,
        stepCost.estimatedCostUsd,
        stepCost.cacheSavedUsd
      );
    };

    const consumeQwenNativeRow = (
      row: Record<string, unknown>,
      ts: string,
      currentFileModel: string,
      isSubagent: boolean,
      tracker: SessionRiskTracker,
      fileScope: string
    ): string => {
      let resolvedModel = currentFileModel;
      if (typeof row.model === 'string' && row.model) {
        resolvedModel = row.model;
        if (!isSubagent) primaryModel = row.model;
        else if (!fallbackSubModel) fallbackSubModel = row.model;
      }

      const roleType = String(row.type ?? row.role ?? '').toLowerCase();
      if (roleType === 'user') {
        if (!isSubagent) turnCount += 1;
        const txt = ClaudeLogParser.extractQwenRowText(row);
        if (txt) {
          if (!isSubagent && !firstPrompt) firstPrompt = txt;
          else if (isSubagent && !subFirstPrompt) subFirstPrompt = txt;
        }
      }

      const qwenUsage = ClaudeLogParser.extractQwenNativeUsage(row);
      if (qwenUsage) {
        const msgId = typeof row.id === 'string' ? row.id : '';
        recordStepUsage(
          msgId ? `qwen:${fileScope}:${msgId}` : '',
          resolvedModel,
          qwenUsage.uncached,
          qwenUsage.cached,
          qwenUsage.out,
          qwenUsage.thoughts,
          ts
        );
      }

      ClaudeLogParser.consumeQwenNativeTools(row, ts || mtimeIso, seenToolUseIds, tracker);
      return resolvedModel;
    };

    const consumeTranscript = (targetPath: string, isSubagent: boolean, tracker: SessionRiskTracker): void => {
      let currentFileModel = primaryModel || this.defaultModel;
      const scanRes = FileScanHelper.forEachJsonLine(targetPath, (row) => {
        const ts = typeof row.timestamp === 'string' ? row.timestamp : '';
        if (ts) {
          if (!startedAt || ts < startedAt) startedAt = ts;
          if (!updatedAt || ts > updatedAt) updatedAt = ts;
        }
        if (!isSubagent && typeof row.sessionId === 'string' && row.sessionId) {
          sessionId = row.sessionId;
        }
        const cwdVal = typeof row.cwd === 'string' && row.cwd ? row.cwd : typeof row.projectRoot === 'string' ? row.projectRoot : '';
        if (cwdVal && (projectPath === 'unknown' || !isSubagent)) {
          projectPath = cwdVal;
        }

        const message = (row.message && typeof row.message === 'object' ? row.message : null) as Record<
          string,
          unknown
        > | null;
        if (!message) {
          currentFileModel = consumeQwenNativeRow(row, ts, currentFileModel, isSubagent, tracker, targetPath);
          return;
        }

        if (message.role === 'user') {
          const content = message.content;
          const isTypedPrompt =
            typeof content === 'string' ||
            (Array.isArray(content) && (content as Array<Record<string, unknown>>).some((b) => b.type === 'text'));
          if (!isSubagent && isTypedPrompt) {
            turnCount += 1;
          }
          const extractedPrompt =
            typeof content === 'string'
              ? content
              : Array.isArray(content)
                ? ((
                    (content as Array<Record<string, unknown>>).find(
                      (b) => b.type === 'text' && typeof b.text === 'string' && b.text.trim()
                    )?.text as string | undefined
                  ) ?? '')
                : '';
          if (extractedPrompt) {
            if (!isSubagent && !firstPrompt) firstPrompt = extractedPrompt;
            else if (isSubagent && !subFirstPrompt) subFirstPrompt = extractedPrompt;
          }
        }

        if (typeof message.model === 'string' && message.model) {
          currentFileModel = message.model;
          if (!isSubagent) primaryModel = message.model;
          else if (!fallbackSubModel) fallbackSubModel = message.model;
        }

        const usage = (message.usage && typeof message.usage === 'object' ? message.usage : null) as Record<
          string,
          unknown
        > | null;
        if (usage) {
          const messageId = typeof message.id === 'string' ? message.id : '';
          const requestId = typeof row.requestId === 'string' ? row.requestId : '';
          const usageKey = messageId
            ? requestId
              ? `${messageId}:${requestId}`
              : `${targetPath}:${messageId}`
            : '';

          const inp = Math.max(0, Number(usage.input_tokens || 0));
          const cacheRead = Math.max(0, Number(usage.cache_read_input_tokens || 0));
          const cacheCreate = Math.max(0, Number(usage.cache_creation_input_tokens || 0));
          const out = Math.max(0, Number(usage.output_tokens || 0));

          recordStepUsage(usageKey, currentFileModel, inp + cacheCreate, cacheRead, out, 0, ts);
        }

        if (Array.isArray(message.content)) {
          for (const block of message.content as Array<Record<string, unknown>>) {
            if (block.type !== 'tool_use') continue;
            const toolUseId = typeof block.id === 'string' ? block.id : '';
            if (toolUseId && seenToolUseIds.has(toolUseId)) continue;
            if (toolUseId) seenToolUseIds.add(toolUseId);
            tracker.consume(
              typeof block.name === 'string' ? block.name : 'claude_tool',
              JSON.stringify(block.input || {}),
              ts || mtimeIso
            );
          }
        }
      });

      totalRowCount += scanRes.rowCount;
      if (scanRes.truncated) anyTruncated = true;
    };

    consumeTranscript(filePath, false, riskTracker);

    const seenSubTags = new Set<string>();
    for (const subFile of ClaudeLogParser.findSubagentFiles(filePath)) {
      const baseStem = path.basename(subFile, '.jsonl');
      let subTag = baseStem;
      let dupSeq = 1;
      while (seenSubTags.has(subTag)) {
        dupSeq += 1;
        subTag = `${baseStem}-${dupSeq}`;
      }
      seenSubTags.add(subTag);

      const subTracker = new SessionRiskTracker(sessionId, this.provider, loopThreshold, 100, subTag);
      consumeTranscript(subFile, true, subTracker);
      riskTracker.mergeFrom(subTracker);
    }

    if (totalRowCount === 0) {
      return null;
    }

    const isActive = effectiveMtimeMs > 0 && Date.now() - effectiveMtimeMs < 15 * 60 * 1000;
    const model = primaryModel || fallbackSubModel || this.defaultModel;
    const totalInput = uncachedInput + cachedInput;
    const rateInfo = PricingCalculator.getRateForModel(model);
    const projectName = FileScanHelper.extractProjectName(projectPath);
    const providerLabel = getAgentCatalogItem(this.provider).label;
    const title = FileScanHelper.cleanTitle(firstPrompt || subFirstPrompt, `${providerLabel} · ${projectName}`);
    const finalizedRisks = riskTracker.finalizeSummaryFields(projectName, sessionId);

    return {
      id: sessionId,
      provider: this.provider,
      title,
      projectPath,
      projectName,
      model,
      startedAt: startedAt || mtimeIso,
      updatedAt: updatedAt || mtimeIso,
      isActive,
      turnCount: Math.max(1, turnCount),
      toolCallCount: riskTracker.getCallCount(),
      inputTokens: totalInput,
      cachedInputTokens: cachedInput,
      outputTokens,
      reasoningTokens,
      totalTokens: totalInput + outputTokens,
      contextWindowLimit: rateInfo.contextWindow,
      peakContextTokens,
      estimatedCostUsd: Number(totalCostUsd.toFixed(4)),
      cacheSavedUsd: Number(totalSavedUsd.toFixed(4)),
      dailyBuckets: Array.from(bucketMap.values()),
      usageTruncated: anyTruncated || undefined,
      ...finalizedRisks,
    };
  }

  /**
   * 解析 Qwen Code ChatRecordingService 保存的单文件 chats/session-*.json
   */
  private parseQwenChatJsonFile(
    filePath: string,
    loopThreshold: number,
    mtimeIso: string,
    mtimeMs: number
  ): SessionSummary | null {
    const raw = FileScanHelper.readBoundedJsonFile<Record<string, unknown>>(filePath);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    const sessionId =
      (typeof raw.sessionId === 'string' && raw.sessionId) ||
      (typeof raw.id === 'string' && raw.id) ||
      path.basename(filePath, '.json');
    const projectPath =
      (typeof raw.cwd === 'string' && raw.cwd) ||
      (typeof raw.projectRoot === 'string' && raw.projectRoot) ||
      'unknown';
    let model = typeof raw.model === 'string' && raw.model ? raw.model : this.defaultModel;
    let startedAt = FileScanHelper.normalizeIsoTimestamp(raw.startTime ?? raw.createdAt ?? raw.timestamp) || '';
    let updatedAt = FileScanHelper.normalizeIsoTimestamp(raw.lastUpdated ?? raw.updatedAt ?? raw.timestamp) || startedAt;
    let firstPrompt = '';
    let turnCount = 0;
    let uncachedInput = 0;
    let cachedInput = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let peakContextTokens = 0;
    let totalCostUsd = 0;
    let totalSavedUsd = 0;

    const bucketMap = new Map<string, SessionDailyBucket>();
    const riskTracker = new SessionRiskTracker(sessionId, this.provider, loopThreshold);
    const seenToolIds = new Set<string>();
    const messages = Array.isArray(raw.messages) ? (raw.messages as Array<Record<string, unknown>>) : [];

    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      const ts = FileScanHelper.normalizeIsoTimestamp(msg.timestamp ?? msg.createdAt) || updatedAt || mtimeIso;
      if (ts) {
        if (!startedAt || ts < startedAt) startedAt = ts;
        if (!updatedAt || ts > updatedAt) updatedAt = ts;
      }
      if (typeof msg.model === 'string' && msg.model) model = msg.model;
      const mType = String(msg.type ?? msg.role ?? '').toLowerCase();
      if (mType === 'user') {
        turnCount += 1;
        const txt = ClaudeLogParser.extractQwenRowText(msg);
        if (!firstPrompt && txt) firstPrompt = txt;
      }
      const u = ClaudeLogParser.extractQwenNativeUsage(msg);
      if (u && u.uncached + u.cached + u.out > 0) {
        uncachedInput += u.uncached;
        cachedInput += u.cached;
        outputTokens += u.out;
        reasoningTokens += u.thoughts;
        peakContextTokens = Math.max(peakContextTokens, u.uncached + u.cached);
        const stepCost = PricingCalculator.calculateRawCost(model, u.uncached, u.cached, u.out);
        totalCostUsd += stepCost.estimatedCostUsd;
        totalSavedUsd += stepCost.cacheSavedUsd;
        FileScanHelper.appendDailyBucket(
          bucketMap,
          ts,
          u.uncached + u.cached + u.out,
          stepCost.estimatedCostUsd,
          stepCost.cacheSavedUsd
        );
      }
      ClaudeLogParser.consumeQwenNativeTools(msg, ts, seenToolIds, riskTracker);
    }

    if (uncachedInput + cachedInput + outputTokens === 0 && riskTracker.getCallCount() === 0) {
      return null;
    }

    const projectName = FileScanHelper.extractProjectName(projectPath);
    const providerLabel = getAgentCatalogItem(this.provider).label;
    const title = FileScanHelper.cleanTitle(firstPrompt, `${providerLabel} · ${projectName}`);
    const finalizedRisks = riskTracker.finalizeSummaryFields(projectName, sessionId);
    const rateInfo = PricingCalculator.getRateForModel(model);

    return {
      id: sessionId,
      provider: this.provider,
      title,
      projectPath,
      projectName,
      model,
      startedAt: startedAt || mtimeIso,
      updatedAt: updatedAt || mtimeIso,
      isActive: mtimeMs > 0 && Date.now() - mtimeMs < 15 * 60 * 1000,
      turnCount: Math.max(1, turnCount),
      toolCallCount: riskTracker.getCallCount(),
      inputTokens: uncachedInput + cachedInput,
      cachedInputTokens: cachedInput,
      outputTokens,
      reasoningTokens,
      totalTokens: uncachedInput + cachedInput + outputTokens,
      contextWindowLimit: rateInfo.contextWindow,
      peakContextTokens,
      estimatedCostUsd: Number(totalCostUsd.toFixed(4)),
      cacheSavedUsd: Number(totalSavedUsd.toFixed(4)),
      dailyBuckets: Array.from(bucketMap.values()),
      ...finalizedRisks,
    };
  }

  private static extractQwenNativeUsage(
    row: Record<string, unknown>
  ): { uncached: number; cached: number; out: number; thoughts: number } | null {
    const tokens = row.tokens && typeof row.tokens === 'object' ? (row.tokens as Record<string, unknown>) : null;
    if (tokens) {
      const inp = Math.max(0, Number(tokens.input ?? tokens.prompt ?? 0));
      const cached = Math.max(0, Number(tokens.cached ?? tokens.cacheRead ?? 0));
      const rawOut = Math.max(0, Number(tokens.output ?? tokens.candidates ?? 0));
      const thoughts = Math.max(0, Number(tokens.thoughts ?? tokens.reasoning ?? 0));
      const uncached = inp >= cached ? inp - cached : inp;
      const out = rawOut + thoughts;
      if (uncached + cached + out > 0) {
        return { uncached, cached, out, thoughts };
      }
    }

    const meta =
      row.usageMetadata && typeof row.usageMetadata === 'object'
        ? (row.usageMetadata as Record<string, unknown>)
        : null;
    if (meta) {
      const prompt = Math.max(0, Number(meta.promptTokenCount ?? 0));
      const cached = Math.max(0, Number(meta.cachedContentTokenCount ?? 0));
      const cand = Math.max(0, Number(meta.candidatesTokenCount ?? 0));
      const thoughts = Math.max(0, Number(meta.thoughtsTokenCount ?? 0));
      const uncached = prompt >= cached ? prompt - cached : prompt;
      const out = cand + thoughts;
      if (uncached + cached + out > 0) {
        return { uncached, cached, out, thoughts };
      }
    }

    return null;
  }

  private static extractQwenRowText(row: Record<string, unknown>): string {
    if (typeof row.content === 'string') return row.content.trim();
    if (typeof row.text === 'string') return row.text.trim();
    const parts = Array.isArray(row.parts)
      ? (row.parts as Array<Record<string, unknown>>)
      : Array.isArray(row.content)
        ? (row.content as Array<Record<string, unknown>>)
        : [];
    for (const p of parts) {
      if (p && typeof p === 'object' && typeof p.text === 'string' && p.text.trim()) {
        return p.text.trim();
      }
    }
    return '';
  }

  private static consumeQwenNativeTools(
    row: Record<string, unknown>,
    tsIso: string,
    seenToolIds: Set<string>,
    tracker: SessionRiskTracker
  ): void {
    if (Array.isArray(row.toolCalls)) {
      for (const tc of row.toolCalls as Array<Record<string, unknown>>) {
        if (!tc || typeof tc !== 'object') continue;
        const id = typeof tc.id === 'string' ? tc.id : '';
        if (id && seenToolIds.has(id)) continue;
        if (id) seenToolIds.add(id);
        const name = typeof tc.name === 'string' ? tc.name : 'tool';
        const args = tc.args ?? tc.arguments ?? tc.input ?? {};
        tracker.consume(name, typeof args === 'string' ? args : JSON.stringify(args), tsIso);
      }
    }
    const parts = Array.isArray(row.parts) ? (row.parts as Array<Record<string, unknown>>) : [];
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const fc = part.functionCall && typeof part.functionCall === 'object' ? (part.functionCall as Record<string, unknown>) : null;
      if (fc) {
        const id = typeof fc.id === 'string' ? fc.id : '';
        if (id && seenToolIds.has(id)) continue;
        if (id) seenToolIds.add(id);
        const name = typeof fc.name === 'string' ? fc.name : 'tool';
        const args = fc.args ?? fc.arguments ?? fc.input ?? {};
        tracker.consume(name, typeof args === 'string' ? args : JSON.stringify(args), tsIso);
      }
    }
  }
}
