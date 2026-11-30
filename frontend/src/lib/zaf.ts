export type ColorScheme = 'light' | 'dark';

interface ZafClientLike {
  get: (paths: string | string[]) => Promise<Record<string, unknown>>;
  invoke: (cmd: string, ...args: unknown[]) => Promise<unknown>;
  on?: (event: string, handler: (payload: unknown) => void) => void;
  off?: (event: string, handler: (payload: unknown) => void) => void;
}

declare global {
  interface Window {
    ZAFClient?: { init: () => ZafClientLike };
    Paddle?: {
      Environment?: { set: (env: 'sandbox' | 'production') => void };
      Initialize: (opts: { token: string }) => void;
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
  ticketId: string;
  ticketSubject: string;
  colorScheme: ColorScheme;
  resize: (heightPx: number) => void;
  onColorSchemeChange: (cb: (scheme: ColorScheme) => void) => () => void;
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

      try {
        const data = await client.get(['ticket.id', 'ticket.subject']);
        if (data['ticket.id']) ticketId = String(data['ticket.id']);
        if (data['ticket.subject']) ticketSubject = String(data['ticket.subject']);
      } catch {
        // nav_bar location does not expose ticket.id — expected and safe
      }

      try {
        const themeRes = await client.get('colorScheme');
        const resolved = normalizeColorScheme(themeRes?.colorScheme ?? themeRes);
        if (resolved) detectedScheme = resolved;
      } catch {
        // Fallback to URL query param
      }

      let lastHeight = 0;

      return {
        inZendesk: true,
        ticketId,
        ticketSubject,
        colorScheme: detectedScheme,
        resize: (h: number) => {
          const next = Math.ceil(Math.max(120, h));
          if (Math.abs(next - lastHeight) < 1) return;
          lastHeight = next;
          void client.invoke('resize', { width: '100%', height: `${next}px` });
        },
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
      };
    }
  } catch {
    // Running outside Zendesk iframe (standalone preview / QA)
  }

  return {
    inZendesk: false,
    ticketId: fallbackTicketId,
    ticketSubject: '',
    colorScheme: initialScheme,
    resize: () => {},
    onColorSchemeChange: () => () => {},
  };
}
