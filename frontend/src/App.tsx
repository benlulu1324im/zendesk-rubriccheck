import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiClient, type OverviewDTO } from './lib/api';
import {
  applyColorSchemeToDocument,
  consumePendingNavTab,
  initZafBridge,
  readInitialColorScheme,
  subscribeNavTabHandoff,
  type ColorScheme,
} from './lib/zaf';
import { MoonIcon, SunIcon } from './components/Icons';
import { Dashboard, type DashTab } from './views/Dashboard';
import { TicketSidebar } from './views/TicketSidebar';

type ViewMode = 'sidebar' | 'dashboard';

function normalizeDashTab(rawTab: string | null | undefined): DashTab | null {
  if (rawTab === 'overview' || rawTab === 'rubrics' || rawTab === 'billing') {
    return rawTab;
  }
  if (rawTab === 'manual' || rawTab === 'tester') {
    return 'tester';
  }
  return null;
}

function parseBootParams(): {
  view: ViewMode;
  tab: DashTab;
  sessionToken: string;
  ticketId: string;
  subdomain: string;
  devRole?: 'admin' | 'agent';
  hidePreviewBar: boolean;
} {
  const query = new URLSearchParams(window.location.search);
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const viewParam = query.get('view') === 'sidebar' ? 'sidebar' : 'dashboard';
  const queryTab = normalizeDashTab(query.get('tab'));
  const pendingTab = viewParam === 'dashboard' ? normalizeDashTab(consumePendingNavTab()) : null;
  const tab: DashTab = queryTab ?? pendingTab ?? 'overview';
  const sessionToken = hash.get('session') || '';
  const ticketId = query.get('ticket_id') || '10482';
  const subdomain =
    (query.get('subdomain') || 'acme-support')
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '') || 'acme-support';
  const roleParam = query.get('role');
  const devRole = roleParam === 'agent' || roleParam === 'admin' ? roleParam : undefined;
  const hidePreviewBar = query.get('embed') === '1';
  return { view: viewParam, tab, sessionToken, ticketId, subdomain, devRole, hidePreviewBar };
}

