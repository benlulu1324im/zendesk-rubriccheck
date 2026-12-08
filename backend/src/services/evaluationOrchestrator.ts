import crypto from 'node:crypto';
import {
  PLAN_CATALOG,
  computeEvaluationFromDecisions,
  type PiiCategory,
  type RubricRecord,
  type ScanMode,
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
  scanMode?: ScanMode;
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
  private readonly inFlightEvaluations = new Map<string, Promise<EvaluationOutcome>>();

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
    opts: { rubricId?: string; triggerSource?: 'webhook' | 'manual'; scanMode?: ScanMode } = {},
  ): Promise<EvaluationOutcome> {
    const bundle = await this.zendesk.fetchTicketBundle(tenant, ticketId);
    const bundleStatus = (bundle.status ?? '').toLowerCase();
    const isClosedOrSolved = bundleStatus === 'solved' || bundleStatus === 'closed';
    const effectiveScanMode: ScanMode =
      opts.scanMode === 'pii_only' && !isClosedOrSolved ? 'pii_only' : 'full';
    return this.evaluateBundle(tenant, {
      ticketId: bundle.ticketId,
      assigneeId: bundle.assigneeId,
      brandId: bundle.brandId,
      groupId: bundle.groupId,
      lastCommentId: bundle.lastCommentId,
      attachmentIds: bundle.attachmentIds,
      tags: bundle.tags,
      transcriptText: effectiveScanMode === 'pii_only' ? '' : bundle.transcriptText,
      attachments: bundle.attachments,
      rubricId: opts.rubricId,
      writeBackToZendesk: true,
      triggerSource: opts.triggerSource ?? 'manual',
      scanMode: effectiveScanMode,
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
    const scanMode: ScanMode = input.scanMode === 'pii_only' ? 'pii_only' : 'full';
    const inFlightKey = `${tenant.id}:${input.ticketId}:${rubric.id}:${scanMode}`;
    const existingInFlight = this.inFlightEvaluations.get(inFlightKey);
    if (existingInFlight) {
      input.attachments.length = 0;
      const shared = await existingInFlight;
      return { ...shared, cached: true };
    }

    const runPromise = this.runEvaluateBundle(tenant, input, rubric, planDef, scanMode);
    this.inFlightEvaluations.set(inFlightKey, runPromise);
    try {
      return await runPromise;
    } finally {
      if (this.inFlightEvaluations.get(inFlightKey) === runPromise) {
        this.inFlightEvaluations.delete(inFlightKey);
      }
    }
  }

  private async runEvaluateBundle(
    tenant: TenantRecord,
    input: EvaluateInputBundle,
    rubric: RubricRecord,
    planDef: (typeof PLAN_CATALOG)[TenantRecord['planTier']],
    scanMode: ScanMode,
  ): Promise<EvaluationOutcome> {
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

    const piiOnly = scanMode === 'pii_only';

    // In pii_only mode (e.g. open-ticket attachment webhook with non-image/non-PDF files), skip cleanly at 0 quota
    if (piiOnly && input.attachments.length === 0) {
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
        skipReason: 'no_scannable_attachments',
        quota: { used: tenant.monthlyTicketCount, limit: planDef.monthlyTicketLimit },
      };
    }

    const attachmentIds =
      input.attachmentIds ?? input.attachments.map((a) => String(a.attachmentId));
    const contentFingerprint = computeContentFingerprint(
      `${scanMode}:${input.lastCommentId}`,
      attachmentIds,
      rubric.updatedAt,
    );
    const fullContentFingerprint = piiOnly
      ? computeContentFingerprint(`full:${input.lastCommentId}`, attachmentIds, rubric.updatedAt)
      : contentFingerprint;

    // Zero-bias exact fingerprint cache: identical comment + attachments + rubric => $0 & 0 quota.
    // Also prevents a delayed pii_only attachment webhook from overwriting an already-fresh full QA evaluation.
    const existingLatest = await this.repo.getLatestEvaluationForTicket(tenant.id, input.ticketId);
    if (
      existingLatest &&
      existingLatest.rubricId === rubric.id &&
      (existingLatest.contentFingerprint === contentFingerprint ||
        (piiOnly && existingLatest.contentFingerprint === fullContentFingerprint))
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

    interface TargetedPiiAttachment {
      attachmentId: string;
      commentId: string;
      contentUrl: string;
      flaggedCategories: PiiCategory[];
      maxProb: number;
      maxConf: number;
      eligibleForAutoRedact: boolean;
    }

    const attachmentCount = input.attachments.length;
    let execResult;
    let computed;
    let targetedPiiAttachments: TargetedPiiAttachment[] = [];

    // Run multimodal evaluation while media buffers live transiently in RAM
    let evaluationSucceeded = false;
    try {
      execResult = await this.gemini.evaluate(rubric, input.transcriptText, input.attachments, {
        piiOnly,
      });
      // Safety Lock: NEVER allow irreversible Auto-Redact when emergency fallback model was used
      const allowAutoRedactOnPass = planDef.autoRedact && !execResult.usedFallback;
      computed = computeEvaluationFromDecisions(
        rubric,
        execResult.response,
        allowAutoRedactOnPass,
        { piiOnly },
      );

      if (computed.piiDetected) {
        const overallCategories: PiiCategory[] = computed.piiResults
          .filter((r) => r.flagged)
          .map((r) => r.category);
        const overallMaxProb = Math.max(...computed.piiResults.map((r) => r.probability), 0);
        const overallMaxConf = Math.max(...computed.piiResults.map((r) => r.confidence), 0);

        // Always isolate individual attachments in RAM whenever multiple files exist OR whenever
        // ticket transcript text was included alongside an attachment — prevents text-only PII or
        // transcript prompt injections from ever falsely flagging or auto-redacting a clean file.
        const needsPerAttachmentPinpoint =
          input.attachments.length > 1 ||
          (input.attachments.length === 1 && !piiOnly && input.transcriptText.trim().length > 0);

        if (needsPerAttachmentPinpoint) {
          // Surgical per-file PII verification in RAM (raw media bytes only, zero transcript, zero filenames)
          const perFileResults = await Promise.all(
            input.attachments.map(async (att) => {
              try {
                const subExec = await this.gemini.evaluate(rubric, '', [att], { piiOnly: true });
                const allowSubAutoRedact = planDef.autoRedact && !subExec.usedFallback;
                const subComp = computeEvaluationFromDecisions(
                  rubric,
                  subExec.response,
                  allowSubAutoRedact,
                  { piiOnly: true },
                );
                if (!subComp.piiDetected) return null;
                const cats: PiiCategory[] = subComp.piiResults
                  .filter((r) => r.flagged)
                  .map((r) => r.category);
                return {
                  attachmentId: att.attachmentId,
                  commentId: att.commentId,
                  contentUrl: att.contentUrl,
                  flaggedCategories: cats.length > 0 ? cats : overallCategories,
                  maxProb: Math.max(...subComp.piiResults.map((r) => r.probability), 0),
                  maxConf: Math.max(...subComp.piiResults.map((r) => r.confidence), 0),
                  eligibleForAutoRedact: subComp.piiAutoRedactEligible,
                } satisfies TargetedPiiAttachment;
              } catch {
                // Fail-safe: flag conservatively without auto-redacting if per-file probe fails
                return {
                  attachmentId: att.attachmentId,
                  commentId: att.commentId,
                  contentUrl: att.contentUrl,
                  flaggedCategories: overallCategories,
                  maxProb: overallMaxProb,
                  maxConf: overallMaxConf,
                  eligibleForAutoRedact: false,
                } satisfies TargetedPiiAttachment;
              }
            }),
          );
          targetedPiiAttachments = perFileResults.filter(
            (x): x is TargetedPiiAttachment => x !== null,
          );
        } else if (input.attachments.length === 1) {
          const att = input.attachments[0];
          targetedPiiAttachments = [
            {
              attachmentId: att.attachmentId,
              commentId: att.commentId,
              contentUrl: att.contentUrl,
              flaggedCategories: overallCategories,
              maxProb: overallMaxProb,
              maxConf: overallMaxConf,
              eligibleForAutoRedact: computed.piiAutoRedactEligible && !execResult.usedFallback,
            },
          ];
        }

        // If PII was detected in conversation text only (no attachment contained PII), record a text finding
        if (targetedPiiAttachments.length === 0) {
          targetedPiiAttachments = [
            {
              attachmentId: `text_${input.ticketId}`,
              commentId: '0',
              contentUrl: '',
              flaggedCategories: overallCategories,
              maxProb: overallMaxProb,
              maxConf: overallMaxConf,
              eligibleForAutoRedact: false,
            },
          ];
        }
      }
      evaluationSucceeded = true;
    } finally {
      // Explicitly release attachment buffers immediately after inference (zero persistence)
      input.attachments.length = 0;
      // Refund pre-consumed quota unit if AI evaluation failed before saving a result
      if (!evaluationSucceeded) {
        await this.repo.refundTicketQuota(tenant.id).catch(() => {});
      }
    }

    // Zero Ticket Content Storage: persist only ticketId, assigneeId, scores, and contentFingerprint
    const evaluation = await this.repo.saveEvaluation({
      tenantId: tenant.id,
      ticketId: input.ticketId,
      assigneeId: input.assigneeId || 'unassigned',
      rubricId: rubric.id,
      rubricName: rubric.name,
      contentFingerprint,
      scanMode,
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
      attachmentCount,
    });

    const piiFindings: PiiFindingRecord[] = [];
    const autoRedactedAttachmentIds: string[] = [];
    const newlyFlaggedFindings: PiiFindingRecord[] = [];

    if (computed.piiDetected) {
      const priorFindings = await this.repo.listPiiFindingsForTicket(tenant.id, input.ticketId);
      const priorStatusByAtt = new Map(priorFindings.map((f) => [f.attachmentId, f.status]));

      for (const att of targetedPiiAttachments) {
        let status: PiiFindingRecord['status'] = 'flagged';
        if (
          att.eligibleForAutoRedact &&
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

        const prevStatus = priorStatusByAtt.get(att.attachmentId);
        // Data Minimization: store ONLY commentId + attachmentId (zero attachmentUrl / filename persisted)
        const finding = await this.repo.upsertPiiFinding({
          tenantId: tenant.id,
          evaluationId: evaluation.id,
          ticketId: input.ticketId,
          commentId: att.commentId,
          attachmentId: att.attachmentId,
          piiCategories: att.flaggedCategories,
          maxProbability: att.maxProb,
          confidence: att.maxConf,
          status,
        });
        piiFindings.push(finding);
        if (finding.status === 'flagged' && prevStatus !== 'flagged' && prevStatus !== 'redacted') {
          newlyFlaggedFindings.push(finding);
        }
      }
    }

    // Write clean, mutually-exclusive QA & PII tags back to Zendesk when connected
    if (input.writeBackToZendesk && tenant.oauthConnected && rubric.autoTagConfig.writeTagsToZendesk) {
      const additionalTags: string[] = [];
      const removeTags: string[] = [];

      if (scanMode === 'full') {
        if (computed.passed) {
          additionalTags.push(rubric.autoTagConfig.passTag);
          removeTags.push(rubric.autoTagConfig.reviewTag, 'rc_qa_fail');
        } else {
          additionalTags.push(rubric.autoTagConfig.reviewTag);
          removeTags.push(rubric.autoTagConfig.passTag);
        }
      }

      const allTicketFindings = await this.repo.listPiiFindingsForTicket(tenant.id, input.ticketId);
      const hasOpenFlaggedPii = allTicketFindings.some((f) => f.status === 'flagged');
      if (hasOpenFlaggedPii) {
        additionalTags.push(rubric.autoTagConfig.piiTag);
      } else {
        removeTags.push(rubric.autoTagConfig.piiTag);
      }

      if (autoRedactedAttachmentIds.length > 0) {
        additionalTags.push(rubric.autoTagConfig.redactedTag);
      }

      let internalNote: string | undefined;
      if (
        computed.piiDetected &&
        rubric.autoTagConfig.addInternalNoteOnPii &&
        (autoRedactedAttachmentIds.length > 0 || newlyFlaggedFindings.length > 0)
      ) {
        const cats = computed.piiResults
          .filter((r) => r.flagged)
          .map((r) => `${r.label} (${Math.round(r.probability * 100)}%)`)
          .join(', ');
        const severityLabel =
          computed.piiSeverity.charAt(0).toUpperCase() + computed.piiSeverity.slice(1);
        const hasFlaggedFileAttachment = newlyFlaggedFindings.some(
          (f) => f.commentId !== '0' && /^\d+$/.test(f.attachmentId),
        );
        internalNote =
          autoRedactedAttachmentIds.length > 0
            ? [
                '[RubricCheck PII Guardrail] Attachment auto-redacted',
                `Detected: ${cats}`,
                piiOnly
                  ? `Action: ${autoRedactedAttachmentIds.length} attachment${autoRedactedAttachmentIds.length === 1 ? '' : 's'} permanently removed`
                  : `Action: ${autoRedactedAttachmentIds.length} attachment${autoRedactedAttachmentIds.length === 1 ? '' : 's'} permanently removed · QA Score ${computed.overallScore}/100`,
              ].join('\n')
            : [
                '[RubricCheck PII Guardrail] Sensitive data detected',
                `Detected: ${cats}`,
                `Severity: ${severityLabel}`,
                hasFlaggedFileAttachment
                  ? 'Next step: Review and redact the flagged attachment in the RubricCheck sidebar.'
                  : 'Next step: Redact the sensitive text in Zendesk, then dismiss the alert in the RubricCheck sidebar.',
              ].join('\n');
      }

      try {
        await this.zendesk.applyTicketTagsAndNote(tenant, input.ticketId, {
          additionalTags,
          removeTags,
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
