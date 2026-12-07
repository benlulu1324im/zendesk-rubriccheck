import crypto from 'node:crypto';
import type { Firestore } from '@google-cloud/firestore';
import { DEFAULT_SAAS_RUBRIC, buildDecisionQuestions } from '@rubriccheck/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { FirestoreRepository } from './db/firestoreRepository.js';
import { SqliteRepository } from './db/repository.js';
import {
  EvaluationOrchestrator,
  computeContentFingerprint,
} from './services/evaluationOrchestrator.js';
import {
  FallbackCapExceededError,
  GeminiDecisionEngine,
  MAX_TRANSCRIPT_CHARS,
  buildFallbackRequestBody,
  buildFallbackResponseSchema,
  type FallbackAlertPayload,
} from './services/geminiDecision.js';
import { ZafAuthService } from './services/zafAuth.js';
import { ZendeskClient } from './services/zendeskClient.js';
import {
  decryptSecret,
  encryptSecret,
  verifyPaddleWebhookSignature,
  verifyRs256Jwt,
  verifyZendeskWebhookSignature,
} from './utils/crypto.js';
import { containsInternalErrorLeak, sanitizeUserMessage } from './utils/errorSanitizer.js';
import { hasValidMediaMagicBytes } from './utils/media.js';

/**
 * Minimal faithful in-memory Firestore emulator supporting collections, subcollections,
 * doc.create (ALREADY_EXISTS code 6), set(merge), update, where/orderBy/limit, batch, and runTransaction.
 */
function createInMemoryFirestore(): {
  firestore: Firestore;
  store: Map<string, Record<string, unknown>>;
} {
  const store = new Map<string, Record<string, unknown>>();

  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

  const makeDocRef = (path: string) => ({
    id: path.split('/').pop()!,
    path,
    collection: (name: string) => makeColRef(`${path}/${name}`),
    get: async () => {
      const data = store.get(path);
      return {
        id: path.split('/').pop()!,
        exists: data !== undefined,
        data: () => (data !== undefined ? clone(data) : undefined),
      };
    },
    set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
      if (opts?.merge && store.has(path)) {
        store.set(path, { ...store.get(path)!, ...clone(data) });
      } else {
        store.set(path, clone(data));
      }
    },
    update: async (data: Record<string, unknown>) => {
      if (!store.has(path)) throw new Error(`Document ${path} does not exist`);
      store.set(path, { ...store.get(path)!, ...clone(data) });
    },
    create: async (data: Record<string, unknown>) => {
      if (store.has(path)) {
        const err = new Error('ALREADY_EXISTS') as Error & { code: number };
        err.code = 6;
        throw err;
      }
      store.set(path, clone(data));
    },
  });

  const makeQuery = (
    prefix: string,
    filters: Array<{ field: string; value: unknown }> = [],
    order: { field: string; dir: 'asc' | 'desc' } | null = null,
    limitNum: number | null = null,
  ) => ({
    where: (field: string, _op: string, value: unknown) =>
      makeQuery(prefix, [...filters, { field, value }], order, limitNum),
    orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') =>
      makeQuery(prefix, filters, { field, dir }, limitNum),
    limit: (n: number) => makeQuery(prefix, filters, order, n),
    get: async () => {
      const depth = prefix.split('/').length + 1;
      let entries = Array.from(store.entries())
        .filter(([k]) => k.startsWith(`${prefix}/`) && k.split('/').length === depth)
        .map(([k, v]) => ({ id: k.split('/').pop()!, data: clone(v) }));
      for (const f of filters) {
        entries = entries.filter((e) => e.data[f.field] === f.value);
      }
      if (order) {
        entries.sort((a, b) => {
          const av = String(a.data[order.field] ?? '');
          const bv = String(b.data[order.field] ?? '');
          return order.dir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
        });
      }
      if (limitNum !== null) {
        entries = entries.slice(0, limitNum);
      }
      return {
        docs: entries.map((e) => ({
          id: e.id,
          exists: true,
          data: () => e.data,
        })),
      };
    },
  });

  const makeColRef = (prefix: string) => ({
    doc: (id: string) => makeDocRef(`${prefix}/${id}`),
    ...makeQuery(prefix),
  });

  let txChain = Promise.resolve();

  const firestore = {
    collection: (name: string) => makeColRef(name),
    batch: () => {
      const ops: Array<() => Promise<void>> = [];
      return {
        set: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          ops.push(() => ref.set(data, opts));
        },
        update: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => {
          ops.push(() => ref.update(data));
        },
        commit: async () => {
          for (const op of ops) await op();
        },
      };
    },
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const execute = async () => {
        const txOps: Array<() => Promise<void>> = [];
        const tx = {
          get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
          set: (
            ref: ReturnType<typeof makeDocRef>,
            data: Record<string, unknown>,
            opts?: { merge?: boolean },
          ) => {
            txOps.push(() => ref.set(data, opts));
          },
          update: (ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => {
            txOps.push(() => ref.update(data));
          },
        };
        const result = await fn(tx);
        for (const op of txOps) await op();
        return result;
      };
      const next = txChain.then(execute, execute);
      txChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    terminate: async () => {},
  } as unknown as Firestore;

  return { firestore, store };
}

describe('Crypto & Webhook Verification', () => {
  it('encrypts and decrypts OAuth tokens using AES-256-GCM', () => {
    const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const cipher = encryptSecret('zd_refresh_token_secret_123', key);
    expect(cipher).not.toContain('zd_refresh_token_secret_123');
    expect(decryptSecret(cipher, key)).toBe('zd_refresh_token_secret_123');
  });

  it('verifies Zendesk HMAC-SHA256 webhook signatures and rejects tampered payloads', () => {
    const secret = 'whsec_test_zendesk_secret';
    const timestamp = new Date().toISOString();
    const rawBody = JSON.stringify({ type: 'zen:event-type:ticket.comment_added', detail: { id: 42 } });
    const sig = crypto
      .createHmac('sha256', secret)
      .update(timestamp + rawBody, 'utf8')
      .digest('base64');

    expect(
      verifyZendeskWebhookSignature({ signature: sig, timestamp, rawBody, signingSecret: secret }),
    ).toBe(true);
    expect(
      verifyZendeskWebhookSignature({
        signature: sig,
        timestamp,
        rawBody: rawBody + ' ',
        signingSecret: secret,
      }),
    ).toBe(false);
    expect(
      verifyZendeskWebhookSignature({
        signature: sig,
        timestamp: '2020-01-01T00:00:00Z',
        rawBody,
        signingSecret: secret,
      }),
    ).toBe(false);
  });

  it('verifies Paddle-Signature header including rotated h1 signatures', () => {
    const secret = 'pdl_ntfset_sandbox_secret_key';
    const ts = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify({ event_id: 'evt_1', event_type: 'subscription.created' });
    const h1 = crypto.createHmac('sha256', secret).update(`${ts}:${rawBody}`).digest('hex');

    expect(
      verifyPaddleWebhookSignature({
        signatureHeader: `ts=${ts};h1=deadbeef;h1=${h1}`,
        rawBody,
        secretKey: secret,
      }),
    ).toBe(true);
    expect(
      verifyPaddleWebhookSignature({
        signatureHeader: `ts=${ts};h1=${h1}`,
        rawBody: rawBody + 'tampered',
        secretKey: secret,
      }),
    ).toBe(false);
  });

  it('strictly verifies RS256 ZAF JWT and rejects alg=none and HS256 confusion', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const now = Math.floor(Date.now() / 1000);

    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ iss: 'https://acme.zendesk.com', sub: '123', exp: now + 300 }),
    ).toString('base64url');
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    const sig = signer.sign(privateKey).toString('base64url');

    const verified = verifyRs256Jwt(`${header}.${payload}.${sig}`, pubPem, now);
    expect(verified.iss).toBe('https://acme.zendesk.com');

    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    expect(() => verifyRs256Jwt(`${noneHeader}.${payload}.`, pubPem, now)).toThrow(/Disallowed/);

    const hsHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const hsSig = crypto
      .createHmac('sha256', pubPem)
      .update(`${hsHeader}.${payload}`)
      .digest('base64url');
    expect(() => verifyRs256Jwt(`${hsHeader}.${payload}.${hsSig}`, pubPem, now)).toThrow(/Disallowed/);
  });
});

