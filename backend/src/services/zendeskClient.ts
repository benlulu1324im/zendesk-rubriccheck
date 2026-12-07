import crypto from 'node:crypto';
import { isValidZendeskSubdomain } from '@rubriccheck/shared';
import type { AppConfig } from '../config.js';
import type { Repository, TenantRecord } from '../db/repository.js';
import { decryptSecret, encryptSecret } from '../utils/crypto.js';
import { scrubSensitiveLogText } from '../utils/errorSanitizer.js';
import {
  assertSafeAttachmentUrl,
  isZendeskFirstPartyHost,
  readResponseWithByteLimit,
} from '../utils/ssrf.js';
import type { InMemoryAttachment } from './geminiDecision.js';

export interface ZendeskTicketBundle {
  ticketId: string;
  status: string;
  assigneeId: string;
  brandId: string | null;
  groupId: string | null;
  lastCommentId: string;
  attachmentIds: string[];
  tags: string[];
  transcriptText: string;
  attachments: InMemoryAttachment[];
}

const SUPPORTED_MEDIA_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'application/pdf',
]);

const MAX_ATTACHMENTS_PER_TICKET = 6;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_PDF_BYTES = 15 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENT_REDIRECT_HOPS = 5;
const ACCESS_TOKEN_REFRESH_BUFFER_MS = 120_000;
const DISTRIBUTED_LOCK_TTL_MS = 20_000;
const DISTRIBUTED_LOCK_MAX_WAIT_ATTEMPTS = 25;
const DISTRIBUTED_LOCK_POLL_MS = 100;

export class ZendeskClient {
  private readonly refreshLocks = new Map<string, Promise<string>>();
  private readonly userProfileCache = new Map<
    string,
    { role: 'admin' | 'agent'; name?: string; expiresAt: number }
  >();

  constructor(
    private readonly config: AppConfig,
    private readonly repo: Repository,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /**
   * Resolves a Zendesk user's authoritative role ('admin' | 'agent') and display name server-side for RBAC.
   * Works strictly within minimal OAuth scopes (`tickets:read` sideloading) and uses `/api/v2/users/{id}`
   * when `users:read` is available, with a 5-minute TTL cache.
   */
  async fetchUserProfile(
    tenant: TenantRecord,
    userId: string,
  ): Promise<{ role: 'admin' | 'agent'; name?: string }> {
    if (!tenant.oauthConnected) {
      return { role: 'admin' };
    }
    const idMatch = userId.match(/\/users\/(\d+)(?:\.json)?$/i);
    const numericId = idMatch?.[1] ?? (/^\d+$/.test(userId.trim()) ? userId.trim() : null);
    if (!numericId) {
      return { role: 'agent' };
    }

    const cacheKey = `${tenant.id}:${numericId}`;
    const cached = this.userProfileCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { role: cached.role, name: cached.name };
    }

    const remember = (role: 'admin' | 'agent', name?: string) => {
      this.userProfileCache.set(cacheKey, { role, name, expiresAt: Date.now() + 5 * 60 * 1000 });
      return { role, name };
    };

    try {
      const sideloadRes = await this.zdFetch(
        tenant,
        '/api/v2/tickets.json?include=users&sort_by=updated_at&sort_order=desc&per_page=50',
      );
      if (sideloadRes.ok) {
        const data = (await sideloadRes.json()) as {
          tickets?: unknown[];
          users?: Array<{ id: number; role?: string; name?: string }>;
        };
        const found = (data.users ?? []).find((u) => String(u.id) === numericId);
        if (found) {
          return remember(found.role === 'admin' ? 'admin' : 'agent', found.name);
        }
        if ((data.tickets ?? []).length === 0) {
          return remember('admin');
        }
      }

      // Secondary lookup if tenant has `users:read` granted and user was not in recent 50 tickets
      const res = await this.zdFetch(tenant, `/api/v2/users/${encodeURIComponent(numericId)}.json`);
      if (res.ok) {
        const data = (await res.json()) as { user?: { role?: string; name?: string } };
        return remember(data.user?.role === 'admin' ? 'admin' : 'agent', data.user?.name);
      }
    } catch (err) {
      console.warn(
        `[zendesk] Failed to resolve user profile for ${tenant.zendeskSubdomain}#${numericId}:`,
        (err as Error).message,
      );
    }

    return { role: 'agent' };
  }

