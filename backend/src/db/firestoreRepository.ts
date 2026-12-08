import crypto from 'node:crypto';
import { Firestore, Timestamp, type DocumentData, type Transaction } from '@google-cloud/firestore';
import {
  DEFAULT_SAAS_RUBRIC,
  PLAN_CATALOG,
  type PlanTier,
  type RubricInput,
  type RubricRecord,
  type ScanMode,
} from '@rubriccheck/shared';
import {
  RubricLimitExceededError,
  type DashboardOverview,
  type EvaluationRecord,
  type OAuthRefreshLockResult,
  type PiiFindingRecord,
  type Repository,
  type TenantRecord,
} from './repository.js';

function nextMonthResetIso(from = new Date()): string {
  const next = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1, 0, 0, 0));
  return next.toISOString();
}

export interface FirestoreClientOptions {
  projectId?: string;
  databaseId: string;
  firestore?: Firestore;
}

/**
 * Production Google Cloud Firestore repository backed by a dedicated named database
 * (`rubriccheck-prod`) with strict Zero Ticket Content Storage (no ticket subjects,
 * assignee names, message bodies, or attachment URLs/bytes are ever persisted).
 *
 * Subcollection layout requires zero composite indexes:
 * - tenants/{tenantId}
 * - tenant_subdomains/{subdomain} -> { tenantId }
 * - tenants/{tenantId}/rubrics/{rubricId}
 * - tenants/{tenantId}/evaluations/{evaluationId}
 * - tenants/{tenantId}/ticket_latest/{ticketId} -> latest EvaluationRecord + contentFingerprint
 * - tenants/{tenantId}/pii_findings/{ticketId}__{attachmentId}
 * - billing_events/{eventId}
 * - system_metrics/fallback_daily_{YYYY-MM-DD}
 * - system_metrics/fallback_alert_throttle
 */
export class FirestoreRepository implements Repository {
  private readonly db: Firestore;

  constructor(options: FirestoreClientOptions) {
    this.db =
      options.firestore ??
      new Firestore({
        projectId: options.projectId || undefined,
        databaseId: options.databaseId,
        ignoreUndefinedProperties: true,
      });
  }

  private tenantsCol() {
    return this.db.collection('tenants');
  }

  private subdomainsCol() {
    return this.db.collection('tenant_subdomains');
  }

  private rubricsCol(tenantId: string) {
    return this.tenantsCol().doc(tenantId).collection('rubrics');
  }

  private evaluationsCol(tenantId: string) {
    return this.tenantsCol().doc(tenantId).collection('evaluations');
  }

  private ticketLatestCol(tenantId: string) {
    return this.tenantsCol().doc(tenantId).collection('ticket_latest');
  }

  private piiFindingsCol(tenantId: string) {
    return this.tenantsCol().doc(tenantId).collection('pii_findings');
  }

  private billingEventsCol() {
    return this.db.collection('billing_events');
  }

  private webhookInvocationsCol() {
    return this.db.collection('webhook_invocations');
  }

  private systemMetricsCol() {
    return this.db.collection('system_metrics');
  }

  private mapTenant(id: string, data: DocumentData): TenantRecord {
    return {
      id,
      zendeskSubdomain: String(data.zendeskSubdomain),
      zendeskAccountId: data.zendeskAccountId ? String(data.zendeskAccountId) : null,
      oauthAccessTokenEnc: data.oauthAccessTokenEnc ? String(data.oauthAccessTokenEnc) : null,
      oauthRefreshTokenEnc: data.oauthRefreshTokenEnc ? String(data.oauthRefreshTokenEnc) : null,
      oauthExpiresAt: data.oauthExpiresAt ? String(data.oauthExpiresAt) : null,
      oauthConnected: Boolean(data.oauthAccessTokenEnc),
      webhookId: data.webhookId ? String(data.webhookId) : null,
      webhookSecretEnc: data.webhookSecretEnc ? String(data.webhookSecretEnc) : null,
      planTier: (data.planTier as PlanTier) ?? 'free',
      paddleCustomerId: data.paddleCustomerId ? String(data.paddleCustomerId) : null,
      paddleSubscriptionId: data.paddleSubscriptionId ? String(data.paddleSubscriptionId) : null,
      paddleStatus: data.paddleStatus ? String(data.paddleStatus) : null,
      scheduledCancelAt: data.scheduledCancelAt ? String(data.scheduledCancelAt) : null,
      monthlyTicketCount: Number(data.monthlyTicketCount ?? 0),
      usageResetAt: String(data.usageResetAt ?? nextMonthResetIso()),
      createdAt: String(data.createdAt ?? new Date().toISOString()),
      updatedAt: String(data.updatedAt ?? new Date().toISOString()),
    };
  }

