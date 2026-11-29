import React, { useCallback, useEffect, useState } from 'react';
import { Globe, RefreshCw, Shield } from 'lucide-react';
import { DashboardSnapshot, FirewallPolicy } from '../shared/types';
import { I18N, Locale } from '../shared/i18n';
import { OverviewTab } from './components/OverviewTab';
import { FirewallTab } from './components/FirewallTab';
import { SessionsTab } from './components/SessionsTab';
import { ShareCardTab } from './components/ShareCardTab';
import { UrgentInterceptModal } from './components/UrgentInterceptModal';

type TabKey = 'overview' | 'firewall' | 'sessions' | 'share';

/**
 * 前端主应用：维护快照拉取、SSE 实时推送订阅、中英文切换与四大功能标签页切换
 */
export const App: React.FC = () => {
  const [locale, setLocale] = useState<Locale>('zh');
  const [activeTab, setActiveTab] = useState<TabKey>('overview');
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [loading, setLoading] = useState(false);

  const t = I18N[locale];

  const fetchSnapshot = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/snapshot');
      if (res.ok) {
        const data = (await res.json()) as DashboardSnapshot;
        setSnapshot(data);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchSnapshot();
    const evtSource = new EventSource('/api/events');
    evtSource.onmessage = () => {
      void fetchSnapshot();
    };
    return () => evtSource.close();
  }, [fetchSnapshot]);

  const handleUpdatePolicy = async (patch: Partial<FirewallPolicy>) => {
    await fetch('/api/policy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    await fetchSnapshot();
  };

  const handleSimulate = async (scenario: 'loop' | 'secret' | 'command') => {
    await fetch('/api/guard/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario }),
    });
  };

  const handleResolveEvent = async (eventId: string, action: 'approve' | 'block') => {
    await fetch('/api/guard/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId, action }),
    });
    await fetchSnapshot();
  };

  const handleManageHook = async (
    target: 'claude' | 'codex',
    action: 'install' | 'uninstall'
  ): Promise<{ ok: boolean; error?: string }> => {
    const res = await fetch('/api/hooks/manage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target, action }),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    await fetchSnapshot();
    return { ok: Boolean(res.ok && body.ok), error: body.error };
  };

  const pendingEvent = snapshot?.interceptEvents.find((e) => e.status === 'pending');
  // 仅在 macOS Electron 无边框窗口内且窗口未超宽居中时预留左上角红黄绿系统按钮避让宽度
  const isMacDesktop =
    typeof navigator !== 'undefined' &&
    /Electron/i.test(navigator.userAgent) &&
    /Mac/i.test(navigator.platform || navigator.userAgent);

  return (
    <div className="min-h-screen bg-[#090d16] text-slate-100">
      {/* 顶部导航栏（兼容桌面端无边框窗口拖拽） */}
      <header className="app-drag-region sticky top-0 z-30 border-b border-white/10 bg-[#090d16]/90 backdrop-blur-md">
        <div
          className={`mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 py-3.5 pr-6 ${
            isMacDesktop ? 'pl-24 2xl:pl-6' : 'pl-6'
          }`}
        >
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 ring-1 ring-emerald-400/30">
              <Shield className="h-5 w-5 text-emerald-400" />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-base font-bold tracking-tight text-white">{t.appTitle}</h1>
                <span className="hidden rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300 md:inline-block">
                  {t.zeroConfigBadge}
                </span>
              </div>
              <p className="text-xs text-slate-400">{t.appSubtitle}</p>
            </div>
          </div>

          <div className="app-no-drag flex items-center gap-2.5">
            {snapshot && (
              <span className="metric-num hidden rounded-lg border border-white/5 bg-slate-900/60 px-2.5 py-1 text-xs text-slate-400 sm:inline">
                {t.scanTimePrefix} {snapshot.scanDurationMs}ms
              </span>
            )}
            <button
              type="button"
              onClick={() => setLocale(locale === 'zh' ? 'en' : 'zh')}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-800"
            >
              <Globe className="h-3.5 w-3.5 text-sky-400" />
              {locale === 'zh' ? 'EN' : '中文'}
            </button>
            <button
              type="button"
              onClick={() => void fetchSnapshot()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-800"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-emerald-400' : ''}`} />
              {t.refreshBtn}
            </button>
          </div>
        </div>

        {/* 二级功能切换栏 */}
        <div className="app-no-drag mx-auto flex max-w-7xl gap-1 overflow-x-auto px-6 pb-2">
          {(['overview', 'firewall', 'sessions', 'share'] as TabKey[]).map((key) => {
            const active = activeTab === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setActiveTab(key)}
                className={`rounded-xl px-4 py-2 text-xs font-medium transition ${
                  active
                    ? 'bg-white/10 text-white shadow-sm'
                    : 'text-slate-400 hover:bg-white/5 hover:text-slate-200'
                }`}
              >
                {t.tabs[key]}
              </button>
            );
          })}
        </div>
      </header>

      {/* 主体内容区 */}
      <main className="mx-auto max-w-7xl px-6 py-6">
        {!snapshot ? (
          <div className="py-24 text-center text-sm text-slate-400">正在扫描本机 AI 会话记录...</div>
        ) : (
          <>
            {activeTab === 'overview' && (
              <OverviewTab
                snapshot={snapshot}
                locale={locale}
                onJumpFirewall={() => setActiveTab('firewall')}
                onJumpSessions={() => setActiveTab('sessions')}
              />
            )}
            {activeTab === 'firewall' && (
              <FirewallTab
                snapshot={snapshot}
                locale={locale}
                onUpdatePolicy={handleUpdatePolicy}
                onSimulate={handleSimulate}
                onResolveEvent={handleResolveEvent}
                onManageHook={handleManageHook}
              />
            )}
            {activeTab === 'sessions' && (
              <SessionsTab
                sessions={snapshot.recentSessions}
                totalIndexedCount={snapshot.totals.sessionCount}
                locale={locale}
                budgetUsd={snapshot.policy.sessionBudgetUsd}
              />
            )}
            {activeTab === 'share' && <ShareCardTab snapshot={snapshot} locale={locale} />}
          </>
        )}
      </main>

      {/* 挂起拦截实时确认弹窗 */}
      <UrgentInterceptModal
        pendingEvent={pendingEvent}
        locale={locale}
        onResolve={handleResolveEvent}
      />
    </div>
  );
};
