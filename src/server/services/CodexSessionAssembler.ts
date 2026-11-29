import { SessionDailyBucket, SessionSummary } from '../../shared/types.js';
import { CodexRawSession } from './CodexLogParser.js';
import { FileScanHelper } from './FileScanHelper.js';
import { PricingCalculator } from './PricingCalculator.js';
import { RiskDetector, ToolCallSample } from './RiskDetector.js';

/**
 * Codex 会话账单组装器：跨文件按 response_id / call_id 全局去重，并按每条记录自身时间戳拆分每日消耗
 */
export class CodexSessionAssembler {
  private static readonly ACTIVE_WINDOW_MS = 15 * 60 * 1000;

  /**
   * 将所有 Codex 原始文件素材组装为标准会话摘要（父会话优先认领共享记录，子分叉只计自身新增部分）
   */
  public static assemble(raws: CodexRawSession[], loopThreshold: number): SessionSummary[] {
    const ordered = [...raws].sort((a, b) => {
      if (a.isFork !== b.isFork) return a.isFork ? 1 : -1;
      const byTime = a.startedAt.localeCompare(b.startedAt);
      return byTime !== 0 ? byTime : a.fileStem.localeCompare(b.fileStem);
    });

    const seenUsage = new Set<string>();
    const seenCalls = new Set<string>();
    const results: SessionSummary[] = [];

    for (const raw of ordered) {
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
        const stepCost = PricingCalculator.calculateCost(usedModel, uncachedPart, cac, out);
        totalCostUsd += stepCost.estimatedCostUsd;
        totalSavedUsd += stepCost.cacheSavedUsd;

        const dayKey = FileScanHelper.toLocalDateKey(dateIso) || FileScanHelper.toLocalDateKey(raw.updatedAt);
        if (!dayKey) return;
        const existing = bucketMap.get(dayKey);
        if (existing) {
          existing.tokens += inp + out;
          existing.costUsd = Number((existing.costUsd + stepCost.estimatedCostUsd).toFixed(4));
          existing.savedUsd = Number((existing.savedUsd + stepCost.cacheSavedUsd).toFixed(4));
        } else {
          bucketMap.set(dayKey, {
            date: dayKey,
            tokens: inp + out,
            costUsd: stepCost.estimatedCostUsd,
            savedUsd: stepCost.cacheSavedUsd,
          });
        }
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

      for (const u of raw.usages) {
        if (seenUsage.has(u.dedupKey)) continue;
        seenUsage.add(u.dedupKey);
        input += u.input;
        cached += u.cached;
        output += u.output;
        reasoning += u.reasoning;
        addBucket(u.timestamp || raw.updatedAt, u.model || raw.model, u.input, u.cached, u.output);
      }

      const ownCalls: ToolCallSample[] = raw.toolCalls.filter((c) => {
        const key = c.callId || `${c.timestamp}|${c.toolName}|${c.rawInput.slice(0, 200)}`;
        if (seenCalls.has(key)) return false;
        seenCalls.add(key);
        return true;
      });

      const rateInfo = PricingCalculator.getRateForModel(raw.model);
      const projectName = FileScanHelper.extractProjectName(raw.projectPath);

      results.push({
        id: raw.sessionId,
        provider: 'codex',
        title: raw.title,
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
        contextWindowLimit: raw.contextWindowLimit || rateInfo.contextWindow,
        peakContextTokens: raw.peakContextTokens,
        estimatedCostUsd: Number(totalCostUsd.toFixed(4)),
        cacheSavedUsd: Number(totalSavedUsd.toFixed(4)),
        dailyBuckets: Array.from(bucketMap.values()),
        riskFindings: RiskDetector.analyzeSessionToolCalls(
          raw.sessionId,
          'codex',
          projectName,
          ownCalls,
          loopThreshold
        ),
      });
    }

    return results;
  }
}
