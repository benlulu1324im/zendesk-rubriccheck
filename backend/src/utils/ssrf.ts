import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * Allowed destination hosts for downloading Zendesk ticket attachments.
 * Hop 1 (authenticated with Zendesk OAuth Bearer token) is strictly restricted to Zendesk first-party hosts.
 * Subsequent unauthenticated redirect hops may hit Zendesk's official attachment CDN / S3 storage hosts,
 * never private IPs, cloud metadata services, or arbitrary third-party servers.
 */
const ALLOWED_ATTACHMENT_HOST_SUFFIXES = [
  '.zendesk.com',
  '.zdusercontent.com',
  '.zendesk-attachments.com',
  '.zdassets.com',
  '.amazonaws.com',
  '.cloudfront.net',
  '.storage.googleapis.com',
];

const ALLOWED_ATTACHMENT_EXACT_HOSTS = new Set(['storage.googleapis.com']);

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 (this network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // Multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) {
    return isPrivateIpv4(clean);
  }
  if (version === 6) {
    // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:169.254.169.254 or ::ffff:7f00:1)
    if (clean.startsWith('::ffff:')) {
      const tail = clean.slice('::ffff:'.length);
      if (net.isIP(tail) === 4) return isPrivateIpv4(tail);
      const hexParts = tail.split(':');
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0], 16);
        const lo = Number.parseInt(hexParts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isPrivateIpv4(ipv4);
        }
      }
      return true;
    }
    if (clean === '::' || clean === '::1') return true;
    // Unique local (fc00::/7 -> fc.. / fd..) and link-local (fe80::/10 -> fe8..feb)
    if (/^(fc|fd|fe[89ab]|ff)/i.test(clean)) return true;
    return false;
  }
  return true;
}

export function isZendeskFirstPartyHost(rawUrl: string, tenantSubdomain?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (tenantSubdomain) {
    const cleanSub = tenantSubdomain.trim().toLowerCase();
    if (host === `${cleanSub}.zendesk.com`) return true;
  }
  return host.endsWith('.zendesk.com') && host.length > '.zendesk.com'.length;
}

export async function assertSafeAttachmentUrl(
  rawUrl: string,
  opts: {
    requireZendeskHost?: boolean;
    tenantSubdomain?: string;
    verifyDns?: boolean;
  } = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Blocked invalid attachment URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Blocked non-HTTPS attachment URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Blocked attachment URL with embedded credentials');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error(`Blocked non-standard port in attachment URL: ${parsed.port}`);
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith('.internal') || host.endsWith('.local')) {
    throw new Error(`Blocked internal hostname in attachment URL: ${host}`);
  }
  if (net.isIP(host) !== 0 || net.isIP(host.replace(/^\[|\]$/g, '')) !== 0) {
    throw new Error('Blocked raw IP address in attachment URL');
  }

  if (opts.requireZendeskHost) {
    if (!isZendeskFirstPartyHost(parsed.toString(), opts.tenantSubdomain)) {
      throw new Error(`Blocked non-Zendesk first-hop attachment host: ${host}`);
    }
  } else {
    const allowed =
      ALLOWED_ATTACHMENT_EXACT_HOSTS.has(host) ||
      ALLOWED_ATTACHMENT_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
    if (!allowed) {
      throw new Error(`Blocked disallowed attachment host: ${host}`);
    }
  }

  if (opts.verifyDns) {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    if (!records || records.length === 0) {
      throw new Error(`Unable to resolve attachment host: ${host}`);
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new Error(`Blocked attachment host resolving to private/reserved IP: ${host}`);
      }
    }
  }

  return parsed;
}

/**
 * Streams an HTTP response body into a Buffer while enforcing a strict upper byte bound.
 * Aborts immediately on Content-Length overflow or streaming overflow to prevent OOM crashes.
 */
export async function readResponseWithByteLimit(res: Response, maxBytes: number): Promise<Buffer | null> {
  const clHeader = res.headers.get('content-length');
  if (clHeader) {
    const declared = Number.parseInt(clHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
  }

  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > maxBytes) return null;
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) return null;
  return Buffer.concat(chunks, total);
}
