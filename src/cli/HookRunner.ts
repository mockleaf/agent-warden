import crypto from 'node:crypto';
import path from 'node:path';
import { AgentPaths } from '../server/services/AgentPaths.js';
import { RuntimeSecurityHelper } from '../server/services/RuntimeSecurityHelper.js';
import {
  REGISTERED_CODE_MODE_TOOLS,
  REGISTERED_PATCH_TOOLS,
  REGISTERED_SHELL_TOOLS,
  REGISTERED_STDIN_TOOLS,
} from '../shared/agentCatalog.js';
import { AgentProvider, HookEvaluateRequest, HookEvaluateResult } from '../shared/types.js';

/**
 * PreToolUse 命令行拦截执行器：读取各 AI 工具标准输入 JSON 并向本地守护进程请求审批
 */
export class HookRunner {
  // 单次钩子请求最长等待 25 秒（留足人工审批弹窗 15 秒及本地扫描余量），杜绝端口假死拖垮用户终端
  private static readonly REQUEST_TIMEOUT_MS = 25_000;
  // 纯文件写入/替换正文裁剪阈值（按 UTF-8 字节数衡量，杜绝多字节中文或转义膨胀触发 413 漏拦）
  private static readonly COMPACT_FIELD_UTF8_BYTES = 256_000;
  private static readonly MAX_INSPECTABLE_UTF8_BYTES = 16_000_000;
  // 最终编码后的 HTTP JSON 请求体硬上限（24 MiB，严格低于服务端 32 MiB 限制）
  private static readonly MAX_REQUEST_BODY_UTF8_BYTES = 24 * 1024 * 1024;
  private static readonly PATCH_TOOL_RE = new RegExp(`^(?:${REGISTERED_PATCH_TOOLS.join('|')})$`, 'i');
  private static readonly CODE_MODE_TOOL_RE = new RegExp(`^(?:${REGISTERED_CODE_MODE_TOOLS.join('|')})$`, 'i');
  private static readonly SHELL_OR_STDIN_TOOL_RE = new RegExp(
    `^(?:${[...REGISTERED_SHELL_TOOLS, ...REGISTERED_STDIN_TOOLS, 'manage_task'].join('|')})$`,
    'i'
  );
  private static readonly LARGE_TEXT_BLOB_KEYS = new Set([
    'content',
    'file_text',
    'new_string',
    'old_string',
    'new_source',
    'replacement',
    'Target',
    'Replacement',
    'Content',
  ]);

  /**
   * 根据钩子输入判断来源工具（优先依据 transcript_path / cwd 客户端专属目录特征，最后才回退模型名前缀）
   */
  public static detectProvider(parsed: Record<string, unknown>): AgentProvider {
    const transcriptPath = typeof parsed.transcript_path === 'string' ? parsed.transcript_path : '';
    const cwdPath = typeof parsed.cwd === 'string' ? parsed.cwd : '';
    const combinedPath = `${transcriptPath}\n${cwdPath}`;
    const modelName = typeof parsed.model === 'string' ? parsed.model : '';

    if (/[\\/]\.codebuddy[\\/]/.test(combinedPath)) return 'codebuddy';
    if (/[\\/]\.qoder(-cn)?[\\/]/.test(combinedPath)) return 'qoder';
    if (/[\\/]\.qwen(work)?[\\/]/.test(combinedPath)) return 'qwen-code';
    if (/[\\/]\.factory[\\/]/.test(combinedPath)) return 'droid';
    if (/[\\/]\.cursor[\\/]/.test(combinedPath)) return 'cursor';
    if (/[\\/]\.claude[\\/]/.test(combinedPath)) return 'claude';
    const codexHome = path.resolve(AgentPaths.codexHome());
    const underCodexHome = [transcriptPath, cwdPath].some((candidate) => {
      if (!candidate) return false;
      const rel = path.relative(codexHome, path.resolve(candidate));
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    });
    if (underCodexHome || /[\\/]\.codex[\\/]/.test(combinedPath) || /^(gpt|codex|o\d)/i.test(modelName)) {
      return 'codex';
    }
    return 'claude';
  }

