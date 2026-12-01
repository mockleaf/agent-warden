/**
 * 对齐 Orca 全生态支持的本地 AI 编程工具标识符
 */
export type AgentProvider =
  | 'codex'
  | 'claude'
  | 'antigravity'
  | 'cursor'
  | 'opencode'
  | 'copilot'
  | 'cline'
  | 'codebuddy'
  | 'qoder'
  | 'qwen-code'
  | 'zcode'
  | 'kimi'
  | 'trae'
  | 'dsh'
  | 'grok'
  | 'devin'
  | 'droid'
  | 'kiro'
  | 'rovo'
  | 'omp'
  | 'pi'
  | 'prime-agent'
  | 'openclaw'
  | 'hermes'
  | 'muse'
  | 'jcode'
  | 'goose'
  | 'amp'
  | 'continue'
  | 'aider';

/**
 * 支持一键挂载 PreToolUse 实时拦截钩子的客户端子集
 */
export type HookSupportedProvider = 'claude' | 'codex' | 'codebuddy' | 'qoder' | 'qwen-code' | 'droid';

export type BadgeTone = 'emerald' | 'amber' | 'sky' | 'violet' | 'rose' | 'cyan' | 'indigo' | 'orange' | 'teal';

export interface AgentCatalogItem {
  id: AgentProvider;
  /** 界面展示名 */
  label: string;
  /** 所属厂商或组织名（用于按厂商批量开关与分组展示） */
  vendor: string;
  /** 中文厂商展示名 */
  vendorZh: string;
  /** 本地会话存储位置说明（已脱敏为 ~/...） */
  storageHint: string;
  /** 徽章配色语义（同时适配浅色与深色主题对比度） */
  tone: BadgeTone;
  /** 若支持一键挂载 PreToolUse 钩子，对应的展示配置路径 */
  hookDisplayPath?: string;
  /** 客户端专属 PreToolUse 工具匹配规则（undefined 表示不写 matcher 全工具拦截） */
  hookMatcher?: string;
}

/**
 * Orca 同款全量 AI 编程工具注册表（共 30 款主流 CLI / IDE Agent）
 */
