import React, { useCallback, useEffect, useRef, useState } from 'react';
import { PII_CATEGORY_META } from '@rubriccheck/shared';
import type { ApiClient, EvaluationDTO, PiiFindingDTO, TicketQuotaDTO } from '../lib/api';
import { buildManualScanSample } from '../lib/samples';
import { formatEvaluatedLabel } from '../lib/time';
import type { DashTab } from './Dashboard';
import {
  CheckIcon,
  ChevronIcon,
  ExternalIcon,
  LockIcon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from '../components/Icons';
import { InfoTooltip } from '../components/InfoTooltip';

interface Props {
  api: ApiClient;
  ticketId: string;
  subdomain: string;
  oauthConnected: boolean;
  userRole?: 'admin' | 'agent';
  inZendesk?: boolean;
  standaloneFrame?: boolean;
  onResize?: (heightPx: number) => void;
  onOpenDashboard: (tab?: DashTab) => void;
  onNotify: (msg: string) => void;
}

export function TicketSidebar({
  api,
  ticketId,
  subdomain,
  oauthConnected,
  userRole,
  inZendesk = false,
  standaloneFrame = false,
  onResize,
  onOpenDashboard,
  onNotify,
}: Props) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [evaluation, setEvaluation] = useState<EvaluationDTO | null>(null);
  const [findings, setFindings] = useState<PiiFindingDTO[]>([]);
  const [resolvedRole, setResolvedRole] = useState<'admin' | 'agent'>(userRole ?? 'agent');
  const [quota, setQuota] = useState<TicketQuotaDTO>({
    exhausted: false,
  });
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [wasCached, setWasCached] = useState(false);
  const [expandedCriterionId, setExpandedCriterionId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [busyFindingId, setBusyFindingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scanInFlightRef = useRef(false);

  const syncHeight = useCallback(() => {
    if (!onResize) return;
    const el = rootRef.current;
    if (!el) return;
    const measured = Math.ceil(el.getBoundingClientRect().height);
    if (measured > 0) {
      onResize(measured + 2);
    }
  }, [onResize]);

  // Continuously keep ZAF iframe height matched to rendered content (zero internal scrollbars)
  useEffect(() => {
    if (!onResize) return;
    const el = rootRef.current;
    if (!el) return;

    let rafId = 0;
    const scheduleSync = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(syncHeight);
    };

    scheduleSync();
    const settleTimer = window.setTimeout(scheduleSync, 140);

    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;
    resizeObserver?.observe(el);

    const mutationObserver =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(scheduleSync) : null;
    mutationObserver?.observe(el, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
    window.addEventListener('resize', scheduleSync);

    return () => {
      cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimer);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener('resize', scheduleSync);
    };
  }, [onResize, syncHeight, inZendesk]);

  // Also trigger explicit post-render sync on interactive state transitions
  useEffect(() => {
    const rafId = requestAnimationFrame(syncHeight);
    return () => cancelAnimationFrame(rafId);
  }, [loading, scanning, evaluation, findings, expandedCriterionId, confirmingId, error, syncHeight]);

  useEffect(() => {
    if (userRole) {
      setResolvedRole(userRole);
    }
  }, [userRole]);

  useEffect(() => {
    let cancelled = false;

    async function loadTicketState() {
      setLoading(true);
      setError(null);
      setWasCached(false);
      try {
        const data = await api.getTicketEvaluation(ticketId);
        if (cancelled) return;
        setEvaluation(data.evaluation);
        setFindings(data.piiFindings);
        if (data.currentUser?.role) {
          setResolvedRole(data.currentUser.role);
        }
        setQuota(data.quota);
      } catch (err) {
        if (!cancelled) setError((err as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void loadTicketState();
    return () => {
      cancelled = true;
    };
  }, [api, ticketId]);

  async function handleScan(mode: 'live' | 'demo-pii' | 'demo-clean' = 'live') {
    if (scanInFlightRef.current) return;
    scanInFlightRef.current = true;
    setScanning(true);
    setError(null);
    const isZendeskTicket = /^\d+$/.test(ticketId);
    try {
      if (mode === 'live' && oauthConnected && isZendeskTicket) {
        const res = await api.evaluateTicket(ticketId);
        setEvaluation(res.evaluation);
        setFindings(res.piiFindings);
        setWasCached(Boolean(res.cached));
        setQuota((q) => ({ ...q, ...res.quota }));
        if (res.evaluation) {
          const isPiiOnlyRes =
            res.evaluation.scanMode === 'pii_only' || res.evaluation.criteriaResults.length === 0;
          onNotify(
            isPiiOnlyRes
              ? `PII Guardrail scanned on #${ticketId}`
              : res.cached
                ? `Ticket #${ticketId} unchanged (cached score ${res.evaluation.overallScore}/100)`
                : `Ticket #${ticketId} scored ${res.evaluation.overallScore}/100`,
          );
        }
      } else {
        const sample = buildManualScanSample(mode === 'demo-clean' ? 'clean-ticket' : 'payment-card');
        const res = await api.simulateTicket({
          ticketId,
          assigneeId: 'unassigned',
          lastCommentId: `cmt_${Date.now()}`,
          transcriptText: sample.transcript,
          attachments: sample.file
            ? [
                {
                  attachmentId: `att_${ticketId}_sample`,
                  commentId: '0',
                  filename: sample.file.filename,
                  mimeType: sample.file.mimeType,
                  base64Data: sample.file.base64Data,
                },
              ]
            : [],
        });
        setEvaluation(res.evaluation);
        setFindings(res.piiFindings);
        setWasCached(Boolean(res.cached));
        setQuota((q) => ({ ...q, ...res.quota }));
        if (res.evaluation) {
          onNotify(
            res.evaluation.piiDetected
              ? `PII flagged on #${ticketId}`
              : `Ticket #${ticketId} scored ${res.evaluation.overallScore}/100`,
          );
        }
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      scanInFlightRef.current = false;
      setScanning(false);
    }
  }

  async function handleRedact(findingId: string) {
    setBusyFindingId(findingId);
    setError(null);
    try {
      const res = await api.redactFinding(findingId);
      setFindings((prev) => prev.map((f) => (f.id === findingId ? res.finding : f)));
      setConfirmingId(null);
      onNotify(`Attachment #${res.finding.attachmentId} redacted`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyFindingId(null);
    }
  }

  async function handleDismiss(findingId: string) {
    setBusyFindingId(findingId);
    setError(null);
    try {
      const res = await api.dismissFinding(findingId);
      setFindings((prev) => prev.map((f) => (f.id === findingId ? res.finding : f)));
      onNotify('Alert dismissed');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyFindingId(null);
    }
  }

  const isAdmin = resolvedRole === 'admin';
  const openFindings = findings.filter((f) => f.status === 'flagged');
  const redactedFindings = findings.filter((f) => f.status === 'redacted');
  const isPiiOnlyEval = Boolean(
    evaluation && (evaluation.scanMode === 'pii_only' || evaluation.criteriaResults.length === 0),
  );
  const hasAdminQuotaMetrics =
    isAdmin &&
    typeof quota.used === 'number' &&
    typeof quota.limit === 'number' &&
    Boolean(quota.planTier);
  const quotaUsed = typeof quota.used === 'number' ? quota.used : 0;
  const quotaLimit = typeof quota.limit === 'number' ? quota.limit : 1;
  const quotaPct = Math.min(100, Math.round((quotaUsed / Math.max(1, quotaLimit)) * 100));
  const quotaExhausted = Boolean(
    quota.exhausted ||
      (typeof quota.used === 'number' && typeof quota.limit === 'number' && quota.used >= quota.limit),
  );

  const statusBadge =
    evaluation && !isPiiOnlyEval
      ? evaluation.hasCriticalFail
        ? { label: 'Critical fail', cls: 'badge-danger' }
        : evaluation.passed
          ? { label: 'Pass', cls: 'badge-pass' }
          : { label: 'Needs coaching', cls: 'badge-warn' }
      : null;

  const scoreBarColor = evaluation
    ? evaluation.hasCriticalFail
      ? 'var(--zd-danger-bg)'
      : evaluation.passed
        ? 'var(--zd-success-bg)'
        : 'var(--zd-warning-bg)'
    : 'var(--zd-meter-primary)';

  return (
    <div
      ref={rootRef}
      className={`sidebar-shell ${inZendesk ? 'zaf-embed' : ''} ${
        standaloneFrame ? 'standalone-frame' : ''
      }`}
      role="region"
      aria-label="RubricCheck QA Ticket Sidebar"
    >
      <header className="sb-header">
        <span className="sb-ticket-pill">
          Ticket <strong className="mono">#{ticketId}</strong>
        </span>
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          disabled={scanning || (quotaExhausted && (!evaluation || isPiiOnlyEval))}
          onClick={() => void handleScan(oauthConnected ? 'live' : 'demo-pii')}
        >
          <RefreshIcon size={13} spin={scanning} />
          {scanning ? 'Scanning' : !evaluation ? 'Scan' : isPiiOnlyEval ? 'Run QA' : 'Re-scan'}
        </button>
      </header>

      <main className="sb-main">
        {error && (
          <div style={{ padding: '10px 14px 0' }}>
            <div className="error-banner" role="alert" style={{ marginBottom: 0 }}>
              {error}
            </div>
          </div>
        )}

        {loading ? (
          <div className="sb-block" aria-busy="true" aria-label="Loading ticket evaluation">
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
              <div className="skeleton" style={{ height: 32, width: 88 }} />
              <div className="skeleton" style={{ height: 22, width: 72 }} />
            </div>
            <div className="skeleton" style={{ height: 5, width: '100%', marginBottom: 16 }} />
            <div className="skeleton" style={{ height: 14, width: '66%', marginBottom: 10 }} />
            <div className="skeleton" style={{ height: 32, width: '100%', marginBottom: 8 }} />
            <div className="skeleton" style={{ height: 32, width: '100%' }} />
          </div>
        ) : (
          <>
            {/* PII Alert Panel — rendered ONLY when open findings exist */}
            {openFindings.length > 0 && (
              <section className="sb-pii-alert" aria-live="polite">
                <div className="sb-pii-alert-head">
                  <ShieldAlertIcon size={15} />
                  <span>PII detected ({openFindings.length})</span>
                </div>

                {openFindings.map((finding) => {
                  const categorySummary = finding.piiCategories
                    .map((cat) => PII_CATEGORY_META[cat]?.label ?? cat)
                    .join(', ');
                  const pct = Math.round(finding.maxProbability * 100);
                  const isRedactableFile =
                    finding.commentId !== '0' &&
                    /^\d+$/.test(finding.ticketId) &&
                    /^\d+$/.test(finding.attachmentId);
                  const isTextOnly = finding.attachmentId.startsWith('text');

                  return (
                    <div key={finding.id} className="sb-pii-item">
                      <div className="sb-pii-summary num">
                        {categorySummary} · {pct}%
                      </div>
                      <div className={`sb-pii-sub ${isRedactableFile ? 'mono' : ''}`}>
                        {isRedactableFile
                          ? `Attachment #${finding.attachmentId}`
                          : isTextOnly
                            ? 'Conversation text · Redact manually in Zendesk, then dismiss'
                            : `Manual scan · ${finding.attachmentId}`}
                      </div>

                      {isRedactableFile && confirmingId === finding.id ? (
                        <div
                          className="sb-pii-confirm"
                          role="alertdialog"
                          aria-label="Confirm permanent redaction"
                        >
                          <div style={{ marginBottom: 8, fontWeight: 500 }}>
                            Permanently delete this file from Zendesk? This cannot be undone.
                          </div>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="btn btn-danger btn-xs"
                              disabled={busyFindingId === finding.id}
                              onClick={() => void handleRedact(finding.id)}
                            >
                              {busyFindingId === finding.id ? 'Redacting…' : 'Confirm redact'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              disabled={busyFindingId === finding.id}
                              onClick={() => setConfirmingId(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {isRedactableFile && (
                            <button
                              type="button"
                              className="btn btn-danger btn-xs"
                              onClick={() => setConfirmingId(finding.id)}
                            >
                              Redact
                            </button>
                          )}
                          <button
                            type="button"
                            className={`btn ${isRedactableFile ? 'btn-ghost' : 'btn-secondary'} btn-xs`}
                            disabled={busyFindingId === finding.id}
                            onClick={() => void handleDismiss(finding.id)}
                          >
                            {busyFindingId === finding.id ? 'Dismissing…' : 'Dismiss'}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </section>
            )}

            {/* Empty State */}
            {!evaluation ? (
              <section className="sb-block">
                <h2 style={{ margin: '0 0 6px', fontSize: 14, fontWeight: 700 }}>
                  Not yet evaluated
                </h2>
                <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--zd-fg-subtle)' }}>
                  Run an automated rubric score and attachment PII check on this ticket.
                </p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={scanning || quotaExhausted}
                    onClick={() => void handleScan(oauthConnected ? 'live' : 'demo-pii')}
                  >
                    {scanning ? 'Scanning…' : 'Evaluate ticket'}
                  </button>
                  {!oauthConnected && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={scanning || quotaExhausted}
                      onClick={() => void handleScan('demo-clean')}
                    >
                      Run clean sample
                    </button>
                  )}
                </div>
              </section>
            ) : isPiiOnlyEval ? (
              <section className="sb-block sb-pii-only-block">
                <div className="sb-pii-only-head">
                  <span
                    className={`sb-pii-only-icon ${
                      openFindings.length > 0 ? 'danger' : 'safe'
                    }`}
                  >
                    {openFindings.length > 0 ? (
                      <ShieldAlertIcon size={16} />
                    ) : redactedFindings.length > 0 ? (
                      <CheckIcon size={15} />
                    ) : (
                      <ShieldCheckIcon size={16} />
                    )}
                  </span>
                  <div className="sb-pii-only-copy">
                    <div className="sb-pii-only-title-row">
                      <h2 className="sb-pii-only-title">PII Guardrail scanned</h2>
                      <span
                        className={`badge ${
                          openFindings.length > 0
                            ? 'badge-danger'
                            : redactedFindings.length > 0
                              ? 'badge-pass'
                              : 'badge-neutral'
                        }`}
                      >
                        {openFindings.length > 0
                          ? 'PII flagged'
                          : redactedFindings.length > 0
                            ? `${redactedFindings.length} redacted`
                            : 'Clear'}
                      </span>
                    </div>
                    <p className="sb-pii-only-sub">QA score runs on solve.</p>
                  </div>
                </div>

                <div className="sb-meta-line">
                  <span className="num">
                    {formatEvaluatedLabel(evaluation.evaluatedAt)} · {evaluation.attachmentCount}{' '}
                    attachment{evaluation.attachmentCount === 1 ? '' : 's'} · In-memory scan
                  </span>
                </div>

                <button
                  type="button"
                  className={`btn ${
                    openFindings.length > 0 ? 'btn-secondary' : 'btn-primary'
                  } btn-sm sb-pii-only-cta`}
                  disabled={scanning || quotaExhausted}
                  onClick={() => void handleScan(oauthConnected ? 'live' : 'demo-clean')}
                >
                  {scanning ? 'Running QA…' : 'Run full QA now'}
                </button>
              </section>
            ) : (
              <>
                {/* 2-Second Score Block */}
                <section className="sb-block">
                  <div className="sb-score-row">
                    <div>
                      <div className="sb-score-figure num">
                        <span className="sb-score-num">{evaluation.overallScore}</span>
                        <span className="sb-score-denom">/100</span>
                      </div>
                      <div className="sb-rubric-name">{evaluation.rubricName}</div>
                    </div>
                    {statusBadge && (
                      <span className={`badge ${statusBadge.cls}`}>{statusBadge.label}</span>
                    )}
                  </div>

                  <div className="sb-meter" aria-hidden="true">
                    <div
                      className="sb-meter-fill"
                      style={{
                        width: `${evaluation.overallScore}%`,
                        background: scoreBarColor,
                      }}
                    />
                  </div>

                  <div className="sb-meta-line">
                    <span className="num">
                      {wasCached ? 'Cached' : formatEvaluatedLabel(evaluation.evaluatedAt)} ·{' '}
                      {evaluation.attachmentCount} attachment
                      {evaluation.attachmentCount === 1 ? '' : 's'}
                    </span>
                    {wasCached && <span className="badge badge-neutral">0 quota</span>}
                  </div>
                </section>

                {/* Quiet Clean PII Line */}
                {openFindings.length === 0 && (
                  <section className="sb-block-tight">
                    <div className="sb-pii-clean">
                      <span className="sb-pii-clean-lead">
                        {redactedFindings.length > 0 ? (
                          <CheckIcon size={14} />
                        ) : (
                          <ShieldCheckIcon size={15} />
                        )}
                        {redactedFindings.length > 0
                          ? `${redactedFindings.length} attachment${
                              redactedFindings.length > 1 ? 's' : ''
                            } redacted`
                          : 'No PII detected'}
                      </span>
                      <span style={{ fontSize: 11.5, color: 'var(--zd-fg-muted)' }}>
                        In-memory scan
                      </span>
                    </div>
                  </section>
                )}

                {/* Collapsible Criteria */}
                <section className="sb-block sb-criteria-section">
                  <div className="sb-section-head">
                    <h3 className="sb-section-label">Criteria</h3>
                    <span className="sb-section-count num">
                      {evaluation.criteriaResults.filter((c) => c.passed && !c.criticalFailed).length}/
                      {evaluation.criteriaResults.length} passed
                    </span>
                  </div>
                  <div className="sb-criteria">
                    {evaluation.criteriaResults.map((c) => {
                      const isExpanded = expandedCriterionId === c.criterionId;
                      const dotColor = c.criticalFailed
                        ? 'var(--zd-danger-bg)'
                        : c.passed
                          ? 'var(--zd-success-bg)'
                          : 'var(--zd-warning-bg)';
                      const pillCls = c.criticalFailed
                        ? 'badge-danger'
                        : c.passed
                          ? 'badge-pass'
                          : 'badge-warn';

                      return (
                        <div
                          key={c.criterionId}
                          className={`sb-criterion ${isExpanded ? 'open' : ''}`}
                        >
                          <button
                            type="button"
                            className="sb-criterion-trigger"
                            aria-expanded={isExpanded}
                            onClick={() =>
                              setExpandedCriterionId(isExpanded ? null : c.criterionId)
                            }
                          >
                            <span className="sb-criterion-left">
                              <span className="sb-dot" style={{ background: dotColor }} />
                              <span className="sb-criterion-label" title={c.label}>
                                {c.label}
                              </span>
                            </span>
                            <span className="sb-criterion-right">
                              <span className={`badge ${pillCls} sb-score-pill num`}>
                                {c.kind === 'score'
                                  ? `${c.rawValue.toFixed(1)}/${c.maxValue}`
                                  : c.passed
                                    ? 'Pass'
                                    : 'Fail'}
                              </span>
                              <span className="sb-criterion-chevron">
                                <ChevronIcon size={13} rotated={isExpanded} />
                              </span>
                            </span>
                          </button>

                          {isExpanded && (
                            <div className="sb-criterion-detail">
                              <div className="sb-criterion-detail-meta num">
                                <span>
                                  Score: <strong>{Math.round(c.normalizedScore)}%</strong>
                                </span>
                                <span>Weight: {c.weight}%</span>
                                {c.confidence > 0 && (
                                  <span>Conf: {Math.round(c.confidence * 100)}%</span>
                                )}
                              </div>
                              <div className="sb-meter sb-meter-detail" style={{ marginTop: 0 }}>
                                <div
                                  className="sb-meter-fill"
                                  style={{
                                    width: `${c.normalizedScore}%`,
                                    background: dotColor,
                                  }}
                                />
                              </div>
                              {c.criticalFailed && (
                                <div className="sb-criterion-critical">
                                  Critical compliance fail overrides ticket pass status.
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              </>
            )}
          </>
        )}
      </main>

      {/* Quiet Quota & Dashboard Footer */}
      <footer className="sb-footer">
        {quotaExhausted && (
          <div className="sb-quota-alert">
            {isAdmin ? (
              <>
                <span>Monthly quota reached</span>
                <button
                  type="button"
                  className="btn-link"
                  onClick={() => onOpenDashboard('billing')}
                >
                  Upgrade
                </button>
              </>
            ) : (
              <span>Monthly evaluation limit reached · Contact your Zendesk admin</span>
            )}
          </div>
        )}

        {hasAdminQuotaMetrics && (
          <>
            <div className="sb-quota-row">
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  textTransform: 'capitalize',
                }}
              >
                {quota.planTier} plan
                <InfoTooltip
                  label="Quota information"
                  text="Monthly unique ticket evaluations. Re-scanning an unchanged ticket uses cached results at 0 quota."
                />
              </span>
              <span className="num">
                {quotaUsed.toLocaleString()} / {quotaLimit.toLocaleString()}
              </span>
            </div>
            <div className="sb-meter" style={{ marginTop: 6 }}>
              <div
                className="sb-meter-fill"
                style={{
                  width: `${quotaPct}%`,
                  minWidth: quotaUsed > 0 ? 6 : 0,
                  background:
                    quotaPct >= 95
                      ? 'var(--zd-danger-bg)'
                      : quotaPct >= 80
                        ? 'var(--zd-warning-bg)'
                        : 'var(--zd-meter-primary)',
                }}
              />
            </div>
          </>
        )}

        <div
          className={`sb-footer-actions ${
            !hasAdminQuotaMetrics && !quotaExhausted ? 'sb-footer-actions-compact' : ''
          }`}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <LockIcon size={11} />
            Zero storage · {subdomain}
          </span>
          <button
            type="button"
            className="btn-link"
            style={{ fontSize: 12 }}
            onClick={() => onOpenDashboard('overview')}
          >
            Dashboard
            <ExternalIcon size={11} />
          </button>
        </div>
      </footer>
    </div>
  );
}
