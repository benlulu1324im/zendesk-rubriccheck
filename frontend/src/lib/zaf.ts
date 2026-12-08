export type ColorScheme = 'light' | 'dark';

interface ZafClientLike {
  get: (paths: string | string[]) => Promise<Record<string, unknown>>;
  invoke: (cmd: string, ...args: unknown[]) => Promise<unknown>;
  context?: () => Promise<{ location?: string; instanceGuid?: string }>;
  metadata?: () => Promise<{ appId?: number; name?: string; installationId?: number }>;
  on?: (event: string, handler: (payload: unknown) => void) => void;
  off?: (event: string, handler: (payload: unknown) => void) => void;
}

declare global {
  interface Window {
    ZAFClient?: { init: () => ZafClientLike };
    Paddle?: {
      Environment?: { set: (env: 'sandbox' | 'production') => void };
      Initialize: (opts: {
        token: string;
        eventCallback?: (ev: { name?: string }) => void;
      }) => void;
      Checkout: {
        open: (opts: {
          items: Array<{ priceId: string; quantity: number }>;
          customData?: Record<string, string>;
          settings?: { displayMode?: string; theme?: 'light' | 'dark'; locale?: string };
        }) => void;
      };
    };
  }
}

export interface ZafContextState {
  inZendesk: boolean;
  location: string | null;
  ticketId: string;
  ticketSubject: string;
  colorScheme: ColorScheme;
  resize: (heightPx: number) => void;
  openNavBar: (tab?: string) => Promise<boolean>;
  openTicket: (ticketId: string) => Promise<boolean>;
  onColorSchemeChange: (cb: (scheme: ColorScheme) => void) => () => void;
  onPaneActivated: (cb: () => void) => () => void;
}

const PENDING_TAB_KEY = 'rc_pending_nav_tab';
const NAV_CHANNEL_NAME = 'rubriccheck_nav_v1';

export function publishPendingNavTab(tab: string): void {
  try {
    window.localStorage.setItem(
      PENDING_TAB_KEY,
      JSON.stringify({ tab, ts: Date.now() }),
    );
  } catch {
    // Ignore restricted storage contexts
  }
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(NAV_CHANNEL_NAME);
      ch.postMessage({ type: 'switch_tab', tab, ts: Date.now() });
      ch.close();
    }
  } catch {
    // Ignore unsupported BroadcastChannel
  }
}

export function consumePendingNavTab(): string | null {
  try {
    const raw = window.localStorage.getItem(PENDING_TAB_KEY);
    if (!raw) return null;
    window.localStorage.removeItem(PENDING_TAB_KEY);
    const parsed = JSON.parse(raw) as { tab?: string; ts?: number };
    if (parsed.tab && parsed.ts && Date.now() - parsed.ts < 30_000) {
      return parsed.tab;
    }
  } catch {
    // Ignore parse/storage errors
  }
  return null;
}

export function subscribeNavTabHandoff(cb: (tab: string) => void): () => void {
  const cleanups: Array<() => void> = [];
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(NAV_CHANNEL_NAME);
      const handler = (ev: MessageEvent) => {
        const data = ev.data as { type?: string; tab?: string } | null;
        if (data?.type === 'switch_tab' && data.tab) {
          try {
            window.localStorage.removeItem(PENDING_TAB_KEY);
          } catch {
            // ignore
          }
          cb(data.tab);
        }
      };
      ch.addEventListener('message', handler);
      cleanups.push(() => {
        ch.removeEventListener('message', handler);
        ch.close();
      });
    }
  } catch {
    // Ignore unsupported BroadcastChannel
  }

  const onStorage = (ev: StorageEvent) => {
    if (ev.key === PENDING_TAB_KEY && ev.newValue) {
      const tab = consumePendingNavTab();
      if (tab) cb(tab);
    }
  };
  window.addEventListener('storage', onStorage);
  cleanups.push(() => window.removeEventListener('storage', onStorage));

  return () => {
    for (const fn of cleanups) fn();
  };
}

export function normalizeColorScheme(value: unknown): ColorScheme | null {
  if (value === 'dark' || value === 'light') return value;
  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>;
    if (obj.colorScheme === 'dark' || obj.colorScheme === 'light') return obj.colorScheme;
    if (obj.current === 'dark' || obj.current === 'light') return obj.current;
  }
  return null;
}

