import fs from 'node:fs';
import {
  AgentProvider,
  DailyUsagePoint,
  DashboardSnapshot,
  FirewallPolicy,
  InterceptEvent,
  ProjectUsageItem,
  RiskFinding,
  SessionSummary,
} from '../../shared/types.js';
import { AntigravityLogParser } from './AntigravityLogParser.js';
import { ClaudeLogParser } from './ClaudeLogParser.js';
import { CodexLogParser, CodexRawSession } from './CodexLogParser.js';
import { CodexSessionAssembler } from './CodexSessionAssembler.js';
import { FileScanHelper } from './FileScanHelper.js';
import { PricingCalculator } from './PricingCalculator.js';

interface CachedFileEntry {
  mtimeMs: number;
  loopThreshold: number;
  pricingVersion: string;
  value: unknown;
}

/**
 * 统一会话扫描聚合服务：增量缓存解析结果，汇总多工具账单、项目排行与安全体检结果
 */
export class SessionScannerService {
  private readonly codexParser: CodexLogParser;
  private readonly claudeParser: ClaudeLogParser;
  private readonly antigravityParser: AntigravityLogParser;
  private readonly fileCache = new Map<string, CachedFileEntry>();

  constructor(
    codexParser = new CodexLogParser(),
    claudeParser = new ClaudeLogParser(),
    antigravityParser = new AntigravityLogParser()
  ) {
    this.codexParser = codexParser;
    this.claudeParser = claudeParser;
    this.antigravityParser = antigravityParser;
  }

  /**
   * 扫描所有本地 AI 会话并构建仪表盘完整快照
   */
  public buildSnapshot(
    policy: FirewallPolicy,
    interceptEvents: InterceptEvent[],
    hookSnippets: DashboardSnapshot['hookSnippets']
  ): DashboardSnapshot {
    const startMs = Date.now();
    const pricingVersion = PricingCalculator.refreshOverrides();
    const sessions: SessionSummary[] = [];
    const visitedFiles = new Set<string>();

    const codexTitles = this.codexParser.loadThreadTitles();
    const codexRaws: CodexRawSession[] = [];
    for (const file of this.codexParser.listSessionFiles()) {
      visitedFiles.add(file);
      // Codex 原始素材仅存字数与工具调用，在 assemble 阶段实时按最新单价折算，无需随单价或阈值重扫磁盘
      const raw = this.readWithCache<CodexRawSession>(file, 0, 'raw', () =>
        this.codexParser.parseSessionFile(file, codexTitles)
      );
      if (raw) {
        codexRaws.push(raw);
      }
    }
    // 跨文件全局去重后再计费，避免分叉子文件重复计入父会话历史
    for (const summary of CodexSessionAssembler.assemble(codexRaws, policy.loopThreshold)) {
      if (summary.totalTokens > 0) {
        sessions.push(summary);
      }
    }

    for (const file of this.claudeParser.listSessionFiles()) {
      visitedFiles.add(file);
      const parsed = this.readWithCache<SessionSummary>(
        file,
        policy.loopThreshold,
        pricingVersion,
        () => this.claudeParser.parseSessionFile(file, policy.loopThreshold),
        SessionScannerService.refreshActiveFlag
      );
      if (parsed && parsed.totalTokens > 0) {
        sessions.push(parsed);
      }
    }

    for (const file of this.antigravityParser.listSessionFiles()) {
      visitedFiles.add(file);
      const parsed = this.readWithCache<SessionSummary>(
        file,
        policy.loopThreshold,
        pricingVersion,
        () => this.antigravityParser.parseSessionFile(file, policy.loopThreshold),
        SessionScannerService.refreshActiveFlag
      );
      if (parsed && parsed.totalTokens > 0) {
        sessions.push(parsed);
      }
    }

    // 自动清理已被用户删除的历史日志文件缓存，避免常驻内存残留
    for (const cachedPath of this.fileCache.keys()) {
      if (!visitedFiles.has(cachedPath)) {
        this.fileCache.delete(cachedPath);
      }
    }

    // 兜底保证跨日志文件合并后的 provider:id 全局唯一，杜绝同一会话跨天多分片日志造成前端列表 key 冲突
    const seenKeys = new Set<string>();
    for (let i = 0; i < sessions.length; i++) {
      const baseKey = `${sessions[i].provider}:${sessions[i].id}`;
      if (seenKeys.has(baseKey)) {
        sessions[i] = { ...sessions[i], id: `${sessions[i].id}#${i}` };
      }
      seenKeys.add(`${sessions[i].provider}:${sessions[i].id}`);
    }

    // 按最近更新时间降序排列
    sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return this.aggregateSnapshot(sessions, policy, interceptEvents, hookSnippets, Date.now() - startMs);
  }

