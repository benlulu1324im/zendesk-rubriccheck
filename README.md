# RubricCheck QA by Lu Flow — Zendesk Marketplace App

Flat-rate SMB Automated QA & Multimodal Screenshot/PDF PII Guardrail for Zendesk Support (5–40+ agents), built by **Lu Flow** (`support@luflow.dev`), powered by **Google Gemini Decisions API (`gemini-decision-1`)**, **Google Cloud Firestore (`rubriccheck-prod`)**, and **Paddle Billing**.

## Architecture

- **`packages/shared`**: Zod v4 schemas, `gemini-decision-1` question builder (`noul`, `score`, `choice`), weighted scoring math, Multi-Brand/Group routing schemas, and 3 B2B rubric templates.
- **`backend`**: Node 24 + Hono TypeScript API on **Google Cloud Run** + **Google Cloud Firestore (`rubriccheck-prod`)** (with SQLite for local dev/CI). Includes:
  - Zendesk Global OAuth 2.0 + rotating Refresh Token manager (AES-256-GCM encrypted at rest in Firestore)
  - ZAF `signedUrls` RS256 JWT verification (`ZENDESK_DEV_MODE=false` in production)
  - Zendesk Event Webhooks (`ticket.attachment_linked_to_comment`, `ticket.status_changed` to `solved/closed`, `ticket.attachment_redacted_from_comment`) with HMAC-SHA256 verification, exclusion tags, and SHA-256 content-fingerprint caching
  - Zero Ticket Content Storage (RAM-only attachment processing; no `ticket_subject`, `assignee_name`, or `attachment_url` stored in Firestore)
  - Emergency fallback (`gemini-3.5-flash-lite`, `store: false`) with daily call cap (`MAX_DAILY_FALLBACK_CALLS=200`), 35,000-char text cap, and 1-hour throttled alert to `support@luflow.dev`
  - Per-IP & per-tenant Rate Limiting (`429` + `Retry-After`)
  - Paddle Billing webhook sync & Customer Portal integration (shared-account isolated)
- **`frontend`**: React + Vite + TypeScript UI serving both ZAF `ticket_sidebar` (320px tray) and `nav_bar` (full QA & PII Dashboard, Rubric Builder, Multimodal Tester, Billing).
- **`zaf-app`**: Zendesk Apps Framework v2 submission package (`manifest.json`, `translations/en.json`, icons & screenshots) validated via `zcli`.
- **`docs`**: Static GitHub Pages site (Landing + Savings Calculator, Pricing, AI Privacy Policy, Terms of Service, Support).

## Local Development

```bash
npm install
npm run build
npm test
npm run dev:backend   # http://localhost:8787
npm run dev:frontend  # http://localhost:5173
```

## ZCLI Validation & Packaging

```bash
npm run zaf:validate
npm run zaf:package
```

## Deploy to Google Cloud Run

```powershell
./scripts/deploy-cloudrun.ps1 -ProjectId "<YOUR_GCP_PROJECT_ID>"
```