export const AGENT_CATALOG: readonly AgentCatalogItem[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    vendor: 'Anthropic',
    vendorZh: 'Anthropic',
    storageHint: '~/.claude/projects',
    tone: 'amber',
    hookDisplayPath: '~/.claude/settings.json',
    hookMatcher: 'Bash|Read|Grep|Edit|MultiEdit|Write|NotebookEdit|mcp__node_repl__js',
  },
  {
    id: 'codex',
    label: 'OpenAI Codex',
    vendor: 'OpenAI',
    vendorZh: 'OpenAI',
    storageHint: '~/.codex/sessions',
    tone: 'emerald',
    hookDisplayPath: '~/.codex/hooks.json',
  },
  {
    id: 'antigravity',
    label: 'Antigravity / Gemini',
    vendor: 'Google',
    vendorZh: 'Google',
    storageHint: '~/.gemini/antigravity',
    tone: 'sky',
  },
  {
    id: 'cursor',
    label: 'Cursor',
    vendor: 'Anysphere',
    vendorZh: 'Cursor (Anysphere)',
    storageHint: '~/.cursor/projects',
    tone: 'violet',
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    vendor: 'SST',
    vendorZh: 'OpenCode (SST)',
    storageHint: '~/.local/share/opencode',
    tone: 'cyan',
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot',
    vendor: 'GitHub',
    vendorZh: 'GitHub',
    storageHint: '~/.copilot/session-state',
    tone: 'indigo',
  },
  {
    id: 'cline',
    label: 'Cline / Kilo / Roo',
    vendor: 'Cline',
    vendorZh: 'Cline 生态',
    storageHint: '~/.cline/data/sessions',
    tone: 'teal',
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy',
    vendor: 'Tencent',
    vendorZh: '腾讯 (Tencent)',
    storageHint: '~/.codebuddy/projects',
    tone: 'sky',
    hookDisplayPath: '~/.codebuddy/settings.json',
    hookMatcher:
      'Bash|Execute|execute_command|run_shell_command|Read|Grep|Edit|MultiEdit|Write|NotebookEdit|read_file|write_file|edit_file|replace_in_file|grep_search',
  },
  {
    id: 'qoder',
    label: 'Qoder',
    vendor: 'Alibaba',
    vendorZh: '阿里 (Alibaba)',
    storageHint: '~/.qoder/projects',
    tone: 'orange',
    hookDisplayPath: '~/.qoder/settings.json',
    hookMatcher:
      'Bash|Execute|execute_command|run_shell_command|Read|Grep|Edit|MultiEdit|Write|NotebookEdit|read_file|write_file|edit_file|replace_in_file|grep_search',
  },
  {
    id: 'qwen-code',
    label: 'Qwen Code',
    vendor: 'Alibaba',
    vendorZh: '阿里 (Alibaba)',
    storageHint: '~/.qwen/projects',
    tone: 'orange',
    hookDisplayPath: '~/.qwen/settings.json',
    hookMatcher:
      'run_shell_command|Bash|read_file|read_many_files|write_file|edit|replace|grep|grep_search|Read|Grep|Edit|MultiEdit|Write',
  },
  {
    id: 'zcode',
    label: 'ZCode',
    vendor: 'Z.ai',
    vendorZh: '智谱 (Z.ai)',
    storageHint: '~/.zcode/cli/db',
    tone: 'indigo',
  },
  {
    id: 'kimi',
    label: 'Kimi CLI',
    vendor: 'Moonshot',
    vendorZh: '月之暗面 (Moonshot)',
    storageHint: '~/.kimi-code/sessions',
    tone: 'cyan',
  },
  {
    id: 'trae',
    label: 'Trae',
    vendor: 'ByteDance',
    vendorZh: '字节跳动 (ByteDance)',
    storageHint: '~/.trae',
    tone: 'emerald',
  },
  {
    id: 'dsh',
    label: 'DeepSeek Harness',
    vendor: 'DeepSeek',
    vendorZh: '深度求索 (DeepSeek)',
    storageHint: '~/.dsh/sessions',
    tone: 'sky',
  },
  {
    id: 'grok',
    label: 'Grok CLI',
    vendor: 'xAI',
    vendorZh: 'xAI',
    storageHint: '~/.grok/sessions',
    tone: 'rose',
  },
  {
    id: 'devin',
    label: 'Devin CLI',
    vendor: 'Cognition',
    vendorZh: 'Cognition',
    storageHint: '~/.local/share/devin/cli',
    tone: 'teal',
  },
  {
    id: 'droid',
    label: 'Factory Droid',
    vendor: 'Factory',
    vendorZh: 'Factory',
    storageHint: '~/.factory/sessions',
    tone: 'amber',
    hookDisplayPath: '~/.factory/settings.json',
    hookMatcher: 'Execute|Bash|Read|Grep|Edit|MultiEdit|Write|Create|ApplyPatch|NotebookEdit',
  },
  {
    id: 'kiro',
    label: 'Kiro',
    vendor: 'AWS',
    vendorZh: 'AWS',
    storageHint: '~/.kiro/sessions/cli',
    tone: 'violet',
  },
  {
    id: 'rovo',
    label: 'Rovo Dev',
    vendor: 'Atlassian',
    vendorZh: 'Atlassian',
    storageHint: '~/.rovodev/sessions',
    tone: 'sky',
  },
  {
    id: 'omp',
    label: 'OMP',
    vendor: 'OMP',
    vendorZh: 'OMP',
    storageHint: '~/.omp/agent/sessions',
    tone: 'emerald',
  },
  {
    id: 'pi',
    label: 'Pi',
    vendor: 'Pi.dev',
    vendorZh: 'Pi.dev',
    storageHint: '~/.pi/agent/sessions',
    tone: 'cyan',
  },
  {
    id: 'prime-agent',
    label: 'Prime Agent',
    vendor: 'Prime Intellect',
    vendorZh: 'Prime Intellect',
    storageHint: '~/.prime/agent/sessions',
    tone: 'indigo',
  },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    vendor: 'OpenClaw',
    vendorZh: 'OpenClaw',
    storageHint: '~/.openclaw/agents',
    tone: 'orange',
  },
  {
    id: 'hermes',
    label: 'Hermes',
    vendor: 'Nous Research',
    vendorZh: 'Nous Research',
    storageHint: '~/.hermes/state.db',
    tone: 'violet',
  },
  {
    id: 'muse',
    label: 'Muse',
    vendor: 'Meta',
    vendorZh: 'Meta',
    storageHint: '~/.local/share/muse/sessions',
    tone: 'sky',
  },
  {
    id: 'jcode',
    label: 'Jcode',
    vendor: 'Jcode',
    vendorZh: 'Jcode',
    storageHint: '~/.jcode/sessions',
    tone: 'teal',
  },
  {
    id: 'goose',
    label: 'Goose',
    vendor: 'Block',
    vendorZh: 'Block',
    storageHint: '~/.local/share/goose/sessions',
    tone: 'amber',
  },
  {
    id: 'amp',
    label: 'Amp',
    vendor: 'Sourcegraph',
    vendorZh: 'Sourcegraph',
    storageHint: '~/.local/share/amp',
    tone: 'rose',
  },
  {
    id: 'continue',
    label: 'Continue',
    vendor: 'Continue',
    vendorZh: 'Continue',
    storageHint: '~/.continue/sessions',
    tone: 'indigo',
  },
  {
    id: 'aider',
    label: 'Aider',
    vendor: 'Aider',
    vendorZh: 'Aider',
    storageHint: '~/.aider',
    tone: 'emerald',
  },
] as const;

export const ALL_AGENT_IDS: readonly AgentProvider[] = AGENT_CATALOG.map((item) => item.id);

const AGENT_CATALOG_MAP = new Map<AgentProvider, AgentCatalogItem>(
  AGENT_CATALOG.map((item) => [item.id, item])
);

