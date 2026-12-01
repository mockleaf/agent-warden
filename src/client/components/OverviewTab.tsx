import React, { useMemo, useState } from 'react';
import { Activity, Calendar, Coins, Flame, ShieldAlert, Sliders, Sparkles, Terminal } from 'lucide-react';
import { ALL_AGENT_IDS } from '../../shared/agentCatalog';
import { DashboardSnapshot, OverviewWindowKey } from '../../shared/types';
import { I18N, Locale } from '../../shared/i18n';
import { formatLocalDate, formatTokens, formatUsd, getProviderMeta } from '../utils/formatters';

export type OverviewTimeRange = OverviewWindowKey;

interface OverviewTabProps {
  snapshot: DashboardSnapshot;
  locale: Locale;
  onJumpFirewall: () => void;
  onJumpSessions: () => void;
  onJumpProviders: () => void;
}

function formatCountNoun(
  count: number,
  zhSuffix: string,
  enSingular: string,
  enPlural: string,
  locale: Locale
): string {
  if (locale === 'zh') {
    return `${count} ${zhSuffix}`;
  }
  return `${count} ${count === 1 ? enSingular : enPlural}`;
}

/**
 * 首屏总览雷达面板：支持“今日 / 近7天 / 近14天 / 近30天 / 全部时间”实时筛选，适配浅/深双主题与超宽全屏铺开
 */
