import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionSummary } from '../../shared/types.js';
import { FileScanHelper } from './FileScanHelper.js';
import { PricingCalculator } from './PricingCalculator.js';
import { RiskDetector, ToolCallSample } from './RiskDetector.js';

/**
 * OpenAI Codex 本地会话日志解析器（读取 ~/.codex/sessions 目录下的全部 .jsonl 文件）
 */
export class CodexLogParser {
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
    const rows = FileScanHelper.readJsonLines(indexPath, 5000);

    for (const row of rows) {
      const id = typeof row.id === 'string' ? row.id : '';
      const threadName = typeof row.thread_name === 'string' ? row.thread_name : '';
      if (id && threadName) {
        titleMap.set(id, threadName);
      }
    }
    return titleMap;
  }

  /**
   * 列出所有待扫描的 Codex 会话文件
   */
  public listSessionFiles(): string[] {
    return FileScanHelper.collectFilesBySuffix(path.join(this.codexHome, 'sessions'), '.jsonl');
  }

  /**
   * 解析单个 Codex JSONL 会话文件并生成标准化摘要
   */
  public parseSessionFile(filePath: string, titleMap: Map<string, string>, loopThreshold: number): SessionSummary | null {
    const { rows, truncated } = FileScanHelper.readJsonLinesWithMeta(filePath);
    if (rows.length === 0) {
      return null;
    }

    const fileStem = path.basename(filePath, '.jsonl');
    let rootSessionId = fileStem;
    let projectPath = 'unknown';
    let model = 'gpt-5-codex';
    let startedAt = '';
    let updatedAt = '';
    let firstUserPrompt = '';
    let turnCount = 0;
    let contextWindowLimit = 272_000;
    let peakContextTokens = 0;

    // 按 response_id 去重累加单次响应的 token；同时记录 thread_token_usage 以兼容超大文件首尾切片场景
    const seenResponses = new Set<string>();
    let totalInput = 0;
    let totalCachedInput = 0;
    let totalOutput = 0;
    let totalReasoning = 0;
    let maxThreadInput = 0;
    let maxThreadCached = 0;
    let maxThreadOutput = 0;
    let maxThreadReasoning = 0;

    const toolCalls: ToolCallSample[] = [];

    for (const row of rows) {
      const ts = typeof row.timestamp === 'string' ? row.timestamp : '';
      if (ts) {
        if (!startedAt) startedAt = ts;
        updatedAt = ts;
      }

      const type = row.type;
      const payload = (row.payload && typeof row.payload === 'object' ? row.payload : {}) as Record<string, unknown>;

      if (type === 'session_meta') {
        if (typeof payload.id === 'string') rootSessionId = payload.id;
        else if (typeof payload.session_id === 'string') rootSessionId = payload.session_id;
        if (typeof payload.cwd === 'string' && payload.cwd) projectPath = payload.cwd;
        if (typeof payload.context_window === 'number' && payload.context_window > 0) {
          contextWindowLimit = payload.context_window;
        }
      } else if (type === 'turn_context') {
        turnCount += 1;
        if (typeof payload.cwd === 'string' && payload.cwd && projectPath === 'unknown') {
          projectPath = payload.cwd;
        }
        if (typeof payload.model === 'string' && payload.model) {
          model = payload.model;
        }
      } else if (type === 'token_usage_record') {
        const respId = typeof payload.response_id === 'string' ? payload.response_id : `${ts}-${seenResponses.size}`;
        const usage = (payload.usage && typeof payload.usage === 'object' ? payload.usage : null) as Record<
          string,
          unknown
        > | null;

        if (usage && !seenResponses.has(respId)) {
          seenResponses.add(respId);
          const inp = Number(usage.input_tokens || 0);
          const cached = Number(usage.cached_input_tokens || 0);
          const out = Number(usage.output_tokens || 0);
          const reasoning = Number(usage.reasoning_output_tokens || 0);

          totalInput += inp;
          totalCachedInput += cached;
          totalOutput += out;
          totalReasoning += reasoning;

          if (inp > peakContextTokens) {
            peakContextTokens = inp;
          }
        }

        const threadUsage = (
          payload.thread_token_usage && typeof payload.thread_token_usage === 'object'
            ? payload.thread_token_usage
            : null
        ) as Record<string, unknown> | null;
        if (threadUsage) {
          maxThreadInput = Math.max(maxThreadInput, Number(threadUsage.input_tokens || 0));
          maxThreadCached = Math.max(maxThreadCached, Number(threadUsage.cached_input_tokens || 0));
          maxThreadOutput = Math.max(maxThreadOutput, Number(threadUsage.output_tokens || 0));
          maxThreadReasoning = Math.max(maxThreadReasoning, Number(threadUsage.reasoning_output_tokens || 0));
        }
      } else if (type === 'response_item') {
        const itemType = payload.type;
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
          toolCalls.push({
            toolName,
            rawInput: rawArgs,
            timestamp: ts || new Date().toISOString(),
          });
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
      // 忽略读取文件状态异常
    }

    // 仅当超大文件真正发生首尾切片截断时，才启用累计 thread_token_usage 兜底，避免分叉子文件重复累加父会话历史消耗
    if (truncated) {
      totalInput = Math.max(totalInput, maxThreadInput);
      totalCachedInput = Math.max(totalCachedInput, maxThreadCached);
      totalOutput = Math.max(totalOutput, maxThreadOutput);
      totalReasoning = Math.max(totalReasoning, maxThreadReasoning);
    }

    // 子任务分叉文件名形如 rollout-...-<parentId>_<childId>，使用文件名作为唯一标识防止与父会话 ID 冲突
    const uniqueSessionId = fileStem.includes('_') ? fileStem : rootSessionId;

    // Codex 的 input_tokens 包含 cached_input_tokens，计费时需拆出未命中缓存部分
    const uncachedInput = Math.max(0, totalInput - totalCachedInput);
    const costInfo = PricingCalculator.calculateCost(model, uncachedInput, totalCachedInput, totalOutput);
    const projectName = FileScanHelper.extractProjectName(projectPath);
    const title = FileScanHelper.cleanTitle(
      titleMap.get(rootSessionId) || firstUserPrompt,
      `Codex · ${projectName}`
    );

    const riskFindings = RiskDetector.analyzeSessionToolCalls(
      uniqueSessionId,
      'codex',
      projectName,
      toolCalls,
      loopThreshold
    );

    return {
      id: uniqueSessionId,
      provider: 'codex',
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
      cachedInputTokens: totalCachedInput,
      outputTokens: totalOutput,
      reasoningTokens: totalReasoning,
      totalTokens: totalInput + totalOutput,
      contextWindowLimit: contextWindowLimit || costInfo.contextWindowLimit,
      peakContextTokens,
      estimatedCostUsd: costInfo.estimatedCostUsd,
      cacheSavedUsd: costInfo.cacheSavedUsd,
      riskFindings,
    };
  }
}
