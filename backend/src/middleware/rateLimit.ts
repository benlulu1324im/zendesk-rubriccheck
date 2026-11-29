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

export function extractClientIp(c: Context): string {
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = c.req.header('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'local';
}

/**
 * Dual-key fixed-window rate limiter enforcing both per-IP and per-tenant/subdomain caps
 * to protect /api/* and /webhooks/* against webhook loops and traffic bursts.
 */
export function createRateLimiter(options: RateLimitOptions): MiddlewareHandler {
  const buckets = new Map<string, RateBucket>();
  let opsSincePrune = 0;

  function consumeKey(key: string, now: number): { allowed: boolean; retryAfterSec: number; remaining: number } {
    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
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
      for (const [k, b] of buckets.entries()) {
        if (now >= b.resetAt) buckets.delete(k);
      }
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
