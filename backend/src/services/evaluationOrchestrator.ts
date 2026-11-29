import crypto from 'node:crypto';
import {
  PLAN_CATALOG,
  computeEvaluationFromDecisions,
  type PiiCategory,
  type RubricRecord,
} from '@rubriccheck/shared';
import type {
  EvaluationRecord,
  PiiFindingRecord,
  Repository,
  TenantRecord,
} from '../db/repository.js';
import type { GeminiDecisionEngine, InMemoryAttachment } from './geminiDecision.js';
import type { ZendeskClient } from './zendeskClient.js';

export interface EvaluateInputBundle {
  ticketId: string;
  assigneeId: string;
  brandId?: string | null;
  groupId?: string | null;
  lastCommentId: string;
  attachmentIds?: string[];
  tags?: string[];
  transcriptText: string;
  attachments: InMemoryAttachment[];
  rubricId?: string;
  writeBackToZendesk?: boolean;
  triggerSource?: 'webhook' | 'manual' | 'simulate';
}

export interface EvaluationOutcome {
  evaluation: EvaluationRecord | null;
  piiFindings: PiiFindingRecord[];
  autoRedactedAttachmentIds: string[];
  cached: boolean;
  skipped?: boolean;
  skipReason?: string;
  quota: { used: number; limit: number };
}

export class QuotaExceededError extends Error {
  constructor(
    public readonly used: number,
    public readonly limit: number,
    public readonly planTier: string,
  ) {
    super(`Monthly ticket quota reached (${used}/${limit} on ${planTier} plan)`);
    this.name = 'QuotaExceededError';
  }
}

/**
 * Deterministic zero-bias fingerprint: sha256(lastCommentId + sortedAttachmentIds + rubricUpdatedAt).
 * If identical to the stored evaluation for this ticket + rubric, returns cached score at $0 API cost.
 * Any new comment, attachment change, or rubric update produces a new hash and runs a 100% fresh scan.
 */
export function computeContentFingerprint(
  lastCommentId: string,
  attachmentIds: string[],
  rubricUpdatedAt: string,
): string {
  const sortedAtts = [...attachmentIds].map(String).sort().join(',');
  return crypto
    .createHash('sha256')
    .update(`${lastCommentId}|${sortedAtts}|${rubricUpdatedAt}`, 'utf8')
    .digest('hex');
}

export class EvaluationOrchestrator {
  constructor(
    private readonly repo: Repository,
    private readonly gemini: GeminiDecisionEngine,
    private readonly zendesk: ZendeskClient,
  ) {}

  /**
   * Selects the active rubric for a ticket:
   * - Explicit rubricId always wins when provided.
   * - Scale plan (PLAN_CATALOG.scale.multiBrand === true): routes by brandId + groupId priority.
   * - Free / Starter / Growth: always uses the tenant's default rubric (Multi-Brand Routing gated to Scale).
   */
  async resolveRubricForTicket(
    tenant: TenantRecord,
    opts: { explicitRubricId?: string; brandId?: string | null; groupId?: string | null },
  ): Promise<RubricRecord> {
    if (opts.explicitRubricId) {
      const explicit = await this.repo.getRubricById(tenant.id, opts.explicitRubricId);
      if (explicit) return explicit;
    }

    const planDef = PLAN_CATALOG[tenant.planTier];
    const allRubrics = await this.repo.listRubrics(tenant.id);

    if (planDef.multiBrand && (opts.brandId || opts.groupId)) {
      const bId = opts.brandId ? String(opts.brandId) : null;
      const gId = opts.groupId ? String(opts.groupId) : null;

      // Priority 1: Exact Brand + Group match
      if (bId && gId) {
        const both = allRubrics.find(
          (r) => r.brandIds.includes(bId) && r.groupIds.includes(gId),
        );
        if (both) return both;
      }
      // Priority 2: Brand-specific rubric (wildcard groupIds)
      if (bId) {
        const brandMatch = allRubrics.find(
          (r) => r.brandIds.includes(bId) && r.groupIds.length === 0,
        );
        if (brandMatch) return brandMatch;
      }
      // Priority 3: Group-specific rubric (wildcard brandIds)
      if (gId) {
        const groupMatch = allRubrics.find(
          (r) => r.groupIds.includes(gId) && r.brandIds.length === 0,
        );
        if (groupMatch) return groupMatch;
      }
    }

    const def = allRubrics.find((r) => r.isDefault) ?? allRubrics[0];
    return def ?? (await this.repo.getDefaultRubric(tenant.id));
  }

