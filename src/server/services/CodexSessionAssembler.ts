import crypto from 'node:crypto';
import { SessionDailyBucket, SessionSummary } from '../../shared/types.js';
import { CodexRawSession } from './CodexLogParser.js';
import { FileScanHelper } from './FileScanHelper.js';
import { PricingCalculator } from './PricingCalculator.js';
import { ToolCallSample } from './RiskDetector.js';
import { SessionRiskTracker } from './SessionRiskTracker.js';

/**
 * Codex 会话账单组装器：
 * 按 rootSessionId 分叉树隔离 response_id / call_id 去重（防止兼容模型跨无关会话共用 call_0 吞掉高危工具风险），
 * 并按每条记录自身时间戳拆分每日消耗。
 */
export class CodexSessionAssembler {
  private static readonly ACTIVE_WINDOW_MS = 15 * 60 * 1000;

  public static assemble(
    raws: CodexRawSession[],
    loopThreshold: number,
    latestTitleMap?: Map<string, string>
  ): SessionSummary[] {
    // 沿 sessionId -> rootSessionId 父链向上收敛至最终根 ID 与分叉深度，彻底解决 A -> B -> C 多级分叉重复计费
    const parentLink = new Map<string, string>();
    for (const r of raws) {
      if (r.rootSessionId && r.rootSessionId !== r.sessionId) {
        parentLink.set(r.sessionId, r.rootSessionId);
      }
    }
    const resolveTreeMeta = (raw: CodexRawSession): { ultimateRootId: string; depth: number } => {
      let cur = raw.rootSessionId || raw.sessionId;
      let depth = raw.isFork ? 1 : 0;
      const visited = new Set<string>([raw.sessionId, cur]);
      while (parentLink.has(cur)) {
        const next = parentLink.get(cur)!;
        if (visited.has(next)) break;
        visited.add(next);
        cur = next;
        depth += 1;
      }
      return { ultimateRootId: cur, depth };
    };
    const metaByRaw = new Map<CodexRawSession, { ultimateRootId: string; depth: number }>();
    for (const r of raws) {
      metaByRaw.set(r, resolveTreeMeta(r));
    }

    const ordered = [...raws].sort((a, b) => {
      const ma = metaByRaw.get(a)!;
      const mb = metaByRaw.get(b)!;
      if (ma.depth !== mb.depth) return ma.depth - mb.depth;
      if (a.isFork !== b.isFork) return a.isFork ? 1 : -1;
      const byTime = a.startedAt.localeCompare(b.startedAt);
      return byTime !== 0 ? byTime : a.fileStem.localeCompare(b.fileStem);
    });

    const seenUsageByTree = new Map<string, Set<string>>();
    const seenCallsByTree = new Map<string, Set<string>>();
    const results: SessionSummary[] = [];

    for (const raw of ordered) {
      const treeKey = metaByRaw.get(raw)!.ultimateRootId;
      let seenUsage = seenUsageByTree.get(treeKey);
      if (!seenUsage) {
        seenUsage = new Set<string>();
        seenUsageByTree.set(treeKey, seenUsage);
      }
      let seenCalls = seenCallsByTree.get(treeKey);
      if (!seenCalls) {
        seenCalls = new Set<string>();
        seenCallsByTree.set(treeKey, seenCalls);
      }

      let input = raw.truncationGap.input;
      let cached = raw.truncationGap.cached;
      let output = raw.truncationGap.output;
      let reasoning = raw.truncationGap.reasoning;
      let totalCostUsd = 0;
      let totalSavedUsd = 0;
      const bucketMap = new Map<string, SessionDailyBucket>();

      const addBucket = (dateIso: string, usedModel: string, inp: number, cac: number, out: number) => {
        if (inp + out <= 0) return;
        const uncachedPart = Math.max(0, inp - cac);
        const stepCost = PricingCalculator.calculateRawCost(usedModel, uncachedPart, cac, out);
        totalCostUsd += stepCost.estimatedCostUsd;
        totalSavedUsd += stepCost.cacheSavedUsd;

        const dayKey = FileScanHelper.toLocalDateKey(dateIso) || FileScanHelper.toLocalDateKey(raw.updatedAt);
        FileScanHelper.appendDailyBucket(
          bucketMap,
          dayKey,
          inp + out,
          stepCost.estimatedCostUsd,
          stepCost.cacheSavedUsd
        );
      };

      if (raw.truncationGap.input + raw.truncationGap.output > 0) {
        addBucket(
          raw.startedAt,
          raw.model,
          raw.truncationGap.input,
          raw.truncationGap.cached,
          raw.truncationGap.output
        );
      }

      // 跨文件合并时同时核对 dedupKey 与 coveredByKeys（新旧混合拆分后的覆盖关系），当前文件处理完再统一写入树级 seenUsage，避免同文件内 remainder 与 matched 互吞
      const seenInCurrentFile = new Set<string>();
      const fileCommitKeys: string[] = [];
      for (const u of raw.usages) {
        if (
          seenInCurrentFile.has(u.dedupKey) ||
          seenUsage.has(u.dedupKey) ||
          u.coveredByKeys?.some((legacyKey) => seenUsage.has(legacyKey))
        ) {
          continue;
        }
        seenInCurrentFile.add(u.dedupKey);
        fileCommitKeys.push(u.dedupKey);
        if (u.coveredByKeys) {
          fileCommitKeys.push(...u.coveredByKeys);
        }
        input += u.input;
        cached += u.cached;
        output += u.output;
        reasoning += u.reasoning;
        addBucket(u.timestamp || raw.updatedAt, u.model || raw.model, u.input, u.cached, u.output);
      }
      for (const k of fileCommitKeys) {
        seenUsage.add(k);
      }

      const ownCalls: ToolCallSample[] = raw.toolCalls.filter((c) => {
        const inputDigest = crypto.createHash('sha1').update(c.rawInput).digest('hex');
        const key = c.callId || `${c.timestamp}|${c.toolName}|${inputDigest}`;
        if (seenCalls.has(key)) return false;
        seenCalls.add(key);
        return true;
      });

      const rateInfo = PricingCalculator.getRateForModel(raw.model);
      const projectName = FileScanHelper.extractProjectName(raw.projectPath);
      const liveThreadTitle = latestTitleMap?.get(raw.sessionId) || latestTitleMap?.get(raw.rootSessionId);
      const resolvedTitle = liveThreadTitle
        ? FileScanHelper.cleanTitle(liveThreadTitle, `Codex · ${projectName}`)
        : raw.title;

      const riskTracker = new SessionRiskTracker(raw.sessionId, 'codex', loopThreshold);
      for (const c of ownCalls) {
        riskTracker.consume(
          c.toolName,
          c.rawInput,
          c.timestamp,
          c.fingerprint,
          c.precomputedRisks,
          c.redactedPreview
        );
      }
      const finalizedRisks = riskTracker.finalizeSummaryFields(projectName, raw.sessionId);

      const finalizedBuckets = Array.from(bucketMap.values()).map((b) => ({
        ...b,
        costUsd: Number(b.costUsd.toFixed(4)),
        savedUsd: Number(b.savedUsd.toFixed(4)),
      }));

      results.push({
        id: raw.sessionId,
        provider: 'codex',
        title: resolvedTitle,
        projectPath: raw.projectPath,
        projectName,
        model: raw.model,
        startedAt: raw.startedAt,
        updatedAt: raw.updatedAt,
        isActive: Date.now() - raw.mtimeMs < CodexSessionAssembler.ACTIVE_WINDOW_MS,
        turnCount: raw.turnCount,
        toolCallCount: ownCalls.length,
        inputTokens: input,
        cachedInputTokens: cached,
        outputTokens: output,
        reasoningTokens: reasoning,
        totalTokens: input + output,
        contextWindowLimit: raw.contextWindowLimit > 0 ? raw.contextWindowLimit : rateInfo.contextWindow,
        peakContextTokens: raw.peakContextTokens,
        estimatedCostUsd: Number(totalCostUsd.toFixed(4)),
        cacheSavedUsd: Number(totalSavedUsd.toFixed(4)),
        dailyBuckets: finalizedBuckets,
        usageTruncated: raw.truncated || undefined,
        ...finalizedRisks,
      });
    }

    return results;
  }
}
