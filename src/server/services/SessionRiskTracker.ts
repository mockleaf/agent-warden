import { AgentProvider, RiskFinding, SessionRiskCounts, SessionRiskDailyBucket } from '../../shared/types.js';
import { FileScanHelper } from './FileScanHelper.js';
import { RiskDetector, SingleCheckEvaluation } from './RiskDetector.js';

export interface FinalizedSessionRisks {
  riskFindings: RiskFinding[];
  riskCounts: SessionRiskCounts;
  dailyRiskBuckets: SessionRiskDailyBucket[];
}

/**
 * 会话级增量流式风险追踪器：
 * - 实时全量统计三大风险分类的精确次数与每日风险桶（不受展示条数限制，零漏计）；
 * - 采用固定容量的 O(1) 环形缓冲区保留最新的 maxStoredFindings 条风险详情供界面时间线查阅。
 */
export class SessionRiskTracker {
  private static nextOrderSeq = 1;

  private readonly sessionId: string;
  private readonly provider: AgentProvider;
  private readonly loopThreshold: number;
  private readonly maxStoredFindings: number;
  private readonly sourceTag: string;

  private callCount = 0;
  private streakCount = 0;
  private lastFingerprint = '';
  private loopReportedForStreak = false;

  private readonly counts: SessionRiskCounts = {
    loop_retry: 0,
    secret_access: 0,
    dangerous_command: 0,
  };
  private readonly dailyRiskMap = new Map<string, number>();
  private readonly dailyCategoryRiskMap = new Map<string, SessionRiskCounts>();
  private readonly ring: Array<RiskFinding | undefined>;
  private readonly ringSeq: number[];
  private ringHead = 0;
  private ringSize = 0;

  constructor(
    sessionId: string,
    provider: AgentProvider,
    loopThreshold = 3,
    maxStoredFindings = 100,
    sourceTag = ''
  ) {
    this.sessionId = sessionId;
    this.provider = provider;
    this.loopThreshold = loopThreshold;
    this.maxStoredFindings = Math.max(1, maxStoredFindings);
    this.sourceTag = sourceTag;
    this.ring = new Array<RiskFinding | undefined>(this.maxStoredFindings);
    this.ringSeq = new Array<number>(this.maxStoredFindings).fill(0);
  }

  private get idPrefix(): string {
    return this.sourceTag ? `${this.sessionId}-${this.sourceTag}` : this.sessionId;
  }

  /**
   * 增量消费一次工具调用并实时更新全量分类计数与近期风险环形窗口。
   * 支持直接传入在截断前基于完整原始参数预先算好的风险与脱敏摘要，防止超 16KB 参数截断导致 JSON 解析失效。
   */
  public consume(
    toolName: string,
    rawInput: string,
    timestamp: string,
    precomputedFingerprint?: string | null,
    precomputedRisks?: SingleCheckEvaluation[],
    precomputedRedactedPreview?: string
  ): void {
    const idx = this.callCount;
    this.callCount += 1;
    const safeRaw = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '');

    const callRisks =
      precomputedRisks !== undefined ? precomputedRisks : RiskDetector.evaluateToolCallRisks(toolName, safeRaw);
    for (let rIdx = 0; rIdx < callRisks.length; rIdx++) {
      const singleRisk = callRisks[rIdx];
      this.appendFinding({
        id: rIdx === 0 ? `${this.idPrefix}-risk-${idx}` : `${this.idPrefix}-risk-${idx}-${rIdx}`,
        sessionId: this.sessionId,
        provider: this.provider,
        projectName: '',
        timestamp,
        category: singleRisk.category,
        severity: singleRisk.severity,
        toolName,
        summary: singleRisk.summary,
        summaryEn: singleRisk.summaryEn,
        redactedTarget: singleRisk.redactedTarget,
        estimatedSavedUsd: singleRisk.estimatedSavedUsd,
      });
    }

    const fingerprint =
      precomputedFingerprint !== undefined
        ? precomputedFingerprint
        : RiskDetector.buildLoopFingerprint(toolName, safeRaw);
    // 轮询等待类工具不参与检测，也不打断正在累计的重复序列
    if (!fingerprint) {
      return;
    }

