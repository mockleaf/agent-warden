import React, { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { AGENT_CATALOG } from '../../shared/agentCatalog';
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
  totalIndexedCount?: number;
  locale: Locale;
  budgetUsd: number;
  disabledProviders?: AgentProvider[];
}

const PAGE_SIZE = 20;

/**
 * 会话行车记录仪列表：适配 Orca 浅/深双主题、全屏宽屏表格自适应与 30 款工具动态筛选
 */
export const SessionsTab: React.FC<SessionsTabProps> = ({
  sessions,
  totalIndexedCount,
  locale,
  budgetUsd,
  disabledProviders = [],
}) => {
  const t = I18N[locale].sessions;
  const [query, setQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState<'all' | AgentProvider>('all');
  const [page, setPage] = useState(1);

  const availableProviders = useMemo(() => {
    const disabledSet = new Set(disabledProviders);
    const withData = new Set(sessions.map((s) => s.provider));
    return AGENT_CATALOG.filter((item) => !disabledSet.has(item.id) && (withData.has(item.id) || ['codex', 'claude', 'antigravity', 'cursor', 'opencode'].includes(item.id)));
  }, [sessions, disabledProviders]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (providerFilter !== 'all' && s.provider !== providerFilter) {
        return false;
      }
      if (!q) return true;
      const provLabel = getProviderMeta(s.provider).label.toLowerCase();
      return (
        s.title.toLowerCase().includes(q) ||
        s.projectName.toLowerCase().includes(q) ||
        s.projectPath.toLowerCase().includes(q) ||
        s.model.toLowerCase().includes(q) ||
        s.provider.toLowerCase().includes(q) ||
        provLabel.includes(q)
      );
    });
  }, [sessions, query, providerFilter]);

  // 当用户在“厂商与工具”关掉了当前正选中的筛选工具时，自动将筛选器归位到“全部”，避免卡在空白筛选态
  useEffect(() => {
    if (providerFilter !== 'all' && !availableProviders.some((p) => p.id === providerFilter)) {
      setProviderFilter('all');
    }
  }, [providerFilter, availableProviders]);

  useEffect(() => {
    setPage(1);
  }, [query, providerFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  const overBudgetCount = filtered.filter((s) => s.estimatedCostUsd > budgetUsd).length;

  return (
    <div className="orca-card rounded-2xl p-6 shadow-xs">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="relative min-w-[240px] flex-1">
          <Search className="pointer-events-none absolute left-3.5 top-2.5 h-4 w-4 text-orca-muted" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t.searchPlaceholder}
            className="orca-input w-full rounded-xl py-2 pl-10 pr-4 text-sm outline-none focus:border-emerald-500"
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <span className="metric-num text-xs text-orca-muted">
            {!query.trim() && providerFilter === 'all' && totalIndexedCount && totalIndexedCount > filtered.length
              ? locale === 'zh'
                ? `最近 ${filtered.length} / 共 ${totalIndexedCount} 条会话`
                : `Latest ${filtered.length} of ${totalIndexedCount} sessions`
              : locale === 'zh'
                ? `共 ${filtered.length} 条会话`
                : `${filtered.length} ${filtered.length === 1 ? 'session' : 'sessions'}`}
            {overBudgetCount > 0 && (
              <span className="ml-2 text-rose-600 dark:text-rose-300">
                {locale === 'zh'
                  ? `· ${overBudgetCount} 条超出 ${formatUsd(budgetUsd)} 预算线`
                  : `· ${overBudgetCount} over ${formatUsd(budgetUsd)} budget`}
              </span>
            )}
          </span>
          <select
            value={providerFilter}
            onChange={(e) => setProviderFilter(e.target.value as 'all' | AgentProvider)}
            className="orca-input rounded-xl px-3.5 py-2 text-sm outline-none focus:border-emerald-500"
          >
            <option value="all">{t.allProviders}</option>
            {availableProviders.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-orca text-xs uppercase tracking-wider text-orca-muted">
              <th className="whitespace-nowrap pb-3 pr-4">{t.colSession}</th>
              <th className="whitespace-nowrap pb-3 px-3">{t.colProvider}</th>
              <th className="whitespace-nowrap pb-3 px-3">{t.colContext}</th>
              <th className="whitespace-nowrap pb-3 px-3">{t.colTokens}</th>
              <th className="whitespace-nowrap pb-3 px-3">{t.colCost}</th>
              <th className="whitespace-nowrap pb-3 pl-3">{t.colRisk}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--orca-border)]">
            {pageItems.map((s) => {
              const provMeta = getProviderMeta(s.provider);
              const fillPct = Math.min(
                100,
                Math.round((s.peakContextTokens / Math.max(1, s.contextWindowLimit)) * 100)
              );

              const groupedRisks = new Map<RiskCategory, number>();
              if (s.riskCounts) {
                if (s.riskCounts.dangerous_command > 0) {
                  groupedRisks.set('dangerous_command', s.riskCounts.dangerous_command);
                }
                if (s.riskCounts.secret_access > 0) {
                  groupedRisks.set('secret_access', s.riskCounts.secret_access);
                }
                if (s.riskCounts.loop_retry > 0) {
                  groupedRisks.set('loop_retry', s.riskCounts.loop_retry);
                }
              } else {
                for (const r of s.riskFindings) {
                  groupedRisks.set(r.category, (groupedRisks.get(r.category) || 0) + 1);
                }
              }

              const callLabel =
                locale === 'zh'
                  ? `${s.toolCallCount} ${t.callsSuffix}`
                  : `${s.toolCallCount} ${s.toolCallCount === 1 ? 'call' : 'calls'}`;

              return (
                <tr key={`${s.provider}-${s.id}`} className="transition hover:bg-black/[0.025] dark:hover:bg-white/[0.025]">
                  <td className="max-w-xs py-3.5 pr-4 lg:max-w-md xl:max-w-2xl 2xl:max-w-4xl">
                    <div className="flex items-center gap-2">
                      {s.isActive && <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />}
                      <span className="truncate font-medium text-orca-primary" title={s.title}>
                        {s.title}
                      </span>
                    </div>
                    <div className="mt-1 truncate text-xs text-orca-muted">
                      {s.projectName} · {s.model} · {formatRelativeTime(s.updatedAt, locale)}
                    </div>
                  </td>

                  <td className="whitespace-nowrap py-3.5 px-3">
                    <span className={`rounded-md border px-2 py-0.5 text-xs ${provMeta.badgeClass}`}>
                      {provMeta.label}
                    </span>
                  </td>

                  <td className="py-3.5 px-3">
                    <div className="w-28 xl:w-36">
                      <div className="metric-num mb-1 flex justify-between text-xs text-orca-secondary">
                        <span>{fillPct}%</span>
                        <span className="text-orca-muted">{formatTokens(s.peakContextTokens)}</span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.1]">
                        <div
                          className={`h-full rounded-full ${
                            fillPct >= 85
                              ? 'bg-rose-500'
                              : fillPct >= 60
                                ? 'bg-amber-500'
                                : 'bg-sky-500'
                          }`}
                          style={{ width: `${Math.max(3, fillPct)}%` }}
                        />
                      </div>
                    </div>
                  </td>

                  <td className="metric-num whitespace-nowrap py-3.5 px-3 text-xs text-orca-primary">
                    <div>{formatTokens(s.totalTokens)}</div>
                    <div className="text-orca-muted">{callLabel}</div>
                  </td>

                  <td className="metric-num whitespace-nowrap py-3.5 px-3 text-xs">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={
                          s.estimatedCostUsd > budgetUsd
                            ? 'font-semibold text-rose-600 dark:text-rose-300'
                            : 'font-semibold text-orca-primary'
                        }
                      >
                        {formatUsd(s.estimatedCostUsd)}
                      </span>
                      {s.estimatedCostUsd > budgetUsd && (
                        <span className="rounded border border-rose-500/40 bg-rose-500/12 px-1 py-px text-[10px] text-rose-700 dark:text-rose-300">
                          {t.overBudget}
                        </span>
                      )}
                      {s.usageTruncated && (
                        <span className="rounded border border-amber-500/40 bg-amber-500/12 px-1 py-px text-[10px] text-amber-700 dark:text-amber-300">
                          {locale === 'zh' ? '部分截断' : 'Partial'}
                        </span>
                      )}
                    </div>
                    <div className="text-emerald-700 dark:text-emerald-400">-{formatUsd(s.cacheSavedUsd)}</div>
                  </td>

                  <td className="whitespace-nowrap py-3.5 pl-3">
                    {groupedRisks.size === 0 ? (
                      <span className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-xs text-emerald-700 dark:text-emerald-300">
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

      {totalPages > 1 && (
        <div className="mt-5 flex items-center justify-between border-t border-orca pt-4 text-xs text-orca-muted">
          <span className="metric-num">
            {locale === 'zh' ? `第 ${safePage} / ${totalPages} 页` : `Page ${safePage} of ${totalPages}`}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="orca-subtle inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-orca-primary disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              {t.prevPage}
            </button>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="orca-subtle inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-orca-primary disabled:opacity-40"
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
