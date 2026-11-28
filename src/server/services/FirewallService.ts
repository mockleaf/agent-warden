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
    this.policy = {
      ...this.policy,
      ...patch,
      loopThreshold: Math.max(2, Math.min(10, Number(patch.loopThreshold ?? this.policy.loopThreshold))),
    };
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

    const extracted = RiskDetector.extractInspectableTarget(toolName, rawInput);
    const cleanTarget = extracted.targetText || rawInput;

    // 1. 检测连续死循环重复调用
    if (this.policy.enableLoopBreaker && !extracted.isNonToolChat) {
      const normalized = cleanTarget.replace(/\s+/g, ' ').trim().slice(0, 240);
      const fingerprint = `${toolName}::${normalized}`;
      const prev = this.sessionStreaks.get(sessionId);

      if (normalized && prev && prev.fingerprint === fingerprint) {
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

    const event: InterceptEvent = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      provider,
      sessionId,
      toolName,
      category: matchedRisk.category,
      severity: matchedRisk.severity,
      reason: matchedRisk.reason,
      reasonEn: matchedRisk.reasonEn,
      redactedPayload: RiskDetector.redactSecrets(matchedRisk.displayTarget),
      status: this.policy.interceptMode === 'ask' ? 'pending' : 'blocked',
      estimatedSavedUsd: matchedRisk.savedUsd,
    };

    this.events.unshift(event);
    if (this.events.length > 100) {
      this.events.pop();
    }
    this.notify();

    // 直接拦截模式：立即拒绝
    if (this.policy.interceptMode === 'block') {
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
   * 人工处理挂起中的拦截请求（放行或掐断）
   */
  public resolvePendingEvent(eventId: string, action: 'approve' | 'block'): InterceptEvent | null {
    const target = this.events.find((e) => e.id === eventId);
    if (!target) {
      return null;
    }

    target.status = action === 'approve' ? 'approved' : 'blocked';
    const pending = this.pendingMap.get(eventId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingMap.delete(eventId);
      pending.resolve(action === 'approve');
    }
    this.notify();
    return target;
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
        const raw = JSON.parse(fs.readFileSync(this.policyFile, 'utf8')) as Partial<FirewallPolicy>;
        return { ...defaults, ...raw };
      }
    } catch {
      // 配置文件损坏时使用安全默认策略
    }
    return defaults;
  }
}
