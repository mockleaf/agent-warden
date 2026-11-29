/**
 * 支持的本地 AI 编程工具来源枚举
 */
export type AgentProvider = 'codex' | 'claude' | 'antigravity';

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
  riskFindings: RiskFinding[];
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
  target: 'claude' | 'codex';
  displayPath: string;
  /** 本机是否存在对应客户端目录（~/.claude 或 ~/.codex） */
  agentDetected: boolean;
  /** 当前配置文件中是否已挂载 Warden 实时拦截钩子 */
  installed: boolean;
}

/**
 * 仪表盘首屏完整快照数据
 */
export interface DashboardSnapshot {
  scannedAt: string;
  scanDurationMs: number;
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
    totalProtectedUsd: number;
  };
  providerBreakdown: Record<
    AgentProvider,
    {
      sessions: number;
      tokens: number;
      costUsd: number;
      savedUsd: number;
    }
  >;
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
    targets?: Record<'claude' | 'codex', HookTargetStatus>;
  };
}
