import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiClient } from './lib/api';
import {
  applyColorSchemeToDocument,
  initZafBridge,
  readInitialColorScheme,
  type ColorScheme,
} from './lib/zaf';
import { MoonIcon, SunIcon } from './components/Icons';
import { Dashboard, type DashTab } from './views/Dashboard';
import { TicketSidebar } from './views/TicketSidebar';

type ViewMode = 'sidebar' | 'dashboard';

function parseBootParams(): {
  view: ViewMode;
  tab: DashTab;
  sessionToken: string;
  ticketId: string;
  subdomain: string;
  hidePreviewBar: boolean;
} {
  const query = new URLSearchParams(window.location.search);
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const viewParam = query.get('view') === 'sidebar' ? 'sidebar' : 'dashboard';
  const rawTab = query.get('tab');
  const tab: DashTab =
    rawTab === 'rubrics' || rawTab === 'billing'
      ? rawTab
      : rawTab === 'manual' || rawTab === 'tester'
        ? 'tester'
        : 'overview';
  const sessionToken = hash.get('session') || '';
  const ticketId = query.get('ticket_id') || '10482';
  const subdomain =
    (query.get('subdomain') || 'acme-support')
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '') || 'acme-support';
  const hidePreviewBar = query.get('embed') === '1';
  return { view: viewParam, tab, sessionToken, ticketId, subdomain, hidePreviewBar };
}

export function App() {
  const initial = useMemo(() => parseBootParams(), []);
  const [view, setView] = useState<ViewMode>(initial.view);
  const [dashTab, setDashTab] = useState<DashTab>(initial.tab);
  const [colorScheme, setColorScheme] = useState<ColorScheme>(() => readInitialColorScheme());
  const [inZendesk, setInZendesk] = useState(false);
  const [zafReady, setZafReady] = useState(!initial.hidePreviewBar);
  const [ticketId, setTicketId] = useState(initial.ticketId);
  const [subdomain, setSubdomain] = useState(initial.subdomain);
  const [oauthConnected, setOauthConnected] = useState(false);
  const [api, setApi] = useState<ApiClient | null>(
    initial.sessionToken ? new ApiClient(initial.sessionToken) : null,
  );
  const [bootError, setBootError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const zafResizeRef = useRef<(heightPx: number) => void>(() => {});

  const handleSidebarResize = useCallback((heightPx: number) => {
    zafResizeRef.current(heightPx);
  }, []);

  useEffect(() => {
    applyColorSchemeToDocument(colorScheme);
  }, [colorScheme]);

  useEffect(() => {
    const isEmbeddedSidebar = view === 'sidebar' && (inZendesk || initial.hidePreviewBar);
    document.documentElement.classList.toggle('zaf-sidebar-mode', isEmbeddedSidebar);
    return () => {
      document.documentElement.classList.remove('zaf-sidebar-mode');
    };
  }, [view, inZendesk, initial.hidePreviewBar]);

  function notify(msg: string) {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3800);
  }

  useEffect(() => {
    let active = true;
    let unsubscribeTheme: (() => void) | null = null;

    async function boot() {
      const bridge = await initZafBridge(initial.ticketId);
      if (!active) return;

      zafResizeRef.current = bridge.resize;
      setInZendesk(bridge.inZendesk);
      setTicketId(bridge.ticketId);
      setColorScheme(bridge.colorScheme);
      applyColorSchemeToDocument(bridge.colorScheme);
      unsubscribeTheme = bridge.onColorSchemeChange((nextScheme) => {
        if (!active) return;
        setColorScheme(nextScheme);
        applyColorSchemeToDocument(nextScheme);
      });

      let client = api;
      if (!client) {
        try {
          const dev = await ApiClient.bootstrapDevSession(initial.subdomain);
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
        setSubdomain(ov.tenant.zendeskSubdomain);
        setOauthConnected(ov.tenant.oauthConnected);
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
    };
  }, []);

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
    <>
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
          inZendesk={inZendesk || initial.hidePreviewBar}
          standaloneFrame={showPreviewBar}
          onResize={handleSidebarResize}
          onOpenDashboard={(targetTab) => {
            if (targetTab) setDashTab(targetTab);
            setView('dashboard');
          }}
          onNotify={notify}
        />
      ) : (
        <Dashboard
          api={api}
          activeTab={dashTab}
          colorScheme={colorScheme}
          onTabChange={setDashTab}
          onInspectTicket={(id) => {
            setTicketId(id);
            setView('sidebar');
          }}
          onNotify={notify}
        />
      )}

      {toast && (
        <div className="toast-banner" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </>
  );
}
