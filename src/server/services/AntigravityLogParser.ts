import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionDailyBucket, SessionSummary } from '../../shared/types.js';
import { FileScanHelper } from './FileScanHelper.js';
import { PricingCalculator } from './PricingCalculator.js';
import { RiskDetector, ToolCallSample } from './RiskDetector.js';

/**
 * Antigravity / Gemini 本地会话日志解析器（读取 ~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl）
 */
export class AntigravityLogParser {
  private readonly brainRoot: string;

  constructor(brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain')) {
    this.brainRoot = brainRoot;
  }

  /**
   * 还原 Antigravity 压缩日志中二次 JSON 序列化的参数字段（例如 '"\/Users\/a\/b.ts"' 还原为 '/Users/a/b.ts'）
   */
  private static unwrapToolArgs(rawArgs: unknown): Record<string, unknown> {
    let base: unknown = rawArgs;
    if (typeof base === 'string') {
      try {
        base = JSON.parse(base);
      } catch {
        return {};
      }
    }
    if (!base || typeof base !== 'object' || Array.isArray(base)) {
      return {};
    }
    const unwrapped: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(base as Record<string, unknown>)) {
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (
          (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
          (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
          (trimmed.startsWith('[') && trimmed.endsWith(']'))
        ) {
          try {
            unwrapped[key] = JSON.parse(trimmed);
            continue;
          } catch {
            // 非合法 JSON 字面量时保留原值
          }
        }
      }
      unwrapped[key] = val;
    }
    return unwrapped;
  }

  /**
   * 列出所有 Antigravity 会话的压缩版 transcript.jsonl
   */
  public listSessionFiles(): string[] {
    if (!fs.existsSync(this.brainRoot)) {
      return [];
    }
    const files: string[] = [];
    try {
      const entries = fs.readdirSync(this.brainRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const transcriptPath = path.join(this.brainRoot, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(transcriptPath)) {
          files.push(transcriptPath);
        }
      }
    } catch {
      return [];
    }
    return files;
  }

