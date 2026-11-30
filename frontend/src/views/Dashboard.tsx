import React, { useEffect, useMemo, useState } from 'react';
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
import { formatRelativeTime } from '../lib/time';
import type { ColorScheme } from '../lib/zaf';
import {
  BrandMark,
  CheckIcon,
  ChevronIcon,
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

function serializeRubricState(
  draft: RubricInput | null,
  brandIds: string,
  groupIds: string,
  excludeTags: string,
): string {
  if (!draft) return '';
  return JSON.stringify({
    name: draft.name,
    passScoreThreshold: draft.passScoreThreshold,
    criteria: draft.criteria,
    piiConfig: draft.piiConfig,
    brandIds: parseCsvList(brandIds),
    groupIds: parseCsvList(groupIds),
    excludeTags: parseCsvList(excludeTags),
  });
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
  const [savedSnapshot, setSavedSnapshot] = useState('');
  const [brandIdsInput, setBrandIdsInput] = useState('');
  const [groupIdsInput, setGroupIdsInput] = useState('');
  const [excludeTagsInput, setExcludeTagsInput] = useState('');
  const [expandedCritId, setExpandedCritId] = useState<string | null>(null);
  const [savingRubric, setSavingRubric] = useState(false);
  const [showAutoRedactConfirm, setShowAutoRedactConfirm] = useState(false);
  const [ackIrreversibleChecked, setAckIrreversibleChecked] = useState(false);

  // Billing state
  const [annualBilling, setAnnualBilling] = useState(true);

  // Manual Scan state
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
    const normalized: RubricInput = {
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
    };
    const bStr = (r.brandIds ?? []).join(', ');
    const gStr = (r.groupIds ?? []).join(', ');
    const eStr = (r.excludeTags ?? []).join(', ');
    setEditingId(id);
    setDraft(normalized);
    setBrandIdsInput(bStr);
    setGroupIdsInput(gStr);
    setExcludeTagsInput(eStr);
    setSavedSnapshot(id ? serializeRubricState(normalized, bStr, gStr, eStr) : '');
    setExpandedCritId(null);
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

  const totalWeight = useMemo(
    () => (draft ? draft.criteria.reduce((sum, c) => sum + (Number(c.weight) || 0), 0) : 0),
    [draft],
  );

  const isRubricDirty = useMemo(() => {
    if (!draft) return false;
    if (!editingId) return true;
    return serializeRubricState(draft, brandIdsInput, groupIdsInput, excludeTagsInput) !== savedSnapshot;
  }, [draft, editingId, brandIdsInput, groupIdsInput, excludeTagsInput, savedSnapshot]);

  async function handleRedactFromQueue(findingId: string) {
    setBusyQueueId(findingId);
    setError(null);
    try {
      const res = await api.redactFinding(findingId);
      setConfirmQueueId(null);
      onNotify(`Attachment #${res.finding.attachmentId} redacted`);
      await refreshAll();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyQueueId(null);
    }
  }

  async function handleExportCsv() {
    if (!currentPlanDef.csvExport) {
      onTabChange('billing');
      onNotify('CSV export is available on Growth and Scale plans');
      return;
    }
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
          `Scanned #${simTicketId}: ${res.evaluation.overallScore}/100 · ${res.evaluation.piiDetected ? 'PII flagged' : 'Clean'}`,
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
      onNotify('Billing checkout is not configured yet.');
      return;
    }
    if (!window.Paddle) {
      onNotify('Billing checkout failed to load.');
      return;
    }
    if (billing.environment !== 'production' && window.Paddle.Environment) {
      window.Paddle.Environment.set(billing.environment);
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
            label: 'New criterion',
            instructions: 'Rate response quality on this dimension.',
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
    setExpandedCritId(id);
  }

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
                ['tester', 'Manual Scan'],
                ['billing', 'Billing'],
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
              <div className="skeleton" style={{ height: 22, width: 200, marginBottom: 14 }} />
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
                    <h1 className="page-title">Overview</h1>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handleExportCsv()}
                    >
                      {currentPlanDef.csvExport ? (
                        <DownloadIcon size={13} />
                      ) : (
                        <LockIcon size={12} />
                      )}
                      <span>Export CSV</span>
                      {!currentPlanDef.csvExport && <span className="badge badge-tier">Growth</span>}
                    </button>
                  </div>

                  {/* 4-column KPI Band */}
                  <section className="kpi-band" aria-label="Workspace metrics">
                    <div className="kpi-cell">
                      <div className="kpi-label">Average score</div>
                      <div className="kpi-value num">
                        {overview.metrics.averageScore}
                        <span style={{ fontSize: 15, fontWeight: 500, color: 'var(--zd-fg-muted)' }}>
                          /100
                        </span>
                      </div>
                      <div className="kpi-sub num">
                        {overview.metrics.totalEvaluated} ticket
                        {overview.metrics.totalEvaluated === 1 ? '' : 's'} evaluated
                      </div>
                    </div>

                    <div className="kpi-cell">
                      <div className="kpi-label">Pass rate</div>
                      <div className="kpi-value num">{overview.metrics.passRate}%</div>
                      <div className="kpi-sub">Weighted threshold</div>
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
                      <div className="kpi-sub num">{overview.metrics.redactedCount} redacted</div>
                    </div>

                    <div className="kpi-cell">
                      <div className="kpi-label">Monthly quota · {currentPlanDef.name}</div>
                      <div className="kpi-value num">
                        {overview.tenant.monthlyTicketCount.toLocaleString()}
                        <span style={{ fontSize: 14, fontWeight: 500, color: 'var(--zd-fg-muted)' }}>
                          /{overview.tenant.monthlyTicketLimit.toLocaleString()}
                        </span>
                      </div>
                      <div className="sb-meter" style={{ marginTop: 9 }}>
                        <div
                          className="sb-meter-fill"
                          style={{
                            width: `${quotaPct}%`,
                            minWidth: overview.tenant.monthlyTicketCount > 0 ? 6 : 0,
                            background:
                              quotaPct >= 90 ? 'var(--zd-danger-bg)' : 'var(--zd-meter-primary)',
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
                              No open PII alerts
                            </div>
                            <div style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)' }}>
                              Attachments are scanned in memory automatically.
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => onTabChange('tester')}
                        >
                          Manual scan
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="surface-head">
                          <h2 className="surface-title" style={{ color: 'var(--zd-danger-fg)' }}>
                            <ShieldAlertIcon size={15} />
                            Open PII queue ({overview.openPiiFindings.length})
                          </h2>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => onTabChange('tester')}
                          >
                            Manual scan
                          </button>
                        </div>
                        <div className="table-wrap">
                          <table className="zd-table">
                            <thead>
                              <tr>
                                <th>Ticket</th>
                                <th>Attachment</th>
                                <th>Category</th>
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
                                        <span key={c} className="badge badge-danger">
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
                                          {busyQueueId === f.id ? 'Redacting…' : 'Confirm redact'}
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
                                        className="btn btn-danger-subtle btn-xs"
                                        onClick={() => setConfirmQueueId(f.id)}
                                      >
                                        Redact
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

                  {/* Recent Evaluations Table */}
                  <section className="surface">
                    <div className="surface-head">
                      <h2 className="surface-title">Recent evaluations</h2>
                      <span style={{ fontSize: 12, color: 'var(--zd-fg-muted)' }}>
                        IDs and scores only
                      </span>
                    </div>

                    {overview.recentEvaluations.length === 0 ? (
                      <div className="surface-body" style={{ color: 'var(--zd-fg-subtle)' }}>
                        No evaluations yet. Run a scan in{' '}
                        <button
                          type="button"
                          className="btn-link"
                          onClick={() => onTabChange('tester')}
                        >
                          Manual Scan
                        </button>{' '}
                        or open a Zendesk ticket.
                      </div>
                    ) : (
                      <div className="table-wrap">
                        <table className="zd-table">
                          <thead>
                            <tr>
                              <th>Ticket</th>
                              <th>Rubric</th>
                              <th>Assignee</th>
                              <th>Score</th>
                              <th>Status</th>
                              <th>PII</th>
                              <th>Evaluated</th>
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
                                <td
                                  className="mono"
                                  style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)' }}
                                >
                                  {ev.assigneeId}
                                </td>
                                <td className="num" style={{ fontWeight: 700 }}>
                                  {ev.overallScore}/100
                                </td>
                                <td>
                                  <span
                                    className={`badge ${
                                      ev.hasCriticalFail
                                        ? 'badge-danger'
                                        : ev.passed
                                          ? 'badge-pass'
                                          : 'badge-warn'
                                    }`}
                                  >
                                    {ev.hasCriticalFail
                                      ? 'Critical fail'
                                      : ev.passed
                                        ? 'Pass'
                                        : 'Needs coaching'}
                                  </span>
                                </td>
                                <td>
                                  {ev.piiDetected ? (
                                    <span className="badge badge-danger">Flagged</span>
                                  ) : (
                                    <span className="badge badge-neutral">Clean</span>
                                  )}
                                </td>
                                <td className="num" style={{ color: 'var(--zd-fg-subtle)' }}>
                                  {formatRelativeTime(ev.evaluatedAt)}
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
                    <h1 className="page-title">Rubrics</h1>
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
                        disabled={savingRubric || !isRubricDirty}
                        onClick={() => void handleSaveRubric()}
                      >
                        {savingRubric ? 'Saving…' : isRubricDirty ? 'Save changes' : 'Saved'}
                      </button>
                    </div>
                  </div>

                  <section className="surface">
                    {/* Templates Strip */}
                    <div className="surface-head">
                      <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--zd-fg-subtle)' }}>
                        Templates
                      </span>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {templates.map((tpl) => (
                          <button
                            key={tpl.name}
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={() => {
                              loadDraftFromRubric({ ...tpl, isDefault: false }, null);
                              onNotify(`Loaded ${tpl.name.split(' ')[0]} template`);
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
                      <h2 className="section-heading" style={{ marginBottom: 12 }}>
                        General
                      </h2>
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

                    {/* Section 2: Collapsible QA Criteria Accordion */}
                    <div className="surface-section">
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          marginBottom: 14,
                          flexWrap: 'wrap',
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <h2 className="section-heading">
                              Criteria ({draft.criteria.length}/{currentPlanDef.maxCriteriaPerRubric})
                            </h2>
                            <span
                              className={`badge num ${
                                totalWeight === 100 ? 'badge-pass' : 'badge-warn'
                              }`}
                            >
                              Total: {totalWeight}%
                            </span>
                          </div>
                          <p className="section-desc">
                            Scored in a single automated evaluation pass.
                          </p>
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => addCriterion('score')}
                          >
                            <PlusIcon size={13} />
                            0–4 scale
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => addCriterion('noul')}
                          >
                            <PlusIcon size={13} />
                            Yes/No
                          </button>
                        </div>
                      </div>

                      <div className="crit-accordion">
                        {draft.criteria.map((c, idx) => {
                          const isOpen = expandedCritId === c.id;
                          return (
                            <div key={c.id} className="crit-row">
                              <button
                                type="button"
                                className="crit-row-trigger"
                                aria-expanded={isOpen}
                                onClick={() => setExpandedCritId(isOpen ? null : c.id)}
                              >
                                <span className="crit-row-left">
                                  <span className="crit-row-name">{c.label || 'Untitled criterion'}</span>
                                  <span className="badge badge-neutral">
                                    {c.kind === 'score' ? '0–4' : 'Yes/No'}
                                  </span>
                                  {c.kind === 'noul' && c.criticalFail && (
                                    <span className="badge badge-danger">Critical</span>
                                  )}
                                </span>
                                <span className="crit-row-right">
                                  <span className="crit-row-weight num">{c.weight}%</span>
                                  <ChevronIcon size={14} rotated={isOpen} />
                                </span>
                              </button>

                              {isOpen && (
                                <div className="crit-row-body">
                                  <div className="field-grid" style={{ marginBottom: 12 }}>
                                    <div className="field">
                                      <label>Label</label>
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
                                            onClick={() => {
                                              setDraft({
                                                ...draft,
                                                criteria: draft.criteria.filter((_, i) => i !== idx),
                                              });
                                              setExpandedCritId(null);
                                            }}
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

                                  {c.kind === 'noul' && (
                                    <label
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: 10,
                                        marginTop: 12,
                                        fontSize: 13,
                                        fontWeight: 500,
                                        cursor: 'pointer',
                                      }}
                                    >
                                      <span className="switch">
                                        <input
                                          type="checkbox"
                                          checked={Boolean(c.criticalFail)}
                                          onChange={(e) => {
                                            const next = [...draft.criteria];
                                            next[idx] = { ...c, criticalFail: e.target.checked };
                                            setDraft({ ...draft, criteria: next });
                                          }}
                                        />
                                        <span className="switch-track">
                                          <span className="switch-thumb" />
                                        </span>
                                      </span>
                                      <span>Critical fail (overrides overall pass)</span>
                                    </label>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Section 3: PII Guardrail (Clean Toggle Switches) */}
                    <div className="surface-section">
                      <h2 className="section-heading">PII guardrail</h2>
                      <p className="section-desc" style={{ marginBottom: 14 }}>
                        Attachments are inspected in ephemeral memory and never stored.
                      </p>

                      <div className="toggle-grid">
                        {(Object.keys(PII_CATEGORY_META) as PiiCategory[]).map((cat) => {
                          const isChecked = Boolean(draft.piiConfig.categories[cat]);
                          return (
                            <label key={cat} className="toggle-item">
                              <span className="toggle-item-label">
                                {PII_CATEGORY_META[cat].label}
                              </span>
                              <span className="switch">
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
                                <span className="switch-track">
                                  <span className="switch-thumb" />
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>

                      <div className="field-grid">
                        <div>
                          <label
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 10,
                              fontSize: 13.5,
                              fontWeight: 600,
                              cursor: currentPlanDef.autoRedact ? 'pointer' : 'not-allowed',
                            }}
                          >
                            <span className="switch">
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
                              <span className="switch-track">
                                <span className="switch-thumb" />
                              </span>
                            </span>
                            <span>Auto-redact PII attachments</span>
                            {!currentPlanDef.autoRedact && (
                              <span className="badge badge-tier">
                                <LockIcon size={10} />
                                Growth
                              </span>
                            )}
                          </label>
                          <p className="field-hint" style={{ margin: '6px 0 0' }}>
                            Off by default. Requires &ge;95% probability and confidence.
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
                                Permanent attachment deletion
                              </div>
                              <p style={{ margin: '0 0 10px', fontSize: 12.5 }}>
                                Auto-Redact permanently removes matching attachments whenever
                                probability &ge;{' '}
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
                                I confirm as an admin that automated deletion is permanent and
                                irreversible.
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
                                    onNotify('Auto-Redact enabled. Click Save changes to apply.');
                                  }}
                                >
                                  Enable Auto-Redact
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => setShowAutoRedactConfirm(false)}
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          )}

                          {draft.piiConfig.autoRedactEnabled && (
                            <div className="field" style={{ marginTop: 12, maxWidth: 220 }}>
                              <label htmlFor="auto-redact-threshold">Threshold (0.95–0.99)</label>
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
                          <label htmlFor="img-res">Scan resolution</label>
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
                            <option value="medium">Standard</option>
                            <option value="high">High (recommended)</option>
                            <option value="ultra_high">Ultra high (dense PDFs)</option>
                          </select>
                        </div>
                      </div>
                    </div>

                    {/* Section 4: Routing & Exclusions */}
                    <div className="surface-section">
                      <h2 className="section-heading" style={{ marginBottom: 14 }}>
                        Routing &amp; exclusions
                      </h2>

                      <div className="field" style={{ marginBottom: 16, maxWidth: 480 }}>
                        <label htmlFor="rubric-exclude-tags">Exclude tags</label>
                        <input
                          id="rubric-exclude-tags"
                          className="input mono"
                          placeholder="internal_qa_skip, auto_closed, spam"
                          value={excludeTagsInput}
                          onChange={(e) => setExcludeTagsInput(e.target.value)}
                        />
                        <span className="field-hint">
                          Comma-separated tags skipped automatically (0 quota).
                        </span>
                      </div>

                      <div className="scale-gate">
                        <div className="scale-gate-head">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <strong style={{ fontSize: 13.5 }}>Multi-Brand &amp; Group Routing</strong>
                            <span className="badge badge-tier">
                              {!currentPlanDef.multiBrand && <LockIcon size={10} />}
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
                              Upgrade
                            </button>
                          )}
                        </div>

                        <div className="field-grid">
                          <div className="field">
                            <label htmlFor="rubric-brand-ids">Brand IDs</label>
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
                            <label htmlFor="rubric-group-ids">Group IDs</label>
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
                          Priority: Brand + Group, Brand, Group, then Default.
                        </div>
                      </div>
                    </div>

                    {/* Delete Rubric Only (no duplicate Save button) */}
                    {editingId && rubrics.length > 1 && (
                      <div className="calm-row">
                        <span style={{ fontSize: 12.5, color: 'var(--zd-fg-muted)' }}>
                          Remove this rubric permanently
                        </span>
                        <button
                          type="button"
                          className="btn btn-danger-subtle btn-xs"
                          onClick={() => void handleDeleteRubric(editingId)}
                        >
                          Delete rubric
                        </button>
                      </div>
                    )}
                  </section>
                </>
              )}

              {/* ===================== TAB 3: MANUAL SCAN ===================== */}
              {activeTab === 'tester' && (
                <>
                  <div className="page-head">
                    <div>
                      <h1 className="page-title">Manual scan</h1>
                      <p className="page-subtitle">
                        Evaluate a transcript or attachment on demand in ephemeral memory.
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
                        Payment card
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setSimTicketId('10502');
                          setSimTranscript(
                            `Customer: Here is our terminal screenshot showing ${['sk', 'live', '51Nx9aTestKey12345'].join('_')} failing on webhook call.\nAgent: I see the issue. Please rotate that live API key right away and update your header to Bearer.`,
                          );
                          setSimFile({
                            filename: 'terminal_api_key_leak.pdf',
                            mimeType: 'application/pdf',
                          });
                        }}
                      >
                        API key PDF
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setSimTicketId('10503');
                          setSimTranscript(
                            'Customer: Where can I export our team QA scores to CSV?\nAgent: Open RubricCheck QA from your Zendesk navigation bar and click Export CSV on the Overview tab.',
                          );
                          setSimFile(null);
                        }}
                      >
                        Clean ticket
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
                        <label htmlFor="sim-transcript">Transcript</label>
                        <textarea
                          id="sim-transcript"
                          className="textarea"
                          style={{ minHeight: 112 }}
                          value={simTranscript}
                          onChange={(e) => setSimTranscript(e.target.value)}
                        />
                      </div>

                      <div className="field" style={{ marginBottom: 18 }}>
                        <label htmlFor="sim-file">Manual attachment scan</label>
                        <div className="upload-zone">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                            <label htmlFor="sim-file" className="btn btn-secondary btn-sm">
                              Attach image or PDF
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
                                <span className="badge badge-neutral mono">{simFile.filename}</span>
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-xs"
                                  onClick={() => setSimFile(null)}
                                >
                                  Remove
                                </button>
                              </>
                            ) : (
                              <span className="field-hint">PNG, JPG, WebP, or PDF</span>
                            )}
                          </div>
                          <span className="field-hint">Processed in memory only</span>
                        </div>
                      </div>

                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={simRunning}
                        onClick={() => void handleRunSimulation()}
                      >
                        {simRunning ? 'Scanning…' : 'Run scan'}
                      </button>
                    </div>
                  </section>
                </>
              )}

              {/* ===================== TAB 4: BILLING ===================== */}
              {activeTab === 'billing' && billing && (
                <>
                  <div className="page-head">
                    <h1 className="page-title">Billing</h1>
                  </div>

                  {/* Clean Single-Row Zendesk Workspace Connection */}
                  <section className="surface">
                    <div className="workspace-conn-row">
                      <div className="workspace-conn-meta">
                        <div className="workspace-conn-top">
                          <strong style={{ fontSize: 14 }}>
                            {overview.tenant.zendeskSubdomain}.zendesk.com
                          </strong>
                          <span
                            className={`badge ${
                              overview.tenant.oauthConnected ? 'badge-pass' : 'badge-warn'
                            }`}
                          >
                            {overview.tenant.oauthConnected ? 'Connected' : 'Not connected'}
                          </span>
                        </div>
                        <span style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)' }}>
                          Zendesk OAuth 2.0 ·{' '}
                          {overview.tenant.webhookActive
                            ? 'Automatic solve webhooks active'
                            : 'Authorize to activate automatic ticket evaluation'}
                        </span>
                      </div>

                      <a
                        className={`btn ${
                          overview.tenant.oauthConnected ? 'btn-secondary btn-sm' : 'btn-primary btn-sm'
                        }`}
                        href={`/oauth/zendesk/start?subdomain=${encodeURIComponent(
                          overview.tenant.zendeskSubdomain,
                        )}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {overview.tenant.oauthConnected ? 'Reconnect' : 'Connect Zendesk'}
                        <ExternalIcon size={12} />
                      </a>
                    </div>
                  </section>

                  {/* Flat-Rate Plans */}
                  <section className="surface">
                    <div className="surface-head">
                      <div>
                        <h2 className="surface-title">Plans</h2>
                        <div style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)', marginTop: 2 }}>
                          Unlimited agents · Billed via Paddle (Merchant of Record)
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
                          const annualTotal = p.annualMonthlyUsd * 12;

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
                                  <span className="badge badge-pass">Current</span>
                                ) : tier === 'growth' ? (
                                  <span className="badge badge-tier">Recommended</span>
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
                              <div className="plan-billing-note num">
                                {tier === 'free'
                                  ? 'Free forever'
                                  : annualBilling
                                    ? `Billed annually ($${annualTotal.toLocaleString()}/yr)`
                                    : 'Billed monthly'}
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
                                  <span>Unlimited agents</span>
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
                                    <span>CSV export</span>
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
                      Zero ticket content stored. Conversations and attachments are evaluated in
                      ephemeral memory and never used for AI training. Support:{' '}
                      <a className="btn-link" href="mailto:support@luflow.dev">
                        support@luflow.dev
                      </a>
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