  private static compactPatchText(val: string): string {
    const headerLines = val
      .split(/\r?\n/)
      .filter((line) => /^(\*\*\* (?:(?:Add|Update|Delete) File|Move to): |(?:\+\+\+|---) )/.test(line))
      .join('\n');
    const digest = crypto.createHash('sha1').update(val).digest('hex');
    return `${headerLines}\n@@ __warden_patch_sha1:${digest}:${val.length} @@`;
  }

  private static sliceOversizedWithSentinel(val: string, edgeChars = 500_000): string {
    const digest = crypto.createHash('sha1').update(val).digest('hex');
    let headEnd = Math.min(edgeChars, val.length);
    if (headEnd > 0) {
      const c = val.charCodeAt(headEnd - 1);
      if (c >= 0xd800 && c <= 0xdbff) headEnd -= 1;
    }
    let tailStart = Math.max(headEnd, val.length - edgeChars);
    if (tailStart < val.length) {
      const c = val.charCodeAt(tailStart);
      if (c >= 0xdc00 && c <= 0xdfff) tailStart += 1;
    }
    return `${val.slice(0, headEnd)}\n__warden_oversized_unverified_payload__(${JSON.stringify(digest)})\n${val.slice(tailStart)}`;
  }

  /**
   * 按工具类别与 UTF-8 字节长度对超大参数做保真瘦身：
   * - 补丁工具（apply_patch / ApplyPatch）：无论走纯字符串还是 patch/diff/input/content，全量保留所有文件头行；
   * - 命令与代码沙盒工具：16 MiB UTF-8 字节以内完整保留，超限注入后端强制拦截哨兵 __warden_oversized_unverified_payload__；
   * - 纯文件写入/编辑工具：100% 保留所有路径字段，仅把 >256KB 的文件正文替换为确定性 SHA-1 摘要。
   */
  public static compactLargeCandidate(candidate: unknown, toolName = 'Bash'): string {
    const isPatchTool = HookRunner.PATCH_TOOL_RE.test(toolName);
    const isCodeOrShellTool =
      HookRunner.CODE_MODE_TOOL_RE.test(toolName) || HookRunner.SHELL_OR_STDIN_TOOL_RE.test(toolName);

    if (typeof candidate === 'string') {
      const byteLen = Buffer.byteLength(candidate, 'utf8');
      if (isPatchTool && byteLen > HookRunner.COMPACT_FIELD_UTF8_BYTES) {
        return HookRunner.compactPatchText(candidate);
      }
      if (byteLen <= HookRunner.MAX_INSPECTABLE_UTF8_BYTES) {
        return candidate;
      }
      return HookRunner.sliceOversizedWithSentinel(candidate, 500_000);
    }
    if (!candidate || typeof candidate !== 'object') {
      return JSON.stringify(candidate ?? '');
    }
    const rawJson = JSON.stringify(candidate);
    if (Buffer.byteLength(rawJson, 'utf8') <= HookRunner.COMPACT_FIELD_UTF8_BYTES) {
      return rawJson;
    }
    return JSON.stringify(HookRunner.compactObjectNode(candidate, isPatchTool, isCodeOrShellTool));
  }