  private mapRubric(id: string, tenantId: string, data: DocumentData): RubricRecord {
    return {
      id,
      tenantId,
      name: String(data.name),
      description: String(data.description ?? ''),
      isDefault: Boolean(data.isDefault),
      isActive: data.isActive !== false,
      brandIds: Array.isArray(data.brandIds) ? data.brandIds.map(String) : [],
      groupIds: Array.isArray(data.groupIds) ? data.groupIds.map(String) : [],
      excludeTags: Array.isArray(data.excludeTags) ? data.excludeTags.map(String) : [],
      passScoreThreshold: Number(data.passScoreThreshold ?? 75),
      criteria: data.criteria ?? [],
      piiConfig: data.piiConfig,
      autoTagConfig: data.autoTagConfig,
      createdAt: String(data.createdAt),
      updatedAt: String(data.updatedAt),
    };
  }

  private mapEvaluation(id: string, tenantId: string, data: DocumentData): EvaluationRecord {
    return {
      id,
      tenantId,
      ticketId: String(data.ticketId),
      assigneeId: String(data.assigneeId ?? 'unassigned'),
      rubricId: String(data.rubricId),
      rubricName: String(data.rubricName),
      contentFingerprint: String(data.contentFingerprint ?? ''),
      scanMode: data.scanMode === 'pii_only' ? 'pii_only' : 'full',
      overallScore: Number(data.overallScore ?? 0),
      passed: Boolean(data.passed),
      hasCriticalFail: Boolean(data.hasCriticalFail),
      coachingPriority: data.coachingPriority ?? 'none',
      piiDetected: Boolean(data.piiDetected),
      piiSeverity: data.piiSeverity ?? 'none',
      criteriaResults: data.criteriaResults ?? [],
      piiResults: data.piiResults ?? [],
      modelUsed: String(data.modelUsed ?? ''),
      inputTokens: Number(data.inputTokens ?? 0),
      latencyMs: Number(data.latencyMs ?? 0),
      attachmentCount: Number(data.attachmentCount ?? 0),
      evaluatedAt: String(data.evaluatedAt),
    };
  }

  private mapPiiFinding(id: string, tenantId: string, data: DocumentData): PiiFindingRecord {
    return {
      id,
      tenantId,
      evaluationId: String(data.evaluationId),
      ticketId: String(data.ticketId),
      commentId: String(data.commentId),
      attachmentId: String(data.attachmentId),
      piiCategories: Array.isArray(data.piiCategories) ? data.piiCategories : [],
      maxProbability: Number(data.maxProbability ?? 0),
      confidence: Number(data.confidence ?? 0),
      status: (data.status as PiiFindingRecord['status']) ?? 'flagged',
      redactedBy: data.redactedBy ? String(data.redactedBy) : null,
      redactedAt: data.redactedAt ? String(data.redactedAt) : null,
      createdAt: String(data.createdAt),
    };
  }

