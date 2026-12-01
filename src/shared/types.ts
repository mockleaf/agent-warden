import { AgentProvider, HookSupportedProvider } from './agentCatalog.js';
export type { AgentProvider, HookSupportedProvider } from './agentCatalog.js';

/**
 * 风险严重级别
 */
export type RiskSeverity = 'critical' | 'high' | 'medium';

/**
 * 风险分类：死循环重试、敏感凭证访问、高危破坏性命令
 */
export type RiskCategory = 'loop_retry' | 'secret_access' | 'dangerous_command';

/**
 * 单次风险审计发现记录（所有敏感内容均已脱敏处理）
 */
export interface RiskFinding {
  id: string;
  sessionId: string;
  provider: AgentProvider;
  projectName: string;
  timestamp: string;
  category: RiskCategory;
  severity: RiskSeverity;
  toolName: string;
  /** 中文已脱敏摘要说明 */
  summary: string;
  /** 英文已脱敏摘要说明 */
  summaryEn: string;
  /** 已脱敏的目标命令或文件路径片段 */
  redactedTarget: string;
  /** 估算若及时拦截可避免浪费的美元金额 */
  estimatedSavedUsd: number;
}

/**
 * 单个会话内部按本地自然日拆分的消耗明细（解决跨多天长会话全部堆到最后一天的问题）
 */
export interface SessionDailyBucket {
  date: string;
  tokens: number;
  costUsd: number;
  savedUsd: number;
}

/**
 * 单个会话全量未截断的风险分类计数（与受限长度的展示列表解耦）
 */
export interface SessionRiskCounts {
  loop_retry: number;
  secret_access: number;
  dangerous_command: number;
}

/**
 * 单个会话按本地自然日拆分的风险次数明细（用于时间窗口精确汇总）
 */
export interface SessionRiskDailyBucket {
  date: string;
  count: number;
  categoryCounts?: SessionRiskCounts;
}

/**
 * 单个 AI 会话的标准化统计摘要
 */
export interface SessionSummary {
  id: string;
  provider: AgentProvider;
  title: string;
  projectPath: string;
  projectName: string;
  model: string;
  startedAt: string;
  updatedAt: string;
  isActive: boolean;
  turnCount: number;
  toolCallCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  contextWindowLimit: number;
  peakContextTokens: number;
  /** 按官方 API 公开单价折算的等价花费（美元） */
  estimatedCostUsd: number;
  /** 命中上下文缓存帮用户省下的等价花费（美元） */
  cacheSavedUsd: number;
  /** 按每条用量自身时间戳拆分的每日消耗明细 */
  dailyBuckets?: SessionDailyBucket[];
  /** 若极端超大日志文件（>512MB）或超长异常行触发了安全截断，标记为 true 以在界面明确提示 */
  usageTruncated?: boolean;
  /** 最近保留展示的风险样本列表（环形窗口保留最新记录） */
  riskFindings: RiskFinding[];
  /** 全量未截断的风险分类计数 */
  riskCounts?: SessionRiskCounts;
  /** 按本地自然日聚合的全量风险次数 */
  dailyRiskBuckets?: SessionRiskDailyBucket[];
}

/**
 * 按项目维度聚合的消耗排行项
 */
export interface ProjectUsageItem {
  projectName: string;
  projectPath: string;
  sessionCount: number;
  totalTokens: number;
  estimatedCostUsd: number;
  cacheSavedUsd: number;
  riskCount: number;
  providers: AgentProvider[];
}

/**
 * 按日期聚合的趋势项
 */
export interface DailyUsagePoint {
  date: string;
  costUsd: number;
  savedUsd: number;
  tokens: number;
  sessions: number;
}

/**
 * 防火墙保护规则开关配置
 */
export interface FirewallPolicy {
  /** 是否开启同一报错/同一工具参数连续重试熔断 */
  enableLoopBreaker: boolean;
  /** 触发熔断的连续重复次数阈值 */
  loopThreshold: number;
  /** 是否拦截读取 .env / 私钥 / auth.json 等敏感凭证文件 */
  blockSecretExfiltration: boolean;
  /** 是否拦截 rm -rf / git reset --hard / DROP TABLE 等破坏性命令 */
  blockDangerousCommands: boolean;
  /** 单次会话预算告警上限（美元） */
  sessionBudgetUsd: number;
  /** 拦截后动作：ask 表示挂起等待人工审批，block 表示直接自动拒绝 */
  interceptMode: 'ask' | 'block';
  /** 用户在“厂商与工具”面板手动关闭的 AI 工具列表（对齐 Orca Settings → Agents 开关） */
  disabledProviders?: AgentProvider[];
}

