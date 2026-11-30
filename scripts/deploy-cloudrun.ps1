param(
  [Parameter(Mandatory=$true)][string]$ProjectId,
  [string]$Region = "us-central1",
  [string]$ServiceName = "rubriccheck-qa",
  [string]$FirestoreDatabaseId = "rubriccheck-prod"
)

$ErrorActionPreference = "Stop"

Write-Host "Deploying $ServiceName to Google Cloud Run ($ProjectId / $Region / Firestore=$FirestoreDatabaseId)..."
gcloud run deploy $ServiceName `
  --project=$ProjectId `
  --region=$Region `
  --source=. `
  --allow-unauthenticated `
  --memory=512Mi `
  --cpu=1 `
  --min-instances=0 `
  --max-instances=10 `
  --update-env-vars="NODE_ENV=production,DB_DRIVER=firestore,GCP_PROJECT_ID=$ProjectId,FIRESTORE_DATABASE_ID=$FirestoreDatabaseId,PADDLE_ENV=sandbox,GEMINI_DECISION_MODEL=gemini-decision-1,GEMINI_FALLBACK_MODEL=gemini-3.5-flash-lite,MAX_DAILY_FALLBACK_CALLS=200,ALERT_EMAIL=muziclulu@gmail.com,ZENDESK_DEV_MODE=false" `
  --quiet

Write-Host "Deployment complete. Ensure secrets (GEMINI_API_KEY, ENCRYPTION_KEY, SESSION_SECRET, ZENDESK_OAUTH_CLIENT_SECRET, PADDLE_API_KEY, PADDLE_WEBHOOK_SECRET) are set."
