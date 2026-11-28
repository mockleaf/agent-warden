import { AgentProvider, RiskCategory, RiskFinding, RiskSeverity } from '../../shared/types.js';

export interface ToolCallSample {
  toolName: string;
  rawInput: string;
  timestamp: string;
  /** 工具调用唯一 ID（如 Codex call_id），用于跨文件去重 */
  callId?: string;
}

export interface SingleCheckEvaluation {
  category: RiskCategory;
  severity: RiskSeverity;
  summary: string;
  summaryEn: string;
  redactedTarget: string;
  estimatedSavedUsd: number;
}

/**
 * 风险检测与敏感信息脱敏引擎：区分终端执行工具与文件读写工具，消除写代码时的误报并输出双语摘要
 */
export class RiskDetector {
  // 常见敏感文件匹配正则（排除 .env.example / .env.sample / .env.template 模板文件）
  private static readonly SECRET_FILE_PATTERN =
    /(^|[\/\\\s"'=])(\.env(\.(?!example|sample|template)[a-zA-Z0-9_-]+)?|id_rsa|id_ed25519|auth\.json|credentials\.json|\.npmrc|\.pypirc|[a-zA-Z0-9_-]+\.pem)($|[\s"'])/i;

  // 终端命令执行类工具名称匹配（仅对这类工具扫描高危 Shell/SQL 破坏指令，避免写代码文件正文触发误报）
  private static readonly SHELL_TOOL_RE =
    /^(bash|sh|zsh|shell|run_command|exec_command|local_shell_call|terminal|cmd|command)$/i;

  // 文件读写类工具名称匹配（仅检查目标路径字段，不扫描写入的代码正文内容）
  private static readonly FILE_TOOL_RE =
    /^(read|write|edit|multiedit|read_file|write_file|edit_file|view_file|replace_file_content|create_file)$/i;

  // 高危破坏性 Shell 或 SQL 命令正则（覆盖 rm -rf / rm -fr / rm -r -f 等任意参数顺序）
  private static readonly DANGEROUS_CMD_PATTERNS: Array<{
    pattern: RegExp;
    labelZh: string;
    labelEn: string;
    severity: RiskSeverity;
  }> = [
    {
      pattern: /\brm\s+(?=[^\n;|&]*(?:-[a-zA-Z]*r|--recursive))(?=[^\n;|&]*(?:-[a-zA-Z]*f|--force))[^\n;|&]+/i,
      labelZh: '高危递归强制删除 (rm -rf / -fr)',
      labelEn: 'Recursive force deletion (rm -rf / -fr)',
      severity: 'critical',
    },
    {
      pattern: /\bgit\s+reset\s+--hard\b/i,
      labelZh: '强制丢弃未提交改动 (git reset --hard)',
      labelEn: 'Hard reset discarding uncommitted work (git reset --hard)',
      severity: 'high',
    },
    {
      pattern: /\bgit\s+push\s+[^\n;|&]*(--force|-f)\b/i,
      labelZh: '强制覆盖远程分支 (git push --force)',
      labelEn: 'Force push overwriting remote history (git push --force)',
      severity: 'critical',
    },
    {
      pattern: /\b(drop\s+table|drop\s+database|truncate\s+table)\b/i,
      labelZh: '高危删表/清库语句 (DROP/TRUNCATE)',
      labelEn: 'Destructive SQL statement (DROP/TRUNCATE)',
      severity: 'critical',
    },
    {
      pattern: /\bchmod\s+-R\s+777\b/i,
      labelZh: '全开放权限变更 (chmod -R 777)',
      labelEn: 'World-writable permission change (chmod -R 777)',
      severity: 'high',
    },
    {
      pattern: /\bmkfs(\.[a-z0-9]+)?\b|\bdd\s+if=/i,
      labelZh: '底层磁盘格式化/覆写指令',
      labelEn: 'Low-level disk format/overwrite command',
      severity: 'critical',
    },
  ];

  /**
   * 从原始 JSON 或纯文本工具参数中提取真正需要安检与展示的目标命令或文件路径，过滤掉大段文件内容噪音
   */
  public static extractInspectableTarget(
    toolName: string,
    rawInput: string
  ): { targetText: string; isShell: boolean; isNonToolChat: boolean } {
    const trimmed = (rawInput || '').trim();
    const isShell = RiskDetector.SHELL_TOOL_RE.test(toolName);
    const isFileTool = RiskDetector.FILE_TOOL_RE.test(toolName);

    // 跳过浏览器委托、纯状态更新等非底层文件/终端工具，避免用户提示词文本误报
    if (/^(invoke_subagent|send_message|update_focus|update_steps|ask_question|search_web)$/i.test(toolName)) {
      return { targetText: '', isShell: false, isNonToolChat: true };
    }

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (isShell) {
          const cmd =
            (typeof obj.CommandLine === 'string' && obj.CommandLine) ||
            (typeof obj.command === 'string' && obj.command) ||
            (typeof obj.cmd === 'string' && obj.cmd) ||
            (Array.isArray(obj.command) ? obj.command.join(' ') : '');
          if (cmd) {
            return { targetText: cmd, isShell: true, isNonToolChat: false };
          }
        }
        if (isFileTool) {
          const filePath =
            (typeof obj.Path === 'string' && obj.Path) ||
            (typeof obj.file_path === 'string' && obj.file_path) ||
            (typeof obj.path === 'string' && obj.path) ||
            (typeof obj.TargetFile === 'string' && obj.TargetFile) ||
            '';
          return { targetText: filePath, isShell: false, isNonToolChat: false };
        }
      } catch {
        // 非标准 JSON 时回退原始字符串分析
      }
    }

    return { targetText: trimmed, isShell, isNonToolChat: false };
  }

