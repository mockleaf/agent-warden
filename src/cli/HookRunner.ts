import { RuntimeSecurityHelper } from '../server/services/RuntimeSecurityHelper.js';
import { HookEvaluateResult } from '../shared/types.js';

/**
 * PreToolUse 命令行拦截执行器：读取 Claude Code / Codex 标准输入 JSON 并向本地守护进程请求审批
 */
export class HookRunner {
  // 单次钩子请求最长等待 20 秒（略大于人工审批弹窗的 15 秒），杜绝端口假死拖垮用户终端
  private static readonly REQUEST_TIMEOUT_MS = 20_000;

  /**
   * 根据钩子输入判断来源工具（两者都会传 cwd，需结合 transcript_path 与模型名区分）
   */
  public static detectProvider(parsed: Record<string, unknown>): 'claude' | 'codex' {
    const transcriptPath = typeof parsed.transcript_path === 'string' ? parsed.transcript_path : '';
    const modelName = typeof parsed.model === 'string' ? parsed.model : '';
    if (/[\\/]\.codex[\\/]/.test(transcriptPath) || /^(gpt|codex|o\d)/i.test(modelName)) {
      return 'codex';
    }
    return 'claude';
  }

  /**
   * 从标准输入读取待执行工具信息并完成安检，返回进程退出码（0=放行，2=拦截并把原因反馈给 Agent）
   */
  public static async runFromStdin(explicitPort?: number): Promise<number> {
    const rawStdin = await HookRunner.readAllStdin();
    if (!rawStdin.trim()) {
      return 0;
    }

    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(rawStdin) as Record<string, unknown>;
    } catch {
      return 0;
    }

    const toolName =
      typeof parsed.tool_name === 'string'
        ? parsed.tool_name
        : typeof parsed.name === 'string'
          ? parsed.name
          : 'Bash';
    const sessionId =
      typeof parsed.session_id === 'string' ? parsed.session_id : 'cli-hook-session';
    const rawCandidate = parsed.tool_input ?? parsed.input ?? parsed;
    const rawInput = typeof rawCandidate === 'string' ? rawCandidate : JSON.stringify(rawCandidate);
    const targetPort = explicitPort ?? RuntimeSecurityHelper.readRuntimePort(4789);

    try {
      const response = await fetch(`http://127.0.0.1:${targetPort}/api/guard/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(HookRunner.REQUEST_TIMEOUT_MS),
        body: JSON.stringify({
          provider: HookRunner.detectProvider(parsed),
          sessionId,
          toolName,
          rawInput,
        }),
      });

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
    // 直接在终端手动运行（没有管道输入）时立即返回，避免一直等待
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
