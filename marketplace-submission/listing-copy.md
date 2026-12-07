# RubricCheck QA — Zendesk Marketplace Listing Copy (Copy-Paste Ready)

> All copy below follows Lu Flow's B2B product standards: 100% English, exact 1:1 pricing and limits from production, canonical `luflow.dev/rubriccheck/*` URLs, `support@luflow.dev` support contact, zero internal stack or model disclosure, and verified 0-error / 0-warning Zendesk live ZAT validation.

---

## 1. Core App Identity & Links

- **App Name:** `RubricCheck QA`
- **Author / Developer Name:** `Lu Flow`
- **Partner Organization ID:** `8639`
- **Author URL / Website:** `https://luflow.dev`
- **Product Landing Page:** `https://luflow.dev/rubriccheck/`
- **Pricing URL:** `https://luflow.dev/rubriccheck/pricing`
- **Terms & Conditions URL (`termsConditionsURL`):** `https://luflow.dev/rubriccheck/terms`
- **Privacy Policy URL:** `https://luflow.dev/rubriccheck/privacy`
- **Support / Documentation URL:** `https://luflow.dev/rubriccheck/support`
- **Support Email:** `support@luflow.dev`
- **Selected Portal Categories:** `WEM`, `Security, Risk and Compliance`
- **Search Tags / Keywords:** `qa, quality assurance, rubric, pii, redaction, compliance, screenshot, pdf, audit, coaching`
- **Pricing Model:** `Free to install` + `Additional fees` (`https://luflow.dev/rubriccheck/pricing` — billed externally via Paddle, Merchant of Record; flat per-account plans with unlimited agents)
- **Global OAuth Client Identifier:** `zdg-rubriccheck-qa` (Portal ID `3202`, approved & globalized; scopes: `tickets:read`, `tickets:write`, `webhooks:read`, `webhooks:write`)

---

## 2. Short Description (72 / 80 characters max)

```text
Automated ticket QA scoring and screenshot/PDF PII guardrail for Zendesk
```

---

## 3. Long Description (Markdown — 1:1 Synced with `zaf-app/translations/en.json`)

```markdown
Built by **Lu Flow**, **RubricCheck QA** brings flat-rate automated quality assurance and real-time screenshot/PDF PII protection directly into Zendesk Support — designed for support teams of 5–40+ agents without per-agent seat taxes.

**Key Capabilities**

- **Flat-Rate Pricing, Unlimited Agents:** Every plan includes unlimited Zendesk agents, starting with a Free tier (up to 100 tickets/month).
- **Multimodal Screenshot & PDF PII Guardrail:** Automatically inspects attached images, screenshots, and multi-page PDFs (PNG, JPG, WebP, PDF up to 12 MB) for exposed payment cards, government IDs/passports, SSNs/national tax IDs, API tokens, bank IBANs, and exposed login credentials — with 1-click redaction via Zendesk's native Attachment Redaction API.
- **Opt-In Auto-Redact Safety Lock (Growth & Scale):** Strictly off by default; requires explicit Zendesk Admin confirmation and >=95% dual probability & confidence before permanently replacing flagged attachments with `redacted.txt`.
- **Custom Weighted QA Rubrics:** Combine 0–4 scale criteria with strict Yes/No compliance checks, Critical Fail overrides, SaaS/E-Commerce/Fintech templates, exclusion tags (0 quota), and automatic mutually exclusive ticket tags (`rc_qa_pass`, `rc_qa_review`, `rc_pii_exposed`, `rc_pii_redacted`).
- **Native Zendesk Workspace Integration:** Ticket Sidebar + full-screen Nav Bar Dashboard with automatic Zendesk Light and Dark Mode syncing, Admin/Agent role-based access control, CSV export (Growth/Scale), and Multi-Brand & Group routing (Scale).

**Plans & Quotas (Unlimited Agents)**

- **Free ($0/mo):** 100 tickets/month, 1 custom rubric, PII flagging + 1-click redaction.
- **Starter ($79/mo or $69/mo billed annually):** 1,500 tickets/month, 3 custom rubrics, PII flagging + 1-click redaction.
- **Growth ($149/mo or $129/mo billed annually):** 5,000 tickets/month, unlimited rubrics, opt-in Auto-Redact, CSV export.
- **Scale ($299/mo or $249/mo billed annually):** 15,000 tickets/month, unlimited rubrics, opt-in Auto-Redact, CSV export, Multi-Brand & Group routing.

**Data Disclosure & Privacy**

- **Data Accessed:** Using minimal Zendesk Global OAuth 2.0 scopes (`tickets:read`, `tickets:write`, `webhooks:read`, `webhooks:write`), RubricCheck QA transiently reads ticket conversation transcripts and supported attachments (PNG, JPG, WebP, PDF) solely to compute QA rubric scores, detect exposed PII, apply configured tags/internal notes, and perform admin-approved or agent-triggered attachment redaction.
- **Zero Ticket Content Storage:** Transcripts and attachment files are processed strictly in volatile server memory and discarded immediately after evaluation. RubricCheck QA never stores ticket subjects, message bodies, attachment bytes, attachment URLs, or customer/assignee names, and customer data is never used for AI model training.
- **Metadata Stored:** Only Zendesk subdomain, encrypted OAuth tokens (AES-256-GCM), rubric definitions, billing plan/quota status, numeric evaluation scores and pass/fail flags tied to numeric ticket/assignee IDs, SHA-256 deduplication hashes, and PII redaction audit metadata are retained.
- **Policies & Support:** Review our full [Privacy Policy](https://luflow.dev/rubriccheck/privacy), [Terms of Service](https://luflow.dev/rubriccheck/terms), and [Support Documentation](https://luflow.dev/rubriccheck/support), or contact [support@luflow.dev](mailto:support@luflow.dev).
```

