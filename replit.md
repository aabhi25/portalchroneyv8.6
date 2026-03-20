# AI Chroney — AI Workspace Platform

## Overview

AI Chroney is a full-stack AI-powered customer engagement platform built for jewelry businesses. It provides an AI chatbot widget that can be embedded on e-commerce sites, with features including multi-channel support (WhatsApp, Instagram, Facebook), visual product search, customer journey management, and CRM integration.

## Architecture

- **Frontend**: React 18 + Vite, TypeScript, TailwindCSS, Radix UI, Wouter (client-side routing)
- **Backend**: Node.js + Express, TypeScript (tsx for development)
- **Database**: PostgreSQL (Neon serverless) with Drizzle ORM + pgvector extension
- **AI**: OpenAI (chat, embeddings), Google Gemini
- **Storage**: Cloudflare R2 / AWS S3 compatible

The frontend and backend are served together on port 5000. In development, Express serves the Vite dev server middleware.

## Project Structure

```
client/         React frontend
  src/
    App.tsx     Main app with routing
    pages/      Page components
    components/ Reusable UI components
    hooks/      Custom React hooks
    lib/        Utilities
server/         Express backend
  index.ts      App entrypoint
  routes.ts     Route registration
  routes/       Route handlers
  services/     Business logic services
  db.ts         Database connection (Neon + Drizzle)
  init.ts       Database initialization (default admin)
  storage.ts    Data access layer
shared/
  schema.ts     Drizzle schema (shared between client and server)
  dto/          Data transfer objects
public/         Static assets (widget scripts, avatars)
```

## Development

```bash
npm run dev       # Start development server (port 5000)
npm run build     # Production build
npm run db:push   # Push schema changes to database
```

## Environment Variables

- `DATABASE_URL` — PostgreSQL connection string (Neon serverless)
- `ENCRYPTION_KEY` — 32+ char key for encrypting third-party API credentials
- `COOKIE_SECRET` — (optional in dev) Secret for cookie signing
- Various third-party keys: `OPENAI_API_KEY`, `WHATSAPP_*`, `SHOPIFY_*`, etc.

## Default Credentials

On first startup, a default superadmin account is created:
- Username: `admin`
- Password: (check startup logs or set `SUPERADMIN_USERNAME`/`SUPERADMIN_PASSWORD` env vars)

## Background Workers

- **Shopify Sync Scheduler** — Periodically syncs products from Shopify (every 5 min check)
- **LeadSquared Retry Worker** — Retries failed CRM syncs up to 3 times with exponential backoff (1 min, 5 min, 15 min). Runs every 2 minutes. Leads that fail all 3 attempts are marked as `permanently_failed`.
- **Backup Scheduler** — Daily database backup at 4:00 AM IST (`server/services/backupScheduler.ts`)

## Configurable Document Types

Per-business configurable document type system for WhatsApp flow document extraction.

- **Schema**: `document_types` and `document_type_prompt_history` tables in `shared/schema.ts`
- **Service**: `server/services/documentTypeService.ts` — CRUD, caching (5-min TTL), auto-seeding defaults (Aadhaar, PAN, Bank Statement, Driving License)
- **API**: `/api/whatsapp/document-types` — GET, POST, PUT/:id, DELETE/:id, GET/:id/history
- **Admin UI**: Document Type Editor at `/admin/document-type-editor` — manage doc types, extraction fields (with per-field format regex/description via shield icon), AI prompts, duplicate detection, lead field mappings
- **Runtime**: `documentIdentificationService.ts` builds AI prompts dynamically from DB-configured doc types per business; per-field format validation runs at extraction time
- **Lead Field Mapping**: `leadFieldMappings: { extractionFieldKey, leadFieldKey }[]` on each document type — config-driven auto-fill of lead fields from extracted data (replaces hardcoded PAN/Aadhaar logic). System defaults ship with PAN→customer_name/pan/date_of_birth and Aadhaar→aadhaar/permanent_address mappings
- **Data model**: `ExtractionField: { key, label, required, formatRegex?, formatDescription? }`; `ValidationRules: { duplicateCheck?, duplicateField? }`; `LeadFieldMapping: { extractionFieldKey, leadFieldKey }` (format rules are per-field, not document-level)
- **Flow Builder**: Upload step in WhatsApp flow builder dynamically loads configured doc types instead of hardcoded list
- **Document Extraction Confirmation**: When enabled, extracted fields are shown to users via WhatsApp buttons (Confirm/Update) before auto-filling lead data. Configurable per-business (`doc_confirmation_enabled`, `doc_confirmation_mode`, `doc_confirmation_header`, `doc_confirmation_footer` on `whatsapp_settings`) and per-document-type (`confirmation_required`: `null`=inherit, `always`, `never` on `document_types`). State machine in `whatsappFlowService.ts` handles awaiting_action→selecting_field→entering_value flow. Auto-confirms pending state when new upload arrives. Recovery guard skips sessions with active confirmation state.

## Custom CRM Integration (Caprion / Per-Store Auth)

Full CRM sync engine supporting per-store authentication (e.g., Caprion financial services).

- **Schema**: `crm_store_credentials` table — stores dealer_name, store_name, sid, encrypted secret per business account
- **Auth Types**: `checksum_caprion` (per-store HMAC: ksort→join `||`→append secret→HMAC-SHA256), `checksum_hmac` (standard), `api_key`, `bearer`, `none`
- **Store-aware sync**: On sync, looks up store credential by matching `store_name` from lead's extracted data (case-insensitive, trimmed). Uses per-store secret for checksum generation.
- **Document upload**: After successful CreateLead, automatically uploads collected documents (PAN, Aadhaar, Bank Statement) to CRM's UploadDocument endpoint
- **Auto-sync**: When enabled (`autoSyncEnabled` on CRM settings), triggers CRM sync automatically on WhatsApp flow completion via `completeSession()`
- **Webhook**: `POST /api/webhooks/crm/status` — receives loan status updates, verifies checksum, updates lead's extracted data with `_crmLoanStatus`, `_crmUrn`, etc.
- **Store Credentials UI**: At `/custom-crm-settings` → Store Credentials section. Add/edit/delete/toggle stores, bulk import from CSV
- **Field mapping source type `store`**: Maps CRM fields to store credential properties (store.sid, store.storeName, store.dealerName, store.storeId)
- **Service**: `server/services/customCrmService.ts` — `syncLead()`, `syncLeadWithDocuments()`, `uploadDocumentsToCaprion()`, `generateCaprionChecksum()`, `verifyCaprionWebhookChecksum()`

## Deployment

- Target: VM (requires persistent WebSocket connections and background job scheduler)
- Build: `npm run build`
- Run: `node dist/index.js`