    if (fingerprint === this.lastFingerprint) {
      this.streakCount += 1;
      if (this.streakCount >= this.loopThreshold && !this.loopReportedForStreak) {
        this.loopReportedForStreak = true;
        this.appendFinding({
          id: `${this.idPrefix}-loop-${idx}`,
          sessionId: this.sessionId,
          provider: this.provider,
          projectName: '',
          timestamp,
          category: 'loop_retry',
          severity: 'high',
          toolName,
          summary: `工具 ${toolName} 连续 ${this.streakCount} 次提交完全相同的参数，疑似卡入死循环`,
          summaryEn: `Tool ${toolName} submitted identical arguments ${this.streakCount}x in a row (suspected loop)`,
          redactedTarget:
            precomputedRedactedPreview ?? RiskDetector.redactSecrets(RiskDetector.describeTarget(toolName, safeRaw)),
          estimatedSavedUsd: 0,
        });
      }
    } else {
      this.lastFingerprint = fingerprint;
      this.streakCount = 1;
      this.loopReportedForStreak = false;
    }
  }

  /**
   * 将子代理（如 Claude subagents）的完整风险统计合并入父会话追踪器：
   * 按真实发生时间戳升序排列后截取最新的 maxStoredFindings 条样本，防止历史子代理样本挤掉父会话当天的新风险。
   */
  public mergeFrom(other: SessionRiskTracker): void {
    this.callCount += other.callCount;
    this.counts.loop_retry += other.counts.loop_retry;
    this.counts.secret_access += other.counts.secret_access;
    this.counts.dangerous_command += other.counts.dangerous_command;
    for (const [day, cnt] of other.dailyRiskMap.entries()) {
      this.dailyRiskMap.set(day, (this.dailyRiskMap.get(day) || 0) + cnt);
    }
    for (const [day, catCnt] of other.dailyCategoryRiskMap.entries()) {
      const prev = this.dailyCategoryRiskMap.get(day) ?? {
        loop_retry: 0,
        secret_access: 0,
        dangerous_command: 0,
      };
      this.dailyCategoryRiskMap.set(day, {
        loop_retry: prev.loop_retry + catCnt.loop_retry,
        secret_access: prev.secret_access + catCnt.secret_access,
        dangerous_command: prev.dangerous_command + catCnt.dangerous_command,
      });
    }

    if (other.ringSize === 0) {
      return;
    }

    const combined: Array<{ finding: RiskFinding; seq: number }> = [];
    for (let i = 0; i < this.ringSize; i++) {
      const idx = (this.ringHead + i) % this.maxStoredFindings;
      const item = this.ring[idx];
      if (item) combined.push({ finding: item, seq: this.ringSeq[idx] });
    }
    for (let i = 0; i < other.ringSize; i++) {
      const idx = (other.ringHead + i) % other.maxStoredFindings;
      const item = other.ring[idx];
      if (item) combined.push({ finding: item, seq: other.ringSeq[idx] });
    }

    combined.sort((a, b) => {
      const cmp = a.finding.timestamp.localeCompare(b.finding.timestamp);
      return cmp !== 0 ? cmp : a.seq - b.seq;
    });

    const kept = combined.slice(-this.maxStoredFindings);
    this.ring.fill(undefined);
    this.ringSeq.fill(0);
    this.ringHead = 0;
    this.ringSize = kept.length;
    for (let i = 0; i < kept.length; i++) {
      this.ring[i] = kept[i].finding;
      this.ringSeq[i] = kept[i].seq;
    }
  }

  private appendFinding(finding: RiskFinding): void {
    this.counts[finding.category] += 1;
    const dayKey = FileScanHelper.toLocalDateKey(finding.timestamp);
    if (dayKey) {
      this.dailyRiskMap.set(dayKey, (this.dailyRiskMap.get(dayKey) || 0) + 1);
      const prevCat = this.dailyCategoryRiskMap.get(dayKey) ?? {
        loop_retry: 0,
        secret_access: 0,
        dangerous_command: 0,
      };
      prevCat[finding.category] += 1;
      this.dailyCategoryRiskMap.set(dayKey, prevCat);
    }

    const seq = SessionRiskTracker.nextOrderSeq++;
    if (this.ringSize < this.maxStoredFindings) {
      const writeIdx = (this.ringHead + this.ringSize) % this.maxStoredFindings;
      this.ring[writeIdx] = finding;
      this.ringSeq[writeIdx] = seq;
      this.ringSize += 1;
    } else {
      // 容量满时覆盖最早的一条，始终保留最近发生的风险供时间线查看
      this.ring[this.ringHead] = finding;
      this.ringSeq[this.ringHead] = seq;
      this.ringHead = (this.ringHead + 1) % this.maxStoredFindings;
    }
  }

  public getCallCount(): number {
    return this.callCount;
  }

  /**
   * 导出全量风险计数、按日风险桶以及回填好项目名的最近风险样本列表
   */
  public finalizeSummaryFields(projectName: string, finalSessionId?: string): FinalizedSessionRisks {
    const resolvedSessionId = finalSessionId || this.sessionId;
    const orderedFindings: RiskFinding[] = [];
    for (let i = 0; i < this.ringSize; i++) {
      const item = this.ring[(this.ringHead + i) % this.maxStoredFindings];
      if (!item) continue;
      item.projectName = projectName;
      if (resolvedSessionId !== this.sessionId) {
        item.id = item.id.replace(`${this.sessionId}-`, `${resolvedSessionId}-`);
        item.sessionId = resolvedSessionId;
      }
      orderedFindings.push(item);
    }

    const dailyRiskBuckets: SessionRiskDailyBucket[] = [];
    for (const [date, count] of this.dailyRiskMap.entries()) {
      const cat = this.dailyCategoryRiskMap.get(date);
      dailyRiskBuckets.push({
        date,
        count,
        categoryCounts: cat ? { ...cat } : undefined,
      });
    }

    return {
      riskFindings: orderedFindings,
      riskCounts: { ...this.counts },
      dailyRiskBuckets,
    };
  }

  /**
   * 兼容快捷入口：直接返回最近保留的风险样本列表
   */
  public finalize(projectName: string, finalSessionId?: string): RiskFinding[] {
    return this.finalizeSummaryFields(projectName, finalSessionId).riskFindings;
  }
}
