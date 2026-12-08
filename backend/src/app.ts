import fs from 'node:fs';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import {
  PLAN_CATALOG,
  RUBRIC_TEMPLATES,
  RubricInputSchema,
  isValidZendeskSubdomain,
  type ScanMode,
} from '@rubriccheck/shared';
import { z } from 'zod';
import type { AppConfig } from './config.js';
import {
  RubricLimitExceededError,
  type Repository,
  type TenantRecord,
} from './db/repository.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import { EvaluationOrchestrator, QuotaExceededError } from './services/evaluationOrchestrator.js';
import {
  GeminiDecisionEngine,
  type FallbackAlertDispatcher,
  type InMemoryAttachment,
} from './services/geminiDecision.js';
import { PaddleBillingService } from './services/paddleBilling.js';
import { ZafAuthService } from './services/zafAuth.js';
import { ZendeskClient } from './services/zendeskClient.js';
import {
  decryptSecret,
  encryptSecret,
  signHs256Jwt,
  verifyHs256Jwt,
  verifyZendeskWebhookSignature,
} from './utils/crypto.js';
import {
  AppUserError,
  buildSanitizedErrorResponse,
  generateRequestId,
  logStructuredError,
} from './utils/errorSanitizer.js';
import {
  MAX_MANUAL_ATTACHMENT_BYTES,
  MAX_MANUAL_TOTAL_BYTES,
  SUPPORTED_MANUAL_MEDIA_MIMES,
  decodeBase64Payload,
  inspectMediaSafety,
  normalizeMimeType,
} from './utils/media.js';

const SAFE_DOC_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;
const NUMERIC_TICKET_ID_REGEX = /^\d{1,20}$/;
const MAX_API_BODY_BYTES = 1 * 1024 * 1024; // 1 MB for standard JSON/webhook routes
const MAX_SIMULATE_BODY_BYTES = 22 * 1024 * 1024; // 22 MB JSON (~15 MB decoded media ceiling)
const MAX_BASE64_PER_FILE_CHARS = Math.ceil((MAX_MANUAL_ATTACHMENT_BYTES * 4) / 3) + 1024;

export interface SessionClaims extends Record<string, unknown> {
  purpose?: 'session';
  tenantId: string;
  subdomain: string;
  userId: string;
  userName: string;
  userRole: 'admin' | 'agent';
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const raw = String(value ?? '');
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

export interface AppDependencies {
  config: AppConfig;
  repo: Repository;
  gemini?: GeminiDecisionEngine;
  zendesk?: ZendeskClient;
  zafAuth?: ZafAuthService;
  billing?: PaddleBillingService;
  fallbackAlertDispatcher?: FallbackAlertDispatcher;
}

const SimulateRequestSchema = z
  .object({
    ticketId: z.string().trim().max(32).optional(),
    assigneeId: z.string().trim().max(64).optional(),
    brandId: z.string().max(32).optional(),
    groupId: z.string().max(32).optional(),
    lastCommentId: z.string().min(1).max(64).default('sim_cmt_1'),
    tags: z.array(z.string().max(64)).max(50).default([]),
    transcriptText: z.string().max(50_000).default(''),
    rubricId: z.string().optional(),
    attachments: z
      .array(
        z.object({
          attachmentId: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_.-]+$/),
          commentId: z.string().trim().max(32).default('1001'),
          filename: z.string().min(1).max(200),
          mimeType: z.string().default('image/png'),
          base64Data: z.string().max(MAX_BASE64_PER_FILE_CHARS).optional(),
        }),
      )
      .max(4)
      .default([]),
  })
  .refine(
    (data) => data.transcriptText.trim().length >= 5 || data.attachments.length > 0,
    {
      message: 'Add a conversation transcript (at least 5 characters) or attach an image/PDF to scan.',
    },
  );