  buildAuthorizeUrl(subdomain: string, signedState: string): string {
    const clean = subdomain.trim().toLowerCase();
    if (!isValidZendeskSubdomain(clean)) {
      throw new Error('Invalid Zendesk subdomain');
    }
    const redirectUri = `${this.config.appBaseUrl}/oauth/zendesk/callback`;
    const params = new URLSearchParams({
      response_type: 'code',
      redirect_uri: redirectUri,
      client_id: this.config.zendeskOAuthClientId,
      scope: this.config.zendeskOAuthScopes,
      state: signedState,
    });
    return `https://${clean}.zendesk.com/oauth/authorizations/new?${params.toString()}`;
  }

  private marketplaceHeaders(): Record<string, string> {
    const primaryAppId = this.config.zendeskAppId
      .split(',')
      .map((s) => s.trim())
      .find((s) => /^\d+$/.test(s));
    const headers: Record<string, string> = {
      'X-Zendesk-Marketplace-Name': this.config.zendeskMarketplaceName,
      'X-Zendesk-Marketplace-Organization-Id': this.config.zendeskMarketplaceOrgId,
    };
    if (primaryAppId) {
      headers['X-Zendesk-Marketplace-App-Id'] = primaryAppId;
    }
    return headers;
  }

  async exchangeCodeForTokens(
    subdomain: string,
    code: string,
  ): Promise<{ accessToken: string; refreshToken: string | null; expiresInSec: number }> {
    const clean = subdomain.trim().toLowerCase();
    if (!isValidZendeskSubdomain(clean)) {
      throw new Error('Invalid Zendesk subdomain');
    }
    const redirectUri = `${this.config.appBaseUrl}/oauth/zendesk/callback`;
    const res = await this.fetchImpl(`https://${clean}.zendesk.com/oauth/tokens`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.marketplaceHeaders(),
      },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: this.config.zendeskOAuthClientId,
        client_secret: this.config.zendeskOAuthClientSecret,
        redirect_uri: redirectUri,
        scope: this.config.zendeskOAuthScopes,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Zendesk OAuth token exchange failed (${res.status}): ${txt.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
    };
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      expiresInSec: data.expires_in ?? 1800, // Zendesk 2026 default: 30m access token TTL
    };
  }

  async getValidAccessToken(
    tenant: TenantRecord,
    opts?: { forceRefresh?: boolean; staleExpiresAtIso?: string | null },
  ): Promise<string> {
    if (!tenant.oauthAccessTokenEnc) {
      throw new Error(`Zendesk OAuth is not connected for ${tenant.zendeskSubdomain}`);
    }

    const forceRefresh = Boolean(opts?.forceRefresh);
    const expiresAtMs = tenant.oauthExpiresAt ? Date.parse(tenant.oauthExpiresAt) : 0;
    const isNearExpiry = expiresAtMs > 0 && Date.now() >= expiresAtMs - ACCESS_TOKEN_REFRESH_BUFFER_MS;

    if (!forceRefresh && !isNearExpiry) {
      return decryptSecret(tenant.oauthAccessTokenEnc, this.config.encryptionKey);
    }

    if (!tenant.oauthRefreshTokenEnc) {
      return decryptSecret(tenant.oauthAccessTokenEnc, this.config.encryptionKey);
    }

    // Deduplicate concurrent refresh rotations within the same process,
    // while Firestore transaction locking deduplicates across Cloud Run instances.
    const existingLock = this.refreshLocks.get(tenant.id);
    if (existingLock) return existingLock;

    const refreshPromise = this.performDistributedTokenRefresh(
      tenant,
      forceRefresh ? (opts?.staleExpiresAtIso ?? tenant.oauthExpiresAt) : undefined,
    ).finally(() => {
      this.refreshLocks.delete(tenant.id);
    });
    this.refreshLocks.set(tenant.id, refreshPromise);
    return refreshPromise;
  }

  private syncTenantOAuthInPlace(target: TenantRecord, source: TenantRecord): void {
    target.oauthAccessTokenEnc = source.oauthAccessTokenEnc;
    target.oauthRefreshTokenEnc = source.oauthRefreshTokenEnc;
    target.oauthExpiresAt = source.oauthExpiresAt;
    target.oauthConnected = source.oauthConnected;
  }

  private async performDistributedTokenRefresh(
    tenant: TenantRecord,
    forceIfExpiresAt?: string | null,
  ): Promise<string> {
    const lockOwnerId = `lock_${crypto.randomUUID()}`;

    for (let attempt = 0; attempt < DISTRIBUTED_LOCK_MAX_WAIT_ATTEMPTS; attempt++) {
      const minValidExpiresAtIso = new Date(
        Date.now() + (forceIfExpiresAt !== undefined ? 30_000 : ACCESS_TOKEN_REFRESH_BUFFER_MS),
      ).toISOString();

      const lockRes = await this.repo.acquireOAuthRefreshLock(tenant.id, lockOwnerId, {
        minValidExpiresAtIso,
        forceIfExpiresAt,
        lockTtlMs: DISTRIBUTED_LOCK_TTL_MS,
      });

      if (lockRes.status === 'fresh') {
        this.syncTenantOAuthInPlace(tenant, lockRes.tenant);
        return decryptSecret(lockRes.tenant.oauthAccessTokenEnc!, this.config.encryptionKey);
      }

      if (lockRes.status === 'locked') {
        await new Promise((resolve) => setTimeout(resolve, DISTRIBUTED_LOCK_POLL_MS));
        continue;
      }

      // Lock acquired atomically in Firestore — execute single refresh rotation
      const latestTenant = lockRes.tenant;
      if (!latestTenant.oauthRefreshTokenEnc) {
        await this.repo.releaseOAuthRefreshLock(tenant.id, lockOwnerId);
        this.syncTenantOAuthInPlace(tenant, latestTenant);
        return decryptSecret(latestTenant.oauthAccessTokenEnc!, this.config.encryptionKey);
      }

      try {
        const refreshToken = decryptSecret(
          latestTenant.oauthRefreshTokenEnc,
          this.config.encryptionKey,
        );
        const res = await this.fetchImpl(
          `https://${latestTenant.zendeskSubdomain}.zendesk.com/oauth/tokens`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...this.marketplaceHeaders(),
            },
            body: JSON.stringify({
              grant_type: 'refresh_token',
              refresh_token: refreshToken,
              client_id: this.config.zendeskOAuthClientId,
              client_secret: this.config.zendeskOAuthClientSecret,
              scope: this.config.zendeskOAuthScopes,
            }),
            signal: AbortSignal.timeout(15_000),
          },
        );

        if (!res.ok) {
          const txt = await res.text().catch(() => '');
          throw new Error(`Zendesk OAuth refresh failed (${res.status}): ${txt.slice(0, 300)}`);
        }

        const data = (await res.json()) as {
          access_token: string;
          refresh_token?: string;
          expires_in?: number;
        };

        const expiresAt = new Date(Date.now() + (data.expires_in ?? 1800) * 1000).toISOString();
        const committed = await this.repo.commitOAuthRefresh(tenant.id, lockOwnerId, {
          accessTokenEnc: encryptSecret(data.access_token, this.config.encryptionKey),
          refreshTokenEnc: data.refresh_token
            ? encryptSecret(data.refresh_token, this.config.encryptionKey)
            : null,
          expiresAt,
        });
        this.syncTenantOAuthInPlace(tenant, committed);
        return decryptSecret(committed.oauthAccessTokenEnc!, this.config.encryptionKey);
      } catch (err) {
        await this.repo.releaseOAuthRefreshLock(tenant.id, lockOwnerId).catch(() => {});
        throw err;
      }
    }

    // Fallback after waiting on an unusually slow peer refresh: read latest stored token
    const finalTenant = await this.repo.getTenantById(tenant.id);
    if (finalTenant?.oauthAccessTokenEnc) {
      this.syncTenantOAuthInPlace(tenant, finalTenant);
      return decryptSecret(finalTenant.oauthAccessTokenEnc, this.config.encryptionKey);
    }
    throw new Error(`Timed out waiting for Zendesk OAuth refresh lock on ${tenant.zendeskSubdomain}`);
  }

  private async zdFetch(tenant: TenantRecord, path: string, init: RequestInit = {}): Promise<Response> {
    const url = path.startsWith('http')
      ? path
      : `https://${tenant.zendeskSubdomain}.zendesk.com${path}`;
    const method = (init.method ?? 'GET').toUpperCase();
    const isIdempotentRead = method === 'GET' || method === 'HEAD';

    const executeRequest = (token: string) => {
      const baseHeaders: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        ...this.marketplaceHeaders(),
      };
      if (init.body !== undefined) {
        baseHeaders['Content-Type'] = 'application/json';
      }
      return this.fetchImpl(url, {
        ...init,
        headers: {
          ...baseHeaders,
          ...(init.headers ?? {}),
        },
        signal: AbortSignal.timeout(20_000),
      });
    };

    let token = await this.getValidAccessToken(tenant);
    const expiresBeforeCall = tenant.oauthExpiresAt;
    let res = await executeRequest(token);

    // Zendesk 2026 compliance: if an access token was invalidated/expired early (401),
    // atomically rotate via refresh_token once and retry transparently.
    if (res.status === 401 && tenant.oauthRefreshTokenEnc) {
      token = await this.getValidAccessToken(tenant, {
        forceRefresh: true,
        staleExpiresAtIso: expiresBeforeCall,
      });
      res = await executeRequest(token);
    }

    // Bounded single retry on transient 429 / 502 / 503 / 504 for idempotent reads
    if (
      isIdempotentRead &&
      (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504)
    ) {
      const retryAfterSec = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
      const delayMs =
        this.config.nodeEnv === 'test'
          ? 10
          : Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 3_000)
            : 500;
      await res.text().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      res = await executeRequest(token);
    }

    return res;
  }

  async provisionEventWebhook(
    tenant: TenantRecord,
  ): Promise<{ webhookId: string; signingSecret: string }> {
    const endpoint = `${this.config.appBaseUrl}/webhooks/zendesk?subdomain=${encodeURIComponent(tenant.zendeskSubdomain)}`;
    let webhookId: string | null = null;

    // Reuse an existing RubricCheck webhook targeting the same endpoint to avoid duplicates on OAuth re-connect
    try {
      const listRes = await this.zdFetch(
        tenant,
        '/api/v2/webhooks?filter[name_contains]=RubricCheck',
        { method: 'GET' },
      );
      if (listRes.ok) {
        const listData = (await listRes.json()) as {
          webhooks?: Array<{ id: string; endpoint?: string; status?: string }>;
        };
        const existing = (listData.webhooks ?? []).find(
          (w) => w.endpoint === endpoint && w.status === 'active',
        );
        if (existing) {
          webhookId = existing.id;
        }
      }
    } catch {
      // Fall through and create a fresh webhook
    }

    if (!webhookId) {
      const createRes = await this.zdFetch(tenant, '/api/v2/webhooks', {
        method: 'POST',
        body: JSON.stringify({
          webhook: {
            name: 'RubricCheck QA & PII Guardrail',
            description:
              'Real-time screenshot/PDF PII guardrail and automated ticket QA rubric evaluation.',
            status: 'active',
            endpoint,
            http_method: 'POST',
            request_format: 'json',
            subscriptions: [
              'zen:event-type:ticket.attachment_linked_to_comment',
              'zen:event-type:ticket.comment_added',
              'zen:event-type:ticket.status_changed',
              'zen:event-type:ticket.attachment_redacted_from_comment',
            ],
          },
        }),
      });

      if (!createRes.ok) {
        const txt = await createRes.text().catch(() => '');
        throw new Error(`Zendesk webhook provisioning failed (${createRes.status}): ${txt.slice(0, 300)}`);
      }

      const created = (await createRes.json()) as { webhook: { id: string } };
      webhookId = created.webhook.id;
    }

    const secretRes = await this.zdFetch(tenant, `/api/v2/webhooks/${webhookId}/signing_secret`, {
      method: 'GET',
    });
    if (!secretRes.ok) {
      throw new Error(`Failed to fetch Zendesk webhook signing secret (${secretRes.status})`);
    }
    const secretPayload = (await secretRes.json()) as {
      signing_secret: { secret: string };
    };
    const signingSecret = secretPayload.signing_secret.secret;

    await this.repo.updateTenantWebhook(
      tenant.id,
      webhookId,
      encryptSecret(signingSecret, this.config.encryptionKey),
    );
    return { webhookId, signingSecret };
  }

  async fetchTicketBundle(tenant: TenantRecord, ticketId: string): Promise<ZendeskTicketBundle> {
    const [ticketRes, commentsRes] = await Promise.all([
      this.zdFetch(tenant, `/api/v2/tickets/${encodeURIComponent(ticketId)}.json?include=users`),
      this.zdFetch(tenant, `/api/v2/tickets/${encodeURIComponent(ticketId)}/comments.json`),
    ]);

    if (!ticketRes.ok) {
      throw new Error(`Failed to fetch Zendesk ticket ${ticketId} (${ticketRes.status})`);
    }
    if (!commentsRes.ok) {
      throw new Error(`Failed to fetch Zendesk comments for ${ticketId} (${commentsRes.status})`);
    }

    const ticketData = (await ticketRes.json()) as {
      ticket: {
        id: number;
        subject?: string;
        status?: string;
        assignee_id?: number | null;
        brand_id?: number | null;
        group_id?: number | null;
        requester_id?: number | null;
        tags?: string[];
      };
      users?: Array<{ id: number; name?: string; role?: string }>;
    };

    const commentsData = (await commentsRes.json()) as {
      comments: Array<{
        id: number;
        author_id: number;
        public: boolean;
        body?: string;
        created_at: string;
        attachments?: Array<{
          id: number;
          file_name: string;
          content_url: string;
          content_type: string;
          size: number;
          deleted?: boolean;
        }>;
      }>;
    };

    const userMap = new Map<number, { name: string; role: string }>();
    for (const u of ticketData.users ?? []) {
      userMap.set(u.id, { name: u.name ?? `User ${u.id}`, role: u.role ?? 'end-user' });
    }

    const assigneeId = ticketData.ticket.assignee_id
      ? String(ticketData.ticket.assignee_id)
      : 'unassigned';
    const assigneeLabel = ticketData.ticket.assignee_id
      ? userMap.get(ticketData.ticket.assignee_id)?.name ?? `Agent #${ticketData.ticket.assignee_id}`
      : 'Unassigned';

    const lines: string[] = [
      `Ticket #${ticketData.ticket.id} | Status: ${ticketData.ticket.status ?? 'unknown'}`,
      `Subject: ${ticketData.ticket.subject ?? '(no subject)'}`,
      `Assignee: ${assigneeLabel}`,
      '--- Conversation Transcript ---',
    ];

    const attachments: InMemoryAttachment[] = [];
    const attachmentIds: string[] = [];
    let totalMediaBytes = 0;

    // Exclude RubricCheck's own audit/warning notes from lastCommentId so writeback does not invalidate fingerprint cache
    const nonSelfComments = commentsData.comments.filter(
      (c) => !(c.body ?? '').includes('[RubricCheck PII Guardrail]'),
    );
    const lastCommentId =
      nonSelfComments.length > 0
        ? String(nonSelfComments[nonSelfComments.length - 1].id)
        : commentsData.comments.length > 0
          ? String(commentsData.comments[commentsData.comments.length - 1].id)
          : '0';

    for (const c of commentsData.comments) {
      const author = userMap.get(c.author_id);
      const roleLabel =
        author?.role === 'agent' || author?.role === 'admin'
          ? `AGENT (${author.name})`
          : `CUSTOMER (${author?.name ?? 'Requester'})`;
      const visibility = c.public ? 'Public' : 'Internal Note';
      lines.push(`[${c.created_at}] ${roleLabel} [${visibility}]:\n${c.body ?? ''}\n`);

      for (const att of c.attachments ?? []) {
        if (att.deleted) continue;
        attachmentIds.push(String(att.id));
        if (attachments.length >= MAX_ATTACHMENTS_PER_TICKET) continue;
        const mime = (att.content_type || '').toLowerCase();
        if (!SUPPORTED_MEDIA_MIMES.has(mime)) continue;
        const maxSingle = mime === 'application/pdf' ? MAX_PDF_BYTES : MAX_IMAGE_BYTES;
        if (att.size > maxSingle || totalMediaBytes + att.size > MAX_TOTAL_BYTES) continue;

        try {
          const bytes = await this.downloadAttachmentBytes(tenant, att.content_url, maxSingle);
          if (!bytes || totalMediaBytes + bytes.byteLength > MAX_TOTAL_BYTES) {
            continue;
          }
          totalMediaBytes += bytes.byteLength;
          attachments.push({
            attachmentId: String(att.id),
            commentId: String(c.id),
            filename: att.file_name,
            contentUrl: att.content_url,
            mimeType: mime === 'image/jpg' ? 'image/jpeg' : mime,
            bytes,
          });
        } catch (attErr) {
          // Zero Ticket Content Storage: NEVER log att.file_name or attachment content_url
          console.warn(
            `[zendesk] Failed to download attachment ${att.id} on ticket #${ticketId}:`,
            scrubSensitiveLogText((attErr as Error).message).slice(0, 200),
          );
        }
      }
    }

    return {
      ticketId: String(ticketData.ticket.id),
      status: ticketData.ticket.status ?? 'open',
      assigneeId,
      brandId: ticketData.ticket.brand_id ? String(ticketData.ticket.brand_id) : null,
      groupId: ticketData.ticket.group_id ? String(ticketData.ticket.group_id) : null,
      lastCommentId,
      attachmentIds,
      tags: ticketData.ticket.tags ?? [],
      transcriptText: lines.join('\n'),
      attachments,
    };
  }

  /**
   * Safely downloads a Zendesk attachment into transient RAM with strict SSRF defense:
   * - Validates every hop (including all redirects) against HTTPS-only public Zendesk/CDN allowlist
   *   and rejects private/loopback/link-local/metadata IPs (with DNS rebinding checks in production).
   * - Follows redirects manually (max 5 hops, NEVER `redirect: 'follow'`) so OAuth Bearer tokens
   *   are ONLY ever sent to verified first-party `*.zendesk.com` hosts.
   * - Streams response body with a hard byte ceiling to prevent OOM attacks from oversized files.
   */
  async downloadAttachmentBytes(
    tenant: TenantRecord,
    contentUrl: string,
    maxBytes: number,
  ): Promise<Buffer | null> {
    const verifyDns = this.fetchImpl === fetch;
    const token = await this.getValidAccessToken(tenant);

    const fetchWithSafeRedirects = async (
      startUrl: string,
      allowInitialAuth: boolean,
    ): Promise<Response> => {
      let currentUrl = startUrl;
      for (let hop = 0; hop <= MAX_ATTACHMENT_REDIRECT_HOPS; hop++) {
        await assertSafeAttachmentUrl(currentUrl, {
          requireZendeskHost: false,
          tenantSubdomain: tenant.zendeskSubdomain,
          verifyDns,
        });

        const sendAuth =
          allowInitialAuth &&
          hop === 0 &&
          isZendeskFirstPartyHost(currentUrl, tenant.zendeskSubdomain);

        const res = await this.fetchImpl(currentUrl, {
          method: 'GET',
          headers: sendAuth
            ? {
                Authorization: `Bearer ${token}`,
                Accept: '*/*',
                ...this.marketplaceHeaders(),
              }
            : { Accept: '*/*' },
          redirect: 'manual',
          signal: AbortSignal.timeout(20_000),
        });

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          await res.body?.cancel().catch(() => {});
          if (!location) {
            throw new Error(`HTTP ${res.status} redirect without Location header`);
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }

        return res;
      }

      throw new Error('Blocked attachment download: too many redirects');
    };

    // Hop 1: Authenticated first-party request (supports Private Attachments / Secure Downloads)
    let res = await fetchWithSafeRedirects(contentUrl, true);

    // Fallback: Zendesk token-signed public attachment URLs reject scoped OAuth Bearer headers with 401/403
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      res = await fetchWithSafeRedirects(contentUrl, false);
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status} fetching attachment`);
    }

    return readResponseWithByteLimit(res, maxBytes);
  }

  async applyTicketTagsAndNote(
    tenant: TenantRecord,
    ticketId: string,
    opts: { additionalTags?: string[]; removeTags?: string[]; internalNote?: string },
  ): Promise<void> {
    const toAdd = Array.from(new Set((opts.additionalTags ?? []).filter(Boolean)));
    const addSet = new Set(toAdd);
    const toRemove = Array.from(
      new Set((opts.removeTags ?? []).filter((t) => Boolean(t) && !addSet.has(t))),
    );

    // Remove mutually-exclusive / stale RubricCheck tags first (Zendesk DELETE /tags.json)
    if (toRemove.length > 0) {
      const delRes = await this.zdFetch(
        tenant,
        `/api/v2/tickets/${encodeURIComponent(ticketId)}/tags.json`,
        {
          method: 'DELETE',
          body: JSON.stringify({ tags: toRemove }),
        },
      );
      if (!delRes.ok && delRes.status !== 404) {
        const txt = await delRes.text().catch(() => '');
        throw new Error(`Zendesk remove tags failed (${delRes.status}): ${txt.slice(0, 300)}`);
      }
    }

    // Use Zendesk's dedicated Add Tags endpoint so existing ticket tags are preserved (PUT /tickets/{id} ignores additional_tags)
    if (toAdd.length > 0) {
      const tagRes = await this.zdFetch(
        tenant,
        `/api/v2/tickets/${encodeURIComponent(ticketId)}/tags.json`,
        {
          method: 'PUT',
          body: JSON.stringify({ tags: toAdd }),
        },
      );
      if (!tagRes.ok) {
        const txt = await tagRes.text().catch(() => '');
        throw new Error(`Zendesk add tags failed (${tagRes.status}): ${txt.slice(0, 300)}`);
      }
    }

    if (opts.internalNote) {
      const noteRes = await this.zdFetch(
        tenant,
        `/api/v2/tickets/${encodeURIComponent(ticketId)}.json`,
        {
          method: 'PUT',
          body: JSON.stringify({
            ticket: {
              comment: {
                body: opts.internalNote,
                public: false,
              },
            },
          }),
        },
      );
      if (!noteRes.ok) {
        const txt = await noteRes.text().catch(() => '');
        throw new Error(`Zendesk internal note failed (${noteRes.status}): ${txt.slice(0, 300)}`);
      }
    }
  }

  /**
   * Resolves a fresh, non-expired Zendesk attachment content_url transiently in RAM
   * at redaction time so we NEVER persist attachment_url in Firestore.
   */
  async resolveAttachmentUrl(
    tenant: TenantRecord,
    ticketId: string,
    commentId: string,
    attachmentId: string,
  ): Promise<string> {
    const commentsRes = await this.zdFetch(
      tenant,
      `/api/v2/tickets/${encodeURIComponent(ticketId)}/comments.json`,
    );
    if (!commentsRes.ok) {
      throw new Error(`Failed to resolve attachment URL from Zendesk (${commentsRes.status})`);
    }
    const data = (await commentsRes.json()) as {
      comments: Array<{
        id: number;
        attachments?: Array<{ id: number; content_url: string; deleted?: boolean }>;
      }>;
    };
    for (const c of data.comments) {
      if (commentId && commentId !== '0' && String(c.id) !== commentId) continue;
      const found = (c.attachments ?? []).find((a) => String(a.id) === attachmentId);
      if (found?.content_url) return found.content_url;
    }
    // Fallback search across all comments in case commentId changed
    for (const c of data.comments) {
      const found = (c.attachments ?? []).find((a) => String(a.id) === attachmentId);
      if (found?.content_url) return found.content_url;
    }
    throw new Error(`Attachment #${attachmentId} not found on Zendesk ticket #${ticketId}`);
  }

  /**
   * Permanently redacts an attachment from a Zendesk ticket comment (works even on closed tickets).
   * Verified late-2026 endpoint: PUT /api/v2/comment_redactions/{ticket_comment_id}
   */
  async redactAttachment(
    tenant: TenantRecord,
    ticketId: string,
    commentId: string,
    attachmentUrl: string,
  ): Promise<void> {
    const res = await this.zdFetch(
      tenant,
      `/api/v2/comment_redactions/${encodeURIComponent(commentId)}`,
      {
        method: 'PUT',
        body: JSON.stringify({
          ticket_id: Number(ticketId),
          external_attachment_urls: [attachmentUrl],
        }),
      },
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Zendesk attachment redaction failed (${res.status}): ${txt.slice(0, 300)}`);
    }
  }
}
