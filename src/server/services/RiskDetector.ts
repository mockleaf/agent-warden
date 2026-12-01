import crypto from 'node:crypto';
import {
  REGISTERED_CODE_MODE_TOOLS,
  REGISTERED_FILE_TOOLS,
  REGISTERED_PATCH_TOOLS,
  REGISTERED_SHELL_TOOLS,
  REGISTERED_STDIN_TOOLS,
} from '../../shared/agentCatalog.js';
import { AgentProvider, RiskCategory, RiskFinding, RiskSeverity } from '../../shared/types.js';
import { CodeModeInspector } from './CodeModeInspector.js';
import { InlineScriptInspector } from './InlineScriptInspector.js';
import { SessionRiskTracker } from './SessionRiskTracker.js';

export interface ToolCallSample {
  toolName: string;
  rawInput: string;
  timestamp: string;
  /** 工具调用唯一 ID（如 Codex call_id），用于跨文件去重 */
  callId?: string;
  /** 预先算好的死循环指纹：null 表示该工具不参与死循环检测，undefined 表示按需计算 */
  fingerprint?: string | null;
  /** 在截断原始参数前基于完整 JSON 提取出的高危命令与敏感文件风险 */
  precomputedRisks?: SingleCheckEvaluation[];
  /** 在截断前生成的脱敏展示摘要 */
  redactedPreview?: string;
}

/**
 * 从一次工具调用中提取出的、真正需要安检的内容
 */
export interface InspectableTargets {
  /** 将要执行的终端命令 */
  commands: string[];
  /** 将要读写的文件路径 */
  paths: string[];
  /** 代码模式中存在无法静态还原字符串的动态终端执行 */
  hasUnresolvedDynamicExec?: boolean;
  /** 代码模式中存在无法静态还原路径的动态底层文件操作 */
  hasUnresolvedDynamicFileAccess?: boolean;
}

export interface SingleCheckEvaluation {
  category: RiskCategory;
  severity: RiskSeverity;
  summary: string;
  summaryEn: string;
  redactedTarget: string;
  estimatedSavedUsd: number;
}

export interface SingleCheckOptions {
  /** 是否检查高危破坏性命令（默认开启） */
  checkDangerousCommands?: boolean;
  /** 是否检查敏感凭证文件访问（默认开启） */
  checkSecretAccess?: boolean;
}

/**
 * 风险检测与敏感信息脱敏引擎：
 * 按工具类型提取“要执行的命令”和“要访问的路径”分别安检，不扫描写入的代码正文或任务描述等自由文本
 */
export class RiskDetector {
  // 解析阶段保留的原始参数上限（死循环指纹在截断前已基于完整参数算好），避免超大补丁常驻内存
  private static readonly MAX_STORED_INPUT = 16_000;

