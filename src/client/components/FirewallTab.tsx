import React, { useState } from 'react';
import { Check, Copy, Lock, Play, PlugZap, ShieldCheck, Unplug, Zap } from 'lucide-react';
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
    target: 'claude' | 'codex',
    action: 'install' | 'uninstall'
  ) => Promise<{ ok: boolean; error?: string }>;
}

/**
 * 防闯祸实时防火墙面板：左右等高对称布局、单行演练按钮、一键接入/断开钩子与双语时间线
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
  const [busyTarget, setBusyTarget] = useState<'claude' | 'codex' | null>(null);
  const [hookError, setHookError] = useState<string | null>(null);

  const copySnippet = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  };

  const toggleHook = async (target: 'claude' | 'codex', installed: boolean) => {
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

  const claudeInstalled = Boolean(hookSnippets.targets?.claude?.installed);
  const codexInstalled = Boolean(hookSnippets.targets?.codex?.installed);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 items-stretch gap-6 lg:grid-cols-2">
        {/* 左栏：守护护栏开关策略（底部带状态栏，与右栏等高对齐） */}
        <div className="flex flex-col justify-between rounded-2xl border border-white/10 bg-[#0f1624] p-6">
          <div>
            <div className="mb-5 flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-emerald-400" />
              <h2 className="text-base font-semibold text-white">{t.policyTitle}</h2>
            </div>

            <div className="space-y-3.5">
              <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-white/5 bg-slate-900/60 p-4">
                <div>
                  <div className="text-sm font-medium text-white">{t.loopBreaker}</div>
                  <div className="mt-1 text-xs text-slate-400">{t.loopBreakerDesc}</div>
                </div>
                <input
                  type="checkbox"
                  checked={policy.enableLoopBreaker}
                  onChange={(e) => void onUpdatePolicy({ enableLoopBreaker: e.target.checked })}
                  className="mt-1 h-4 w-4 accent-emerald-500"
                />
              </label>

              <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-white/5 bg-slate-900/60 p-4">
                <div>
                  <div className="text-sm font-medium text-white">{t.secretGuard}</div>
                  <div className="mt-1 text-xs text-slate-400">{t.secretGuardDesc}</div>
                </div>
                <input
                  type="checkbox"
                  checked={policy.blockSecretExfiltration}
                  onChange={(e) => void onUpdatePolicy({ blockSecretExfiltration: e.target.checked })}
                  className="mt-1 h-4 w-4 accent-emerald-500"
                />
              </label>

              <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-white/5 bg-slate-900/60 p-4">
                <div>
                  <div className="text-sm font-medium text-white">{t.cmdGuard}</div>
                  <div className="mt-1 text-xs text-slate-400">{t.cmdGuardDesc}</div>
                </div>
                <input
                  type="checkbox"
                  checked={policy.blockDangerousCommands}
                  onChange={(e) => void onUpdatePolicy({ blockDangerousCommands: e.target.checked })}
                  className="mt-1 h-4 w-4 accent-emerald-500"
                />
              </label>

              <div className="rounded-xl border border-white/5 bg-slate-900/60 p-4">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-medium text-slate-200">{t.budgetLabel}</span>
                  <span className="metric-num font-semibold text-emerald-300">
                    {formatUsd(policy.sessionBudgetUsd)}
                  </span>
                </div>
                <input
                  type="range"
                  min={5}
                  max={100}
                  step={5}
                  value={policy.sessionBudgetUsd}
                  onChange={(e) => void onUpdatePolicy({ sessionBudgetUsd: Number(e.target.value) })}
                  className="mt-2.5 h-1.5 w-full cursor-pointer accent-emerald-500"
                />
                <p className="mt-2 text-[11px] text-slate-500">{t.budgetDesc}</p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/5 bg-slate-900/60 p-4">
                <span className="text-sm font-medium text-slate-200">{t.modeLabel}</span>
                <select
                  value={policy.interceptMode}
                  onChange={(e) =>
                    void onUpdatePolicy({ interceptMode: e.target.value as 'ask' | 'block' })
                  }
                  className="rounded-lg border border-white/15 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 outline-none focus:border-emerald-400"
                >
                  <option value="ask">{t.modeAsk}</option>
                  <option value="block">{t.modeBlock}</option>
                </select>
              </div>
            </div>
          </div>

          <div className="mt-4 flex items-center gap-2 rounded-xl border border-emerald-500/20 bg-emerald-950/20 px-3.5 py-2.5 text-xs text-emerald-300/90">
            <Lock className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <span>{t.shieldFooter}</span>
          </div>
        </div>

        {/* 右栏：一键演练台 + 真实 AI 工具 Hook 接入 */}
        <div className="flex flex-col justify-between gap-6">
          <div className="rounded-2xl border border-amber-500/25 bg-gradient-to-br from-amber-950/30 to-[#0f1624] p-6">
            <div className="flex items-center gap-2">
              <Zap className="h-5 w-5 text-amber-400" />
              <h2 className="text-base font-semibold text-white">{t.simTitle}</h2>
            </div>
            <p className="mt-1.5 text-xs text-slate-300">{t.simDesc}</p>

            <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3">
              <button
                type="button"
                onClick={() => void onSimulate('loop')}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-amber-400/30 bg-amber-500/15 px-3 py-2 text-xs font-medium text-amber-200 transition hover:bg-amber-500/25"
              >
                <Play className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{t.simLoopBtn}</span>
              </button>
              <button
                type="button"
                onClick={() => void onSimulate('secret')}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-rose-400/30 bg-rose-500/15 px-3 py-2 text-xs font-medium text-rose-200 transition hover:bg-rose-500/25"
              >
                <Play className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{t.simSecretBtn}</span>
              </button>
              <button
                type="button"
                onClick={() => void onSimulate('command')}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-400/30 bg-red-500/15 px-3 py-2 text-xs font-medium text-red-200 transition hover:bg-red-500/25"
              >
                <Play className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{t.simCmdBtn}</span>
              </button>
            </div>
          </div>

          <div className="flex-1 rounded-2xl border border-white/10 bg-[#0f1624] p-6">
            <h2 className="text-base font-semibold text-white">{t.hookTitle}</h2>
            <p className="mt-1 text-xs text-slate-400">{t.hookDesc}</p>

            {hookError && (
              <div className="mt-2.5 rounded-xl border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-200">
                {hookError}
              </div>
            )}

            <div className="mt-3 space-y-3">
              <div className="rounded-xl border border-white/10 bg-slate-950 p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-slate-200">Claude Code (~/.claude/settings.json)</span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                        claudeInstalled
                          ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                          : 'border-white/10 bg-slate-900 text-slate-400'
                      }`}
                    >
                      {claudeInstalled ? t.connectedBadge : t.notConnectedBadge}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busyTarget === 'claude'}
                      onClick={() => void toggleHook('claude', claudeInstalled)}
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                        claudeInstalled
                          ? 'border border-white/15 bg-slate-900 text-slate-300 hover:bg-slate-800'
                          : 'bg-emerald-600 text-white hover:bg-emerald-500'
                      }`}
                    >
                      {claudeInstalled ? <Unplug className="h-3.5 w-3.5" /> : <PlugZap className="h-3.5 w-3.5" />}
                      {claudeInstalled ? t.disconnectBtn : t.connectBtn}
                    </button>
                    <button
                      type="button"
                      onClick={() => void copySnippet('claude', hookSnippets.claudeSettingsJson)}
                      className="inline-flex items-center gap-1 text-emerald-400 hover:text-emerald-300"
                    >
                      {copiedKey === 'claude' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedKey === 'claude' ? i18nRoot.copiedShort : i18nRoot.copyBtnShort}
                    </button>
                  </div>
                </div>
                <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-slate-300">
                  {hookSnippets.claudeSettingsJson}
                </pre>
              </div>

              <div className="rounded-xl border border-white/10 bg-slate-950 p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-slate-200">OpenAI Codex (~/.codex/hooks.json)</span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                        codexInstalled
                          ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                          : 'border-white/10 bg-slate-900 text-slate-400'
                      }`}
                    >
                      {codexInstalled ? t.connectedBadge : t.notConnectedBadge}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busyTarget === 'codex'}
                      onClick={() => void toggleHook('codex', codexInstalled)}
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                        codexInstalled
                          ? 'border border-white/15 bg-slate-900 text-slate-300 hover:bg-slate-800'
                          : 'bg-emerald-600 text-white hover:bg-emerald-500'
                      }`}
                    >
                      {codexInstalled ? <Unplug className="h-3.5 w-3.5" /> : <PlugZap className="h-3.5 w-3.5" />}
                      {codexInstalled ? t.disconnectBtn : t.connectBtn}
                    </button>
                    <button
                      type="button"
                      onClick={() => void copySnippet('codex', hookSnippets.codexHooksJson)}
                      className="inline-flex items-center gap-1 text-emerald-400 hover:text-emerald-300"
                    >
                      {copiedKey === 'codex' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedKey === 'codex' ? i18nRoot.copiedShort : i18nRoot.copyBtnShort}
                    </button>
                  </div>
                </div>
                <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-slate-300">
                  {hookSnippets.codexHooksJson}
                </pre>
                <p className="mt-2 text-[11px] text-amber-300/80">{t.codexTrustNote}</p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 下方：实时拦截队列 + 历史风险审计时间线 */}
      <div className="rounded-2xl border border-white/10 bg-[#0f1624] p-6">
        <h2 className="mb-4 text-base font-semibold text-white">{t.auditTitle}</h2>

        {interceptEvents.length === 0 && recentRisks.length === 0 ? (
          <div className="py-10 text-center text-sm text-slate-500">{t.cleanAudit}</div>
        ) : (
          <div className="space-y-3">
            {interceptEvents.map((ev) => {
              const catMeta = getRiskCategoryMeta(ev.category, locale);
              const provMeta = getProviderMeta(ev.provider);
              const reasonText = locale === 'en' ? ev.reasonEn || ev.reason : ev.reason;

              return (
                <div
                  key={ev.id}
                  className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-rose-500/30 bg-rose-950/20 p-4"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className={`rounded border px-2 py-0.5 font-medium ${provMeta.badgeClass}`}>
                        {provMeta.label}
                      </span>
                      <span className={`rounded border px-2 py-0.5 font-medium ${catMeta.badgeClass}`}>
                        {catMeta.label}
                      </span>
                      <span className="text-slate-400">{formatRelativeTime(ev.timestamp, locale)}</span>
                    </div>
                    <div className="text-sm font-medium text-white">{reasonText}</div>
                    <code className="block break-all rounded bg-slate-950/80 px-2.5 py-1 text-xs text-rose-200">
                      {ev.redactedPayload}
                    </code>
                  </div>

                  {ev.status === 'pending' ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <span className="animate-pulse rounded-lg bg-amber-500/20 px-2.5 py-1 text-xs font-medium text-amber-300">
                        {t.statusPending}
                      </span>
                      <button
                        type="button"
                        onClick={() => void onResolveEvent(ev.id, 'approve')}
                        className="rounded-lg border border-white/15 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:bg-slate-700"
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
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'bg-slate-700 text-slate-300'
                      }`}
                    >
                      {ev.status === 'blocked' ? t.statusBlocked : t.statusApproved}
                    </span>
                  )}
                </div>
              );
            })}

            {recentRisks.slice(0, 20).map((risk) => {
              const catMeta = getRiskCategoryMeta(risk.category, locale);
              const provMeta = getProviderMeta(risk.provider);
              const summaryText = locale === 'en' ? risk.summaryEn || risk.summary : risk.summary;

              return (
                <div
                  key={risk.id}
                  className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-white/5 bg-slate-900/50 p-4"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className={`rounded border px-2 py-0.5 ${provMeta.badgeClass}`}>
                        {provMeta.label}
                      </span>
                      <span className={`rounded border px-2 py-0.5 ${catMeta.badgeClass}`}>
                        {catMeta.label}
                      </span>
                      <span className="font-medium text-slate-300">{risk.projectName}</span>
                      <span className="text-slate-500">{formatRelativeTime(risk.timestamp, locale)}</span>
                    </div>
                    <div className="text-sm text-slate-200">{summaryText}</div>
                    <code className="block break-all rounded bg-slate-950/70 px-2.5 py-1 text-xs text-slate-400">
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
