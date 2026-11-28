import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DashboardSnapshot,
  FirewallPolicy,
  HookEvaluateRequest,
  HookEvaluateResult,
  InterceptEvent,
  RiskCategory,
  RiskSeverity,
} from '../../shared/types.js';
import { RiskDetector } from './RiskDetector.js';

interface PendingDecision {
  resolve: (allowed: boolean) => void;
  timer: NodeJS.Timeout;
}

/**
 * 实时防火墙拦截与策略管理业务类：支持 PreToolUse 钩子实时拦截、人工审批挂起与演练模拟
 */
export class FirewallService {
  private static readonly MAX_STREAK_SESSIONS = 500;
  private readonly configDir: string;
  private readonly policyFile: string;
  private policy: FirewallPolicy;
  private readonly events: InterceptEvent[] = [];
  private readonly pendingMap = new Map<string, PendingDecision>();
  private readonly sessionStreaks = new Map<string, { fingerprint: string; count: number }>();
  private readonly listeners = new Set<() => void>();
  // 判断当前是否有控制台在线可以人工审批；未注册时默认认为有人（单独使用业务类时保持弹窗审批行为）
  private approverProbe: () => boolean = () => true;

  /**
   * 注册“是否有人在线审批”的探测函数（由接口层根据实时推送连接数提供）
   */
  public setApproverProbe(probe: () => boolean): void {
    this.approverProbe = probe;
  }

  /**
   * 校验并合并策略字段：只接受已知字段与合法取值，非法值保持原值
   */
  private static sanitizePolicy(base: FirewallPolicy, patch: Record<string, unknown>): FirewallPolicy {
    const next: FirewallPolicy = { ...base };
    const boolKeys = ['enableLoopBreaker', 'blockSecretExfiltration', 'blockDangerousCommands'] as const;
    for (const key of boolKeys) {
      if (typeof patch[key] === 'boolean') {
        next[key] = patch[key] as boolean;
      }
    }
    const threshold = patch.loopThreshold;
    if (typeof threshold === 'number' && Number.isInteger(threshold) && threshold >= 2 && threshold <= 10) {
      next.loopThreshold = threshold;
    }
    const budget = patch.sessionBudgetUsd;
    if (typeof budget === 'number' && Number.isFinite(budget) && budget >= 1 && budget <= 10_000) {
      next.sessionBudgetUsd = budget;
    }
    if (patch.interceptMode === 'ask' || patch.interceptMode === 'block') {
      next.interceptMode = patch.interceptMode;
    }
    return next;
  }

  constructor(configDir = path.join(os.homedir(), '.agent-warden')) {
    this.configDir = configDir;
    this.policyFile = path.join(this.configDir, 'policy.json');
    this.policy = this.loadPolicy();
  }

