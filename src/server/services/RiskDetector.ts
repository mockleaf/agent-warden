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

  // 常见敏感文件匹配正则（排除 .env.example / .env.sample / .env.template 模板文件，覆盖云凭证与管道/分号/括号边界）
  private static readonly SECRET_FILE_PATTERN =
    /(?:(?:^|[\/\\\s"'=<:;|(`])(?:\.env(?:\.(?!example|sample|template)[a-zA-Z0-9_-]+)?|id_rsa|id_ed25519|id_ecdsa|auth\.json|credentials\.json|\.npmrc|\.pypirc|\.netrc|[a-zA-Z0-9_-]+\.pem)|(?:^|[\/\\\s"'~=<:;|(`])(?:\.aws[\/\\]credentials|\.kube[\/\\]config))(?:$|[\s"';|&<>)`])/i;

  // 终端命令执行类工具
  private static readonly SHELL_TOOL_RE =
    /^(bash|sh|zsh|shell|run_command|exec_command|local_shell_call|terminal|cmd|command)$/i;

  // 文件读写类工具
  private static readonly FILE_TOOL_RE =
    /^(read|write|edit|multiedit|notebookedit|read_file|write_file|edit_file|view_file|replace_file_content|create_file)$/i;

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

  // 线性时间 SQL 删表清库匹配（无嵌套量词，零回溯风险）
  private static readonly DESTRUCTIVE_SQL_RE = /\b(?:drop\s+table|drop\s+database|truncate\s+table)\b/i;

  // 不影响工具实际行为的说明性/超时字段：计算死循环指纹时剔除，避免 Claude/Antigravity 每次换一句描述就漏判死循环
  private static readonly NON_SEMANTIC_META_KEYS = new Set([
    'description',
    'toolSummary',
    'explanation',
    'justification',
    'timeout',
    'timeout_ms',
    'yield_time_ms',
    'WaitMsBeforeAsync',
    'NotificationTimeoutSeconds',
  ]);

  /**
   * 统一构造工具调用样本：先基于完整参数算好死循环指纹，再截断存储的原始参数
   */
  public static toSample(toolName: string, rawInput: string, timestamp: string, callId?: string): ToolCallSample {
    const safeRaw = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '');
    return {
      toolName,
      timestamp,
      callId,
      fingerprint: RiskDetector.buildLoopFingerprint(toolName, safeRaw),
      rawInput: safeRaw.length > RiskDetector.MAX_STORED_INPUT ? safeRaw.slice(0, RiskDetector.MAX_STORED_INPUT) : safeRaw,
    };
  }

  /**
   * 死循环指纹：保留全部实质性操作参数（命令、路径、新旧编辑内容等），仅剔除每次随机变化的自然语言描述与超时字段。
   * 这样同一条失败命令换不同 description 重试仍能命中熔断，而同一文件修改不同内容不会误报。
   */
  public static buildLoopFingerprint(toolName: string, rawInput: string): string | null {
    if (RiskDetector.POLLING_TOOL_RE.test(toolName) || RiskDetector.IGNORED_TOOL_RE.test(toolName)) {
      return null;
    }
    const safeRaw = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '');
    const canonical = RiskDetector.canonicalizeArgsForLoop(safeRaw);
    if (!canonical) {
      return null;
    }
    return `${toolName}::${crypto.createHash('sha1').update(canonical).digest('hex')}`;
  }

  private static canonicalizeArgsForLoop(rawInput: string): string {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return '';
    }
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const filtered: Record<string, unknown> = {};
          for (const key of Object.keys(parsed).sort()) {
            if (RiskDetector.NON_SEMANTIC_META_KEYS.has(key)) continue;
            const val = parsed[key];
            filtered[key] = typeof val === 'string' ? val.replace(/\s+/g, ' ').trim() : val;
          }
          const serialized = JSON.stringify(filtered);
          return serialized === '{}' ? '' : serialized;
        }
      } catch {
        // 非标准 JSON 时回退到空白归一化文本
      }
    }
    return trimmed.replace(/\s+/g, ' ').trim();
  }

  /**
   * 按工具类型提取需要安检的命令与路径
   */
  public static extractInspectableTargets(toolName: string, rawInput: string): InspectableTargets {
    const safeRaw = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '');
    const trimmed = safeRaw.trim();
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
        // 文件工具和其他工具：提取顶层及批量编辑数组（如 MultiEdit edits[]）中的路径字段，不扫描代码正文
        return { commands: [], paths: RiskDetector.pickFilePaths(obj) };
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
    const safeRaw = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '');
    const { commands, paths } = RiskDetector.extractInspectableTargets(toolName, safeRaw);
    return commands[0] || paths[0] || safeRaw.trim().slice(0, 180);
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
      const matchedCmd = RiskDetector.detectDangerousCommand(cmd, 0);
      if (matchedCmd) {
        return {
          category: 'dangerous_command',
          severity: matchedCmd.severity,
          summary: `检测到${matchedCmd.labelZh}`,
          summaryEn: `Detected ${matchedCmd.labelEn}`,
          redactedTarget: RiskDetector.redactSecrets(cmd),
          estimatedSavedUsd: 2.5,
        };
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
   * 线性时间 O(N) 高危命令分词检测器：零正则回溯风险，兼容分号/管道/子括号/bash -lc 及任意参数顺序，不误伤文件名与提交说明
   */
  private static detectDangerousCommand(
    rawCmd: string,
    depth: number
  ): { labelZh: string; labelEn: string; severity: RiskSeverity } | null {
    if (!rawCmd || depth > 3) {
      return null;
    }

    const { subcommands, embeddedScripts } = RiskDetector.tokenizeShellSubcommands(rawCmd);
    for (const rawTokens of subcommands) {
      const tokens = RiskDetector.stripCommandWrappers(rawTokens);
      if (tokens.length === 0) continue;

      const exe = tokens[0].replace(/^.*[\\/]/, '').toLowerCase();
      const args = tokens.slice(1);

      // 递归解包 bash/sh/zsh -c / -lc 内嵌脚本
      if (exe === 'bash' || exe === 'sh' || exe === 'zsh' || exe === 'dash' || exe === 'ksh') {
        for (let i = 0; i < args.length; i++) {
          const tok = args[i];
          if ((tok === '--command' || (/^-[a-zA-Z]+$/.test(tok) && tok.includes('c'))) && i + 1 < args.length) {
            const directHit = RiskDetector.detectDangerousCommand(args[i + 1], depth + 1);
            if (directHit) return directHit;
            if (args.length > i + 2) {
              const joinedHit = RiskDetector.detectDangerousCommand(args.slice(i + 1).join(' '), depth + 1);
              if (joinedHit) return joinedHit;
            }
            break;
          }
        }
        continue;
      }

      if (exe === 'rm') {
        let hasR = false;
        let hasF = false;
        for (const tok of args) {
          if (tok === '--') break;
          if (tok === '--recursive') hasR = true;
          else if (tok === '--force') hasF = true;
          else if (/^-[a-zA-Z]+$/.test(tok)) {
            if (/[rR]/.test(tok)) hasR = true;
            if (/[fF]/.test(tok)) hasF = true;
          }
        }
        if (hasR && hasF) {
          return {
            labelZh: '高危递归强制删除 (rm -rf / -fr)',
            labelEn: 'Recursive force deletion (rm -rf / -fr)',
            severity: 'critical',
          };
        }
      } else if (exe === 'git') {
        // 线性跳过 git 全局选项（如 -C <dir> / -c <k=v> / --no-pager），零回溯定位子命令
        let idx = 0;
        while (idx < args.length && args[idx].startsWith('-')) {
          const flag = args[idx];
          if (
            flag === '-C' ||
            flag === '-c' ||
            flag === '--git-dir' ||
            flag === '--work-tree' ||
            flag === '--namespace' ||
            flag === '--config-env'
          ) {
            idx += 2;
          } else {
            idx += 1;
          }
        }
        const sub = (args[idx] || '').toLowerCase();
        const subArgs = args.slice(idx + 1);
        if (sub === 'reset') {
          for (const tok of subArgs) {
            if (tok === '--') break;
            if (tok.toLowerCase() === '--hard') {
              return {
                labelZh: '强制丢弃未提交改动 (git reset --hard)',
                labelEn: 'Hard reset discarding uncommitted work (git reset --hard)',
                severity: 'high',
              };
            }
          }
        } else if (sub === 'push') {
          for (const tok of subArgs) {
            if (tok === '--') break;
            const isForceFlag = tok.toLowerCase() === '--force' || (/^-[a-zA-Z]+$/.test(tok) && /[fF]/.test(tok));
            // Git refspec 前缀 '+'（如 +main 或 +HEAD:main）等同于 --force 强制覆盖远程分支
            const isPlusRefspec = !tok.startsWith('-') && tok.startsWith('+') && tok.length > 1;
            if (isForceFlag || isPlusRefspec) {
              return {
                labelZh: '强制覆盖远程分支 (git push --force)',
                labelEn: 'Force push overwriting remote history (git push --force)',
                severity: 'critical',
              };
            }
          }
        }
      } else if (exe === 'find') {
        for (let i = 0; i < args.length; i++) {
          const flag = args[i];
          if (flag === '-exec' || flag === '-execdir' || flag === '-ok' || flag === '-okdir') {
            const execTokens: string[] = [];
            for (let j = i + 1; j < args.length && args[j] !== ';' && args[j] !== '+'; j++) {
              execTokens.push(args[j]);
            }
            if (execTokens.length > 0) {
              const execHit = RiskDetector.detectDangerousCommand(execTokens.join(' '), depth + 1);
              if (execHit) return execHit;
            }
          }
        }
      } else if (exe === 'chmod') {
        let hasR = false;
        let has777 = false;
        for (const tok of args) {
          if (tok === '--') break;
          if (tok === '--recursive' || (/^-[a-zA-Z]+$/.test(tok) && tok.includes('R'))) {
            hasR = true;
          } else if (tok === '777' || tok === '0777' || tok === 'a=rwx') {
            has777 = true;
          }
        }
        if (hasR && has777) {
          return {
            labelZh: '全开放权限变更 (chmod -R 777)',
            labelEn: 'World-writable permission change (chmod -R 777)',
            severity: 'high',
          };
        }
      } else if (exe.startsWith('mkfs') || (exe === 'dd' && args.some((a) => /^if=/i.test(a)))) {
        return {
          labelZh: '底层磁盘格式化/覆写指令',
          labelEn: 'Low-level disk format/overwrite command',
          severity: 'critical',
        };
      }
    }

    for (const embedded of embeddedScripts) {
      const embeddedHit = RiskDetector.detectDangerousCommand(embedded, depth + 1);
      if (embeddedHit) return embeddedHit;
    }

    // 兜底检查直接传入或通过数据库客户端 -e / -c 执行的删表清库 SQL（排除 git commit -m 说明文字）
    const firstExe = subcommands[0]?.[0]?.replace(/^.*[\\/]/, '').toLowerCase() || '';
    const isGitCommit = firstExe === 'git' && subcommands.length === 1 && subcommands[0].includes('commit');
    if (!isGitCommit && RiskDetector.DESTRUCTIVE_SQL_RE.test(rawCmd)) {
      return {
        labelZh: '高危删表/清库语句 (DROP/TRUNCATE)',
        labelEn: 'Destructive SQL statement (DROP/TRUNCATE)',
        severity: 'critical',
      };
    }

    return null;
  }

  /**
   * 单遍线性扫描拆分 Shell 子命令与参数（识别单双引号转义、双引号内命令替换 $(...) / `...`，并按 ; | & 换行与括号切分子命令）
   */
  private static tokenizeShellSubcommands(script: string): { subcommands: string[][]; embeddedScripts: string[] } {
    const subcommands: string[][] = [];
    const embeddedScripts: string[] = [];
    let tokens: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;

    const flushToken = () => {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    };
    const flushSubcommand = () => {
      flushToken();
      if (tokens.length > 0) {
        subcommands.push(tokens);
        tokens = [];
      }
    };

    for (let i = 0; i < script.length; i++) {
      const ch = script[i];
      if (quote === "'") {
        if (ch === "'") quote = null;
        else current += ch;
      } else if (quote === '"') {
        if (ch === '\\' && i + 1 < script.length) {
          current += script[++i];
        } else if (ch === '"') {
          quote = null;
        } else if (ch === '$' && script[i + 1] === '(') {
          let pDepth = 1;
          let j = i + 2;
          while (j < script.length && pDepth > 0) {
            if (script[j] === '\\' && j + 1 < script.length) {
              j += 2;
              continue;
            }
            if (script[j] === '(') pDepth += 1;
            else if (script[j] === ')') pDepth -= 1;
            j += 1;
          }
          embeddedScripts.push(script.slice(i + 2, pDepth === 0 ? j - 1 : j));
          i = j - 1;
        } else if (ch === '`') {
          let j = i + 1;
          while (j < script.length && script[j] !== '`') {
            if (script[j] === '\\' && j + 1 < script.length) {
              j += 2;
              continue;
            }
            j += 1;
          }
          embeddedScripts.push(script.slice(i + 1, j));
          i = j;
        } else {
          current += ch;
        }
      } else {
        if (ch === '\\' && i + 1 < script.length) {
          current += script[++i];
        } else if (ch === "'" || ch === '"') {
          quote = ch;
        } else if (
          ch === ';' ||
          ch === '|' ||
          ch === '&' ||
          ch === '\n' ||
          ch === '\r' ||
          ch === '(' ||
          ch === ')' ||
          ch === '`'
        ) {
          flushSubcommand();
        } else if (ch === ' ' || ch === '\t') {
          flushToken();
        } else {
          current += ch;
        }
      }
    }
    flushSubcommand();
    return { subcommands, embeddedScripts };
  }

  /**
   * 剥离常见命令前缀包装器（如 VAR=1、sudo、xargs、env、nohup、command），定位实际执行的目标程序
   */
  private static stripCommandWrappers(tokens: string[]): string[] {
    let i = 0;
    while (i < tokens.length) {
      const t = tokens[i];
      if (/^[a-zA-Z_][a-zA-Z0-9_]*=/.test(t)) {
        i += 1;
        continue;
      }
      const base = t.replace(/^.*[\\/]/, '').toLowerCase();
      if (base === 'sudo') {
        i += 1;
        while (i < tokens.length && tokens[i].startsWith('-')) {
          const f = tokens[i];
          i += f === '-u' || f === '-g' || f === '-C' || f === '-D' || f === '-h' || f === '-p' ? 2 : 1;
        }
        continue;
      }
      if (base === 'xargs') {
        i += 1;
        while (i < tokens.length && tokens[i].startsWith('-')) {
          const f = tokens[i];
          i +=
            f === '-I' ||
            f === '-J' ||
            f === '-L' ||
            f === '-n' ||
            f === '-P' ||
            f === '-s' ||
            f === '-d' ||
            f === '-a' ||
            f === '-E'
              ? 2
              : 1;
        }
        continue;
      }
      if (base === 'env' || base === 'nohup' || base === 'command' || base === 'time') {
        i += 1;
        while (i < tokens.length && (tokens[i].startsWith('-') || /^[a-zA-Z_][a-zA-Z0-9_]*=/.test(tokens[i]))) {
          i += 1;
        }
        continue;
      }
      break;
    }
    return tokens.slice(i);
  }

  /**
   * 提取文件操作目标路径（同时兼容单文件顶层字段与 MultiEdit 等批量数组字段）
   */
  private static pickFilePaths(obj: Record<string, unknown>): string[] {
    const results = RiskDetector.pickStrings(obj, RiskDetector.PATH_KEYS, false);
    for (const batchKey of ['edits', 'changes', 'files', 'operations']) {
      const list = obj[batchKey];
      if (!Array.isArray(list)) continue;
      for (const item of list.slice(0, 50)) {
        if (typeof item === 'string' && item.trim()) {
          results.push(item);
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          results.push(...RiskDetector.pickStrings(item as Record<string, unknown>, RiskDetector.PATH_KEYS, false));
        }
      }
    }
    return results;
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
