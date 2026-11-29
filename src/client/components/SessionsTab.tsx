import React, { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { AgentProvider, RiskCategory, SessionSummary } from '../../shared/types';
import { I18N, Locale } from '../../shared/i18n';
import {
  formatRelativeTime,
  formatTokens,
  formatUsd,
  getProviderMeta,
  getRiskCategoryMeta,
} from '../utils/formatters';

interface SessionsTabProps {
  sessions: SessionSummary[];
  /** 已索引的全部会话总数（当超过前端明细上限时展示完整分母） */
  totalIndexedCount?: number;
  locale: Locale;
  /** 单次会话预算线（美元），估算花费超过它的会话会被标红 */
  budgetUsd: number;
}

const PAGE_SIZE = 20;

/**
 * 会话行车记录仪列表：支持搜索筛选、分页、同类风险徽章合并计数 (×N)、超预算标红与双语单位
 */
export const SessionsTab: React.FC<SessionsTabProps> = ({
  sessions,
  totalIndexedCount,
  locale,
  budgetUsd,
}) => {
  const t = I18N[locale].sessions;
  const [query, setQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState<'all' | AgentProvider>('all');
  const [page, setPage] = useState(1);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (providerFilter !== 'all' && s.provider !== providerFilter) {
        return false;
      }
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.projectName.toLowerCase().includes(q) ||
        s.model.toLowerCase().includes(q)
      );
    });
  }, [sessions, query, providerFilter]);

  useEffect(() => {
    setPage(1);
  }, [query, providerFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  const overBudgetCount = filtered.filter((s) => s.estimatedCostUsd > budgetUsd).length;

  return (
    <div className="rounded-2xl border border-white/10 bg-[#0f1624] p-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="relative min-w-[240px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t.searchPlaceholder}
            className="w-full rounded-xl border border-white/10 bg-slate-950 py-2 pl-9 pr-4 text-sm text-slate-100 placeholder-slate-500 outline-none focus:border-emerald-400"
          />
        </div>

        <div className="flex items-center gap-3">
          <span className="metric-num text-xs text-slate-400">
            {!query.trim() && providerFilter === 'all' && totalIndexedCount && totalIndexedCount > filtered.length
              ? locale === 'zh'
                ? `最近 ${filtered.length} / 共 ${totalIndexedCount} 条会话`
                : `Latest ${filtered.length} of ${totalIndexedCount} sessions`
              : locale === 'zh'
                ? `共 ${filtered.length} 条会话`
                : `${filtered.length} ${filtered.length === 1 ? 'session' : 'sessions'}`}
            {overBudgetCount > 0 && (
              <span className="ml-2 text-rose-300">
                {locale === 'zh'
                  ? `· ${overBudgetCount} 条超出 ${formatUsd(budgetUsd)} 预算线`
                  : `· ${overBudgetCount} over ${formatUsd(budgetUsd)} budget`}
              </span>
            )}
          </span>
          <select
            value={providerFilter}
            onChange={(e) => setProviderFilter(e.target.value as 'all' | AgentProvider)}
            className="rounded-xl border border-white/10 bg-slate-950 px-3.5 py-2 text-sm text-slate-200 outline-none focus:border-emerald-400"
          >
            <option value="all">{t.allProviders}</option>
            <option value="codex">Codex</option>
            <option value="antigravity">Antigravity / Gemini</option>
            <option value="claude">Claude Code</option>
          </select>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-white/10 text-xs uppercase tracking-wider text-slate-400">
              <th className="whitespace-nowrap pb-3 pr-3 xl:pr-4">{t.colSession}</th>
              <th className="whitespace-nowrap pb-3 px-2.5 xl:px-3">{t.colProvider}</th>
              <th className="whitespace-nowrap pb-3 px-2.5 xl:px-3">{t.colContext}</th>
              <th className="whitespace-nowrap pb-3 px-2.5 xl:px-3">{t.colTokens}</th>
              <th className="whitespace-nowrap pb-3 px-2.5 xl:px-3">{t.colCost}</th>
              <th className="whitespace-nowrap pb-3 pl-2.5 xl:pl-3">{t.colRisk}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5">
            {pageItems.map((s) => {
              const provMeta = getProviderMeta(s.provider);
              const fillPct = Math.min(
                100,
                Math.round((s.peakContextTokens / Math.max(1, s.contextWindowLimit)) * 100)
              );

              // 按风险类别去重统计次数，避免重复堆叠相同徽章撑乱行高
              const groupedRisks = new Map<RiskCategory, number>();
              for (const r of s.riskFindings) {
                groupedRisks.set(r.category, (groupedRisks.get(r.category) || 0) + 1);
              }

              const callLabel =
                locale === 'zh'
                  ? `${s.toolCallCount} ${t.callsSuffix}`
                  : `${s.toolCallCount} ${s.toolCallCount === 1 ? 'call' : 'calls'}`;

              return (
                <tr key={`${s.provider}-${s.id}`} className="hover:bg-white/[0.02]">
                  <td className="max-w-[220px] py-3.5 pr-3 lg:max-w-[260px] xl:max-w-[340px] xl:pr-4 2xl:max-w-md">
                    <div className="flex items-center gap-2">
                      {s.isActive && (
                        <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
                      )}
                      <span className="truncate font-medium text-slate-100" title={s.title}>
                        {s.title}
                      </span>
                    </div>
                    <div className="mt-1 truncate text-xs text-slate-400">
                      {s.projectName} · {s.model} · {formatRelativeTime(s.updatedAt, locale)}
                    </div>
                  </td>

                  <td className="whitespace-nowrap py-3.5 px-2.5 xl:px-3">
                    <span className={`rounded-md border px-2 py-0.5 text-xs ${provMeta.badgeClass}`}>
                      {provMeta.label}
                    </span>
                  </td>

                  <td className="py-3.5 px-2.5 xl:px-3">
                    <div className="w-24 xl:w-28">
                      <div className="metric-num mb-1 flex justify-between text-xs text-slate-300">
                        <span>{fillPct}%</span>
                        <span className="text-slate-500">{formatTokens(s.peakContextTokens)}</span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                        <div
                          className={`h-full rounded-full ${
                            fillPct >= 85
                              ? 'bg-rose-500'
                              : fillPct >= 60
                                ? 'bg-amber-400'
                                : 'bg-sky-400'
                          }`}
                          style={{ width: `${Math.max(3, fillPct)}%` }}
                        />
                      </div>
                    </div>
                  </td>

                  <td className="metric-num whitespace-nowrap py-3.5 px-2.5 text-xs text-slate-200 xl:px-3">
                    <div>{formatTokens(s.totalTokens)}</div>
                    <div className="text-slate-500">{callLabel}</div>
                  </td>

                  <td className="metric-num whitespace-nowrap py-3.5 px-2.5 text-xs xl:px-3">
                    <div className="flex items-center gap-1.5">
                      <span className={s.estimatedCostUsd > budgetUsd ? 'font-semibold text-rose-300' : 'font-semibold text-white'}>
                        {formatUsd(s.estimatedCostUsd)}
                      </span>
                      {s.estimatedCostUsd > budgetUsd && (
                        <span className="rounded border border-rose-500/40 bg-rose-500/15 px-1 py-px text-[10px] text-rose-300">
                          {t.overBudget}
                        </span>
                      )}
                    </div>
                    <div className="text-emerald-400">-{formatUsd(s.cacheSavedUsd)}</div>
                  </td>

                  <td className="whitespace-nowrap py-3.5 pl-2.5 xl:pl-3">
                    {groupedRisks.size === 0 ? (
                      <span className="rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs text-emerald-300">
                        {t.cleanBadge}
                      </span>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {Array.from(groupedRisks.entries()).map(([cat, count]) => {
                          const rm = getRiskCategoryMeta(cat, locale);
                          return (
                            <span
                              key={cat}
                              className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${rm.badgeClass}`}
                            >
                              {rm.label}
                              {count > 1 ? ` ×${count}` : ''}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* 底部分页控制器 */}
      {totalPages > 1 && (
        <div className="mt-5 flex items-center justify-between border-t border-white/10 pt-4 text-xs text-slate-400">
          <span className="metric-num">
            {locale === 'zh' ? `第 ${safePage} / ${totalPages} 页` : `Page ${safePage} of ${totalPages}`}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-slate-900 px-3 py-1.5 text-slate-200 disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              {t.prevPage}
            </button>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-slate-900 px-3 py-1.5 text-slate-200 disabled:opacity-40"
            >
              {t.nextPage}
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