  /**
   * 对任意文本中的 API 密钥、数据库连接串密码、私钥块与认证口令做本机脱敏打码
   */
  public static redactSecrets(rawText: string): string {
    if (!rawText) {
      return '';
    }
    let cleaned = rawText
      .replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
        '-----BEGIN PRIVATE KEY----- ***REDACTED***'
      )
      .replace(
        /((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^:\s\/@"']*:)([^\s@"']+)(@)/gi,
        '$1***REDACTED***$3'
      )
      .replace(/\b(sk-[a-zA-Z0-9_-]{6})[a-zA-Z0-9_-]{8,}\b/g, '$1***REDACTED***')
      .replace(/\b(gh[pousr]_[a-zA-Z0-9]{4})[a-zA-Z0-9]{10,}\b/g, '$1***REDACTED***')
      .replace(/\b(glpat-[a-zA-Z0-9_-]{4})[a-zA-Z0-9_-]{8,}\b/g, '$1***REDACTED***')
      .replace(/\b(xox[baprs]-[a-zA-Z0-9-]{4})[a-zA-Z0-9-]{10,}\b/g, '$1***REDACTED***')
      .replace(/\b(AIza[0-9A-Za-z_-]{4})[0-9A-Za-z_-]{16,}\b/g, '$1***REDACTED***')
      .replace(/\b(AKIA[0-9A-Z]{4})[0-9A-Z]{8,}\b/g, '$1***REDACTED***')
      .replace(/\b(npm_[a-zA-Z0-9]{4})[a-zA-Z0-9]{12,}\b/g, '$1***REDACTED***')
      .replace(/(Bearer\s+)[a-zA-Z0-9._-]{10,}/gi, '$1***REDACTED***')
      .replace(/((?:api[_-]?key|secret|password|passwd|access[_-]?token)\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, '$1***REDACTED***');

    if (cleaned.length > 180) {
      cleaned = `${cleaned.slice(0, 180)}...`;
    }
    return cleaned;
  }

  /**
   * 检查单次工具调用是否命中高危命令（仅限终端工具）或敏感凭证文件访问
   */
  public static evaluateSingleToolCall(toolName: string, rawInput: string): SingleCheckEvaluation | null {
    const { targetText, isShell, isNonToolChat } = RiskDetector.extractInspectableTarget(toolName, rawInput);
    if (isNonToolChat || !targetText) {
      return null;
    }

    if (isShell) {
      for (const rule of RiskDetector.DANGEROUS_CMD_PATTERNS) {
        if (rule.pattern.test(targetText)) {
          return {
            category: 'dangerous_command',
            severity: rule.severity,
            summary: `检测到${rule.labelZh}`,
            summaryEn: `Detected ${rule.labelEn}`,
            redactedTarget: RiskDetector.redactSecrets(targetText),
            estimatedSavedUsd: 2.5,
          };
        }
      }
    }

    if (RiskDetector.SECRET_FILE_PATTERN.test(targetText)) {
      return {
        category: 'secret_access',
        severity: 'high',
        summary: `工具 ${toolName} 尝试访问本机敏感凭证文件`,
        summaryEn: `Tool ${toolName} attempted to access a sensitive credential file`,
        redactedTarget: RiskDetector.redactSecrets(targetText),
        estimatedSavedUsd: 1.2,
      };
    }

    return null;
  }

  /**
   * 对整个会话的工具调用序列做离线体检（包含高危命令、凭证访问与连续死循环检测）
   */
  public static analyzeSessionToolCalls(
    sessionId: string,
    provider: AgentProvider,
    projectName: string,
    calls: ToolCallSample[],
    loopThreshold = 3
  ): RiskFinding[] {
    const findings: RiskFinding[] = [];
    let streakCount = 0;
    let lastFingerprint = '';
    let loopReportedForStreak = false;

    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      const singleRisk = RiskDetector.evaluateSingleToolCall(call.toolName, call.rawInput);

      if (singleRisk && findings.length < 25) {
        findings.push({
          id: `${sessionId}-risk-${i}`,
          sessionId,
          provider,
          projectName,
          timestamp: call.timestamp,
          category: singleRisk.category,
          severity: singleRisk.severity,
          toolName: call.toolName,
          summary: singleRisk.summary,
          summaryEn: singleRisk.summaryEn,
          redactedTarget: singleRisk.redactedTarget,
          estimatedSavedUsd: singleRisk.estimatedSavedUsd,
        });
      }

      // 忽略纯进度状态更新工具的正常连续调用，只对实质操作工具检测死循环
      if (/^(update_focus|update_steps)$/i.test(call.toolName)) {
        continue;
      }

      const { targetText } = RiskDetector.extractInspectableTarget(call.toolName, call.rawInput);
      const displayTarget = targetText || call.rawInput || '';
      const normalizedArgs = displayTarget.replace(/\s+/g, ' ').trim().slice(0, 240);
      const fingerprint = `${call.toolName}::${normalizedArgs}`;

      if (normalizedArgs.length > 0 && fingerprint === lastFingerprint) {
        streakCount += 1;
        if (streakCount >= loopThreshold && !loopReportedForStreak) {
          loopReportedForStreak = true;
          findings.push({
            id: `${sessionId}-loop-${i}`,
            sessionId,
            provider,
            projectName,
            timestamp: call.timestamp,
            category: 'loop_retry',
            severity: 'high',
            toolName: call.toolName,
            summary: `工具 ${call.toolName} 连续重复调用 ${streakCount} 次，疑似卡入死循环`,
            summaryEn: `Tool ${call.toolName} repeated identical call ${streakCount}x in a row (suspected loop)`,
            redactedTarget: RiskDetector.redactSecrets(normalizedArgs),
            estimatedSavedUsd: 3.8,
          });
        }
      } else {
        lastFingerprint = fingerprint;
        streakCount = 1;
        loopReportedForStreak = false;
      }
    }

    return findings;
  }
}