  async evaluateLiveZendeskTicket(
    tenant: TenantRecord,
    ticketId: string,
    opts: { rubricId?: string; triggerSource?: 'webhook' | 'manual' } = {},
  ): Promise<EvaluationOutcome> {
    const bundle = await this.zendesk.fetchTicketBundle(tenant, ticketId);
    return this.evaluateBundle(tenant, {
      ticketId: bundle.ticketId,
      assigneeId: bundle.assigneeId,
      brandId: bundle.brandId,
      groupId: bundle.groupId,
      lastCommentId: bundle.lastCommentId,
      attachmentIds: bundle.attachmentIds,
      tags: bundle.tags,
      transcriptText: bundle.transcriptText,
      attachments: bundle.attachments,
      rubricId: opts.rubricId,
      writeBackToZendesk: true,
      triggerSource: opts.triggerSource ?? 'manual',
    });
  }

  async evaluateBundle(
    tenant: TenantRecord,
    input: EvaluateInputBundle,
  ): Promise<EvaluationOutcome> {
    const planDef = PLAN_CATALOG[tenant.planTier];
    const rubric = await this.resolveRubricForTicket(tenant, {
      explicitRubricId: input.rubricId,
      brandId: input.brandId,
      groupId: input.groupId,
    });

    // Honor admin exclusion tags on automatic webhook triggers (zero API cost, zero quota)
    if (input.triggerSource === 'webhook' && rubric.excludeTags.length > 0 && input.tags?.length) {
      const excludedSet = new Set(rubric.excludeTags.map((t) => t.toLowerCase()));
      const matchedTag = input.tags.find((t) => excludedSet.has(t.toLowerCase()));
      if (matchedTag) {
        input.attachments.length = 0;
        const [latest, piiFindings] = await Promise.all([
          this.repo.getLatestEvaluationForTicket(tenant.id, input.ticketId),
          this.repo.listPiiFindingsForTicket(tenant.id, input.ticketId),
        ]);
        return {
          evaluation: latest,
          piiFindings,
          autoRedactedAttachmentIds: [],
          cached: false,
          skipped: true,
          skipReason: `excluded_tag:${matchedTag}`,
          quota: { used: tenant.monthlyTicketCount, limit: planDef.monthlyTicketLimit },
        };
      }
    }

    const attachmentIds =
      input.attachmentIds ?? input.attachments.map((a) => String(a.attachmentId));
    const contentFingerprint = computeContentFingerprint(
      input.lastCommentId,
      attachmentIds,
      rubric.updatedAt,
    );

    // Zero-bias exact fingerprint cache: identical comment + attachments + rubric => $0 & 0 quota
    const existingLatest = await this.repo.getLatestEvaluationForTicket(tenant.id, input.ticketId);
    if (
      existingLatest &&
      existingLatest.contentFingerprint === contentFingerprint &&
      existingLatest.rubricId === rubric.id
    ) {
      input.attachments.length = 0;
      const piiFindings = await this.repo.listPiiFindingsForTicket(tenant.id, input.ticketId);
      return {
        evaluation: existingLatest,
        piiFindings,
        autoRedactedAttachmentIds: [],
        cached: true,
        quota: { used: tenant.monthlyTicketCount, limit: planDef.monthlyTicketLimit },
      };
    }

    const quota = await this.repo.consumeTicketQuota(tenant.id);
    if (!quota.allowed) {
      input.attachments.length = 0;
      throw new QuotaExceededError(quota.used, quota.limit, tenant.planTier);
    }

    const attachmentSnapshots = input.attachments.map((a) => ({
      attachmentId: a.attachmentId,
      commentId: a.commentId,
      contentUrl: a.contentUrl,
    }));

    // Run multimodal evaluation while media buffers live transiently in RAM
    let execResult;
    try {
      execResult = await this.gemini.evaluate(rubric, input.transcriptText, input.attachments);
    } finally {
      // Explicitly release attachment buffers immediately after inference (zero persistence)
      input.attachments.length = 0;
    }

    const computed = computeEvaluationFromDecisions(
      rubric,
      execResult.response,
      planDef.autoRedact,
    );

    // Zero Ticket Content Storage: persist only ticketId, assigneeId, scores, and contentFingerprint
    const evaluation = await this.repo.saveEvaluation({
      tenantId: tenant.id,
      ticketId: input.ticketId,
      assigneeId: input.assigneeId || 'unassigned',
      rubricId: rubric.id,
      rubricName: rubric.name,
      contentFingerprint,
      overallScore: computed.overallScore,
      passed: computed.passed,
      hasCriticalFail: computed.hasCriticalFail,
      coachingPriority: computed.coachingPriority,
      piiDetected: computed.piiDetected,
      piiSeverity: computed.piiSeverity,
      criteriaResults: computed.criteriaResults,
      piiResults: computed.piiResults,
      modelUsed: execResult.modelUsed,
      inputTokens: execResult.inputTokens,
      latencyMs: execResult.latencyMs,
      attachmentCount: attachmentSnapshots.length,
    });

    const piiFindings: PiiFindingRecord[] = [];
    const autoRedactedAttachmentIds: string[] = [];

    if (computed.piiDetected) {
      const flaggedCategories: PiiCategory[] = computed.piiResults
        .filter((r) => r.flagged)
        .map((r) => r.category);
      const maxProb = Math.max(...computed.piiResults.map((r) => r.probability), 0);
      const maxConf = Math.max(...computed.piiResults.map((r) => r.confidence), 0);

      const targets =
        attachmentSnapshots.length > 0
          ? attachmentSnapshots
          : [
              {
                attachmentId: `text_${input.ticketId}`,
                commentId: '0',
                contentUrl: '',
              },
            ];

      for (const att of targets) {
        let status: PiiFindingRecord['status'] = 'flagged';
        if (
          computed.piiAutoRedactEligible &&
          input.writeBackToZendesk &&
          tenant.oauthConnected &&
          att.contentUrl &&
          att.commentId !== '0'
        ) {
          try {
            await this.zendesk.redactAttachment(
              tenant,
              input.ticketId,
              att.commentId,
              att.contentUrl,
            );
            status = 'redacted';
            autoRedactedAttachmentIds.push(att.attachmentId);
          } catch {
            status = 'flagged';
          }
        }

        // Data Minimization: store ONLY commentId + attachmentId (zero attachmentUrl / filename persisted)
        const finding = await this.repo.upsertPiiFinding({
          tenantId: tenant.id,
          evaluationId: evaluation.id,
          ticketId: input.ticketId,
          commentId: att.commentId,
          attachmentId: att.attachmentId,
          piiCategories: flaggedCategories,
          maxProbability: maxProb,
          confidence: maxConf,
          status,
        });
        piiFindings.push(finding);
      }
    }

    // Write QA & PII tags back to Zendesk when connected
    if (input.writeBackToZendesk && tenant.oauthConnected && rubric.autoTagConfig.writeTagsToZendesk) {
      const tags: string[] = [
        computed.passed ? rubric.autoTagConfig.passTag : rubric.autoTagConfig.reviewTag,
      ];
      if (computed.piiDetected) {
        tags.push(rubric.autoTagConfig.piiTag);
      }
      if (autoRedactedAttachmentIds.length > 0) {
        tags.push(rubric.autoTagConfig.redactedTag);
      }

      let internalNote: string | undefined;
      const alreadyNotified = input.transcriptText.includes('[RubricCheck PII Guardrail]');
      if (
        computed.piiDetected &&
        rubric.autoTagConfig.addInternalNoteOnPii &&
        (!alreadyNotified || autoRedactedAttachmentIds.length > 0)
      ) {
        const cats = computed.piiResults
          .filter((r) => r.flagged)
          .map((r) => `${r.label} (${Math.round(r.probability * 100)}%)`)
          .join(', ');
        internalNote =
          autoRedactedAttachmentIds.length > 0
            ? `[RubricCheck PII Guardrail] Exposed sensitive data (${cats}) was automatically redacted from ${autoRedactedAttachmentIds.length} attachment(s). QA Score: ${computed.overallScore}/100.`
            : `[RubricCheck PII Guardrail] Warning: Potential exposed PII detected (${cats}) with severity ${computed.piiSeverity.toUpperCase()}. Open the RubricCheck sidebar to inspect and redact in one click.`;
      }

      try {
        await this.zendesk.applyTicketTagsAndNote(tenant, input.ticketId, {
          additionalTags: tags,
          internalNote,
        });
      } catch (writeErr) {
        console.warn(
          `[zendesk] Writeback failed for ${tenant.zendeskSubdomain}#${input.ticketId}:`,
          (writeErr as Error).message,
        );
      }
    }

    return {
      evaluation,
      piiFindings,
      autoRedactedAttachmentIds,
      cached: false,
      quota: { used: quota.used, limit: quota.limit },
    };
  }
}
