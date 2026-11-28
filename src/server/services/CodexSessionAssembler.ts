import { SessionSummary } from '../../shared/types.js';
import { CodexRawSession } from './CodexLogParser.js';
import { FileScanHelper } from './FileScanHelper.js';
import { PricingCalculator } from './PricingCalculator.js';
import { RiskDetector, ToolCallSample } from './RiskDetector.js';

/**
 * Codex 会话账单组装器：跨文件按 response_id / call_id 全局去重，
 * 解决分叉子文件整段复制父会话历史导致的重复计费与重复风险告警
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

      for (const u of raw.usages) {
        if (seenUsage.has(u.dedupKey)) continue;
        seenUsage.add(u.dedupKey);
        input += u.input;
        cached += u.cached;
        output += u.output;
        reasoning += u.reasoning;
      }

      const ownCalls: ToolCallSample[] = raw.toolCalls.filter((c) => {
        const key = c.callId || `${c.timestamp}|${c.toolName}|${c.rawInput.slice(0, 200)}`;
        if (seenCalls.has(key)) return false;
        seenCalls.add(key);
        return true;
      });

      // Codex 的 input_tokens 已包含 cached_input_tokens，计费时拆出未命中缓存部分
      const uncached = Math.max(0, input - cached);
      const costInfo = PricingCalculator.calculateCost(raw.model, uncached, cached, output);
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
        contextWindowLimit: raw.contextWindowLimit || costInfo.contextWindowLimit,
        peakContextTokens: raw.peakContextTokens,
        estimatedCostUsd: costInfo.estimatedCostUsd,
        cacheSavedUsd: costInfo.cacheSavedUsd,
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