export const HOOK_SUPPORTED_PROVIDERS: readonly HookSupportedProvider[] = [
  'claude',
  'codex',
  'codebuddy',
  'qoder',
  'qwen-code',
  'droid',
];

/**
 * 统一维护的终端命令执行工具名注册表（覆盖 Claude Bash、Codex exec_command、Qwen run_shell_command、Droid Execute 等）
 */
export const REGISTERED_SHELL_TOOLS: readonly string[] = [
  'bash',
  'sh',
  'zsh',
  'shell',
  'run_command',
  'exec_command',
  'run_shell_command',
  'run_terminal_cmd',
  'execute_command',
  'execute',
  'execute_bash',
  'local_shell_call',
  'terminal',
  'powershell',
  'pwsh',
  'cmd',
  'command',
];

/**
 * 统一维护的交互式标准输入工具名注册表
 */
export const REGISTERED_STDIN_TOOLS: readonly string[] = ['write_stdin', 'send_input', 'terminal_input'];

/**
 * 统一维护的文件读写与内容检索工具名注册表（覆盖 Claude/Droid/Qwen/Antigravity/OpenCode 等各客户端协议）
 */
export const REGISTERED_FILE_TOOLS: readonly string[] = [
  'read',
  'write',
  'edit',
  'multiedit',
  'notebookedit',
  'notebookread',
  'create',
  'replace',
  'replace_in_file',
  'grep',
  'grep_search',
  'ripgrep',
  'read_file',
  'read_many_files',
  'write_file',
  'edit_file',
  'view_file',
  'replace_file_content',
  'create_file',
  'delete_file',
  'move_file',
  'copy_file',
];

/**
 * 统一维护的补丁工具名注册表（兼容 Codex apply_patch 与 Factory Droid ApplyPatch）
 */
export const REGISTERED_PATCH_TOOLS: readonly string[] = ['apply_patch', 'applypatch'];

/**
 * 统一维护的代码沙盒执行工具名注册表
 */
export const REGISTERED_CODE_MODE_TOOLS: readonly string[] = ['exec', 'js', 'js_repl', 'node_repl', 'mcp__node_repl__js'];

/**
 * 手动复制粘贴配置片段使用的跨客户端全集 matcher（同时覆盖 Claude / Droid / Qwen / CodeBuddy / Qoder / Cursor）
 */
export const UNIVERSAL_MANUAL_HOOK_MATCHER =
  'Bash|Execute|run_shell_command|run_terminal_cmd|execute_command|Read|Grep|Edit|MultiEdit|Write|Create|ApplyPatch|NotebookEdit|read_file|read_many_files|write_file|edit|edit_file|replace|replace_in_file|grep|grep_search|mcp__node_repl__js';

/**
 * Warden 历史及当前生成过的全部默认 matcher 集合（用于识别并平滑升级旧版默认规则，绝不覆盖用户自定义规则）
 */
export const KNOWN_WARDEN_HOOK_MATCHERS: ReadonlySet<string> = new Set([
  'Bash|Read|Edit|MultiEdit|Write|NotebookEdit',
  'Bash|Read|Grep|Edit|MultiEdit|Write|NotebookEdit',
  'run_shell_command|Bash|read_file|read_many_files|write_file|edit|replace|grep_search|Read|Grep|Edit|MultiEdit|Write',
  'Bash|Execute|run_shell_command|execute_command|Read|Grep|Edit|MultiEdit|Write|Create|ApplyPatch|NotebookEdit|read_file|read_many_files|write_file|replace|grep_search',
  UNIVERSAL_MANUAL_HOOK_MATCHER,
  ...AGENT_CATALOG.map((item) => item.hookMatcher).filter((m): m is string => Boolean(m)),
]);

/**
 * 获取指定客户端应挂载的 PreToolUse matcher（Codex 返回 undefined 表示拦截全部工具）
 */
export function getHookMatcherForTarget(target: HookSupportedProvider): string | undefined {
  return AGENT_CATALOG_MAP.get(target)?.hookMatcher;
}

/**
 * 判断字符串是否为受支持的 AI 工具标识
 */
export function isAgentProvider(value: unknown): value is AgentProvider {
  return typeof value === 'string' && AGENT_CATALOG_MAP.has(value as AgentProvider);
}

/**
 * 判断字符串是否为支持一键挂载钩子的客户端标识
 */
export function isHookSupportedProvider(value: unknown): value is HookSupportedProvider {
  return typeof value === 'string' && (HOOK_SUPPORTED_PROVIDERS as readonly string[]).includes(value);
}

/**
 * 按 ID 查询工具元数据
 */
export function getAgentCatalogItem(id: AgentProvider): AgentCatalogItem {
  return (
    AGENT_CATALOG_MAP.get(id) ?? {
      id,
      label: id,
      vendor: 'Other',
      vendorZh: '其他',
      storageHint: `~/.${id}`,
      tone: 'sky',
    }
  );
}