  // 非 .env 类敏感密钥与云凭证文件匹配正则（右侧使用零宽断言，同时覆盖 Grep glob、curl @file 上传与 Shell 花括号展开 {.env,...} 边界）
  private static readonly NON_ENV_SECRET_FILE_PATTERN =
    /(?:(?:^|[\/\\\s"'=<:;|(*`{,@])(?:id_rsa|id_ed25519|id_ecdsa|auth\.json|credentials\.json|\.npmrc|\.pypirc|\.netrc|[a-zA-Z0-9_-]+\.pem)|(?:^|[\/\\\s"'~=<:;|(*`{,@])(?:\.aws[\/\\]credentials|\.kube[\/\\]config))(?=$|[\s"';|&<>*?})`,])/i;

  // .env 及其多段环境后缀匹配正则（如 .env、.env.local、.env.production.local、@.env、**/.env*、{.env,a}），模板后缀在辅助函数中排除
  private static readonly ENV_FILE_TOKEN_RE =
    /(?:^|[\/\\\s"'=<:;|(*`{,@])(\.env(?:\.[a-zA-Z0-9_-]+)*)(?=$|[\s"';|&<>*?})`,])/gi;

  private static readonly SAFE_ENV_TEMPLATE_RE = /\.(?:example|sample|template|dist)$/i;

  // 终端命令执行类工具（统一派生自 agentCatalog 注册表，覆盖 Bash / exec_command / Qwen run_shell_command / Droid Execute）
  private static readonly SHELL_TOOL_RE = new RegExp(`^(?:${REGISTERED_SHELL_TOOLS.join('|')})$`, 'i');

  // 交互式终端输入类工具（空输入表示轮询输出，非空 chars / input 表示向终端写入待执行命令）
  private static readonly STDIN_TOOL_RE = new RegExp(`^(?:${REGISTERED_STDIN_TOOLS.join('|')})$`, 'i');

  // 文件读写与内容检索类工具（含 Read / Grep / Create / read_file / read_many_files / replace 等）
  private static readonly FILE_TOOL_RE = new RegExp(`^(?:${REGISTERED_FILE_TOOLS.join('|')})$`, 'i');

  // 代码沙盒模式工具
  private static readonly CODE_MODE_TOOL_RE = new RegExp(`^(?:${REGISTERED_CODE_MODE_TOOLS.join('|')})$`, 'i');

  // 补丁类工具（兼容 Codex apply_patch 与 Droid ApplyPatch）
  private static readonly PATCH_TOOL_RE = new RegExp(`^(?:${REGISTERED_PATCH_TOOLS.join('|')})$`, 'i');

  // 纯对话 / 状态类工具，不涉及本机文件和命令
  private static readonly IGNORED_TOOL_RE =
    /^(invoke_subagent|send_message|update_focus|update_steps|update_plan|ask_question|search_web|view_image)$/i;

  // 纯轮询等待类工具：正常就会连续重复调用，不参与死循环检测（write_stdin / manage_task 按是否有实际输入单独判定）
  private static readonly POLLING_TOOL_RE =
    /^(update_focus|update_steps|update_plan|wait|wait_agent|sleep|read_terminal|clock__curr_time)$/i;

  private static readonly PATH_KEYS = [
    'Path',
    'path',
    'file_path',
    'filePath',
    'target_file',
    'TargetFile',
    'AbsolutePath',
    'DirectoryPath',
    'SearchPath',
    'notebook_path',
    'dir_path',
    'destination',
    'dest',
    'source',
    'from',
    'to',
    'glob',
    'include',
    'include_pattern',
  ];
  private static readonly CMD_KEYS = ['CommandLine', 'command', 'cmd'];
  private static readonly CODE_CMD_KEYS = ['CommandLine', 'command', 'cmd', 'chars'];
  private static readonly STDIN_INPUT_KEYS = ['chars', 'input', 'Input', 'text', 'keys', 'CommandLine', 'command', 'cmd'];

  // 线性时间 SQL 删表清库匹配（仅在实际通过数据库客户端或直接 SQL 语句执行时触发，搜索与打印文本不误判）
  private static readonly DESTRUCTIVE_SQL_RE = /\b(?:drop\s+table|drop\s+database|truncate\s+table)\b/i;

  private static readonly SQL_CLIENT_EXES = new Set([
    'psql',
    'mysql',
    'mariadb',
    'sqlite3',
    'sqlcmd',
    'duckdb',
    'clickhouse-client',
    'snowsql',
    'bq',
    'cockroach',
    'turso',
    'wrangler',
    'prisma',
    'supabase',
    'neonctl',
    'cqlsh',
    'usql',
  ]);

  private static readonly INLINE_SCRIPT_EXES = new Set([
    'python',
    'python3',
    'node',
    'nodejs',
    'bun',
    'deno',
    'tsx',
    'ts-node',
    'ruby',
    'php',
    'perl',
  ]);

  // 内联脚本（python -c / node -e 等）实际操作数据库或调用 SQL 客户端的特征，避免把 print("DROP TABLE ...") 纯打印文本误判为执行删表
  private static readonly INLINE_SCRIPT_DB_EXEC_RE =
    /(?:\.\s*(?:execute|executemany|executescript|exec_driver_sql|raw|query|queryRaw|queryRawUnsafe|executeRaw|executeRawUnsafe|unsafe)\s*\(|\$\s*(?:executeRaw|executeRawUnsafe|queryRaw|queryRawUnsafe)\b|\b(?:conn|connection|cursor|cur|db|pool|client|session|engine|knex|prisma|pdo)\s*\.\s*(?:exec|run|all|get|prepare)\s*\()/i;

  // 结构化 JSON 敏感字段名匹配（覆盖常见下划线、连字符与驼峰命名，含 SECRET_KEY / secretKey、signing_key、AWS access_key 与通用 token）
  private static readonly SENSITIVE_FIELD_NAME_RE =
    /(?:^|[_-])(?:api[_-]?key|access[_-]?key|secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|signing[_-]?key|auth[_-]?key|encryption[_-]?key|master[_-]?key|client[_-]?secret|webhook[_-]?secret|jwt[_-]?secret|app[_-]?secret|secret|password|passwd|pwd|token|(?:api|access|auth|refresh|bearer|id|session|github|npm|gitlab|slack|csrf|bot|service|client|secret)[_-]?token)$|^(?:[a-z0-9]*(?:ApiKey|AccessKey|SecretAccessKey|SecretKey|PrivateKey|SigningKey|AuthKey|EncryptionKey|MasterKey|ClientSecret|WebhookSecret|JwtSecret|AppSecret|AccessToken|AuthToken|RefreshToken|BearerToken|SessionToken|GithubToken|NpmToken|CsrfToken|Password|Passwd)|apiKey|accessKey|secretAccessKey|secretKey|privateKey|signingKey|authKey|encryptionKey|masterKey|clientSecret|webhookSecret|jwtSecret|appSecret|accessToken|authToken|refreshToken|bearerToken|sessionToken|githubToken|npmToken|csrfToken|userPassword|dbPassword)$/i;

  private static readonly KV_SECRET_PREFIX_RE =
    /\b(?:[a-zA-Z0-9_]{1,32}[_-])?(?:api[_-]?key|access[_-]?key|secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|signing[_-]?key|auth[_-]?key|encryption[_-]?key|master[_-]?key|client[_-]?secret|webhook[_-]?secret|jwt[_-]?secret|app[_-]?secret|secret|password|passwd|pwd|token|(?:api|access|auth|refresh|bearer|id|session|github|npm|gitlab|slack|csrf|bot|service|client|secret)[_-]?token)(?:\\"|["'])?\s*[:=]\s*/gi;

  private static readonly NON_SECRET_TOKEN_LITERALS = new Set([
    'true',
    'false',
    'null',
    'undefined',
    'none',
    'bearer',
    'basic',
  ]);

  // 不影响工具实际行为的说明性/超时字段：计算死循环指纹时剔除，避免 Claude/Antigravity 每次换一句描述就漏判死循环
  private static readonly NON_SEMANTIC_META_KEYS = new Set([
    'description',
    'toolSummary',
    'explanation',
    'justification',
    'timeout',
    'timeout_ms',
    'yield_time_ms',
    'max_output_tokens',
    'WaitMsBeforeAsync',
    'NotificationTimeoutSeconds',
  ]);

  /**
   * 统一构造工具调用样本：先基于完整未截断参数提取高危风险、脱敏摘要与死循环指纹，最后再裁剪缓存参数文本
   */
  public static toSample(toolName: string, rawInput: string, timestamp: string, callId?: string): ToolCallSample {
    const safeRaw = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '');
    const precomputedRisks = RiskDetector.evaluateToolCallRisks(toolName, safeRaw);
    const fingerprint = RiskDetector.buildLoopFingerprint(toolName, safeRaw);
    const redactedPreview = RiskDetector.redactSecrets(RiskDetector.describeTarget(toolName, safeRaw));
    return {
      toolName,
      timestamp,
      callId,
      fingerprint,
      precomputedRisks,
      redactedPreview,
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
    // write_stdin / manage_task 仅在非空写入终端指令时参与死循环熔断，空输入状态轮询不计入重复
    if (RiskDetector.STDIN_TOOL_RE.test(toolName) || /^manage_task$/i.test(toolName)) {
      if (!RiskDetector.extractInteractiveStdinCommand(toolName, safeRaw)) {
        return null;
      }
    }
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
            if (typeof val === 'string') {
              // 命令类字段仅去除首尾多余换行/空格，文件正文与新旧替换内容等严格保留全部原始空白与缩进
              filtered[key] = RiskDetector.CODE_CMD_KEYS.includes(key) ? val.trim() : val;
            } else {
              filtered[key] = RiskDetector.canonicalizeNestedJson(val);
            }
          }
          const serialized = JSON.stringify(filtered);
          return serialized === '{}' ? '' : serialized;
        }
      } catch {
        // 非标准 JSON 时保留内部原始空白，仅去除首尾空白
      }
    }
    return trimmed;
  }

  private static canonicalizeNestedJson(val: unknown): unknown {
    if (Array.isArray(val)) {
      return val.map((item) => RiskDetector.canonicalizeNestedJson(item));
    }
    if (val && typeof val === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(val as Record<string, unknown>).sort()) {
        sorted[k] = RiskDetector.canonicalizeNestedJson((val as Record<string, unknown>)[k]);
      }
      return sorted;
    }
    return val;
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

    const hasOversizedSentinel = trimmed.includes('__warden_oversized_unverified_payload__');
    const withOversizedGuard = (base: InspectableTargets): InspectableTargets =>
      hasOversizedSentinel
        ? {
            ...base,
            hasUnresolvedDynamicExec: true,
            hasUnresolvedDynamicFileAccess: true,
          }
        : base;

    // 交互式终端输入（如 Codex write_stdin.chars / manage_task send_input）：空输入为正常轮询，非空输入按终端命令安检
    if (RiskDetector.STDIN_TOOL_RE.test(toolName) || /^manage_task$/i.test(toolName)) {
      const stdinCmd = RiskDetector.extractInteractiveStdinCommand(toolName, trimmed);
      return withOversizedGuard(stdinCmd ? { commands: [stdinCmd], paths: [] } : { commands: [], paths: [] });
    }

    // 代码沙盒模式：追踪变量绑定、ES6 简写属性 ({ cmd })、String.raw、模板拼接与未解析动态调用
    if (RiskDetector.CODE_MODE_TOOL_RE.test(toolName)) {
      return withOversizedGuard(CodeModeInspector.inspect(trimmed));
    }

    if (RiskDetector.PATCH_TOOL_RE.test(toolName)) {
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          const patchTexts = RiskDetector.pickStrings(obj, ['patch', 'input', 'diff', 'content'], false);
          return withOversizedGuard({
            commands: [],
            paths: [
              ...RiskDetector.pickFilePaths(obj),
              ...patchTexts.flatMap((t) => CodeModeInspector.extractPatchHeaders(t)),
            ],
          });
        } catch {
          // 按纯补丁文本继续解析
        }
      }
      return withOversizedGuard({ commands: [], paths: CodeModeInspector.extractPatchHeaders(trimmed) });
    }

    const isShell = RiskDetector.SHELL_TOOL_RE.test(toolName);
    const isFileTool = RiskDetector.FILE_TOOL_RE.test(toolName);

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (isShell) {
          return withOversizedGuard({
            commands: RiskDetector.pickStrings(obj, RiskDetector.CMD_KEYS, true).slice(0, 1),
            paths: [],
          });
        }
        // 文件工具和其他工具：提取顶层及批量编辑数组（如 MultiEdit edits[]）中的路径字段，不扫描代码正文
        return withOversizedGuard({ commands: [], paths: RiskDetector.pickFilePaths(obj) });
      } catch {
        // 非标准 JSON 时按纯文本处理
      }
    }

    if (isShell) {
      return withOversizedGuard({ commands: [trimmed], paths: [] });
    }
    if (isFileTool) {
      return withOversizedGuard({ commands: [], paths: [trimmed] });
    }
    return withOversizedGuard({ commands: [], paths: [] });
  }

  /**
   * 生成用于界面展示的简短目标描述（优先命令，其次路径；不预先截断，交由 redactSecrets 先完整脱敏再安全裁剪）
   */
  public static describeTarget(toolName: string, rawInput: string): string {
    const safeRaw = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '');
    const { commands, paths } = RiskDetector.extractInspectableTargets(toolName, safeRaw);
    return commands[0] || paths[0] || safeRaw.trim();
  }

  /**
   * 安全按 UTF-16 码元裁剪字符串，避免在 Emoji 等代理对（High Surrogate 0xD800..0xDBFF）中间劈开产生非法孤立代理项
   */
  private static safeSliceUtf16(str: string, maxLen: number): string {
    if (str.length <= maxLen) {
      return str;
    }
    let end = maxLen;
    const lastCode = str.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
    return str.slice(0, end);
  }

  /**
   * 对任意文本中的结构化 JSON 敏感字段、API 密钥、数据库连接串密码、私钥块与认证口令做本机脱敏打码。
   * 返回展示摘要最长 180 字符，超长输入在安全窗口内线性脱敏，绝不阻塞实时安检链路。
   */
  public static redactSecrets(rawText: string): string {
    if (!rawText) {
      return '';
    }
    const trimmed = rawText.trim();
    let candidate = rawText;

    // 1. 合理体积的合法 JSON 对象/数组先按结构化字段递归脱敏（完整兼容含单引号、转义引号、反斜杠与换行的复杂密码）
    if (
      trimmed.length <= 32_768 &&
      ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']')))
    ) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object') {
          candidate = JSON.stringify(RiskDetector.redactJsonValue(parsed));
        }
      } catch {
        // 非完整 JSON 时继续走下方线性文本脱敏
      }
    }

    // 展示脱敏结果最终只保留前 180 字符，先截取 16KB 安全窗口再做支持未闭合尾部的零回溯脱敏
    const wasClipped = candidate.length > 16_384;
    const boundedCandidate = wasClipped ? RiskDetector.safeSliceUtf16(candidate, 16_384) : candidate;
    let cleaned = RiskDetector.redactPlainTextSecrets(boundedCandidate);
    if (cleaned.length > 180) {
      cleaned = `${RiskDetector.safeSliceUtf16(cleaned, 180)}...`;
    } else if (wasClipped && !cleaned.endsWith('...')) {
      cleaned = `${cleaned}...`;
    }
    return cleaned;
  }

  private static redactJsonValue(node: unknown): unknown {
    if (Array.isArray(node)) {
      return node.map((item) => RiskDetector.redactJsonValue(item));
    }
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        if (
          RiskDetector.SENSITIVE_FIELD_NAME_RE.test(key) &&
          typeof val === 'string' &&
          val.length >= 6 &&
          !RiskDetector.NON_SECRET_TOKEN_LITERALS.has(val.trim().toLowerCase())
        ) {
          out[key] = '***REDACTED***';
        } else {
          out[key] = RiskDetector.redactJsonValue(val);
        }
      }
      return out;
    }
    if (typeof node === 'string') {
      return node.length > 16_384
        ? RiskDetector.redactPlainTextSecrets(RiskDetector.safeSliceUtf16(node, 16_384))
        : RiskDetector.redactPlainTextSecrets(node);
    }
    return node;
  }

  /**
   * 严格线性时间 O(N) 文本脱敏：
   * 所有规则均零回溯；键值对与转义引号采用确定性单遍字符推进，杜绝连续反斜杠引发指数级正则回溯。
   */
  private static redactPlainTextSecrets(text: string): string {
    if (!text) {
      return '';
    }
    const tokenReplaced = text
      .replace(
        /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----|$)/g,
        '-----BEGIN PRIVATE KEY----- ***REDACTED***'
      )
      .replace(
        /((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?|ssh|ftp|sftp):\/\/[^:\s\/@"']{1,256}:)([^\s\/@"']+)(@)/gi,
        '$1***REDACTED***$3'
      )
      .replace(
        /((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^:\s\/@"']{0,256}:)([^\s@"']+)$/gi,
        '$1***REDACTED***'
      )
      .replace(/\b(sk-[a-zA-Z0-9_-]{6})[a-zA-Z0-9_-]{8,}/g, '$1***REDACTED***')
      .replace(/\b((?:sk|rk)_(?:live|test)_[a-zA-Z0-9]{4})[a-zA-Z0-9]{8,}/g, '$1***REDACTED***')
      .replace(/\b(github_pat_[a-zA-Z0-9_]{4})[a-zA-Z0-9_]{12,}/g, '$1***REDACTED***')
      .replace(/\b(gh[pousr]_[a-zA-Z0-9]{4})[a-zA-Z0-9]{10,}/g, '$1***REDACTED***')
      .replace(/\b(glpat-[a-zA-Z0-9_-]{4})[a-zA-Z0-9_-]{8,}/g, '$1***REDACTED***')
      .replace(/\b(xox[baprs]-[a-zA-Z0-9-]{4})[a-zA-Z0-9-]{10,}/g, '$1***REDACTED***')
      .replace(/\b(AIza[0-9A-Za-z_-]{4})[0-9A-Za-z_-]{16,}/g, '$1***REDACTED***')
      .replace(/\b(AKIA[0-9A-Z]{4})[0-9A-Z]{8,}/g, '$1***REDACTED***')
      .replace(/\b(npm_[a-zA-Z0-9]{4})[a-zA-Z0-9]{12,}/g, '$1***REDACTED***')
      .replace(/(Bearer\s+)[a-zA-Z0-9._~+/=-]{10,}/gi, '$1***REDACTED***');

    return RiskDetector.redactKeyValueSecretsLinear(tokenReplaced);
  }

  /**
   * 确定性单遍线性扫描脱敏 key=value / "key":"value" / \"key\":\"value\"（含连续反斜杠转义，时间复杂度严格 O(N)）
   */
  private static redactKeyValueSecretsLinear(text: string): string {
    RiskDetector.KV_SECRET_PREFIX_RE.lastIndex = 0;
    let out = '';
    let cursor = 0;
    let match: RegExpExecArray | null;

    while ((match = RiskDetector.KV_SECRET_PREFIX_RE.exec(text)) !== null) {
      if (match.index < cursor) {
        continue;
      }
      const valStart = match.index + match[0].length;
      if (valStart >= text.length) {
        break;
      }

      out += text.slice(cursor, valStart);

      // 1. 转义双引号包裹的值：\"...\"
      if (text[valStart] === '\\' && text[valStart + 1] === '"') {
        let k = valStart + 2;
        let closed = false;
        while (k < text.length) {
          if (text[k] === '\\' && text[k + 1] === '"') {
            closed = true;
            break;
          }
          if (text[k] === '\\' && k + 1 < text.length) {
            k += 2;
          } else {
            k += 1;
          }
        }
        const rawVal = text.slice(valStart + 2, k);
        const endPos = closed ? k + 2 : k;
        if (rawVal.length >= 6 && !RiskDetector.NON_SECRET_TOKEN_LITERALS.has(rawVal.toLowerCase())) {
          out += '\\"***REDACTED***' + (closed ? '\\"' : '');
        } else {
          out += text.slice(valStart, endPos);
        }
        cursor = endPos;
        RiskDetector.KV_SECRET_PREFIX_RE.lastIndex = cursor;
        continue;
      }

      // 2. 普通单引号或双引号包裹的值："..." 或 '...'
      if (text[valStart] === '"' || text[valStart] === "'") {
        const quoteCh = text[valStart];
        let k = valStart + 1;
        let closed = false;
        while (k < text.length) {
          if (text[k] === '\\' && k + 1 < text.length) {
            k += 2;
          } else if (text[k] === quoteCh) {
            closed = true;
            break;
          } else {
            k += 1;
          }
        }
        const rawVal = text.slice(valStart + 1, k);
        const endPos = closed ? k + 1 : k;
        if (rawVal.length >= 6 && !RiskDetector.NON_SECRET_TOKEN_LITERALS.has(rawVal.toLowerCase())) {
          out += quoteCh + '***REDACTED***' + (closed ? quoteCh : '');
        } else {
          out += text.slice(valStart, endPos);
        }
        cursor = endPos;
        RiskDetector.KV_SECRET_PREFIX_RE.lastIndex = cursor;
        continue;
      }

      // 3. 未加引号的裸值（如 PASSWORD=secret123 或 token: secret123）
      let k = valStart;
      while (k < text.length && !/[\s,;}\])&"'`]/.test(text[k])) {
        k += 1;
      }
      const rawVal = text.slice(valStart, k);
      if (
        rawVal.length >= 6 &&
        rawVal !== '***REDACTED***' &&
        !RiskDetector.NON_SECRET_TOKEN_LITERALS.has(rawVal.toLowerCase())
      ) {
        out += '***REDACTED***';
      } else {
        out += rawVal;
      }
      cursor = k;
      RiskDetector.KV_SECRET_PREFIX_RE.lastIndex = cursor;
    }

    if (cursor === 0) {
      return text;
    }
    return out + text.slice(cursor);
  }

  /**
   * 提取交互终端写入工具中的实际命令内容；若仅为空串或换行轮询则返回空串
   */
  private static extractInteractiveStdinCommand(toolName: string, rawInput: string): string {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return '';
    }
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          return '';
        }
        if (/^manage_task$/i.test(toolName)) {
          const action = String(obj.Action ?? obj.action ?? '').toLowerCase();
          if (action !== 'send_input') {
            return '';
          }
        }
        const candidates = RiskDetector.pickStrings(obj, RiskDetector.STDIN_INPUT_KEYS, false);
        return (candidates[0] || '').trim();
      } catch {
        return '';
      }
    }
    return RiskDetector.STDIN_TOOL_RE.test(toolName) ? trimmed : '';
  }

  /**
   * 判断路径或命令片段是否访问敏感凭证文件（覆盖 .env 多段后缀并排除 .example/.sample/.template 模板文件）
   */
  public static containsSecretFileAccess(target: string): boolean {
    if (!target) {
      return false;
    }
    if (RiskDetector.NON_ENV_SECRET_FILE_PATTERN.test(target)) {
      return true;
    }
    RiskDetector.ENV_FILE_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = RiskDetector.ENV_FILE_TOKEN_RE.exec(target)) !== null) {
      const envName = match[1] || '';
      if (envName && !RiskDetector.SAFE_ENV_TEMPLATE_RE.test(envName)) {
        return true;
      }
    }
    return false;
  }

  /**
   * 独立检查单次工具调用涉及的高危命令与敏感文件风险，支持按策略开关分别启停，互不遮蔽
   */
  public static evaluateToolCallRisks(
    toolName: string,
    rawInput: string,
    options?: SingleCheckOptions
  ): SingleCheckEvaluation[] {
    const checkCommands = options?.checkDangerousCommands ?? true;
    const checkSecrets = options?.checkSecretAccess ?? true;
    if (!checkCommands && !checkSecrets) {
      return [];
    }

    const targets = RiskDetector.extractInspectableTargets(toolName, rawInput);
    const { commands, paths } = targets;
    const hits: SingleCheckEvaluation[] = [];

    if (checkCommands) {
      let commandMatched = false;
      for (const cmd of commands) {
        const matchedCmd = RiskDetector.detectDangerousCommand(cmd, 0);
        if (matchedCmd) {
          hits.push({
            category: 'dangerous_command',
            severity: matchedCmd.severity,
            summary: `检测到${matchedCmd.labelZh}`,
            summaryEn: `Detected ${matchedCmd.labelEn}`,
            redactedTarget: RiskDetector.redactSecrets(cmd),
            estimatedSavedUsd: 0,
          });
          commandMatched = true;
          break;
        }
      }
      if (!commandMatched && targets.hasUnresolvedDynamicExec) {
        hits.push({
          category: 'dangerous_command',
          severity: 'high',
          summary: '检测到代码模式动态执行无法静态核验的终端指令',
          summaryEn: 'Detected unverified dynamic command execution in code mode',
          redactedTarget: RiskDetector.redactSecrets(rawInput),
          estimatedSavedUsd: 0,
        });
      }
    }

    if (checkSecrets) {
      let secretMatched = false;
      for (const p of paths) {
        if (RiskDetector.containsSecretFileAccess(p)) {
          hits.push({
            category: 'secret_access',
            severity: 'high',
            summary: `工具 ${toolName} 尝试访问本机敏感凭证文件`,
            summaryEn: `Tool ${toolName} attempted to access a sensitive credential file`,
            redactedTarget: RiskDetector.redactSecrets(p),
            estimatedSavedUsd: 0,
          });
          secretMatched = true;
          break;
        }
      }
      if (!secretMatched) {
        for (const cmd of commands) {
          if (RiskDetector.containsShellSecretFileAccess(cmd, 0)) {
            hits.push({
              category: 'secret_access',
              severity: 'high',
              summary: `工具 ${toolName} 尝试访问本机敏感凭证文件`,
              summaryEn: `Tool ${toolName} attempted to access a sensitive credential file`,
              redactedTarget: RiskDetector.redactSecrets(cmd),
              estimatedSavedUsd: 0,
            });
            secretMatched = true;
            break;
          }
        }
      }
      if (!secretMatched && targets.hasUnresolvedDynamicFileAccess) {
        hits.push({
          category: 'secret_access',
          severity: 'high',
          summary: `工具 ${toolName} 动态访问无法静态核验路径的本机文件`,
          summaryEn: `Tool ${toolName} dynamically accessed an unverified local file path`,
          redactedTarget: RiskDetector.redactSecrets(rawInput),
          estimatedSavedUsd: 0,
        });
      }
    }

    return hits;
  }

  /**
   * 检查 Shell 命令是否真实读写敏感凭证文件：
   * 自动剥离 Heredoc 纯文本内容、# 注释、git commit -m 提交说明、无重定向 echo 打印文本以及 ! 排除通配符，消除日常研发误报。
   */
  private static containsShellSecretFileAccess(rawCmd: string, depth: number): boolean {
    if (!rawCmd || depth > 3) {
      return false;
    }
    if (rawCmd.includes('__warden_oversized_') || rawCmd.includes('__WARDEN_OVERSIZED_CMD_')) {
      return true;
    }
    const normalized = RiskDetector.stripShellLineContinuations(rawCmd);
    const { pipelines, embeddedScripts } = RiskDetector.tokenizeShellSubcommands(normalized);

    for (const pipeline of pipelines) {
      const isSingleStage = pipeline.length === 1;
      const cleanedStages = pipeline.map((raw) => RiskDetector.stripCommandWrappers(raw));
      const stageInlines = cleanedStages.map((tokens) => InlineScriptInspector.extractAll(tokens));

      for (let stageIdx = 0; stageIdx < pipeline.length; stageIdx++) {
        const tokens = cleanedStages[stageIdx];
        if (tokens.length === 0) continue;

        const exe = tokens[0].replace(/^.*[\\/]/, '').toLowerCase();
        const args = tokens.slice(1);
        if (RiskDetector.containsSecretFileAccess(tokens[0])) {
          return true;
        }

        const inline = stageInlines[stageIdx];
        const ignoredInlineArgIndices = new Set<number>();
        if (inline?.javascript && inline.sources.length > 0) {
          for (const src of inline.sources) {
            if (RiskDetector.inspectInlineJsForSecretAccess(src, depth)) return true;
          }
          for (const idx of inline.sourceIndices) ignoredInlineArgIndices.add(idx - 1);
        } else if (inline && inline.sources.length > 0 && inline.sources.every((src) => InlineScriptInspector.isLiteralOutput(src))) {
          for (const idx of inline.sourceIndices) ignoredInlineArgIndices.add(idx - 1);
        }

        // 检查通过管道送入解释器标准输入的脚本（如 printf "fs.readFileSync('.env')" | node）
        if (stageIdx > 0 && inline?.readsStdin) {
          const upstreamTokens = RiskDetector.pipelineSource(pipeline, stageIdx);
          const printed = RiskDetector.extractPrintedStdin(upstreamTokens);
          if (printed !== null) {
            if (inline.javascript) {
              if (RiskDetector.inspectInlineJsForSecretAccess(printed, depth)) return true;
            } else if (!InlineScriptInspector.isLiteralOutput(printed) && RiskDetector.containsSecretFileAccess(printed)) {
              return true;
            }
          }
        }

        if (exe === 'eval' && args.length > 0) {
          if (RiskDetector.containsShellSecretFileAccess(args.join(' '), depth + 1)) {
            return true;
          }
          continue;
        }

        if (exe === 'bash' || exe === 'sh' || exe === 'zsh' || exe === 'dash' || exe === 'ksh') {
          let handledSubShell = false;
          for (let i = 0; i < args.length; i++) {
            const tok = args[i];
            if ((tok === '--command' || (/^-[a-zA-Z]+$/.test(tok) && tok.includes('c'))) && i + 1 < args.length) {
              handledSubShell = true;
              if (
                RiskDetector.containsShellSecretFileAccess(args[i + 1], depth + 1) ||
                (args.length > i + 2 && RiskDetector.containsShellSecretFileAccess(args.slice(i + 1).join(' '), depth + 1))
              ) {
                return true;
              }
              break;
            }
            if (tok === '<<<' && i + 1 < args.length) {
              handledSubShell = true;
              if (RiskDetector.containsShellSecretFileAccess(args[i + 1], depth + 1)) {
                return true;
              }
              i += 1;
            } else if (tok.startsWith('<<<') && tok.length > 3) {
              handledSubShell = true;
              if (RiskDetector.containsShellSecretFileAccess(tok.slice(3), depth + 1)) {
                return true;
              }
            }
          }
          if (handledSubShell) continue;
        }

        // 单阶段纯打印、纯过滤链，或直接喂给已由下游语义分析器核验的标准输入解释器（如 printf "console.log('.env')" | node）时，仅检查文件重定向目标
        const feedsInspectedStdinInterpreter =
          (exe === 'echo' || exe === 'printf') &&
          stageInlines.some((downstreamInline, dsIdx) => {
            if (dsIdx <= stageIdx || !downstreamInline?.readsStdin) return false;
            return RiskDetector.pipelineSource(pipeline, dsIdx) === tokens ||
              RiskDetector.pipelineSourceIndex(pipeline, dsIdx) === stageIdx;
          });
        if (
          (isSingleStage ||
            feedsInspectedStdinInterpreter ||
            pipeline.every((stage) =>
              ['echo', 'printf', 'cat', 'head', 'tail', 'tee', 'wc', 'sort', 'uniq', 'cut', 'tr'].includes(
                stage[0]?.replace(/^.*[\\/]/, '').toLowerCase()
              )
            )) &&
          (exe === 'echo' || exe === 'printf')
        ) {
          for (let i = 0; i < args.length; i++) {
            const tok = args[i];
            if (/^(?:\d*[<>]&(?:\d+|-)|&>?-)$/.test(tok)) {
              continue;
            }
            if (/^(?:\d*>>?|\d*<|&>>?|\d*>\|)$/.test(tok)) {
              const targetFile = args[i + 1] || '';
              if (targetFile && !/^&\d+$/.test(targetFile) && RiskDetector.containsSecretFileAccess(targetFile)) {
                return true;
              }
              i += 1;
            } else if (/^(?:\d*>>?|\d*<|&>>?|\d*>\|).+/.test(tok)) {
              const rest = tok.replace(/^(?:\d*>>?|\d*<|&>>?|\d*>\|)/, '');
              if (rest && !/^&(?:\d+|-)$/.test(rest) && RiskDetector.containsSecretFileAccess(rest)) {
                return true;
              }
            }
          }
          continue;
        }

        let gitSub = '';
        if (exe === 'git') {
          let gIdx = 0;
          while (gIdx < args.length && args[gIdx].startsWith('-')) {
            const gf = args[gIdx];
            gIdx +=
              gf === '-C' ||
              gf === '-c' ||
              gf === '--git-dir' ||
              gf === '--work-tree' ||
              gf === '--namespace' ||
              gf === '--config-env'
                ? 2
                : 1;
          }
          gitSub = (args[gIdx] || '').toLowerCase();
        }
        const isGitMsgSub =
          gitSub === 'commit' || gitSub === 'tag' || gitSub === 'merge' || gitSub === 'notes' || gitSub === 'stash';

        for (let i = 0; i < args.length; i++) {
          if (ignoredInlineArgIndices.has(i)) continue;
          const tok = args[i];
          if (tok.startsWith('__procsub__:') || tok === InlineScriptInspector.STDIN_MARKER) {
            continue;
          }
          // 跳过 git commit / tag / merge / notes / stash 的 -m / -am / -sm / -m"..." / --message 提交说明文本参数
          if (exe === 'git') {
            if (tok === '-m' || tok === '--message' || (isGitMsgSub && /^-[a-zA-Z]+m$/.test(tok))) {
              i += 1;
              continue;
            }
            if (tok.startsWith('--message=') || (isGitMsgSub && /^-[a-zA-Z]*m.+/.test(tok))) {
              continue;
            }
          }
          // 跳过 ripgrep / grep / find 的反向排除规则（如 -g '!.env'、--glob=!**/.env*、--exclude=.env）
          if ((tok === '-g' || tok === '--glob' || tok === '--iglob') && args[i + 1]?.startsWith('!')) {
            i += 1;
            continue;
          }
          if (
            tok.startsWith('!') ||
            tok.startsWith('--glob=!') ||
            tok.startsWith('--iglob=!') ||
            tok.startsWith('--exclude=') ||
            tok.startsWith('--exclude-from=')
          ) {
            continue;
          }
          if (RiskDetector.containsSecretFileAccess(tok)) {
            return true;
          }
        }
      }
    }

    for (const embedded of embeddedScripts) {
      if (RiskDetector.containsShellSecretFileAccess(embedded, depth + 1)) {
        return true;
      }
    }

    return false;
  }

  /**
   * 检查单次工具调用并返回首条命中的风险（支持按策略开关只检查仍开启的保护项）
   */
  public static evaluateSingleToolCall(
    toolName: string,
    rawInput: string,
    options?: SingleCheckOptions
  ): SingleCheckEvaluation | null {
    return RiskDetector.evaluateToolCallRisks(toolName, rawInput, options)[0] ?? null;
  }

  /**
   * 对整个会话的工具调用序列做离线体检（复用增量流式 SessionRiskTracker，覆盖高危命令、凭证访问与连续死循环检测）
   */
  public static analyzeSessionToolCalls(
    sessionId: string,
    provider: AgentProvider,
    projectName: string,
    calls: ToolCallSample[],
    loopThreshold = 3
  ): RiskFinding[] {
    const tracker = new SessionRiskTracker(sessionId, provider, loopThreshold);
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      tracker.consume(
        call.toolName,
        call.rawInput,
        call.timestamp,
        call.fingerprint,
        call.precomputedRisks,
        call.redactedPreview
      );
    }
    return tracker.finalize(projectName);
  }

  /** 沿不改变标准输出内容的 tee/cat 回溯解释器上游脚本来源下标。 */
  private static pipelineSourceIndex(pipeline: string[][], consumerIndex: number): number {
    let index = consumerIndex - 1;
    while (index > 0) {
      const tokens = RiskDetector.stripCommandWrappers(pipeline[index]);
      const exe = tokens[0]?.replace(/^.*[\\/]/, '').toLowerCase();
      if (exe === 'tee' || (exe === 'cat' && tokens.slice(1).every((arg) => arg.startsWith('-')))) index -= 1;
      else break;
    }
    return index;
  }

  /** 沿不改变标准输出内容的 tee/cat 回溯解释器的脚本来源。 */
  private static pipelineSource(pipeline: string[][], consumerIndex: number): string[] {
    return RiskDetector.stripCommandWrappers(pipeline[RiskDetector.pipelineSourceIndex(pipeline, consumerIndex)]);
  }

  /** 还原 echo / printf 写入管道标准输出的文本内容，供下游 node/python 等解释器做静态检查。 */
  private static extractPrintedStdin(upstreamTokens: string[]): string | null {
    const exe = upstreamTokens[0]?.replace(/^.*[\\/]/, '').toLowerCase() || '';
    if (exe !== 'echo' && exe !== 'printf') return null;

    const cleanArgs: string[] = [];
    for (let i = 1; i < upstreamTokens.length; i++) {
      const tok = upstreamTokens[i];
      if (/^(?:\d*>>?|\d*<|&>>?|\d*>\|)$/.test(tok)) {
        i += 1;
        continue;
      }
      if (/^(?:\d*[<>]&(?:\d+|-)|&>?-|\d*>>?.+|\d*<[^<].*|&>>?.+|\d*>\|.+)$/.test(tok)) {
        continue;
      }
      cleanArgs.push(tok);
    }

    const decodeEscapes = (text: string, decodePercent = false): string =>
      text.replace(decodePercent ? /\\([\\nrt"'])|%%/g : /\\([\\nrt"'])/g, (match, esc?: string) => {
        if (match === '%%') return '%';
        if (esc === 'n') return '\n';
        if (esc === 'r') return '\r';
        if (esc === 't') return '\t';
        if (esc === '\\') return '\\';
        if (esc === '"') return '"';
        if (esc === "'") return "'";
        return match;
      });

    if (exe === 'echo') {
      let idx = 0;
      let interpretEscapes = false;
      while (idx < cleanArgs.length && /^-[neE]+$/.test(cleanArgs[idx])) {
        if (cleanArgs[idx].includes('e')) interpretEscapes = true;
        if (cleanArgs[idx].includes('E')) interpretEscapes = false;
        idx += 1;
      }
      const joined = cleanArgs.slice(idx).join(' ');
      return interpretEscapes ? decodeEscapes(joined) : joined;
    }

    let idx = 0;
    if (cleanArgs[idx] === '-v') return null;
    if (cleanArgs[idx] === '--') idx += 1;
    const format = cleanArgs[idx];
    if (format === undefined) return '';
    const rest = cleanArgs.slice(idx + 1);
    if (rest.length === 0) return decodeEscapes(format, true);

    // 按 POSIX printf 语义仅解释 format 中的转义与占位符，不篡改 %s 传入的原始源码字符串
    let argCursor = 0;
    let output = '';
    for (let pass = 0; pass < 64; pass++) {
      const startCursor = argCursor;
      for (let i = 0; i < format.length; i++) {
        const ch = format[i];
        if (ch === '\\' && i + 1 < format.length) {
          const next = format[++i];
          if (next === 'n') output += '\n';
          else if (next === 'r') output += '\r';
          else if (next === 't') output += '\t';
          else if (next === '\\') output += '\\';
          else if (next === '"') output += '"';
          else if (next === "'") output += "'";
          else output += `\\${next}`;
        } else if (ch === '%') {
          if (format[i + 1] === '%') {
            output += '%';
            i += 1;
            continue;
          }
          const specMatch = format.slice(i).match(/^%[-+# 0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?([sbqdiuoxXfFeEgGc])/);
          if (specMatch) {
            const val = rest[argCursor++] ?? '';
            output += specMatch[1] === 'b' ? decodeEscapes(val) : val;
            i += specMatch[0].length - 1;
          } else {
            output += ch;
          }
        } else {
          output += ch;
        }
      }
      if (argCursor >= rest.length || argCursor === startCursor) break;
    }
    return output;
  }

  private static inspectInlineJsForDangerousCommand(
    source: string,
    depth: number
  ): { labelZh: string; labelEn: string; severity: RiskSeverity } | null {
    const inspected = CodeModeInspector.inspect(source);
    if (inspected.hasUnresolvedDynamicExec) {
      return { labelZh: '内联代码包含未完整核验的执行', labelEn: 'Unverified execution in inline code', severity: 'high' };
    }
    for (const command of inspected.commands) {
      const hit = RiskDetector.detectDangerousCommand(command, depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  private static inspectInlineJsForSecretAccess(source: string, depth: number): boolean {
    const inspected = CodeModeInspector.inspect(source);
    return (
      inspected.hasUnresolvedDynamicFileAccess ||
      inspected.paths.some((p) => RiskDetector.containsSecretFileAccess(p)) ||
      inspected.commands.some((cmd) => RiskDetector.containsShellSecretFileAccess(cmd, depth + 1))
    );
  }

  /** dd 默认输出到 stdout；只有真实输出文件/设备或未核验的下游才需要破坏性检查。 */
  private static hasDdOutputFile(args: string[]): boolean {
    const safe = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/fd/1', '/dev/fd/2']);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (/^of=/i.test(arg) && !safe.has(arg.slice(3))) return true;
      if (/^(?:[12]?>{1,2}|&>)$/.test(arg) && !safe.has(args[i + 1] ?? '')) return true;
      const redirected = arg.match(/^(?:[12]?>{1,2}|&>)(.+)$/)?.[1];
      if (redirected && !/^&[12]$/.test(redirected) && !safe.has(redirected)) return true;
    }
    return false;
  }

  /** 按 Shell 分词检查真实执行位置，并对已知解释器包装复用相同规则。 */
  private static detectDangerousCommand(
    rawCmd: string,
    depth: number
  ): { labelZh: string; labelEn: string; severity: RiskSeverity } | null {
    if (!rawCmd || depth > 3) {
      return null;
    }
    if (rawCmd.includes('__warden_oversized_') || rawCmd.includes('__WARDEN_OVERSIZED_CMD_')) {
      return {
        labelZh: '超长命令参数包含未完整核验片段',
        labelEn: 'Oversized command contains unverified truncated segment',
        severity: 'high',
      };
    }

    const normalized = RiskDetector.stripShellLineContinuations(rawCmd);
    const { subcommands, pipelines, embeddedScripts } = RiskDetector.tokenizeShellSubcommands(normalized);
    for (const rawTokens of subcommands) {
      const tokens = RiskDetector.stripCommandWrappers(rawTokens);
      if (tokens.length === 0) continue;

      const exe = tokens[0].replace(/^.*[\\/]/, '').toLowerCase();
      const args = tokens.slice(1);

      const inline = InlineScriptInspector.extractAll(tokens);
      if (inline?.javascript && inline.sources.length > 0) {
        for (const src of inline.sources) {
          const hit = RiskDetector.inspectInlineJsForDangerousCommand(src, depth);
          if (hit) return hit;
        }
      }

      // 递归解包 eval 拼接指令
      if (exe === 'eval' && args.length > 0) {
        const evalHit = RiskDetector.detectDangerousCommand(args.join(' '), depth + 1);
        if (evalHit) return evalHit;
        continue;
      }

      // 递归解包 bash/sh/zsh/source/. 的 -c、<<< Here-String 与 <(curl|wget ...) 进程替换
      if (
        exe === 'bash' ||
        exe === 'sh' ||
        exe === 'zsh' ||
        exe === 'dash' ||
        exe === 'ksh' ||
        exe === 'source' ||
        exe === '.'
      ) {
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
          if (tok === '<<<' && i + 1 < args.length) {
            const hsHit = RiskDetector.detectDangerousCommand(args[i + 1], depth + 1);
            if (hsHit) return hsHit;
            i += 1;
          } else if (tok.startsWith('<<<') && tok.length > 3) {
            const hsHit = RiskDetector.detectDangerousCommand(tok.slice(3), depth + 1);
            if (hsHit) return hsHit;
          } else if (tok.startsWith('__procsub__:')) {
            const innerProc = tok.slice('__procsub__:'.length);
            const procTokens = RiskDetector.stripCommandWrappers(
              RiskDetector.tokenizeShellSubcommands(innerProc).subcommands[0] ?? []
            );
            const procExe = procTokens[0]?.replace(/^.*[\\/]/, '').toLowerCase() || '';
            if (procExe === 'curl' || procExe === 'wget') {
              return {
                labelZh: '远程脚本直接管道执行 (curl/wget | sh)',
                labelEn: 'Remote script piped directly to shell (curl/wget | sh)',
                severity: 'critical',
              };
            }
            const procHit = RiskDetector.detectDangerousCommand(innerProc, depth + 1);
            if (procHit) return procHit;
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
          const options = subArgs.slice(0, subArgs.includes('--') ? subArgs.indexOf('--') : undefined);
          if (options.some((arg) => arg === '--dry-run' || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(arg))) continue;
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
        } else if (sub === 'clean') {
          let hasForce = false;
          let hasDryRun = false;
          for (const tok of subArgs) {
            if (tok === '--') break;
            if (tok === '--dry-run' || (/^-[a-zA-Z]+$/.test(tok) && tok.includes('n'))) {
              hasDryRun = true;
            }
            if (tok === '--force' || (/^-[a-zA-Z]+$/.test(tok) && tok.includes('f'))) {
              hasForce = true;
            }
          }
          if (hasForce && !hasDryRun) {
            return {
              labelZh: '强制清理未跟踪文件 (git clean -f)',
              labelEn: 'Force removal of untracked files (git clean -f)',
              severity: 'high',
            };
          }
        }
      } else if (exe === 'find') {
        for (let i = 0; i < args.length; i++) {
          const flag = args[i];
          if (flag === '-delete') {
            return {
              labelZh: '批量删除文件指令 (find -delete)',
              labelEn: 'Bulk file deletion command (find -delete)',
              severity: 'high',
            };
          }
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
      } else if (exe.startsWith('mkfs') || (exe === 'dd' && (RiskDetector.hasDdOutputFile(args) || pipelines.some((pipeline) => pipeline.length > 1 && pipeline.includes(rawTokens))))) {
        return {
          labelZh: '底层磁盘格式化/覆写指令',
          labelEn: 'Low-level disk format/overwrite command',
          severity: 'critical',
        };
      }
    }

    // 检查通过管道向 Shell 或 Node/Bun/Python 等解释器标准输入投喂高危脚本（如 printf "..." | node 或 curl ... | bash）
    for (const pipeline of pipelines) {
      for (let s = 1; s < pipeline.length; s++) {
        const stageTokens = RiskDetector.stripCommandWrappers(pipeline[s]);
        const stageExe = stageTokens[0]?.replace(/^.*[\\/]/, '').toLowerCase() || '';
        if (stageExe === 'sh' || stageExe === 'bash' || stageExe === 'zsh' || stageExe === 'dash' || stageExe === 'ksh') {
          const upstreamTokens = RiskDetector.pipelineSource(pipeline, s);
          const upstreamExe = upstreamTokens[0]?.replace(/^.*[\\/]/, '').toLowerCase() || '';
          if (upstreamExe === 'curl' || upstreamExe === 'wget') {
            return {
              labelZh: '远程脚本直接管道执行 (curl/wget | sh)',
              labelEn: 'Remote script piped directly to shell (curl/wget | sh)',
              severity: 'critical',
            };
          }
          if (upstreamTokens.length > 1) {
            const pipedHit = RiskDetector.detectDangerousCommand(upstreamTokens.slice(1).join(' '), depth + 1);
            if (pipedHit) return pipedHit;
          }
          continue;
        }
        const stageInline = InlineScriptInspector.extractAll(stageTokens);
        if (stageInline?.readsStdin) {
          const upstreamTokens = RiskDetector.pipelineSource(pipeline, s);
          const upstreamExe = upstreamTokens[0]?.replace(/^.*[\\/]/, '').toLowerCase() || '';
          if (upstreamExe === 'curl' || upstreamExe === 'wget') {
            return {
              labelZh: `远程脚本直接管道执行 (curl/wget | ${stageExe})`,
              labelEn: `Remote script piped directly to ${stageExe} (curl/wget | ${stageExe})`,
              severity: 'critical',
            };
          }
          if (stageInline.javascript) {
            const printed = RiskDetector.extractPrintedStdin(upstreamTokens);
            if (printed) {
              const hit = RiskDetector.inspectInlineJsForDangerousCommand(printed, depth);
              if (hit) return hit;
            }
          }
        }
      }
    }

    for (const embedded of embeddedScripts) {
      const embeddedHit = RiskDetector.detectDangerousCommand(embedded, depth + 1);
      if (embeddedHit) return embeddedHit;
    }

    // 仅当直接传入 SQL 语句，或同一管道内真实向活动数据库客户端 / 内联脚本执行器投喂了高危 SQL 时才判定删表清库
    if (RiskDetector.hasExecutableDestructiveSql(pipelines)) {
      return {
        labelZh: '高危删表/清库语句 (DROP/TRUNCATE)',
        labelEn: 'Destructive SQL statement (DROP/TRUNCATE)',
        severity: 'critical',
      };
    }

    return null;
  }

  /**
   * 按真实管道（| / |&）独立判断高危删表/清库 SQL：
   * 跨 && / ; / || 的无关子命令（如 rg 'DROP TABLE' sql/ && psql --version）互不串扰，且排除只读信息标志。
   */
  private static hasExecutableDestructiveSql(pipelines: string[][][]): boolean {
    for (const pipeline of pipelines) {
      let upstreamHasSqlKeyword = false;
      let upstreamHasDbExec = false;

      for (const rawTokens of pipeline) {
        const tokens = RiskDetector.stripCommandWrappers(rawTokens);
        if (tokens.length === 0) continue;

        const joined = tokens.join(' ');
        const inline = InlineScriptInspector.extractAll(tokens);
        const exe = tokens[0].replace(/^.*[\\/]/, '').toLowerCase();
        const printedUpstream = exe === 'echo' || exe === 'printf' ? RiskDetector.extractPrintedStdin(tokens) : null;
        const scriptSourceText =
          inline && inline.sources.length > 0 ? inline.sources.join('\n') : printedUpstream ?? joined;
        const stageHasKeyword = RiskDetector.DESTRUCTIVE_SQL_RE.test(scriptSourceText);
        const executable = InlineScriptInspector.executableText(
          scriptSourceText,
          Boolean(inline?.javascript) || ['node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node'].includes(exe)
        );
        const stageHasDbExec = RiskDetector.INLINE_SCRIPT_DB_EXEC_RE.test(executable) ||
          (/\b(?:execSync|spawnSync|execFileSync|system|popen|run|call)\s*\(/.test(executable) &&
            /\b(?:psql|mysql|mariadb|sqlite3|sqlcmd|duckdb)\b/.test(scriptSourceText));

        if ((exe === 'drop' || exe === 'truncate') && stageHasKeyword) {
          return true;
        }

        if (RiskDetector.INLINE_SCRIPT_EXES.has(exe)) {
          const args = tokens.slice(1);
          const isScriptInfoOnly =
            args.length > 0 &&
            args.every((tok) => tok === '--version' || tok === '-V' || tok === '--help' || tok === '-h');
          const hasInlineOrHereString =
            Boolean(inline && inline.sources.length > 0) ||
            tokens.some(
              (tok) =>
                tok === '-c' ||
                tok === '-e' ||
                tok === '--eval' ||
                tok === '-r' ||
                tok === '<<<' ||
                tok.startsWith('<<<') ||
                tok === InlineScriptInspector.STDIN_MARKER
            );
          if (
            !isScriptInfoOnly &&
            ((stageHasKeyword && hasInlineOrHereString && stageHasDbExec) ||
              (upstreamHasSqlKeyword && (stageHasDbExec || upstreamHasDbExec)))
          ) {
            return true;
          }
        }

        const isContainerExecWithSql =
          (exe === 'docker' || exe === 'podman' || exe === 'kubectl') &&
          tokens.includes('exec') &&
          tokens.some((tok) => RiskDetector.SQL_CLIENT_EXES.has(tok.replace(/^.*[\\/]/, '').toLowerCase()));

        if (RiskDetector.SQL_CLIENT_EXES.has(exe) || isContainerExecWithSql) {
          const args = tokens.slice(1);
          const hasExplicitSqlArgFlag = args.some(
            (tok) =>
              tok === '-c' ||
              tok === '-e' ||
              tok === '-f' ||
              tok.startsWith('--command') ||
              tok.startsWith('--execute') ||
              tok.startsWith('--file')
          );
          const isInfoOnlyFlag =
            !hasExplicitSqlArgFlag &&
            args.some(
              (tok) =>
                tok === '--version' ||
                tok === '-V' ||
                tok === '--help' ||
                tok === '-?' ||
                tok === '-l' ||
                tok === '--list'
            );

          if (!isInfoOnlyFlag && (stageHasKeyword || upstreamHasSqlKeyword)) {
            return true;
          }
        }

        if (stageHasKeyword) {
          upstreamHasSqlKeyword = true;
        }
        if (stageHasDbExec) {
          upstreamHasDbExec = true;
        }
      }
    }

    return false;
  }

  /**
   * 按 POSIX Shell 规则移除非单引号环境下的反斜杠续行符（\<newline> / \<CRLF>）
   */
  private static stripShellLineContinuations(script: string): string {
    let out = '';
    let inSingleQuote = false;
    for (let i = 0; i < script.length; i++) {
      const ch = script[i];
      if (inSingleQuote) {
        if (ch === "'") inSingleQuote = false;
        out += ch;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = true;
        out += ch;
      } else if (ch === '\\' && script[i + 1] === '\n') {
        i += 1;
      } else if (ch === '\\' && script[i + 1] === '\r' && script[i + 2] === '\n') {
        i += 2;
      } else {
        out += ch;
      }
    }
    return out;
  }

  /**
   * 扫描 $(...) 或 <(...) 命令/进程替换（完整识别 # 行注释、$'...' 转义单引号与双引号内嵌套 $(...)，彻底杜绝外层引号失步）
   */
  private static scanCommandSubstitution(script: string, openDollarParenIdx: number): { inner: string; nextIdx: number } {
    let pDepth = 1;
    let j = openDollarParenIdx + 2;
    let subQuote: '"' | "'" | "$'" | null = null;
    while (j < script.length && pDepth > 0) {
      const c = script[j];
      if (subQuote === "'") {
        if (c === "'") subQuote = null;
        j += 1;
        continue;
      }
      if (subQuote === "$'") {
        if (c === '\\' && j + 1 < script.length) {
          j += 2;
          continue;
        }
        if (c === "'") subQuote = null;
        j += 1;
        continue;
      }
      if (subQuote === '"') {
        if (c === '\\' && j + 1 < script.length) {
          j += 2;
          continue;
        }
        if (c === '$' && script[j + 1] === '(') {
          const nested = RiskDetector.scanCommandSubstitution(script, j);
          j = nested.nextIdx;
          continue;
        }
        if (c === '"') subQuote = null;
        j += 1;
        continue;
      }
      if (c === '\\' && j + 1 < script.length) {
        j += 2;
        continue;
      }
      if (c === '#' && (j === openDollarParenIdx + 2 || /[\s;|&<>(\r\n]/.test(script[j - 1]))) {
        while (j + 1 < script.length && script[j + 1] !== '\n' && script[j + 1] !== '\r') {
          j += 1;
        }
        j += 1;
        continue;
      }
      if (c === '$' && script[j + 1] === "'") {
        subQuote = "$'";
        j += 2;
        continue;
      }
      if (c === '$' && script[j + 1] === '(') {
        const nested = RiskDetector.scanCommandSubstitution(script, j);
        j = nested.nextIdx;
        continue;
      }
      if (c === "'" || c === '"') {
        subQuote = c;
      } else if (c === '(') {
        pDepth += 1;
      } else if (c === ')') {
        pDepth -= 1;
      }
      j += 1;
    }
    return {
      inner: script.slice(openDollarParenIdx + 2, pDepth === 0 ? j - 1 : j),
      nextIdx: j,
    };
  }

  /**
   * 从未加引号的 Heredoc 正文中仅提取真实会展开的 $(...) 与 `...` 命令替换
   */
  private static collectSubstitutionsFromUnquotedHeredoc(body: string, embeddedScripts: string[]): void {
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (ch === '\\' && i + 1 < body.length) {
        i += 1;
        continue;
      }
      if (ch === '$' && body[i + 1] === '(') {
        const sub = RiskDetector.scanCommandSubstitution(body, i);
        embeddedScripts.push(sub.inner);
        i = sub.nextIdx - 1;
      } else if (ch === '`') {
        let j = i + 1;
        while (j < body.length && body[j] !== '`') {
          if (body[j] === '\\' && j + 1 < body.length) {
            j += 2;
            continue;
          }
          j += 1;
        }
        embeddedScripts.push(body.slice(i + 1, j));
        i = j;
      }
    }
  }

  /**
   * 单遍线性扫描拆分 Shell 子命令、真实管道链与内嵌脚本：
   * 支持 # 行注释、$'...' 转义串、嵌套引号 $(...)、Heredoc（<<EOF / <<'EOF' / <<-EOF）隔离与 | 管道链追踪。
   */
  private static tokenizeShellSubcommands(script: string): {
    subcommands: string[][];
    pipelines: string[][][];
    embeddedScripts: string[];
  } {
    const subcommands: string[][] = [];
    const pipelines: string[][][] = [];
    const embeddedScripts: string[] = [];
    let currentPipeline: string[][] = [];
    let tokens: string[] = [];
    let current = '';
    let quote: '"' | "'" | "$'" | null = null;
    let awaitingContinuation = false;
    const pendingHeredocs: Array<{
      delimiter: string;
      stripTabs: boolean;
      quoted: boolean;
      pipelineRef: string[][];
      stageTokensRef: string[];
    }> = [];
    const resolvedHeredocs: Array<{
      pipelineRef: string[][];
      stageTokensRef: string[];
      body: string;
    }> = [];

    const flushToken = () => {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
        awaitingContinuation = false;
      }
    };
    const flushPipeStage = () => {
      flushToken();
      if (tokens.length > 0) {
        subcommands.push(tokens);
        currentPipeline.push(tokens);
        tokens = [];
      }
    };
    const flushPipeline = (): string[][] | null => {
      flushPipeStage();
      awaitingContinuation = false;
      if (currentPipeline.length > 0) {
        const finished = currentPipeline;
        pipelines.push(finished);
        currentPipeline = [];
        return finished;
      }
      return null;
    };

    for (let i = 0; i < script.length; i++) {
      const ch = script[i];
      if (quote === "'") {
        awaitingContinuation = false;
        if (ch === "'") quote = null;
        else current += ch;
      } else if (quote === "$'") {
        awaitingContinuation = false;
        if (ch === '\\' && i + 1 < script.length) {
          current += script[++i];
        } else if (ch === "'") {
          quote = null;
        } else {
          current += ch;
        }
      } else if (quote === '"') {
        awaitingContinuation = false;
        if (ch === '\\' && script[i + 1] === '\n') {
          i += 1;
        } else if (ch === '\\' && script[i + 1] === '\r' && script[i + 2] === '\n') {
          i += 2;
        } else if (ch === '\\' && i + 1 < script.length) {
          current += script[++i];
        } else if (ch === '"') {
          quote = null;
        } else if (ch === '$' && script[i + 1] === '(') {
          const sub = RiskDetector.scanCommandSubstitution(script, i);
          embeddedScripts.push(sub.inner);
          i = sub.nextIdx - 1;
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
        if (ch === '\\' && script[i + 1] === '\n') {
          i += 1;
        } else if (ch === '\\' && script[i + 1] === '\r' && script[i + 2] === '\n') {
          i += 2;
        } else if (ch === '\\' && i + 1 < script.length) {
          awaitingContinuation = false;
          current += script[++i];
        } else if (ch === '#' && current.length === 0) {
          // 词边界处的 # 为 POSIX Shell 行注释，跳至行尾以防注释内的单双引号（如 don't）污染后续代码
          while (i + 1 < script.length && script[i + 1] !== '\n' && script[i + 1] !== '\r') {
            i += 1;
          }
        } else if (ch === '$' && script[i + 1] === "'") {
          awaitingContinuation = false;
          quote = "$'";
          i += 1;
        } else if (ch === '$' && script[i + 1] === '(') {
          awaitingContinuation = false;
          const sub = RiskDetector.scanCommandSubstitution(script, i);
          embeddedScripts.push(sub.inner);
          i = sub.nextIdx - 1;
        } else if (ch === "'" || ch === '"') {
          awaitingContinuation = false;
          quote = ch;
        } else if ((ch === '<' || ch === '>') && script[i + 1] === '(') {
          // 识别进程替换 <(cmd) / >(cmd)，既纳入内嵌脚本检查，又保留给外层 bash <(...) 判定
          flushToken();
          awaitingContinuation = false;
          const sub = RiskDetector.scanCommandSubstitution(script, i);
          embeddedScripts.push(sub.inner);
          tokens.push(`__procsub__:${sub.inner}`);
          i = sub.nextIdx - 1;
        } else if (ch === '<' && script[i + 1] === '<' && script[i + 2] !== '<') {
          // 识别 Heredoc 头部（<<EOF / <<-EOF / <<'EOF' / <<"EOF"），防止文档内容行被误拆为终端命令
          flushToken();
          awaitingContinuation = false;
          let k = i + 2;
          let stripTabs = false;
          if (script[k] === '-') {
            stripTabs = true;
            k += 1;
          }
          while (k < script.length && (script[k] === ' ' || script[k] === '\t')) k += 1;
          let delimiter = '';
          let quoted = false;
          while (
            k < script.length &&
            !/[\s;|&<>()\r\n]/.test(script[k])
          ) {
            if (script[k] === "'" || script[k] === '"') {
              const q = script[k++];
              quoted = true;
              while (k < script.length && script[k] !== q) {
                delimiter += script[k++];
              }
              if (script[k] === q) k += 1;
            } else if (script[k] === '\\' && k + 1 < script.length) {
              quoted = true;
              k += 1;
              delimiter += script[k++];
            } else {
              delimiter += script[k++];
            }
          }
          if (delimiter) {
            pendingHeredocs.push({
              delimiter,
              stripTabs,
              quoted,
              pipelineRef: currentPipeline,
              stageTokensRef: tokens,
            });
          }
          i = k - 1;
        } else if (ch === '&' && script[i + 1] === '>') {
          flushToken();
          awaitingContinuation = false;
          if (script[i + 2] === '>') {
            tokens.push('&>>');
            i += 2;
          } else {
            tokens.push('&>');
            i += 1;
          }
        } else if (ch === '<' || ch === '>') {
          awaitingContinuation = false;
          let fdPrefix = '';
          if (/^\d+$/.test(current)) {
            fdPrefix = current;
            current = '';
          } else {
            flushToken();
          }
          let op: string = ch;
          if (ch === '<' && script[i + 1] === '<' && script[i + 2] === '<') {
            op = '<<<';
            i += 2;
          } else if (ch === '>' && script[i + 1] === '>') {
            op = '>>';
            i += 1;
          } else if (ch === '>' && script[i + 1] === '|') {
            op = '>|';
            i += 1;
          } else if ((ch === '>' || ch === '<') && script[i + 1] === '&') {
            op = `${ch}&`;
            i += 1;
            let fdTarget = '';
            while (i + 1 < script.length && /[\d-]/.test(script[i + 1])) {
              fdTarget += script[++i];
            }
            op += fdTarget;
          }
          tokens.push(fdPrefix + op);
        } else if (ch === '`') {
          awaitingContinuation = false;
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
        } else if (ch === '|' && script[i + 1] !== '|') {
          if (script[i + 1] === '&') {
            i += 1;
          }
          flushPipeStage();
          awaitingContinuation = true;
        } else if ((ch === '|' && script[i + 1] === '|') || (ch === '&' && script[i + 1] === '&')) {
          i += 1;
          flushPipeline();
          awaitingContinuation = true;
        } else if (ch === '\n') {
          if (!awaitingContinuation) {
            flushPipeline();
          }
          if (pendingHeredocs.length > 0) {
            let cursor = i + 1;
            while (pendingHeredocs.length > 0 && cursor <= script.length) {
              const hd = pendingHeredocs.shift()!;
              const bodyStart = cursor;
              let bodyEnd = script.length;
              while (cursor <= script.length) {
                const nl = script.indexOf('\n', cursor);
                const lineEnd = nl === -1 ? script.length : nl;
                let line = script.slice(cursor, lineEnd);
                if (line.endsWith('\r')) line = line.slice(0, -1);
                const candidate = hd.stripTabs ? line.replace(/^\t+/, '') : line;
                if (candidate === hd.delimiter) {
                  bodyEnd = cursor;
                  cursor = nl === -1 ? script.length : nl + 1;
                  break;
                }
                if (nl === -1) {
                  cursor = script.length + 1;
                  break;
                }
                cursor = nl + 1;
              }
              const body = script.slice(bodyStart, bodyEnd);
              if (!hd.quoted) {
                RiskDetector.collectSubstitutionsFromUnquotedHeredoc(body, embeddedScripts);
              }
              resolvedHeredocs.push({
                pipelineRef: hd.pipelineRef,
                stageTokensRef: hd.stageTokensRef,
                body,
              });
            }
            i = cursor - 1;
          }
        } else if (ch === '\r') {
          if (script[i + 1] !== '\n' && !awaitingContinuation) {
            flushPipeline();
          }
        } else if (ch === ';' || ch === '&' || ch === '(' || ch === ')') {
          flushPipeline();
        } else if (ch === ' ' || ch === '\t') {
          flushToken();
        } else {
          awaitingContinuation = false;
          current += ch;
        }
      }
    }
    flushPipeline();

    // 在整段脚本及跨行管道全部收敛后，统一关联 Heredoc 接收程序（同时兼容 cat <<EOF | sh 与 cat <<EOF |\n...\nEOF\nsh）
    for (const rhd of resolvedHeredocs) {
      const pipeStages = rhd.pipelineRef;
      if (pipeStages.length === 0) continue;
      const foundIdx = pipeStages.indexOf(rhd.stageTokensRef);
      const startIdx = foundIdx >= 0 ? foundIdx : 0;
      const inspectStageIndices = [startIdx];
      let forwardIdx = startIdx;
      while (forwardIdx + 1 < pipeStages.length) {
        const curCleaned = RiskDetector.stripCommandWrappers(pipeStages[forwardIdx]);
        const curExe = curCleaned[0]?.replace(/^.*[\\/]/, '').toLowerCase() || '';
        if (curExe === 'tee' || (curExe === 'cat' && curCleaned.slice(1).every((arg) => arg.startsWith('-')))) {
          forwardIdx += 1;
          inspectStageIndices.push(forwardIdx);
        } else {
          break;
        }
      }
      for (const sIdx of inspectStageIndices) {
        const stageCleaned = RiskDetector.stripCommandWrappers(pipeStages[sIdx]);
        const receiverExe = stageCleaned[0]?.replace(/^.*[\\/]/, '').toLowerCase() || '';
        if (
          receiverExe === 'sh' ||
          receiverExe === 'bash' ||
          receiverExe === 'zsh' ||
          receiverExe === 'dash' ||
          receiverExe === 'ksh'
        ) {
          embeddedScripts.push(rhd.body);
        } else if (RiskDetector.SQL_CLIENT_EXES.has(receiverExe)) {
          pipeStages[sIdx].push(rhd.body);
        } else if (RiskDetector.INLINE_SCRIPT_EXES.has(receiverExe)) {
          pipeStages[sIdx].push(InlineScriptInspector.STDIN_MARKER, rhd.body);
        }
      }
    }

    return { subcommands, pipelines, embeddedScripts };
  }

  /**
   * 剥离常见命令前缀包装器与 Shell 条件/循环引导词（如 if/then/do/{/!、VAR=1、sudo、xargs、env、timeout、nice、stdbuf、nohup、exec），定位实际执行的目标程序
   */
  private static stripCommandWrappers(tokens: string[]): string[] {
    let work = tokens;
    let i = 0;
    while (i < work.length) {
      const t = work[i];
      if (/^[a-zA-Z_][a-zA-Z0-9_]*=/.test(t) || t === '!' || t === '{') {
        i += 1;
        continue;
      }
      const base = t.replace(/^.*[\\/]/, '').toLowerCase();
      if (
        base === 'if' ||
        base === 'then' ||
        base === 'elif' ||
        base === 'else' ||
        base === 'do' ||
        base === 'while' ||
        base === 'until'
      ) {
        i += 1;
        continue;
      }
      if (base === 'timeout') {
        i += 1;
        while (i < work.length && work[i].startsWith('-')) {
          const f = work[i];
          if (f === '--') {
            i += 1;
            break;
          }
          i += f === '-k' || f === '-s' || f === '--kill-after' || f === '--signal' ? 2 : 1;
        }
        if (i < work.length) {
          // 跳过 timeout 的时长位置参数（如 30 / 30s / 1.5m）
          i += 1;
        }
        continue;
      }
      if (base === 'nice') {
        i += 1;
        while (i < work.length && work[i].startsWith('-')) {
          const f = work[i];
          if (f === '--') {
            i += 1;
            break;
          }
          i += f === '-n' || f === '--adjustment' ? 2 : 1;
        }
        continue;
      }
      if (base === 'stdbuf') {
        i += 1;
        while (i < work.length && work[i].startsWith('-')) {
          const f = work[i];
          if (f === '--') {
            i += 1;
            break;
          }
          i +=
            f === '-i' || f === '-o' || f === '-e' || f === '--input' || f === '--output' || f === '--error' ? 2 : 1;
        }
        continue;
      }
      if (base === 'ionice') {
        i += 1;
        while (i < work.length && work[i].startsWith('-')) {
          const f = work[i];
          if (f === '--') {
            i += 1;
            break;
          }
          i += f === '-c' || f === '-n' || f === '--class' || f === '--classdata' ? 2 : 1;
        }
        continue;
      }
      if (base === 'setsid') {
        i += 1;
        while (i < work.length && work[i].startsWith('-')) {
          if (work[i] === '--') {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (base === 'sudo') {
        i += 1;
        while (i < work.length && work[i].startsWith('-')) {
          const f = work[i];
          i += f === '-u' || f === '-g' || f === '-C' || f === '-D' || f === '-h' || f === '-p' ? 2 : 1;
        }
        continue;
      }
      if (base === 'xargs') {
        i += 1;
        while (i < work.length && work[i].startsWith('-')) {
          const f = work[i];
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
      if (base === 'exec') {
        i += 1;
        while (i < work.length && work[i].startsWith('-')) {
          const f = work[i];
          i += f === '-a' ? 2 : 1;
        }
        continue;
      }
      if (base === 'env') {
        i += 1;
        let splitInjected = false;
        while (i < work.length && (work[i].startsWith('-') || /^[a-zA-Z_][a-zA-Z0-9_]*=/.test(work[i]))) {
          const f = work[i];
          if (f === '--') {
            i += 1;
            break;
          }
          if ((f === '-u' || f === '--unset' || f === '-C' || f === '--chdir') && i + 1 < work.length) {
            i += 2;
          } else if ((f === '-S' || f === '--split-string') && i + 1 < work.length) {
            const extra = work[i + 1].trim().split(/\s+/).filter(Boolean);
            work = [...extra, ...work.slice(i + 2)];
            i = 0;
            splitInjected = true;
            break;
          } else if (f.startsWith('-S') && f.length > 2) {
            const extra = f.slice(2).trim().split(/\s+/).filter(Boolean);
            work = [...extra, ...work.slice(i + 1)];
            i = 0;
            splitInjected = true;
            break;
          } else if (f.startsWith('--split-string=')) {
            const extra = f.slice('--split-string='.length).trim().split(/\s+/).filter(Boolean);
            work = [...extra, ...work.slice(i + 1)];
            i = 0;
            splitInjected = true;
            break;
          } else {
            i += 1;
          }
        }
        if (splitInjected) continue;
        continue;
      }
      if (base === 'nohup' || base === 'command' || base === 'builtin' || base === 'time') {
        i += 1;
        while (i < work.length && (work[i].startsWith('-') || /^[a-zA-Z_][a-zA-Z0-9_]*=/.test(work[i]))) {
          i += 1;
        }
        continue;
      }
      break;
    }
    return work.slice(i);
  }

  /**
   * 提取文件操作目标路径（同时兼容单文件顶层字段与 MultiEdit / read_many_files 等任意长度批量数组字段）
   */
  private static pickFilePaths(obj: Record<string, unknown>): string[] {
    const results = RiskDetector.pickStrings(obj, RiskDetector.PATH_KEYS, 'each');
    for (const batchKey of ['edits', 'changes', 'files', 'paths', 'file_paths', 'include', 'includes', 'Includes', 'operations']) {
      const list = obj[batchKey];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) {
          results.push(item);
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          results.push(...RiskDetector.pickStrings(item as Record<string, unknown>, RiskDetector.PATH_KEYS, 'each'));
        }
      }
    }
    return results;
  }

  /**
   * 从 JSON 对象中按字段名取字符串值：
   * - 'each'：字符串数组逐项独立返回（如 include: ["a.ts", ".env"]）；
   * - true（命令数组，如 ["bash", "-lc", "git commit -m 'note .env'"]）：对含空白或元字符的元素做 POSIX 单引号包裹后再拼接，防止二次分词丢引号误报。
   */
  private static pickStrings(
    obj: Record<string, unknown>,
    keys: string[],
    allowArray: boolean | 'each'
  ): string[] {
    const results: string[] = [];
    for (const key of keys) {
      const value = obj[key];
      if (typeof value === 'string' && value.trim()) {
        results.push(value);
      } else if (allowArray && Array.isArray(value) && value.every((v) => typeof v === 'string')) {
        if (allowArray === 'each') {
          for (const v of value as string[]) {
            if (v.trim()) results.push(v);
          }
        } else {
          const quotedParts = (value as string[]).map((part) =>
            /[\s"'$&|;<>()\\`!*?{#]/.test(part) ? `'${part.replace(/'/g, `'\\''`)}'` : part
          );
          results.push(quotedParts.join(' '));
        }
      }
    }
    return results;
  }
}
