import React from 'react';
import { Activity, Coins, Flame, ShieldAlert, Sparkles, Terminal } from 'lucide-react';
import { AgentProvider, DashboardSnapshot } from '../../shared/types';
import { I18N, Locale } from '../../shared/i18n';
import { formatTokens, formatUsd, getProviderMeta } from '../utils/formatters';

interface OverviewTabProps {
  snapshot: DashboardSnapshot;
  locale: Locale;
  onJumpFirewall: () => void;
  onJumpSessions: () => void;
}

function formatCountNoun(count: number, zhSuffix: string, enSingular: string, enPlural: string, locale: Locale): string {
  if (locale === 'zh') {
    return `${count} ${zhSuffix}`;
  }
  return `${count} ${count === 1 ? enSingular : enPlural}`;
}

/**
 * 首屏总览雷达面板：展示核心账单指标、缓存省钱对比、吃额度项目榜与连续 14 天趋势坐标图
 */
export const OverviewTab: React.FC<OverviewTabProps> = ({
  snapshot,
  locale,
  onJumpFirewall,
  onJumpSessions,
}) => {
  const t = I18N[locale];
  const { totals, topProjects, dailyTrend, providerBreakdown } = snapshot;
  const totalRisks = totals.loopCount + totals.secretAccessCount + totals.dangerousCommandCount;

  const maxProjectCost = Math.max(0.01, ...topProjects.map((p) => p.estimatedCostUsd));
  const maxDayVal = Math.max(1, ...dailyTrend.map((d) => Math.max(d.costUsd, d.savedUsd)));

  return (
    <div className="space-y-6">
      {/* 顶部 4 张核心仪表卡片 */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-2xl border border-white/10 bg-[#0f1624] p-5 shadow-lg">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-sm font-medium">{t.kpi.totalSpend}</span>
            <Coins className="h-4 w-4 text-amber-400" />
          </div>
          <div className="metric-num mt-3 text-3xl font-bold tracking-tight text-white">
            {formatUsd(totals.estimatedCostUsd)}
          </div>
          <div className="mt-2 flex items-center justify-between gap-2 text-xs text-slate-400">
            <span className="truncate">{t.kpi.totalSpendSub}</span>
            <span className="metric-num shrink-0 whitespace-nowrap rounded bg-white/5 px-1.5 py-0.5 text-slate-300">
              {formatTokens(totals.totalTokens)} tok
            </span>
          </div>
        </div>

        <div className="rounded-2xl border border-emerald-500/25 bg-gradient-to-br from-emerald-950/40 to-[#0f1624] p-5 shadow-lg">
          <div className="flex items-center justify-between text-emerald-300/90">
            <span className="text-sm font-medium">{t.kpi.cacheSaved}</span>
            <Sparkles className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="metric-num mt-3 text-3xl font-bold tracking-tight text-emerald-300">
            {formatUsd(totals.cacheSavedUsd)}
          </div>
          <div className="mt-2 text-xs text-emerald-200/60">{t.kpi.cacheSavedSub}</div>
        </div>

        <button
          type="button"
          onClick={onJumpSessions}
          className="group rounded-2xl border border-white/10 bg-[#0f1624] p-5 text-left shadow-lg transition hover:border-sky-400/40"
        >
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-sm font-medium">{t.kpi.scannedSessions}</span>
            <Activity className="h-4 w-4 text-sky-400 transition group-hover:scale-110" />
          </div>
          <div className="metric-num mt-3 text-3xl font-bold tracking-tight text-white">
            {totals.sessionCount}
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-slate-400">
            <span className="flex items-center gap-2">
              <span className="inline-block h-2 w-2 rounded-full bg-emerald-400" />
              <span className="metric-num">
                {totals.activeSessionCount} {t.kpi.activeNow}
              </span>
            </span>
            <span className="text-sky-400/80">→</span>
          </div>
        </button>

        <button
          type="button"
          onClick={onJumpFirewall}
          className="group rounded-2xl border border-rose-500/25 bg-gradient-to-br from-rose-950/35 to-[#0f1624] p-5 text-left shadow-lg transition hover:border-rose-400/50"
        >
          <div className="flex items-center justify-between text-rose-300">
            <span className="text-sm font-medium">{t.kpi.risksCaught}</span>
            <ShieldAlert className="h-4 w-4 text-rose-400 transition group-hover:scale-110" />
          </div>
          <div className="metric-num mt-3 text-3xl font-bold tracking-tight text-rose-300">{totalRisks}</div>
          <div className="mt-2 text-xs text-rose-200/60">{t.kpi.protectedSub} →</div>
        </button>
      </div>

      {/* 中部：项目吃额度排行榜 + 多工具分布 */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="rounded-2xl border border-white/10 bg-[#0f1624] p-6 lg:col-span-2">
          <div className="mb-5 flex items-center gap-2">
            <Flame className="h-4 w-4 text-amber-400" />
            <h2 className="text-base font-semibold text-white">{t.projects.title}</h2>
          </div>

          {topProjects.length === 0 ? (
            <div className="py-12 text-center text-sm text-slate-500">{t.projects.empty}</div>
          ) : (
            <div className="space-y-4">
              {topProjects.slice(0, 6).map((proj) => {
                const widthPct = Math.max(4, Math.round((proj.estimatedCostUsd / maxProjectCost) * 100));
                return (
                  <div key={proj.projectName} className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-slate-100">{proj.projectName}</span>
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
                          <span className="rounded-md border border-rose-500/30 bg-rose-500/15 px-1.5 py-0.5 text-[11px] text-rose-300">
                            {formatCountNoun(proj.riskCount, '次风险', 'risk', 'risks', locale)}
                          </span>
                        )}
                      </div>
                      <div className="metric-num flex items-center gap-3 text-xs">
                        <span className="text-slate-400">
                          {formatCountNoun(proj.sessionCount, '次会话', 'session', 'sessions', locale)} ·{' '}
                          {formatTokens(proj.totalTokens)} tok
                        </span>
                        <span className="text-emerald-400">
                          {t.projects.saved} {formatUsd(proj.cacheSavedUsd)}
                        </span>
                        <span className="font-semibold text-white">{formatUsd(proj.estimatedCostUsd)}</span>
                      </div>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800/80">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-sky-500 to-emerald-400"
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 右侧：各 AI 工具消耗对比 */}
        <div className="rounded-2xl border border-white/10 bg-[#0f1624] p-6">
          <div className="mb-5 flex items-center gap-2">
            <Terminal className="h-4 w-4 text-sky-400" />
            <h2 className="text-base font-semibold text-white">{t.providers.title}</h2>
          </div>

          <div className="space-y-4">
            {(['codex', 'antigravity', 'claude'] as AgentProvider[]).map((provKey) => {
              const info = providerBreakdown[provKey];
              const meta = getProviderMeta(provKey);
              const pct =
                totals.estimatedCostUsd > 0
                  ? Math.round((info.costUsd / totals.estimatedCostUsd) * 100)
                  : 0;

              return (
                <div
                  key={provKey}
                  className="rounded-xl border border-white/5 bg-slate-900/60 p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className={`rounded-md border px-2 py-0.5 text-xs font-medium ${meta.badgeClass}`}>
                      {t.providers[provKey]}
                    </span>
                    <div className="metric-num flex items-baseline gap-1.5">
                      <span className="text-sm font-bold text-white">{formatUsd(info.costUsd)}</span>
                      <span className="text-[11px] text-slate-400">({pct}%)</span>
                    </div>
                  </div>
                  <div className="metric-num mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-slate-400">
                    <span className="whitespace-nowrap">
                      {formatCountNoun(info.sessions, '次会话', 'session', 'sessions', locale)} ·{' '}
                      {formatTokens(info.tokens)} tok
                    </span>
                    <span className="whitespace-nowrap text-emerald-400">
                      {t.projects.saved} {formatUsd(info.savedUsd)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 底部：连续 14 天双柱状趋势图（带刻度线与悬浮数值气泡） */}
      {dailyTrend.length > 0 && (
        <div className="rounded-2xl border border-white/10 bg-[#0f1624] p-6">
          <div className="mb-8 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-white">{t.trend.title}</h2>
            <div className="flex items-center gap-4 text-xs text-slate-400">
              <span className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-sky-400" />
                {t.trend.spend}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-emerald-400/80" />
                {t.trend.saved}
              </span>
            </div>
          </div>

          <div className="flex gap-3 pt-3">
            {/* Y 轴参考刻度 */}
            <div className="metric-num hidden h-40 flex-col justify-between pb-6 text-right text-[11px] text-slate-500 sm:flex">
              <span>{formatUsd(maxDayVal)}</span>
              <span>{formatUsd(maxDayVal / 2)}</span>
              <span>$0</span>
            </div>

            <div className="relative flex-1">
              {/* 水平虚线网格 */}
              <div className="pointer-events-none absolute inset-x-0 top-0 flex h-34 flex-col justify-between">
                <div className="border-t border-dashed border-white/10" />
                <div className="border-t border-dashed border-white/10" />
                <div className="border-t border-white/10" />
              </div>

              <div className="relative grid h-40 grid-cols-7 items-end gap-2 sm:grid-cols-14">
                {dailyTrend.map((pt, idx) => {
                  const hasActivity = pt.costUsd > 0 || pt.savedUsd > 0;
                  const costH = pt.costUsd > 0 ? Math.max(5, Math.round((pt.costUsd / maxDayVal) * 128)) : 2;
                  const savedH = pt.savedUsd > 0 ? Math.max(5, Math.round((pt.savedUsd / maxDayVal) * 128)) : 2;
                  // 边缘柱子向内对齐，避免悬浮气泡超出卡片左右边界
                  const tooltipPosClass =
                    idx <= 1
                      ? 'left-0'
                      : idx >= dailyTrend.length - 2
                        ? 'right-0'
                        : 'left-1/2 -translate-x-1/2';

                  return (
                    <div key={pt.date} className="group relative flex flex-col items-center gap-2">
                      {hasActivity && (
                        <div
                          className={`pointer-events-none invisible absolute -top-11 z-20 whitespace-nowrap rounded-lg border border-white/15 bg-slate-950/95 px-2.5 py-1 text-[11px] shadow-xl group-hover:visible ${tooltipPosClass}`}
                        >
                          <div className="metric-num text-sky-300">
                            {t.trend.spend}: {formatUsd(pt.costUsd)}
                          </div>
                          <div className="metric-num text-emerald-300">
                            {t.trend.saved}: {formatUsd(pt.savedUsd)}
                          </div>
                        </div>
                      )}
                      <div className="flex h-34 items-end gap-1">
                        <div
                          className={`w-2.5 rounded-t transition sm:w-3 ${
                            pt.costUsd > 0 ? 'bg-sky-400 group-hover:bg-sky-300' : 'bg-slate-800'
                          }`}
                          style={{ height: `${costH}px` }}
                        />
                        <div
                          className={`w-2.5 rounded-t transition sm:w-3 ${
                            pt.savedUsd > 0 ? 'bg-emerald-400/85 group-hover:bg-emerald-300' : 'bg-slate-800/60'
                          }`}
                          style={{ height: `${savedH}px` }}
                        />
                      </div>
                      <span
                        className={`metric-num text-[10px] ${
                          hasActivity ? 'font-medium text-slate-300' : 'text-slate-600'
                        }`}
                      >
                        {pt.date.slice(5)}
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
