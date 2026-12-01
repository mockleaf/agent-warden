import React, { useMemo, useState } from 'react';
import { CheckCircle2, Cpu, FolderSearch, Search, Sliders, Sparkles } from 'lucide-react';
import { AGENT_CATALOG, AgentCatalogItem, ALL_AGENT_IDS } from '../../shared/agentCatalog';
import { AgentProvider, DashboardSnapshot, FirewallPolicy, ProviderStatusItem } from '../../shared/types';
import { I18N, Locale } from '../../shared/i18n';
import { formatTokens, formatUsd, getProviderMeta } from '../utils/formatters';

interface ProvidersTabProps {
  snapshot: DashboardSnapshot;
  locale: Locale;
  onUpdatePolicy: (patch: Partial<FirewallPolicy>) => Promise<void>;
}

interface VendorGroup {
  vendorKey: string;
  vendorLabel: string;
  items: Array<{ meta: AgentCatalogItem; status: ProviderStatusItem }>;
}

/**
 * Orca 同款“厂商与工具”管理面板：支持按厂商整组开关、按单工具开关、本机安装自动探测与搜索过滤
 */
export const ProvidersTab: React.FC<ProvidersTabProps> = ({ snapshot, locale, onUpdatePolicy }) => {
  const t = I18N[locale].providerSettings;
  const [query, setQuery] = useState('');

  const disabledSet = useMemo(
    () => new Set<AgentProvider>(snapshot.policy.disabledProviders ?? []),
    [snapshot.policy.disabledProviders]
  );

  const statusMap = useMemo(() => {
    const map = new Map<AgentProvider, ProviderStatusItem>();
    for (const s of snapshot.providerStatuses ?? []) {
      map.set(s.id, s);
    }
    for (const item of AGENT_CATALOG) {
      if (!map.has(item.id)) {
        const pb = snapshot.providerBreakdown[item.id] ?? { sessions: 0, tokens: 0, costUsd: 0, savedUsd: 0 };
        map.set(item.id, {
          id: item.id,
          enabled: !disabledSet.has(item.id),
          detectedOnDisk: pb.sessions > 0,
          sessions: pb.sessions,
          tokens: pb.tokens,
          costUsd: pb.costUsd,
          savedUsd: pb.savedUsd,
          hookSupported: Boolean(item.hookDisplayPath),
          hookInstalled: false,
        });
      }
    }
    return map;
  }, [snapshot.providerStatuses, snapshot.providerBreakdown, disabledSet]);

  const enabledCount = ALL_AGENT_IDS.filter((id) => !disabledSet.has(id)).length;
  const detectedCount = Array.from(statusMap.values()).filter((s) => s.detectedOnDisk).length;

  const vendorGroups = useMemo<VendorGroup[]>(() => {
    const q = query.trim().toLowerCase();
    const grouped = new Map<string, VendorGroup>();

    for (const meta of AGENT_CATALOG) {
      const status = statusMap.get(meta.id)!;
      const vendorLabel = locale === 'zh' ? meta.vendorZh : meta.vendor;
      if (
        q &&
        !meta.label.toLowerCase().includes(q) &&
        !meta.vendor.toLowerCase().includes(q) &&
        !meta.vendorZh.toLowerCase().includes(q) &&
        !meta.storageHint.toLowerCase().includes(q)
      ) {
        continue;
      }

      const existing = grouped.get(meta.vendor);
      if (existing) {
        existing.items.push({ meta, status });
      } else {
        grouped.set(meta.vendor, {
          vendorKey: meta.vendor,
          vendorLabel,
          items: [{ meta, status }],
        });
      }
    }
    return Array.from(grouped.values());
  }, [query, statusMap, locale]);

  const toggleSingleProvider = (id: AgentProvider, nextEnabled: boolean) => {
    const nextDisabled = new Set(disabledSet);
    if (nextEnabled) {
      nextDisabled.delete(id);
    } else {
      nextDisabled.add(id);
    }
    void onUpdatePolicy({ disabledProviders: Array.from(nextDisabled) });
  };

  const toggleVendorGroup = (ids: AgentProvider[], enableAllInVendor: boolean) => {
    const nextDisabled = new Set(disabledSet);
    for (const id of ids) {
      if (enableAllInVendor) {
        nextDisabled.delete(id);
      } else {
        nextDisabled.add(id);
      }
    }
    void onUpdatePolicy({ disabledProviders: Array.from(nextDisabled) });
  };

  const handleEnableAll = () => {
    void onUpdatePolicy({ disabledProviders: [] });
  };

  const handleEnableDetectedOnly = () => {
    const toDisable = ALL_AGENT_IDS.filter((id) => !statusMap.get(id)?.detectedOnDisk);
    // 若当前电脑尚未检测到任何工具目录，保留全部开启避免误关空面板
    if (toDisable.length === ALL_AGENT_IDS.length) {
      return;
    }
    void onUpdatePolicy({ disabledProviders: toDisable });
  };

  return (
    <div className="space-y-6">
      {/* 顶部控制条与统计概览 */}
      <div className="orca-card rounded-2xl p-6 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <Sliders className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
              <h2 className="text-lg font-semibold text-orca-primary">{t.title}</h2>
            </div>
            <p className="mt-1 text-xs text-orca-muted">{t.subtitle}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <span className="metric-num orca-subtle rounded-xl px-3 py-1.5 text-xs font-medium text-orca-secondary">
              {t.enabledCountPrefix} {enabledCount} / {ALL_AGENT_IDS.length} · {t.detectedCountPrefix} {detectedCount}
            </span>
            <button
              type="button"
              onClick={handleEnableDetectedOnly}
              className="orca-subtle inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium text-orca-primary transition hover:opacity-85"
            >
              <Sparkles className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              {t.enableDetectedBtn}
            </button>
            <button
              type="button"
              onClick={handleEnableAll}
              className="rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500"
            >
              {t.enableAllBtn}
            </button>
          </div>
        </div>

        <div className="relative mt-4">
          <Search className="pointer-events-none absolute left-3.5 top-2.5 h-4 w-4 text-orca-muted" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t.searchPlaceholder}
            className="orca-input w-full rounded-xl py-2 pl-10 pr-4 text-sm outline-none focus:border-emerald-500"
          />
        </div>
      </div>

      {/* 按厂商分组的全屏自适应工具矩阵 */}
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
        {vendorGroups.map((group) => {
          const groupIds = group.items.map((x) => x.meta.id);
          const allGroupEnabled = group.items.every((x) => !disabledSet.has(x.meta.id));

          return (
            <div key={group.vendorKey} className="orca-card flex flex-col justify-between rounded-2xl p-5 shadow-xs">
              <div>
                <div className="mb-3.5 flex items-center justify-between gap-2 border-b border-orca pb-3">
                  <div className="flex items-center gap-2">
                    <Cpu className="h-4 w-4 text-orca-muted" />
                    <span className="text-sm font-semibold text-orca-primary">{group.vendorLabel}</span>
                  </div>
                  {group.items.length > 1 && (
                    <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-orca-muted">
                      <span>{t.vendorToggleAll}</span>
                      <input
                        type="checkbox"
                        checked={allGroupEnabled}
                        onChange={(e) => toggleVendorGroup(groupIds, e.target.checked)}
                        className="h-3.5 w-3.5 accent-emerald-600"
                      />
                    </label>
                  )}
                </div>

                <div className="space-y-3">
                  {group.items.map(({ meta, status }) => {
                    const enabled = !disabledSet.has(meta.id);
                    const badge = getProviderMeta(meta.id);

                    return (
                      <div
                        key={meta.id}
                        className={`orca-subtle rounded-xl p-3.5 transition ${enabled ? '' : 'opacity-55'}`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className={`rounded-md border px-2 py-0.5 text-xs font-medium ${badge.badgeClass}`}>
                                {meta.label}
                              </span>
                              {status.detectedOnDisk ? (
                                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                  <CheckCircle2 className="h-2.5 w-2.5" />
                                  {t.detectedBadge}
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 rounded-full border border-orca px-2 py-0.5 text-[10px] text-orca-muted">
                                  <FolderSearch className="h-2.5 w-2.5" />
                                  {t.notDetectedBadge}
                                </span>
                              )}
                              {status.hookSupported && (
                                <span className="rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                                  {t.hookReadyBadge}
                                </span>
                              )}
                            </div>

                            <div className="mt-2 truncate font-mono text-[11px] text-orca-muted">
                              {meta.storageHint}
                            </div>

                            {status.sessions > 0 && (
                              <div className="metric-num mt-2 flex items-center justify-between text-xs">
                                <span className="text-orca-secondary">
                                  {status.sessions} {locale === 'zh' ? '会话' : 'sess'} · {formatTokens(status.tokens)} tok
                                </span>
                                <span className="font-semibold text-orca-primary">{formatUsd(status.costUsd)}</span>
                              </div>
                            )}
                          </div>

                          <input
                            type="checkbox"
                            checked={enabled}
                            onChange={(e) => toggleSingleProvider(meta.id, e.target.checked)}
                            aria-label={meta.label}
                            className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-emerald-600"
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
