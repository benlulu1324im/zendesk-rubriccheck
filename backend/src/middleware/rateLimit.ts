import type { Context, MiddlewareHandler } from 'hono';

interface RateBucket {
  count: number;
  resetAt: number;
}

export interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  extractScopeKey?: (c: Context) => string | null;
}

const MAX_RATE_BUCKETS = 20_000;

/**
 * Extracts client IP safely behind Google Cloud Run / GFE.
 * Cloud Run appends the verified peer IP to the RIGHT of X-Forwarded-For, so reading the
 * right-most non-empty hop prevents attackers from bypassing per-IP rate limits by spoofing
 * a random left-hand X-Forwarded-For value.
 */
export function extractClientIp(c: Context): string {
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const parts = xff
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const rightmost = parts[parts.length - 1];
    if (rightmost) return rightmost.slice(0, 64);
  }
  const realIp = c.req.header('x-real-ip')?.trim();
  if (realIp) return realIp.slice(0, 64);
  return 'local';
}

/**
 * Dual-key fixed-window rate limiter enforcing both per-IP and per-tenant/subdomain caps
 * to protect /api/*, /oauth/*, /zaf/*, and /webhooks/* against storms and memory exhaustion.
 */
export function createRateLimiter(options: RateLimitOptions): MiddlewareHandler {
  const buckets = new Map<string, RateBucket>();
  let opsSincePrune = 0;

  function pruneExpired(now: number): void {
    for (const [k, b] of buckets.entries()) {
      if (now >= b.resetAt) buckets.delete(k);
    }
    // Hard memory cap: evict oldest entries if flooded by unique IPs within a single window
    if (buckets.size > MAX_RATE_BUCKETS) {
      const excess = buckets.size - MAX_RATE_BUCKETS;
      let removed = 0;
      for (const k of buckets.keys()) {
        buckets.delete(k);
        removed += 1;
        if (removed >= excess) break;
      }
    }
  }

  function consumeKey(key: string, now: number): { allowed: boolean; retryAfterSec: number; remaining: number } {
    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      if (buckets.size >= MAX_RATE_BUCKETS) {
        pruneExpired(now);
      }
      bucket = { count: 0, resetAt: now + options.windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    const remaining = Math.max(0, options.maxRequests - bucket.count);
    return {
      allowed: bucket.count <= options.maxRequests,
      retryAfterSec,
      remaining,
    };
  }

  return async (c, next) => {
    const now = Date.now();
    opsSincePrune += 1;
    if (opsSincePrune >= 500) {
      opsSincePrune = 0;
      pruneExpired(now);
    }

    const ip = extractClientIp(c);
    const ipResult = consumeKey(`${options.keyPrefix}:ip:${ip}`, now);
    if (!ipResult.allowed) {
      c.header('Retry-After', String(ipResult.retryAfterSec));
      c.header('X-RateLimit-Limit', String(options.maxRequests));
      c.header('X-RateLimit-Remaining', '0');
      return c.json(
        {
          error: 'Rate limit exceeded (IP)',
          code: 'RATE_LIMIT_EXCEEDED',
          retryAfterSeconds: ipResult.retryAfterSec,
        },
        429,
      );
    }

    let remaining = ipResult.remaining;
    const scopeKey = options.extractScopeKey?.(c);
    if (scopeKey) {
      const tenantResult = consumeKey(`${options.keyPrefix}:scope:${scopeKey}`, now);
      if (!tenantResult.allowed) {
        c.header('Retry-After', String(tenantResult.retryAfterSec));
        c.header('X-RateLimit-Limit', String(options.maxRequests));
        c.header('X-RateLimit-Remaining', '0');
        return c.json(
          {
            error: 'Rate limit exceeded (tenant)',
            code: 'RATE_LIMIT_EXCEEDED',
            retryAfterSeconds: tenantResult.retryAfterSec,
          },
          429,
        );
      }
      remaining = Math.min(remaining, tenantResult.remaining);
    }

    c.header('X-RateLimit-Limit', String(options.maxRequests));
    c.header('X-RateLimit-Remaining', String(remaining));
    await next();
  };
}
