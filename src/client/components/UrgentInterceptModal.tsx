import React, { useEffect, useState } from 'react';
import { Clock, ShieldAlert } from 'lucide-react';
import { InterceptEvent } from '../../shared/types';
import { I18N, Locale } from '../../shared/i18n';
import { getProviderMeta, getRiskCategoryMeta } from '../utils/formatters';

interface UrgentInterceptModalProps {
  pendingEvent: InterceptEvent | undefined;
  pendingCount?: number;
  locale: Locale;
  onResolve: (eventId: string, action: 'approve' | 'block') => Promise<void>;
}

const TOTAL_WAIT_MS = 15_000;

function computeRemainingMs(timestampIso: string | undefined): number {
  if (!timestampIso) return TOTAL_WAIT_MS;
  const startMs = new Date(timestampIso).getTime();
  if (Number.isNaN(startMs)) return TOTAL_WAIT_MS;
  return Math.max(0, TOTAL_WAIT_MS - Math.max(0, Date.now() - startMs));
}

/**
 * 紧急拦截审批全局弹窗：按先进先出（FIFO）锁定当前最早待决事件，防止点击瞬间被后到达事件顶替
 */
export const UrgentInterceptModal: React.FC<UrgentInterceptModalProps> = ({
  pendingEvent,
  pendingCount = 0,
  locale,
  onResolve,
}) => {
  const activeId = pendingEvent?.id;
  const activeTs = pendingEvent?.timestamp;
  const [remainingMs, setRemainingMs] = useState<number>(() => computeRemainingMs(activeTs));
  const [submittingId, setSubmittingId] = useState<string | null>(null);

  useEffect(() => {
    if (!activeId || !activeTs) {
      setRemainingMs(TOTAL_WAIT_MS);
      return;
    }
    setRemainingMs(computeRemainingMs(activeTs));
    const timer = setInterval(() => {
      setRemainingMs(computeRemainingMs(activeTs));
    }, 100);
    return () => clearInterval(timer);
  }, [activeId, activeTs]);

  if (!pendingEvent) return null;

  const t = I18N[locale];
  const provMeta = getProviderMeta(pendingEvent.provider);
  const catMeta = getRiskCategoryMeta(pendingEvent.category, locale);
  const reasonText = locale === 'en' ? pendingEvent.reasonEn || pendingEvent.reason : pendingEvent.reason;
  const remainingSec = (remainingMs / 1000).toFixed(1);
  const progressPct = Math.max(0, Math.min(100, (remainingMs / TOTAL_WAIT_MS) * 100));
  const isSubmitting = submittingId === pendingEvent.id;

  const handleDecision = async (targetId: string, action: 'approve' | 'block') => {
    if (submittingId === targetId) return;
    setSubmittingId(targetId);
    try {
      await onResolve(targetId, action);
    } finally {
      setSubmittingId((prev) => (prev === targetId ? null : prev));
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="warden-intercept-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
    >
      <div className="orca-card w-full max-w-xl overflow-hidden rounded-2xl border-rose-500/50 shadow-2xl">
        <div className="h-1.5 w-full bg-black/[0.08] dark:bg-white/[0.08]">
          <div
            className="h-full bg-gradient-to-r from-amber-500 to-rose-500 transition-all duration-100"
            style={{ width: `${progressPct}%` }}
          />
        </div>

        <div className="p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3 text-rose-600 dark:text-rose-400">
              <ShieldAlert className="h-6 w-6 shrink-0" />
              <h3 id="warden-intercept-title" className="text-lg font-bold text-orca-primary">
                {t.modal.urgentTitle}
              </h3>
              {pendingCount > 1 && (
                <span className="rounded-full border border-amber-500/35 bg-amber-500/12 px-2.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                  {locale === 'en' ? `1 / ${pendingCount} queued` : `队列 1 / ${pendingCount}`}
                </span>
              )}
            </div>
            <span className="metric-num inline-flex items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/12 px-3 py-1 text-xs font-semibold text-rose-700 dark:text-rose-200">
              <Clock className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
              {remainingSec}
              {t.modal.countdownSuffix}
            </span>
          </div>

          <p className="mt-2 text-xs text-orca-secondary">{t.modal.urgentDesc}</p>

          <div className="orca-subtle mt-4 space-y-2 rounded-xl p-4">
            <div className="flex items-center gap-2 text-xs">
              <span className={`rounded border px-2 py-0.5 ${provMeta.badgeClass}`}>{provMeta.label}</span>
              <span className={`rounded border px-2 py-0.5 ${catMeta.badgeClass}`}>{catMeta.label}</span>
              <span className="text-orca-muted">Tool: {pendingEvent.toolName}</span>
            </div>
            <div className="text-sm font-medium text-rose-700 dark:text-rose-200">{reasonText}</div>
            <code className="orca-code block overflow-x-auto break-all rounded p-2.5 text-xs text-orca-primary">
              {pendingEvent.redactedPayload}
            </code>
          </div>

          <div className="mt-6 flex justify-end gap-3">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => void handleDecision(pendingEvent.id, 'approve')}
              className="orca-subtle rounded-xl px-4 py-2 text-xs font-medium text-orca-primary hover:opacity-80 disabled:opacity-50"
            >
              {t.firewall.approveBtn}
            </button>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => void handleDecision(pendingEvent.id, 'block')}
              className="rounded-xl bg-rose-600 px-5 py-2 text-xs font-semibold text-white shadow-lg hover:bg-rose-500 disabled:opacity-50"
            >
              {t.firewall.blockBtn}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