export function readInitialColorScheme(): ColorScheme {
  const fromQuery = normalizeColorScheme(
    new URLSearchParams(window.location.search).get('colorScheme'),
  );
  if (fromQuery) return fromQuery;
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function applyColorSchemeToDocument(scheme: ColorScheme): void {
  document.documentElement.dataset.theme = scheme;
  document.documentElement.style.colorScheme = scheme;
}

export async function initZafBridge(fallbackTicketId = '10482'): Promise<ZafContextState> {
  const initialScheme = readInitialColorScheme();

  try {
    if (window.ZAFClient && window.parent !== window) {
      const client = window.ZAFClient.init();
      let ticketId = fallbackTicketId;
      let ticketSubject = '';
      let detectedScheme: ColorScheme = initialScheme;
      let location: string | null = null;
      let appName: string | null = null;

      try {
        const ctx = await client.context?.();
        if (ctx?.location) location = String(ctx.location);
      } catch {
        // Optional context
      }

      try {
        const meta = await client.metadata?.();
        if (meta?.name) appName = String(meta.name);
      } catch {
        // Optional metadata
      }

      if (!location || location === 'ticket_sidebar' || location === 'new_ticket_sidebar') {
        try {
          const data = await client.get(['ticket.id', 'ticket.subject']);
          if (data['ticket.id']) ticketId = String(data['ticket.id']);
          if (data['ticket.subject']) ticketSubject = String(data['ticket.subject']);
        } catch {
          // Non-ticket locations do not expose ticket.id — safe to ignore
        }
      }

      try {
        const themeRes = await client.get('colorScheme');
        const resolved = normalizeColorScheme(themeRes?.colorScheme ?? themeRes);
        if (resolved) detectedScheme = resolved;
      } catch {
        // Fallback to URL query param
      }

      let lastHeight = 0;

      const openNavBar = async (tab?: string): Promise<boolean> => {
        if (tab) publishPendingNavTab(tab);
        const candidates: Array<string | undefined> = [];
        if (appName) candidates.push(appName);
        candidates.push('rubric-check-qa', 'RubricCheck QA', undefined);
        const tried = new Set<string>();
        for (const name of candidates) {
          const key = name ?? '__none__';
          if (tried.has(key)) continue;
          tried.add(key);
          try {
            if (name) {
              await client.invoke('routeTo', 'nav_bar', name);
            } else {
              await client.invoke('routeTo', 'nav_bar');
            }
            return true;
          } catch {
            // Try next candidate name
          }
        }
        return false;
      };

      const openTicket = async (id: string): Promise<boolean> => {
        if (!/^\d+$/.test(id)) return false;
        try {
          await client.invoke('routeTo', 'ticket', id);
          return true;
        } catch {
          try {
            await client.invoke('routeTo', 'ticket', Number(id));
            return true;
          } catch {
            return false;
          }
        }
      };

      return {
        inZendesk: true,
        location,
        ticketId,
        ticketSubject,
        colorScheme: detectedScheme,
        resize: (h: number) => {
          const next = Math.ceil(Math.max(120, h));
          if (Math.abs(next - lastHeight) < 1) return;
          lastHeight = next;
          void client.invoke('resize', { width: '100%', height: `${next}px` });
        },
        openNavBar,
        openTicket,
        onColorSchemeChange: (cb) => {
          if (!client.on) return () => {};
          const listener = (payload: unknown) => {
            const next = normalizeColorScheme(payload);
            if (next) cb(next);
          };
          client.on('colorScheme.changed', listener);
          return () => {
            client.off?.('colorScheme.changed', listener);
          };
        },
        onPaneActivated: (cb) => {
          if (!client.on) return () => {};
          const listener = () => cb();
          client.on('pane.activated', listener);
          return () => {
            client.off?.('pane.activated', listener);
          };
        },
      };
    }
  } catch {
    // Running outside Zendesk iframe (standalone preview / QA)
  }

  return {
    inZendesk: false,
    location: null,
    ticketId: fallbackTicketId,
    ticketSubject: '',
    colorScheme: initialScheme,
    resize: () => {},
    openNavBar: async () => false,
    openTicket: async () => false,
    onColorSchemeChange: () => () => {},
    onPaneActivated: () => () => {},
  };
}
