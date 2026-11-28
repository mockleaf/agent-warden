import crypto from 'node:crypto';
import { AgentProvider, RiskCategory, RiskFinding, RiskSeverity } from '../../shared/types.js';

export interface ToolCallSample {
  toolName: string;
  rawInput: string;
  timestamp: string;
  /** 工具调用唯一 ID（如 Codex call_id），用于跨文件去重 */
  callId?: string;
  /** 预先算好的死循环指纹：null 表示该工具不参与死循环检测，undefined 表示按需计算 */
  fingerprint?: string | null;
}

/**
 * 从一次工具调用中提取出的、真正需要安检的内容
 */
export interface InspectableTargets {
  /** 将要执行的终端命令 */
  commands: string[];
  /** 将要读写的文件路径 */
  paths: string[];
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
 * 风险检测与敏感信息脱敏引擎：
 * 按工具类型提取“要执行的命令”和“要访问的路径”分别安检，不扫描写入的代码正文或任务描述等自由文本
 */
export class RiskDetector {
  // 解析阶段保留的原始参数上限（死循环指纹在截断前已基于完整参数算好），避免超大补丁常驻内存
  private static readonly MAX_STORED_INPUT = 16_000;

  // 常见敏感文件匹配正则（排除 .env.example / .env.sample / .env.template 模板文件）
  private static readonly SECRET_FILE_PATTERN =
    /(^|[\/\\\s"'=])(\.env(\.(?!example|sample|template)[a-zA-Z0-9_-]+)?|id_rsa|id_ed25519|auth\.json|credentials\.json|\.npmrc|\.pypirc|[a-zA-Z0-9_-]+\.pem)($|[\s"'])/i;

  // 终端命令执行类工具
  private static readonly SHELL_TOOL_RE =
    /^(bash|sh|zsh|shell|run_command|exec_command|local_shell_call|terminal|cmd|command)$/i;

  // 文件读写类工具
  private static readonly FILE_TOOL_RE =
    /^(read|write|edit|multiedit|read_file|write_file|edit_file|view_file|replace_file_content|create_file)$/i;

  // Codex 代码模式：模型先写一段 JS，再在里面调用 tools.exec_command / tools.apply_patch 等工具
  private static readonly CODE_MODE_TOOL_RE = /^(exec|js|node_repl|mcp__node_repl__js)$/i;

  // 补丁类工具（文件路径写在补丁头里）
  private static readonly PATCH_TOOL_RE = /^apply_patch$/i;

  // 纯对话 / 状态类工具，不涉及本机文件和命令
  private static readonly IGNORED_TOOL_RE =
    /^(invoke_subagent|send_message|update_focus|update_steps|update_plan|ask_question|search_web|view_image)$/i;

  // 轮询等待类工具：正常就会连续重复调用，不参与死循环检测
  private static readonly POLLING_TOOL_RE =
    /^(update_focus|update_steps|update_plan|wait|wait_agent|sleep|write_stdin|read_terminal|clock__curr_time|manage_task)$/i;

  private static readonly PATH_KEYS = [
    'Path',
    'path',
    'file_path',
    'filePath',
    'TargetFile',
    'AbsolutePath',
    'DirectoryPath',
    'SearchPath',
    'notebook_path',
  ];
  private static readonly CMD_KEYS = ['CommandLine', 'command', 'cmd'];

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
   * 统一构造工具调用样本：先基于完整参数算好死循环指纹，再截断存储的原始参数
   */
  public static toSample(toolName: string, rawInput: string, timestamp: string, callId?: string): ToolCallSample {
    const safeRaw = rawInput || '';
    return {
      toolName,
      timestamp,
      callId,
      fingerprint: RiskDetector.buildLoopFingerprint(toolName, safeRaw),
      rawInput: safeRaw.length > RiskDetector.MAX_STORED_INPUT ? safeRaw.slice(0, RiskDetector.MAX_STORED_INPUT) : safeRaw,
    };
  }

  /**
   * 死循环指纹：工具名 + 完整参数的哈希。编辑同一文件但内容不同会得到不同指纹，不会被误判为重复调用。
   * 轮询等待类、纯对话类工具返回 null（不参与检测）。
   */
  public static buildLoopFingerprint(toolName: string, rawInput: string): string | null {
    if (RiskDetector.POLLING_TOOL_RE.test(toolName) || RiskDetector.IGNORED_TOOL_RE.test(toolName)) {
      return null;
    }
    const normalized = (rawInput || '').replace(/\s+/g, ' ').trim();
    if (!normalized) {
      return null;
    }
    return `${toolName}::${crypto.createHash('sha1').update(normalized).digest('hex')}`;
  }

  /**
   * 按工具类型提取需要安检的命令与路径
   */
  public static extractInspectableTargets(toolName: string, rawInput: string): InspectableTargets {
    const trimmed = (rawInput || '').trim();
    if (!trimmed || RiskDetector.IGNORED_TOOL_RE.test(toolName)) {
      return { commands: [], paths: [] };
    }

    // Codex 代码模式：从 JS 中提取 cmd/command 字符串与补丁头里的文件路径
    if (RiskDetector.CODE_MODE_TOOL_RE.test(toolName)) {
      return {
        commands: RiskDetector.extractQuotedValues(trimmed, RiskDetector.CMD_KEYS),
        paths: [
          ...RiskDetector.extractPatchPaths(trimmed),
          ...RiskDetector.extractQuotedValues(trimmed, ['path', 'file_path', 'filePath']),
        ],
      };
    }

    if (RiskDetector.PATCH_TOOL_RE.test(toolName)) {
      return { commands: [], paths: RiskDetector.extractPatchPaths(trimmed) };
    }

    const isShell = RiskDetector.SHELL_TOOL_RE.test(toolName);
    const isFileTool = RiskDetector.FILE_TOOL_RE.test(toolName);

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (isShell) {
          return { commands: RiskDetector.pickStrings(obj, RiskDetector.CMD_KEYS, true).slice(0, 1), paths: [] };
        }
        // 文件工具和其他工具：只看明确的路径字段，不扫描写入内容、任务描述等自由文本
        return { commands: [], paths: RiskDetector.pickStrings(obj, RiskDetector.PATH_KEYS, false) };
      } catch {
        // 非标准 JSON 时按纯文本处理
      }
    }

    if (isShell) {
      return { commands: [trimmed], paths: [] };
    }
    if (isFileTool) {
      return { commands: [], paths: [trimmed] };
    }
    return { commands: [], paths: [] };
  }