export const OverviewTab: React.FC<OverviewTabProps> = ({
  snapshot,
  locale,
  onJumpFirewall,
  onJumpSessions,
  onJumpProviders,
}) => {
  const t = I18N[locale];
  const [timeRange, setTimeRange] = useState<OverviewTimeRange>('14d');

  // 直接读取服务层基于全量未截断会话聚合的窗口指标，保证超过 1500 条会话时卡片与趋势图完全一致
  const computed = useMemo(() => {
    const todayKey = formatLocalDate(new Date());
    let trendBars = snapshot.dailyTrend;
    if (timeRange === 'today' || timeRange === '7d') {
      trendBars = snapshot.dailyTrend.slice(-7);
    } else if (timeRange === '14d') {
      trendBars = snapshot.dailyTrend.slice(-14);
    } else if (timeRange === '30d') {
      trendBars = snapshot.dailyTrend.slice(-30);
    } else {
      // 全部时间视图：保留服务端完整 90 天趋势窗口（裁去最早有数据日期之前的全零空白前缀，最少展示 14 根柱子）
      const firstActiveIdx = snapshot.dailyTrend.findIndex(
        (d) => d.tokens > 0 || d.costUsd > 0 || d.sessions > 0
      );
      trendBars =
        firstActiveIdx >= 0
          ? snapshot.dailyTrend.slice(Math.min(firstActiveIdx, Math.max(0, snapshot.dailyTrend.length - 14)))
          : snapshot.dailyTrend.slice(-30);
    }

    const prebuilt = snapshot.windowSummaries?.[timeRange];
    if (prebuilt) {
      return {
        ...prebuilt,
        trendBars,
        highlightDate: timeRange === 'today' ? todayKey : '',
      };
    }

    const activeProvEntries = ALL_AGENT_IDS.map((id) => ({
      id,
      ...(snapshot.providerBreakdown[id] ?? { sessions: 0, tokens: 0, costUsd: 0, savedUsd: 0 }),
    }))
      .filter((x) => x.sessions > 0 || x.tokens > 0)
      .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens);

    return {
      estimatedCostUsd: snapshot.totals.estimatedCostUsd,
      cacheSavedUsd: snapshot.totals.cacheSavedUsd,
      totalTokens: snapshot.totals.totalTokens,
      sessionCount: snapshot.totals.sessionCount,
      activeSessionCount: snapshot.totals.activeSessionCount,
      totalRisks:
        snapshot.totals.loopCount + snapshot.totals.secretAccessCount + snapshot.totals.dangerousCommandCount,
      topProjects: snapshot.topProjects,
      providerRows: activeProvEntries,
      trendBars,
      highlightDate: timeRange === 'today' ? todayKey : '',
    };
  }, [snapshot, timeRange]);

  const maxProjectCost = Math.max(0.01, ...computed.topProjects.map((p) => p.estimatedCostUsd));
  const maxDayVal = Math.max(1, ...computed.trendBars.map((d) => Math.max(d.costUsd, d.savedUsd)));

  const rangeOptions: Array<{ key: OverviewTimeRange; label: string }> = [
    { key: 'today', label: t.timeRange.today },
    { key: '7d', label: t.timeRange.d7 },
    { key: '14d', label: t.timeRange.d14 },
    { key: '30d', label: t.timeRange.d30 },
    { key: 'all', label: t.timeRange.all },
  ];

  return (
    <div className="space-y-6">
      {/* 顶部时间范围切换条（对齐 Orca 分段胶囊交互） */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs font-medium text-orca-muted">
          <Calendar className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
          <span>{t.timeRange.label}</span>
        </div>

        <div className="orca-subtle inline-flex flex-wrap items-center gap-1 rounded-xl p-1">
          {rangeOptions.map((opt) => {
            const active = timeRange === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                onClick={() => setTimeRange(opt.key)}
                className={`rounded-lg px-3 py-1 text-xs font-medium transition ${
                  active
                    ? 'orca-card text-orca-primary shadow-xs'
                    : 'text-orca-muted hover:text-orca-primary'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* 顶部 4 张核心仪表卡片 */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-5">
        <div className="orca-card rounded-2xl p-5 shadow-xs">
          <div className="flex items-center justify-between text-orca-muted">
            <span className="text-sm font-medium">{t.kpi.totalSpend}</span>
            <Coins className="h-4 w-4 text-amber-500 dark:text-amber-400" />
          </div>
          <div className="metric-num mt-3 text-3xl font-bold tracking-tight text-orca-primary">
            {formatUsd(computed.estimatedCostUsd)}
          </div>
          <div className="mt-2 flex items-center justify-between gap-2 text-xs text-orca-muted">
            <span className="truncate">{t.kpi.totalSpendSub}</span>
            <span className="metric-num orca-subtle shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-orca-secondary">
              {formatTokens(computed.totalTokens)} tok
            </span>
          </div>
        </div>

        <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/[0.06] p-5 shadow-xs dark:bg-emerald-500/[0.08]">
          <div className="flex items-center justify-between text-emerald-700 dark:text-emerald-300">
            <span className="text-sm font-medium">{t.kpi.cacheSaved}</span>
            <Sparkles className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
          </div>
          <div className="metric-num mt-3 text-3xl font-bold tracking-tight text-emerald-700 dark:text-emerald-300">
            {formatUsd(computed.cacheSavedUsd)}
          </div>
          <div className="mt-2 text-xs text-emerald-700/75 dark:text-emerald-200/70">{t.kpi.cacheSavedSub}</div>
        </div>

        <button
          type="button"
          onClick={onJumpSessions}
          className="orca-card group rounded-2xl p-5 text-left shadow-xs transition hover:border-sky-500/45"
        >
          <div className="flex items-center justify-between text-orca-muted">
            <span className="text-sm font-medium">{t.kpi.scannedSessions}</span>
            <Activity className="h-4 w-4 text-sky-600 transition group-hover:scale-110 dark:text-sky-400" />
          </div>
          <div className="metric-num mt-3 text-3xl font-bold tracking-tight text-orca-primary">
            {computed.sessionCount}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-orca-muted">
            <span className="flex items-center gap-2">
              <span className="inline-block h-2 w-2 rounded-full bg-emerald-500" />
              <span className="metric-num">
                {computed.activeSessionCount} {t.kpi.activeNow}
              </span>
            </span>
            <span className="text-sky-600 dark:text-sky-400">→</span>
          </div>
        </button>

        <button
          type="button"
          onClick={onJumpFirewall}
          className="group rounded-2xl border border-rose-500/30 bg-rose-500/[0.06] p-5 text-left shadow-xs transition hover:border-rose-500/50 dark:bg-rose-500/[0.08]"
        >
          <div className="flex items-center justify-between text-rose-700 dark:text-rose-300">
            <span className="text-sm font-medium">{t.kpi.risksCaught}</span>
            <ShieldAlert className="h-4 w-4 text-rose-600 transition group-hover:scale-110 dark:text-rose-400" />
          </div>
          <div className="metric-num mt-3 text-3xl font-bold tracking-tight text-rose-700 dark:text-rose-300">
            {computed.totalRisks}
          </div>
          <div className="mt-2 text-xs text-rose-700/75 dark:text-rose-200/70">{t.kpi.protectedSub} →</div>
        </button>
      </div>

      {/* 中部：项目吃额度排行榜 + 全工具消耗占比（全屏 12 栅格弹性铺开） */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="orca-card rounded-2xl p-6 shadow-xs lg:col-span-7 2xl:col-span-8">
          <div className="mb-5 flex items-center gap-2">
            <Flame className="h-4 w-4 text-amber-500 dark:text-amber-400" />
            <h2 className="text-base font-semibold text-orca-primary">{t.projects.title}</h2>
          </div>

          {computed.topProjects.length === 0 ? (
            <div className="py-12 text-center text-sm text-orca-muted">{t.projects.empty}</div>
          ) : (
            <div className="space-y-4">
              {computed.topProjects.slice(0, 8).map((proj) => {
                const widthPct = Math.max(4, Math.round((proj.estimatedCostUsd / maxProjectCost) * 100));
                return (
                  <div key={proj.projectName} className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-orca-primary">{proj.projectName}</span>
                        {proj.providers.map((p) => {
                          const meta = getProviderMeta(p);
                          return (
                            <span
                              key={p}
                              className={`rounded-md border px-1.5 py-0.5 text-[11px] ${meta.badgeClass}`}
                            >
                              {meta.label}
                            </span>
                          );
                        })}
                        {proj.riskCount > 0 && (
                          <span className="rounded-md border border-rose-500/30 bg-rose-500/12 px-1.5 py-0.5 text-[11px] text-rose-700 dark:text-rose-300">
                            {formatCountNoun(proj.riskCount, '次风险', 'risk', 'risks', locale)}
                          </span>
                        )}
                      </div>
                      <div className="metric-num flex items-center gap-3 text-xs">
                        <span className="text-orca-muted">
                          {formatCountNoun(proj.sessionCount, '次会话', 'session', 'sessions', locale)} ·{' '}
                          {formatTokens(proj.totalTokens)} tok
                        </span>
                        <span className="text-emerald-700 dark:text-emerald-400">
                          {t.projects.saved} {formatUsd(proj.cacheSavedUsd)}
                        </span>
                        <span className="font-semibold text-orca-primary">{formatUsd(proj.estimatedCostUsd)}</span>
                      </div>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-black/[0.06] dark:bg-white/[0.08]">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-sky-500 to-emerald-500"
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 右侧：各 AI 工具消耗对比 + 跳转厂商开关 */}
        <div className="orca-card flex flex-col justify-between rounded-2xl p-6 shadow-xs lg:col-span-5 2xl:col-span-4">
          <div>
            <div className="mb-5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Terminal className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                <h2 className="text-base font-semibold text-orca-primary">{t.providers.title}</h2>
              </div>
              <button
                type="button"
                onClick={onJumpProviders}
                className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 transition hover:opacity-80 dark:text-emerald-400"
              >
                <Sliders className="h-3.5 w-3.5" />
                {t.providers.manageLink}
              </button>
            </div>

            {computed.providerRows.length === 0 ? (
              <div className="py-12 text-center text-sm text-orca-muted">{t.providers.emptyActive}</div>
            ) : (
              <div className="max-h-[420px] space-y-3 overflow-y-auto pr-1">
                {computed.providerRows.map((info) => {
                  const meta = getProviderMeta(info.id);
                  const pct =
                    computed.estimatedCostUsd > 0
                      ? Math.round((info.costUsd / computed.estimatedCostUsd) * 100)
                      : 0;

                  return (
                    <div key={info.id} className="orca-subtle rounded-xl p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className={`rounded-md border px-2 py-0.5 text-xs font-medium ${meta.badgeClass}`}>
                          {meta.label}
                        </span>
                        <div className="metric-num flex items-baseline gap-1.5">
                          <span className="text-sm font-bold text-orca-primary">{formatUsd(info.costUsd)}</span>
                          <span className="text-[11px] text-orca-muted">({pct}%)</span>
                        </div>
                      </div>
                      <div className="metric-num mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-orca-muted">
                        <span className="whitespace-nowrap">
                          {formatCountNoun(info.sessions, '次会话', 'session', 'sessions', locale)} ·{' '}
                          {formatTokens(info.tokens)} tok
                        </span>
                        <span className="whitespace-nowrap text-emerald-700 dark:text-emerald-400">
                          {t.projects.saved} {formatUsd(info.savedUsd)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 底部：自适应全宽双柱状趋势图（带刻度线与悬浮数值气泡） */}
      {computed.trendBars.length > 0 && (
        <div className="orca-card rounded-2xl p-6 shadow-xs">
          <div className="mb-8 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-orca-primary">{t.trend.title}</h2>
            <div className="flex items-center gap-4 text-xs text-orca-muted">
              <span className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-sky-500 dark:bg-sky-400" />
                {t.trend.spend}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-xs bg-emerald-500 dark:bg-emerald-400/85" />
                {t.trend.saved}
              </span>
            </div>
          </div>

          <div className="flex gap-3 pt-3">
            <div className="metric-num hidden h-44 flex-col justify-between pb-6 text-right text-[11px] text-orca-muted sm:flex">
              <span>{formatUsd(maxDayVal)}</span>
              <span>{formatUsd(maxDayVal / 2)}</span>
              <span>$0</span>
            </div>

            <div className="relative min-w-0 flex-1">
              <div className="pointer-events-none absolute inset-x-0 top-0 flex h-38 flex-col justify-between">
                <div className="border-t border-dashed border-orca" />
                <div className="border-t border-dashed border-orca" />
                <div className="border-t border-orca" />
              </div>

              <div className="relative flex h-44 w-full items-end justify-between gap-1.5 sm:gap-2">
                {computed.trendBars.map((pt, idx) => {
                  const hasActivity = pt.costUsd > 0 || pt.savedUsd > 0;
                  const isHighlighted = computed.highlightDate === pt.date;
                  const dimmed = Boolean(computed.highlightDate) && !isHighlighted;
                  const costH = pt.costUsd > 0 ? Math.max(5, Math.round((pt.costUsd / maxDayVal) * 144)) : 2;
                  const savedH = pt.savedUsd > 0 ? Math.max(5, Math.round((pt.savedUsd / maxDayVal) * 144)) : 2;
                  const tooltipPosClass =
                    idx <= 2
                      ? 'left-0'
                      : idx >= computed.trendBars.length - 3
                        ? 'right-0'
                        : 'left-1/2 -translate-x-1/2';
                  const showDateLabel =
                    computed.trendBars.length <= 14 || idx % 2 === 0 || idx === computed.trendBars.length - 1;

                    return (
                      <div
                        key={pt.date}
                        className={`group relative flex min-w-0 flex-1 flex-col items-center gap-2 ${
                          dimmed ? 'opacity-45' : ''
                        }`}
                      >
                        {hasActivity && (
                          <div
                            className={`orca-card pointer-events-none invisible absolute -top-12 z-20 whitespace-nowrap rounded-lg px-2.5 py-1 text-[11px] shadow-xl group-hover:visible ${tooltipPosClass}`}
                          >
                            <div className="font-medium text-orca-muted">{pt.date}</div>
                            <div className="metric-num text-sky-600 dark:text-sky-300">
                              {t.trend.spend}: {formatUsd(pt.costUsd)}
                            </div>
                            <div className="metric-num text-emerald-700 dark:text-emerald-300">
                              {t.trend.saved}: {formatUsd(pt.savedUsd)}
                            </div>
                          </div>
                        )}
                        <div className="flex h-38 w-full items-end justify-center gap-1">
                          <div
                            className={`w-full max-w-3.5 rounded-t transition ${
                              pt.costUsd > 0
                                ? 'bg-sky-500 group-hover:bg-sky-400 dark:bg-sky-400 dark:group-hover:bg-sky-300'
                                : 'bg-black/[0.07] dark:bg-white/[0.08]'
                            }`}
                            style={{ height: `${costH}px` }}
                          />
                          <div
                            className={`w-full max-w-3.5 rounded-t transition ${
                              pt.savedUsd > 0
                                ? 'bg-emerald-500 group-hover:bg-emerald-400 dark:bg-emerald-400/85 dark:group-hover:bg-emerald-300'
                                : 'bg-black/[0.05] dark:bg-white/[0.05]'
                            }`}
                            style={{ height: `${savedH}px` }}
                          />
                        </div>
                        <span
                          className={`metric-num h-4 text-[10px] ${
                            hasActivity ? 'font-medium text-orca-secondary' : 'text-orca-muted/60'
                          }`}
                        >
                          {showDateLabel ? pt.date.slice(5) : ''}
                        </span>
                      </div>
                    );
                })}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