export function createApp(deps: AppDependencies) {
  const { config, repo } = deps;
  const gemini =
    deps.gemini ??
    new GeminiDecisionEngine(config, fetch, repo, deps.fallbackAlertDispatcher);
  const zendesk = deps.zendesk ?? new ZendeskClient(config, repo);
  const zafAuth = deps.zafAuth ?? new ZafAuthService(config);
  const billing = deps.billing ?? new PaddleBillingService(config, repo);
  const orchestrator = new EvaluationOrchestrator(repo, gemini, zendesk);

  const app = new Hono();

  // Global error sanitization — guarantees zero raw upstream API errors, stack traces, or internal terms ever reach clients
  app.onError((err, c) => {
    const requestId = generateRequestId();
    const res = buildSanitizedErrorResponse(err, {
      requestId,
      route: c.req.path,
      fallbackMessage: 'Something went wrong while processing your request. Please try again.',
    });
    return c.json(res.body, res.status);
  });

  // Global HTTP security headers (iframe embedding strictly scoped to Zendesk + self)
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    c.header('Content-Security-Policy', "frame-ancestors 'self' https://*.zendesk.com");
    if (config.nodeEnv === 'production') {
      c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
  });

  // Reject oversized request bodies BEFORE JSON parsing to prevent OOM / heap-exhaustion DoS
  app.use('*', async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const limit =
        c.req.path === '/api/tickets/simulate' ? MAX_SIMULATE_BODY_BYTES : MAX_API_BODY_BYTES;
      const cl = Number.parseInt(c.req.header('content-length') ?? '', 10);
      if (Number.isFinite(cl) && cl > limit) {
        return c.json(
          {
            error:
              c.req.path === '/api/tickets/simulate'
                ? 'Request exceeds the 15 MB combined attachment upload limit.'
                : 'Request payload too large.',
            code: 'PAYLOAD_TOO_LARGE',
          },
          413,
        );
      }
    }
    await next();
  });

  // Strict CORS allowlist (never blindly reflects arbitrary third-party origins)
  let allowedFrontendOrigin = '';
  try {
    allowedFrontendOrigin = new URL(config.frontendUrl).origin;
  } catch {
    allowedFrontendOrigin = '';
  }

  app.use(
    '/api/*',
    cors({
      origin: (origin) => {
        if (!origin) return allowedFrontendOrigin || '*';
        if (allowedFrontendOrigin && origin === allowedFrontendOrigin) return origin;
        if (/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.zendesk\.com$/i.test(origin)) {
          return origin;
        }
        if (
          config.nodeEnv !== 'production' &&
          /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
        ) {
          return origin;
        }
        return '';
      },
      allowHeaders: ['Content-Type', 'Authorization'],
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    }),
  );

  // Per-IP rate limiter on auth/OAuth entrypoints
  app.use(
    '/oauth/*',
    createRateLimiter({
      windowMs: 60_000,
      maxRequests: 60,
      keyPrefix: 'oauth',
    }),
  );
  app.use(
    '/zaf/*',
    createRateLimiter({
      windowMs: 60_000,
      maxRequests: 120,
      keyPrefix: 'zaf',
    }),
  );

  // Per-IP & per-tenant rate limiter on /api/*
  app.use(
    '/api/*',
    createRateLimiter({
      windowMs: 60_000,
      maxRequests: config.rateLimitApiPerMin,
      keyPrefix: 'api',
      extractScopeKey: (c) => {
        const authHeader = c.req.header('authorization') ?? '';
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        if (!token) return null;
        try {
          const claims = verifyHs256Jwt<SessionClaims>(token, config.sessionSecret);
          return claims.tenantId || null;
        } catch {
          return null;
        }
      },
    }),
  );

  // Per-IP & per-subdomain rate limiter on /webhooks/* (prevents webhook storms & retry loops)
  app.use(
    '/webhooks/*',
    createRateLimiter({
      windowMs: 60_000,
      maxRequests: config.rateLimitWebhookPerMin,
      keyPrefix: 'webhook',
      extractScopeKey: (c) => {
        const sub = (c.req.query('subdomain') ?? '').trim().toLowerCase();
        return sub || (c.req.path.includes('paddle') ? 'paddle' : null);
      },
    }),
  );

  // Healthcheck (Cloud Run readiness/liveness)
  app.get('/health', (c) =>
    c.json({
      status: 'ok',
      service: 'rubriccheck-qa',
      vendor: 'Lu Flow',
      supportEmail: 'support@luflow.dev',
      model: config.geminiDecisionModel,
      fallbackModel: config.geminiFallbackModel,
      maxDailyFallbackCalls: config.maxDailyFallbackCalls,
      paddleEnv: config.paddleEnv,
      dbDriver: config.dbDriver,
      firestoreDatabaseId: config.dbDriver === 'firestore' ? config.firestoreDatabaseId : null,
      devMode: config.zendeskDevMode,
      timestamp: new Date().toISOString(),
    }),
  );

  // Helper: extract authenticated session from Bearer token
  async function requireSession(
    c: Context,
  ): Promise<{ claims: SessionClaims; tenant: TenantRecord } | null> {
    const authHeader = c.req.header('authorization') ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) return null;
    try {
      const claims = verifyHs256Jwt<SessionClaims>(token, config.sessionSecret);
      // Prevent JWT purpose-confusion (e.g. OAuth state JWTs signed with same secret)
      if (claims.purpose !== undefined && claims.purpose !== 'session') return null;
      if (typeof claims.tenantId !== 'string' || !SAFE_DOC_ID_REGEX.test(claims.tenantId)) {
        return null;
      }
      const tenant = await repo.getTenantById(claims.tenantId);
      if (!tenant) return null;
      if (
        typeof claims.subdomain !== 'string' ||
        claims.subdomain.trim().toLowerCase() !== tenant.zendeskSubdomain
      ) {
        return null;
      }
      return { claims, tenant };
    } catch {
      return null;
    }
  }

  function isAdmin(claims: SessionClaims): boolean {
    return claims.userRole === 'admin';
  }

  function buildClientQuota(
    tenant: TenantRecord,
    admin: boolean,
    usedOverride?: number,
    limitOverride?: number,
  ):
    | { used: number; limit: number; planTier: TenantRecord['planTier']; exhausted: boolean }
    | { exhausted: boolean } {
    const used = usedOverride ?? tenant.monthlyTicketCount;
    const limit = limitOverride ?? PLAN_CATALOG[tenant.planTier].monthlyTicketLimit;
    const exhausted = used >= limit;
    if (admin) {
      return {
        used,
        limit,
        planTier: tenant.planTier,
        exhausted,
      };
    }
    return { exhausted };
  }

  // ZAF signedUrls entrypoints (POST with RS256 signed JWT in form body `token`)
  async function handleZafSignedEntry(c: Context, view: 'sidebar' | 'dashboard') {
    const body = await c.req.parseBody();
    const token = typeof body['token'] === 'string' ? body['token'] : '';
    if (!token) {
      return c.text('Missing Zendesk signedUrls JWT token', 400);
    }
    try {
      const verified = await zafAuth.verifySignedUrlJwt(token);
      const tenant = await repo.getOrCreateTenant(verified.subdomain);
      const userProfile = await zendesk.fetchUserProfile(tenant, verified.userId);
      const resolvedName =
        userProfile.name ||
        (verified.name && verified.name !== 'Zendesk Agent' ? verified.name : 'Zendesk Agent');
      const sessionToken = signHs256Jwt<SessionClaims>(
        {
          purpose: 'session',
          tenantId: tenant.id,
          subdomain: tenant.zendeskSubdomain,
          userId: verified.userId,
          userName: resolvedName,
          userRole: userProfile.role,
        },
        config.sessionSecret,
        60 * 60 * 4,
      );
      const incomingQuery = new URL(c.req.url).searchParams;
      const redirectParams = new URLSearchParams({
        view,
        embed: '1',
        subdomain: tenant.zendeskSubdomain,
      });
      const rawOrigin = incomingQuery.get('origin');
      const expectedOrigin = `https://${tenant.zendeskSubdomain}.zendesk.com`;
      const appGuid = incomingQuery.get('app_guid');
      const colorScheme = incomingQuery.get('colorScheme');
      if (rawOrigin && rawOrigin.trim().toLowerCase() === expectedOrigin) {
        redirectParams.set('origin', expectedOrigin);
      }
      if (appGuid && /^[A-Za-z0-9_-]{1,80}$/.test(appGuid)) {
        redirectParams.set('app_guid', appGuid);
      }
      if (colorScheme === 'dark' || colorScheme === 'light') {
        redirectParams.set('colorScheme', colorScheme);
      }
      const targetUrl = `${config.frontendUrl}/?${redirectParams.toString()}#session=${encodeURIComponent(sessionToken)}`;
      return c.redirect(targetUrl, 302);
    } catch (err) {
      logStructuredError({
        requestId: generateRequestId(),
        route: `/zaf/${view}`,
        status: 401,
        err,
      });
      return c.text('Unable to verify Zendesk app session. Please reload the page.', 401);
    }
  }

  app.post('/zaf/sidebar', (c) => handleZafSignedEntry(c, 'sidebar'));
  app.post('/zaf/dashboard', (c) => handleZafSignedEntry(c, 'dashboard'));

  // Dev/Preview session bootstrap (strictly blocked with 403 unless ZENDESK_DEV_MODE=true)
  app.post('/api/session/dev', async (c) => {
    if (!config.zendeskDevMode) {
      return c.json({ error: 'Dev session endpoint disabled in production' }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      subdomain?: string;
      userName?: string;
      userRole?: 'admin' | 'agent';
    };
    const subdomain = (body.subdomain || 'acme-support').toLowerCase().replace(/[^a-z0-9-]/g, '');
    const tenant = await repo.getOrCreateTenant(subdomain);
    const userRole: 'admin' | 'agent' = body.userRole === 'agent' ? 'agent' : 'admin';
    const token = signHs256Jwt<SessionClaims>(
      {
        purpose: 'session',
        tenantId: tenant.id,
        subdomain: tenant.zendeskSubdomain,
        userId: userRole === 'agent' ? 'dev_agent_1' : 'dev_admin_1',
        userName: body.userName || (userRole === 'agent' ? 'Support Agent' : 'QA Lead'),
        userRole,
      },
      config.sessionSecret,
      60 * 60 * 12,
    );
    return c.json({
      token,
      subdomain: tenant.zendeskSubdomain,
      planTier: tenant.planTier,
      userRole,
    });
  });

  // Zendesk Global OAuth 2.0 Flow
  app.get('/oauth/zendesk/start', async (c) => {
    const subdomain = (c.req.query('subdomain') ?? '').trim().toLowerCase();
    if (!subdomain || !isValidZendeskSubdomain(subdomain)) {
      return c.json({ error: 'Valid Zendesk subdomain is required' }, 400);
    }
    const state = signHs256Jwt({ subdomain, purpose: 'zendesk_oauth' }, config.sessionSecret, 600);
    const authorizeUrl = zendesk.buildAuthorizeUrl(subdomain, state);
    return c.redirect(authorizeUrl, 302);
  });

  app.get('/oauth/zendesk/callback', async (c) => {
    const code = c.req.query('code') ?? '';
    const state = c.req.query('state') ?? '';
    const oauthErr = c.req.query('error');
    if (oauthErr) {
      return c.text(`Zendesk OAuth authorization declined: ${oauthErr}`, 400);
    }
    if (!code || !state) {
      return c.text('Missing code or state parameter', 400);
    }

    try {
      const verifiedState = verifyHs256Jwt<{ subdomain: string; purpose: string }>(
        state,
        config.sessionSecret,
      );
      if (verifiedState.purpose !== 'zendesk_oauth') {
        throw new Error('Invalid OAuth state purpose');
      }
      const cleanSubdomain = (verifiedState.subdomain ?? '').trim().toLowerCase();
      if (!isValidZendeskSubdomain(cleanSubdomain)) {
        throw new Error('Invalid Zendesk subdomain in OAuth state');
      }
      const tenant = await repo.getOrCreateTenant(cleanSubdomain);
      const tokens = await zendesk.exchangeCodeForTokens(cleanSubdomain, code);
      const expiresAt = new Date(Date.now() + tokens.expiresInSec * 1000).toISOString();

      await repo.updateTenantOAuth(tenant.id, {
        accessTokenEnc: encryptSecret(tokens.accessToken, config.encryptionKey),
        refreshTokenEnc: tokens.refreshToken
          ? encryptSecret(tokens.refreshToken, config.encryptionKey)
          : null,
        expiresAt,
      });

      const refreshedTenant = (await repo.getTenantById(tenant.id))!;
      let webhookNote = 'connected';
      try {
        await zendesk.provisionEventWebhook(refreshedTenant);
      } catch (whErr) {
        logStructuredError({
          requestId: generateRequestId(),
          route: '/oauth/zendesk/callback',
          status: 500,
          err: whErr,
          tenantSubdomain: verifiedState.subdomain,
        });
        webhookNote = 'connected (webhook setup pending)';
      }

      const postMessageTarget = allowedFrontendOrigin || '*';
      return c.html(
        `<!doctype html><html><body style="font-family:system-ui;padding:32px;max-width:480px;margin:auto">
          <h2>RubricCheck QA by Lu Flow — Connected</h2>
          <p>Subdomain <strong>${cleanSubdomain}.zendesk.com</strong> authorized (${webhookNote}).</p>
          <p>You can close this window and return to Zendesk.</p>
          <script>if (window.opener) { window.opener.postMessage({ type: 'rubriccheck_oauth_done' }, ${JSON.stringify(postMessageTarget)}); }</script>
        </body></html>`,
      );
    } catch (err) {
      logStructuredError({
        requestId: generateRequestId(),
        route: '/oauth/zendesk/callback',
        status: 400,
        err,
      });
      return c.text('Zendesk authorization could not be completed. Please try connecting again.', 400);
    }
  });

  // Dashboard & Overview API
  app.get('/api/dashboard/overview', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    const overview = await repo.getDashboardOverview(auth.tenant.id);
    return c.json({
      ...overview,
      currentUser: {
        role: auth.claims.userRole === 'admin' ? 'admin' : 'agent',
        name: auth.claims.userName,
      },
    });
  });

  app.get('/api/dashboard/export.csv', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    if (!isAdmin(auth.claims)) {
      return c.json({ error: 'Admin permissions are required to export workspace CSV reports.' }, 403);
    }
    if (!PLAN_CATALOG[auth.tenant.planTier].csvExport) {
      return c.json({ error: 'CSV export requires Growth or Scale plan' }, 403);
    }
    const rows = await repo.listEvaluations(auth.tenant.id, 500);
    const header = [
      'evaluated_at',
      'ticket_id',
      'assignee_id',
      'rubric',
      'scan_mode',
      'score',
      'status',
      'pii_detected',
      'pii_severity',
      'coaching_priority',
    ].join(',');
    const csvLines = rows.map((r) => {
      const isPiiOnly = r.scanMode === 'pii_only';
      const statusLabel = isPiiOnly
        ? r.piiDetected
          ? 'PII_FLAGGED'
          : 'PII_CLEAN'
        : r.hasCriticalFail
          ? 'CRITICAL_FAIL'
          : r.passed
            ? 'PASS'
            : 'REVIEW';
      return [
        escapeCsvCell(r.evaluatedAt),
        escapeCsvCell(r.ticketId),
        escapeCsvCell(r.assigneeId),
        escapeCsvCell(r.rubricName),
        escapeCsvCell(isPiiOnly ? 'pii_only' : 'full'),
        isPiiOnly ? '' : escapeCsvCell(r.overallScore),
        escapeCsvCell(statusLabel),
        escapeCsvCell(r.piiDetected ? 'YES' : 'NO'),
        escapeCsvCell(r.piiSeverity),
        escapeCsvCell(r.coachingPriority),
      ].join(',');
    });
    const csvBody = `\uFEFF${[header, ...csvLines].join('\r\n')}`;
    return new Response(csvBody, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="rubriccheck-${auth.tenant.zendeskSubdomain}.csv"`,
      },
    });
  });

  // Rubrics CRUD (including Scale Multi-Brand / Group Routing gate & Admin RBAC)
  app.get('/api/rubrics/templates', (c) => c.json({ templates: RUBRIC_TEMPLATES }));

  app.get('/api/rubrics', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    const rubrics = await repo.listRubrics(auth.tenant.id);
    return c.json({
      rubrics,
      limits: PLAN_CATALOG[auth.tenant.planTier],
      canManageRubrics: isAdmin(auth.claims),
    });
  });

  function formatRubricValidationError(
    issues: Array<{ path: PropertyKey[]; message: string }>,
  ): string {
    const first = issues[0];
    if (!first) return 'Please check your rubric fields and try again.';
    const [root, idx, sub] = first.path;
    if (root === 'name') {
      return 'Rubric name must be between 2 and 80 characters.';
    }
    if (root === 'passScoreThreshold') {
      return 'Pass threshold must be a number between 0 and 100.';
    }
    if (root === 'excludeTags') {
      return 'Exclude tags may only contain letters, numbers, underscores, hyphens, or dots (no spaces).';
    }
    if (root === 'brandIds') {
      return 'Brand IDs may only contain letters, numbers, underscores, or hyphens (no spaces).';
    }
    if (root === 'groupIds') {
      return 'Group IDs may only contain letters, numbers, underscores, or hyphens (no spaces).';
    }
    if (root === 'criteria') {
      if (typeof idx === 'number') {
        const n = idx + 1;
        if (sub === 'label') return `Criterion #${n} label is required (1–80 characters).`;
        if (sub === 'instructions')
          return `Criterion #${n} evaluation instruction must be between 5 and 600 characters.`;
        if (sub === 'weight') return `Criterion #${n} weight must be between 1 and 100.`;
      }
      return first.message || 'Please check your rubric criteria.';
    }
    if (root === 'piiConfig') {
      return first.message || 'Please check your PII guardrail settings.';
    }
    return first.message || 'Please check your rubric fields and try again.';
  }

  app.post('/api/rubrics', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    if (!isAdmin(auth.claims)) {
      return c.json({ error: 'Admin permissions are required to manage rubrics.' }, 403);
    }
    const limits = PLAN_CATALOG[auth.tenant.planTier];
    const parsed = RubricInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          error: formatRubricValidationError(parsed.error.issues),
          details: parsed.error.flatten(),
        },
        400,
      );
    }
    if (parsed.data.criteria.length > limits.maxCriteriaPerRubric) {
      return c.json(
        {
          error: `Your ${limits.name} plan allows up to ${limits.maxCriteriaPerRubric} criteria per rubric.`,
        },
        403,
      );
    }
    if (!limits.autoRedact && parsed.data.piiConfig.autoRedactEnabled) {
      return c.json(
        { error: 'Automatic PII redaction requires the Growth or Scale plan.' },
        403,
      );
    }
    if (
      !limits.multiBrand &&
      (parsed.data.brandIds.length > 0 || parsed.data.groupIds.length > 0)
    ) {
      return c.json(
        { error: 'Multi-Brand and Group rubric routing requires the Scale plan.' },
        403,
      );
    }
    try {
      const created = await repo.createRubric(auth.tenant.id, parsed.data, {
        maxRubrics: limits.maxRubrics,
      });
      return c.json({ rubric: created }, 201);
    } catch (err) {
      if (err instanceof RubricLimitExceededError) {
        return c.json(
          { error: `Your ${limits.name} plan allows up to ${limits.maxRubrics} rubric(s). Upgrade to add more.` },
          403,
        );
      }
      throw err;
    }
  });

  app.put('/api/rubrics/:id', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    if (!isAdmin(auth.claims)) {
      return c.json({ error: 'Admin permissions are required to manage rubrics.' }, 403);
    }
    const rubricId = c.req.param('id');
    if (!SAFE_DOC_ID_REGEX.test(rubricId)) {
      return c.json({ error: 'Invalid rubric ID' }, 400);
    }
    const parsed = RubricInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          error: formatRubricValidationError(parsed.error.issues),
          details: parsed.error.flatten(),
        },
        400,
      );
    }
    const limits = PLAN_CATALOG[auth.tenant.planTier];
    if (parsed.data.criteria.length > limits.maxCriteriaPerRubric) {
      return c.json(
        { error: `Maximum ${limits.maxCriteriaPerRubric} criteria allowed on ${limits.name} plan.` },
        403,
      );
    }
    if (!limits.autoRedact && parsed.data.piiConfig.autoRedactEnabled) {
      return c.json(
        { error: 'Automatic PII redaction requires the Growth or Scale plan.' },
        403,
      );
    }
    if (
      !limits.multiBrand &&
      (parsed.data.brandIds.length > 0 || parsed.data.groupIds.length > 0)
    ) {
      return c.json(
        { error: 'Multi-Brand and Group rubric routing requires the Scale plan.' },
        403,
      );
    }
    const updated = await repo.updateRubric(auth.tenant.id, rubricId, parsed.data);
    if (!updated) return c.json({ error: 'Rubric not found' }, 404);
    return c.json({ rubric: updated });
  });

  app.delete('/api/rubrics/:id', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    if (!isAdmin(auth.claims)) {
      return c.json({ error: 'Admin permissions are required to manage rubrics.' }, 403);
    }
    const rubricId = c.req.param('id');
    if (!SAFE_DOC_ID_REGEX.test(rubricId)) {
      return c.json({ error: 'Invalid rubric ID' }, 400);
    }
    const ok = await repo.deleteRubric(auth.tenant.id, rubricId);
    if (!ok) return c.json({ error: 'Cannot delete the only active rubric' }, 400);
    return c.json({ deleted: true });
  });

  // Ticket Evaluation & One-Click PII Redaction APIs
  app.get('/api/tickets/:ticketId/evaluation', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    const ticketId = c.req.param('ticketId');
    if (!SAFE_DOC_ID_REGEX.test(ticketId)) {
      return c.json({ error: 'Invalid ticket ID' }, 400);
    }
    const admin = isAdmin(auth.claims);
    const [evaluation, piiFindings] = await Promise.all([
      repo.getLatestEvaluationForTicket(auth.tenant.id, ticketId),
      repo.listPiiFindingsForTicket(auth.tenant.id, ticketId),
    ]);
    return c.json({
      evaluation,
      piiFindings,
      currentUser: {
        role: admin ? 'admin' : 'agent',
        name: auth.claims.userName,
      },
      quota: buildClientQuota(auth.tenant, admin),
    });
  });

  app.post('/api/tickets/:ticketId/evaluate', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    const admin = isAdmin(auth.claims);
    const ticketId = c.req.param('ticketId');
    if (!NUMERIC_TICKET_ID_REGEX.test(ticketId)) {
      return c.json({ error: 'Valid numeric Zendesk ticket ID is required' }, 400);
    }
    const body = (await c.req.json().catch(() => ({}))) as { rubricId?: string };
    if (body.rubricId && !SAFE_DOC_ID_REGEX.test(body.rubricId)) {
      return c.json({ error: 'Invalid rubric ID' }, 400);
    }

    try {
      if (auth.tenant.oauthConnected) {
        const outcome = await orchestrator.evaluateLiveZendeskTicket(auth.tenant, ticketId, {
          rubricId: body.rubricId,
          triggerSource: 'manual',
          scanMode: 'full',
        });
        return c.json({
          ...outcome,
          quota: buildClientQuota(auth.tenant, admin, outcome.quota.used, outcome.quota.limit),
        });
      }
      return c.json(
        {
          error: admin
            ? 'Zendesk workspace is not connected yet. Connect Zendesk in Billing to enable live ticket scans.'
            : 'Zendesk workspace is not connected yet. Contact your Zendesk admin to connect the app.',
        },
        409,
      );
    } catch (err) {
      if (err instanceof QuotaExceededError && !admin) {
        return c.json(
          {
            error: 'Monthly evaluation limit reached · Contact your Zendesk admin',
            code: 'QUOTA_EXCEEDED',
            requestId: generateRequestId(),
          },
          402,
        );
      }
      const res = buildSanitizedErrorResponse(err, {
        requestId: generateRequestId(),
        route: '/api/tickets/:ticketId/evaluate',
        fallbackMessage: 'Scan could not be completed right now. Please try again.',
        tenantSubdomain: auth.tenant.zendeskSubdomain,
      });
      return c.json(res.body, res.status);
    }
  });

  // On-demand Multimodal Manual Scan Endpoint (accepts transcript and/or real base64 image/PDF in RAM)
  app.post('/api/tickets/simulate', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    const parsed = SimulateRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return c.json(
        {
          error:
            firstIssue ||
            'Add a conversation transcript or attach a valid PNG, JPG, WebP, or PDF file.',
        },
        400,
      );
    }

    const requestId = generateRequestId();

    try {
      const attachments: InMemoryAttachment[] = [];
      let totalAttachmentBytes = 0;
      for (const a of parsed.data.attachments) {
        const mime = normalizeMimeType(a.mimeType);
        if (!SUPPORTED_MANUAL_MEDIA_MIMES.has(mime)) {
          throw new AppUserError(
            400,
            'Unsupported file format. Please attach a PNG, JPG, WebP, or PDF file.',
            'UNSUPPORTED_FILE_TYPE',
          );
        }

        let bytes: Buffer;
        if (a.base64Data && a.base64Data.trim().length > 0) {
          bytes = decodeBase64Payload(a.base64Data);
        } else if (!config.geminiApiKey) {
          // Offline unit/dev mode only (never sent to live AI endpoints)
          bytes = Buffer.from('simulated-media');
        } else {
          throw new AppUserError(
            400,
            'Attached file appears empty. Please re-upload the image or PDF and try again.',
            'EMPTY_ATTACHMENT',
          );
        }

        if (bytes.byteLength === 0) {
          throw new AppUserError(
            400,
            'Attached file appears empty. Please re-upload the image or PDF and try again.',
            'EMPTY_ATTACHMENT',
          );
        }

        if (bytes.byteLength > MAX_MANUAL_ATTACHMENT_BYTES) {
          throw new AppUserError(
            413,
            'Attachment exceeds the 12 MB size limit. Please upload a smaller file.',
            'ATTACHMENT_TOO_LARGE',
          );
        }

        totalAttachmentBytes += bytes.byteLength;
        if (totalAttachmentBytes > MAX_MANUAL_TOTAL_BYTES) {
          throw new AppUserError(
            413,
            'Combined attachments exceed the 15 MB scan limit. Please upload fewer or smaller files.',
            'TOTAL_ATTACHMENTS_TOO_LARGE',
          );
        }

        if (config.geminiApiKey) {
          const safety = inspectMediaSafety(bytes, mime);
          if (!safety.ok) {
            throw new AppUserError(400, safety.message, safety.code);
          }
        }

        attachments.push({
          attachmentId: a.attachmentId,
          commentId: a.commentId,
          filename: a.filename,
          contentUrl: '',
          mimeType: mime,
          bytes,
        });
      }

      if (parsed.data.ticketId && !SAFE_DOC_ID_REGEX.test(parsed.data.ticketId)) {
        throw new AppUserError(400, 'Ticket ID may only contain letters, numbers, underscores, or hyphens.', 'INVALID_TICKET_ID');
      }
      if (parsed.data.rubricId && !SAFE_DOC_ID_REGEX.test(parsed.data.rubricId)) {
        throw new AppUserError(400, 'Invalid rubric ID.', 'INVALID_RUBRIC_ID');
      }

      const ticketId =
        parsed.data.ticketId && parsed.data.ticketId.length > 0
          ? parsed.data.ticketId
          : `manual_${Date.now().toString(36)}`;
      const assigneeId =
        parsed.data.assigneeId && parsed.data.assigneeId.length > 0
          ? parsed.data.assigneeId
          : 'unassigned';
      const isPiiOnly = parsed.data.transcriptText.trim().length === 0 && attachments.length > 0;
      const transcriptText = isPiiOnly ? '' : parsed.data.transcriptText;

      const admin = isAdmin(auth.claims);
      const outcome = await orchestrator.evaluateBundle(auth.tenant, {
        ticketId,
        assigneeId,
        brandId: parsed.data.brandId ?? null,
        groupId: parsed.data.groupId ?? null,
        lastCommentId: parsed.data.lastCommentId,
        attachmentIds: attachments.map((a) => a.attachmentId),
        tags: parsed.data.tags,
        transcriptText,
        attachments,
        rubricId: parsed.data.rubricId,
        writeBackToZendesk: false,
        triggerSource: 'simulate',
        scanMode: isPiiOnly ? 'pii_only' : 'full',
      });
      return c.json({
        ...outcome,
        quota: buildClientQuota(auth.tenant, admin, outcome.quota.used, outcome.quota.limit),
      });
    } catch (err) {
      if (err instanceof QuotaExceededError && !isAdmin(auth.claims)) {
        return c.json(
          {
            error: 'Monthly evaluation limit reached · Contact your Zendesk admin',
            code: 'QUOTA_EXCEEDED',
            requestId,
          },
          402,
        );
      }
      const res = buildSanitizedErrorResponse(err, {
        requestId,
        route: '/api/tickets/simulate',
        fallbackMessage: 'Scan could not be completed right now. Please try again.',
        tenantSubdomain: auth.tenant.zendeskSubdomain,
      });
      return c.json(res.body, res.status);
    }
  });

  // One-click PII Attachment Redaction (resolves fresh content_url transiently in RAM from Zendesk)
  app.post('/api/pii/:findingId/redact', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    const findingId = c.req.param('findingId');
    if (!SAFE_DOC_ID_REGEX.test(findingId)) {
      return c.json({ error: 'Invalid PII finding ID' }, 400);
    }
    const finding = await repo.getPiiFindingById(auth.tenant.id, findingId);
    if (!finding) return c.json({ error: 'PII finding not found' }, 404);
    if (finding.status === 'redacted') {
      return c.json({ finding, alreadyRedacted: true });
    }

    const isLiveZendeskAttachment =
      auth.tenant.oauthConnected &&
      finding.commentId !== '0' &&
      /^\d+$/.test(finding.ticketId) &&
      /^\d+$/.test(finding.commentId) &&
      /^\d+$/.test(finding.attachmentId);

    if (isLiveZendeskAttachment) {
      try {
        const freshUrl = await zendesk.resolveAttachmentUrl(
          auth.tenant,
          finding.ticketId,
          finding.commentId,
          finding.attachmentId,
        );
        await zendesk.redactAttachment(
          auth.tenant,
          finding.ticketId,
          finding.commentId,
          freshUrl,
        );
      } catch (err) {
        const res = buildSanitizedErrorResponse(err, {
          requestId: generateRequestId(),
          route: '/api/pii/:findingId/redact',
          fallbackMessage: 'Unable to redact this attachment in Zendesk right now. Please try again.',
          defaultStatus: 502,
          tenantSubdomain: auth.tenant.zendeskSubdomain,
        });
        return c.json(res.body, res.status);
      }
    }

    const updated = await repo.markPiiFindingStatus(
      auth.tenant.id,
      finding.id,
      'redacted',
      auth.claims.userName,
    );

    // Sync Zendesk tags & audit note: remove rc_pii_exposed only when zero open PII findings remain on this ticket
    if (isLiveZendeskAttachment) {
      try {
        const [defRubric, ticketFindings] = await Promise.all([
          repo.getDefaultRubric(auth.tenant.id),
          repo.listPiiFindingsForTicket(auth.tenant.id, finding.ticketId),
        ]);
        const hasRemainingOpenPii = ticketFindings.some((f) => f.status === 'flagged');
        await zendesk.applyTicketTagsAndNote(auth.tenant, finding.ticketId, {
          additionalTags: [defRubric.autoTagConfig.redactedTag],
          removeTags: hasRemainingOpenPii ? [] : [defRubric.autoTagConfig.piiTag],
          internalNote: [
            '[RubricCheck PII Guardrail] Attachment redacted',
            `Attachment #${finding.attachmentId} permanently removed by ${auth.claims.userName}.`,
          ].join('\n'),
        });
      } catch (tagErr) {
        console.warn(
          `[zendesk] Post-redaction tag sync failed for ${auth.tenant.zendeskSubdomain}#${finding.ticketId}:`,
          (tagErr as Error).message,
        );
      }
    }

    return c.json({ finding: updated });
  });

  app.post('/api/pii/:findingId/dismiss', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    const findingId = c.req.param('findingId');
    if (!SAFE_DOC_ID_REGEX.test(findingId)) {
      return c.json({ error: 'Invalid PII finding ID' }, 400);
    }
    const updated = await repo.markPiiFindingStatus(
      auth.tenant.id,
      findingId,
      'dismissed',
      auth.claims.userName,
    );
    if (!updated) return c.json({ error: 'PII finding not found' }, 404);

    if (auth.tenant.oauthConnected && /^\d+$/.test(updated.ticketId)) {
      try {
        const [defRubric, ticketFindings] = await Promise.all([
          repo.getDefaultRubric(auth.tenant.id),
          repo.listPiiFindingsForTicket(auth.tenant.id, updated.ticketId),
        ]);
        const hasRemainingOpenPii = ticketFindings.some((f) => f.status === 'flagged');
        if (!hasRemainingOpenPii && defRubric.autoTagConfig.writeTagsToZendesk) {
          await zendesk.applyTicketTagsAndNote(auth.tenant, updated.ticketId, {
            removeTags: [defRubric.autoTagConfig.piiTag],
          });
        }
      } catch {
        // Non-blocking tag sync
      }
    }
    return c.json({ finding: updated });
  });

  // Billing Config & Paddle Customer Portal (Admin RBAC)
  app.get('/api/billing/config', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    const admin = isAdmin(auth.claims);
    const syncedTenant = await billing.syncScheduledCancelStateIfNeeded(auth.tenant);
    const base = billing.getClientCheckoutConfig(syncedTenant);
    return c.json({
      ...base,
      canManageBilling: admin,
      checkoutUrl: admin ? base.checkoutUrl : '',
      clientToken: admin ? base.clientToken : '',
      hasPortalAccess: admin && base.hasPortalAccess,
    });
  });

  app.post('/api/billing/portal', async (c) => {
    const auth = await requireSession(c);
    if (!auth) return c.json({ error: 'Unauthorized' }, 401);
    if (!isAdmin(auth.claims)) {
      return c.json({ error: 'Admin permissions are required to manage billing.' }, 403);
    }
    try {
      const url = await billing.createCustomerPortalUrl(auth.tenant);
      return c.json({ url });
    } catch (err) {
      const res = buildSanitizedErrorResponse(err, {
        requestId: generateRequestId(),
        route: '/api/billing/portal',
        fallbackMessage: 'Unable to open billing portal right now. Please try again.',
        defaultStatus: 400,
        tenantSubdomain: auth.tenant.zendeskSubdomain,
      });
      return c.json(res.body, res.status);
    }
  });

  // Deduplicate rapid concurrent Zendesk event bursts per (tenantId:ticketId)
  const inflightTicketScans = new Map<string, Promise<unknown>>();

  /**
   * Zendesk Event Webhook Receiver:
   * - Real-time PII scan immediately on `attachment_linked_to_comment` (and comments with attachments).
   * - Full automated QA rubric scan on `status_changed` to `solved` or `closed`.
   * - Skips plain mid-thread text replies (`comment_added` without attachments) to protect tenant quota.
   * - Guards against self-posted `[RubricCheck PII Guardrail]` internal notes and uses distributed
   *   Firestore invocation idempotency + exact SHA-256 fingerprint cache.
   */
  app.post('/webhooks/zendesk', async (c) => {
    const rawBody = await c.req.text();
    const subdomain = (c.req.query('subdomain') ?? '').trim().toLowerCase();
    if (!subdomain || !isValidZendeskSubdomain(subdomain)) {
      return c.json({ error: 'Valid subdomain query param is required' }, 400);
    }

    const tenant = await repo.getTenantBySubdomain(subdomain);
    if (!tenant) return c.json({ error: 'Unknown tenant' }, 404);

    if (tenant.webhookSecretEnc) {
      const secret = decryptSecret(tenant.webhookSecretEnc, config.encryptionKey);
      const valid = verifyZendeskWebhookSignature({
        signature: c.req.header('x-zendesk-webhook-signature'),
        timestamp: c.req.header('x-zendesk-webhook-signature-timestamp'),
        rawBody,
        signingSecret: secret,
      });
      if (!valid) {
        return c.json({ error: 'Invalid Zendesk webhook signature' }, 401);
      }
    } else if (config.nodeEnv === 'production' || !config.zendeskDevMode) {
      // Fail-closed: NEVER accept unsigned Zendesk webhooks when signing secret is not provisioned
      return c.json({ error: 'Webhook signing secret not configured for tenant' }, 401);
    }

    // Distributed idempotency guard for Zendesk retry deliveries carrying the same invocation ID
    const invocationId = (c.req.header('x-zendesk-webhook-invocation-id') ?? '').trim();
    if (invocationId) {
      const isNewInvocation = await repo.recordZendeskWebhookInvocationIfNew(
        tenant.id,
        invocationId,
        10 * 60 * 1000,
      );
      if (!isNewInvocation) {
        return c.json({ ok: true, duplicate: true });
      }
    }

    let payload: {
      type?: string;
      subject?: string;
      detail?: {
        id?: string | number;
        ticket_id?: string | number;
        status?: string;
        comment?: { body?: string; attachments?: unknown[] };
      };
      event?: {
        attachment_id?: string | number;
        current?: string;
        comment?: { body?: string; attachments?: unknown[] };
      };
    };
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'Malformed webhook JSON payload' }, 400);
    }

    const subjectTicketId = payload.subject?.startsWith('zen:ticket:')
      ? payload.subject.slice('zen:ticket:'.length)
      : null;
    const ticketId = payload.detail?.id
      ? String(payload.detail.id)
      : payload.detail?.ticket_id
        ? String(payload.detail.ticket_id)
        : subjectTicketId;
    if (!ticketId || !NUMERIC_TICKET_ID_REGEX.test(ticketId)) {
      return c.json({ ok: true, ignored: true });
    }

    // Never loop on RubricCheck's own internal PII warning / redaction audit notes
    const commentBody = payload.event?.comment?.body ?? payload.detail?.comment?.body ?? '';
    if (
      payload.type === 'zen:event-type:ticket.comment_added' &&
      commentBody.includes('[RubricCheck PII Guardrail]')
    ) {
      return c.json({ ok: true, ignored: true, reason: 'self_note' });
    }

    if (payload.type === 'zen:event-type:ticket.attachment_redacted_from_comment') {
      const attId = payload.event?.attachment_id ? String(payload.event.attachment_id) : null;
      if (attId) {
        await repo.markPiiFindingRedactedByAttachment(tenant.id, ticketId, attId, 'Zendesk Native');
        if (tenant.oauthConnected) {
          try {
            const [defRubric, ticketFindings] = await Promise.all([
              repo.getDefaultRubric(tenant.id),
              repo.listPiiFindingsForTicket(tenant.id, ticketId),
            ]);
            const hasRemainingOpenPii = ticketFindings.some((f) => f.status === 'flagged');
            if (defRubric.autoTagConfig.writeTagsToZendesk) {
              await zendesk.applyTicketTagsAndNote(tenant, ticketId, {
                additionalTags: [defRubric.autoTagConfig.redactedTag],
                removeTags: hasRemainingOpenPii ? [] : [defRubric.autoTagConfig.piiTag],
              });
            }
          } catch {
            // Non-blocking native redaction tag sync
          }
        }
      }
      return c.json({ ok: true, syncedRedaction: true });
    }

    const isAttachmentEvent = payload.type === 'zen:event-type:ticket.attachment_linked_to_comment';
    const commentAttachments =
      payload.event?.comment?.attachments ?? payload.detail?.comment?.attachments ?? [];
    const isCommentWithAttachment =
      payload.type === 'zen:event-type:ticket.comment_added' &&
      Array.isArray(commentAttachments) &&
      commentAttachments.length > 0;
    const currentStatus = String(payload.event?.current ?? '').toLowerCase();
    const detailStatus = String(payload.detail?.status ?? '').toLowerCase();
    const isSolvedOrClosed =
      payload.type === 'zen:event-type:ticket.status_changed' &&
      (currentStatus === 'solved' ||
        currentStatus === 'closed' ||
        detailStatus === 'solved' ||
        detailStatus === 'closed');

    const shouldEvaluate = isAttachmentEvent || isCommentWithAttachment || isSolvedOrClosed;

    if (!shouldEvaluate) {
      return c.json({ ok: true, queued: false, reason: 'awaiting_solved_or_attachment' });
    }

    if (!tenant.oauthConnected) {
      return c.json({ ok: true, queued: false, reason: 'oauth_not_connected' });
    }

    const ticketIsSolvedOrClosed =
      isSolvedOrClosed || detailStatus === 'solved' || detailStatus === 'closed';
    const webhookScanMode: ScanMode = ticketIsSolvedOrClosed ? 'full' : 'pii_only';

    const scanKey = `${tenant.id}:${ticketId}:${webhookScanMode}`;
    if (inflightTicketScans.has(scanKey) && !isAttachmentEvent) {
      return c.json({ ok: true, deduplicated: true });
    }

    let quotaExceeded = false;
    const evalPromise = orchestrator
      .evaluateLiveZendeskTicket(tenant, ticketId, {
        triggerSource: 'webhook',
        scanMode: webhookScanMode,
      })
      .catch((err) => {
        if (err instanceof QuotaExceededError) {
          quotaExceeded = true;
          console.warn(
            JSON.stringify({
              severity: 'WARNING',
              event: 'QUOTA_EXCEEDED_WEBHOOK_SKIPPED',
              subdomain,
              ticketId,
              used: err.used,
              limit: err.limit,
              planTier: err.planTier,
              timestamp: new Date().toISOString(),
            }),
          );
          return null;
        }
        logStructuredError({
          requestId: generateRequestId(),
          route: '/webhooks/zendesk',
          status: 500,
          err,
          tenantSubdomain: subdomain,
          extra: { ticketId },
        });
        return null;
      })
      .finally(() => {
        if (inflightTicketScans.get(scanKey) === evalPromise) {
          inflightTicketScans.delete(scanKey);
        }
      });
    inflightTicketScans.set(scanKey, evalPromise);

    // Await within Zendesk's webhook SLA so Cloud Run keeps CPU active until evaluation + writeback finish
    const finished = await Promise.race([
      evalPromise.then((res) => ({
        completed: res !== null,
        cached: Boolean(res?.cached),
        skipped: Boolean(res?.skipped) || quotaExceeded,
        ...(quotaExceeded ? { reason: 'quota_exceeded' } : {}),
      })),
      new Promise<{ completed: boolean; cached: boolean; skipped: boolean }>((resolve) =>
        setTimeout(() => resolve({ completed: false, cached: false, skipped: false }), 7_500),
      ),
    ]);
    return c.json({ ok: true, queued: true, ...finished });
  });

  // Paddle Billing Webhook Receiver (Sandbox in dev, Live only after explicit approval)
  app.post('/webhooks/paddle', async (c) => {
    const rawBody = await c.req.text();
    const result = await billing.handleWebhook(rawBody, c.req.header('paddle-signature'));
    if (!result.accepted) {
      return c.json({ error: result.reason ?? 'Webhook rejected' }, 401);
    }
    return c.json({ ok: true, ...result });
  });

  // Serve built frontend static files when running in unified single-container mode (Cloud Run)
  const frontendDist = path.resolve(process.cwd(), 'frontend', 'dist');
  if (fs.existsSync(frontendDist)) {
    app.get('*', (c) => {
      const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
      const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(frontendDist, safePath);
      const filePath =
        fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()
          ? fullPath
          : path.join(frontendDist, 'index.html');
      const ext = path.extname(filePath).toLowerCase();
      const mimeMap: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.json': 'application/json',
        '.woff2': 'font/woff2',
      };
      return new Response(fs.readFileSync(filePath), {
        headers: { 'Content-Type': mimeMap[ext] ?? 'application/octet-stream' },
      });
    });
  }

  return app;
}