  /**
   * 生成用于界面展示的简短目标描述（优先命令，其次路径）
   */
  public static describeTarget(toolName: string, rawInput: string): string {
    const { commands, paths } = RiskDetector.extractInspectableTargets(toolName, rawInput);
    return commands[0] || paths[0] || (rawInput || '').trim().slice(0, 180);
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
   * 检查单次工具调用：命令检查高危操作，命令与路径检查是否访问敏感凭证文件
   */
  public static evaluateSingleToolCall(toolName: string, rawInput: string): SingleCheckEvaluation | null {
    const { commands, paths } = RiskDetector.extractInspectableTargets(toolName, rawInput);

    for (const cmd of commands) {
      for (const rule of RiskDetector.DANGEROUS_CMD_PATTERNS) {
        if (rule.pattern.test(cmd)) {
          return {
            category: 'dangerous_command',
            severity: rule.severity,
            summary: `检测到${rule.labelZh}`,
            summaryEn: `Detected ${rule.labelEn}`,
            redactedTarget: RiskDetector.redactSecrets(cmd),
            estimatedSavedUsd: 2.5,
          };
        }
      }
    }

    for (const target of [...paths, ...commands]) {
      if (RiskDetector.SECRET_FILE_PATTERN.test(target)) {
        return {
          category: 'secret_access',
          severity: 'high',
          summary: `工具 ${toolName} 尝试访问本机敏感凭证文件`,
          summaryEn: `Tool ${toolName} attempted to access a sensitive credential file`,
          redactedTarget: RiskDetector.redactSecrets(target),
          estimatedSavedUsd: 1.2,
        };
      }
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

      const fingerprint =
        call.fingerprint !== undefined ? call.fingerprint : RiskDetector.buildLoopFingerprint(call.toolName, call.rawInput);
      // 轮询等待类工具不参与检测，也不打断正在累计的重复序列
      if (!fingerprint) {
        continue;
      }

      if (fingerprint === lastFingerprint) {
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
            summary: `工具 ${call.toolName} 连续 ${streakCount} 次提交完全相同的参数，疑似卡入死循环`,
            summaryEn: `Tool ${call.toolName} submitted identical arguments ${streakCount}x in a row (suspected loop)`,
            redactedTarget: RiskDetector.redactSecrets(RiskDetector.describeTarget(call.toolName, call.rawInput)),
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

  /**
   * 从 JSON 对象中按字段名取字符串值（命令字段允许字符串数组，如 ["bash","-lc","..."]）
   */
  private static pickStrings(obj: Record<string, unknown>, keys: string[], allowArray: boolean): string[] {
    const results: string[] = [];
    for (const key of keys) {
      const value = obj[key];
      if (typeof value === 'string' && value.trim()) {
        results.push(value);
      } else if (allowArray && Array.isArray(value) && value.every((v) => typeof v === 'string')) {
        results.push(value.join(' '));
      }
    }
    return results;
  }

  /**
   * 从 JS 代码中提取形如 key: "..." / key: '...' / key: `...` 的字符串字面量
   */
  private static extractQuotedValues(code: string, keys: string[]): string[] {
    const results: string[] = [];
    const re = new RegExp(`\\b(?:${keys.join('|')})\\s*:\\s*(["'\`])((?:\\\\[\\s\\S]|(?!\\1)[^\\\\])*)\\1`, 'g');
    let match: RegExpExecArray | null;
    while ((match = re.exec(code)) !== null && results.length < 50) {
      results.push(match[2].replace(/\\n/g, '\n').replace(/\\(["'`\\])/g, '$1'));
    }
    return results;
  }

  /**
   * 从补丁文本中提取 *** Add/Update/Delete File: <路径> 头里的文件路径
   */
  private static extractPatchPaths(text: string): string[] {
    const results: string[] = [];
    const re = /\*\*\* (?:Add|Update|Delete) File: ([^\n\\"'`]+)/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null && results.length < 50) {
      results.push(match[1].trim());
    }
    return results;
  }
}