  private static compactObjectNode(node: unknown, isPatchTool: boolean, isCodeOrShellTool: boolean): unknown {
    if (Array.isArray(node)) {
      return node.map((item) => HookRunner.compactObjectNode(item, isPatchTool, isCodeOrShellTool));
    }
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        if (typeof val === 'string' && Buffer.byteLength(val, 'utf8') > HookRunner.COMPACT_FIELD_UTF8_BYTES) {
          if (isPatchTool && (key === 'patch' || key === 'diff' || key === 'input' || key === 'content')) {
            out[key] = HookRunner.compactPatchText(val);
          } else if (key === 'patch' || key === 'diff') {
            out[key] = HookRunner.compactPatchText(val);
          } else if (!isPatchTool && !isCodeOrShellTool && HookRunner.LARGE_TEXT_BLOB_KEYS.has(key)) {
            const digest = crypto.createHash('sha1').update(val).digest('hex');
            out[key] = `__warden_blob_sha1:${digest}:${val.length}__`;
          } else if (Buffer.byteLength(val, 'utf8') > HookRunner.MAX_INSPECTABLE_UTF8_BYTES) {
            out[key] = HookRunner.sliceOversizedWithSentinel(val, 500_000);
          } else {
            out[key] = val;
          }
        } else {
          out[key] = HookRunner.compactObjectNode(val, isPatchTool, isCodeOrShellTool);
        }
      }
      return out;
    }
    return node;
  }

  /**
   * 构造严格受限于服务端 UTF-8 字节上限以内的完整 JSON 请求体，若编码后整体超限则自动转为未完整核验哨兵载荷
   */
  public static buildBoundedEvaluateBody(payload: HookEvaluateRequest): string {
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body, 'utf8') <= HookRunner.MAX_REQUEST_BODY_UTF8_BYTES) {
      return body;
    }
    return JSON.stringify({
      ...payload,
      rawInput: HookRunner.sliceOversizedWithSentinel(payload.rawInput, 250_000),
    });
  }

  /**
   * 从标准输入读取待执行工具信息并完成安检，返回进程退出码（0=放行，2=拦截并把原因反馈给 Agent）
   */
  public static async runFromStdin(explicitPort?: number): Promise<number> {
    const rawStdin = await HookRunner.readAllStdin();
    if (!rawStdin.trim()) {
      return 0;
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(rawStdin);
    } catch {
      return 0;
    }
    if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
      return 0;
    }
    const parsed = parsedRaw as Record<string, unknown>;

    const toolName =
      typeof parsed.tool_name === 'string' && parsed.tool_name.trim()
        ? parsed.tool_name
        : typeof parsed.name === 'string' && parsed.name.trim()
          ? parsed.name
          : 'Bash';
    const sessionIdCandidate =
      parsed.session_id ?? parsed.sessionId ?? parsed.conversation_id ?? parsed.thread_id;
    const sessionId =
      typeof sessionIdCandidate === 'string' && sessionIdCandidate.trim()
        ? sessionIdCandidate.trim()
        : 'cli-hook-session';
    const rawCandidate = parsed.tool_input ?? parsed.input ?? parsed;
    const rawInput = HookRunner.compactLargeCandidate(rawCandidate, toolName);
    const validExplicitPort =
      typeof explicitPort === 'number' && Number.isInteger(explicitPort) && explicitPort >= 1 && explicitPort <= 65535
        ? explicitPort
        : undefined;
    const targetPort = validExplicitPort ?? RuntimeSecurityHelper.readRuntimePort(4789);

    try {
      const requestBody = HookRunner.buildBoundedEvaluateBody({
        provider: HookRunner.detectProvider(parsed),
        sessionId,
        toolName,
        rawInput,
      });
      const response = await fetch(`http://127.0.0.1:${targetPort}/api/guard/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(HookRunner.REQUEST_TIMEOUT_MS),
        body: requestBody,
      });

      if (response.status === 413) {
        process.stderr.write('Agent Warden blocked oversized unverified tool payload (HTTP 413).\n');
        return 2;
      }
      if (!response.ok) {
        return 0;
      }

      const decision = (await response.json()) as HookEvaluateResult;
      if (!decision.allowed) {
        process.stderr.write(`${decision.reason}\n`);
        return 2;
      }
      return 0;
    } catch {
      // 当本地守护面板未启动或超时未响应时默认放行，避免卡死用户正常终端工作
      return 0;
    }
  }

  private static readAllStdin(): Promise<string> {
    if (process.stdin.isTTY) {
      return Promise.resolve('');
    }
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      process.stdin.on('data', (c: Buffer) => chunks.push(c));
      process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      process.stdin.on('error', () => resolve(''));
    });
  }
}
