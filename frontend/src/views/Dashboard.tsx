import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  computeRubricTextLength,
  MAX_RUBRIC_TOTAL_CHARS,
  PII_CATEGORY_META,
  PLAN_CATALOG,
  type PiiCategory,
  type PlanTier,
  type RubricCriterion,
  type RubricInput,
  type RubricRecord,
} from '@rubriccheck/shared';
import type {
  ApiClient,
  BillingConfigDTO,
  EvaluationDTO,
  OverviewDTO,
  PiiFindingDTO,
} from '../lib/api';
import { buildManualScanSample, type ManualScanSample } from '../lib/samples';
import { formatEvaluatedLabel, formatRelativeTime } from '../lib/time';
import type { ColorScheme } from '../lib/zaf';
import {
  BrandMark,
  CheckIcon,
  ChevronIcon,
  CloseIcon,
  DownloadIcon,
  ExternalIcon,
  LockIcon,
  PlusIcon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TrashIcon,
} from '../components/Icons';
import { InfoTooltip } from '../components/InfoTooltip';
import { RubricSelect } from '../components/RubricSelect';

export type DashTab = 'overview' | 'rubrics' | 'tester' | 'billing';

interface Props {
  api: ApiClient;
  initialOverview?: OverviewDTO | null;
  activeTab: DashTab;
  colorScheme: ColorScheme;
  inZendesk?: boolean;
  onTabChange: (tab: DashTab) => void;
  onInspectTicket: (ticketId: string) => void;
  onNotify: (msg: string) => void;
}

const TIER_RANK: Record<PlanTier, number> = {
  free: 0,
  starter: 1,
  growth: 2,
  scale: 3,
};

function formatCalendarDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(parsed);
}

