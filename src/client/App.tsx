import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Globe, Monitor, Moon, RefreshCw, Shield, Sun } from 'lucide-react';
import { HookSupportedProvider } from '../shared/agentCatalog';
import { DashboardSnapshot, FirewallPolicy } from '../shared/types';
import { SnapshotFetchCoordinator } from '../shared/SnapshotFetchCoordinator';
import { PolicyUpdateQueue } from '../shared/PolicyUpdateQueue';
import { I18N, Locale, ThemeMode } from '../shared/i18n';
import { OverviewTab } from './components/OverviewTab';
import { FirewallTab } from './components/FirewallTab';
import { SessionsTab } from './components/SessionsTab';
import { ProvidersTab } from './components/ProvidersTab';
import { ShareCardTab } from './components/ShareCardTab';
import { UrgentInterceptModal } from './components/UrgentInterceptModal';

type TabKey = 'overview' | 'firewall' | 'sessions' | 'providers' | 'share';

const THEME_STORAGE_KEY = 'warden-theme-mode';
const LOCALE_STORAGE_KEY = 'warden-locale';

function readInitialThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') {
      return raw;
    }
  } catch {
    // 忽略无存储环境
  }
  return 'system';
}

function readInitialLocale(): Locale {
  try {
    const raw = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (raw === 'zh' || raw === 'en') {
      return raw;
    }
  } catch {
    // 忽略无存储环境
  }
  return 'zh';
}

/**
 * 前端主应用：支持 Orca 风格“跟随系统 / 浅色 / 深色”主题切换、全屏自适应无界铺开与五大功能标签页
 */
