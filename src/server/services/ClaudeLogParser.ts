import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionSummary } from '../../shared/types.js';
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
   * 解析单个 Claude Code 会话文件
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
        turnCount += 1;
        if (!firstPrompt && typeof message.content === 'string') {
          firstPrompt = message.content;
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
        const inp = Number(usage.input_tokens || 0);
        const cacheRead = Number(usage.cache_read_input_tokens || 0);
        const cacheCreate = Number(usage.cache_creation_input_tokens || 0);
        const out = Number(usage.output_tokens || 0);

        uncachedInput += inp + cacheCreate;
        cachedInput += cacheRead;
        outputTokens += out;

        const stepContext = inp + cacheRead + cacheCreate;
        if (stepContext > peakContextTokens) {
          peakContextTokens = stepContext;
        }
      }

      if (Array.isArray(message.content)) {
        for (const block of message.content as Array<Record<string, unknown>>) {
          if (block.type === 'tool_use') {
            toolCalls.push({
              toolName: typeof block.name === 'string' ? block.name : 'claude_tool',
              rawInput: JSON.stringify(block.input || {}),
              timestamp: ts || new Date().toISOString(),
            });
          }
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
    const costInfo = PricingCalculator.calculateCost(model, uncachedInput, cachedInput, outputTokens);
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
      contextWindowLimit: costInfo.contextWindowLimit,
      peakContextTokens,
      estimatedCostUsd: costInfo.estimatedCostUsd,
      cacheSavedUsd: costInfo.cacheSavedUsd,
      riskFindings,
    };
  }
}