export function App() {
  const initial = useMemo(() => parseBootParams(), []);
  const [view, setView] = useState<ViewMode>(initial.view);
  const [dashTab, setDashTab] = useState<DashTab>(initial.tab);
  const [colorScheme, setColorScheme] = useState<ColorScheme>(() => readInitialColorScheme());
  const [inZendesk, setInZendesk] = useState(false);
  const [zafLocation, setZafLocation] = useState<string | null>(null);
  const [zafReady, setZafReady] = useState(!initial.hidePreviewBar);
  const [ticketId, setTicketId] = useState(initial.ticketId);
  const [subdomain, setSubdomain] = useState(initial.subdomain);
  const [oauthConnected, setOauthConnected] = useState(false);
  const [bootOverview, setBootOverview] = useState<OverviewDTO | null>(null);
  const [api, setApi] = useState<ApiClient | null>(
    initial.sessionToken ? new ApiClient(initial.sessionToken) : null,
  );
  const [bootError, setBootError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const userRoleRef = useRef<'admin' | 'agent' | undefined>(undefined);
  const zafResizeRef = useRef<(heightPx: number) => void>(() => {});
  const zafOpenNavBarRef = useRef<(tab?: string) => Promise<boolean>>(async () => false);
  const zafOpenTicketRef = useRef<(ticketId: string) => Promise<boolean>>(async () => false);
  const sidebarHostRef = useRef<HTMLDivElement | null>(null);

  const handleSidebarResize = useCallback((heightPx: number) => {
    zafResizeRef.current(heightPx);
  }, []);

  useEffect(() => {
    applyColorSchemeToDocument(colorScheme);
  }, [colorScheme]);

  const isEmbedded = inZendesk || initial.hidePreviewBar;
  const isSidebarHost =
    isEmbedded && (zafLocation === 'ticket_sidebar' || (zafLocation === null && view === 'sidebar'));

  useEffect(() => {
    document.documentElement.classList.toggle('zaf-sidebar-mode', isSidebarHost);
    return () => {
      document.documentElement.classList.remove('zaf-sidebar-mode');
    };
  }, [isSidebarHost]);

  // Root-level height sync whenever hosted in Zendesk's ticket_sidebar slot (prevents dead space or inner scrollbars)
  useEffect(() => {
    if (!isSidebarHost) return;
    const el = sidebarHostRef.current;
    if (!el) return;

    let rafId = 0;
    const sync = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        const rectHeight = Math.ceil(el.getBoundingClientRect().height);
        const scrollHeight = Math.ceil(el.scrollHeight);
        const nextHeight = Math.max(rectHeight, scrollHeight);
        if (nextHeight > 0) {
          zafResizeRef.current(nextHeight + 2);
        }
      });
    };

    sync();
    const t1 = window.setTimeout(sync, 120);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    ro?.observe(el);
    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(sync) : null;
    mo?.observe(el, { childList: true, subtree: true, attributes: true, characterData: true });
    window.addEventListener('resize', sync);

    return () => {
      cancelAnimationFrame(rafId);
      window.clearTimeout(t1);
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener('resize', sync);
    };
  }, [isSidebarHost, view, zafReady]);

  // Cross-iframe tab handoff when TicketSidebar opens full-screen nav_bar Dashboard
  useEffect(() => {
    if (view !== 'dashboard') return;
    return subscribeNavTabHandoff((rawTab) => {
      const next = normalizeDashTab(rawTab);
      if (next) {
        setDashTab(next === 'billing' && userRoleRef.current === 'agent' ? 'overview' : next);
      }
    });
  }, [view]);

  function notify(msg: string) {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3800);
  }

  useEffect(() => {
    let active = true;
    let unsubscribeTheme: (() => void) | null = null;
    let unsubscribePane: (() => void) | null = null;

    async function boot() {
      const bridge = await initZafBridge(initial.ticketId);
      if (!active) return;

      zafResizeRef.current = bridge.resize;
      zafOpenNavBarRef.current = bridge.openNavBar;
      zafOpenTicketRef.current = bridge.openTicket;
      setInZendesk(bridge.inZendesk);
      setZafLocation(bridge.location);
      setTicketId(bridge.ticketId);
      setColorScheme(bridge.colorScheme);
      applyColorSchemeToDocument(bridge.colorScheme);
      unsubscribeTheme = bridge.onColorSchemeChange((nextScheme) => {
        if (!active) return;
        setColorScheme(nextScheme);
        applyColorSchemeToDocument(nextScheme);
      });
      unsubscribePane = bridge.onPaneActivated(() => {
        if (!active) return;
        const pending = normalizeDashTab(consumePendingNavTab());
        if (pending) {
          setDashTab(
            pending === 'billing' && userRoleRef.current === 'agent' ? 'overview' : pending,
          );
        }
      });

      let client = api;
      if (!client) {
        try {
          const dev = await ApiClient.bootstrapDevSession(initial.subdomain, initial.devRole);
          if (!active) return;
          client = new ApiClient(dev.token);
          setSubdomain(dev.subdomain);
          setApi(client);
        } catch (err) {
          if (active) setBootError((err as Error).message);
          return;
        }
      }

      try {
        const ov = await client.getOverview();
        if (!active) return;
        const resolvedRole = ov.currentUser?.role ?? 'agent';
        userRoleRef.current = resolvedRole;
        setBootOverview(ov);
        setSubdomain(ov.tenant.zendeskSubdomain);
        setOauthConnected(ov.tenant.oauthConnected);
        if (resolvedRole !== 'admin') {
          setDashTab((prev) => (prev === 'billing' ? 'overview' : prev));
        }
      } catch {
        // Handled cleanly inside individual views
      }

      if (active) {
        setZafReady(true);
      }
    }

    void boot();
    return () => {
      active = false;
      unsubscribeTheme?.();
      unsubscribePane?.();
    };
  }, []);

  const handleOpenDashboardFromSidebar = useCallback(
    async (targetTab?: DashTab) => {
      const requestedTab: DashTab = targetTab ?? 'overview';
      const resolvedTab: DashTab =
        requestedTab === 'billing' && userRoleRef.current !== 'admin' ? 'overview' : requestedTab;
      if (inZendesk) {
        const routed = await zafOpenNavBarRef.current(resolvedTab);
        if (routed) {
          return;
        }
      }
      setDashTab(resolvedTab);
      setView('dashboard');
    },
    [inZendesk],
  );

  const handleInspectTicketFromDashboard = useCallback(
    async (id: string) => {
      if (inZendesk) {
        if (/^\d+$/.test(id)) {
          const routed = await zafOpenTicketRef.current(id);
          if (routed) return;
        }
        notify(`Ticket #${id} is a manual scan record`);
        return;
      }
      setTicketId(id);
      setView('sidebar');
    },
    [inZendesk],
  );

  if (bootError) {
    return (
      <div style={{ padding: 24, maxWidth: 440, margin: '36px auto' }}>
        <h2 style={{ margin: '0 0 8px', fontSize: 16 }}>Unable to initialize RubricCheck QA</h2>
        <p style={{ margin: 0, color: 'var(--zd-fg-subtle)', fontSize: 13.5 }}>{bootError}</p>
      </div>
    );
  }

  if (!api || !zafReady) {
    return (
      <div style={{ padding: 18 }}>
        <div className="skeleton" style={{ height: 22, width: '52%', marginBottom: 12 }} />
        <div className="skeleton" style={{ height: 14, width: '80%', marginBottom: 8 }} />
        <div className="skeleton" style={{ height: 14, width: '64%' }} />
      </div>
    );
  }

  const showPreviewBar = !inZendesk && !initial.hidePreviewBar;

  return (
    <div ref={sidebarHostRef} className={isSidebarHost ? 'zaf-sidebar-host' : undefined}>
      {showPreviewBar && (
        <div className="preview-bar">
          <span>
            Zendesk Workspace Preview · <strong className="mono">{subdomain}.zendesk.com</strong>
          </span>
          <div className="preview-bar-actions">
            <button
              type="button"
              className={`preview-pill-btn ${view === 'sidebar' ? 'active' : ''}`}
              onClick={() => setView('sidebar')}
            >
              Sidebar
            </button>
            <button
              type="button"
              className={`preview-pill-btn ${view === 'dashboard' ? 'active' : ''}`}
              onClick={() => setView('dashboard')}
            >
              Dashboard
            </button>
            <button
              type="button"
              className="preview-pill-btn"
              aria-label={`Switch to ${colorScheme === 'dark' ? 'light' : 'dark'} mode`}
              onClick={() => setColorScheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
            >
              {colorScheme === 'dark' ? <SunIcon size={13} /> : <MoonIcon size={13} />}
              {colorScheme === 'dark' ? 'Light' : 'Dark'}
            </button>
          </div>
        </div>
      )}

      {view === 'sidebar' ? (
        <TicketSidebar
          api={api}
          ticketId={ticketId}
          subdomain={subdomain}
          oauthConnected={oauthConnected}
          userRole={bootOverview?.currentUser?.role}
          inZendesk={isEmbedded}
          standaloneFrame={showPreviewBar}
          onResize={handleSidebarResize}
          onOpenDashboard={(targetTab) => {
            void handleOpenDashboardFromSidebar(targetTab);
          }}
          onNotify={notify}
        />
      ) : (
        <Dashboard
          api={api}
          initialOverview={bootOverview}
          activeTab={dashTab}
          colorScheme={colorScheme}
          inZendesk={isEmbedded}
          onTabChange={setDashTab}
          onInspectTicket={(id) => {
            void handleInspectTicketFromDashboard(id);
          }}
          onNotify={notify}
        />
      )}

      {toast && (
        <div className="toast-banner" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
}