  async getOrCreateTenant(subdomain: string): Promise<TenantRecord> {
    const clean = subdomain.trim().toLowerCase();
    const existing = await this.getTenantBySubdomain(clean);
    if (existing) return existing;

    const subRef = this.subdomainsCol().doc(clean);
    let createdNew = false;

    const tenantId = await this.db.runTransaction(async (tx: Transaction) => {
      const subSnap = await tx.get(subRef);
      if (subSnap.exists) {
        return String(subSnap.data()!.tenantId);
      }
      const id = `ten_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const now = new Date().toISOString();
      const resetAt = nextMonthResetIso();

      tx.set(subRef, { tenantId: id, zendeskSubdomain: clean, createdAt: now });
      tx.set(this.tenantsCol().doc(id), {
        zendeskSubdomain: clean,
        zendeskAccountId: null,
        oauthAccessTokenEnc: null,
        oauthRefreshTokenEnc: null,
        oauthExpiresAt: null,
        webhookId: null,
        webhookSecretEnc: null,
        planTier: 'free',
        paddleCustomerId: null,
        paddleSubscriptionId: null,
        paddleStatus: null,
        scheduledCancelAt: null,
        monthlyTicketCount: 0,
        usageResetAt: resetAt,
        createdAt: now,
        updatedAt: now,
      });
      createdNew = true;
      return id;
    });

    if (createdNew) {
      await this.createRubric(tenantId, DEFAULT_SAAS_RUBRIC);
    }

    const tenant = await this.getTenantById(tenantId);
    if (!tenant) throw new Error('Failed to create Firestore tenant');
    return tenant;
  }

  async getTenantBySubdomain(subdomain: string): Promise<TenantRecord | null> {
    const clean = subdomain.trim().toLowerCase();
    const subSnap = await this.subdomainsCol().doc(clean).get();
    if (!subSnap.exists) return null;
    const tenantId = String(subSnap.data()!.tenantId);
    return this.getTenantById(tenantId);
  }

  async getTenantById(tenantId: string): Promise<TenantRecord | null> {
    const snap = await this.tenantsCol().doc(tenantId).get();
    if (!snap.exists) return null;
    return this.mapTenant(snap.id, snap.data()!);
  }

  async updateTenantOAuth(
    tenantId: string,
    patch: {
      accessTokenEnc: string;
      refreshTokenEnc: string | null;
      expiresAt: string;
      zendeskAccountId?: string | null;
    },
  ): Promise<void> {
    const update: Record<string, unknown> = {
      oauthAccessTokenEnc: patch.accessTokenEnc,
      oauthExpiresAt: patch.expiresAt,
      oauthRefreshLockOwner: null,
      oauthRefreshLockUntil: 0,
      updatedAt: new Date().toISOString(),
    };
    if (patch.refreshTokenEnc !== null) {
      update.oauthRefreshTokenEnc = patch.refreshTokenEnc;
    }
    if (patch.zendeskAccountId !== undefined && patch.zendeskAccountId !== null) {
      update.zendeskAccountId = patch.zendeskAccountId;
    }
    await this.tenantsCol().doc(tenantId).set(update, { merge: true });
  }

  /**
   * Distributed atomic Firestore transaction lock for Zendesk 2026 short-lived
   * 30-minute access tokens & rotating 30-day refresh tokens across Cloud Run instances.
   */
  async acquireOAuthRefreshLock(
    tenantId: string,
    lockOwnerId: string,
    opts: {
      minValidExpiresAtIso: string;
      forceIfExpiresAt?: string | null;
      lockTtlMs?: number;
    },
  ): Promise<OAuthRefreshLockResult> {
    const tenantRef = this.tenantsCol().doc(tenantId);
    const lockTtlMs = opts.lockTtlMs ?? 20_000;

    return this.db.runTransaction(async (tx: Transaction) => {
      const snap = await tx.get(tenantRef);
      if (!snap.exists) {
        throw new Error('Tenant not found');
      }
      const data = snap.data()!;
      const tenant = this.mapTenant(snap.id, data);

      const expiresAtMs = tenant.oauthExpiresAt ? Date.parse(tenant.oauthExpiresAt) : 0;
      const minValidMs = Date.parse(opts.minValidExpiresAtIso);
      const alreadyRotated =
        opts.forceIfExpiresAt === undefined || tenant.oauthExpiresAt !== opts.forceIfExpiresAt;
      if (tenant.oauthAccessTokenEnc && alreadyRotated && expiresAtMs > minValidMs) {
        return { status: 'fresh' as const, tenant };
      }

      const nowMs = Date.now();
      const existingOwner = data.oauthRefreshLockOwner ? String(data.oauthRefreshLockOwner) : null;
      const existingUntil = Number(data.oauthRefreshLockUntil ?? 0);
      if (existingOwner && existingOwner !== lockOwnerId && existingUntil > nowMs) {
        return { status: 'locked' as const, tenant };
      }

      tx.update(tenantRef, {
        oauthRefreshLockOwner: lockOwnerId,
        oauthRefreshLockUntil: nowMs + lockTtlMs,
        updatedAt: new Date(nowMs).toISOString(),
      });
      return { status: 'acquired' as const, tenant };
    });
  }

  async commitOAuthRefresh(
    tenantId: string,
    lockOwnerId: string,
    patch: {
      accessTokenEnc: string;
      refreshTokenEnc: string | null;
      expiresAt: string;
    },
  ): Promise<TenantRecord> {
    const tenantRef = this.tenantsCol().doc(tenantId);

    return this.db.runTransaction(async (tx: Transaction) => {
      const snap = await tx.get(tenantRef);
      if (!snap.exists) {
        throw new Error('Tenant not found');
      }
      const data = snap.data()!;
      const existingOwner = data.oauthRefreshLockOwner ? String(data.oauthRefreshLockOwner) : null;
      if (existingOwner && existingOwner !== lockOwnerId) {
        // Another instance superseded the lock; do not overwrite its newer rotated refresh token
        return this.mapTenant(snap.id, data);
      }

      const prevExpires = data.oauthExpiresAt ? String(data.oauthExpiresAt) : null;
      const finalExpiresAt =
        prevExpires && patch.expiresAt === prevExpires
          ? new Date(Date.parse(patch.expiresAt) + 1).toISOString()
          : patch.expiresAt;

      const nowIso = new Date().toISOString();
      const update: Record<string, unknown> = {
        oauthAccessTokenEnc: patch.accessTokenEnc,
        oauthExpiresAt: finalExpiresAt,
        oauthRefreshLockOwner: null,
        oauthRefreshLockUntil: 0,
        updatedAt: nowIso,
      };
      if (patch.refreshTokenEnc !== null) {
        update.oauthRefreshTokenEnc = patch.refreshTokenEnc;
      }

      tx.update(tenantRef, update);
      return this.mapTenant(snap.id, { ...data, ...update });
    });
  }

  async releaseOAuthRefreshLock(tenantId: string, lockOwnerId: string): Promise<void> {
    const tenantRef = this.tenantsCol().doc(tenantId);
    await this.db.runTransaction(async (tx: Transaction) => {
      const snap = await tx.get(tenantRef);
      if (!snap.exists) return;
      const data = snap.data()!;
      if (data.oauthRefreshLockOwner === lockOwnerId) {
        tx.update(tenantRef, {
          oauthRefreshLockOwner: null,
          oauthRefreshLockUntil: 0,
          updatedAt: new Date().toISOString(),
        });
      }
    });
  }

  async updateTenantWebhook(
    tenantId: string,
    webhookId: string,
    webhookSecretEnc: string,
  ): Promise<void> {
    await this.tenantsCol()
      .doc(tenantId)
      .set(
        {
          webhookId,
          webhookSecretEnc,
          updatedAt: new Date().toISOString(),
        },
        { merge: true },
      );
  }

  async updateTenantBilling(
    subdomain: string,
    patch: {
      planTier: PlanTier;
      paddleCustomerId?: string | null;
      paddleSubscriptionId?: string | null;
      paddleStatus?: string | null;
      scheduledCancelAt?: string | null;
    },
  ): Promise<TenantRecord> {
    const tenant = await this.getOrCreateTenant(subdomain);
    const update: Record<string, unknown> = {
      planTier: patch.planTier,
      paddleStatus: patch.paddleStatus ?? null,
      updatedAt: new Date().toISOString(),
    };
    if (patch.paddleCustomerId) {
      update.paddleCustomerId = patch.paddleCustomerId;
    }
    if (patch.paddleSubscriptionId) {
      update.paddleSubscriptionId = patch.paddleSubscriptionId;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'scheduledCancelAt')) {
      update.scheduledCancelAt = patch.scheduledCancelAt ?? null;
    }
    await this.tenantsCol().doc(tenant.id).set(update, { merge: true });
    return (await this.getTenantById(tenant.id))!;
  }

  /**
   * Atomic Firestore transaction preventing quota race conditions across
   * concurrent Cloud Run instances and automatic monthly resets.
   */
  async consumeTicketQuota(
    tenantId: string,
  ): Promise<{ allowed: boolean; used: number; limit: number }> {
    const tenantRef = this.tenantsCol().doc(tenantId);
    return this.db.runTransaction(async (tx: Transaction) => {
      const snap = await tx.get(tenantRef);
      if (!snap.exists) {
        throw new Error('Tenant not found');
      }
      const data = snap.data()!;
      const now = new Date();
      const nowIso = now.toISOString();
      const planTier = (data.planTier as PlanTier) ?? 'free';
      const limit = PLAN_CATALOG[planTier].monthlyTicketLimit;

      let count = Number(data.monthlyTicketCount ?? 0);
      let usageResetAt = String(data.usageResetAt ?? nextMonthResetIso(now));

      if (nowIso >= usageResetAt) {
        count = 0;
        usageResetAt = nextMonthResetIso(now);
      }

      if (count >= limit) {
        if (usageResetAt !== data.usageResetAt) {
          tx.update(tenantRef, {
            monthlyTicketCount: count,
            usageResetAt,
            updatedAt: nowIso,
          });
        }
        return { allowed: false, used: count, limit };
      }

      const nextCount = count + 1;
      tx.update(tenantRef, {
        monthlyTicketCount: nextCount,
        usageResetAt,
        updatedAt: nowIso,
      });
      return { allowed: true, used: nextCount, limit };
    });
  }

  async refundTicketQuota(tenantId: string): Promise<void> {
    const tenantRef = this.tenantsCol().doc(tenantId);
    await this.db.runTransaction(async (tx: Transaction) => {
      const snap = await tx.get(tenantRef);
      if (!snap.exists) return;
      const count = Number(snap.data()!.monthlyTicketCount ?? 0);
      if (count <= 0) return;
      tx.update(tenantRef, {
        monthlyTicketCount: count - 1,
        updatedAt: new Date().toISOString(),
      });
    });
  }

  async listRubrics(tenantId: string): Promise<RubricRecord[]> {
    const snap = await this.rubricsCol(tenantId).get();
    return snap.docs
      .map((d) => this.mapRubric(d.id, tenantId, d.data()))
      .filter((r) => r.isActive)
      .sort((a, b) => {
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
        return a.createdAt.localeCompare(b.createdAt);
      });
  }

  async getRubricById(tenantId: string, rubricId: string): Promise<RubricRecord | null> {
    const snap = await this.rubricsCol(tenantId).doc(rubricId).get();
    if (!snap.exists) return null;
    const rubric = this.mapRubric(snap.id, tenantId, snap.data()!);
    return rubric.isActive ? rubric : null;
  }

  async getDefaultRubric(tenantId: string): Promise<RubricRecord> {
    const rows = await this.listRubrics(tenantId);
    const def = rows.find((r) => r.isDefault) ?? rows[0];
    if (def) return def;
    return this.createRubric(tenantId, DEFAULT_SAAS_RUBRIC);
  }

  async createRubric(
    tenantId: string,
    input: RubricInput,
    opts?: { maxRubrics?: number },
  ): Promise<RubricRecord> {
    const id = `rub_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const now = new Date().toISOString();

    const docData = {
      name: input.name,
      description: input.description,
      isDefault: input.isDefault,
      isActive: true,
      brandIds: input.brandIds ?? [],
      groupIds: input.groupIds ?? [],
      excludeTags: input.excludeTags ?? [],
      passScoreThreshold: input.passScoreThreshold,
      criteria: input.criteria,
      piiConfig: input.piiConfig,
      autoTagConfig: input.autoTagConfig,
      createdAt: now,
      updatedAt: now,
    };

    await this.db.runTransaction(async (tx: Transaction) => {
      const snap = await tx.get(this.rubricsCol(tenantId));
      const activeRubrics = snap.docs
        .map((d) => this.mapRubric(d.id, tenantId, d.data()))
        .filter((r) => r.isActive);

      if (typeof opts?.maxRubrics === 'number' && activeRubrics.length >= opts.maxRubrics) {
        throw new RubricLimitExceededError(opts.maxRubrics);
      }

      if (input.isDefault) {
        for (const r of activeRubrics) {
          if (r.isDefault) {
            tx.update(this.rubricsCol(tenantId).doc(r.id), { isDefault: false, updatedAt: now });
          }
        }
      }

      tx.set(this.rubricsCol(tenantId).doc(id), docData);
    });

    return this.mapRubric(id, tenantId, docData);
  }

  async updateRubric(
    tenantId: string,
    rubricId: string,
    input: RubricInput,
  ): Promise<RubricRecord | null> {
    const existing = await this.getRubricById(tenantId, rubricId);
    if (!existing) return null;
    const now = new Date().toISOString();

    if (input.isDefault) {
      const all = await this.listRubrics(tenantId);
      const batch = this.db.batch();
      for (const r of all) {
        if (r.id !== rubricId && r.isDefault) {
          batch.update(this.rubricsCol(tenantId).doc(r.id), { isDefault: false, updatedAt: now });
        }
      }
      await batch.commit();
    }

    const updated = {
      name: input.name,
      description: input.description,
      isDefault: input.isDefault,
      isActive: true,
      brandIds: input.brandIds ?? [],
      groupIds: input.groupIds ?? [],
      excludeTags: input.excludeTags ?? [],
      passScoreThreshold: input.passScoreThreshold,
      criteria: input.criteria,
      piiConfig: input.piiConfig,
      autoTagConfig: input.autoTagConfig,
      createdAt: existing.createdAt,
      updatedAt: now,
    };
    await this.rubricsCol(tenantId).doc(rubricId).set(updated);
    return this.mapRubric(rubricId, tenantId, updated);
  }

  async deleteRubric(tenantId: string, rubricId: string): Promise<boolean> {
    const rubrics = await this.listRubrics(tenantId);
    if (rubrics.length <= 1) return false;
    const target = rubrics.find((r) => r.id === rubricId);
    if (!target) return false;

    const now = new Date().toISOString();
    await this.rubricsCol(tenantId)
      .doc(rubricId)
      .set({ isActive: false, isDefault: false, updatedAt: now }, { merge: true });

    const remaining = rubrics.filter((r) => r.id !== rubricId);
    if (remaining.length > 0 && !remaining.some((r) => r.isDefault)) {
      await this.rubricsCol(tenantId)
        .doc(remaining[0].id)
        .set({ isDefault: true, updatedAt: now }, { merge: true });
    }
    return true;
  }

  async saveEvaluation(
    record: Omit<EvaluationRecord, 'id' | 'evaluatedAt' | 'scanMode'> & { scanMode?: ScanMode },
  ): Promise<EvaluationRecord> {
    const id = `evl_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const evaluatedAt = new Date().toISOString();
    const scanMode: ScanMode = record.scanMode === 'pii_only' ? 'pii_only' : 'full';
    const payload = {
      id,
      tenantId: record.tenantId,
      ticketId: record.ticketId,
      assigneeId: record.assigneeId,
      rubricId: record.rubricId,
      rubricName: record.rubricName,
      contentFingerprint: record.contentFingerprint,
      scanMode,
      overallScore: record.overallScore,
      passed: record.passed,
      hasCriticalFail: record.hasCriticalFail,
      coachingPriority: record.coachingPriority,
      piiDetected: record.piiDetected,
      piiSeverity: record.piiSeverity,
      criteriaResults: record.criteriaResults,
      piiResults: record.piiResults,
      modelUsed: record.modelUsed,
      inputTokens: record.inputTokens,
      latencyMs: record.latencyMs,
      attachmentCount: record.attachmentCount,
      evaluatedAt,
    };

    const batch = this.db.batch();
    batch.set(this.evaluationsCol(record.tenantId).doc(id), payload);
    // O(1) per-ticket latest index (avoids composite indexes for sidebar & fingerprint cache)
    batch.set(this.ticketLatestCol(record.tenantId).doc(record.ticketId), payload);
    await batch.commit();

    return { ...record, scanMode, id, evaluatedAt };
  }

  async getLatestEvaluationForTicket(
    tenantId: string,
    ticketId: string,
  ): Promise<EvaluationRecord | null> {
    const snap = await this.ticketLatestCol(tenantId).doc(ticketId).get();
    if (!snap.exists) return null;
    const data = snap.data()!;
    return this.mapEvaluation(String(data.id ?? snap.id), tenantId, data);
  }

  async listEvaluations(tenantId: string, limit = 50): Promise<EvaluationRecord[]> {
    const snap = await this.evaluationsCol(tenantId)
      .orderBy('evaluatedAt', 'desc')
      .limit(limit)
      .get();
    return snap.docs.map((d) => this.mapEvaluation(d.id, tenantId, d.data()));
  }

  private findingDocId(ticketId: string, attachmentId: string): string {
    const safeTicket = ticketId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeAtt = attachmentId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return `pii_${safeTicket}__${safeAtt}`;
  }

  async upsertPiiFinding(
    finding: Omit<PiiFindingRecord, 'id' | 'createdAt' | 'redactedBy' | 'redactedAt'>,
  ): Promise<PiiFindingRecord> {
    const id = this.findingDocId(finding.ticketId, finding.attachmentId);
    const ref = this.piiFindingsCol(finding.tenantId).doc(id);
    const snap = await ref.get();

    if (snap.exists) {
      const existing = this.mapPiiFinding(snap.id, finding.tenantId, snap.data()!);
      const nextStatus = existing.status === 'redacted' ? 'redacted' : finding.status;
      const updated = {
        ...snap.data()!,
        evaluationId: finding.evaluationId,
        commentId: finding.commentId,
        piiCategories: finding.piiCategories,
        maxProbability: finding.maxProbability,
        confidence: finding.confidence,
        status: nextStatus,
      };
      await ref.set(updated);
      return this.mapPiiFinding(id, finding.tenantId, updated);
    }

    const createdAt = new Date().toISOString();
    const docData = {
      evaluationId: finding.evaluationId,
      ticketId: finding.ticketId,
      commentId: finding.commentId,
      attachmentId: finding.attachmentId,
      piiCategories: finding.piiCategories,
      maxProbability: finding.maxProbability,
      confidence: finding.confidence,
      status: finding.status,
      redactedBy: null,
      redactedAt: null,
      createdAt,
    };
    await ref.set(docData);
    return this.mapPiiFinding(id, finding.tenantId, docData);
  }

  async listPiiFindingsForTicket(tenantId: string, ticketId: string): Promise<PiiFindingRecord[]> {
    const snap = await this.piiFindingsCol(tenantId).where('ticketId', '==', ticketId).get();
    return snap.docs
      .map((d) => this.mapPiiFinding(d.id, tenantId, d.data()))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listPiiFindings(
    tenantId: string,
    status?: PiiFindingRecord['status'],
    limit = 50,
  ): Promise<PiiFindingRecord[]> {
    const snap = status
      ? await this.piiFindingsCol(tenantId).where('status', '==', status).get()
      : await this.piiFindingsCol(tenantId).orderBy('createdAt', 'desc').limit(limit).get();

    return snap.docs
      .map((d) => this.mapPiiFinding(d.id, tenantId, d.data()))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  async getPiiFindingById(tenantId: string, findingId: string): Promise<PiiFindingRecord | null> {
    const snap = await this.piiFindingsCol(tenantId).doc(findingId).get();
    if (!snap.exists) return null;
    return this.mapPiiFinding(snap.id, tenantId, snap.data()!);
  }

  async markPiiFindingStatus(
    tenantId: string,
    findingId: string,
    status: 'redacted' | 'dismissed',
    actor: string,
  ): Promise<PiiFindingRecord | null> {
    const ref = this.piiFindingsCol(tenantId).doc(findingId);
    const snap = await ref.get();
    if (!snap.exists) return null;
    const now = new Date().toISOString();
    await ref.set({ status, redactedBy: actor, redactedAt: now }, { merge: true });
    return this.getPiiFindingById(tenantId, findingId);
  }

  async markPiiFindingRedactedByAttachment(
    tenantId: string,
    ticketId: string,
    attachmentId: string,
    actor: string,
  ): Promise<void> {
    const id = this.findingDocId(ticketId, attachmentId);
    const ref = this.piiFindingsCol(tenantId).doc(id);
    const snap = await ref.get();
    if (!snap.exists) return;
    await ref.set(
      {
        status: 'redacted',
        redactedBy: actor,
        redactedAt: new Date().toISOString(),
      },
      { merge: true },
    );
  }

  async recordBillingEventIfNew(eventId: string, eventType: string): Promise<boolean> {
    const ref = this.billingEventsCol().doc(eventId);
    try {
      await ref.create({
        eventId,
        eventType,
        processedAt: new Date().toISOString(),
      });
      return true;
    } catch (err) {
      const code = (err as { code?: number | string })?.code;
      if (code === 6 || code === 'ALREADY_EXISTS' || String(err).includes('ALREADY_EXISTS')) {
        return false;
      }
      throw err;
    }
  }

  /**
   * Distributed cross-instance Zendesk webhook invocation deduplication stored in Firestore
   * with a native TTL `expiresAt` Timestamp (avoids duplicate fetchTicketBundle calls across instances).
   */
  async recordZendeskWebhookInvocationIfNew(
    tenantId: string,
    invocationId: string,
    ttlMs = 10 * 60 * 1000,
  ): Promise<boolean> {
    const safeInv = invocationId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
    const docId = `${tenantId}__${safeInv}`;
    const ref = this.webhookInvocationsCol().doc(docId);
    const nowMs = Date.now();
    try {
      await ref.create({
        tenantId,
        invocationId,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: Timestamp.fromMillis(nowMs + ttlMs),
        expiresAtMs: nowMs + ttlMs,
      });
      return true;
    } catch (err) {
      const code = (err as { code?: number | string })?.code;
      if (code === 6 || code === 'ALREADY_EXISTS' || String(err).includes('ALREADY_EXISTS')) {
        return false;
      }
      throw err;
    }
  }

  async tryConsumeDailyFallback(
    dateKey: string,
    maxCalls: number,
  ): Promise<{ allowed: boolean; count: number; limit: number }> {
    const ref = this.systemMetricsCol().doc(`fallback_daily_${dateKey}`);
    return this.db.runTransaction(async (tx: Transaction) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? Number(snap.data()!.count ?? 0) : 0;
      if (current >= maxCalls) {
        return { allowed: false, count: current, limit: maxCalls };
      }
      const next = current + 1;
      tx.set(
        ref,
        {
          dateKey,
          count: next,
          limit: maxCalls,
          updatedAt: new Date().toISOString(),
        },
        { merge: true },
      );
      return { allowed: true, count: next, limit: maxCalls };
    });
  }

  async tryAcquireFallbackAlertWindow(nowMs: number, windowMs: number): Promise<boolean> {
    const ref = this.systemMetricsCol().doc('fallback_alert_throttle');
    return this.db.runTransaction(async (tx: Transaction) => {
      const snap = await tx.get(ref);
      const lastSentMs = snap.exists ? Number(snap.data()!.lastSentMs ?? 0) : 0;
      if (lastSentMs > 0 && nowMs - lastSentMs < windowMs) {
        return false;
      }
      tx.set(
        ref,
        {
          lastSentMs: nowMs,
          lastSentIso: new Date(nowMs).toISOString(),
        },
        { merge: true },
      );
      return true;
    });
  }

  async getDashboardOverview(tenantId: string): Promise<DashboardOverview> {
    const tenant = await this.getTenantById(tenantId);
    if (!tenant) throw new Error('Tenant not found');

    const [allEvalsSnap, openPiiFindings, redactedFindings] = await Promise.all([
      this.evaluationsCol(tenantId).orderBy('evaluatedAt', 'desc').limit(200).get(),
      this.listPiiFindings(tenantId, 'flagged', 30),
      this.listPiiFindings(tenantId, 'redacted', 500),
    ]);

    const allEvals = allEvalsSnap.docs.map((d) => this.mapEvaluation(d.id, tenantId, d.data()));
    const fullEvals = allEvals.filter((e) => e.scanMode !== 'pii_only');
    const total = allEvals.length;
    const fullCount = fullEvals.length;
    const avgScore =
      fullCount > 0 ? Math.round(fullEvals.reduce((s, e) => s + e.overallScore, 0) / fullCount) : 0;
    const passRate =
      fullCount > 0
        ? Math.round((fullEvals.filter((e) => e.passed).length / fullCount) * 100)
        : 0;
    const avgLatency =
      total > 0 ? Math.round(allEvals.reduce((s, e) => s + e.latencyMs, 0) / total) : 0;

    return {
      tenant: {
        zendeskSubdomain: tenant.zendeskSubdomain,
        oauthConnected: tenant.oauthConnected,
        webhookActive: Boolean(tenant.webhookId),
        planTier: tenant.planTier,
        paddleStatus: tenant.paddleStatus,
        scheduledCancelAt: tenant.scheduledCancelAt,
        monthlyTicketCount: tenant.monthlyTicketCount,
        monthlyTicketLimit: PLAN_CATALOG[tenant.planTier].monthlyTicketLimit,
        usageResetAt: tenant.usageResetAt,
        hasPaddleCustomer: Boolean(tenant.paddleCustomerId),
      },
      metrics: {
        totalEvaluated: total,
        averageScore: avgScore,
        passRate,
        activePiiAlerts: openPiiFindings.length,
        redactedCount: redactedFindings.length,
        avgLatencyMs: avgLatency,
      },
      recentEvaluations: allEvals.slice(0, 25),
      openPiiFindings,
    };
  }

  close(): void {
    void this.db.terminate().catch(() => {});
  }
}
