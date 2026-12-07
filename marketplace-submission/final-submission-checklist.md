# RubricCheck QA — Final Zendesk Marketplace Submission Checklist

> **Stop Gate:** Everything technical is deployed, verified live, and packaged. Do NOT click Submit/Publish until you review the items below and are ready.

---

## 1. Ready-to-Upload Package & Assets

- **Production ZAF ZIP (upload this file):**
  - `marketplace-submission/rubriccheck-qa-1.0.0.zip` *(identical copy at `zaf-app/tmp/rubriccheck-qa-1.0.0.zip`, 212 KB, POSIX `/` paths, 67/67 spec checks passed, Zendesk live ZAT validated with **0 errors, 0 warnings**)*
  - Contains ONLY clean production files: `manifest.json` (`signedUrls: true`, live Cloud Run URLs, canonical `https://luflow.dev/rubriccheck/terms`), `translations/en.json` (72-char short description), `assets/logo.png` (320x320), `assets/logo-small.png` (128x128), `assets/icon_nav_bar.svg`, `assets/screenshot-0.png`, `assets/screenshot-1.png`, `assets/screenshot-2.png`.
- **Icons (`marketplace-submission/icons/`):** `logo.png` (320x320), `logo-small.png` (128x128), `icon_nav_bar.svg`
- **Screenshots (`marketplace-submission/screenshots/`):**
  - Required 3 bundled in ZIP (`1024x768`, 100% English, 0 personal info): `01-overview-light.png`, `02-rubrics-pii-guardrail.png`, `05-dark-mode-overview.png`
  - Additional gallery options: `03-billing-plans.png`, `04-manual-scan.png`, `06-ticket-sidebar-light.png`
- **Copy-Paste Listing Text:** `marketplace-submission/listing-copy.md`

---

## 2. Optional Pre-Upload `zcli` Check (30 seconds, interactive login)

If you want Zendesk's server-side validator output locally before uploading in the portal:
```powershell
npx @zendesk/zcli login -i
# Subdomain: d3v-luflow  |  Use your Zendesk admin email + API token
npx @zendesk/zcli apps:validate zaf-app
```
*(Note: The Zendesk Partner Portal also runs the exact same validator automatically when you upload `rubriccheck-qa-1.0.0.zip`.)*

---

## 3. Exact Final Clicks in Zendesk Partner Portal

1. **Sign in to Zendesk Partner / Marketplace Portal:**
   - Open `https://apps.zendesk.com/` (or Zendesk Developer Portal -> **Marketplace Apps** -> **New App Submission**).
2. **Upload App Package:**
   - Upload `marketplace-submission/rubriccheck-qa-1.0.0.zip`.
   - Confirm the portal reads `RubricCheck QA`, version `1.0.0`, `signedUrls: true`, author `Lu Flow` (`support@luflow.dev`), and `termsConditionsURL: https://luflow.dev/rubriccheck/terms`.
3. **Fill Listing Details (copy-paste 1:1 from `marketplace-submission/listing-copy.md`):**
   - **Short Description** (72 chars), **Long Description**, **Installation Instructions**.
   - **Categories & Tags:** Productivity / Reporting & Analytics / Security & Compliance.
   - **Links:**
     - Homepage / App URL: `https://luflow.dev/rubriccheck/`
     - Pricing URL: `https://luflow.dev/rubriccheck/pricing`
     - Terms URL: `https://luflow.dev/rubriccheck/terms`
     - Privacy Policy URL: `https://luflow.dev/rubriccheck/privacy`
     - Support URL: `https://luflow.dev/rubriccheck/support`
     - Support Email: `support@luflow.dev`
4. **Verify Visual Assets:**
   - Confirm `logo.png` (320x320), `logo-small.png` (128x128), and the 3 bundled `1024x768` screenshots display cleanly without cropping.
   - *(Optional)* Add a short YouTube walkthrough link if you decide to record one later (not mandatory for initial review).
5. **Confirm OAuth & Billing Disclosures:**
   - Select **Global OAuth** (`zdg-rubriccheck-qa`, approved `#52967`).
   - Select **Freemium / Paid externally** (Free tier included + external billing via Paddle at `https://pay.luflow.dev/checkout/rubriccheck`).
   - Paste the **Private Reviewer Notes** section from `listing-copy.md` into the Reviewer Instructions box.
6. **Post-Submit Public App ID Sync (10 seconds):**
   - Zendesk Partner Portal (`/apps/new`) assigns the new public Marketplace `app_id` only **after** clicking `Submit`.
   - Cloud Run (`rubriccheck-qa-00024-22b`, `v25`) already supports comma-separated multi-`ZENDESK_APP_ID` RS256 verification and sends all 3 mandatory `X-Zendesk-Marketplace-*` headers (`Name: RubricCheck QA`, `Organization-Id: 8639`, `App-Id: <primary>`).
   - Immediately after clicking `Submit`, run (or share the new `app_id` with the agent):
     `gcloud run services update rubriccheck-qa --region=us-central1 --project=sheetproof-prod-2611 --update-env-vars="ZENDESK_APP_ID=<NEW_PUBLIC_APP_ID>,1320392"`
7. **Final Review & Click Submit** in the open Partner Portal tab (`https://apps.zendesk.com/apps/new` Step 5) when ready.
