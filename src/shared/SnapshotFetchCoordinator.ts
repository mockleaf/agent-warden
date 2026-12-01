/**
 * 前端快照请求合并与尾部补拉协调器：
 * - 当请求已在飞行中时，新到达的刷新请求（如 SSE 实时审批推送或策略保存）会复用当前 Promise 并登记待补拉标记；
 * - 当前请求一结束，立即自动补发一次最新请求，防止合并期间产生的新审批弹窗或拦截事件被静默吞掉。
 */
export class SnapshotFetchCoordinator {
  private inFlight: Promise<void> | null = null;
  private pendingFollowUp = false;
  private pendingForceFresh = false;
  private readonly executor: (forceFresh: boolean) => Promise<void>;
  private readonly onLoadingChange?: (loading: boolean) => void;

  constructor(
    executor: (forceFresh: boolean) => Promise<void>,
    onLoadingChange?: (loading: boolean) => void
  ) {
    this.executor = executor;
    this.onLoadingChange = onLoadingChange;
  }

  public request(forceFresh = false): Promise<void> {
    if (this.inFlight) {
      this.pendingFollowUp = true;
      if (forceFresh) {
        this.pendingForceFresh = true;
      }
      return this.inFlight;
    }

    const cycle = this.runDrainLoop(forceFresh);
    this.inFlight = cycle;
    return cycle;
  }

  private async runDrainLoop(initialForceFresh: boolean): Promise<void> {
    this.onLoadingChange?.(true);
    let currentForceFresh = initialForceFresh;

    try {
      while (true) {
        this.pendingFollowUp = false;
        this.pendingForceFresh = false;
        try {
          await this.executor(currentForceFresh);
        } catch {
          // 忽略瞬时网络波动，若期间仍有排队的刷新请求则继续执行补拉
        }

        if (!this.pendingFollowUp) {
          break;
        }
        currentForceFresh = this.pendingForceFresh;
      }
    } finally {
      this.inFlight = null;
      this.pendingFollowUp = false;
      this.pendingForceFresh = false;
      this.onLoadingChange?.(false);
    }
  }
}
