import crypto from 'node:crypto';
import { QuotaExceededError } from '../services/evaluationOrchestrator.js';
import { FallbackCapExceededError } from '../services/geminiDecision.js';

export class AppUserError extends Error {
  constructor(
    public readonly statusCode: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 422 | 502 | 503,
    public readonly userMessage: string,
    public readonly code?: string,
  ) {
    super(userMessage);
    this.name = 'AppUserError';
  }
}

/**
 * Patterns that must NEVER appear in any customer-facing API error message.
 * Prevents leaking internal model/infra names, upstream JSON payloads, or stack traces.
 */
const FORBIDDEN_ERROR_PATTERNS: RegExp[] = [
  /\bgemini\b/i,
  /\bfirestore\b/i,
  /\bcloud[\s_-]*run\b/i,
  /\bgeneration[_-]?config\b/i,
  /\bresponse[_-]?(mime[_-]?type|format|schema)\b/i,
  /\bgenerativelanguage\b/i,
  /\bgoogleapis\b/i,
  /\bv1beta\b/i,
  /\bdecision-1\b/i,
  /\bflash-lite\b/i,
  /\bsandbox\b/i,
  /\bx-goog-api-key\b/i,
  /\bsqlite\b/i,
  /\b(enotfound|econnrefused|econnreset|etimedout|socket hang up)\b/i,
  /\bstack\b|\bat\s+[A-Za-z0-9_$.<>]+\s*\(/i,
  /\{\s*"error"\s*:/i,
  /<\s*html\b/i,
];

export function containsInternalErrorLeak(message: string): boolean {
  return FORBIDDEN_ERROR_PATTERNS.some((re) => re.test(message));
}

export function sanitizeUserMessage(
  rawMessage: string | null | undefined,
  fallback: string,
): string {
  if (!rawMessage) return fallback;
  const cleaned = rawMessage.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 220) return fallback;
  if (cleaned.includes('{') || cleaned.includes('}')) return fallback;
  if (containsInternalErrorLeak(cleaned)) return fallback;
  return cleaned;
}

export function generateRequestId(): string {
  return `req_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * Scrubs any accidentally embedded attachment URLs, tokens, credentials, emails,
 * or PII-like digit sequences from server-side log strings (Zero Ticket Content Storage).
 */
export function scrubSensitiveLogText(raw: string): string {
  return raw
    .replace(/https?:\/\/[^\s"'<>]*\/attachments\/[^\s"'<>]*/gi, '[REDACTED_ATTACHMENT_URL]')
    .replace(/([?&](?:token|key|api_key|access_token|refresh_token|signature|sig|x-amz-signature|x-amz-credential)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [REDACTED]')
    .replace(/\b(AIza[0-9A-Za-z_-]{15,}|sk_live_[0-9A-Za-z]{10,}|ghp_[0-9A-Za-z]{10,}|pdl_(?:live|sdbx)_[A-Za-z0-9_-]{10,})\b/g, '[REDACTED_SECRET]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/\b(?:\d[ -]*?){13,19}\b/g, '[REDACTED_CARD_OR_ID]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED_SSN]');
}

export function logStructuredError(opts: {
  requestId: string;
  route: string;
  status: number;
  err: unknown;
  tenantSubdomain?: string;
  extra?: Record<string, unknown>;
}): void {
  const errObj = opts.err instanceof Error ? opts.err : new Error(String(opts.err));
  console.error(
    JSON.stringify({
      severity: 'ERROR',
      event: 'API_ERROR',
      requestId: opts.requestId,
      route: opts.route,
      status: opts.status,
      tenantSubdomain: opts.tenantSubdomain ?? null,
      errorName: errObj.name,
      errorMessage: scrubSensitiveLogText(errObj.message).slice(0, 1000),
      stack: errObj.stack
        ? scrubSensitiveLogText(errObj.stack.split('\n').slice(0, 8).join('\n'))
        : undefined,
      ...(opts.extra ?? {}),
      timestamp: new Date().toISOString(),
    }),
  );
}

export function buildSanitizedErrorResponse(
  err: unknown,
  opts: {
    requestId: string;
    route: string;
    fallbackMessage: string;
    defaultStatus?: 400 | 500 | 502;
    tenantSubdomain?: string;
  },
): {
  status: 400 | 401 | 402 | 403 | 404 | 409 | 413 | 422 | 500 | 502 | 503;
  body: { error: string; code?: string; requestId: string };
} {
  if (err instanceof QuotaExceededError) {
    return {
      status: 402,
      body: {
        error: 'Monthly ticket evaluation quota reached. Upgrade your plan in Billing to continue.',
        code: 'QUOTA_EXCEEDED',
        requestId: opts.requestId,
      },
    };
  }

  if (err instanceof FallbackCapExceededError) {
    logStructuredError({
      requestId: opts.requestId,
      route: opts.route,
      status: 503,
      err,
      tenantSubdomain: opts.tenantSubdomain,
    });
    return {
      status: 503,
      body: {
        error: 'Automated evaluation is temporarily unavailable. Please try again shortly.',
        code: 'SERVICE_UNAVAILABLE',
        requestId: opts.requestId,
      },
    };
  }

  if (err instanceof AppUserError) {
    if (err.statusCode >= 500) {
      logStructuredError({
        requestId: opts.requestId,
        route: opts.route,
        status: err.statusCode,
        err,
        tenantSubdomain: opts.tenantSubdomain,
      });
    }
    return {
      status: err.statusCode,
      body: {
        error: sanitizeUserMessage(err.userMessage, opts.fallbackMessage),
        ...(err.code ? { code: err.code } : {}),
        requestId: opts.requestId,
      },
    };
  }

  const status = opts.defaultStatus ?? 500;
  logStructuredError({
    requestId: opts.requestId,
    route: opts.route,
    status,
    err,
    tenantSubdomain: opts.tenantSubdomain,
  });

  return {
    status,
    body: {
      error: opts.fallbackMessage,
      requestId: opts.requestId,
    },
  };
}