export const App: React.FC = () => {
  const [locale, setLocale] = useState<Locale>(readInitialLocale);
  const [themeMode, setThemeMode] = useState<ThemeMode>(readInitialThemeMode);
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)').matches : true
  );
  const [macFullscreen, setMacFullscreen] = useState<boolean>(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.macFullscreen === 'true'
  );
  const [activeTab, setActiveTab] = useState<TabKey>('overview');
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [loading, setLoading] = useState(false);

  const t = I18N[locale];
  const resolvedTheme: 'light' | 'dark' =
    themeMode === 'system' ? (systemPrefersDark ? 'dark' : 'light') : themeMode;

  useEffect(() => {
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch {
      // 忽略无存储环境
    }
  }, [locale]);

  // 监听操作系统深浅色自动切换（当处于“跟随系统”模式时实时联动）
  useEffect(() => {
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  // 应用主题至根节点，切换瞬间屏蔽过渡动画避免色彩不同步闪烁
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add('theme-transition-disabled');
    root.classList.toggle('dark', resolvedTheme === 'dark');
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    } catch {
      // 忽略无存储权限环境
    }
    const timer = requestAnimationFrame(() => {
      root.classList.remove('theme-transition-disabled');
    });
    return () => cancelAnimationFrame(timer);
  }, [themeMode, resolvedTheme]);

  // 监听桌面端原生全屏切换，全屏时释放左上角红黄绿系统按钮避让留白
  useEffect(() => {
    const syncFull = () => {
      const byDataset = document.documentElement.dataset.macFullscreen === 'true';
      const byScreen =
        Math.abs(window.innerWidth - window.screen.width) <= 2 &&
        Math.abs(window.innerHeight - window.screen.height) <= 2;
      setMacFullscreen(byDataset || byScreen);
    };
    syncFull();
    window.addEventListener('warden-fullscreen-change', syncFull);
    window.addEventListener('resize', syncFull);
    return () => {
      window.removeEventListener('warden-fullscreen-change', syncFull);
      window.removeEventListener('resize', syncFull);
    };
  }, []);

  const policyRevisionRef = useRef(0);
  const policyWriteQueueRef = useRef(new PolicyUpdateQueue());
  const inFlightPolicyCountRef = useRef(0);
  const latestOptimisticPolicyRef = useRef<FirewallPolicy | null>(null);

  const snapshotCoordinatorRef = useRef<SnapshotFetchCoordinator | null>(null);
  if (!snapshotCoordinatorRef.current) {
    snapshotCoordinatorRef.current = new SnapshotFetchCoordinator(
      async (forceFresh) => {
        const revAtStart = policyRevisionRef.current;
        const res = await fetch(forceFresh ? '/api/snapshot?fresh=1' : '/api/snapshot');
        if (res.ok) {
          const data = (await res.json()) as DashboardSnapshot;
          if (
            (policyRevisionRef.current !== revAtStart || inFlightPolicyCountRef.current > 0) &&
            latestOptimisticPolicyRef.current
          ) {
            setSnapshot({ ...data, policy: latestOptimisticPolicyRef.current });
          } else {
            latestOptimisticPolicyRef.current = data.policy;
            setSnapshot(data);
          }
        }
      },
      (isLoading) => setLoading(isLoading)
    );
  }
  const sseDebounceTimerRef = useRef<number | null>(null);

  const fetchSnapshot = useCallback(async (forceFresh = false) => {
    return snapshotCoordinatorRef.current!.request(forceFresh);
  }, []);

  const scheduleCoalescedRefresh = useCallback(() => {
    if (sseDebounceTimerRef.current !== null) {
      window.clearTimeout(sseDebounceTimerRef.current);
    }
    sseDebounceTimerRef.current = window.setTimeout(() => {
      sseDebounceTimerRef.current = null;
      void fetchSnapshot(false);
    }, 40);
  }, [fetchSnapshot]);

  useEffect(() => {
    void fetchSnapshot(false);
    const evtSource = new EventSource('/api/events');
    evtSource.onmessage = () => {
      scheduleCoalescedRefresh();
    };
    return () => {
      if (sseDebounceTimerRef.current !== null) {
        window.clearTimeout(sseDebounceTimerRef.current);
      }
      evtSource.close();
    };
  }, [fetchSnapshot, scheduleCoalescedRefresh]);

  const handleUpdatePolicy = async (patch: Partial<FirewallPolicy>) => {
    // 递增策略修改序号并乐观合并最新状态，隔离在途旧快照与乱序返回的早期 POST /api/policy 响应
    const myRev = ++policyRevisionRef.current;
    setSnapshot((prev) => {
      if (!prev) return prev;
      const basePolicy = latestOptimisticPolicyRef.current ?? prev.policy;
      const merged = { ...basePolicy, ...patch };
      latestOptimisticPolicyRef.current = merged;
      return { ...prev, policy: merged };
    });
    if (latestOptimisticPolicyRef.current) {
      latestOptimisticPolicyRef.current = { ...latestOptimisticPolicyRef.current, ...patch };
    }
    inFlightPolicyCountRef.current += 1;
    try {
      const updatedPolicy = await policyWriteQueueRef.current.enqueue(async () => {
        const res = await fetch('/api/policy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        });
        if (!res.ok) throw new Error(`Policy update failed: ${res.status}`);
        return (await res.json()) as FirewallPolicy;
      });
      if (policyRevisionRef.current === myRev) {
        latestOptimisticPolicyRef.current = updatedPolicy;
        setSnapshot((prev) => (prev ? { ...prev, policy: updatedPolicy } : prev));
      }
    } catch {
      // 忽略瞬时请求失败
    } finally {
      inFlightPolicyCountRef.current = Math.max(0, inFlightPolicyCountRef.current - 1);
    }
    scheduleCoalescedRefresh();
  };

  const handleSimulate = async (scenario: 'loop' | 'secret' | 'command') => {
    try {
      await fetch('/api/guard/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenario }),
      });
    } catch {
      // 忽略瞬时请求失败
    }
  };

  const handleResolveEvent = async (eventId: string, action: 'approve' | 'block') => {
    try {
      await fetch('/api/guard/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventId, action }),
      });
    } catch {
      // 忽略瞬时请求失败
    }
    scheduleCoalescedRefresh();
  };

  const handleManageHook = async (
    target: HookSupportedProvider,
    action: 'install' | 'uninstall'
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch('/api/hooks/manage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target, action }),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      scheduleCoalescedRefresh();
      return { ok: Boolean(res.ok && body.ok), error: body.error };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
    }
  };

  // 按先进先出（FIFO）优先弹出最早进入 15 秒倒计时的待审批请求，防止旧请求在后台饿死或点击瞬间被新请求顶替
  const pendingEvents = snapshot?.interceptEvents.filter((e) => e.status === 'pending') ?? [];
  const pendingEvent = pendingEvents.length > 0 ? pendingEvents[pendingEvents.length - 1] : undefined;
  const isMacDesktop =
    typeof navigator !== 'undefined' &&
    /Electron/i.test(navigator.userAgent) &&
    /Mac/i.test(navigator.platform || navigator.userAgent);

  const headerLeftPadding = isMacDesktop && !macFullscreen ? 'pl-24' : 'pl-5 sm:pl-7 xl:pl-10';

  const themeOptions: Array<{ mode: ThemeMode; label: string; Icon: React.FC<{ className?: string }> }> = [
    { mode: 'system', label: t.theme.system, Icon: Monitor },
    { mode: 'light', label: t.theme.light, Icon: Sun },
    { mode: 'dark', label: t.theme.dark, Icon: Moon },
  ];

  return (
    <div className="orca-canvas flex min-h-screen w-full flex-col">
      {/* 顶部导航栏：全宽自适应铺开，内置 Orca 同款三态主题胶囊切换器 */}
      <header className="app-drag-region orca-header sticky top-0 z-30 w-full border-b backdrop-blur-md">
        <div
          className={`flex w-full flex-wrap items-center justify-between gap-4 py-3.5 pr-5 sm:pr-7 xl:pr-10 ${headerLeftPadding}`}
        >
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/12 ring-1 ring-emerald-500/30">
              <Shield className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-base font-bold tracking-tight text-orca-primary">{t.appTitle}</h1>
                <span className="hidden rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 md:inline-block dark:text-emerald-300">
                  {t.zeroConfigBadge}
                </span>
              </div>
              <p className="text-xs text-orca-muted">{t.appSubtitle}</p>
            </div>
          </div>

          <div className="app-no-drag flex flex-wrap items-center gap-2">
            {snapshot && (
              <span className="metric-num orca-subtle hidden rounded-lg px-2.5 py-1 text-xs text-orca-muted sm:inline">
                {t.scanTimePrefix} {snapshot.scanDurationMs}ms
              </span>
            )}

            {/* Orca 风格三态主题选择器（跟随系统 / 浅色 / 深色） */}
            <div className="orca-subtle inline-flex items-center gap-0.5 rounded-xl p-0.5" role="group">
              {themeOptions.map(({ mode, label, Icon }) => {
                const active = themeMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setThemeMode(mode)}
                    title={label}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? 'orca-card text-orca-primary shadow-xs'
                        : 'text-orca-muted hover:text-orca-primary'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span className="hidden md:inline">{label}</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => setLocale(locale === 'zh' ? 'en' : 'zh')}
              className="orca-subtle inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium text-orca-primary transition hover:opacity-80"
            >
              <Globe className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
              {locale === 'zh' ? 'EN' : '中文'}
            </button>
            <button
              type="button"
              onClick={() => void fetchSnapshot(true)}
              className="orca-subtle inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-medium text-orca-primary transition hover:opacity-80"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-emerald-500' : ''}`} />
              {t.refreshBtn}
            </button>
          </div>
        </div>

        {/* 二级功能切换栏（全宽铺开） */}
        <div className="app-no-drag flex w-full gap-1 overflow-x-auto px-5 pb-2 sm:px-7 xl:px-10">
          {(['overview', 'firewall', 'sessions', 'providers', 'share'] as TabKey[]).map((key) => {
            const active = activeTab === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setActiveTab(key)}
                className={`whitespace-nowrap rounded-xl px-4 py-1.5 text-xs font-medium transition ${
                  active
                    ? 'orca-subtle font-semibold text-orca-primary shadow-2xs'
                    : 'text-orca-muted hover:text-orca-primary'
                }`}
              >
                {t.tabs[key]}
              </button>
            );
          })}
        </div>
      </header>

      {/* 主体内容区：移除固定窄宽限制，窗口最大化或全屏时完全铺开 */}
      <main className="w-full flex-1 px-5 py-6 sm:px-7 xl:px-10">
        {!!snapshot?.oversizedSessionFiles?.length && (
          <details role="status" className="mb-4 rounded-xl border border-amber-400/40 bg-amber-100/20 p-3 text-sm">
            <summary>
              {locale === 'zh'
                ? `${snapshot.oversizedSessionFiles.length} 个会话超过读取上限，统计不完整；已保留可用的上次结果。`
                : `${snapshot.oversizedSessionFiles.length} sessions exceed the reading limit. Totals are incomplete; previous results are retained when available.`}
            </summary>
            <ul className="mt-2 break-all">
              {snapshot.oversizedSessionFiles.map((file) => <li key={file}>{file}</li>)}
            </ul>
          </details>
        )}
        {!snapshot ? (
          <div className="py-24 text-center text-sm text-orca-muted">
            {locale === 'en' ? 'Scanning local AI coding sessions...' : '正在扫描本机 AI 会话记录...'}
          </div>
        ) : (
          <>
            {activeTab === 'overview' && (
              <OverviewTab
                snapshot={snapshot}
                locale={locale}
                onJumpFirewall={() => setActiveTab('firewall')}
                onJumpSessions={() => setActiveTab('sessions')}
                onJumpProviders={() => setActiveTab('providers')}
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
                disabledProviders={snapshot.policy.disabledProviders}
              />
            )}
            {activeTab === 'providers' && (
              <ProvidersTab snapshot={snapshot} locale={locale} onUpdatePolicy={handleUpdatePolicy} />
            )}
            {activeTab === 'share' && (
              <ShareCardTab snapshot={snapshot} locale={locale} resolvedTheme={resolvedTheme} />
            )}
          </>
        )}
      </main>

      <UrgentInterceptModal
        key={pendingEvent?.id ?? 'no-pending'}
        pendingEvent={pendingEvent}
        pendingCount={pendingEvents.length}
        locale={locale}
        onResolve={handleResolveEvent}
      />
    </div>
  );
};