function uniqueRubricName(baseName: string, existingNames: string[]): string {
  const existing = new Set(existingNames.map((n) => n.trim().toLowerCase()));
  if (!existing.has(baseName.trim().toLowerCase())) return baseName;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${baseName} (${i})`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }
  return `${baseName} (${Date.now().toString(36).slice(-3)})`;
}

function buildBlankRubricDraft(existingNames: string[]): RubricInput {
  const uid = Date.now().toString(36);
  return {
    name: uniqueRubricName('Custom QA Rubric', existingNames),
    description: '',
    isDefault: false,
    brandIds: [],
    groupIds: [],
    excludeTags: [],
    passScoreThreshold: 75,
    criteria: [
      {
        id: `resolution_${uid}`,
        kind: 'score',
        label: 'Resolution accuracy',
        instructions: 'Did the agent clearly and accurately resolve the customer issue?',
        weight: 60,
        levels: ['Poor', 'Below standard', 'Acceptable', 'Strong', 'Exceptional'],
      },
      {
        id: `tone_${uid}`,
        kind: 'score',
        label: 'Tone & clarity',
        instructions: 'Was the response empathetic, clear, and concise?',
        weight: 40,
        levels: ['Poor', 'Below standard', 'Acceptable', 'Strong', 'Exceptional'],
      },
    ],
    piiConfig: {
      enabled: true,
      categories: {
        credit_card: true,
        gov_id: true,
        ssn_national_id: true,
        api_key_secret: true,
        password_credentials: true,
        bank_iban: true,
      },
      flagThreshold: 0.72,
      autoRedactEnabled: false,
      autoRedactAcknowledgedIrreversible: false,
      autoRedactThreshold: 0.95,
      imageResolution: 'high',
    },
    autoTagConfig: {
      writeTagsToZendesk: true,
      addInternalNoteOnPii: true,
      passTag: 'rc_qa_pass',
      reviewTag: 'rc_qa_review',
      piiTag: 'rc_pii_exposed',
      redactedTag: 'rc_pii_redacted',
    },
  };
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
    isDefault: Boolean(draft.isDefault),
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
  initialOverview = null,
  activeTab,
  colorScheme,
  inZendesk = false,
  onTabChange,
  onInspectTicket,
  onNotify,
}: Props) {
  const [overview, setOverview] = useState<OverviewDTO | null>(initialOverview);
  const [rubrics, setRubrics] = useState<RubricRecord[]>([]);
  const [templates, setTemplates] = useState<RubricInput[]>([]);
  const [billing, setBilling] = useState<BillingConfigDTO | null>(null);
  const [loading, setLoading] = useState(!initialOverview);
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
  const [selectedCritIds, setSelectedCritIds] = useState<string[]>([]);
  const [savingRubric, setSavingRubric] = useState(false);
  const [confirmDeleteRubric, setConfirmDeleteRubric] = useState(false);
  const [deletingRubric, setDeletingRubric] = useState(false);
  const [showAutoRedactConfirm, setShowAutoRedactConfirm] = useState(false);
  const [pendingAutoRedactPct, setPendingAutoRedactPct] = useState(95);
  const [ackIrreversibleChecked, setAckIrreversibleChecked] = useState(false);
  const [inspectedManualEval, setInspectedManualEval] = useState<EvaluationDTO | null>(null);
  const selectAllCritRef = useRef<HTMLInputElement | null>(null);
  const editingIdRef = useRef<string | null>(null);
  const hasDraftRef = useRef(false);

  // Billing & export busy guards
  const [annualBilling, setAnnualBilling] = useState(true);
  const [exportingCsv, setExportingCsv] = useState(false);
  const [openingPortal, setOpeningPortal] = useState(false);
  const checkoutFocusCleanupRef = useRef<(() => void) | null>(null);

  // Manual Scan state (clean by default — zero developer mock values)
  const [simTicketId, setSimTicketId] = useState('');
  const [simAssigneeId, setSimAssigneeId] = useState('');
  const [showLinkTicket, setShowLinkTicket] = useState(false);
  const [simTranscript, setSimTranscript] = useState('');
  const [simFile, setSimFile] = useState<{
    filename: string;
    mimeType: string;
    base64Data: string;
    sizeBytes: number;
  } | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [sampleMenuOpen, setSampleMenuOpen] = useState(false);
  const [simRunning, setSimRunning] = useState(false);
  const [simResult, setSimResult] = useState<{
    evaluation: EvaluationDTO;
    piiFindings: PiiFindingDTO[];
  } | null>(null);
  const sampleMenuRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setError(null);
    setSampleMenuOpen(false);
    setConfirmDeleteRubric(false);
    setInspectedManualEval(null);
  }, [activeTab]);

  useEffect(() => {
    if (!inspectedManualEval) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setInspectedManualEval(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [inspectedManualEval]);

  useEffect(() => {
    if (!sampleMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (sampleMenuRef.current && !sampleMenuRef.current.contains(e.target as Node)) {
        setSampleMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSampleMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [sampleMenuOpen]);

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
    editingIdRef.current = id;
    hasDraftRef.current = true;
    setEditingId(id);
    setDraft(normalized);
    setBrandIdsInput(bStr);
    setGroupIdsInput(gStr);
    setExcludeTagsInput(eStr);
    setSavedSnapshot(id ? serializeRubricState(normalized, bStr, gStr, eStr) : '');
    setExpandedCritId(null);
    setSelectedCritIds([]);
    setConfirmDeleteRubric(false);
    setShowAutoRedactConfirm(false);
    setAckIrreversibleChecked(false);
  }

  async function refreshAll(opts?: {
    skipOverview?: boolean;
    selectRubricId?: string | null;
    forceSelectFirst?: boolean;
  }) {
    setLoading(true);
    setError(null);
    try {
      const [ov, rubRes, tplRes] = await Promise.all([
        opts?.skipOverview && overview ? Promise.resolve(overview) : api.getOverview(),
        api.listRubrics(),
        api.listTemplates(),
      ]);
      const billRes = ov.currentUser?.role === 'admin' ? await api.getBillingConfig() : null;
      const syncedOverview: OverviewDTO =
        billRes && billRes.scheduledCancelAt !== undefined && ov
          ? {
              ...ov,
              tenant: {
                ...ov.tenant,
                scheduledCancelAt: billRes.scheduledCancelAt,
              },
            }
          : ov;
      setOverview(syncedOverview);
      setRubrics(rubRes.rubrics);
      setTemplates(tplRes.templates);
      setBilling(billRes);

      if (rubRes.rubrics.length > 0) {
        if (opts?.selectRubricId) {
          const target =
            rubRes.rubrics.find((r) => r.id === opts.selectRubricId) ?? rubRes.rubrics[0];
          loadDraftFromRubric(target, target.id);
        } else if (opts?.forceSelectFirst || !hasDraftRef.current) {
          loadDraftFromRubric(rubRes.rubrics[0], rubRes.rubrics[0].id);
        } else if (
          editingIdRef.current &&
          !rubRes.rubrics.some((r) => r.id === editingIdRef.current)
        ) {
          loadDraftFromRubric(rubRes.rubrics[0], rubRes.rubrics[0].id);
        }
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refreshAll({ skipOverview: Boolean(initialOverview) });
    return () => {
      checkoutFocusCleanupRef.current?.();
      checkoutFocusCleanupRef.current = null;
    };
  }, []);

  const currentPlanDef = overview ? PLAN_CATALOG[overview.tenant.planTier] : PLAN_CATALOG.free;
  const isAdmin = overview?.currentUser?.role === 'admin';
  const canManageBilling = billing?.canManageBilling ?? isAdmin;
  const effectiveTab: DashTab = !isAdmin && activeTab === 'billing' ? 'overview' : activeTab;

  useEffect(() => {
    if (overview && !isAdmin && activeTab === 'billing') {
      onTabChange('overview');
    }
  }, [overview, isAdmin, activeTab, onTabChange]);
  const isAttachmentOnlyInput = Boolean(simFile && simTranscript.trim().length === 0);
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

  const rubricCharCount = useMemo(
    () => (draft ? computeRubricTextLength(draft) : 0),
    [draft],
  );
  const rubricOverCharLimit = rubricCharCount > MAX_RUBRIC_TOTAL_CHARS;
  const rubricNearCharLimit = rubricCharCount >= Math.floor(MAX_RUBRIC_TOTAL_CHARS * 0.85);
  const atRubricLimit = rubrics.length >= currentPlanDef.maxRubrics;

  const activeSelectedCritIds = useMemo(() => {
    if (!draft) return [];
    const valid = new Set(draft.criteria.map((c) => c.id));
    return selectedCritIds.filter((id) => valid.has(id));
  }, [draft, selectedCritIds]);

  const allCritSelected =
    Boolean(draft) &&
    draft!.criteria.length > 0 &&
    activeSelectedCritIds.length === draft!.criteria.length;

  useEffect(() => {
    if (selectAllCritRef.current) {
      selectAllCritRef.current.indeterminate =
        activeSelectedCritIds.length > 0 && !allCritSelected;
    }
  }, [activeSelectedCritIds.length, allCritSelected]);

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

  async function handleDismissFromQueue(findingId: string) {
    setBusyQueueId(findingId);
    setError(null);
    try {
      await api.dismissFinding(findingId);
      setConfirmQueueId(null);
      onNotify('Alert dismissed');
      await refreshAll();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyQueueId(null);
    }
  }

  async function handleExportCsv() {
    if (exportingCsv) return;
    if (!isAdmin) {
      onNotify('Admin permissions are required to export workspace CSV reports');
      return;
    }
    if (!currentPlanDef.csvExport) {
      onTabChange('billing');
      onNotify('CSV export is available on Growth and Scale plans');
      return;
    }
    setExportingCsv(true);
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
    } finally {
      setExportingCsv(false);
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
      let savedId: string;
      if (editingId) {
        const updated = await api.updateRubric(editingId, payload);
        savedId = updated.rubric.id;
        loadDraftFromRubric(updated.rubric, savedId);
        onNotify(`Saved "${payload.name}"`);
      } else {
        const created = await api.createRubric(payload);
        savedId = created.rubric.id;
        loadDraftFromRubric(created.rubric, savedId);
        onNotify(`Created "${payload.name}"`);
      }
      await refreshAll({ selectRubricId: savedId });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingRubric(false);
    }
  }

  async function handleDeleteRubric(id: string) {
    setDeletingRubric(true);
    setError(null);
    try {
      await api.deleteRubric(id);
      setConfirmDeleteRubric(false);
      onNotify('Rubric deleted');
      await refreshAll({ forceSelectFirst: true });
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setDeletingRubric(false);
    }
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function ingestManualFile(file: File | undefined | null) {
    if (!file) return;
    const allowed = new Set([
      'image/png',
      'image/jpeg',
      'image/jpg',
      'image/webp',
      'image/gif',
      'application/pdf',
    ]);
    const mime = (file.type || '').toLowerCase();
    if (!allowed.has(mime)) {
      setError('Unsupported file format. Please attach a PNG, JPG, WebP, or PDF file.');
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      setError('File exceeds the 12 MB size limit. Please choose a smaller file.');
      return;
    }
    setError(null);
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : '';
      if (!base64) {
        setError('Could not read the selected file. Please try again.');
        return;
      }
      setSimFile({
        filename: file.name,
        mimeType: mime === 'image/jpg' ? 'image/jpeg' : mime,
        base64Data: base64,
        sizeBytes: file.size,
      });
    };
    reader.onerror = () => {
      setError('Could not read the selected file. Please try again.');
    };
    reader.readAsDataURL(file);
  }

  function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    ingestManualFile(e.target.files?.[0]);
    if (e.target) e.target.value = '';
  }

  function handleLoadSample(id: ManualScanSample['id']) {
    const sample = buildManualScanSample(id);
    setError(null);
    setSimTranscript(sample.transcript);
    setSimFile(sample.file);
    setSimResult(null);
    setSampleMenuOpen(false);
    onNotify(`Loaded "${sample.label}" sample`);
  }

  function handleClearManualScan() {
    setSimFile(null);
    setSimTranscript('');
    setSimTicketId('');
    setSimAssigneeId('');
    setSimResult(null);
    setError(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  async function handleRunSimulation() {
    if (!simFile && simTranscript.trim().length < 5) {
      setError('Attach an image/PDF or paste a conversation transcript (at least 5 characters).');
      return;
    }
    setSimRunning(true);
    setError(null);
    try {
      const cleanTicketId = showLinkTicket ? simTicketId.trim() : '';
      const cleanAssigneeId = showLinkTicket ? simAssigneeId.trim() : '';
      const res = await api.simulateTicket({
        ticketId: cleanTicketId || undefined,
        assigneeId: cleanAssigneeId || undefined,
        lastCommentId: `cmt_${Date.now()}`,
        transcriptText: simTranscript,
        attachments: simFile
          ? [
              {
                attachmentId: `att_${Date.now()}`,
                commentId: '0',
                filename: simFile.filename,
                mimeType: simFile.mimeType,
                base64Data: simFile.base64Data,
              },
            ]
          : [],
      });
      if (res.evaluation) {
        setSimResult({
          evaluation: res.evaluation,
          piiFindings: res.piiFindings,
        });
        const isPiiOnly =
          res.evaluation.scanMode === 'pii_only' || res.evaluation.criteriaResults.length === 0;
        onNotify(
          isPiiOnly
            ? res.evaluation.piiDetected
              ? 'Attachment scan complete · PII detected'
              : 'Attachment scan complete · No PII detected'
            : `Scan complete: ${res.evaluation.overallScore}/100 · ${
                res.evaluation.piiDetected ? 'PII flagged' : 'No PII detected'
              }`,
        );
      }
      await refreshAll();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSimRunning(false);
    }
  }

  function openPaddleCheckout(tier: 'starter' | 'growth' | 'scale') {
    if (!billing) return;
    const cycle = annualBilling ? 'annual' : 'monthly';
    const priceId = annualBilling ? billing.prices[tier].annual : billing.prices[tier].monthly;

    if (billing.checkoutUrl) {
      const target = new URL(billing.checkoutUrl);
      if (priceId) target.searchParams.set('price_id', priceId);
      target.searchParams.set('tier', tier);
      target.searchParams.set('cycle', cycle);
      target.searchParams.set('app', 'rubriccheck-qa');
      target.searchParams.set('zendesk_subdomain', billing.subdomain);
      target.searchParams.set('theme', colorScheme);
      window.open(target.toString(), '_blank', 'noopener,noreferrer');
      onNotify('Opening secure checkout in a new tab…');
      checkoutFocusCleanupRef.current?.();
      let focusTimerId = 0;
      const onReturnFocus = () => {
        window.removeEventListener('focus', onReturnFocus);
        focusTimerId = window.setTimeout(() => {
          void refreshAll();
        }, 1200);
      };
      window.addEventListener('focus', onReturnFocus);
      checkoutFocusCleanupRef.current = () => {
        window.removeEventListener('focus', onReturnFocus);
        window.clearTimeout(focusTimerId);
      };
      return;
    }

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
    window.Paddle.Initialize({
      token: billing.clientToken,
      eventCallback: (ev) => {
        if (ev?.name === 'checkout.completed') {
          onNotify('Subscription confirmed · syncing workspace plan…');
          window.setTimeout(() => {
            void refreshAll();
          }, 2500);
          window.setTimeout(() => {
            void refreshAll();
          }, 6000);
        }
      },
    });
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

  async function openCustomerPortal(message?: string) {
    if (openingPortal) return;
    setOpeningPortal(true);
    if (message) {
      onNotify(message);
    }
    try {
      const { url } = await api.createPortalSession();
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (err) {
      onNotify((err as Error).message);
    } finally {
      setOpeningPortal(false);
    }
  }

  function handleStartNewRubric() {
    if (atRubricLimit) {
      onNotify(
        `Your ${currentPlanDef.name} plan allows up to ${currentPlanDef.maxRubrics} rubric${
          currentPlanDef.maxRubrics > 1 ? 's' : ''
        }. Upgrade in Billing to create more.`,
      );
      return;
    }
    const fresh = buildBlankRubricDraft(rubrics.map((r) => r.name));
    loadDraftFromRubric(fresh, null);
    onNotify('Started a new unsaved rubric');
  }

  function handleStartFromTemplate(tpl: RubricInput) {
    if (atRubricLimit) {
      onNotify(
        `Your ${currentPlanDef.name} plan allows up to ${currentPlanDef.maxRubrics} rubric${
          currentPlanDef.maxRubrics > 1 ? 's' : ''
        }. Upgrade in Billing to create more.`,
      );
      return;
    }
    const freshName = uniqueRubricName(
      tpl.name,
      rubrics.map((r) => r.name),
    );
    loadDraftFromRubric(
      {
        ...tpl,
        name: freshName,
        isDefault: false,
        piiConfig: {
          ...tpl.piiConfig,
          autoRedactEnabled: false,
          autoRedactAcknowledgedIrreversible: false,
        },
      },
      null,
    );
    onNotify(`Started new rubric from ${tpl.name.split(' ')[0]} template`);
  }

  function handleDeleteCriterion(critId: string) {
    if (!draft || draft.criteria.length <= 1) {
      onNotify('A rubric must contain at least 1 criterion.');
      return;
    }
    setDraft({
      ...draft,
      criteria: draft.criteria.filter((c) => c.id !== critId),
    });
    if (expandedCritId === critId) setExpandedCritId(null);
    setSelectedCritIds((prev) => prev.filter((id) => id !== critId));
  }

  function handleBulkDeleteCriteria() {
    if (!draft || activeSelectedCritIds.length === 0) return;
    if (activeSelectedCritIds.length >= draft.criteria.length) {
      onNotify('A rubric must keep at least 1 criterion. Deselect one before deleting.');
      return;
    }
    const toRemove = new Set(activeSelectedCritIds);
    const remaining = draft.criteria.filter((c) => !toRemove.has(c.id));
    setDraft({ ...draft, criteria: remaining });
    if (expandedCritId && toRemove.has(expandedCritId)) {
      setExpandedCritId(null);
    }
    setSelectedCritIds([]);
    onNotify(
      `Removed ${toRemove.size} criteri${toRemove.size === 1 ? 'on' : 'a'}. Click Save changes to apply.`,
    );
  }

  function addCriterion(kind: 'score' | 'noul') {
    if (!draft) return;
    if (draft.criteria.length >= currentPlanDef.maxCriteriaPerRubric) {
      onNotify(
        `Your ${currentPlanDef.name} plan allows up to ${currentPlanDef.maxCriteriaPerRubric} criteria per rubric. Upgrade in Billing to add more.`,
      );
      return;
    }
    const id = `crit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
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
      <header className={`dash-topbar ${inZendesk ? 'embedded' : ''}`}>
        <div className="dash-topbar-left">
          {!inZendesk && (
            <div className="dash-brand">
              <BrandMark size={24} />
              <div>
                <div className="dash-brand-name">RubricCheck QA</div>
                <div className="dash-brand-sub mono">
                  {overview ? `${overview.tenant.zendeskSubdomain}.zendesk.com` : 'Loading…'}
                </div>
              </div>
            </div>
          )}

          <nav className="dash-nav" aria-label="Dashboard sections">
            {(isAdmin
              ? ([
                  ['overview', 'Overview'],
                  ['rubrics', 'Rubrics'],
                  ['tester', 'Manual Scan'],
                  ['billing', 'Billing'],
                ] as const)
              : ([
                  ['overview', 'Overview'],
                  ['rubrics', 'Rubrics'],
                  ['tester', 'Manual Scan'],
                ] as const)
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`dash-tab ${effectiveTab === id ? 'active' : ''}`}
                aria-current={effectiveTab === id ? 'page' : undefined}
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
          {inZendesk && overview && (
            <>
              <span className="dash-sub-chip mono">
                {overview.tenant.zendeskSubdomain}.zendesk.com
              </span>
              <span className="dash-topbar-divider" aria-hidden="true" />
            </>
          )}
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
              {effectiveTab === 'overview' && (
                <>
                  <div className="page-head">
                    <h1 className="page-title">Overview</h1>
                    {isAdmin && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={exportingCsv}
                        onClick={() => void handleExportCsv()}
                      >
                        {currentPlanDef.csvExport ? (
                          <DownloadIcon size={13} />
                        ) : (
                          <LockIcon size={12} />
                        )}
                        <span>{exportingCsv ? 'Exporting…' : 'Export CSV'}</span>
                        {!currentPlanDef.csvExport && <span className="badge badge-tier">Growth</span>}
                      </button>
                    )}
                  </div>

                  {/* KPI Band: 4 columns for admins, 3 quality columns for agents */}
                  <section
                    className={`kpi-band ${isAdmin ? '' : 'kpi-band-3'}`}
                    aria-label="Workspace metrics"
                  >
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

                    {isAdmin && (
                      <div className="kpi-cell">
                        <div className="kpi-label kpi-label-inline">
                          <span>Monthly quota · {currentPlanDef.name}</span>
                          <InfoTooltip
                            label="Monthly quota details"
                            text="Counts unique ticket evaluations each billing month. Re-scanning an unchanged ticket uses cached results at 0 quota."
                          />
                        </div>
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
                    )}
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
                                    {/^\d+$/.test(f.ticketId) || !inZendesk ? (
                                      <button
                                        type="button"
                                        className="btn-link mono"
                                        onClick={() => onInspectTicket(f.ticketId)}
                                      >
                                        #{f.ticketId}
                                      </button>
                                    ) : (
                                      <span
                                        className="mono"
                                        style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)' }}
                                      >
                                        Manual
                                      </span>
                                    )}
                                  </td>
                                  <td
                                    className={f.attachmentId.startsWith('text') ? '' : 'mono'}
                                    style={{ fontSize: 12.5 }}
                                  >
                                    {f.attachmentId.startsWith('text')
                                      ? 'Conversation text'
                                      : `#${f.attachmentId}`}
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
                                    {f.commentId === '0' || !/^\d+$/.test(f.ticketId) ? (
                                      <button
                                        type="button"
                                        className="btn btn-secondary btn-xs"
                                        disabled={busyQueueId === f.id}
                                        onClick={() => void handleDismissFromQueue(f.id)}
                                      >
                                        {busyQueueId === f.id ? 'Dismissing…' : 'Dismiss'}
                                      </button>
                                    ) : confirmQueueId === f.id ? (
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
                              <th aria-label="Open" style={{ width: 32 }} />
                            </tr>
                          </thead>
                          <tbody>
                            {overview.recentEvaluations.map((ev) => {
                              const isPiiOnly =
                                ev.scanMode === 'pii_only' || ev.criteriaResults.length === 0;
                              const isZendeskTicket = /^\d+$/.test(ev.ticketId);
                              const handleRowOpen = () => {
                                if (isZendeskTicket) {
                                  onInspectTicket(ev.ticketId);
                                } else {
                                  setInspectedManualEval(ev);
                                }
                              };
                              return (
                                <tr
                                  key={ev.id}
                                  className="eval-row-clickable"
                                  tabIndex={0}
                                  role="button"
                                  aria-label={
                                    isZendeskTicket
                                      ? `Open ticket #${ev.ticketId} in Zendesk`
                                      : `Inspect manual scan breakdown for ${ev.rubricName}`
                                  }
                                  title={
                                    isZendeskTicket
                                      ? `Open ticket #${ev.ticketId} in Zendesk`
                                      : 'Click to inspect manual scan details'
                                  }
                                  onClick={handleRowOpen}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault();
                                      handleRowOpen();
                                    }
                                  }}
                                >
                                  <td>
                                    {isZendeskTicket ? (
                                      <span className="eval-ticket-link mono">#{ev.ticketId}</span>
                                    ) : (
                                      <span
                                        className="mono"
                                        style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)' }}
                                      >
                                        Manual
                                      </span>
                                    )}
                                  </td>
                                  <td style={{ minWidth: 185 }}>{ev.rubricName}</td>
                                  <td
                                    className="mono"
                                    style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)' }}
                                  >
                                    {ev.assigneeId}
                                  </td>
                                  <td className="num" style={{ fontWeight: 700 }}>
                                    {isPiiOnly ? (
                                      <span style={{ color: 'var(--zd-fg-muted)', fontWeight: 500 }}>
                                        —
                                      </span>
                                    ) : (
                                      `${ev.overallScore}/100`
                                    )}
                                  </td>
                                  <td>
                                    {isPiiOnly ? (
                                      <span className="badge badge-neutral">PII scan</span>
                                    ) : (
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
                                    )}
                                  </td>
                                  <td>
                                    {!ev.piiDetected ? (
                                      <span className="badge badge-neutral">Clean</span>
                                    ) : overview.openPiiFindings.some(
                                        (f) => f.ticketId === ev.ticketId,
                                      ) ? (
                                      <span className="badge badge-danger">Flagged</span>
                                    ) : (
                                      <span className="badge badge-pass">Resolved</span>
                                    )}
                                  </td>
                                  <td className="num" style={{ color: 'var(--zd-fg-subtle)' }}>
                                    {formatRelativeTime(ev.evaluatedAt)}
                                  </td>
                                  <td className="eval-row-action-cell">
                                    <span className="eval-row-cue" aria-hidden="true">
                                      {isZendeskTicket ? (
                                        <ExternalIcon size={13} />
                                      ) : (
                                        <ChevronIcon size={13} />
                                      )}
                                    </span>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>

                  {/* Manual Scan Detail Modal (triggered by clicking a Manual row) */}
                  {inspectedManualEval && (
                    <div
                      className="eval-modal-backdrop"
                      role="presentation"
                      onClick={() => setInspectedManualEval(null)}
                    >
                      <div
                        className="eval-modal"
                        role="dialog"
                        aria-modal="true"
                        aria-label="Manual scan evaluation details"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="eval-modal-head">
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <h3 className="surface-title">Manual scan breakdown</h3>
                              <span
                                className={`badge ${
                                  inspectedManualEval.scanMode === 'pii_only' ||
                                  inspectedManualEval.criteriaResults.length === 0
                                    ? 'badge-neutral'
                                    : inspectedManualEval.hasCriticalFail
                                      ? 'badge-danger'
                                      : inspectedManualEval.passed
                                        ? 'badge-pass'
                                        : 'badge-warn'
                                }`}
                              >
                                {inspectedManualEval.scanMode === 'pii_only' ||
                                inspectedManualEval.criteriaResults.length === 0
                                  ? 'PII scan'
                                  : inspectedManualEval.hasCriticalFail
                                    ? 'Critical fail'
                                    : inspectedManualEval.passed
                                      ? 'Pass'
                                      : 'Needs coaching'}
                              </span>
                            </div>
                            <div className="field-hint num" style={{ marginTop: 3 }}>
                              {inspectedManualEval.rubricName} ·{' '}
                              {formatEvaluatedLabel(inspectedManualEval.evaluatedAt)} ·{' '}
                              {inspectedManualEval.attachmentCount} attachment
                              {inspectedManualEval.attachmentCount === 1 ? '' : 's'}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="btn btn-ghost btn-xs"
                            aria-label="Close details"
                            onClick={() => setInspectedManualEval(null)}
                          >
                            <CloseIcon size={14} />
                          </button>
                        </div>

                        <div className="eval-modal-body">
                          {inspectedManualEval.criteriaResults.length > 0 && (
                            <div className="eval-modal-score-row">
                              <div className="sb-score-figure num">
                                <span className="sb-score-num">
                                  {inspectedManualEval.overallScore}
                                </span>
                                <span className="sb-score-denom">/100</span>
                              </div>
                              {!inspectedManualEval.piiDetected ? (
                                <span className="badge badge-pass">No PII detected</span>
                              ) : overview.openPiiFindings.some(
                                  (f) => f.ticketId === inspectedManualEval.ticketId,
                                ) ? (
                                <span className="badge badge-danger">
                                  PII detected ({inspectedManualEval.piiSeverity})
                                </span>
                              ) : (
                                <span className="badge badge-pass">PII resolved</span>
                              )}
                            </div>
                          )}

                          {inspectedManualEval.piiDetected && (
                            <div
                              style={{
                                display: 'flex',
                                gap: 6,
                                flexWrap: 'wrap',
                                marginBottom: 14,
                              }}
                            >
                              {inspectedManualEval.piiResults
                                .filter((p) => p.flagged)
                                .map((p) => (
                                  <span key={p.category} className="badge badge-danger num">
                                    {p.label} · {Math.round(p.probability * 100)}%
                                  </span>
                                ))}
                            </div>
                          )}

                          {inspectedManualEval.criteriaResults.length > 0 ? (
                            <div className="sb-criteria">
                              {inspectedManualEval.criteriaResults.map((c) => {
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
                                  <div key={c.criterionId} className="eval-modal-crit">
                                    <div className="eval-modal-crit-top">
                                      <span className="sb-criterion-left">
                                        <span className="sb-dot" style={{ background: dotColor }} />
                                        <span className="sb-criterion-label">{c.label}</span>
                                      </span>
                                      <span className={`badge ${pillCls} num`}>
                                        {c.kind === 'score'
                                          ? `${c.rawValue.toFixed(1)}/${c.maxValue}`
                                          : c.passed
                                            ? 'Pass'
                                            : 'Fail'}
                                      </span>
                                    </div>
                                    <div className="sb-meter" style={{ marginTop: 8 }}>
                                      <div
                                        className="sb-meter-fill"
                                        style={{
                                          width: `${c.normalizedScore}%`,
                                          background: dotColor,
                                        }}
                                      />
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <div className="pii-only-grid" style={{ marginTop: 0, paddingTop: 0, borderTop: 'none' }}>
                              {inspectedManualEval.piiResults.map((p) => (
                                <div key={p.category} className="pii-only-row">
                                  <span style={{ fontWeight: 500 }}>{p.label}</span>
                                  {p.flagged ? (
                                    <span className="badge badge-danger num">
                                      Flagged · {Math.round(p.probability * 100)}%
                                    </span>
                                  ) : (
                                    <span className="badge badge-neutral">Clear</span>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}

              {/* ===================== TAB 2: RUBRICS ===================== */}
              {activeTab === 'rubrics' && draft && (
                <>
                  <div className="page-head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <h1 className="page-title">Rubrics</h1>
                      <span className="badge badge-neutral num">
                        {!isAdmin || currentPlanDef.maxRubrics >= 100
                          ? `${rubrics.length} active`
                          : `${rubrics.length}/${currentPlanDef.maxRubrics}`}
                      </span>
                    </div>
                    {isAdmin && (
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={handleStartNewRubric}
                        >
                          <PlusIcon size={13} />
                          New rubric
                        </button>
                        {isRubricDirty && editingId && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            disabled={savingRubric}
                            onClick={() => {
                              const currentSaved = rubrics.find((r) => r.id === editingId);
                              if (currentSaved) {
                                loadDraftFromRubric(currentSaved, currentSaved.id);
                                onNotify('Discarded unsaved changes');
                              }
                            }}
                          >
                            Discard
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={savingRubric || !isRubricDirty || rubricOverCharLimit}
                          onClick={() => void handleSaveRubric()}
                        >
                          {savingRubric
                            ? 'Saving…'
                            : !editingId
                              ? 'Create rubric'
                              : isRubricDirty
                                ? 'Save changes'
                                : 'Saved'}
                        </button>
                      </div>
                    )}
                  </div>

                  {!isAdmin && (
                    <div className="readonly-notice" role="status">
                      <LockIcon size={14} />
                      <span>
                        Read-only view · Only Zendesk admins can create, edit, or delete QA rubrics.
                      </span>
                    </div>
                  )}

                  <section className="surface">
                    {/* Rubric Switcher Bar (Searchable Combobox + Safe Templates) */}
                    <div className="rubric-switcher-bar">
                      <RubricSelect
                        rubrics={rubrics}
                        selectedId={editingId}
                        draftName={draft.name}
                        draftCriteriaCount={draft.criteria.length}
                        isAdmin={isAdmin}
                        onSelect={(selected) => loadDraftFromRubric(selected, selected.id)}
                        onCreateNew={handleStartNewRubric}
                      />

                      {isAdmin && (
                        <div className="rubric-templates-wrap">
                          <span className="rubric-templates-label">
                            New from template
                            <InfoTooltip
                              label="Templates info"
                              text="Starts a new unsaved rubric pre-filled with industry criteria without overwriting existing rubrics."
                            />
                          </span>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            {templates.map((tpl) => (
                              <button
                                key={tpl.name}
                                type="button"
                                className="btn btn-secondary btn-xs"
                                onClick={() => handleStartFromTemplate(tpl)}
                              >
                                <PlusIcon size={12} />
                                {tpl.name.split(' ')[0]}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Section 1: General */}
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
                        <h2 className="section-heading">General</h2>
                        {isAdmin &&
                          (draft.isDefault && editingId ? (
                            <span className="badge badge-pass">Default fallback rubric</span>
                          ) : (
                            <label className="inline-switch-label">
                              <span className="switch">
                                <input
                                  type="checkbox"
                                  checked={Boolean(draft.isDefault)}
                                  onChange={(e) =>
                                    setDraft({ ...draft, isDefault: e.target.checked })
                                  }
                                />
                                <span className="switch-track">
                                  <span className="switch-thumb" />
                                </span>
                              </span>
                              <span>Set as workspace default</span>
                            </label>
                          ))}
                      </div>
                      <div className="field-grid">
                        <div className="field">
                          <label htmlFor="rubric-name">Rubric name</label>
                          <input
                            id="rubric-name"
                            className="input"
                            maxLength={80}
                            disabled={!isAdmin}
                            value={draft.name}
                            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label htmlFor="rubric-threshold" className="label-with-tip">
                            <span>Pass threshold (0–100)</span>
                            <InfoTooltip
                              label="Pass threshold info"
                              text="Minimum weighted score required for a ticket to pass QA. Any triggered critical compliance fail overrides the pass status."
                            />
                          </label>
                          <input
                            id="rubric-threshold"
                            type="number"
                            min={0}
                            max={100}
                            className="input mono"
                            disabled={!isAdmin}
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
                              <span>
                                Criteria ({draft.criteria.length}/{currentPlanDef.maxCriteriaPerRubric})
                              </span>
                              <InfoTooltip
                                label="Criteria weights info"
                                text="All criteria are evaluated together in one pass. Weights determine each criterion's share of the overall score (recommended total: 100%)."
                              />
                            </h2>
                            <span
                              className={`badge num ${
                                totalWeight === 100 ? 'badge-pass' : 'badge-warn'
                              }`}
                            >
                              Total: {totalWeight}%
                            </span>
                            <span
                              className={`badge num ${
                                rubricOverCharLimit
                                  ? 'badge-danger'
                                  : rubricNearCharLimit
                                    ? 'badge-warn'
                                    : 'badge-neutral'
                              }`}
                              title="Total instruction characters across this rubric"
                            >
                              {rubricCharCount.toLocaleString()} / {MAX_RUBRIC_TOTAL_CHARS.toLocaleString()} chars
                            </span>
                          </div>
                          <p className="section-desc">
                            {rubricOverCharLimit ? (
                              <span style={{ color: 'var(--zd-danger-fg)', fontWeight: 500 }}>
                                Exceeds the {MAX_RUBRIC_TOTAL_CHARS.toLocaleString()}-character limit by{' '}
                                {(rubricCharCount - MAX_RUBRIC_TOTAL_CHARS).toLocaleString()} chars.
                                Trim criterion instructions to save.
                              </span>
                            ) : (
                              'Scored in a single automated evaluation pass.'
                            )}
                          </p>
                        </div>
                        {isAdmin && (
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
                        )}
                      </div>

                      {isAdmin && draft.criteria.length > 1 && (
                        <div className="crit-bulk-bar">
                          <label className="crit-select-all">
                            <input
                              ref={selectAllCritRef}
                              type="checkbox"
                              checked={allCritSelected}
                              onChange={(e) => {
                                setSelectedCritIds(
                                  e.target.checked ? draft.criteria.map((c) => c.id) : [],
                                );
                              }}
                            />
                            <span className="num">
                              {activeSelectedCritIds.length > 0
                                ? `${activeSelectedCritIds.length} selected`
                                : 'Select all'}
                            </span>
                          </label>

                          {activeSelectedCritIds.length > 0 && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <button
                                type="button"
                                className="btn btn-ghost btn-xs"
                                onClick={() => setSelectedCritIds([])}
                              >
                                Clear
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger-subtle btn-xs"
                                onClick={handleBulkDeleteCriteria}
                              >
                                <TrashIcon size={12} />
                                Delete selected ({activeSelectedCritIds.length})
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      <div className="crit-accordion">
                        {draft.criteria.map((c, idx) => {
                          const isOpen = expandedCritId === c.id;
                          const isSelected = activeSelectedCritIds.includes(c.id);
                          return (
                            <div
                              key={c.id}
                              className={`crit-row ${isSelected ? 'selected' : ''}`}
                            >
                              <div className="crit-row-head">
                                {isAdmin && draft.criteria.length > 1 && (
                                  <label
                                    className="crit-check-wrap"
                                    aria-label={`Select ${c.label || 'criterion'}`}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={isSelected}
                                      onChange={(e) => {
                                        setSelectedCritIds((prev) =>
                                          e.target.checked
                                            ? [...prev, c.id]
                                            : prev.filter((id) => id !== c.id),
                                        );
                                      }}
                                    />
                                  </label>
                                )}

                                <button
                                  type="button"
                                  className="crit-row-trigger"
                                  aria-expanded={isOpen}
                                  onClick={() => setExpandedCritId(isOpen ? null : c.id)}
                                >
                                  <span className="crit-row-left">
                                    <span className="crit-row-name">
                                      {c.label || 'Untitled criterion'}
                                    </span>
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

                                {isAdmin && (
                                  <button
                                    type="button"
                                    className="crit-row-del"
                                    disabled={draft.criteria.length <= 1}
                                    aria-label={`Delete ${c.label || 'criterion'}`}
                                    title={
                                      draft.criteria.length <= 1
                                        ? 'A rubric requires at least 1 criterion'
                                        : `Delete ${c.label || 'criterion'}`
                                    }
                                    onClick={() => handleDeleteCriterion(c.id)}
                                  >
                                    <TrashIcon size={14} />
                                  </button>
                                )}
                              </div>

                              {isOpen && (
                                <div className="crit-row-body">
                                  <div className="field-grid" style={{ marginBottom: 12 }}>
                                    <div className="field">
                                      <label>Label</label>
                                      <input
                                        className="input"
                                        maxLength={80}
                                        disabled={!isAdmin}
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
                                      <input
                                        type="number"
                                        min={1}
                                        max={100}
                                        className="input mono"
                                        disabled={!isAdmin}
                                        value={c.weight}
                                        onChange={(e) => {
                                          const next = [...draft.criteria];
                                          next[idx] = { ...c, weight: Number(e.target.value) };
                                          setDraft({ ...draft, criteria: next });
                                        }}
                                      />
                                    </div>
                                  </div>

                                  <div className="field">
                                    <div className="field-label-row">
                                      <label>Evaluation instruction</label>
                                      <span className="field-hint num">
                                        {c.instructions.length}/600
                                      </span>
                                    </div>
                                    <textarea
                                      className="textarea"
                                      maxLength={600}
                                      disabled={!isAdmin}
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
                                        cursor: isAdmin ? 'pointer' : 'not-allowed',
                                      }}
                                    >
                                      <span className="switch">
                                        <input
                                          type="checkbox"
                                          disabled={!isAdmin}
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
                      <h2 className="section-heading">
                        <span>PII guardrail</span>
                        <InfoTooltip
                          label="PII guardrail info"
                          text="Scans ticket attachments and conversation text in ephemeral memory for sensitive data. Original content is never stored."
                        />
                      </h2>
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
                                  disabled={!isAdmin}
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
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <label
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 10,
                                fontSize: 13.5,
                                fontWeight: 600,
                                cursor:
                                  isAdmin && currentPlanDef.autoRedact ? 'pointer' : 'not-allowed',
                              }}
                            >
                              <span className="switch">
                                <input
                                  type="checkbox"
                                  disabled={!isAdmin || !currentPlanDef.autoRedact}
                                  checked={draft.piiConfig.autoRedactEnabled}
                                  onChange={(e) => {
                                    if (e.target.checked) {
                                      const initPct = Math.min(
                                        99,
                                        Math.max(
                                          95,
                                          Math.round(draft.piiConfig.autoRedactThreshold * 100),
                                        ),
                                      );
                                      setPendingAutoRedactPct(initPct);
                                      setAckIrreversibleChecked(false);
                                      setShowAutoRedactConfirm(true);
                                    } else {
                                      setShowAutoRedactConfirm(false);
                                      setAckIrreversibleChecked(false);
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
                            <InfoTooltip
                              label="Auto-redact info"
                              text="Opt-in only. Permanently deletes matching Zendesk attachments when both detection probability and confidence are at least 95%."
                            />
                          </div>
                          <p className="field-hint" style={{ margin: '6px 0 0' }}>
                            Off by default. Requires &ge;95% probability and confidence.
                          </p>

                          {isAdmin && showAutoRedactConfirm && (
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
                                  marginBottom: 10,
                                }}
                              >
                                <ShieldAlertIcon size={15} />
                                Permanent attachment deletion
                              </div>

                              <div className="autoredact-threshold-step">
                                <div className="autoredact-step-label">
                                  Probability threshold (95%–99%)
                                </div>
                                <div className="autoredact-threshold-controls">
                                  <div className="autoredact-presets" role="group" aria-label="Threshold presets">
                                    {[95, 97, 99].map((pct) => (
                                      <button
                                        key={pct}
                                        type="button"
                                        className={`autoredact-preset-btn num ${
                                          pendingAutoRedactPct === pct ? 'active' : ''
                                        }`}
                                        onClick={() => setPendingAutoRedactPct(pct)}
                                      >
                                        {pct}%
                                      </button>
                                    ))}
                                  </div>
                                  <div className="autoredact-pct-input-wrap">
                                    <input
                                      type="number"
                                      min={95}
                                      max={99}
                                      step={1}
                                      aria-label="Auto-redact probability threshold percentage"
                                      className="input mono"
                                      style={{ width: 76, minHeight: 30, padding: '4px 8px' }}
                                      value={pendingAutoRedactPct}
                                      onChange={(e) => {
                                        const raw = Math.round(Number(e.target.value));
                                        if (!Number.isNaN(raw)) {
                                          setPendingAutoRedactPct(Math.min(99, Math.max(95, raw)));
                                        }
                                      }}
                                    />
                                    <span className="field-hint mono">%</span>
                                  </div>
                                </div>
                              </div>

                              <p style={{ margin: '0 0 10px', fontSize: 12.5 }}>
                                Auto-Redact permanently removes matching attachments whenever
                                probability &ge;{' '}
                                <span className="mono" style={{ fontWeight: 700 }}>
                                  {pendingAutoRedactPct}%
                                </span>{' '}
                                and confidence &ge;{' '}
                                <span className="mono" style={{ fontWeight: 700 }}>
                                  95%
                                </span>
                                . Redacted files <strong>cannot be restored</strong>.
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
                                        autoRedactThreshold: Number(
                                          (pendingAutoRedactPct / 100).toFixed(2),
                                        ),
                                      },
                                    });
                                    setShowAutoRedactConfirm(false);
                                    onNotify(
                                      `Auto-Redact enabled at >=${pendingAutoRedactPct}%. Click Save changes to apply.`,
                                    );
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
                              <label htmlFor="auto-redact-threshold" className="label-with-tip">
                                <span>Threshold (95%–99%)</span>
                                <InfoTooltip
                                  label="Auto-redact threshold info"
                                  text="Minimum detection probability required before an attachment is automatically redacted. Confidence must also be >= 95%."
                                />
                              </label>
                              <div className="autoredact-pct-input-wrap">
                                <input
                                  id="auto-redact-threshold"
                                  type="number"
                                  min={95}
                                  max={99}
                                  step={1}
                                  className="input mono"
                                  disabled={!isAdmin}
                                  value={Math.min(
                                    99,
                                    Math.max(
                                      95,
                                      Math.round(draft.piiConfig.autoRedactThreshold * 100),
                                    ),
                                  )}
                                  onChange={(e) => {
                                    const pct = Math.min(
                                      99,
                                      Math.max(95, Math.round(Number(e.target.value) || 95)),
                                    );
                                    setDraft({
                                      ...draft,
                                      piiConfig: {
                                        ...draft.piiConfig,
                                        autoRedactThreshold: Number((pct / 100).toFixed(2)),
                                      },
                                    });
                                  }}
                                />
                                <span className="field-hint mono">%</span>
                              </div>
                            </div>
                          )}
                        </div>

                        <div className="field">
                          <label htmlFor="img-res">Scan resolution</label>
                          <select
                            id="img-res"
                            className="select"
                            disabled={!isAdmin}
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
                        <label htmlFor="rubric-exclude-tags" className="label-with-tip">
                          <span>Exclude tags</span>
                          <InfoTooltip
                            label="Exclude tags info"
                            text="Tickets carrying any of these Zendesk tags are skipped automatically without consuming monthly quota."
                          />
                        </label>
                        <input
                          id="rubric-exclude-tags"
                          className="input mono"
                          disabled={!isAdmin}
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
                            <InfoTooltip
                              label="Routing priority info"
                              text="Assign specific rubrics to Zendesk Brand or Group IDs. Matching order: Brand + Group, Brand, Group, then Default."
                            />
                            <span className="badge badge-tier">
                              {!currentPlanDef.multiBrand && <LockIcon size={10} />}
                              Scale
                            </span>
                          </div>
                          {isAdmin && !currentPlanDef.multiBrand && (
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
                              disabled={!isAdmin || !currentPlanDef.multiBrand}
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
                              disabled={!isAdmin || !currentPlanDef.multiBrand}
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

                    {/* Delete Rubric Only (Admin only, 2-step safe confirmation) */}
                    {isAdmin && editingId && rubrics.length > 1 && (
                      <div className="calm-row">
                        <span style={{ fontSize: 12.5, color: 'var(--zd-fg-muted)' }}>
                          Remove this rubric permanently
                        </span>
                        {confirmDeleteRubric ? (
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="btn btn-danger btn-xs"
                              disabled={deletingRubric}
                              onClick={() => void handleDeleteRubric(editingId)}
                            >
                              {deletingRubric ? 'Deleting…' : 'Confirm delete'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              disabled={deletingRubric}
                              onClick={() => setConfirmDeleteRubric(false)}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-danger-subtle btn-xs"
                            onClick={() => setConfirmDeleteRubric(true)}
                          >
                            Delete rubric
                          </button>
                        )}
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
                        Scan an attachment or conversation in ephemeral memory.
                      </p>
                    </div>

                    <div className="sample-menu-wrap" ref={sampleMenuRef}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        aria-haspopup="menu"
                        aria-expanded={sampleMenuOpen}
                        onClick={() => setSampleMenuOpen((v) => !v)}
                      >
                        <span>Load sample</span>
                        <ChevronIcon size={13} rotated={sampleMenuOpen} />
                      </button>

                      {sampleMenuOpen && (
                        <div className="sample-dropdown" role="menu" aria-label="Sample scenarios">
                          <button
                            type="button"
                            role="menuitem"
                            className="sample-dropdown-item"
                            onClick={() => handleLoadSample('payment-card')}
                          >
                            <span className="sample-dropdown-title">Payment card</span>
                            <span className="sample-dropdown-desc">
                              Refund thread + card screenshot (PNG)
                            </span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="sample-dropdown-item"
                            onClick={() => handleLoadSample('api-key-pdf')}
                          >
                            <span className="sample-dropdown-title">API key PDF</span>
                            <span className="sample-dropdown-desc">
                              Webhook log with exposed token (PDF)
                            </span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="sample-dropdown-item"
                            onClick={() => handleLoadSample('clean-ticket')}
                          >
                            <span className="sample-dropdown-title">Clean ticket</span>
                            <span className="sample-dropdown-desc">
                              Standard support reply, no PII
                            </span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  <section className="surface">
                    <div className="surface-body">
                      {/* Primary Attachment Drag & Drop Zone */}
                      <div className="field" style={{ marginBottom: 16 }}>
                        <label htmlFor="sim-file">Attachment</label>
                        <div
                          className={`dropzone ${dragActive ? 'drag-over' : ''}`}
                          onDragOver={(e) => {
                            e.preventDefault();
                            setDragActive(true);
                          }}
                          onDragLeave={() => setDragActive(false)}
                          onDrop={(e) => {
                            e.preventDefault();
                            setDragActive(false);
                            ingestManualFile(e.dataTransfer.files?.[0]);
                          }}
                        >
                          <input
                            ref={fileInputRef}
                            id="sim-file"
                            type="file"
                            className="sr-only"
                            accept="image/png,image/jpeg,image/webp,image/gif,application/pdf"
                            onChange={handleFileUpload}
                          />

                          {simFile ? (
                            <div className="dropzone-file">
                              <div className="dropzone-file-meta">
                                <span className="badge badge-neutral mono">
                                  {simFile.mimeType === 'application/pdf' ? 'PDF' : 'IMAGE'}
                                </span>
                                <span className="dropzone-file-name mono">{simFile.filename}</span>
                                <span className="field-hint num">
                                  {formatBytes(simFile.sizeBytes)}
                                </span>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <label htmlFor="sim-file" className="btn btn-secondary btn-xs">
                                  Replace
                                </label>
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-xs"
                                  onClick={() => {
                                    setSimFile(null);
                                    if (fileInputRef.current) fileInputRef.current.value = '';
                                  }}
                                >
                                  Remove
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="dropzone-empty">
                              <div>
                                <div className="dropzone-title">
                                  Drop an image or PDF here, or{' '}
                                  <label htmlFor="sim-file" className="btn-link">
                                    browse files
                                  </label>
                                </div>
                                <div className="field-hint">
                                  PNG, JPG, WebP, or PDF up to 12 MB · Processed in memory only
                                </div>
                              </div>
                              <label htmlFor="sim-file" className="btn btn-secondary btn-sm">
                                Choose file
                              </label>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Optional Conversation Transcript */}
                      <div className="field" style={{ marginBottom: 14 }}>
                        <div className="field-label-row">
                          <label htmlFor="sim-transcript">Conversation transcript</label>
                          <span className="field-hint">Optional</span>
                        </div>
                        <textarea
                          id="sim-transcript"
                          className="textarea"
                          maxLength={50000}
                          style={{ minHeight: 112 }}
                          placeholder="Paste a customer/agent conversation to score against your active rubric…"
                          value={simTranscript}
                          onChange={(e) => setSimTranscript(e.target.value)}
                        />
                      </div>

                      {/* Collapsible Optional Ticket Link */}
                      <div style={{ marginBottom: 18 }}>
                        <button
                          type="button"
                          className="link-ticket-toggle"
                          aria-expanded={showLinkTicket}
                          onClick={() => setShowLinkTicket((v) => !v)}
                        >
                          <ChevronIcon size={12} rotated={showLinkTicket} />
                          <span>Link to ticket (optional)</span>
                        </button>

                        {showLinkTicket && (
                          <div className="field-grid" style={{ marginTop: 10 }}>
                            <div className="field">
                              <label htmlFor="sim-ticket-id">Ticket ID</label>
                              <input
                                id="sim-ticket-id"
                                className="input mono"
                                placeholder="e.g. 1042"
                                value={simTicketId}
                                onChange={(e) => setSimTicketId(e.target.value)}
                              />
                            </div>
                            <div className="field">
                              <label htmlFor="sim-assignee">Assignee ID</label>
                              <input
                                id="sim-assignee"
                                className="input mono"
                                placeholder="e.g. 41094045783954"
                                value={simAssigneeId}
                                onChange={(e) => setSimAssigneeId(e.target.value)}
                              />
                            </div>
                          </div>
                        )}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                          flexWrap: 'wrap',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={simRunning || (!simFile && simTranscript.trim().length < 5)}
                            onClick={() => void handleRunSimulation()}
                          >
                            {simRunning
                              ? 'Scanning…'
                              : isAttachmentOnlyInput
                                ? 'Scan attachment'
                                : 'Run scan'}
                          </button>
                          {(simFile || simTranscript || simTicketId || simResult) && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={simRunning}
                              onClick={handleClearManualScan}
                            >
                              Clear
                            </button>
                          )}
                        </div>
                        <span className="field-hint">
                          {isAttachmentOnlyInput
                            ? 'Attachment-only PII scan · No conversation scoring'
                            : 'Zero ticket content stored · Results appear below'}
                        </span>
                      </div>
                    </div>
                  </section>

                  {/* Inline Live Scan Result Card */}
                  {simResult &&
                    (() => {
                      const isPiiOnly =
                        simResult.evaluation.scanMode === 'pii_only' ||
                        simResult.evaluation.criteriaResults.length === 0;

                      if (isPiiOnly) {
                        return (
                          <section className="surface" aria-live="polite">
                            <div className="surface-head">
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 10,
                                  flexWrap: 'wrap',
                                }}
                              >
                                <h2 className="surface-title">Attachment PII scan</h2>
                                <span
                                  className={`badge ${
                                    simResult.evaluation.piiDetected ? 'badge-danger' : 'badge-pass'
                                  }`}
                                >
                                  {simResult.evaluation.piiDetected
                                    ? 'PII detected'
                                    : 'No PII detected'}
                                </span>
                                <span className="field-hint num">
                                  {formatEvaluatedLabel(simResult.evaluation.evaluatedAt)} ·{' '}
                                  {simResult.evaluation.attachmentCount} attachment
                                  {simResult.evaluation.attachmentCount === 1 ? '' : 's'}
                                </span>
                              </div>
                              <button
                                type="button"
                                className="btn-link"
                                style={{ fontSize: 12.5 }}
                                onClick={() => onTabChange('overview')}
                              >
                                View in Overview
                              </button>
                            </div>

                            <div className="surface-body">
                              {simResult.evaluation.piiDetected ? (
                                <div
                                  className="scan-result-pii-alert"
                                  style={{ maxWidth: 'none' }}
                                >
                                  <div className="sb-pii-alert-head">
                                    <ShieldAlertIcon size={15} />
                                    <span>
                                      Sensitive data detected (
                                      {simResult.evaluation.piiSeverity.toUpperCase()})
                                    </span>
                                  </div>
                                  <div
                                    style={{
                                      display: 'flex',
                                      gap: 6,
                                      flexWrap: 'wrap',
                                      marginTop: 8,
                                    }}
                                  >
                                    {simResult.evaluation.piiResults
                                      .filter((p) => p.flagged)
                                      .map((p) => (
                                        <span key={p.category} className="badge badge-danger num">
                                          {p.label} · {Math.round(p.probability * 100)}%
                                        </span>
                                      ))}
                                  </div>
                                </div>
                              ) : (
                                <div className="scan-result-pii-clean">
                                  <ShieldCheckIcon size={15} />
                                  <span>
                                    No exposed PII or secrets detected · Processed in ephemeral
                                    memory
                                  </span>
                                </div>
                              )}

                              {simResult.evaluation.piiResults.length > 0 && (
                                <div className="pii-only-grid">
                                  {simResult.evaluation.piiResults.map((p) => (
                                    <div key={p.category} className="pii-only-row">
                                      <span style={{ fontWeight: 500 }}>{p.label}</span>
                                      {p.flagged ? (
                                        <span className="badge badge-danger num">
                                          Flagged · {Math.round(p.probability * 100)}%
                                        </span>
                                      ) : (
                                        <span className="badge badge-neutral">Clear</span>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          </section>
                        );
                      }

                      return (
                        <section className="surface" aria-live="polite">
                          <div className="surface-head">
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 10,
                                flexWrap: 'wrap',
                              }}
                            >
                              <h2 className="surface-title">Scan result</h2>
                              <span
                                className={`badge ${
                                  simResult.evaluation.hasCriticalFail
                                    ? 'badge-danger'
                                    : simResult.evaluation.passed
                                      ? 'badge-pass'
                                      : 'badge-warn'
                                }`}
                              >
                                {simResult.evaluation.hasCriticalFail
                                  ? 'Critical fail'
                                  : simResult.evaluation.passed
                                    ? 'Pass'
                                    : 'Needs coaching'}
                              </span>
                              <span className="field-hint num">
                                {formatEvaluatedLabel(simResult.evaluation.evaluatedAt)} ·{' '}
                                {simResult.evaluation.attachmentCount} attachment
                                {simResult.evaluation.attachmentCount === 1 ? '' : 's'}
                              </span>
                            </div>
                            <button
                              type="button"
                              className="btn-link"
                              style={{ fontSize: 12.5 }}
                              onClick={() => onTabChange('overview')}
                            >
                              View in Overview
                            </button>
                          </div>

                          <div className="surface-body">
                            <div className="scan-result-top">
                              <div>
                                <div className="sb-score-figure num">
                                  <span className="sb-score-num">
                                    {simResult.evaluation.overallScore}
                                  </span>
                                  <span className="sb-score-denom">/100</span>
                                </div>
                                <div className="sb-rubric-name">
                                  {simResult.evaluation.rubricName}
                                </div>
                              </div>

                              {simResult.evaluation.piiDetected ? (
                                <div className="scan-result-pii-alert">
                                  <div className="sb-pii-alert-head">
                                    <ShieldAlertIcon size={15} />
                                    <span>
                                      Sensitive data detected ({simResult.evaluation.piiSeverity})
                                    </span>
                                  </div>
                                  <div
                                    style={{
                                      display: 'flex',
                                      gap: 6,
                                      flexWrap: 'wrap',
                                      marginTop: 6,
                                    }}
                                  >
                                    {simResult.evaluation.piiResults
                                      .filter((p) => p.flagged)
                                      .map((p) => (
                                        <span key={p.category} className="badge badge-danger num">
                                          {p.label} · {Math.round(p.probability * 100)}%
                                        </span>
                                      ))}
                                  </div>
                                </div>
                              ) : (
                                <div className="scan-result-pii-clean">
                                  <ShieldCheckIcon size={15} />
                                  <span>No PII detected · In-memory scan</span>
                                </div>
                              )}
                            </div>

                            <div className="scan-result-criteria">
                              {simResult.evaluation.criteriaResults.map((c) => (
                                <div key={c.criterionId} className="scan-result-crit-row">
                                  <span className="sb-criterion-left">
                                    <span
                                      className="sb-dot"
                                      style={{
                                        background: c.criticalFailed
                                          ? 'var(--zd-danger-bg)'
                                          : c.passed
                                            ? 'var(--zd-success-bg)'
                                            : 'var(--zd-warning-bg)',
                                      }}
                                    />
                                    <span style={{ fontSize: 13, fontWeight: 500 }}>{c.label}</span>
                                  </span>
                                  <span
                                    className="num"
                                    style={{
                                      fontSize: 12.5,
                                      fontWeight: 600,
                                      color: c.criticalFailed
                                        ? 'var(--zd-danger-fg)'
                                        : c.passed
                                          ? 'var(--zd-success-fg)'
                                          : 'var(--zd-warning-fg)',
                                    }}
                                  >
                                    {c.kind === 'score'
                                      ? `${c.rawValue.toFixed(1)}/${c.maxValue}`
                                      : c.passed
                                        ? 'Pass'
                                        : 'Fail'}
                                  </span>
                                </div>
                              ))}
                            </div>
                          </div>
                        </section>
                      );
                    })()}
                </>
              )}

              {/* ===================== TAB 4: BILLING ===================== */}
              {isAdmin && effectiveTab === 'billing' && billing && (
                <>
                  <div className="page-head">
                    <h1 className="page-title">Billing</h1>
                  </div>

                  {!canManageBilling && (
                    <div className="readonly-notice" role="status">
                      <LockIcon size={14} />
                      <span>
                        Read-only view · Workspace connection and subscription billing are managed
                        by Zendesk admins.
                      </span>
                    </div>
                  )}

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

                      {canManageBilling && (
                        <a
                          className={`btn ${
                            overview.tenant.oauthConnected
                              ? 'btn-secondary btn-sm'
                              : 'btn-primary btn-sm'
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
                      )}
                    </div>
                  </section>

                  {/* Flat-Rate Plans */}
                  {(() => {
                    const effectiveScheduledCancelAt =
                      billing.scheduledCancelAt ?? overview.tenant.scheduledCancelAt ?? null;
                    const scheduledCancelLabel = formatCalendarDate(effectiveScheduledCancelAt);
                    const hasActivePaidSub =
                      billing.currentTier !== 'free' && billing.hasPortalAccess;

                    return (
                      <section className="surface">
                        <div className="surface-head">
                          <div>
                            <h2 className="surface-title">
                              <span>Plans</span>
                              <InfoTooltip
                                label="Billing & plan switching info"
                                text="Plan changes, invoices, payment methods, and cancellations are managed in the billing portal so you never get billed twice."
                              />
                            </h2>
                            <div
                              style={{ fontSize: 12.5, color: 'var(--zd-fg-subtle)', marginTop: 2 }}
                            >
                              {hasActivePaidSub
                                ? 'Plan switches and cancellations open in your billing portal to prevent duplicate subscriptions.'
                                : 'Unlimited agents · Billed via Paddle (Merchant of Record)'}
                            </div>
                          </div>

                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 10,
                              flexWrap: 'wrap',
                            }}
                          >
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

                            {canManageBilling && billing.hasPortalAccess && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                disabled={openingPortal}
                                onClick={() => void openCustomerPortal()}
                              >
                                {openingPortal ? 'Opening…' : 'Manage subscription'}
                                <ExternalIcon size={12} />
                              </button>
                            )}
                          </div>
                        </div>

                        {scheduledCancelLabel && billing.currentTier !== 'free' && (
                          <div className="billing-cancel-banner" role="status">
                            <div className="billing-cancel-copy">
                              <span className="badge badge-warn">Cancels {scheduledCancelLabel}</span>
                              <span>
                                Your{' '}
                                <strong>{billing.plans[billing.currentTier].name}</strong> plan stays
                                active through{' '}
                                <strong className="num">{scheduledCancelLabel}</strong> and will not
                                auto-renew.
                              </span>
                            </div>
                            {canManageBilling && billing.hasPortalAccess && (
                              <button
                                type="button"
                                className="btn-link"
                                style={{ fontSize: 12.5 }}
                                disabled={openingPortal}
                                onClick={() =>
                                  void openCustomerPortal(
                                    'Opening billing portal to review or resume your subscription…',
                                  )
                                }
                              >
                                Resume or manage
                                <ExternalIcon size={11} />
                              </button>
                            )}
                          </div>
                        )}

                        <div className="surface-body">
                          <div className="pricing-grid">
                            {(['free', 'starter', 'growth', 'scale'] as PlanTier[]).map((tier) => {
                              const p = billing.plans[tier];
                              const isCurrent = billing.currentTier === tier;
                              const isUpgrade = TIER_RANK[tier] > TIER_RANK[billing.currentTier];
                              const displayPrice = annualBilling
                                ? p.annualMonthlyUsd
                                : p.monthlyUsd;
                              const annualTotal = p.annualMonthlyUsd * 12;

                              let actionLabel = `Upgrade to ${p.name}`;
                              let actionDisabled = false;
                              let actionCls = 'btn-secondary';
                              let actionHandler: (() => void) | undefined;

                              if (isCurrent) {
                                actionLabel = 'Current plan';
                                actionDisabled = true;
                              } else if (!canManageBilling) {
                                actionLabel = 'Admin only';
                                actionDisabled = true;
                              } else if (hasActivePaidSub) {
                                if (tier === 'free') {
                                  actionLabel = 'Downgrade to Free';
                                  actionDisabled = openingPortal;
                                  actionHandler = () =>
                                    void openCustomerPortal(
                                      'Opening billing portal to cancel or downgrade to Free…',
                                    );
                                } else {
                                  actionLabel = isUpgrade
                                    ? `Upgrade to ${p.name}`
                                    : `Downgrade to ${p.name}`;
                                  actionCls =
                                    isUpgrade && tier === 'growth'
                                      ? 'btn-primary'
                                      : 'btn-secondary';
                                  actionDisabled = openingPortal;
                                  actionHandler = () =>
                                    void openCustomerPortal(
                                      `Opening billing portal to switch to ${p.name}…`,
                                    );
                                }
                              } else if (tier === 'free') {
                                actionLabel = 'Included';
                                actionDisabled = true;
                              } else {
                                actionLabel = `Upgrade to ${p.name}`;
                                actionCls = tier === 'growth' ? 'btn-primary' : 'btn-secondary';
                                actionHandler = () => openPaddleCheckout(tier);
                              }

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
                                      flexWrap: 'wrap',
                                    }}
                                  >
                                    <strong style={{ fontSize: 15 }}>{p.name}</strong>
                                    {isCurrent ? (
                                      scheduledCancelLabel ? (
                                        <span className="badge badge-warn">
                                          Cancels {scheduledCancelLabel}
                                        </span>
                                      ) : (
                                        <span className="badge badge-pass">Current</span>
                                      )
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

                                  <button
                                    type="button"
                                    className={`btn ${actionCls}`}
                                    disabled={actionDisabled}
                                    onClick={actionHandler}
                                  >
                                    {actionLabel}
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </section>
                    );
                  })()}

                  <div className="privacy-footnote">
                    <LockIcon size={14} />
                    <span>
                      Zero ticket content stored. Conversations and attachments are evaluated in
                      ephemeral memory and never used for AI training.{' '}
                      <a
                        className="btn-link"
                        href="https://luflow.dev/rubriccheck/privacy"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Privacy
                      </a>
                      {' · '}
                      <a
                        className="btn-link"
                        href="https://luflow.dev/rubriccheck/terms"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Terms
                      </a>
                      {' · '}
                      <a
                        className="btn-link"
                        href="https://luflow.dev/rubriccheck/support"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Support
                      </a>
                      {' · '}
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