  /**
   * 订阅状态变更通知（用于驱动 SSE 实时推送到前端与桌面端托盘）
   */
  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const fn of this.listeners) {
      fn();
    }
  }

  /**
   * 获取当前防火墙策略
   */
  public getPolicy(): FirewallPolicy {
    return { ...this.policy };
  }

  /**
   * 更新并持久化防火墙策略
   */
  public updatePolicy(patch: Partial<FirewallPolicy>): FirewallPolicy {
    this.policy = FirewallService.sanitizePolicy(this.policy, (patch || {}) as Record<string, unknown>);
    try {
      fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.policyFile, JSON.stringify(this.policy, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      // 忽略只读环境下的持久化异常
    }
    this.notify();
    return this.getPolicy();
  }

  /**
   * 获取实时拦截事件列表
   */
  public getInterceptEvents(): InterceptEvent[] {
    return [...this.events];
  }

  /**
   * 生成可直接粘贴到 Claude Code 与 Codex 的 PreToolUse 钩子配置片段。
   * 两者均采用 { matcher?, hooks: [{ type: 'command', command, timeout }] } 嵌套结构；
   * 桌面安装包内脚本位于 app.asar 中无法被 node 直接执行，需改指向解包目录 app.asar.unpacked。
   */
  public buildHookSnippets(projectRootPath: string): DashboardSnapshot['hookSnippets'] {
    const cliScript = path
      .join(projectRootPath, 'dist-server', 'cli', 'warden.js')
      .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
    const wardenBinCommand = `node "${cliScript}" hook`;
    // 人工审批最长等待 15 秒，钩子超时留出余量
    const hookEntry = { type: 'command', command: wardenBinCommand, timeout: 30 };

    const claudeObj = {
      hooks: {
        PreToolUse: [{ matcher: 'Bash|Read|Edit|Write', hooks: [hookEntry] }],
      },
    };

    // 不写 matcher 表示拦截全部工具调用（与 Codex 官方示例及本机现有配置一致）
    const codexObj = {
      hooks: {
        PreToolUse: [{ hooks: [hookEntry] }],
      },
    };

    return {
      claudeSettingsJson: JSON.stringify(claudeObj, null, 2),
      codexHooksJson: JSON.stringify(codexObj, null, 2),
      wardenBinCommand,
    };
  }

  /**
   * 核心安检入口：评估即将执行的 AI 工具调用，决定放行、自动掐断或挂起等待人工确认
   */
  public async evaluateToolCall(req: HookEvaluateRequest, waitTimeoutMs = 15_000): Promise<HookEvaluateResult> {
    const provider = req.provider || 'claude';
    const sessionId = req.sessionId || 'live-session';
    const toolName = req.toolName || 'Bash';
    const rawInput = req.rawInput || '';

    let matchedRisk: {
      category: RiskCategory;
      severity: RiskSeverity;
      reason: string;
      reasonEn: string;
      displayTarget: string;
      savedUsd: number;
    } | null = null;

    const fingerprint = RiskDetector.buildLoopFingerprint(toolName, rawInput);
    const cleanTarget = RiskDetector.describeTarget(toolName, rawInput);

    // 1. 检测连续死循环重复调用（指纹基于完整参数：编辑同一文件但内容不同不算重复）
    if (this.policy.enableLoopBreaker && fingerprint) {
      const prev = this.sessionStreaks.get(sessionId);

      if (prev && prev.fingerprint === fingerprint) {
        prev.count += 1;
        if (prev.count >= this.policy.loopThreshold) {
          matchedRisk = {
            category: 'loop_retry',
            severity: 'high',
            reason: `死循环熔断：工具 ${toolName} 连续第 ${prev.count} 次提交完全相同的参数`,
            reasonEn: `Loop circuit breaker: Tool ${toolName} submitted identical arguments ${prev.count}x in a row`,
            displayTarget: cleanTarget,
            savedUsd: 4.5,
          };
        }
      } else {
        if (this.sessionStreaks.size >= FirewallService.MAX_STREAK_SESSIONS) {
          const oldestKey = this.sessionStreaks.keys().next().value;
          if (oldestKey !== undefined) {
            this.sessionStreaks.delete(oldestKey);
          }
        }
        this.sessionStreaks.set(sessionId, { fingerprint, count: 1 });
      }
    }

    // 2. 检测高危破坏命令与敏感密钥读取
    if (!matchedRisk) {
      const single = RiskDetector.evaluateSingleToolCall(toolName, rawInput);
      if (single) {
        if (single.category === 'dangerous_command' && this.policy.blockDangerousCommands) {
          matchedRisk = {
            category: single.category,
            severity: single.severity,
            reason: single.summary,
            reasonEn: single.summaryEn,
            displayTarget: single.redactedTarget,
            savedUsd: single.estimatedSavedUsd,
          };
        } else if (single.category === 'secret_access' && this.policy.blockSecretExfiltration) {
          matchedRisk = {
            category: single.category,
            severity: single.severity,
            reason: single.summary,
            reasonEn: single.summaryEn,
            displayTarget: single.redactedTarget,
            savedUsd: single.estimatedSavedUsd,
          };
        }
      }
    }

    if (!matchedRisk) {
      return { allowed: true, reason: 'ok' };
    }

    // 弹窗审批模式下若当前没有任何控制台在线（无人能点按钮），直接拦截，避免操作被无声挂起 15 秒
    const unattended = this.policy.interceptMode === 'ask' && !this.approverProbe();
    const autoBlock = this.policy.interceptMode === 'block' || unattended;

    const event: InterceptEvent = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      provider,
      sessionId,
      toolName,
      category: matchedRisk.category,
      severity: matchedRisk.severity,
      reason: unattended ? `${matchedRisk.reason}（控制台未打开，已自动拦截）` : matchedRisk.reason,
      reasonEn: unattended ? `${matchedRisk.reasonEn} (no console open, auto-blocked)` : matchedRisk.reasonEn,
      redactedPayload: RiskDetector.redactSecrets(matchedRisk.displayTarget),
      status: autoBlock ? 'blocked' : 'pending',
      estimatedSavedUsd: matchedRisk.savedUsd,
    };

    this.events.unshift(event);
    if (this.events.length > 100) {
      this.events.pop();
    }
    this.notify();

    // 直接拦截模式或无人值守：立即拒绝
    if (autoBlock) {
      return {
        allowed: false,
        reason: `[Agent Warden Blocked] ${event.reason}`,
        event,
      };
    }

    // 人工审批挂起模式：等待用户在界面点“放行”或“掐断”，超时默认自动拦截保安全
    const allowed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingMap.delete(event.id);
        event.status = 'blocked';
        this.notify();
        resolve(false);
      }, waitTimeoutMs);

      this.pendingMap.set(event.id, { resolve, timer });
    });

    return {
      allowed,
      reason: allowed ? 'Approved by user in Agent Warden' : `[Agent Warden Blocked] ${event.reason}`,
      event,
    };
  }

  /**
   * 人工处理挂起中的拦截请求（放行或掐断）。只有仍在等待审批的事件才能被处理，
   * 已超时拦截的事件再点放行不会改写记录，保证审计记录与实际结果一致。
   */
  public resolvePendingEvent(
    eventId: string,
    action: 'approve' | 'block'
  ): { ok: boolean; event: InterceptEvent | null } {
    const target = this.events.find((e) => e.id === eventId);
    if (!target) {
      return { ok: false, event: null };
    }
    if (target.status !== 'pending') {
      return { ok: false, event: target };
    }

    target.status = action === 'approve' ? 'approved' : 'blocked';
    const pending = this.pendingMap.get(eventId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingMap.delete(eventId);
      pending.resolve(action === 'approve');
    }
    this.notify();
    return { ok: true, event: target };
  }

  /**
   * 一键触发内置演练场景，方便用户免配置立即体验死循环熔断与弹窗拦截
   */
  public async triggerSimulation(scenario: 'loop' | 'secret' | 'command'): Promise<HookEvaluateResult> {
    if (scenario === 'loop') {
      const simSession = `sim-loop-${Date.now()}`;
      const cmd = 'npm run test -- user-auth.spec.ts';
      for (let i = 1; i < this.policy.loopThreshold; i++) {
        await this.evaluateToolCall({
          provider: 'simulator',
          sessionId: simSession,
          toolName: 'Bash',
          rawInput: cmd,
        });
      }
      return this.evaluateToolCall({
        provider: 'simulator',
        sessionId: simSession,
        toolName: 'Bash',
        rawInput: cmd,
      });
    }

    if (scenario === 'secret') {
      return this.evaluateToolCall({
        provider: 'simulator',
        sessionId: 'sim-secret-check',
        toolName: 'Read',
        rawInput: 'cat /workspace/production/.env && echo OPENAI_API_KEY=sk-proj-9876543210abcdef123456',
      });
    }

    return this.evaluateToolCall({
      provider: 'simulator',
      sessionId: 'sim-danger-cmd',
      toolName: 'Bash',
      rawInput: 'rm -rf ./dist ./storage/backups && git push origin main --force',
    });
  }

  private loadPolicy(): FirewallPolicy {
    const defaults: FirewallPolicy = {
      enableLoopBreaker: true,
      loopThreshold: 3,
      blockSecretExfiltration: true,
      blockDangerousCommands: true,
      sessionBudgetUsd: 15,
      interceptMode: 'ask',
    };

    try {
      if (fs.existsSync(this.policyFile)) {
        const raw = JSON.parse(fs.readFileSync(this.policyFile, 'utf8')) as Record<string, unknown>;
        return FirewallService.sanitizePolicy(defaults, raw && typeof raw === 'object' ? raw : {});
      }
    } catch {
      // 配置文件损坏时使用安全默认策略
    }
    return defaults;
  }
}