  /**
   * 解析单个 Antigravity 会话日志。
   * 注意：实测 input_tokens 与 cache_read_tokens 是分开计数的（缓存读取量常大于输入量），二者相加才是完整输入。
   */
  public parseSessionFile(filePath: string, loopThreshold: number): SessionSummary | null {
    const rows = FileScanHelper.readJsonLines(filePath);
    if (rows.length === 0) {
      return null;
    }

    // 路径格式：.../brain/<convId>/.system_generated/logs/transcript.jsonl
    const parts = filePath.split(path.sep);
    const brainIdx = parts.lastIndexOf('brain');
    const sessionId = brainIdx >= 0 && parts[brainIdx + 1] ? parts[brainIdx + 1] : path.basename(filePath);

    let model = 'gemini-pro';
    let startedAt = '';
    let updatedAt = '';
    let firstPrompt = '';
    let projectPath = 'Antigravity Workspace';
    let turnCount = 0;
    let uncachedInput = 0;
    let cachedInput = 0;
    let outputTokens = 0;
    let peakContextTokens = 0;
    let totalCostUsd = 0;
    let totalSavedUsd = 0;

    const bucketMap = new Map<string, SessionDailyBucket>();
    const toolCalls: ToolCallSample[] = [];

    for (const row of rows) {
      const ts = typeof row.created_at === 'string' ? row.created_at : '';
      if (ts) {
        if (!startedAt) startedAt = ts;
        updatedAt = ts;
      }

      if (row.type === 'USER_INPUT') {
        turnCount += 1;
        if (typeof row.content === 'string') {
          const workspaceMatch = row.content.match(/Command Working Directory:\s*([^\n<]+)/);
          if (workspaceMatch && workspaceMatch[1]) {
            projectPath = workspaceMatch[1].trim();
          }
          if (!firstPrompt) {
            const reqMatch = row.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
            firstPrompt = reqMatch ? reqMatch[1] : row.content;
          }
        }
      } else if (row.type === 'PLANNER_RESPONSE') {
        if (typeof row.model === 'string' && row.model) {
          model = row.model;
        }
        const inp = Number(row.input_tokens || 0);
        const cacheRead = Number(row.cache_read_tokens || 0);
        const out = Number(row.output_tokens || 0);

        uncachedInput += inp;
        cachedInput += cacheRead;
        outputTokens += out;
        peakContextTokens = Math.max(peakContextTokens, inp + cacheRead);

        // 按单步真实使用的模型与时间戳计费分天（支持同一对话中途切换模型）
        const stepCost = PricingCalculator.calculateCost(model, inp, cacheRead, out);
        totalCostUsd += stepCost.estimatedCostUsd;
        totalSavedUsd += stepCost.cacheSavedUsd;

        const dayKey = FileScanHelper.toLocalDateKey(ts);
        if (dayKey && inp + cacheRead + out > 0) {
          const existing = bucketMap.get(dayKey);
          if (existing) {
            existing.tokens += inp + cacheRead + out;
            existing.costUsd = Number((existing.costUsd + stepCost.estimatedCostUsd).toFixed(4));
            existing.savedUsd = Number((existing.savedUsd + stepCost.cacheSavedUsd).toFixed(4));
          } else {
            bucketMap.set(dayKey, {
              date: dayKey,
              tokens: inp + cacheRead + out,
              costUsd: stepCost.estimatedCostUsd,
              savedUsd: stepCost.cacheSavedUsd,
            });
          }
        }

        if (Array.isArray(row.tool_calls)) {
          for (const tc of row.tool_calls as Array<Record<string, unknown>>) {
            const toolName =
              typeof tc.name === 'string'
                ? tc.name
                : typeof tc.tool_name === 'string'
                  ? tc.tool_name
                  : 'tool';
            const argObj = AntigravityLogParser.unwrapToolArgs(tc.arguments || tc.args || tc.input);

            // 当压缩日志未包含系统工作区头部时，从解包后的工具路径参数或 cd 命令中反推真实工程根目录
            if (projectPath === 'Antigravity Workspace') {
              const directPath =
                (typeof argObj.Path === 'string' && argObj.Path) ||
                (typeof argObj.TargetFile === 'string' && argObj.TargetFile) ||
                (typeof argObj.DirectoryPath === 'string' && argObj.DirectoryPath) ||
                (typeof argObj.SearchPath === 'string' && argObj.SearchPath) ||
                (typeof argObj.SearchDirectory === 'string' && argObj.SearchDirectory) ||
                (typeof argObj.AbsolutePath === 'string' && argObj.AbsolutePath) ||
                (typeof argObj.Cwd === 'string' && argObj.Cwd) ||
                (typeof argObj.file_path === 'string' && argObj.file_path) ||
                (typeof argObj.path === 'string' && argObj.path) ||
                '';
              let inferred = directPath ? FileScanHelper.inferWorkspaceFromPath(directPath) : null;

              if (!inferred && typeof argObj.CommandLine === 'string') {
                const cdMatch = argObj.CommandLine.match(
                  /(?:^|&&|;|\n|\s)(?:cd|ls(?:\s+-[a-zA-Z]+)*)\s+["']?((?:\/|[a-zA-Z]:[\\/])[^\s"'&;|\n]+)/
                );
                if (cdMatch && cdMatch[1]) {
                  inferred = FileScanHelper.inferWorkspaceFromPath(cdMatch[1]);
                }
              }
              if (inferred) {
                projectPath = inferred;
              }
            }

            toolCalls.push(RiskDetector.toSample(toolName, JSON.stringify(argObj), ts || new Date().toISOString()));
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
      // 忽略状态读取错误
    }

    const totalInput = uncachedInput + cachedInput;
    const rateInfo = PricingCalculator.getRateForModel(model);
    const projectName = FileScanHelper.extractProjectName(projectPath);
    const title = FileScanHelper.cleanTitle(firstPrompt, `Antigravity · ${projectName}`);
    const riskFindings = RiskDetector.analyzeSessionToolCalls(
      sessionId,
      'antigravity',
      projectName,
      toolCalls,
      loopThreshold
    );

    return {
      id: sessionId,
      provider: 'antigravity',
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