  /**
   * 命中缓存时刷新会话的“近期活跃”标记（活跃状态随时间变化，不能直接沿用缓存值）
   */
  private static refreshActiveFlag(summary: SessionSummary, mtimeMs: number): void {
    summary.isActive = Date.now() - mtimeMs < 15 * 60 * 1000;
  }

  /**
   * 基于文件修改时间戳、熔断阈值与单价版本的增量缓存读取，未变更的历史大文件无需重复解析
   */
  private readWithCache<T>(
    filePath: string,
    loopThreshold: number,
    pricingVersion: string,
    parseFn: () => T | null,
    onCacheHit?: (value: T, mtimeMs: number) => void
  ): T | null {
    try {
      const stat = fs.statSync(filePath);
      const cached = this.fileCache.get(filePath);
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.loopThreshold === loopThreshold &&
        cached.pricingVersion === pricingVersion
      ) {
        const value = cached.value as T | null;
        if (value && onCacheHit) {
          onCacheHit(value, stat.mtimeMs);
        }
        return value;
      }
      const value = parseFn();
      this.fileCache.set(filePath, { mtimeMs: stat.mtimeMs, loopThreshold, pricingVersion, value });
      return value;
    } catch {
      return null;
    }
  }

  /**
   * 将标准化会话列表聚合为总计、项目榜、趋势图与风险流
   */
  private aggregateSnapshot(
    sessions: SessionSummary[],
    policy: FirewallPolicy,
    interceptEvents: InterceptEvent[],
    hookSnippets: DashboardSnapshot['hookSnippets'],
    scanDurationMs: number
  ): DashboardSnapshot {
    const providerBreakdown: DashboardSnapshot['providerBreakdown'] = {
      codex: { sessions: 0, tokens: 0, costUsd: 0, savedUsd: 0 },
      claude: { sessions: 0, tokens: 0, costUsd: 0, savedUsd: 0 },
      antigravity: { sessions: 0, tokens: 0, costUsd: 0, savedUsd: 0 },
    };

    const projectMap = new Map<string, ProjectUsageItem>();
    const dailyMap = new Map<string, DailyUsagePoint>();
    const allRisks: RiskFinding[] = [];

    // 预填充最近连续 14 个本地自然日坐标轴（按本机时区分天，避免东八区凌晨用量被算到前一天）
    for (let offset = 13; offset >= 0; offset--) {
      const d = new Date();
      d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() - offset);
      const key = FileScanHelper.toLocalDateKey(d);
      dailyMap.set(key, { date: key, costUsd: 0, savedUsd: 0, tokens: 0, sessions: 0 });
    }

    let totalTokens = 0;
    let estimatedCostUsd = 0;
    let cacheSavedUsd = 0;
    let activeSessionCount = 0;
    let loopCount = 0;
    let secretAccessCount = 0;
    let dangerousCommandCount = 0;

    for (const s of sessions) {
      totalTokens += s.totalTokens;
      estimatedCostUsd += s.estimatedCostUsd;
      cacheSavedUsd += s.cacheSavedUsd;
      if (s.isActive) activeSessionCount += 1;

      const pb = providerBreakdown[s.provider];
      pb.sessions += 1;
      pb.tokens += s.totalTokens;
      pb.costUsd = Number((pb.costUsd + s.estimatedCostUsd).toFixed(4));
      pb.savedUsd = Number((pb.savedUsd + s.cacheSavedUsd).toFixed(4));

      for (const r of s.riskFindings) {
        allRisks.push(r);
        if (r.category === 'loop_retry') loopCount += 1;
        else if (r.category === 'secret_access') secretAccessCount += 1;
        else if (r.category === 'dangerous_command') dangerousCommandCount += 1;
      }

      const projKey = s.projectName;
      const existingProj = projectMap.get(projKey);
      if (existingProj) {
        existingProj.sessionCount += 1;
        existingProj.totalTokens += s.totalTokens;
        existingProj.estimatedCostUsd = Number((existingProj.estimatedCostUsd + s.estimatedCostUsd).toFixed(4));
        existingProj.cacheSavedUsd = Number((existingProj.cacheSavedUsd + s.cacheSavedUsd).toFixed(4));
        existingProj.riskCount += s.riskFindings.length;
        if (!existingProj.providers.includes(s.provider)) {
          existingProj.providers.push(s.provider);
        }
      } else {
        projectMap.set(projKey, {
          projectName: s.projectName,
          projectPath: s.projectPath,
          sessionCount: 1,
          totalTokens: s.totalTokens,
          estimatedCostUsd: s.estimatedCostUsd,
          cacheSavedUsd: s.cacheSavedUsd,
          riskCount: s.riskFindings.length,
          providers: [s.provider as AgentProvider],
        });
      }

      if (s.dailyBuckets && s.dailyBuckets.length > 0) {
        for (const bucket of s.dailyBuckets) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(bucket.date)) continue;
          const dayItem = dailyMap.get(bucket.date);
          if (dayItem) {
            dayItem.costUsd = Number((dayItem.costUsd + bucket.costUsd).toFixed(4));
            dayItem.savedUsd = Number((dayItem.savedUsd + bucket.savedUsd).toFixed(4));
            dayItem.tokens += bucket.tokens;
            dayItem.sessions += 1;
          } else {
            dailyMap.set(bucket.date, {
              date: bucket.date,
              costUsd: bucket.costUsd,
              savedUsd: bucket.savedUsd,
              tokens: bucket.tokens,
              sessions: 1,
            });
          }
        }
      } else {
        const dayKey = FileScanHelper.toLocalDateKey(s.updatedAt);
        if (/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
          const dayItem = dailyMap.get(dayKey);
          if (dayItem) {
            dayItem.costUsd = Number((dayItem.costUsd + s.estimatedCostUsd).toFixed(4));
            dayItem.savedUsd = Number((dayItem.savedUsd + s.cacheSavedUsd).toFixed(4));
            dayItem.tokens += s.totalTokens;
            dayItem.sessions += 1;
          } else {
            dailyMap.set(dayKey, {
              date: dayKey,
              costUsd: s.estimatedCostUsd,
              savedUsd: s.cacheSavedUsd,
              tokens: s.totalTokens,
              sessions: 1,
            });
          }
        }
      }
    }

    // 演练模拟事件 (simulator) 仅在防火墙时间线展示，不混入真实会话风险数与累计省钱金额
    const realBlockedEvents = interceptEvents.filter((e) => e.status === 'blocked' && e.provider !== 'simulator');
    const blockedProtectedUsd = realBlockedEvents.reduce((acc, cur) => acc + cur.estimatedSavedUsd, 0);

    for (const ev of realBlockedEvents) {
      if (ev.category === 'loop_retry') loopCount += 1;
      else if (ev.category === 'secret_access') secretAccessCount += 1;
      else if (ev.category === 'dangerous_command') dangerousCommandCount += 1;
    }

    const topProjects = Array.from(projectMap.values())
      .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd)
      .slice(0, 10);

    const dailyTrend = Array.from(dailyMap.values())
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-14);

    allRisks.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

    return {
      scannedAt: new Date().toISOString(),
      scanDurationMs,
      totals: {
        sessionCount: sessions.length,
        activeSessionCount,
        totalTokens,
        estimatedCostUsd: Number(estimatedCostUsd.toFixed(2)),
        cacheSavedUsd: Number(cacheSavedUsd.toFixed(2)),
        loopCount,
        secretAccessCount,
        dangerousCommandCount,
        blockedEventsCount: realBlockedEvents.length,
        totalProtectedUsd: Number((cacheSavedUsd + blockedProtectedUsd).toFixed(2)),
      },
      providerBreakdown,
      topProjects,
      dailyTrend,
      recentSessions: sessions.slice(0, 500),
      recentRisks: allRisks.slice(0, 40),
      policy,
      interceptEvents: interceptEvents.slice(0, 50),
      hookSnippets,
    };
  }
}