/**
 * 实时防火墙拦截事件（用于人工放行/掐断弹窗与审计流）
 */
export interface InterceptEvent {
  id: string;
  timestamp: string;
  provider: AgentProvider | 'simulator';
  sessionId: string;
  toolName: string;
  category: RiskCategory;
  severity: RiskSeverity;
  reason: string;
  reasonEn: string;
  redactedPayload: string;
  status: 'pending' | 'approved' | 'blocked';
  estimatedSavedUsd: number;
}

/**
 * PreToolUse 钩子发来的工具调用待检请求
 */
export interface HookEvaluateRequest {
  provider?: AgentProvider | 'simulator';
  sessionId?: string;
  toolName: string;
  rawInput: string;
}

/**
 * PreToolUse 钩子返回的审批结论
 */
export interface HookEvaluateResult {
  allowed: boolean;
  reason: string;
  event?: InterceptEvent;
}

/**
 * 单个 AI 客户端钩子自动接入状态（用于桌面端/网页端一键接入与一键移除）
 */
export interface HookTargetStatus {
  target: HookSupportedProvider;
  displayPath: string;
  /** 本机是否存在对应客户端目录 */
  agentDetected: boolean;
  /** 当前配置文件中是否已挂载 Warden 实时拦截钩子 */
  installed: boolean;
}

/**
 * 单个厂商/工具的启用开关、本机安装检测与消耗汇总状态
 */
export interface ProviderStatusItem {
  id: AgentProvider;
  enabled: boolean;
  detectedOnDisk: boolean;
  sessions: number;
  tokens: number;
  costUsd: number;
  savedUsd: number;
  hookSupported: boolean;
  hookInstalled: boolean;
}

/**
 * 总览时间筛选范围枚举
 */
export type OverviewWindowKey = 'today' | '7d' | '14d' | '30d' | 'all';

/**
 * 单个时间窗口内的工具维度聚合行
 */
export interface OverviewProviderRow {
  id: AgentProvider;
  sessions: number;
  tokens: number;
  costUsd: number;
  savedUsd: number;
}

/**
 * 服务层基于全量未截断会话预先聚合的时间窗口指标快照（保证超过 1500 条会话时卡片与趋势图完全一致）
 */
export interface OverviewWindowSummary {
  estimatedCostUsd: number;
  cacheSavedUsd: number;
  totalTokens: number;
  sessionCount: number;
  activeSessionCount: number;
  totalRisks: number;
  topProjects: ProjectUsageItem[];
  providerRows: OverviewProviderRow[];
}

/**
 * 仪表盘首屏完整快照数据
 */
export interface DashboardSnapshot {
  scannedAt: string;
  scanDurationMs: number;
  /** 超过 JSON 读取上限的会话；若有缓存，统计保留上次成功读取的结果。 */
  oversizedSessionFiles?: string[];
  totals: {
    sessionCount: number;
    activeSessionCount: number;
    totalTokens: number;
    estimatedCostUsd: number;
    cacheSavedUsd: number;
    loopCount: number;
    secretAccessCount: number;
    dangerousCommandCount: number;
    blockedEventsCount: number;
    /** 等同于真实缓存命中节省金额（护栏防护单独按拦截次数统计，不再混入固定估算金额） */
    totalProtectedUsd: number;
  };
  /** 按今日 / 7d / 14d / 30d / 全部时间全量聚合的精确窗口汇总 */
  windowSummaries?: Record<OverviewWindowKey, OverviewWindowSummary>;
  providerBreakdown: Record<
    AgentProvider,
    {
      sessions: number;
      tokens: number;
      costUsd: number;
      savedUsd: number;
    }
  >;
  providerStatuses?: ProviderStatusItem[];
  topProjects: ProjectUsageItem[];
  dailyTrend: DailyUsagePoint[];
  recentSessions: SessionSummary[];
  recentRisks: RiskFinding[];
  policy: FirewallPolicy;
  interceptEvents: InterceptEvent[];
  hookSnippets: {
    claudeSettingsJson: string;
    codexHooksJson: string;
    wardenBinCommand: string;
    targets?: Partial<Record<HookSupportedProvider, HookTargetStatus>>;
  };
}