---

## 4. Installation Instructions (Copy-Paste Ready)

```markdown
1. Install RubricCheck QA from the Zendesk Marketplace.
2. Open the RubricCheck QA shield icon in your Zendesk left navigation bar.
3. Go to **Billing** and click **Connect** to authorize minimal granular Zendesk OAuth 2.0 permissions (`tickets:read`, `tickets:write`, `webhooks:read`, `webhooks:write`). Automatic solve and attachment event webhooks are configured automatically.
4. Customize your default QA rubric and PII Guardrail rules in the **Rubrics** tab — every new attachment and solved ticket is now protected automatically.
```

---

## 5. Screenshot Captions (for Marketplace Gallery)

1. **`screenshot-0.png` (`01-overview-light.png` — 1024x768):** *Workspace QA Overview — Track average quality score, pass rate, monthly ticket quota, and open PII alerts with zero ticket content storage.*
2. **`screenshot-1.png` (`02-rubrics-pii-guardrail.png` — 1024x768):** *Custom Rubric Builder & PII Guardrail — Configure weighted 0–4 and Yes/No critical compliance criteria, templates, and 6-category multimodal PII rules.*
3. **`screenshot-2.png` (`05-dark-mode-overview.png` — 1024x768):** *Native Zendesk Dark Mode — Automatically follows your Zendesk workspace theme with high-contrast enterprise legibility.*
4. *Optional extra (`06-ticket-sidebar-light.png`):* *Ticket Sidebar — Instant per-ticket QA breakdown, criterion pass/fail indicators, in-memory PII status, and 1-click attachment redaction.*
5. *Optional extra (`04-manual-scan.png`):* *On-Demand Manual Scan — Drag and drop screenshots or PDFs for immediate ephemeral PII inspection or paste transcripts for rubric testing.*

---

## 6. Private Reviewer Notes (Filled in Step 2 of Zendesk Partner Portal)

```text
Thank you for reviewing RubricCheck QA by Lu Flow!

Testing notes for the Marketplace review team:
- Authentication: Uses approved Global OAuth client `zdg-rubriccheck-qa` (Request #52967, globalized Dec 7, 2026) with minimal scopes (`tickets:read`, `tickets:write`, `webhooks:read`, `webhooks:write`), strict 63-char RFC subdomain validation prior to OAuth redirect, automatic OAuth `refresh_token` rotation, and required `X-Zendesk-Marketplace-*` API request headers (`Name: RubricCheck QA`, `Organization-Id: 8639`, `App-Id`).
- Embedded App Security: Uses ZAF v2 `signedUrls: true` with RS256 public-key JWT verification, role-based access control (only Zendesk Admins can edit rubrics or manage billing), and strict `CSP frame-ancestors 'self' https://*.zendesk.com`.
- How to test in ~2 minutes:
  1. Install the app, open the RubricCheck QA Nav Bar icon, and connect via OAuth in the Billing tab (Free tier includes 100 tickets/month with no credit card required).
  2. Open the Manual Scan tab, click "Load sample", or upload any test screenshot/PDF to see ephemeral attachment PII scanning and weighted rubric scoring live.
  3. Solve a test ticket (or attach a test image to a ticket comment) to observe automatic webhook evaluation, Ticket Sidebar score breakdown, mutually exclusive ticket tags (`rc_qa_pass` / `rc_qa_review`, `rc_pii_exposed` / `rc_pii_redacted`), and 1-click native attachment redaction.
- Support contact for reviewers: support@luflow.dev
```