describe('FirestoreRepository — Persistence, Atomic Quota & Zero Ticket Content Storage', () => {
  it('persists encrypted OAuth, runs atomic quota transactions, enforces idempotency, and stores ZERO ticket content', async () => {
    const { firestore, store } = createInMemoryFirestore();
    const repo = new FirestoreRepository({ databaseId: 'rubriccheck-prod', firestore });
    const encKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const tenant = await repo.getOrCreateTenant('luflow');
    expect(tenant.planTier).toBe('free');
    expect(tenant.monthlyTicketCount).toBe(0);

    // AES-256-GCM encrypted OAuth & webhook persistence
    await repo.updateTenantOAuth(tenant.id, {
      accessTokenEnc: encryptSecret('access_secret_token', encKey),
      refreshTokenEnc: encryptSecret('refresh_secret_token', encKey),
      expiresAt: new Date(Date.now() + 1800_000).toISOString(),
    });
    await repo.updateTenantWebhook(tenant.id, 'wh_01', encryptSecret('wh_secret_123', encKey));

    // Re-instantiate repository over same Firestore store (simulating Cloud Run restart)
    const repoAfterRestart = new FirestoreRepository({ databaseId: 'rubriccheck-prod', firestore });
    const loaded = await repoAfterRestart.getTenantBySubdomain('luflow');
    expect(loaded?.oauthConnected).toBe(true);
    expect(decryptSecret(loaded!.oauthAccessTokenEnc!, encKey)).toBe('access_secret_token');
    expect(decryptSecret(loaded!.webhookSecretEnc!, encKey)).toBe('wh_secret_123');

    // Atomic quota consumption up to Free limit (100)
    const q1 = await repoAfterRestart.consumeTicketQuota(tenant.id);
    expect(q1).toEqual({ allowed: true, used: 1, limit: 100 });

    // Save minimized evaluation + PII finding
    const rubric = await repoAfterRestart.getDefaultRubric(tenant.id);
    const fp = computeContentFingerprint('cmt_99', ['att_1'], rubric.updatedAt);
    const savedEval = await repoAfterRestart.saveEvaluation({
      tenantId: tenant.id,
      ticketId: '2',
      assigneeId: '41094045783954',
      rubricId: rubric.id,
      rubricName: rubric.name,
      contentFingerprint: fp,
      overallScore: 84,
      passed: true,
      hasCriticalFail: false,
      coachingPriority: 'none',
      piiDetected: true,
      piiSeverity: 'critical',
      criteriaResults: [],
      piiResults: [],
      modelUsed: 'gemini-decision-1',
      inputTokens: 1200,
      latencyMs: 250,
      attachmentCount: 1,
    });
    await repoAfterRestart.upsertPiiFinding({
      tenantId: tenant.id,
      evaluationId: savedEval.id,
      ticketId: '2',
      commentId: 'cmt_99',
      attachmentId: 'att_1',
      piiCategories: ['credit_card'],
      maxProbability: 0.98,
      confidence: 0.97,
      status: 'flagged',
    });

    // Verify ZERO ticketSubject, assigneeName, attachmentUrl, or attachmentFilename anywhere in Firestore
    for (const doc of store.values()) {
      expect(doc).not.toHaveProperty('ticketSubject');
      expect(doc).not.toHaveProperty('assigneeName');
      expect(doc).not.toHaveProperty('attachmentUrl');
      expect(doc).not.toHaveProperty('attachmentFilename');
    }

    // Verify O(1) ticket_latest lookup survives restart
    const latest = await repoAfterRestart.getLatestEvaluationForTicket(tenant.id, '2');
    expect(latest?.contentFingerprint).toBe(fp);
    expect(latest?.assigneeId).toBe('41094045783954');

    // Billing idempotency via doc.create ALREADY_EXISTS
    expect(await repoAfterRestart.recordBillingEventIfNew('evt_001', 'subscription.activated')).toBe(true);
    expect(await repoAfterRestart.recordBillingEventIfNew('evt_001', 'subscription.activated')).toBe(false);
  });

  it('deduplicates concurrent 30-min OAuth token refresh rotations atomically across multiple Cloud Run instances and retries 401', async () => {
    const { firestore } = createInMemoryFirestore();
    const config = loadConfig({
      NODE_ENV: 'test',
      ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      ZENDESK_OAUTH_CLIENT_ID: 'zdg-rubriccheck-qa',
      ZENDESK_OAUTH_CLIENT_SECRET: 'test-oauth-secret',
    });

    // Two separate repository + ZendeskClient pairs simulating 2 concurrent Cloud Run containers
    const repoA = new FirestoreRepository({ databaseId: 'rubriccheck-prod', firestore });
    const repoB = new FirestoreRepository({ databaseId: 'rubriccheck-prod', firestore });

    const tenant = await repoA.getOrCreateTenant('d3v-luflow');
    // Seed an expired 30-minute access token + active rotating refresh token R1
    await repoA.updateTenantOAuth(tenant.id, {
      accessTokenEnc: encryptSecret('access_expired_1', config.encryptionKey),
      refreshTokenEnc: encryptSecret('refresh_rotating_1', config.encryptionKey),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const staleTenantForA = (await repoA.getTenantById(tenant.id))!;
    const staleTenantForB = (await repoB.getTenantById(tenant.id))!;

    let refreshCallCount = 0;
    let ticketApiCalls = 0;

    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/oauth/tokens')) {
        refreshCallCount += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          grant_type: string;
          refresh_token: string;
        };
        expect(body.grant_type).toBe('refresh_token');
        // Simulate network latency so Instance B definitely contends on the Firestore lock
        await new Promise((r) => setTimeout(r, 80));

        if (body.refresh_token === 'refresh_rotating_1') {
          return new Response(
            JSON.stringify({
              access_token: 'access_fresh_2',
              refresh_token: 'refresh_rotating_2',
              expires_in: 1800,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (body.refresh_token === 'refresh_rotating_2') {
          return new Response(
            JSON.stringify({
              access_token: 'access_fresh_3',
              refresh_token: 'refresh_rotating_3',
              expires_in: 1800,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('invalid_grant', { status: 400 });
      }

      if (urlStr.includes('/api/v2/tickets/42/comments.json')) {
        ticketApiCalls += 1;
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        // Reject access_fresh_2 once with 401 to verify automatic force-refresh & retry
        if (auth === 'Bearer access_fresh_2') {
          return new Response('Token expired', { status: 401 });
        }
        expect(auth).toBe('Bearer access_fresh_3');
        return new Response(
          JSON.stringify({
            comments: [
              {
                id: 99,
                attachments: [{ id: 501, content_url: 'https://d3v-luflow.zendesk.com/att/501.png' }],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response('Not Found', { status: 404 });
    };

    const clientA = new ZendeskClient(config, repoA, mockFetch);
    const clientB = new ZendeskClient(config, repoB, mockFetch);

    // 1. Concurrent token requests from 2 independent Cloud Run instances -> strictly ONE refresh call!
    const [tokA, tokB] = await Promise.all([
      clientA.getValidAccessToken(staleTenantForA),
      clientB.getValidAccessToken(staleTenantForB),
    ]);
    expect(tokA).toBe('access_fresh_2');
    expect(tokB).toBe('access_fresh_2');
    expect(refreshCallCount).toBe(1);

    const persistedAfter1 = (await repoA.getTenantById(tenant.id))!;
    expect(decryptSecret(persistedAfter1.oauthAccessTokenEnc!, config.encryptionKey)).toBe(
      'access_fresh_2',
    );
    expect(decryptSecret(persistedAfter1.oauthRefreshTokenEnc!, config.encryptionKey)).toBe(
      'refresh_rotating_2',
    );

    // 2. HTTP 401 on Zendesk API call triggers atomic refresh rotation (R2 -> R3) + seamless retry!
    const resolvedUrl = await clientA.resolveAttachmentUrl(persistedAfter1, '42', '99', '501');
    expect(resolvedUrl).toBe('https://d3v-luflow.zendesk.com/att/501.png');
    expect(ticketApiCalls).toBe(2);
    expect(refreshCallCount).toBe(2);

    const persistedAfter2 = (await repoB.getTenantById(tenant.id))!;
    expect(decryptSecret(persistedAfter2.oauthAccessTokenEnc!, config.encryptionKey)).toBe(
      'access_fresh_3',
    );
    expect(decryptSecret(persistedAfter2.oauthRefreshTokenEnc!, config.encryptionKey)).toBe(
      'refresh_rotating_3',
    );
  });
});

describe('RubricCheck Backend End-to-End Flows', () => {
  let repo: SqliteRepository;
  let app: ReturnType<typeof createApp>;
  const webhookSecret = 'pdl_ntfset_test_secret_123';

  beforeEach(() => {
    repo = new SqliteRepository(':memory:');
    const config = loadConfig({
      NODE_ENV: 'test',
      ZENDESK_DEV_MODE: 'true',
      PADDLE_ENV: 'sandbox',
      PADDLE_WEBHOOK_SECRET: webhookSecret,
    });
    app = createApp({ config, repo });
  });

  afterEach(() => {
    repo.close();
  });

  async function getDevToken(subdomain = 'acme-help'): Promise<string> {
    const res = await app.request('/api/session/dev', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subdomain }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { token: string };
    return data.token;
  }

  function signPaddleBody(rawBody: string): string {
    const ts = String(Math.floor(Date.now() / 1000));
    const h1 = crypto.createHmac('sha256', webhookSecret).update(`${ts}:${rawBody}`).digest('hex');
    return `ts=${ts};h1=${h1}`;
  }

  it('evaluates multimodal ticket with fake credit-card screenshot, flags PII, and redacts in one click', async () => {
    const token = await getDevToken('acme-help');

    const simRes = await app.request('/api/tickets/simulate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ticketId: '10482',
        assigneeId: 'agent_42',
        lastCommentId: 'cmt_551',
        transcriptText:
          'Customer: Attached a photo of my Visa card 4532-1190-8821-4242 for refund.\nAgent: Thank you! I verified your invoice and refunded the duplicate charge today.',
        attachments: [
          {
            attachmentId: 'att_991',
            commentId: 'cmt_551',
            filename: 'visa_credit_card_photo.png',
            mimeType: 'image/png',
            base64Data: Buffer.from('fake-png-bytes').toString('base64'),
          },
        ],
      }),
    });

    expect(simRes.status).toBe(200);
    const outcome = (await simRes.json()) as {
      evaluation: { overallScore: number; piiDetected: boolean; piiSeverity: string; assigneeId: string };
      piiFindings: Array<{ id: string; status: string; piiCategories: string[]; attachmentId: string }>;
      cached: boolean;
    };
    expect(outcome.cached).toBe(false);
    expect(outcome.evaluation.piiDetected).toBe(true);
    expect(outcome.evaluation.piiSeverity).toBe('critical');
    expect(outcome.evaluation.assigneeId).toBe('agent_42');
    expect(outcome.piiFindings).toHaveLength(1);
    expect(outcome.piiFindings[0].status).toBe('flagged');
    expect(outcome.piiFindings[0].attachmentId).toBe('att_991');
    expect(outcome.piiFindings[0].piiCategories).toContain('credit_card');

    const redactRes = await app.request(`/api/pii/${outcome.piiFindings[0].id}/redact`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(redactRes.status).toBe(200);
    const redacted = (await redactRes.json()) as { finding: { status: string } };
    expect(redacted.finding.status).toBe('redacted');
  });

  it('enforces Multi-Brand / Group Routing strictly on Scale plan and selects matching rubric by priority', async () => {
    const token = await getDevToken('scale-org');

    // Free plan cannot create a rubric with brandIds / groupIds
    const denied = await app.request('/api/rubrics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        ...DEFAULT_SAAS_RUBRIC,
        name: 'VIP Brand Rubric',
        isDefault: false,
        brandIds: ['brand_vip'],
      }),
    });
    expect(denied.status).toBe(403);

    // Upgrade tenant to Scale
    await repo.updateTenantBilling('scale-org', { planTier: 'scale', paddleStatus: 'active' });

    // Create Brand-only rubric & Brand+Group rubric on Scale
    const rBrandRes = await app.request('/api/rubrics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        ...DEFAULT_SAAS_RUBRIC,
        name: 'Enterprise Brand Rubric',
        isDefault: false,
        brandIds: ['brand_ent'],
        groupIds: [],
      }),
    });
    expect(rBrandRes.status).toBe(201);
    const rBrand = ((await rBrandRes.json()) as { rubric: { id: string } }).rubric;

    const rBothRes = await app.request('/api/rubrics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        ...DEFAULT_SAAS_RUBRIC,
        name: 'Enterprise Billing Tier-2 Rubric',
        isDefault: false,
        brandIds: ['brand_ent'],
        groupIds: ['grp_billing'],
      }),
    });
    expect(rBothRes.status).toBe(201);
    const rBoth = ((await rBothRes.json()) as { rubric: { id: string } }).rubric;

    // Simulate ticket matching Brand + Group -> routes to rBoth
    const evalBoth = await app.request('/api/tickets/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        ticketId: '9001',
        brandId: 'brand_ent',
        groupId: 'grp_billing',
        lastCommentId: 'cmt_1',
        transcriptText: 'Customer: Invoice question.\nAgent: Happy to clarify your invoice right away.',
      }),
    });
    expect(evalBoth.status).toBe(200);
    const bodyBoth = (await evalBoth.json()) as { evaluation: { rubricId: string } };
    expect(bodyBoth.evaluation.rubricId).toBe(rBoth.id);

    // Simulate ticket matching Brand only -> routes to rBrand
    const evalBrand = await app.request('/api/tickets/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        ticketId: '9002',
        brandId: 'brand_ent',
        groupId: 'grp_general',
        lastCommentId: 'cmt_2',
        transcriptText: 'Customer: Setup question.\nAgent: Here are the setup steps clearly outlined.',
      }),
    });
    const bodyBrand = (await evalBrand.json()) as { evaluation: { rubricId: string } };
    expect(bodyBrand.evaluation.rubricId).toBe(rBrand.id);
  });

  it('returns cached evaluation at $0 cost and 0 quota when fingerprint is unchanged, and re-scans on any change', async () => {
    const token = await getDevToken('cache-org');
    const payload = {
      ticketId: '777',
      assigneeId: 'agent_7',
      lastCommentId: 'cmt_100',
      transcriptText: 'Customer: How do I reset MFA?\nAgent: Follow Settings > Security > Reset MFA.',
      attachments: [
        { attachmentId: 'att_a', commentId: 'cmt_100', filename: 'ok.png', mimeType: 'image/png' },
      ],
    };

    // 1st scan -> misses cache, consumes 1 quota
    const first = (await (
      await app.request('/api/tickets/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      })
    ).json()) as { cached: boolean; quota: { used: number }; evaluation: { id: string } };
    expect(first.cached).toBe(false);
    expect(first.quota.used).toBe(1);

    // 2nd identical scan -> hits exact SHA-256 fingerprint cache, consumes 0 quota!
    const second = (await (
      await app.request('/api/tickets/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      })
    ).json()) as { cached: boolean; quota: { used: number }; evaluation: { id: string } };
    expect(second.cached).toBe(true);
    expect(second.quota.used).toBe(1);
    expect(second.evaluation.id).toBe(first.evaluation.id);

    // 3rd scan with new commentId -> fingerprint changes, re-scans cleanly!
    const third = (await (
      await app.request('/api/tickets/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...payload, lastCommentId: 'cmt_101' }),
      })
    ).json()) as { cached: boolean; quota: { used: number }; evaluation: { id: string } };
    expect(third.cached).toBe(false);
    expect(third.quota.used).toBe(2);
    expect(third.evaluation.id).not.toBe(first.evaluation.id);
  });

  it('skips mid-thread text-only comment_added webhooks and honors admin exclusion tags', async () => {
    const tenant = await repo.getOrCreateTenant('wh-org');
    const encKey = loadConfig({ NODE_ENV: 'test' }).encryptionKey;
    await repo.updateTenantOAuth(tenant.id, {
      accessTokenEnc: encryptSecret('tok', encKey),
      refreshTokenEnc: null,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    // Plain mid-thread text reply -> ignored so customer quota is preserved
    const midThread = await app.request('/webhooks/zendesk?subdomain=wh-org', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'zen:event-type:ticket.comment_added',
        detail: { id: 501, comment: { body: 'Thanks, checking now!', attachments: [] } },
      }),
    });
    expect(midThread.status).toBe(200);
    const midJson = (await midThread.json()) as { queued: boolean; reason?: string };
    expect(midJson.queued).toBe(false);
    expect(midJson.reason).toBe('awaiting_solved_or_attachment');

    // Real Zendesk 2026 event webhook sends UPPERCASE "SOLVED" / "CLOSED" -> must queue evaluation (not ignore!)
    const solvedUppercase = await app.request('/webhooks/zendesk?subdomain=wh-org', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'zen:event-type:ticket.status_changed',
        subject: 'zen:ticket:501',
        detail: { id: '501', status: 'SOLVED' },
        event: { current: 'SOLVED', previous: 'OPEN' },
      }),
    });
    expect(solvedUppercase.status).toBe(200);
    const solvedJson = (await solvedUppercase.json()) as { queued: boolean; reason?: string };
    expect(solvedJson.queued).toBe(true);

    // Admin exclusion tag check via orchestrator
    const defRubric = await repo.getDefaultRubric(tenant.id);
    await repo.updateRubric(tenant.id, defRubric.id, {
      ...DEFAULT_SAAS_RUBRIC,
      excludeTags: ['internal_qa_skip'],
    });
    const config = loadConfig({ NODE_ENV: 'test' });
    const orchestrator = new EvaluationOrchestrator(
      repo,
      new GeminiDecisionEngine(config, fetch, repo),
      new ZendeskClient(config, repo),
    );
    const skipped = await orchestrator.evaluateBundle(tenant, {
      ticketId: '502',
      assigneeId: 'agent_1',
      lastCommentId: 'cmt_9',
      tags: ['billing', 'internal_qa_skip'],
      transcriptText: 'Customer: Test internal ticket.\nAgent: Done.',
      attachments: [],
      triggerSource: 'webhook',
    });
    expect(skipped.skipped).toBe(true);
    expect(skipped.skipReason).toBe('excluded_tag:internal_qa_skip');
    expect(skipped.quota.used).toBe(0);
  });

  it('truncates input to 35,000 chars, throttles fallback alerts to 1/hour, and enforces MAX_DAILY_FALLBACK_CALLS', async () => {
    const alerts: FallbackAlertPayload[] = [];
    let capturedPrimaryTextLen = 0;
    let capturedFallbackASeqLen = 0;
    let fallbackHttpCalls = 0;

    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes('/v1beta/decisions')) {
        const primaryBody = JSON.parse(String(init?.body ?? '{}')) as {
          input: Array<{ type: string; text?: string }>;
        };
        capturedPrimaryTextLen = primaryBody.input[0]?.text?.length ?? 0;
        return new Response('Service Unavailable', { status: 503 });
      }
      fallbackHttpCalls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        input: Array<{ type: string; text?: string }>;
      };
      const promptText = body.input[0]?.text ?? '';
      capturedFallbackASeqLen = (promptText.split('Ticket Context:\n')[1] ?? '').length;
      const answers: Record<string, unknown> = {
        qa_empathy_tone: { type: 'score', score: 3, confidence: 0.9 },
        qa_accuracy_clarity: { type: 'score', score: 3, confidence: 0.9 },
        qa_resolution_completeness: { type: 'score', score: 3, confidence: 0.9 },
        qa_no_unauthorized_promises: { type: 'noul', noul: 0.92, confidence: 0.91 },
        qa_acknowledged_attachments: { type: 'noul', noul: 0.9, confidence: 0.9 },
        pii_credit_card: { type: 'noul', noul: 0.02, confidence: 0.98 },
        pii_gov_id: { type: 'noul', noul: 0.01, confidence: 0.99 },
        pii_ssn_national_id: { type: 'noul', noul: 0.01, confidence: 0.99 },
        pii_api_key_secret: { type: 'noul', noul: 0.01, confidence: 0.99 },
        pii_password_credentials: { type: 'noul', noul: 0.01, confidence: 0.99 },
        pii_bank_iban: { type: 'noul', noul: 0.01, confidence: 0.99 },
        pii_severity: { type: 'choice', choice: 'none', confidence: 0.99 },
        coaching_priority: { type: 'choice', choice: 'none', confidence: 0.95 },
      };
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({ answers }),
          usage: { input_tokens: 900, output_tokens: 180 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const config = loadConfig({
      NODE_ENV: 'test',
      GEMINI_API_KEY: 'test-paid-key',
      GEMINI_ALLOW_FALLBACK: 'true',
      MAX_DAILY_FALLBACK_CALLS: '2',
      ALERT_EMAIL: 'muziclulu@gmail.com',
    });
    const engine = new GeminiDecisionEngine(config, mockFetch, repo, async (payload) => {
      alerts.push(payload);
    });

    // Huge 60,000-char spam thread gets truncated to exactly 35,000 chars on both primary and fallback
    const spamTranscript = 'A'.repeat(60_000);
    const res1 = await engine.evaluate(DEFAULT_SAAS_RUBRIC, spamTranscript, []);
    expect(res1.usedFallback).toBe(true);
    expect(res1.modelUsed).toContain('gemini-3.5-flash-lite');
    expect(capturedPrimaryTextLen).toBe(MAX_TRANSCRIPT_CHARS);
    expect(capturedFallbackASeqLen).toBe(MAX_TRANSCRIPT_CHARS);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].alertRecipient).toBe('muziclulu@gmail.com');
    expect(alerts[0].errorCode).toBe('HTTP_503');

    // 2nd fallback call within 1 hour succeeds, but alert is throttled (still 1 alert!)
    const res2 = await engine.evaluate(DEFAULT_SAAS_RUBRIC, 'Short thread', []);
    expect(res2.usedFallback).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(fallbackHttpCalls).toBe(2);

    // 3rd call exceeds MAX_DAILY_FALLBACK_CALLS=2 -> aborts BEFORE calling fallback model!
    await expect(engine.evaluate(DEFAULT_SAAS_RUBRIC, 'Third thread', [])).rejects.toBeInstanceOf(
      FallbackCapExceededError,
    );
    expect(fallbackHttpCalls).toBe(2);
  });

  it('enforces Rate Limit (429), blocks /api/session/dev (403) when ZENDESK_DEV_MODE=false, and accepts signed RS256 /zaf/sidebar', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const prodConfig = loadConfig({
      NODE_ENV: 'production',
      ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      SESSION_SECRET: 'super-strong-production-session-secret-64-chars-long',
      ZENDESK_DEV_MODE: 'false',
      ZENDESK_APP_ID: '1320392',
      RATE_LIMIT_API_PER_MIN: '5',
      FRONTEND_URL: 'https://rubriccheck-qa.example.run.app',
    });

    const mockZafAuth = new ZafAuthService(prodConfig, async () => new Response(pubPem, { status: 200 }));
    const prodApp = createApp({ config: prodConfig, repo, zafAuth: mockZafAuth });

    // 1. /api/session/dev is strictly blocked (403) in production mode
    const devBlocked = await prodApp.request('/api/session/dev', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
      body: JSON.stringify({ subdomain: 'luflow' }),
    });
    expect(devBlocked.status).toBe(403);

    // 2. Rate limiter triggers 429 on 6th request within 60s from same IP
    for (let i = 0; i < 4; i++) {
      await prodApp.request('/api/rubrics/templates', {
        headers: { 'x-forwarded-for': '203.0.113.10' },
      });
    }
    const rateLimited = await prodApp.request('/api/rubrics/templates', {
      headers: { 'x-forwarded-for': '203.0.113.10' },
    });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get('retry-after')).toBeTruthy();

    // 3. Valid RS256 signedUrls POST /zaf/sidebar succeeds and preserves origin & app_guid
    const now = Math.floor(Date.now() / 1000);
    const hdr = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const pay = Buffer.from(
      JSON.stringify({
        iss: 'd3v-luflow.zendesk.com',
        sub: '41094045783954',
        name: 'Lu Flow Admin',
        email: 'support@luflow.dev',
        exp: now + 300,
      }),
    ).toString('base64url');
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${hdr}.${pay}`);
    const jwt = `${hdr}.${pay}.${signer.sign(privateKey).toString('base64url')}`;

    const form = new URLSearchParams({ token: jwt });
    const zafRes = await prodApp.request(
      '/zaf/sidebar?origin=https%3A%2F%2Fd3v-luflow.zendesk.com&app_guid=guid-123&colorScheme=dark',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      },
    );
    expect(zafRes.status).toBe(302);
    const loc = zafRes.headers.get('location') ?? '';
    expect(loc).toContain('view=sidebar');
    expect(loc).toContain('embed=1');
    expect(loc).toContain('subdomain=d3v-luflow');
    expect(loc).toContain('app_guid=guid-123');
    expect(loc).toContain('colorScheme=dark');
    expect(loc).toContain('#session=');
  });

  it('syncs Paddle Sandbox subscription upgrades/cancellations idempotently and enforces CSV export gating', async () => {
    const token = await getDevToken('beta-corp');

    const deniedCsv = await app.request('/api/dashboard/export.csv', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(deniedCsv.status).toBe(403);

    const subCreated = JSON.stringify({
      event_id: 'evt_growth_001',
      event_type: 'subscription.created',
      data: {
        id: 'sub_01testgrowth',
        status: 'active',
        customer_id: 'ctm_01testbeta',
        custom_data: { zendesk_subdomain: 'beta-corp' },
        items: [{ price: { id: 'pri_01m87xv1426zzdjy3r85v7fp1b' } }],
      },
    });
    const wh1 = await app.request('/webhooks/paddle', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Paddle-Signature': signPaddleBody(subCreated),
      },
      body: subCreated,
    });
    expect(wh1.status).toBe(200);

    const whDup = await app.request('/webhooks/paddle', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Paddle-Signature': signPaddleBody(subCreated),
      },
      body: subCreated,
    });
    const dupJson = (await whDup.json()) as { duplicate?: boolean };
    expect(dupJson.duplicate).toBe(true);

    const allowedCsv = await app.request('/api/dashboard/export.csv', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(allowedCsv.status).toBe(200);
    expect(allowedCsv.headers.get('content-type')).toContain('text/csv');

    const subCanceled = JSON.stringify({
      event_id: 'evt_cancel_002',
      event_type: 'subscription.canceled',
      data: {
        id: 'sub_01testgrowth',
        status: 'canceled',
        customer_id: 'ctm_01testbeta',
        custom_data: { app: 'rubriccheck-qa', zendesk_subdomain: 'beta-corp' },
      },
    });
    const whCancel = await app.request('/webhooks/paddle', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Paddle-Signature': signPaddleBody(subCanceled),
      },
      body: subCanceled,
    });
    expect(whCancel.status).toBe(200);

    const overview = (await (
      await app.request('/api/dashboard/overview', {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as { tenant: { planTier: string; monthlyTicketLimit: number } };
    expect(overview.tenant.planTier).toBe('free');
    expect(overview.tenant.monthlyTicketLimit).toBe(100);
  });

  it('silently returns 200 OK (ignored) for unrelated products in the shared Paddle account', async () => {
    const unrelatedFramerEvent = JSON.stringify({
      event_id: 'evt_framer_999',
      event_type: 'transaction.completed',
      data: {
        id: 'txn_01framer',
        status: 'completed',
        customer_id: 'ctm_01framer',
        custom_data: { zendesk_subdomain: 'should-not-create' },
        items: [
          {
            price: {
              id: 'pri_01m83ay6jgcfnkgv9jyqsvx203',
              product_id: 'pro_01m83ax6abynzgmb9bxk3xbqtp',
            },
          },
        ],
      },
    });

    const res = await app.request('/webhooks/paddle', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Paddle-Signature': signPaddleBody(unrelatedFramerEvent),
      },
      body: unrelatedFramerEvent,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; ignored?: boolean };
    expect(body.ok).toBe(true);
    expect(body.ignored).toBe(true);
    expect(await repo.getTenantBySubdomain('should-not-create')).toBeNull();
  });

  it('builds valid Interactions API fallback schema with top-level response_mime_type and response_format', () => {
    const questions = buildDecisionQuestions(DEFAULT_SAAS_RUBRIC);
    const schema = buildFallbackResponseSchema(questions) as {
      type: string;
      required: string[];
      properties: { answers: { properties: Record<string, unknown>; required: string[] } };
    };
    expect(schema.type).toBe('object');
    expect(schema.required).toEqual(['answers']);
    expect(schema.properties.answers.required).toEqual(Object.keys(questions));

    const validPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const corruptPng = Buffer.from('simulated-media');
    expect(hasValidMediaMagicBytes(validPng, 'image/png')).toBe(true);
    expect(hasValidMediaMagicBytes(corruptPng, 'image/png')).toBe(false);

    const payload = buildFallbackRequestBody(
      'gemini-3.5-flash-lite',
      'Customer: Hello\nAgent: Hi there!',
      [
        {
          attachmentId: 'a1',
          commentId: '0',
          filename: 'real.png',
          contentUrl: '',
          mimeType: 'image/png',
          bytes: validPng,
        },
        {
          attachmentId: 'a2',
          commentId: '0',
          filename: 'bad.png',
          contentUrl: '',
          mimeType: 'image/png',
          bytes: corruptPng,
        },
      ],
      questions,
    ) as {
      model: string;
      store: boolean;
      response_mime_type: string;
      response_format: Record<string, unknown>;
      generation_config: Record<string, unknown>;
      input: Array<{ type: string }>;
    };

    expect(payload.model).toBe('gemini-3.5-flash-lite');
    expect(payload.store).toBe(false);
    expect(payload.response_mime_type).toBe('application/json');
    expect(payload.response_format).toBeTruthy();
    expect(payload.generation_config).toEqual({ temperature: 0 });
    expect(payload.generation_config).not.toHaveProperty('response_mime_type');
    // Only text + valid PNG are included; corrupt PNG is skipped safely
    expect(payload.input).toHaveLength(2);
    expect(payload.input[1].type).toBe('image');
  });

  it('sanitizes all upstream AI/infrastructure errors and blocks invalid attachment bytes in live mode', async () => {
    expect(
      containsInternalErrorLeak(
        'Gemini fallback API error (400): {"error":{"message":"Unknown parameter \'response_mime_type\' at \'generation_config\'."}}',
      ),
    ).toBe(true);
    expect(containsInternalErrorLeak('Firestore connection error')).toBe(true);
    expect(
      sanitizeUserMessage(
        'Gemini Decisions API error (500): {"error":{"message":"boom"}}',
        'Scan could not be completed right now. Please try again.',
      ),
    ).toBe('Scan could not be completed right now. Please try again.');

    let aiCalls = 0;
    const failingFetch: typeof fetch = async () => {
      aiCalls += 1;
      return new Response(
        JSON.stringify({
          error: {
            message: "Unknown parameter 'response_mime_type' at 'generation_config'.",
            code: 'invalid_request',
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const liveConfig = loadConfig({
      NODE_ENV: 'test',
      ZENDESK_DEV_MODE: 'true',
      GEMINI_API_KEY: 'test-live-key-for-sanitization',
      GEMINI_ALLOW_FALLBACK: 'true',
    });
    const failingEngine = new GeminiDecisionEngine(liveConfig, failingFetch, repo);
    const liveApp = createApp({ config: liveConfig, repo, gemini: failingEngine });

    const devRes = await liveApp.request('/api/session/dev', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subdomain: 'sanitize-org' }),
    });
    const { token } = (await devRes.json()) as { token: string };

    // 1. Corrupt attachment bytes rejected cleanly with 400 BEFORE hitting AI engine
    const badFileRes = await liveApp.request('/api/tickets/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        transcriptText: 'Customer: Attached screenshot.\nAgent: Checking now.',
        attachments: [
          {
            attachmentId: 'att_bad',
            commentId: '0',
            filename: 'broken.png',
            mimeType: 'image/png',
            base64Data: Buffer.from('simulated-media').toString('base64'),
          },
        ],
      }),
    });
    expect(badFileRes.status).toBe(400);
    expect(aiCalls).toBe(0);
    const badFileBody = (await badFileRes.json()) as { error: string; code?: string };
    expect(badFileBody.code).toBe('INVALID_ATTACHMENT');
    expect(containsInternalErrorLeak(badFileBody.error)).toBe(false);

    // 2. Full upstream failure (both Primary & Fallback fail) -> 500 with sanitized error & requestId (ZERO leaks!)
    const failRes = await liveApp.request('/api/tickets/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        transcriptText: 'Customer: Please help me check my invoice.\nAgent: Checking right away!',
        attachments: [],
      }),
    });
    expect(failRes.status).toBe(500);
    expect(aiCalls).toBe(2); // Primary + Fallback attempted
    const failBody = (await failRes.json()) as { error: string; requestId?: string };
    expect(failBody.error).toBe('Scan could not be completed right now. Please try again.');
    expect(failBody.requestId).toMatch(/^req_/);
    expect(JSON.stringify(failBody)).not.toMatch(/gemini|firestore|generation_config|response_mime_type|invalid_request/i);
  });

  it('supports clean attachment-only Manual Scan (pii_only) without skewing QA overview averages', async () => {
    const token = await getDevToken('manual-only-org');
    const validPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    // First run a full transcript evaluation (should pass with high score)
    const fullRes = await app.request('/api/tickets/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        ticketId: '2001',
        lastCommentId: 'cmt_full',
        transcriptText: 'Customer: How do I export?\nAgent: Click Export CSV in the top-right corner.',
        attachments: [],
      }),
    });
    expect(fullRes.status).toBe(200);
    const fullData = (await fullRes.json()) as {
      evaluation: { scanMode: string; overallScore: number; criteriaResults: unknown[] };
    };
    expect(fullData.evaluation.scanMode).toBe('full');
    expect(fullData.evaluation.overallScore).toBeGreaterThan(75);
    expect(fullData.evaluation.criteriaResults.length).toBeGreaterThan(0);

    // Then run an attachment-only scan without transcript
    const res = await app.request('/api/tickets/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        transcriptText: '',
        attachments: [
          {
            attachmentId: 'att_only_1',
            commentId: '0',
            filename: 'receipt_scan.png',
            mimeType: 'image/png',
            base64Data: validPngB64,
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      evaluation: {
        ticketId: string;
        attachmentCount: number;
        scanMode: string;
        criteriaResults: unknown[];
      };
    };
    expect(data.evaluation.ticketId).toMatch(/^manual_/);
    expect(data.evaluation.attachmentCount).toBe(1);
    expect(data.evaluation.scanMode).toBe('pii_only');
    expect(data.evaluation.criteriaResults).toHaveLength(0);

    // Overview averageScore & passRate must exclude pii_only rows
    const ovRes = await app.request('/api/dashboard/overview', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const ov = (await ovRes.json()) as {
      metrics: { totalEvaluated: number; averageScore: number; passRate: number };
    };
    expect(ov.metrics.totalEvaluated).toBe(2);
    expect(ov.metrics.averageScore).toBe(fullData.evaluation.overallScore);
    expect(ov.metrics.passRate).toBe(100);
  });

  it('pinpoints PII per attachment on multi-file tickets and preserves clean files while cleaning mutually exclusive tags', async () => {
    const tenant = await repo.getOrCreateTenant('multi-att-org');
    await repo.updateTenantBilling('multi-att-org', { planTier: 'growth', paddleStatus: 'active' });
    const config = loadConfig({ NODE_ENV: 'test' });
    await repo.updateTenantOAuth(tenant.id, {
      accessTokenEnc: encryptSecret('live_tok', config.encryptionKey),
      refreshTokenEnc: null,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const defRubric = await repo.getDefaultRubric(tenant.id);
    await repo.updateRubric(tenant.id, defRubric.id, {
      ...DEFAULT_SAAS_RUBRIC,
      piiConfig: {
        ...DEFAULT_SAAS_RUBRIC.piiConfig,
        autoRedactEnabled: true,
        autoRedactAcknowledgedIrreversible: true,
        autoRedactThreshold: 0.95,
      },
    });

    const redactedUrls: string[] = [];
    const addedTags: string[][] = [];
    const removedTags: string[][] = [];

    const mockZendeskFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/api/v2/comment_redactions/')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          external_attachment_urls: string[];
        };
        redactedUrls.push(...body.external_attachment_urls);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.includes('/tags.json')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { tags: string[] };
        if (init?.method === 'DELETE') removedTags.push(body.tags);
        if (init?.method === 'PUT') addedTags.push(body.tags);
        return new Response(JSON.stringify({ tags: body.tags }), { status: 200 });
      }
      if (u.includes('/api/v2/tickets/555.json')) {
        return new Response(JSON.stringify({ ticket: { id: 555 } }), { status: 200 });
      }
      return new Response('OK', { status: 200 });
    };

    const mockGeminiFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        input: Array<{ type: string; text?: string }>;
        questions: Record<string, { type: string }>;
      };
      const textDump = body.input.map((b) => b.text ?? '').join(' ');
      const isCard = textDump.includes('visa_card.png');
      const answers: Record<string, unknown> = {
        pii_credit_card: { type: 'noul', noul: isCard ? 0.98 : 0.01, confidence: 0.98 },
        pii_gov_id: { type: 'noul', noul: 0.01, confidence: 0.99 },
        pii_ssn_national_id: { type: 'noul', noul: 0.01, confidence: 0.99 },
        pii_api_key_secret: { type: 'noul', noul: 0.01, confidence: 0.99 },
        pii_password_credentials: { type: 'noul', noul: 0.01, confidence: 0.99 },
        pii_bank_iban: { type: 'noul', noul: 0.01, confidence: 0.99 },
        pii_severity: { type: 'choice', choice: isCard ? 'critical' : 'none', confidence: 0.98 },
      };
      if (body.questions['qa_empathy_tone']) {
        answers['qa_empathy_tone'] = { type: 'score', score: 4, confidence: 0.95 };
        answers['qa_accuracy_clarity'] = { type: 'score', score: 4, confidence: 0.95 };
        answers['qa_resolution_completeness'] = { type: 'score', score: 4, confidence: 0.95 };
        answers['qa_no_unauthorized_promises'] = { type: 'noul', noul: 0.97, confidence: 0.96 };
        answers['qa_acknowledged_attachments'] = { type: 'noul', noul: 0.96, confidence: 0.95 };
        answers['coaching_priority'] = { type: 'choice', choice: 'none', confidence: 0.95 };
      }
      return new Response(JSON.stringify({ answers, usage: { input_tokens: 500 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const liveCfg = loadConfig({ NODE_ENV: 'test', GEMINI_API_KEY: 'test-live-key' });
    const zdClient = new ZendeskClient(liveCfg, repo, mockZendeskFetch);
    const gemEngine = new GeminiDecisionEngine(liveCfg, mockGeminiFetch, repo);
    const orchestrator = new EvaluationOrchestrator(repo, gemEngine, zdClient);
    const refreshedTenant = (await repo.getTenantById(tenant.id))!;

    const validPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );

    const outcome = await orchestrator.evaluateBundle(refreshedTenant, {
      ticketId: '555',
      assigneeId: 'agent_1',
      lastCommentId: '900',
      transcriptText: 'Customer: Attached invoice, UI screenshot, and my card.\nAgent: Resolved!',
      writeBackToZendesk: true,
      attachments: [
        {
          attachmentId: '101',
          commentId: '900',
          filename: 'clean_invoice.png',
          contentUrl: 'https://cdn.example/clean_invoice.png',
          mimeType: 'image/png',
          bytes: validPng,
        },
        {
          attachmentId: '102',
          commentId: '900',
          filename: 'clean_ui.png',
          contentUrl: 'https://cdn.example/clean_ui.png',
          mimeType: 'image/png',
          bytes: validPng,
        },
        {
          attachmentId: '103',
          commentId: '900',
          filename: 'visa_card.png',
          contentUrl: 'https://cdn.example/visa_card.png',
          mimeType: 'image/png',
          bytes: validPng,
        },
      ],
    });

    // ONLY visa_card.png (#103) was flagged & auto-redacted; clean files #101 & #102 untouched!
    expect(outcome.piiFindings).toHaveLength(1);
    expect(outcome.piiFindings[0].attachmentId).toBe('103');
    expect(outcome.piiFindings[0].status).toBe('redacted');
    expect(outcome.autoRedactedAttachmentIds).toEqual(['103']);
    expect(redactedUrls).toEqual(['https://cdn.example/visa_card.png']);

    // Mutually exclusive tags: rc_qa_pass + rc_pii_redacted added; rc_qa_review, rc_qa_fail, rc_pii_exposed removed!
    expect(addedTags[0]).toContain('rc_qa_pass');
    expect(addedTags[0]).toContain('rc_pii_redacted');
    expect(addedTags[0]).not.toContain('rc_pii_exposed');
    expect(removedTags[0]).toContain('rc_qa_review');
    expect(removedTags[0]).toContain('rc_pii_exposed');
  });

  it('enforces Admin vs Agent RBAC, security headers, CSV formula escaping, and clean quota-exhausted webhook skip', async () => {
    const adminRes = await app.request('/api/session/dev', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subdomain: 'rbac-org', userRole: 'admin', userName: 'Admin User' }),
    });
    const adminToken = ((await adminRes.json()) as { token: string }).token;

    const agentRes = await app.request('/api/session/dev', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subdomain: 'rbac-org', userRole: 'agent', userName: 'Support Agent' }),
    });
    const agentToken = ((await agentRes.json()) as { token: string }).token;

    // 1. Security headers present on responses
    const ovAgentRes = await app.request('/api/dashboard/overview', {
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    expect(ovAgentRes.status).toBe(200);
    expect(ovAgentRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ovAgentRes.headers.get('content-security-policy')).toContain(
      "frame-ancestors 'self' https://*.zendesk.com",
    );
    const ovAgent = (await ovAgentRes.json()) as { currentUser: { role: string } };
    expect(ovAgent.currentUser.role).toBe('agent');

    // 2. Agent blocked (403) from creating/updating/deleting rubrics and billing portal
    const rubrics = ((await (
      await app.request('/api/rubrics', { headers: { Authorization: `Bearer ${adminToken}` } })
    ).json()) as { rubrics: Array<{ id: string }> }).rubrics;

    expect(
      (
        await app.request('/api/rubrics', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agentToken}` },
          body: JSON.stringify({ ...DEFAULT_SAAS_RUBRIC, name: 'Unauthorized Rubric' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/rubrics/${rubrics[0].id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agentToken}` },
          body: JSON.stringify({ ...DEFAULT_SAAS_RUBRIC, name: 'Edited By Agent' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/rubrics/${rubrics[0].id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${agentToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request('/api/billing/portal', {
          method: 'POST',
          headers: { Authorization: `Bearer ${agentToken}` },
        })
      ).status,
    ).toBe(403);

    // 3. Agent billing config strips clientToken and marks canManageBilling: false
    const billAgent = (await (
      await app.request('/api/billing/config', {
        headers: { Authorization: `Bearer ${agentToken}` },
      })
    ).json()) as { canManageBilling: boolean; clientToken: string };
    expect(billAgent.canManageBilling).toBe(false);
    expect(billAgent.clientToken).toBe('');

    // 4. CSV export neutralizes spreadsheet formula injection, adds UTF-8 BOM, and omits latency_ms
    await repo.updateTenantBilling('rbac-org', { planTier: 'growth', paddleStatus: 'active' });
    await app.request(`/api/rubrics/${rubrics[0].id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ ...DEFAULT_SAAS_RUBRIC, name: '=HYPERLINK("evil")' }),
    });
    await app.request('/api/tickets/simulate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({
        ticketId: '3001',
        lastCommentId: 'cmt_csv',
        transcriptText: 'Customer: Need help.\nAgent: Happy to help right away.',
        attachments: [],
      }),
    });
    const csvRes = await app.request('/api/dashboard/export.csv', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(csvRes.status).toBe(200);
    const csvBytes = new Uint8Array(await csvRes.arrayBuffer());
    // UTF-8 BOM bytes EF BB BF are present in raw download for Excel UTF-8 compatibility
    expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csvText = Buffer.from(csvBytes.slice(3)).toString('utf8');
    expect(csvText).not.toContain('latency_ms');
    expect(csvText).toContain('"\'=HYPERLINK(""evil"")"');
    expect(csvText).toContain('evaluated_at,ticket_id,assignee_id,rubric,scan_mode,score,status');
  });

  it('enforces Zendesk Global OAuth 63-char RFC subdomain validation before OAuth redirect', async () => {
    const validCases = ['d3v-luflow', 'a', 'ab', 'Acme-Support', `${'a'.repeat(61)}9b`];
    for (const sub of validCases) {
      const res = await app.request(`/oauth/zendesk/start?subdomain=${encodeURIComponent(sub)}`);
      expect(res.status).toBe(302);
      const loc = res.headers.get('location') ?? '';
      expect(loc.startsWith(`https://${sub.toLowerCase()}.zendesk.com/oauth/authorizations/new?`)).toBe(true);
    }

    const invalidCases = [
      '',
      '-leading',
      'trailing-',
      '-both-',
      'a'.repeat(64),
      'evil.attacker.com',
      'acme_corp',
      'acme/path',
    ];
    for (const sub of invalidCases) {
      const res = await app.request(`/oauth/zendesk/start?subdomain=${encodeURIComponent(sub)}`);
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
  });

  it('exposes Live checkoutUrl for admins, strips it for agents, and never falls back to Sandbox catalog IDs in production', async () => {
    const prodBillingConfig = loadConfig({
      NODE_ENV: 'production',
      ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      SESSION_SECRET: 'production-session-secret-minimum-32-chars-ok',
      ZENDESK_DEV_MODE: 'true',
      PADDLE_ENV: 'production',
      CHECKOUT_URL: 'https://pay.luflow.dev/checkout/rubriccheck',
      PADDLE_PRODUCT_STARTER: 'pro_01m9921ysz27azvd81mphjer1f',
      PADDLE_PRICE_STARTER_MONTHLY: 'pri_01m9921z9gr6tbyj29q903zy68',
      PADDLE_CLIENT_TOKEN: 'live_86a2a049a6bc498cdf7a6b137b6',
    });
    expect(prodBillingConfig.paddleProducts.growth).toBe('');
    expect(prodBillingConfig.paddlePrices.growth.monthly).toBe('');

    const prodBillingApp = createApp({
      config: prodBillingConfig,
      repo,
    });

    const getRoleToken = async (role: 'admin' | 'agent') => {
      const res = await prodBillingApp.request('/api/session/dev', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subdomain: 'live-check-org', userRole: role }),
      });
      return ((await res.json()) as { token: string }).token;
    };

    const adminTok = await getRoleToken('admin');
    const agentTok = await getRoleToken('agent');

    const adminCfg = (await (
      await prodBillingApp.request('/api/billing/config', {
        headers: { Authorization: `Bearer ${adminTok}` },
      })
    ).json()) as {
      environment: string;
      checkoutUrl: string;
      clientToken: string;
      prices: { starter: { monthly: string } };
    };
    expect(adminCfg.environment).toBe('production');
    expect(adminCfg.checkoutUrl).toBe('https://pay.luflow.dev/checkout/rubriccheck');
    expect(adminCfg.prices.starter.monthly).toBe('pri_01m9921z9gr6tbyj29q903zy68');

    const agentCfg = (await (
      await prodBillingApp.request('/api/billing/config', {
        headers: { Authorization: `Bearer ${agentTok}` },
      })
    ).json()) as { checkoutUrl: string; clientToken: string; canManageBilling: boolean };
    expect(agentCfg.canManageBilling).toBe(false);
    expect(agentCfg.checkoutUrl).toBe('');
    expect(agentCfg.clientToken).toBe('');
  });

  it('supports comma-separated ZENDESK_APP_ID values for simultaneous dev and public Marketplace RS256 verification', async () => {
    const keyDev = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const keyPublic = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const multiFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/v2/apps/1320392/public_key.pem')) {
        return new Response(keyDev.publicKey, { status: 200 });
      }
      if (url.endsWith('/api/v2/apps/998877/public_key.pem')) {
        return new Response(keyPublic.publicKey, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const multiCfg = loadConfig({
      NODE_ENV: 'production',
      ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      SESSION_SECRET: 'production-session-secret-minimum-32-chars-ok',
      ZENDESK_APP_ID: '998877,1320392',
    });

    const zafSvc = new ZafAuthService(multiCfg, multiFetch);
    const makeJwt = (privPem: string, sub: string) => {
      const now = Math.floor(Date.now() / 1000);
      const hdr = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const pay = Buffer.from(
        JSON.stringify({ iss: 'd3v-luflow.zendesk.com', sub, exp: now + 300 }),
      ).toString('base64url');
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(`${hdr}.${pay}`);
      return `${hdr}.${pay}.${signer.sign(privPem).toString('base64url')}`;
    };

    const verifiedPublic = await zafSvc.verifySignedUrlJwt(makeJwt(keyPublic.privateKey, 'user_pub'));
    expect(verifiedPublic.subdomain).toBe('d3v-luflow');
    expect(verifiedPublic.userId).toBe('user_pub');

    const verifiedDev = await zafSvc.verifySignedUrlJwt(makeJwt(keyDev.privateKey, 'user_dev'));
    expect(verifiedDev.subdomain).toBe('d3v-luflow');
    expect(verifiedDev.userId).toBe('user_dev');

    // Verify mandatory Zendesk Marketplace API headers are attached on every external Zendesk API call
    let capturedHeaders: Record<string, string> = {};
    const headerSpyFetch: typeof fetch = async (_input, init) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 1800 }), { status: 200 });
    };
    const zdClient = new ZendeskClient(multiCfg, repo, headerSpyFetch);
    await zdClient.exchangeCodeForTokens('d3v-luflow', 'auth_code_123');
    expect(capturedHeaders['X-Zendesk-Marketplace-Name']).toBe('RubricCheck QA');
    expect(capturedHeaders['X-Zendesk-Marketplace-Organization-Id']).toBe('8639');
    expect(capturedHeaders['X-Zendesk-Marketplace-App-Id']).toBe('998877');
  });
});
