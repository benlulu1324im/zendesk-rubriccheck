import React, { useEffect, useState } from 'react';
import { PII_CATEGORY_META, type PlanTier } from '@rubriccheck/shared';
import type { ApiClient, EvaluationDTO, PiiFindingDTO } from '../lib/api';
import type { DashTab } from './Dashboard';
import {
  BrandMark,
  CheckIcon,
  ChevronIcon,
  ExternalIcon,
  LockIcon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from '../components/Icons';

interface Props {
  api: ApiClient;
  ticketId: string;
  subdomain: string;
  oauthConnected: boolean;
  standaloneFrame?: boolean;
  onOpenDashboard: (tab?: DashTab) => void;
  onNotify: (msg: string) => void;
}

export function TicketSidebar({
  api,
  ticketId,
  subdomain,
  oauthConnected,
  standaloneFrame = false,
  onOpenDashboard,
  onNotify,
}: Props) {
  const [evaluation, setEvaluation] = useState<EvaluationDTO | null>(null);
  const [findings, setFindings] = useState<PiiFindingDTO[]>([]);
  const [quota, setQuota] = useState<{ used: number; limit: number; planTier: PlanTier }>({
    used: 0,
    limit: 100,
    planTier: 'free',
  });
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [wasCached, setWasCached] = useState(false);
  const [expandedCriterionId, setExpandedCriterionId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [busyFindingId, setBusyFindingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function loadTicketState() {
    setLoading(true);
    setError(null);
    setWasCached(false);
    try {
      const data = await api.getTicketEvaluation(ticketId);
      setEvaluation(data.evaluation);
      setFindings(data.piiFindings);
      setQuota(data.quota);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadTicketState();
  }, [ticketId]);

  async function handleScan(mode: 'live' | 'demo-pii' | 'demo-clean' = 'live') {
    setScanning(true);
    setError(null);
    try {
      if (mode === 'live' && oauthConnected) {
        const res = await api.evaluateTicket(ticketId);
        setEvaluation(res.evaluation);
        setFindings(res.piiFindings);
        setWasCached(Boolean(res.cached));
        setQuota((q) => ({ ...q, used: res.quota.used, limit: res.quota.limit }));
        if (res.evaluation) {
          onNotify(
            res.cached
              ? `Ticket #${ticketId} unchanged — cached score (${res.evaluation.overallScore}/100)`
              : `Ticket #${ticketId} scored ${res.evaluation.overallScore}/100`,
          );
        }
      } else {
        const isPii = mode !== 'demo-clean';
        const res = await api.simulateTicket({
          ticketId,
          assigneeId: 'agent_demo_1',
          lastCommentId: `cmt_${Date.now()}`,
          transcriptText: isPii
            ? 'Customer: Hi, I was billed twice today. Here is a screenshot of my Visa credit card 4532-1190-8821-4242 and receipt.\nAgent: Hi there! Thanks for reaching out. I located the duplicate charge on invoice #8821 and issued a full refund back to your card (3-5 business days). Please avoid sending full card photos for your security.'
            : 'Customer: Can I add 3 more team members to my Starter workspace?\nAgent: Happy to help! Yes, all plans include unlimited seats. Go to Settings > Team > Invite Members, and your new teammates will get instant access. Let me know if you need anything else.',
          attachments: isPii
            ? [
                {
                  attachmentId: `att_${ticketId}_card`,
                  commentId: `cmt_${ticketId}_1`,
                  filename: 'customer_visa_card_photo.png',
                  mimeType: 'image/png',
                },
              ]
            : [],
        });
        setEvaluation(res.evaluation);
        setFindings(res.piiFindings);
        setWasCached(Boolean(res.cached));
        setQuota((q) => ({ ...q, used: res.quota.used, limit: res.quota.limit }));
        if (res.evaluation) {
          onNotify(
            res.evaluation.piiDetected
              ? `PII alert flagged on #${ticketId}`
              : `Ticket #${ticketId} scored ${res.evaluation.overallScore}/100`,
          );
        }
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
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
      onNotify(`Attachment #${res.finding.attachmentId} permanently redacted`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyFindingId(null);
    }
  }

  async function handleDismiss(findingId: string) {
    setBusyFindingId(findingId);
    try {
      const res = await api.dismissFinding(findingId);
      setFindings((prev) => prev.map((f) => (f.id === findingId ? res.finding : f)));
      onNotify('PII alert dismissed');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyFindingId(null);
    }
  }

  const openFindings = findings.filter((f) => f.status === 'flagged');
  const redactedFindings = findings.filter((f) => f.status === 'redacted');
  const quotaPct = Math.min(100, Math.round((quota.used / Math.max(1, quota.limit)) * 100));
  const quotaExhausted = quota.used >= quota.limit;

  const statusPill = evaluation
    ? evaluation.hasCriticalFail
      ? { label: 'Critical fail', cls: 'pill-danger' }
      : evaluation.passed
        ? { label: 'Pass', cls: 'pill-pass' }
        : { label: 'Needs Coaching', cls: 'pill-warn' }
    : null;

  const scoreBarColor = evaluation
    ? evaluation.hasCriticalFail
      ? 'var(--zd-danger-bg)'
      : evaluation.passed
        ? 'var(--zd-success-bg)'
        : 'var(--zd-warning-bg)'
    : 'var(--zd-primary-bg)';

  return (
    <div
      className={`sidebar-shell ${standaloneFrame ? 'standalone-frame' : ''}`}
      role="region"
      aria-label="RubricCheck QA Ticket Sidebar"
    >
      <header className="sb-header">
        <div className="sb-brand">
          <BrandMark size={20} />
          <div style={{ minWidth: 0 }}>
            <div className="sb-title">RubricCheck QA</div>
            <div className="sb-ticket-meta mono">#{ticketId}</div>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          disabled={scanning || (quotaExhausted && !evaluation)}
          onClick={() => void handleScan(oauthConnected ? 'live' : 'demo-pii')}
        >
          <RefreshIcon size={13} spin={scanning} />
          {scanning ? 'Scanning' : evaluation ? 'Re-scan' : 'Scan'}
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

        {/* Loading Skeleton */}
        {loading ? (
          <div className="sb-block" aria-busy="true" aria-label="Loading ticket evaluation">
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
              <div className="skeleton" style={{ height: 32, width: 88 }} />
              <div className="skeleton" style={{ height: 22, width: 76 }} />
            </div>
            <div className="skeleton" style={{ height: 4, width: '100%', marginBottom: 16 }} />
            <div className="skeleton" style={{ height: 14, width: '70%', marginBottom: 10 }} />
            <div className="skeleton" style={{ height: 32, width: '100%', marginBottom: 8 }} />
            <div className="skeleton" style={{ height: 32, width: '100%', marginBottom: 8 }} />
            <div className="skeleton" style={{ height: 32, width: '100%' }} />
          </div>
        ) : (
          <>
            {/* Elevated PII Alert Card — rendered ONLY when real open findings exist */}
            {openFindings.length > 0 && (
              <section className="sb-pii-alert" aria-live="polite">
                <div className="sb-pii-alert-head">
                  <ShieldAlertIcon size={15} />
                  <span>
                    PII detected in {openFindings.length} attachment
                    {openFindings.length > 1 ? 's' : ''}
                  </span>
                </div>

                {openFindings.map((finding) => (
                  <div key={finding.id} className="sb-pii-card">
                    <div className="sb-pii-card-top">
                      <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
                        Attachment #{finding.attachmentId}
                      </span>
                      <span className="pill pill-danger mono" style={{ fontSize: 11 }}>
                        {Math.round(finding.maxProbability * 100)}%
                      </span>
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 10 }}>
                      {finding.piiCategories.map((cat) => (
                        <span key={cat} className="pill pill-neutral" style={{ fontSize: 11 }}>
                          {PII_CATEGORY_META[cat]?.label ?? cat}
                        </span>
                      ))}
                    </div>

                    {confirmingId === finding.id ? (
                      <div className="sb-pii-confirm" role="alertdialog" aria-label="Confirm permanent redaction">
                        <div style={{ marginBottom: 8, fontWeight: 500 }}>
                          Permanent deletion in Zendesk. This file cannot be restored.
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
                        <button
                          type="button"
                          className="btn btn-danger btn-xs"
                          onClick={() => setConfirmingId(finding.id)}
                        >
                          Redact permanently
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs"
                          disabled={busyFindingId === finding.id}
                          onClick={() => void handleDismiss(finding.id)}
                        >
                          Dismiss
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </section>
            )}

            {/* Empty / Not Evaluated Yet State */}
            {!evaluation ? (
              <section className="sb-block">
                <h2 style={{ margin: '0 0 6px', fontSize: 14.5, fontWeight: 700 }}>
                  Ready to evaluate
                </h2>
                <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--zd-fg-subtle)' }}>
                  Score this conversation against your active QA rubric and check attached images or
                  PDFs for exposed PII.
                </p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={scanning || quotaExhausted}
                    onClick={() => void handleScan(oauthConnected ? 'live' : 'demo-pii')}
                  >
                    {scanning
                      ? 'Evaluating…'
                      : oauthConnected
                        ? 'Evaluate ticket'
                        : 'Run PII test scan'}
                  </button>
                  {!oauthConnected && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={scanning || quotaExhausted}
                      onClick={() => void handleScan('demo-clean')}
                    >
                      Run clean ticket scan
                    </button>
                  )}
                </div>
              </section>
            ) : (
              <>
                {/* 2-Second QA Score Block */}
                <section className="sb-block">
                  <div className="sb-score-row">
                    <div>
                      <div className="sb-score-figure num">
                        <span className="sb-score-num">{evaluation.overallScore}</span>
                        <span className="sb-score-denom">/100</span>
                      </div>
                      <div className="sb-rubric-name">{evaluation.rubricName}</div>
                    </div>
                    {statusPill && <span className={`pill ${statusPill.cls}`}>{statusPill.label}</span>}
                  </div>

                  <div className="sb-meter" aria-hidden="true">
                    <div
                      className="sb-meter-fill"
                      style={{ width: `${evaluation.overallScore}%`, background: scoreBarColor }}
                    />
                  </div>

                  <div className="sb-meta-line">
                    <span className="num">
                      {evaluation.latencyMs}ms · {evaluation.attachmentCount} attachment
                      {evaluation.attachmentCount === 1 ? '' : 's'}
                    </span>
                    {wasCached && <span className="pill pill-neutral">Cached · 0 quota</span>}
                  </div>
                </section>

                {/* Quiet PII Status Line when no open findings */}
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
                          ? `${redactedFindings.length} PII attachment${redactedFindings.length > 1 ? 's' : ''} redacted`
                          : 'No PII detected'}
                      </span>
                      <span style={{ fontSize: 11.5, color: 'var(--zd-fg-muted)' }}>RAM-only</span>
                    </div>
                  </section>
                )}

                {/* Collapsible Rubric Criteria */}
                <section className="sb-block" style={{ borderBottom: 'none' }}>
                  <h3 className="sb-section-label">Rubric criteria</h3>
                  <div className="sb-criteria">
                    {evaluation.criteriaResults.map((c) => {
                      const isExpanded = expandedCriterionId === c.criterionId;
                      const dotColor = c.criticalFailed
                        ? 'var(--zd-danger-bg)'
                        : c.passed
                          ? 'var(--zd-success-bg)'
                          : 'var(--zd-warning-bg)';
                      const textColor = c.criticalFailed
                        ? 'var(--zd-danger-fg)'
                        : c.passed
                          ? 'var(--zd-success-fg)'
                          : 'var(--zd-warning-fg)';

                      return (
                        <div key={c.criterionId} className="sb-criterion">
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
                            <span className="sb-criterion-right num" style={{ color: textColor }}>
                              {c.kind === 'score'
                                ? `${c.rawValue.toFixed(1)}/${c.maxValue}`
                                : c.passed
                                  ? 'Pass'
                                  : 'Fail'}
                              <ChevronIcon size={13} rotated={isExpanded} />
                            </span>
                          </button>

                          {isExpanded && (
                            <div className="sb-criterion-detail">
                              <div className="sb-criterion-detail-meta num">
                                <span>
                                  Score: <strong>{Math.round(c.normalizedScore)}%</strong>
                                </span>
                                <span>Weight: {c.weight}%</span>
                                <span>Conf: {Math.round(c.confidence * 100)}%</span>
                              </div>
                              <div className="sb-meter" style={{ marginTop: 0 }}>
                                <div
                                  className="sb-meter-fill"
                                  style={{
                                    width: `${c.normalizedScore}%`,
                                    background: dotColor,
                                  }}
                                />
                              </div>
                              {c.criticalFailed && (
                                <div
                                  style={{
                                    marginTop: 6,
                                    color: 'var(--zd-danger-fg)',
                                    fontWeight: 600,
                                  }}
                                >
                                  Critical compliance fail — overrides ticket pass status.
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

      {/* Quota & Upgrade Footer */}
      <footer className="sb-footer">
        {quotaExhausted && (
          <div className="sb-quota-alert">
            <span>Monthly quota reached</span>
            <button
              type="button"
              className="btn-link"
              onClick={() => onOpenDashboard('billing')}
            >
              Upgrade
            </button>
          </div>
        )}

        <div className="sb-quota-row">
          <span style={{ textTransform: 'capitalize' }}>{quota.planTier} plan</span>
          <span className="num">
            {quota.used.toLocaleString()} / {quota.limit.toLocaleString()} tickets
          </span>
        </div>
        <div className="sb-meter" style={{ marginTop: 6 }}>
          <div
            className="sb-meter-fill"
            style={{
              width: `${quotaPct}%`,
              background:
                quotaPct >= 95
                  ? 'var(--zd-danger-bg)'
                  : quotaPct >= 80
                    ? 'var(--zd-warning-bg)'
                    : 'var(--zd-primary-bg)',
            }}
          />
        </div>

        <div className="sb-footer-actions">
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
