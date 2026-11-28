import React, { useEffect, useState } from 'react';
import { Clock, ShieldAlert } from 'lucide-react';
import { InterceptEvent } from '../../shared/types';
import { I18N, Locale } from '../../shared/i18n';
import { getProviderMeta, getRiskCategoryMeta } from '../utils/formatters';

interface UrgentInterceptModalProps {
  pendingEvent: InterceptEvent | undefined;
  locale: Locale;
  onResolve: (eventId: string, action: 'approve' | 'block') => Promise<void>;
}

const TOTAL_WAIT_MS = 15_000;

/**
 * 紧急拦截审批全局弹窗：带 15 秒实时递减读秒条、键盘无障碍语义与双语风险说明
 */
export const UrgentInterceptModal: React.FC<UrgentInterceptModalProps> = ({
  pendingEvent,
  locale,
  onResolve,
}) => {
  const [remainingMs, setRemainingMs] = useState(TOTAL_WAIT_MS);

  useEffect(() => {
    if (!pendingEvent) return;
    const startMs = new Date(pendingEvent.timestamp).getTime();

    const updateTimer = () => {
      const elapsed = Math.max(0, Date.now() - startMs);
      setRemainingMs(Math.max(0, TOTAL_WAIT_MS - elapsed));
    };

    updateTimer();
    const timer = setInterval(updateTimer, 100);
    return () => clearInterval(timer);
  }, [pendingEvent]);

  if (!pendingEvent) return null;

  const t = I18N[locale];
  const provMeta = getProviderMeta(pendingEvent.provider);
  const catMeta = getRiskCategoryMeta(pendingEvent.category, locale);
  const reasonText = locale === 'en' ? pendingEvent.reasonEn || pendingEvent.reason : pendingEvent.reason;
  const remainingSec = (remainingMs / 1000).toFixed(1);
  const progressPct = Math.max(0, Math.min(100, (remainingMs / TOTAL_WAIT_MS) * 100));

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="warden-intercept-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-xl overflow-hidden rounded-2xl border border-rose-500/50 bg-[#121826] shadow-2xl">
        {/* 顶部实时递减读秒进度条 */}
        <div className="h-1.5 w-full bg-slate-900">
          <div
            className="h-full bg-gradient-to-r from-amber-400 to-rose-500 transition-all duration-100"
            style={{ width: `${progressPct}%` }}
          />
        </div>

        <div className="p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3 text-rose-400">
              <ShieldAlert className="h-6 w-6 shrink-0" />
              <h3 id="warden-intercept-title" className="text-lg font-bold text-white">
                {t.modal.urgentTitle}
              </h3>
            </div>
            <span className="metric-num inline-flex items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/15 px-3 py-1 text-xs font-semibold text-rose-200">
              <Clock className="h-3.5 w-3.5 text-rose-400" />
              {remainingSec}
              {t.modal.countdownSuffix}
            </span>
          </div>

          <p className="mt-2 text-xs text-slate-300">{t.modal.urgentDesc}</p>

          <div className="mt-4 space-y-2 rounded-xl border border-white/10 bg-slate-950 p-4">
            <div className="flex items-center gap-2 text-xs">
              <span className={`rounded border px-2 py-0.5 ${provMeta.badgeClass}`}>{provMeta.label}</span>
              <span className={`rounded border px-2 py-0.5 ${catMeta.badgeClass}`}>{catMeta.label}</span>
              <span className="text-slate-400">Tool: {pendingEvent.toolName}</span>
            </div>
            <div className="text-sm font-medium text-rose-200">{reasonText}</div>
            <code className="block overflow-x-auto break-all rounded bg-slate-900 p-2.5 text-xs text-slate-200">
              {pendingEvent.redactedPayload}
            </code>
          </div>

          <div className="mt-6 flex justify-end gap-3">
            <button
              type="button"
              onClick={() => void onResolve(pendingEvent.id, 'approve')}
              className="rounded-xl border border-white/15 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              {t.firewall.approveBtn}
            </button>
            <button
              type="button"
              onClick={() => void onResolve(pendingEvent.id, 'block')}
              className="rounded-xl bg-rose-600 px-5 py-2 text-xs font-semibold text-white shadow-lg hover:bg-rose-500"
            >
              {t.firewall.blockBtn}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
