import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Lock, Play, PlugZap, ShieldCheck, Unplug, Zap } from 'lucide-react';
import { getAgentCatalogItem, HOOK_SUPPORTED_PROVIDERS, HookSupportedProvider } from '../../shared/agentCatalog';
import { DashboardSnapshot, FirewallPolicy } from '../../shared/types';
import { I18N, Locale } from '../../shared/i18n';
import { formatRelativeTime, formatUsd, getProviderMeta, getRiskCategoryMeta } from '../utils/formatters';

interface FirewallTabProps {
  snapshot: DashboardSnapshot;
  locale: Locale;
  onUpdatePolicy: (patch: Partial<FirewallPolicy>) => Promise<void>;
  onSimulate: (scenario: 'loop' | 'secret' | 'command') => Promise<void>;
  onResolveEvent: (eventId: string, action: 'approve' | 'block') => Promise<void>;
  onManageHook: (
    target: HookSupportedProvider,
    action: 'install' | 'uninstall'
  ) => Promise<{ ok: boolean; error?: string }>;
}

/**
 * 防闯祸实时防火墙面板：适配 Orca 浅/深双主题、全屏铺开网格与多客户端一键挂载钩子
 */
export const FirewallTab: React.FC<FirewallTabProps> = ({
  snapshot,
  locale,
  onUpdatePolicy,
  onSimulate,
  onResolveEvent,
  onManageHook,
}) => {
  const i18nRoot = I18N[locale];
  const t = i18nRoot.firewall;
  const { policy, interceptEvents, recentRisks, hookSnippets } = snapshot;
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [busyTarget, setBusyTarget] = useState<HookSupportedProvider | null>(null);
  const [hookError, setHookError] = useState<string | null>(null);
  const [draftBudget, setDraftBudget] = useState<number>(policy.sessionBudgetUsd);
  const budgetDebounceRef = useRef<number | null>(null);

  useEffect(() => {
    setDraftBudget(policy.sessionBudgetUsd);
  }, [policy.sessionBudgetUsd]);

  useEffect(() => {
    return () => {
      if (budgetDebounceRef.current !== null) {
        window.clearTimeout(budgetDebounceRef.current);
      }
    };
  }, []);

  const handleBudgetSliderChange = (nextVal: number) => {
    setDraftBudget(nextVal);
    if (budgetDebounceRef.current !== null) {
      window.clearTimeout(budgetDebounceRef.current);
    }
    budgetDebounceRef.current = window.setTimeout(() => {
      budgetDebounceRef.current = null;
      void onUpdatePolicy({ sessionBudgetUsd: nextVal });
    }, 150);
  };

  // 过滤已在上方实时拦截队列展示过的同会话同类别风险记录，消除同一操作上下重复展示
  const dedupedRecentRisks = useMemo(() => {
    if (interceptEvents.length === 0) return recentRisks.slice(0, 20);
    return recentRisks
      .filter((r) => {
        const rMs = new Date(r.timestamp).getTime();
        return !interceptEvents.some((ev) => {
          if (ev.provider !== r.provider || ev.sessionId !== r.sessionId || ev.category !== r.category) return false;
          const evMs = new Date(ev.timestamp).getTime();
          return !Number.isNaN(rMs) && !Number.isNaN(evMs) && Math.abs(evMs - rMs) <= 60_000;
        });
      })
      .slice(0, 20);
  }, [interceptEvents, recentRisks]);

  const disabledSet = new Set(policy.disabledProviders ?? []);
  const visibleHookProviders = HOOK_SUPPORTED_PROVIDERS.filter((id) => !disabledSet.has(id));

  const copySnippet = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  };

  const toggleHook = async (target: HookSupportedProvider, installed: boolean) => {
    setBusyTarget(target);
    setHookError(null);
    try {
      const res = await onManageHook(target, installed ? 'uninstall' : 'install');
      if (!res.ok && res.error) {
        setHookError(res.error);
      }
    } finally {
      setBusyTarget(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 items-stretch gap-6 lg:grid-cols-12">
        {/* 左栏：守护护栏开关策略 */}
        <div className="orca-card flex flex-col justify-between rounded-2xl p-6 shadow-xs lg:col-span-6">
          <div>
            <div className="mb-5 flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
              <h2 className="text-base font-semibold text-orca-primary">{t.policyTitle}</h2>
            </div>

            <div className="space-y-3.5">
              <label className="orca-subtle flex cursor-pointer items-start justify-between gap-4 rounded-xl p-4">
                <div>
                  <div className="text-sm font-medium text-orca-primary">{t.loopBreaker}</div>
                  <div className="mt-1 text-xs text-orca-muted">{t.loopBreakerDesc}</div>
                </div>
                <input
                  type="checkbox"
                  checked={policy.enableLoopBreaker}
                  onChange={(e) => void onUpdatePolicy({ enableLoopBreaker: e.target.checked })}
                  className="mt-1 h-4 w-4 accent-emerald-600"
                />
              </label>

              <label className="orca-subtle flex cursor-pointer items-start justify-between gap-4 rounded-xl p-4">
                <div>
                  <div className="text-sm font-medium text-orca-primary">{t.secretGuard}</div>
                  <div className="mt-1 text-xs text-orca-muted">{t.secretGuardDesc}</div>
                </div>
                <input
                  type="checkbox"
                  checked={policy.blockSecretExfiltration}
                  onChange={(e) => void onUpdatePolicy({ blockSecretExfiltration: e.target.checked })}
                  className="mt-1 h-4 w-4 accent-emerald-600"
                />
              </label>

              <label className="orca-subtle flex cursor-pointer items-start justify-between gap-4 rounded-xl p-4">
                <div>
                  <div className="text-sm font-medium text-orca-primary">{t.cmdGuard}</div>
                  <div className="mt-1 text-xs text-orca-muted">{t.cmdGuardDesc}</div>
                </div>
                <input
                  type="checkbox"
                  checked={policy.blockDangerousCommands}
                  onChange={(e) => void onUpdatePolicy({ blockDangerousCommands: e.target.checked })}
                  className="mt-1 h-4 w-4 accent-emerald-600"
                />
              </label>

              <div className="orca-subtle rounded-xl p-4">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-medium text-orca-primary">{t.budgetLabel}</span>
                  <span className="metric-num font-semibold text-emerald-700 dark:text-emerald-300">
                    {formatUsd(draftBudget)}
                  </span>
                </div>
                <input
                  type="range"
                  min={5}
                  max={100}
                  step={5}
                  value={Math.min(100, Math.max(5, draftBudget))}
                  onChange={(e) => handleBudgetSliderChange(Number(e.target.value))}
                  className="mt-2.5 h-1.5 w-full cursor-pointer accent-emerald-600"
                />
                <p className="mt-2 text-[11px] text-orca-muted">{t.budgetDesc}</p>
              </div>

              <div className="orca-subtle flex flex-wrap items-center justify-between gap-3 rounded-xl p-4">
                <span className="text-sm font-medium text-orca-primary">{t.modeLabel}</span>
                <select
                  value={policy.interceptMode}
                  onChange={(e) => void onUpdatePolicy({ interceptMode: e.target.value as 'ask' | 'block' })}
                  className="orca-input rounded-lg px-3 py-1.5 text-xs outline-none focus:border-emerald-500"
                >
                  <option value="ask">{t.modeAsk}</option>
                  <option value="block">{t.modeBlock}</option>
                </select>
              </div>
            </div>
          </div>

          <div className="mt-4 flex items-center gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-3.5 py-2.5 text-xs text-emerald-800 dark:text-emerald-300">
            <Lock className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span>{t.shieldFooter}</span>
          </div>
        </div>

        {/* 右栏：一键演练台 + 多客户端一键接入 */}
        <div className="flex flex-col justify-between gap-6 lg:col-span-6">
          <div className="rounded-2xl border border-amber-500/30 bg-amber-500/[0.06] p-6 shadow-xs dark:bg-amber-500/[0.08]">
            <div className="flex items-center gap-2">
              <Zap className="h-5 w-5 text-amber-600 dark:text-amber-400" />
              <h2 className="text-base font-semibold text-orca-primary">{t.simTitle}</h2>
            </div>
            <p className="mt-1.5 text-xs text-orca-secondary">{t.simDesc}</p>

            <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <button
                type="button"
                onClick={() => void onSimulate('loop')}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-amber-500/35 bg-amber-500/12 px-3 py-2 text-xs font-medium text-amber-800 transition hover:bg-amber-500/20 dark:text-amber-200"
              >
                <Play className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{t.simLoopBtn}</span>
              </button>
              <button
                type="button"
                onClick={() => void onSimulate('secret')}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-xs font-medium text-rose-800 transition hover:bg-rose-500/20 dark:text-rose-200"
              >
                <Play className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{t.simSecretBtn}</span>
              </button>
              <button
                type="button"
                onClick={() => void onSimulate('command')}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-500/35 bg-red-500/12 px-3 py-2 text-xs font-medium text-red-800 transition hover:bg-red-500/20 dark:text-red-200"
              >
                <Play className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{t.simCmdBtn}</span>
              </button>
            </div>
          </div>

          <div className="orca-card flex-1 rounded-2xl p-6 shadow-xs">
            <h2 className="text-base font-semibold text-orca-primary">{t.hookTitle}</h2>
            <p className="mt-1 text-xs text-orca-muted">{t.hookDesc}</p>

            {hookError && (
              <div className="mt-2.5 rounded-xl border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-xs text-rose-800 dark:text-rose-200">
                {hookError}
              </div>
            )}

            <div className="mt-3.5 grid grid-cols-1 gap-2.5 xl:grid-cols-2">
              {visibleHookProviders.map((targetId) => {
                const meta = getAgentCatalogItem(targetId);
                const status = hookSnippets.targets?.[targetId];
                const installed = Boolean(status?.installed);

                return (
                  <div key={targetId} className="orca-subtle flex items-center justify-between gap-3 rounded-xl p-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-orca-primary">{meta.label}</span>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                            installed
                              ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : 'border-orca text-orca-muted'
                          }`}
                        >
                          {installed ? t.connectedBadge : t.notConnectedBadge}
                        </span>
                      </div>
                      <div className="mt-1 truncate font-mono text-[11px] text-orca-muted">
                        {meta.hookDisplayPath}
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={busyTarget === targetId}
                      onClick={() => void toggleHook(targetId, installed)}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                        installed
                          ? 'orca-card text-orca-secondary hover:opacity-80'
                          : 'bg-emerald-600 text-white hover:bg-emerald-500'
                      }`}
                    >
                      {installed ? <Unplug className="h-3.5 w-3.5" /> : <PlugZap className="h-3.5 w-3.5" />}
                      {installed ? t.disconnectBtn : t.connectBtn}
                    </button>
                  </div>
                );
              })}
            </div>

            <p className="mt-3 text-[11px] text-amber-700 dark:text-amber-300/85">{t.codexTrustNote}</p>

            {/* 折叠手动配置预览，保持界面清爽同时方便高阶用户查阅 */}
            <details className="mt-3">
              <summary className="cursor-pointer text-xs font-medium text-orca-muted hover:text-orca-primary">
                {t.showJsonLabel}
              </summary>
              <div className="mt-2.5 grid grid-cols-1 gap-2.5 xl:grid-cols-2">
                <div className="orca-code rounded-xl p-3">
                  <div className="mb-1.5 flex items-center justify-between text-xs text-orca-muted">
                    <span>Claude / CodeBuddy / Qoder / Qwen</span>
                    <button
                      type="button"
                      onClick={() => void copySnippet('claude', hookSnippets.claudeSettingsJson)}
                      className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400"
                    >
                      {copiedKey === 'claude' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedKey === 'claude' ? i18nRoot.copiedShort : i18nRoot.copyBtnShort}
                    </button>
                  </div>
                  <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-orca-secondary">
                    {hookSnippets.claudeSettingsJson}
                  </pre>
                </div>

                <div className="orca-code rounded-xl p-3">
                  <div className="mb-1.5 flex items-center justify-between text-xs text-orca-muted">
                    <span>OpenAI Codex (~/.codex/hooks.json)</span>
                    <button
                      type="button"
                      onClick={() => void copySnippet('codex', hookSnippets.codexHooksJson)}
                      className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400"
                    >
                      {copiedKey === 'codex' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedKey === 'codex' ? i18nRoot.copiedShort : i18nRoot.copyBtnShort}
                    </button>
                  </div>
                  <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-orca-secondary">
                    {hookSnippets.codexHooksJson}
                  </pre>
                </div>
              </div>
            </details>
          </div>
        </div>
      </div>

      {/* 下方：实时拦截队列 + 历史风险审计时间线 */}
      <div className="orca-card rounded-2xl p-6 shadow-xs">
        <h2 className="mb-4 text-base font-semibold text-orca-primary">{t.auditTitle}</h2>

        {interceptEvents.length === 0 && dedupedRecentRisks.length === 0 ? (
          <div className="py-10 text-center text-sm text-orca-muted">{t.cleanAudit}</div>
        ) : (
          <div className="space-y-3">
            {interceptEvents.map((ev) => {
              const catMeta = getRiskCategoryMeta(ev.category, locale);
              const provMeta = getProviderMeta(ev.provider);
              const reasonText = locale === 'en' ? ev.reasonEn || ev.reason : ev.reason;

              return (
                <div
                  key={ev.id}
                  className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-rose-500/30 bg-rose-500/[0.06] p-4 dark:bg-rose-950/20"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className={`rounded border px-2 py-0.5 font-medium ${provMeta.badgeClass}`}>
                        {provMeta.label}
                      </span>
                      <span className={`rounded border px-2 py-0.5 font-medium ${catMeta.badgeClass}`}>
                        {catMeta.label}
                      </span>
                      <span className="text-orca-muted">{formatRelativeTime(ev.timestamp, locale)}</span>
                    </div>
                    <div className="text-sm font-medium text-orca-primary">{reasonText}</div>
                    <code className="orca-code block break-all rounded px-2.5 py-1 text-xs text-rose-700 dark:text-rose-200">
                      {ev.redactedPayload}
                    </code>
                  </div>

                  {ev.status === 'pending' ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <span className="animate-pulse rounded-lg bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-700 dark:text-amber-300">
                        {t.statusPending}
                      </span>
                      <button
                        type="button"
                        onClick={() => void onResolveEvent(ev.id, 'approve')}
                        className="orca-card rounded-lg px-2.5 py-1 text-xs font-medium text-orca-primary transition hover:opacity-80"
                      >
                        {t.approveBtn}
                      </button>
                      <button
                        type="button"
                        onClick={() => void onResolveEvent(ev.id, 'block')}
                        className="rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-semibold text-white transition hover:bg-rose-500"
                      >
                        {t.blockBtn}
                      </button>
                    </div>
                  ) : (
                    <span
                      className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-medium ${
                        ev.status === 'blocked'
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'orca-subtle text-orca-secondary'
                      }`}
                    >
                      {ev.status === 'blocked' ? t.statusBlocked : t.statusApproved}
                    </span>
                  )}
                </div>
              );
            })}

            {dedupedRecentRisks.map((risk) => {
              const catMeta = getRiskCategoryMeta(risk.category, locale);
              const provMeta = getProviderMeta(risk.provider);
              const summaryText = locale === 'en' ? risk.summaryEn || risk.summary : risk.summary;

              return (
                <div
                  key={risk.id}
                  className="orca-subtle flex flex-wrap items-center justify-between gap-4 rounded-xl p-4"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className={`rounded border px-2 py-0.5 ${provMeta.badgeClass}`}>
                        {provMeta.label}
                      </span>
                      <span className={`rounded border px-2 py-0.5 ${catMeta.badgeClass}`}>
                        {catMeta.label}
                      </span>
                      <span className="font-medium text-orca-secondary">{risk.projectName}</span>
                      <span className="text-orca-muted">{formatRelativeTime(risk.timestamp, locale)}</span>
                    </div>
                    <div className="text-sm text-orca-primary">{summaryText}</div>
                    <code className="orca-code block break-all rounded px-2.5 py-1 text-xs text-orca-muted">
                      {risk.redactedTarget}
                    </code>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
