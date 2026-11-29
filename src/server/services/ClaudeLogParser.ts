import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionDailyBucket, SessionSummary } from '../../shared/types.js';
import { FileScanHelper } from './FileScanHelper.js';
import { PricingCalculator } from './PricingCalculator.js';
import { RiskDetector, ToolCallSample } from './RiskDetector.js';

/**
 * Claude Code 本地会话日志解析器（读取 ~/.claude/projects 目录下的全部 .jsonl 文件）
 */
export class ClaudeLogParser {
  private readonly claudeHome: string;

  constructor(claudeHome = path.join(os.homedir(), '.claude')) {
    this.claudeHome = claudeHome;
  }

  /**
   * 列出所有 Claude Code 项目会话日志
   */
  public listSessionFiles(): string[] {
    return FileScanHelper.collectFilesBySuffix(path.join(this.claudeHome, 'projects'), '.jsonl');
  }

  /**
   * 解析单个 Claude Code 会话文件。
   * Claude Code 输出一条回复时会把同一条消息按内容块拆成多行写入，每行都带着同一份用量，
   * 因此用量按 message.id + requestId 去重，工具调用按 tool_use.id 去重。
   */
  public parseSessionFile(filePath: string, loopThreshold: number): SessionSummary | null {
    const rows = FileScanHelper.readJsonLines(filePath);
    if (rows.length === 0) {
      return null;
    }

    let sessionId = path.basename(filePath, '.jsonl');
    let projectPath = 'unknown';
    let model = 'claude-sonnet-4';
    let startedAt = '';
    let updatedAt = '';
    let firstPrompt = '';
    let turnCount = 0;
    let uncachedInput = 0;
    let cachedInput = 0;
    let outputTokens = 0;
    let peakContextTokens = 0;
    let totalCostUsd = 0;
    let totalSavedUsd = 0;

    const seenUsageKeys = new Set<string>();
    const seenToolUseIds = new Set<string>();
    const bucketMap = new Map<string, SessionDailyBucket>();
    const toolCalls: ToolCallSample[] = [];

    for (const row of rows) {
      const ts = typeof row.timestamp === 'string' ? row.timestamp : '';
      if (ts) {
        if (!startedAt) startedAt = ts;
        updatedAt = ts;
      }
      if (typeof row.sessionId === 'string') sessionId = row.sessionId;
      if (typeof row.cwd === 'string' && row.cwd) projectPath = row.cwd;

      const message = (row.message && typeof row.message === 'object' ? row.message : null) as Record<
        string,
        unknown
      > | null;
      if (!message) {
        continue;
      }

      if (message.role === 'user') {
        // 只把用户真正输入的文字算作一轮对话，工具返回结果（tool_result）不算
        const content = message.content;
        const isTypedPrompt =
          typeof content === 'string' ||
          (Array.isArray(content) && (content as Array<Record<string, unknown>>).some((b) => b.type === 'text'));
        if (isTypedPrompt) {
          turnCount += 1;
        }
        if (!firstPrompt) {
          if (typeof content === 'string') {
            firstPrompt = content;
          } else if (Array.isArray(content)) {
            const textBlock = (content as Array<Record<string, unknown>>).find(
              (b) => b.type === 'text' && typeof b.text === 'string' && b.text.trim()
            );
            if (textBlock) {
              firstPrompt = textBlock.text as string;
            }
          }
        }
      }

      if (typeof message.model === 'string' && message.model) {
        model = message.model;
      }

      const usage = (message.usage && typeof message.usage === 'object' ? message.usage : null) as Record<
        string,
        unknown
      > | null;
      if (usage) {
        const messageId = typeof message.id === 'string' ? message.id : '';
        const requestId = typeof row.requestId === 'string' ? row.requestId : '';
        const usageKey = messageId ? `${messageId}:${requestId}` : '';

        if (!usageKey || !seenUsageKeys.has(usageKey)) {
          if (usageKey) seenUsageKeys.add(usageKey);
          const inp = Number(usage.input_tokens || 0);
          const cacheRead = Number(usage.cache_read_input_tokens || 0);
          const cacheCreate = Number(usage.cache_creation_input_tokens || 0);
          const out = Number(usage.output_tokens || 0);

          uncachedInput += inp + cacheCreate;
          cachedInput += cacheRead;
          outputTokens += out;
          peakContextTokens = Math.max(peakContextTokens, inp + cacheRead + cacheCreate);

          const stepCost = PricingCalculator.calculateCost(model, inp + cacheCreate, cacheRead, out);
          totalCostUsd += stepCost.estimatedCostUsd;
          totalSavedUsd += stepCost.cacheSavedUsd;

          const dayKey = FileScanHelper.toLocalDateKey(ts);
          if (dayKey && inp + cacheCreate + cacheRead + out > 0) {
            const existing = bucketMap.get(dayKey);
            if (existing) {
              existing.tokens += inp + cacheCreate + cacheRead + out;
              existing.costUsd = Number((existing.costUsd + stepCost.estimatedCostUsd).toFixed(4));
              existing.savedUsd = Number((existing.savedUsd + stepCost.cacheSavedUsd).toFixed(4));
            } else {
              bucketMap.set(dayKey, {
                date: dayKey,
                tokens: inp + cacheCreate + cacheRead + out,
                costUsd: stepCost.estimatedCostUsd,
                savedUsd: stepCost.cacheSavedUsd,
              });
            }
          }
        }
      }

      if (Array.isArray(message.content)) {
        for (const block of message.content as Array<Record<string, unknown>>) {
          if (block.type !== 'tool_use') continue;
          const toolUseId = typeof block.id === 'string' ? block.id : '';
          if (toolUseId && seenToolUseIds.has(toolUseId)) continue;
          if (toolUseId) seenToolUseIds.add(toolUseId);
          toolCalls.push(
            RiskDetector.toSample(
              typeof block.name === 'string' ? block.name : 'claude_tool',
              JSON.stringify(block.input || {}),
              ts || new Date().toISOString(),
              toolUseId || undefined
            )
          );
        }
      }
    }

    let mtimeIso = new Date().toISOString();
    let isActive = false;
    try {
      const stat = fs.statSync(filePath);
      mtimeIso = stat.mtime.toISOString();
      isActive = Date.now() - stat.mtimeMs < 15 * 60 * 1000;
    } catch {
      // 忽略读取状态失败
    }

    const totalInput = uncachedInput + cachedInput;
    const rateInfo = PricingCalculator.getRateForModel(model);
    const projectName = FileScanHelper.extractProjectName(projectPath);
    const title = FileScanHelper.cleanTitle(firstPrompt, `Claude · ${projectName}`);
    const riskFindings = RiskDetector.analyzeSessionToolCalls(
      sessionId,
      'claude',
      projectName,
      toolCalls,
      loopThreshold
    );

    return {
      id: sessionId,
      provider: 'claude',
      title,
      projectPath,
      projectName,
      model,
      startedAt: startedAt || mtimeIso,
      updatedAt: updatedAt || mtimeIso,
      isActive,
      turnCount: Math.max(1, turnCount),
      toolCallCount: toolCalls.length,
      inputTokens: totalInput,
      cachedInputTokens: cachedInput,
      outputTokens,
      reasoningTokens: 0,
      totalTokens: totalInput + outputTokens,
      contextWindowLimit: rateInfo.contextWindow,
      peakContextTokens,
      estimatedCostUsd: Number(totalCostUsd.toFixed(4)),
      cacheSavedUsd: Number(totalSavedUsd.toFixed(4)),
      dailyBuckets: Array.from(bucketMap.values()),
      riskFindings,
    };
  }
}
