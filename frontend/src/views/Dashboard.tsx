import React, { useEffect, useState } from 'react';
import {
  PII_CATEGORY_META,
  PLAN_CATALOG,
  type PiiCategory,
  type PlanTier,
  type RubricCriterion,
  type RubricInput,
  type RubricRecord,
} from '@rubriccheck/shared';
import type { ApiClient, BillingConfigDTO, OverviewDTO } from '../lib/api';
import type { ColorScheme } from '../lib/zaf';
import {
  BrandMark,
  CheckIcon,
  DownloadIcon,
  ExternalIcon,
  LockIcon,
  PlusIcon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TrashIcon,
} from '../components/Icons';

export type DashTab = 'overview' | 'rubrics' | 'tester' | 'billing';

interface Props {
  api: ApiClient;
  activeTab: DashTab;
  colorScheme: ColorScheme;
  onTabChange: (tab: DashTab) => void;
  onInspectTicket: (ticketId: string) => void;
  onNotify: (msg: string) => void;
}

function parseCsvList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function Dashboard({
  api,
  activeTab,
  colorScheme,
  onTabChange,
  onInspectTicket,
  onNotify,
}: Props) {
  const [overview, setOverview] = useState<OverviewDTO | null>(null);
  const [rubrics, setRubrics] = useState<RubricRecord[]>([]);
  const [templates, setTemplates] = useState<RubricInput[]>([]);
  const [billing, setBilling] = useState<BillingConfigDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Queue redaction 2-step confirmation
  const [confirmQueueId, setConfirmQueueId] = useState<string | null>(null);
  const [busyQueueId, setBusyQueueId] = useState<string | null>(null);

  // Rubric editor state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<RubricInput | null>(null);
  const [brandIdsInput, setBrandIdsInput] = useState('');
  const [groupIdsInput, setGroupIdsInput] = useState('');
  const [excludeTagsInput, setExcludeTagsInput] = useState('');
  const [savingRubric, setSavingRubric] = useState(false);
  const [showAutoRedactConfirm, setShowAutoRedactConfirm] = useState(false);
  const [ackIrreversibleChecked, setAckIrreversibleChecked] = useState(false);

  // Billing state
  const [annualBilling, setAnnualBilling] = useState(true);
  const [zdSubdomainInput, setZdSubdomainInput] = useState('');

  // Multimodal Tester state
  const [simTicketId, setSimTicketId] = useState('10499');
  const [simAssigneeId, setSimAssigneeId] = useState('agent_42');
  const [simTranscript, setSimTranscript] = useState(
    'Customer: Hi support, I noticed two charges of $79 on my Visa card 4532-1190-8821-4242. I attached a photo of the card and statement.\nAgent: Hi there, thank you for alerting us. I confirmed the duplicate charge on invoice #8821 and issued a full refund today (3-5 business days). For your safety, we will redact your card image right away.',
  );
  const [simFile, setSimFile] = useState<{
    filename: string;
    mimeType: string;
    base64Data?: string;
  } | null>({
    filename: 'visa_credit_card_photo.png',
    mimeType: 'image/png',
  });
  const [simRunning, setSimRunning] = useState(false);

  function loadDraftFromRubric(r: RubricInput, id: string | null) {
    setEditingId(id);
    setDraft({
      name: r.name,
      description: r.description,
      isDefault: r.isDefault,
      brandIds: r.brandIds ?? [],
      groupIds: r.groupIds ?? [],
      excludeTags: r.excludeTags ?? [],
      passScoreThreshold: r.passScoreThreshold,
      criteria: r.criteria,
      piiConfig: r.piiConfig,
      autoTagConfig: r.autoTagConfig,
    });
    setBrandIdsInput((r.brandIds ?? []).join(', '));
    setGroupIdsInput((r.groupIds ?? []).join(', '));
    setExcludeTagsInput((r.excludeTags ?? []).join(', '));
    setShowAutoRedactConfirm(false);
  }

  async function refreshAll() {
    setLoading(true);
    setError(null);
    try {
      const [ov, rubRes, tplRes, billRes] = await Promise.all([
        api.getOverview(),
        api.listRubrics(),
        api.listTemplates(),
        api.getBillingConfig(),
      ]);
      setOverview(ov);
      setRubrics(rubRes.rubrics);
      setTemplates(tplRes.templates);
      setBilling(billRes);
      setZdSubdomainInput((prev) => prev || ov.tenant.zendeskSubdomain);
      if (rubRes.rubrics.length > 0 && !draft) {
        loadDraftFromRubric(rubRes.rubrics[0], rubRes.rubrics[0].id);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refreshAll();
  }, []);

  async function handleRedactFromQueue(findingId: string) {
    setBusyQueueId(findingId);
    setError(null);
    try {
      const res = await api.redactFinding(findingId);
      setConfirmQueueId(null);
      onNotify(`Attachment #${res.finding.attachmentId} redacted on #${res.finding.ticketId}`);
      await refreshAll();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyQueueId(null);
    }
  }

  async function handleExportCsv() {
    try {
      const csv = await api.downloadCsv();
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `rubriccheck-${overview?.tenant.zendeskSubdomain || 'export'}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify('CSV report downloaded');
    } catch (err) {
      onNotify((err as Error).message);
    }
  }

  async function handleSaveRubric() {
    if (!draft) return;
    setSavingRubric(true);
    setError(null);
    const canRoute = currentPlanDef.multiBrand;
    const payload: RubricInput = {
      ...draft,
      brandIds: canRoute ? parseCsvList(brandIdsInput) : [],
      groupIds: canRoute ? parseCsvList(groupIdsInput) : [],
      excludeTags: parseCsvList(excludeTagsInput),
    };
    try {
      if (editingId) {
        const updated = await api.updateRubric(editingId, payload);
        loadDraftFromRubric(updated.rubric, updated.rubric.id);
        onNotify(`Saved "${payload.name}"`);
      } else {
        const created = await api.createRubric(payload);
        loadDraftFromRubric(created.rubric, created.rubric.id);
        onNotify(`Created "${payload.name}"`);
      }
      await refreshAll();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingRubric(false);
    }
  }

  async function handleDeleteRubric(id: string) {
    try {
      await api.deleteRubric(id);
      setEditingId(null);
      setDraft(null);
      onNotify('Rubric deleted');
      await refreshAll();
    } catch (err) {
      onNotify((err as Error).message);
    }
  }

  function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : '';
      setSimFile({
        filename: file.name,
        mimeType: file.type || 'image/png',
        base64Data: base64,
      });
    };
    reader.readAsDataURL(file);
  }

  async function handleRunSimulation() {
    setSimRunning(true);
    setError(null);
    try {
      const res = await api.simulateTicket({
        ticketId: simTicketId,
        assigneeId: simAssigneeId || 'agent_sim_1',
        lastCommentId: `cmt_${Date.now()}`,
        transcriptText: simTranscript,
        attachments: simFile
          ? [
              {
                attachmentId: `att_${Date.now()}`,
                commentId: `cmt_${Date.now()}`,
                filename: simFile.filename,
                mimeType: simFile.mimeType,
                base64Data: simFile.base64Data,
              },
            ]
          : [],
      });
      await refreshAll();
      if (res.evaluation) {
        onNotify(
          `Scanned #${simTicketId}: ${res.evaluation.overallScore}/100 · PII ${res.evaluation.piiDetected ? res.evaluation.piiSeverity : 'clean'}`,
        );
      }
      onInspectTicket(simTicketId);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSimRunning(false);
    }
  }

  function openPaddleCheckout(tier: 'starter' | 'growth' | 'scale') {
    if (!billing) return;
    const priceId = annualBilling ? billing.prices[tier].annual : billing.prices[tier].monthly;
    if (!billing.clientToken) {
      onNotify('Paddle client token is not configured.');
      return;
    }
    if (!window.Paddle) {
      onNotify('Paddle.js failed to load.');
      return;
    }
    if (billing.environment === 'sandbox' && window.Paddle.Environment) {
      window.Paddle.Environment.set('sandbox');
    }
    window.Paddle.Initialize({ token: billing.clientToken });
    window.Paddle.Checkout.open({
      items: [{ priceId, quantity: 1 }],
      customData: {
        app: 'rubriccheck-qa',
        zendesk_subdomain: billing.subdomain,
        tier,
      },
      settings: {
        displayMode: 'overlay',
        theme: colorScheme,
        locale: 'en',
      },
    });
  }

  async function openCustomerPortal() {
    try {
      const { url } = await api.createPortalSession();
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (err) {
      onNotify((err as Error).message);
    }
  }

  function addCriterion(kind: 'score' | 'noul') {
    if (!draft) return;
    const id = `crit_${Date.now().toString(36)}`;
    const next: RubricCriterion =
      kind === 'score'
        ? {
            id,
            kind: 'score',
            label: 'New rubric criterion',
            instructions: 'Rate the agent response quality on this dimension.',
            weight: 15,
            levels: ['Poor', 'Below standard', 'Acceptable', 'Strong', 'Exceptional'],
          }
        : {
            id,
            kind: 'noul',
            label: 'New compliance check',
            instructions: 'Did the agent follow the required verification policy?',
            weight: 10,
            trueDescription: 'Policy followed properly.',
            falseDescription: 'Policy missed or violated.',
            passThreshold: 0.65,
            criticalFail: false,
          };
    setDraft({ ...draft, criteria: [...draft.criteria, next] });
  }

  const currentPlanDef = overview ? PLAN_CATALOG[overview.tenant.planTier] : PLAN_CATALOG.free;
  const quotaPct = overview
    ? Math.min(
        100,
        Math.round(
          (overview.tenant.monthlyTicketCount / Math.max(1, overview.tenant.monthlyTicketLimit)) *
            100,
        ),
      )
    : 0;

  return (
    <div className="dash-shell">
      <header className="dash-topbar">
        <div className="dash-topbar-left">
          <div className="dash-brand">
            <BrandMark size={24} />
            <div>
              <div className="dash-brand-name">RubricCheck QA</div>
              <div className="dash-brand-sub mono">
                {overview ? `${overview.tenant.zendeskSubdomain}.zendesk.com` : 'Loading…'}
              </div>
            </div>
          </div>

          <nav className="dash-nav" aria-label="Dashboard sections">
            {(
              [
                ['overview', 'Overview'],
                ['rubrics', 'Rubrics'],
                ['tester', 'PII Tester'],
                ['billing', 'Billing & Connection'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`dash-tab ${activeTab === id ? 'active' : ''}`}
                aria-current={activeTab === id ? 'page' : undefined}
                onClick={() => onTabChange(id)}
              >
                {label}
                {id === 'overview' && overview && overview.metrics.activePiiAlerts > 0 && (
                  <span className="dash-tab-count num">{overview.metrics.activePiiAlerts}</span>
                )}
              </button>
            ))}
          </nav>
        </div>

        <div className="dash-topbar-right">
          <span className="conn-indicator">
            <span
              className="conn-dot"
              style={{
                background: overview?.tenant.oauthConnected
                  ? 'var(--zd-success-bg)'
                  : 'var(--zd-warning-bg)',
              }}
            />
            {overview?.tenant.oauthConnected ? 'Connected' : 'Not connected'}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={() => void refreshAll()}
          >
            <RefreshIcon size={13} spin={loading} />
            Refresh
          </button>
        </div>
      </header>

      <main className="dash-main">
        {error && (
          <div className="error-banner" role="alert">
            {error}
          </div>
        )}

        {loading && !overview ? (
          <div className="surface">
            <div className="surface-body" aria-busy="true">
              <div className="skeleton" style={{ height: 22, width: 220, marginBottom: 14 }} />
              <div className="skeleton" style={{ height: 76, width: '100%', marginBottom: 14 }} />
              <div className="skeleton" style={{ height: 140, width: '100%' }} />
            </div>
          </div>
        ) : (
          overview && (
            <>
              {/* ===================== TAB 1: OVERVIEW ===================== */}
              {activeTab === 'overview' && (
                <>
                  <div className="page-head">
                    <div>
                      <h1 className="page-title">Quality &amp; PII overview</h1>
                      <p className="page-subtitle">
                        Automated rubric scores and attachment PII posture across your workspace.
                      </p>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleExportCsv()}
                      >
                        <DownloadIcon size={13} />
                        Export CSV {!currentPlanDef.csvExport && '(Growth+)'}
                      </button>
                    </div>
                  </div>

                  {/* 4-column KPI Band */}
                  <section className="kpi-band" aria-label="Workspace metrics">
                    <div className="kpi-cell">
                      <div className="kpi-label">Average QA score</div>
                      <div className="kpi-value num">
                        {overview.metrics.averageScore}
                        <span style={{ fontSize: 15, fontWeight: 500, color: 'var(--zd-fg-muted)' }}>
                          /100
                        </span>
                      </div>
                      <div className="kpi-sub num">
                        {overview.metrics.totalEvaluated} ticket
                        {overview.metrics.totalEvaluated === 1 ? '' : 's'} ·{' '}
                        {overview.metrics.avgLatencyMs}ms avg
                      </div>
                    </div>

                    <div className="kpi-cell">
                      <div className="kpi-label">Pass rate</div>
                      <div className="kpi-value num">{overview.metrics.passRate}%</div>
                      <div className="kpi-sub">Weighted rubric threshold</div>
                    </div>

                    <div className="kpi-cell">
                      <div className="kpi-label">Open PII alerts</div>
                      <div
                        className="kpi-value num"
                        style={{
                          color:
                            overview.metrics.activePiiAlerts > 0
                              ? 'var(--zd-danger-fg)'
                              : 'var(--zd-success-fg)',
                        }}
                      >
                        {overview.metrics.activePiiAlerts}
                      </div>
                      <div className="kpi-sub num">
                        {overview.metrics.redactedCount} redacted via Zendesk API
                      </div>
                    </div>

                    <div className="kpi-cell">
                      <div className="kpi-label">
                        Monthly quota ({currentPlanDef.name})
                      </div>
                      <div className="kpi-value num">
                        {overview.tenant.monthlyTicketCount.toLocaleString()}
                        <span style={{ fontSize: 14, fontWeight: 500, color: 'var(--zd-fg-muted)' }}>
                          /{overview.tenant.monthlyTicketLimit.toLocaleString()}
                        </span>
                      </div>
                      <div className="sb-meter" style={{ marginTop: 8 }}>
                        <div
                          className="sb-meter-fill"
                          style={{
                            width: `${quotaPct}%`,
                            background:
                              quotaPct >= 90 ? 'var(--zd-danger-bg)' : 'var(--zd-primary-bg)',
                          }}
                        />
                      </div>
                    </div>
                  </section>

                  {/* Open PII Queue */}
                  <section className="surface">
                    {overview.openPiiFindings.length === 0 ? (
                      <div className="calm-row">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <span style={{ color: 'var(--zd-success-fg)', display: 'inline-flex' }}>
                            <ShieldCheckIcon size={18} />
                          </span>
                          <div>
                            <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                              No exposed PII attachments awaiting review
                            </div>
                            <div style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)' }}>
                              Screenshots and PDFs are scanned in RAM automatically upon upload.
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => onTabChange('tester')}
                        >
                          Open PII Tester
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="surface-head">
                          <h2 className="surface-title" style={{ color: 'var(--zd-danger-fg)' }}>
                            <ShieldAlertIcon size={16} />
                            Open PII exposure queue ({overview.openPiiFindings.length})
                          </h2>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => onTabChange('tester')}
                          >
                            Test PII scan
                          </button>
                        </div>
                        <div className="table-wrap">
                          <table className="zd-table">
                            <thead>
                              <tr>
                                <th>Ticket</th>
                                <th>Attachment ID</th>
                                <th>Detected categories</th>
                                <th>Confidence</th>
                                <th>Action</th>
                              </tr>
                            </thead>
                            <tbody>
                              {overview.openPiiFindings.map((f) => (
                                <tr key={f.id}>
                                  <td>
                                    <button
                                      type="button"
                                      className="btn-link mono"
                                      onClick={() => onInspectTicket(f.ticketId)}
                                    >
                                      #{f.ticketId}
                                    </button>
                                  </td>
                                  <td className="mono" style={{ fontSize: 12.5 }}>
                                    #{f.attachmentId}
                                  </td>
                                  <td>
                                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                                      {f.piiCategories.map((c) => (
                                        <span key={c} className="pill pill-danger">
                                          {PII_CATEGORY_META[c]?.label ?? c}
                                        </span>
                                      ))}
                                    </div>
                                  </td>
                                  <td className="num" style={{ fontSize: 13 }}>
                                    {Math.round(f.maxProbability * 100)}%
                                  </td>
                                  <td>
                                    {confirmQueueId === f.id ? (
                                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                        <button
                                          type="button"
                                          className="btn btn-danger btn-xs"
                                          disabled={busyQueueId === f.id}
                                          onClick={() => void handleRedactFromQueue(f.id)}
                                        >
                                          {busyQueueId === f.id ? 'Redacting…' : 'Confirm delete'}
                                        </button>
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-xs"
                                          onClick={() => setConfirmQueueId(null)}
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    ) : (
                                      <button
                                        type="button"
                                        className="btn btn-danger btn-xs"
                                        onClick={() => setConfirmQueueId(f.id)}
                                      >
                                        Redact permanently
                                      </button>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </>
                    )}
                  </section>

                  {/* Recent Evaluations Table (strictly Data-Minimized) */}
                  <section className="surface">
                    <div className="surface-head">
                      <h2 className="surface-title">Recent evaluations</h2>
                      <span style={{ fontSize: 12, color: 'var(--zd-fg-muted)' }}>
                        Zero ticket content stored — IDs and scores only
                      </span>
                    </div>

                    {overview.recentEvaluations.length === 0 ? (
                      <div className="surface-body" style={{ color: 'var(--zd-fg-subtle)' }}>
                        No evaluated tickets yet. Run a scan in{' '}
                        <button
                          type="button"
                          className="btn-link"
                          onClick={() => onTabChange('tester')}
                        >
                          PII Tester
                        </button>{' '}
                        or open any Zendesk ticket to evaluate live.
                      </div>
                    ) : (
                      <div className="table-wrap">
                        <table className="zd-table">
                          <thead>
                            <tr>
                              <th>Ticket</th>
                              <th>Rubric</th>
                              <th>Assignee ID</th>
                              <th>Score</th>
                              <th>Status</th>
                              <th>PII</th>
                              <th>Latency</th>
                            </tr>
                          </thead>
                          <tbody>
                            {overview.recentEvaluations.map((ev) => (
                              <tr key={ev.id}>
                                <td>
                                  <button
                                    type="button"
                                    className="btn-link mono"
                                    onClick={() => onInspectTicket(ev.ticketId)}
                                  >
                                    #{ev.ticketId}
                                  </button>
                                </td>
                                <td style={{ minWidth: 185 }}>{ev.rubricName}</td>
                                <td className="mono" style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)' }}>
                                  {ev.assigneeId}
                                </td>
                                <td className="num" style={{ fontWeight: 700 }}>
                                  {ev.overallScore}/100
                                </td>
                                <td>
                                  <span
                                    className={`pill ${
                                      ev.hasCriticalFail
                                        ? 'pill-danger'
                                        : ev.passed
                                          ? 'pill-pass'
                                          : 'pill-warn'
                                    }`}
                                  >
                                    {ev.hasCriticalFail
                                      ? 'Critical fail'
                                      : ev.passed
                                        ? 'Pass'
                                        : 'Needs Coaching'}
                                  </span>
                                </td>
                                <td>
                                  {ev.piiDetected ? (
                                    <span className="pill pill-danger">
                                      Flagged ({ev.piiSeverity})
                                    </span>
                                  ) : (
                                    <span className="pill pill-neutral">Clean</span>
                                  )}
                                </td>
                                <td className="num" style={{ color: 'var(--zd-fg-subtle)' }}>
                                  {ev.latencyMs}ms
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                </>
              )}

              {/* ===================== TAB 2: RUBRICS ===================== */}
              {activeTab === 'rubrics' && draft && (
                <>
                  <div className="page-head">
                    <div>
                      <h1 className="page-title">Rubrics &amp; routing policies</h1>
                      <p className="page-subtitle">
                        Configure weighted QA criteria, ticket exclusions, brand routing, and PII
                        guardrails.
                      </p>
                    </div>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      <select
                        className="select"
                        style={{ width: 'auto', minWidth: 220 }}
                        aria-label="Select rubric"
                        value={editingId ?? '__new__'}
                        onChange={(e) => {
                          const selected = rubrics.find((r) => r.id === e.target.value);
                          if (selected) loadDraftFromRubric(selected, selected.id);
                        }}
                      >
                        {rubrics.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name} {r.isDefault ? '(Default)' : ''}
                          </option>
                        ))}
                        {!editingId && <option value="__new__">{draft.name} (Unsaved)</option>}
                      </select>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={savingRubric}
                        onClick={() => void handleSaveRubric()}
                      >
                        {savingRubric ? 'Saving…' : 'Save changes'}
                      </button>
                    </div>
                  </div>

                  <section className="surface">
                    <div className="surface-head">
                      <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--zd-fg-subtle)' }}>
                        Start from template
                      </span>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {templates.map((tpl) => (
                          <button
                            key={tpl.name}
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={() => {
                              loadDraftFromRubric({ ...tpl, isDefault: false }, null);
                              onNotify(`Loaded "${tpl.name}" — click Save changes to create`);
                            }}
                          >
                            <PlusIcon size={12} />
                            {tpl.name.split(' ')[0]}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Section 1: General */}
                    <div className="surface-section">
                      <h2 className="section-heading">General settings</h2>
                      <div className="field-grid">
                        <div className="field">
                          <label htmlFor="rubric-name">Rubric name</label>
                          <input
                            id="rubric-name"
                            className="input"
                            value={draft.name}
                            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label htmlFor="rubric-threshold">Pass threshold (0–100)</label>
                          <input
                            id="rubric-threshold"
                            type="number"
                            min={0}
                            max={100}
                            className="input mono"
                            value={draft.passScoreThreshold}
                            onChange={(e) =>
                              setDraft({ ...draft, passScoreThreshold: Number(e.target.value) })
                            }
                          />
                        </div>
                      </div>
                    </div>

                    {/* Section 2: Routing & Exclusions */}
                    <div className="surface-section">
                      <h2 className="section-heading">Routing &amp; webhook exclusions</h2>
                      <p className="section-desc">
                        Control which tickets are automatically evaluated and assign dedicated
                        rubrics to specific Zendesk Brands or Groups.
                      </p>

                      <div className="field" style={{ marginBottom: 16, maxWidth: 520 }}>
                        <label htmlFor="rubric-exclude-tags">Exclude tags</label>
                        <input
                          id="rubric-exclude-tags"
                          className="input mono"
                          placeholder="internal_qa_skip, auto_closed, spam"
                          value={excludeTagsInput}
                          onChange={(e) => setExcludeTagsInput(e.target.value)}
                        />
                        <span className="field-hint">
                          Comma-separated Zendesk tags. Automatic webhooks skip matching tickets
                          (0 quota used).
                        </span>
                      </div>

                      <div className="scale-gate">
                        <div className="scale-gate-head">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <strong style={{ fontSize: 13.5 }}>
                              Multi-Brand &amp; Group Routing
                            </strong>
                            <span className="pill pill-scale">
                              {!currentPlanDef.multiBrand && <LockIcon size={11} />}
                              Scale
                            </span>
                          </div>
                          {!currentPlanDef.multiBrand && (
                            <button
                              type="button"
                              className="btn-link"
                              style={{ fontSize: 12.5 }}
                              onClick={() => onTabChange('billing')}
                            >
                              Upgrade to Scale
                            </button>
                          )}
                        </div>

                        <div className="field-grid">
                          <div className="field">
                            <label htmlFor="rubric-brand-ids">Zendesk Brand IDs</label>
                            <input
                              id="rubric-brand-ids"
                              className="input mono"
                              disabled={!currentPlanDef.multiBrand}
                              placeholder="360001234567, 360009876543"
                              value={brandIdsInput}
                              onChange={(e) => setBrandIdsInput(e.target.value)}
                            />
                          </div>
                          <div className="field">
                            <label htmlFor="rubric-group-ids">Zendesk Group IDs</label>
                            <input
                              id="rubric-group-ids"
                              className="input mono"
                              disabled={!currentPlanDef.multiBrand}
                              placeholder="440012345678, 440098765432"
                              value={groupIdsInput}
                              onChange={(e) => setGroupIdsInput(e.target.value)}
                            />
                          </div>
                        </div>
                        <div className="field-hint" style={{ marginTop: 8 }}>
                          Priority order: Brand + Group match, then Brand match, then Group match,
                          then Default rubric.
                        </div>
                      </div>
                    </div>

                    {/* Section 3: QA Criteria */}
                    <div className="surface-section">
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          marginBottom: 12,
                          flexWrap: 'wrap',
                        }}
                      >
                        <div>
                          <h2 className="section-heading">
                            QA scoring criteria ({draft.criteria.length} /{' '}
                            {currentPlanDef.maxCriteriaPerRubric})
                          </h2>
                          <p className="section-desc" style={{ marginBottom: 0 }}>
                            Scored simultaneously in one calibrated Gemini Decisions pass.
                          </p>
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => addCriterion('score')}
                          >
                            <PlusIcon size={13} />
                            Add 0–4 scale
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => addCriterion('noul')}
                          >
                            <PlusIcon size={13} />
                            Add Yes/No check
                          </button>
                        </div>
                      </div>

                      <div className="crit-list">
                        {draft.criteria.map((c, idx) => (
                          <div key={c.id} className="crit-item">
                            <div className="field-grid" style={{ marginBottom: 10 }}>
                              <div className="field">
                                <label>
                                  Label ({c.kind === 'score' ? '0–4 Scale' : 'Yes/No Compliance'})
                                </label>
                                <input
                                  className="input"
                                  value={c.label}
                                  onChange={(e) => {
                                    const next = [...draft.criteria];
                                    next[idx] = { ...c, label: e.target.value };
                                    setDraft({ ...draft, criteria: next });
                                  }}
                                />
                              </div>
                              <div className="field">
                                <label>Weight (%)</label>
                                <div style={{ display: 'flex', gap: 8 }}>
                                  <input
                                    type="number"
                                    min={1}
                                    max={100}
                                    className="input mono"
                                    value={c.weight}
                                    onChange={(e) => {
                                      const next = [...draft.criteria];
                                      next[idx] = { ...c, weight: Number(e.target.value) };
                                      setDraft({ ...draft, criteria: next });
                                    }}
                                  />
                                  {draft.criteria.length > 1 && (
                                    <button
                                      type="button"
                                      className="btn btn-ghost btn-sm"
                                      aria-label={`Remove ${c.label}`}
                                      onClick={() =>
                                        setDraft({
                                          ...draft,
                                          criteria: draft.criteria.filter((_, i) => i !== idx),
                                        })
                                      }
                                    >
                                      <TrashIcon size={14} />
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                            <div className="field">
                              <label>Evaluation instruction</label>
                              <textarea
                                className="textarea"
                                value={c.instructions}
                                onChange={(e) => {
                                  const next = [...draft.criteria];
                                  next[idx] = { ...c, instructions: e.target.value };
                                  setDraft({ ...draft, criteria: next });
                                }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Section 4: Multimodal PII Guardrail */}
                    <div className="surface-section">
                      <h2 className="section-heading">Screenshot &amp; PDF PII guardrail</h2>
                      <p className="section-desc">
                        Attachments are inspected in transient RAM and immediately discarded.
                      </p>

                      <div className="cat-grid" style={{ marginBottom: 18 }}>
                        {(Object.keys(PII_CATEGORY_META) as PiiCategory[]).map((cat) => {
                          const isChecked = Boolean(draft.piiConfig.categories[cat]);
                          return (
                            <label
                              key={cat}
                              className={`cat-check ${isChecked ? 'checked' : ''}`}
                            >
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={(e) =>
                                  setDraft({
                                    ...draft,
                                    piiConfig: {
                                      ...draft.piiConfig,
                                      categories: {
                                        ...draft.piiConfig.categories,
                                        [cat]: e.target.checked,
                                      },
                                    },
                                  })
                                }
                              />
                              <span>{PII_CATEGORY_META[cat].label}</span>
                            </label>
                          );
                        })}
                      </div>

                      <div className="field-grid">
                        <div>
                          <label
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                              fontSize: 13.5,
                              fontWeight: 600,
                              cursor: currentPlanDef.autoRedact ? 'pointer' : 'not-allowed',
                            }}
                          >
                            <input
                              type="checkbox"
                              disabled={!currentPlanDef.autoRedact}
                              checked={draft.piiConfig.autoRedactEnabled}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setAckIrreversibleChecked(false);
                                  setShowAutoRedactConfirm(true);
                                } else {
                                  setShowAutoRedactConfirm(false);
                                  setDraft({
                                    ...draft,
                                    piiConfig: {
                                      ...draft.piiConfig,
                                      autoRedactEnabled: false,
                                      autoRedactAcknowledgedIrreversible: false,
                                    },
                                  });
                                }
                              }}
                            />
                            <span>Auto-redact PII attachments</span>
                            {!currentPlanDef.autoRedact && (
                              <span className="pill pill-neutral">Growth+</span>
                            )}
                          </label>
                          <p className="field-hint" style={{ margin: '5px 0 0' }}>
                            Off by default (opt-in only). Triggers strictly when both probability
                            and confidence are &ge;0.95.
                          </p>

                          {showAutoRedactConfirm && (
                            <div
                              className="danger-box"
                              role="alertdialog"
                              aria-label="Confirm irreversible auto-redaction"
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 6,
                                  color: 'var(--zd-danger-fg)',
                                  fontWeight: 700,
                                  fontSize: 13,
                                  marginBottom: 6,
                                }}
                              >
                                <ShieldAlertIcon size={15} />
                                Irreversible Zendesk attachment deletion
                              </div>
                              <p style={{ margin: '0 0 10px', fontSize: 12.5 }}>
                                Auto-Redact permanently removes matching attachments via Zendesk
                                Comment Redaction whenever probability &ge;{' '}
                                <span className="mono">
                                  {Math.max(0.95, draft.piiConfig.autoRedactThreshold).toFixed(2)}
                                </span>{' '}
                                and confidence &ge; <span className="mono">0.95</span>. Redacted
                                files <strong>cannot be restored</strong>.
                              </p>
                              <label
                                style={{
                                  display: 'flex',
                                  alignItems: 'flex-start',
                                  gap: 8,
                                  fontSize: 12.5,
                                  fontWeight: 600,
                                  marginBottom: 12,
                                  cursor: 'pointer',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={ackIrreversibleChecked}
                                  onChange={(e) => setAckIrreversibleChecked(e.target.checked)}
                                />
                                I confirm as a Zendesk admin that automated deletion is permanent
                                and irreversible.
                              </label>
                              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                                <button
                                  type="button"
                                  className="btn btn-danger btn-sm"
                                  disabled={!ackIrreversibleChecked}
                                  onClick={() => {
                                    setDraft({
                                      ...draft,
                                      piiConfig: {
                                        ...draft.piiConfig,
                                        autoRedactEnabled: true,
                                        autoRedactAcknowledgedIrreversible: true,
                                        autoRedactThreshold: Math.max(
                                          0.95,
                                          draft.piiConfig.autoRedactThreshold,
                                        ),
                                      },
                                    });
                                    setShowAutoRedactConfirm(false);
                                    onNotify('Auto-Redact armed (>=0.95). Save changes to apply.');
                                  }}
                                >
                                  Enable Auto-Redact
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => setShowAutoRedactConfirm(false)}
                                >
                                  Keep manual 1-click
                                </button>
                              </div>
                            </div>
                          )}

                          {draft.piiConfig.autoRedactEnabled && (
                            <div className="field" style={{ marginTop: 12, maxWidth: 240 }}>
                              <label htmlFor="auto-redact-threshold">
                                Probability floor (0.95–0.99)
                              </label>
                              <input
                                id="auto-redact-threshold"
                                type="number"
                                min={0.95}
                                max={0.99}
                                step={0.01}
                                className="input mono"
                                value={Math.max(0.95, draft.piiConfig.autoRedactThreshold)}
                                onChange={(e) =>
                                  setDraft({
                                    ...draft,
                                    piiConfig: {
                                      ...draft.piiConfig,
                                      autoRedactThreshold: Math.min(
                                        0.99,
                                        Math.max(0.95, Number(e.target.value) || 0.95),
                                      ),
                                    },
                                  })
                                }
                              />
                            </div>
                          )}
                        </div>

                        <div className="field">
                          <label htmlFor="img-res">Attachment scan resolution</label>
                          <select
                            id="img-res"
                            className="select"
                            value={draft.piiConfig.imageResolution}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                piiConfig: {
                                  ...draft.piiConfig,
                                  imageResolution: e.target
                                    .value as RubricInput['piiConfig']['imageResolution'],
                                },
                              })
                            }
                          >
                            <option value="medium">Medium (lower token usage)</option>
                            <option value="high">High (recommended for cards &amp; IDs)</option>
                            <option value="ultra_high">Ultra high (dense PDFs)</option>
                          </select>
                        </div>
                      </div>
                    </div>

                    {/* Footer Actions */}
                    <div
                      className="surface-body"
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 10,
                        flexWrap: 'wrap',
                      }}
                    >
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={savingRubric}
                        onClick={() => void handleSaveRubric()}
                      >
                        {savingRubric ? 'Saving…' : 'Save changes'}
                      </button>
                      {editingId && rubrics.length > 1 && (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() => void handleDeleteRubric(editingId)}
                        >
                          Delete rubric
                        </button>
                      )}
                    </div>
                  </section>
                </>
              )}

              {/* ===================== TAB 3: PII TESTER ===================== */}
              {activeTab === 'tester' && (
                <>
                  <div className="page-head">
                    <div>
                      <h1 className="page-title">Multimodal QA &amp; PII tester</h1>
                      <p className="page-subtitle">
                        Test your active rubric on sample tickets or real screenshots and PDFs in
                        transient RAM.
                      </p>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setSimTicketId('10501');
                          setSimTranscript(
                            'Customer: Attached photo of my Visa 4532-1190-8821-4242 so you can refund me.\nAgent: Thanks! I refunded the duplicate charge today (3-5 business days) and flagged the card image for immediate removal.',
                          );
                          setSimFile({
                            filename: 'visa_credit_card_photo.png',
                            mimeType: 'image/png',
                          });
                        }}
                      >
                        Card PII preset
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setSimTicketId('10502');
                          setSimTranscript(
                            `Customer: Here is our terminal screenshot showing ${['sk', 'live', '51Nx9aTestKey12345'].join('_')} failing on webhook call.\nAgent: I see the issue — please rotate that live API key right away, and update your header to Bearer.`,
                          );
                          setSimFile({
                            filename: 'terminal_api_key_leak.pdf',
                            mimeType: 'application/pdf',
                          });
                        }}
                      >
                        API key PDF preset
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setSimTicketId('10503');
                          setSimTranscript(
                            'Customer: Where can I export our team QA scores to CSV?\nAgent: Great question! Open RubricCheck QA from your Zendesk nav bar and click Export CSV on the Overview tab. Let me know if you want a walkthrough.',
                          );
                          setSimFile(null);
                        }}
                      >
                        Clean ticket preset
                      </button>
                    </div>
                  </div>

                  <section className="surface">
                    <div className="surface-body">
                      <div className="field-grid" style={{ marginBottom: 14 }}>
                        <div className="field">
                          <label htmlFor="sim-ticket-id">Ticket ID</label>
                          <input
                            id="sim-ticket-id"
                            className="input mono"
                            value={simTicketId}
                            onChange={(e) => setSimTicketId(e.target.value)}
                          />
                        </div>
                        <div className="field">
                          <label htmlFor="sim-assignee">Assignee ID</label>
                          <input
                            id="sim-assignee"
                            className="input mono"
                            value={simAssigneeId}
                            onChange={(e) => setSimAssigneeId(e.target.value)}
                          />
                        </div>
                      </div>

                      <div className="field" style={{ marginBottom: 14 }}>
                        <label htmlFor="sim-transcript">Conversation transcript</label>
                        <textarea
                          id="sim-transcript"
                          className="textarea"
                          style={{ minHeight: 112 }}
                          value={simTranscript}
                          onChange={(e) => setSimTranscript(e.target.value)}
                        />
                      </div>

                      <div className="field" style={{ marginBottom: 18 }}>
                        <label htmlFor="sim-file">
                          Test screenshot or PDF (PNG, JPG, WebP, PDF — processed in RAM only)
                        </label>
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 10,
                            flexWrap: 'wrap',
                          }}
                        >
                          <label htmlFor="sim-file" className="btn btn-secondary btn-sm">
                            Upload image or PDF
                            <input
                              id="sim-file"
                              type="file"
                              className="sr-only"
                              accept="image/png,image/jpeg,image/webp,application/pdf"
                              onChange={handleFileUpload}
                            />
                          </label>
                          {simFile ? (
                            <>
                              <span className="pill pill-neutral mono">{simFile.filename}</span>
                              <button
                                type="button"
                                className="btn btn-ghost btn-xs"
                                onClick={() => setSimFile(null)}
                              >
                                Remove
                              </button>
                            </>
                          ) : (
                            <span className="field-hint">No file attached</span>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={simRunning}
                        onClick={() => void handleRunSimulation()}
                      >
                        {simRunning ? 'Evaluating…' : 'Run multimodal scan'}
                      </button>
                    </div>
                  </section>
                </>
              )}

              {/* ===================== TAB 4: BILLING & CONNECTION ===================== */}
              {activeTab === 'billing' && billing && (
                <>
                  <div className="page-head">
                    <div>
                      <h1 className="page-title">Billing &amp; Zendesk connection</h1>
                      <p className="page-subtitle">
                        Manage Zendesk OAuth 2.0 credentials, event webhooks, and flat-rate ticket
                        quotas.
                      </p>
                    </div>
                  </div>

                  {/* Zendesk OAuth & Webhook Connection */}
                  <section className="surface">
                    <div className="surface-head">
                      <h2 className="surface-title">Zendesk OAuth 2.0 &amp; webhooks</h2>
                      <span
                        className={`pill ${
                          overview.tenant.oauthConnected ? 'pill-pass' : 'pill-warn'
                        }`}
                      >
                        {overview.tenant.oauthConnected ? 'Connected' : 'Not connected'}
                      </span>
                    </div>
                    <div className="surface-body">
                      <div className="conn-grid">
                        <div>
                          <p
                            style={{
                              margin: '0 0 14px',
                              fontSize: 13.5,
                              color: 'var(--zd-fg-subtle)',
                            }}
                          >
                            Authenticated with Zendesk OAuth 2.0 short-lived tokens and automatic
                            rotating refresh tokens. No permanent API keys are requested.
                          </p>
                          <div
                            style={{
                              display: 'flex',
                              gap: 8,
                              alignItems: 'center',
                              flexWrap: 'wrap',
                            }}
                          >
                            <input
                              className="input mono"
                              style={{ maxWidth: 220 }}
                              aria-label="Zendesk subdomain"
                              placeholder="your-company"
                              value={zdSubdomainInput}
                              onChange={(e) => setZdSubdomainInput(e.target.value)}
                            />
                            <span className="mono" style={{ color: 'var(--zd-fg-muted)', fontSize: 13 }}>
                              .zendesk.com
                            </span>
                            <a
                              className="btn btn-primary"
                              href={`/oauth/zendesk/start?subdomain=${encodeURIComponent(zdSubdomainInput)}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {overview.tenant.oauthConnected ? 'Reconnect OAuth' : 'Connect OAuth'}
                              <ExternalIcon size={12} />
                            </a>
                          </div>
                        </div>

                        <div className="conn-meta-list">
                          <div className="conn-meta-row">
                            <span style={{ color: 'var(--zd-fg-subtle)' }}>OAuth status</span>
                            <span
                              style={{
                                fontWeight: 600,
                                color: overview.tenant.oauthConnected
                                  ? 'var(--zd-success-fg)'
                                  : 'var(--zd-warning-fg)',
                              }}
                            >
                              {overview.tenant.oauthConnected ? 'Authorized (30m auto-refresh)' : 'Pending'}
                            </span>
                          </div>
                          <div className="conn-meta-row">
                            <span style={{ color: 'var(--zd-fg-subtle)' }}>Event webhook</span>
                            <span
                              style={{
                                fontWeight: 600,
                                color: overview.tenant.webhookActive
                                  ? 'var(--zd-success-fg)'
                                  : 'var(--zd-fg-muted)',
                              }}
                            >
                              {overview.tenant.webhookActive ? 'Active (HMAC signed)' : 'Not provisioned'}
                            </span>
                          </div>
                          <div className="conn-meta-row">
                            <span style={{ color: 'var(--zd-fg-subtle)' }}>Scopes</span>
                            <span className="mono" style={{ fontSize: 11.5 }}>
                              tickets, webhooks
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>
                  </section>

                  {/* Flat-Rate Pricing Plans */}
                  <section className="surface">
                    <div className="surface-head">
                      <div>
                        <h2 className="surface-title">
                          Flat-rate plans (unlimited agents)
                          {billing.environment === 'sandbox' && (
                            <span className="pill pill-warn" style={{ fontWeight: 600 }}>
                              Paddle Sandbox
                            </span>
                          )}
                        </h2>
                        <div style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)', marginTop: 2 }}>
                          Billed securely via Paddle (Merchant of Record · VAT &amp; global taxes
                          included).
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <div className="segmented" role="group" aria-label="Billing interval">
                          <button
                            type="button"
                            className={`segmented-btn ${!annualBilling ? 'active' : ''}`}
                            onClick={() => setAnnualBilling(false)}
                          >
                            Monthly
                          </button>
                          <button
                            type="button"
                            className={`segmented-btn ${annualBilling ? 'active' : ''}`}
                            onClick={() => setAnnualBilling(true)}
                          >
                            Annual · Save 15%
                          </button>
                        </div>

                        {billing.hasPortalAccess && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => void openCustomerPortal()}
                          >
                            Manage subscription
                            <ExternalIcon size={12} />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="surface-body">
                      <div className="pricing-grid">
                        {(['free', 'starter', 'growth', 'scale'] as PlanTier[]).map((tier) => {
                          const p = billing.plans[tier];
                          const isCurrent = billing.currentTier === tier;
                          const displayPrice = annualBilling ? p.annualMonthlyUsd : p.monthlyUsd;

                          return (
                            <div
                              key={tier}
                              className={`plan-col ${tier === 'growth' ? 'featured' : ''}`}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'center',
                                  gap: 6,
                                }}
                              >
                                <strong style={{ fontSize: 15 }}>{p.name}</strong>
                                {isCurrent ? (
                                  <span className="pill pill-pass">Current</span>
                                ) : tier === 'growth' ? (
                                  <span className="pill pill-scale">Popular</span>
                                ) : null}
                              </div>

                              <div className="plan-price num">
                                ${displayPrice}
                                <span
                                  style={{
                                    fontSize: 13,
                                    fontWeight: 500,
                                    color: 'var(--zd-fg-muted)',
                                  }}
                                >
                                  /mo
                                </span>
                              </div>
                              <div style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)' }}>
                                {p.tagline}
                              </div>

                              <ul className="plan-features">
                                <li>
                                  <CheckIcon size={14} />
                                  <span>
                                    <strong className="num">
                                      {p.monthlyTicketLimit.toLocaleString()}
                                    </strong>{' '}
                                    tickets/month
                                  </span>
                                </li>
                                <li>
                                  <CheckIcon size={14} />
                                  <span>Unlimited Zendesk agents</span>
                                </li>
                                <li>
                                  <CheckIcon size={14} />
                                  <span>
                                    {p.maxRubrics >= 100
                                      ? 'Unlimited rubrics'
                                      : `${p.maxRubrics} custom rubric${p.maxRubrics > 1 ? 's' : ''}`}
                                  </span>
                                </li>
                                <li>
                                  <CheckIcon size={14} />
                                  <span>
                                    {p.autoRedact
                                      ? 'Opt-in Auto-Redact + 1-click scrub'
                                      : 'PII flagging + 1-click scrub'}
                                  </span>
                                </li>
                                {p.csvExport && (
                                  <li>
                                    <CheckIcon size={14} />
                                    <span>QA &amp; compliance CSV export</span>
                                  </li>
                                )}
                                {p.multiBrand && (
                                  <li>
                                    <CheckIcon size={14} />
                                    <span>Multi-Brand &amp; Group routing</span>
                                  </li>
                                )}
                              </ul>

                              {tier === 'free' ? (
                                <button type="button" className="btn btn-secondary" disabled>
                                  {isCurrent ? 'Active plan' : 'Included'}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className={`btn ${
                                    tier === 'growth' ? 'btn-primary' : 'btn-secondary'
                                  }`}
                                  disabled={isCurrent}
                                  onClick={() => openPaddleCheckout(tier)}
                                >
                                  {isCurrent ? 'Current plan' : `Upgrade to ${p.name}`}
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </section>

                  <div className="privacy-footnote">
                    <LockIcon size={14} />
                    <span>
                      <strong>Zero ticket content storage:</strong> Conversations and attachments
                      are scanned in RAM via Google Gemini Paid Tier (zero training) and never
                      persisted in Firestore. Support:{' '}
                      <a className="btn-link" href="mailto:support@luflow.dev">
                        support@luflow.dev
                      </a>
                      .
                    </span>
                  </div>
                </>
              )}
            </>
          )
        )}
      </main>
    </div>
  );
}
