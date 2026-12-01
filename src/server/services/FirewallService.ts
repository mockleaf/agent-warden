import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAgentProvider, UNIVERSAL_MANUAL_HOOK_MATCHER } from '../../shared/agentCatalog.js';
import {
  AgentProvider,
  DashboardSnapshot,
  FirewallPolicy,
  HookEvaluateRequest,
  HookEvaluateResult,
  InterceptEvent,
  RiskCategory,
  RiskSeverity,
} from '../../shared/types.js';
import { RiskDetector } from './RiskDetector.js';
import { HookInstallerService, HookInstallTarget, HookMutationResult } from './HookInstallerService.js';

interface PendingDecision {
  resolve: (allowed: boolean) => void;
  timer: NodeJS.Timeout;
}

/**
 * 实时防火墙拦截与策略管理业务类：支持 PreToolUse 钩子实时拦截、人工审批挂起与演练模拟
 */
export class FirewallService {
  private static readonly MAX_STREAK_SESSIONS = 500;
  private static readonly STREAK_IDLE_TTL_MS = 15 * 60 * 1000;
  private static readonly STREAK_RESET_TOOL_RE = /^(?:invoke_subagent|send_message|ask_question)$/i;
  private readonly configDir: string;
  private readonly policyFile: string;
  private readonly hookInstaller: HookInstallerService;
  private policy: FirewallPolicy;
  private readonly events: InterceptEvent[] = [];
  private readonly pendingMap = new Map<string, PendingDecision>();
  private readonly sessionStreaks = new Map<string, { fingerprint: string; count: number; lastSeenMs: number }>();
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
    if (Array.isArray(patch.disabledProviders)) {
      const seen = new Set<AgentProvider>();
      for (const item of patch.disabledProviders) {
        if (isAgentProvider(item)) {
          seen.add(item);
        }
      }
      next.disabledProviders = Array.from(seen);
    }
    return next;
  }

  constructor(configDir = path.join(os.homedir(), '.agent-warden'), homeDir = os.homedir()) {
    this.configDir = configDir;
    this.policyFile = path.join(this.configDir, 'policy.json');
    this.hookInstaller = new HookInstallerService(homeDir);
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
    return {
      ...this.policy,
      disabledProviders: [...(this.policy.disabledProviders ?? [])],
    };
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
   * 解析当前运行形态下的可执行文件与 CLI 脚本路径（兼容源码/npx/桌面安装版/Windows便携版/Linux AppImage）
   */
  private resolveHookRuntime(projectRootPath: string): {
    execBin: string;
    cliScript: string;
    isElectronRuntime: boolean;
  } {
    let execBin = process.execPath;
    let cliScript = path
      .join(projectRootPath, 'dist-server', 'cli', 'warden.js')
      .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

    const isElectronRuntime = Boolean(process.versions && process.versions.electron);
    const isEphemeralPkgExec = /[\\/](?:_npx|dlx)[\\/]/i.test(projectRootPath);
    const isWindowsPortable = isElectronRuntime && process.platform === 'win32' && Boolean(process.env.PORTABLE_EXECUTABLE_DIR);

    if (isElectronRuntime && process.platform === 'linux' && process.env.APPIMAGE) {
      const syncedCli = this.syncCliRuntime(projectRootPath);
      if (syncedCli) {
        execBin = process.env.APPIMAGE;
        cliScript = syncedCli;
      }
    } else if ((!isElectronRuntime && isEphemeralPkgExec) || isWindowsPortable) {
      const syncedCli = this.syncCliRuntime(projectRootPath);
      if (syncedCli) {
        cliScript = syncedCli;
      }
    }

    return { execBin, cliScript, isElectronRuntime };
  }

  /**
   * 一键在 Claude Code 或 Codex 中安装/卸载 Warden 钩子，并通知前端刷新接入状态
   */
  public manageClientHook(
    projectRootPath: string,
    target: HookInstallTarget,
    action: 'install' | 'uninstall'
  ): HookMutationResult {
    if (action === 'uninstall') {
      const res = this.hookInstaller.uninstall(target);
      if (res.ok) this.notify();
      return res;
    }
    const { execBin, cliScript, isElectronRuntime } = this.resolveHookRuntime(projectRootPath);
    const failSafeCmd = HookInstallerService.buildFailSafeHookCommand(
      execBin,
      cliScript,
      isElectronRuntime,
      process.platform
    );
    const res = this.hookInstaller.install(target, failSafeCmd);
    if (res.ok) this.notify();
    return res;
  }

  /**
   * 应用启动时若检测到已接入过钩子但安装路径发生迁移（如拖入 Applications 或重开便携版），自动修正路径
   */
  public autoRepairClientHooks(projectRootPath: string): void {
    const { execBin, cliScript, isElectronRuntime } = this.resolveHookRuntime(projectRootPath);
    const failSafeCmd = HookInstallerService.buildFailSafeHookCommand(
      execBin,
      cliScript,
      isElectronRuntime,
      process.platform
    );
    this.hookInstaller.autoRepairIfInstalled(failSafeCmd);
  }

  /**
   * 生成可直接粘贴到 Claude Code 与 Codex 的 PreToolUse 钩子配置片段，并附带本机实时接入状态
   */
  public buildHookSnippets(projectRootPath: string): DashboardSnapshot['hookSnippets'] {
    const { execBin, cliScript, isElectronRuntime } = this.resolveHookRuntime(projectRootPath);

    const wardenBinCommand = FirewallService.formatHookCommand(
      execBin,
      cliScript,
      isElectronRuntime,
      process.platform
    );

    // 人工审批最长等待 15 秒，钩子超时留出余量
    const hookEntry = { type: 'command', command: wardenBinCommand, timeout: 30 };

    const claudeObj = {
      hooks: {
        PreToolUse: [{ matcher: UNIVERSAL_MANUAL_HOOK_MATCHER, hooks: [hookEntry] }],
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
      targets: this.hookInstaller.getStatusMap(),
    };
  }

  /**
   * POSIX Shell 单引号安全包裹：杜绝路径包含 $ 或反引号时被当作变量/子命令展开
   */
  public static quotePosixArg(arg: string): string {
    return `'${arg.replace(/'/g, `'\\''`)}'`;
  }

  /**
   * 按目标操作系统拼接合法的终端钩子命令（Windows 采用 cmd /d /s /c，macOS/Linux 采用单引号严格转义）
   */
  public static formatHookCommand(
    execBin: string,
    cliScript: string,
    isElectronRuntime: boolean,
    platform: NodeJS.Platform
  ): string {
    if (platform === 'win32') {
      const safeExec = execBin.replace(/%/g, '%%');
      const safeCli = cliScript.replace(/%/g, '%%');
      if (!isElectronRuntime) {
        return `"${safeExec}" "${safeCli}" hook`;
      }
      return `cmd /d /s /c "set "ELECTRON_RUN_AS_NODE=1" && "${safeExec}" "${safeCli}" hook"`;
    }
    const qExec = FirewallService.quotePosixArg(execBin);
    const qCli = FirewallService.quotePosixArg(cliScript);
    if (!isElectronRuntime) {
      return `${qExec} ${qCli} hook`;
    }
    return `/usr/bin/env ELECTRON_RUN_AS_NODE=1 ${qExec} ${qCli} hook`;
  }

  /**
   * 临时目录运行（Linux AppImage 随机挂载点或 npx / pnpm dlx 临时缓存）下：
   * 将零外部依赖的 CLI 同步至稳定用户目录 ~/.agent-warden/runtime-cli，防止临时目录清理后钩子失效
   */
  private syncCliRuntime(projectRootPath: string): string | null {
    try {
      const srcDir = path
        .join(projectRootPath, 'dist-server')
        .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
      if (!fs.existsSync(srcDir)) {
        return null;
      }
      const targetDir = path.join(this.configDir, 'runtime-cli');
      fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
      fs.cpSync(srcDir, targetDir, { recursive: true, force: true });
      const targetCli = path.join(targetDir, 'cli', 'warden.js');
      return fs.existsSync(targetCli) ? targetCli : null;
    } catch {
      return null;
    }
  }

  /**
   * 归一化外部传入的待检参数，防止非字符串 rawInput 等异常入参导致进程崩溃
   */
  public static normalizeHookRequest(raw: unknown): Required<HookEvaluateRequest> {
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const p = obj.provider;
    const provider: AgentProvider | 'simulator' =
      p === 'simulator' ? 'simulator' : isAgentProvider(p) ? p : 'claude';
    const sessionId = typeof obj.sessionId === 'string' && obj.sessionId.trim() ? obj.sessionId : 'live-session';
    const toolName = typeof obj.toolName === 'string' && obj.toolName.trim() ? obj.toolName : 'Bash';
    let rawInput = '';
    if (typeof obj.rawInput === 'string') {
      rawInput = obj.rawInput;
    } else if (obj.rawInput !== undefined && obj.rawInput !== null) {
      try {
        rawInput = JSON.stringify(obj.rawInput);
      } catch {
        rawInput = '';
      }
    }
    return { provider, sessionId, toolName, rawInput };
  }

  /**
   * 核心安检入口：评估即将执行的 AI 工具调用，决定放行、自动掐断或挂起等待人工确认
   */
  public async evaluateToolCall(
    req: HookEvaluateRequest,
    waitTimeoutMs = 15_000,
    abortSignal?: AbortSignal
  ): Promise<HookEvaluateResult> {
    const { provider, sessionId, toolName, rawInput } = FirewallService.normalizeHookRequest(req);
    if (provider !== 'simulator' && (this.policy.disabledProviders ?? []).includes(provider)) {
      return { allowed: true, reason: 'provider_disabled' };
    }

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
    const nowMs = Date.now();
    const streakKey = `${provider}::${sessionId}`;

    // 交互问答或派发子代理工具表示流程已推进，重置当前会话的连续相同调用计数
    if (FirewallService.STREAK_RESET_TOOL_RE.test(toolName)) {
      this.sessionStreaks.delete(streakKey);
    }

    // 1. 优先独立检测高危破坏命令与敏感密钥读取（确保第 N 次重试高危命令时仍展示高危告警，不被死循环提示降级遮蔽）
    if (this.policy.blockDangerousCommands || this.policy.blockSecretExfiltration) {
      const single = RiskDetector.evaluateSingleToolCall(toolName, rawInput, {
        checkDangerousCommands: this.policy.blockDangerousCommands,
        checkSecretAccess: this.policy.blockSecretExfiltration,
      });
      if (single) {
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

    // 2. 更新并检测连续死循环重复调用（超过 15 分钟空闲自动清零计数，防止早中晚正常执行 git status 误熔断）
    if (this.policy.enableLoopBreaker && fingerprint) {
      const prev = this.sessionStreaks.get(streakKey);
      const isFreshStreak = Boolean(prev && nowMs - prev.lastSeenMs <= FirewallService.STREAK_IDLE_TTL_MS);

      if (prev && isFreshStreak && prev.fingerprint === fingerprint) {
        prev.count += 1;
        prev.lastSeenMs = nowMs;
        if (!matchedRisk && prev.count >= this.policy.loopThreshold) {
          matchedRisk = {
            category: 'loop_retry',
            severity: 'high',
            reason: `死循环熔断：工具 ${toolName} 连续第 ${prev.count} 次提交完全相同的参数`,
            reasonEn: `Loop circuit breaker: Tool ${toolName} submitted identical arguments ${prev.count}x in a row`,
            displayTarget: cleanTarget,
            savedUsd: 0,
          };
        }
      } else {
        if (!this.sessionStreaks.has(streakKey) && this.sessionStreaks.size >= FirewallService.MAX_STREAK_SESSIONS) {
          const oldestKey = this.sessionStreaks.keys().next().value;
          if (oldestKey !== undefined) {
            this.sessionStreaks.delete(oldestKey);
          }
        }
        this.sessionStreaks.set(streakKey, { fingerprint, count: 1, lastSeenMs: nowMs });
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
      // 优先淘汰已结案的历史事件，保护仍在等待人工点击的 pending 审批项不被挤出列表导致 404
      let evictIdx = -1;
      for (let idx = this.events.length - 1; idx >= 0; idx--) {
        if (this.events[idx].status !== 'pending') {
          evictIdx = idx;
          break;
        }
      }
      if (evictIdx >= 0) {
        this.events.splice(evictIdx, 1);
      } else {
        this.events.pop();
      }
    }
    this.notify();

    const blockFeedback = `[Agent Warden Blocked] ${event.reason} (${event.reasonEn})`;

    // 直接拦截模式、无人值守或调用方连接已提前断开：立即拒绝
    if (autoBlock || abortSignal?.aborted) {
      event.status = 'blocked';
      this.notify();
      return {
        allowed: false,
        reason: blockFeedback,
        event,
      };
    }

    // 人工审批挂起模式：等待用户在界面点“放行”或“掐断”；超时或调用方 Ctrl+C 断连时立即收敛为拦截
    const allowed = await new Promise<boolean>((resolve) => {
      const onAbort = () => {
        if (!this.pendingMap.has(event.id)) return;
        clearTimeout(timer);
        this.pendingMap.delete(event.id);
        event.status = 'blocked';
        this.notify();
        resolve(false);
      };

      const timer = setTimeout(() => {
        abortSignal?.removeEventListener('abort', onAbort);
        this.pendingMap.delete(event.id);
        event.status = 'blocked';
        this.notify();
        resolve(false);
      }, waitTimeoutMs);

      abortSignal?.addEventListener('abort', onAbort, { once: true });
      this.pendingMap.set(event.id, {
        resolve: (ok: boolean) => {
          abortSignal?.removeEventListener('abort', onAbort);
          resolve(ok);
        },
        timer,
      });
    });

    return {
      allowed,
      reason: allowed ? 'Approved by user in Agent Warden' : blockFeedback,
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
    // 用户明确放行死循环重试后，重置该会话的连续重复计数，满下一轮阈值才重新提示
    if (action === 'approve' && target.category === 'loop_retry') {
      this.sessionStreaks.delete(`${target.provider}::${target.sessionId}`);
    }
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
        sessionId: `sim-secret-${Date.now()}`,
        toolName: 'Read',
        rawInput: 'cat /workspace/production/.env && echo OPENAI_API_KEY=sk-proj-9876543210abcdef123456',
      });
    }

    return this.evaluateToolCall({
      provider: 'simulator',
      sessionId: `sim-danger-${Date.now()}`,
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
      disabledProviders: [],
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
