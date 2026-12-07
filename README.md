# The-BH — Boarding House Rent Book

Cloudflare Workers + Hono + Neon PostgreSQL rent tracker, tenant portal, deposit ledger, SMS reminder scheduler, and Zambia Revenue Authority (ZRA) rental tax & Smart Invoice helper built for boarding houses in Zambia (`ZMW`, `Africa/Lusaka`).

## Key features

- **Room & tenant management** — Bed-capacity locking on tenant onboarding, mid-month due-date protection (`GREATEST(due_day, move_in_date)`), AES-256-GCM encrypted PII (names, phones, SMS text, suggestions), HMAC-SHA256 phone lookup, and PII anonymization on move-out while preserving financial history.
- **Invoices, credit notes & balance reconciliation** — Monthly rent generation with automatic sequential invoices, manual draft invoices & credit notes (with draft deletion before issuance), FIFO payment & deposit-forfeiture allocation guarded by per-tenant advisory locks, and a unified `tenant_rent_obligations` view across admin balances, receipts, and the tenant portal.
- **Payments & receipts** — MTN MoMo, Airtel Money, and Cash logging with `Idempotency-Key` deduplication, atomic reversals (blocked for fiscalized receipts and deposits already refunded/forfeited), WhatsApp/copy/print receipts, and QR rendering for fiscalized documents.
- **Security deposit ledger** — Tracks expected deposit, net deposits paid, refundable held balance, refunds, damage forfeitures, and rent forfeitures capped against both effective-date and current unpaid rent.
- **ZRA rental tax & Smart Invoice** — Versioned progressive tax bands in `schema.sql`, monthly return summaries, CSV/JSON exports (with spreadsheet formula neutralization), optional VSDC Smart Invoice fiscalization (`mock`, `sandbox`, `production`), and scheduled filing reminders on the 1st, 10th, and 13th with retry support.
- **Tenant portal (`/tenant`)** — Phone + 6-digit PIN sign-in with brute-force lockout, revocable `session_version` tokens (invalidated on PIN reset or move-out), balance overview, payment history, receipts, and suggestions.
- **Automated SMS reminders** — Africa's Talking integration (`mock`, `sandbox`, `live`) with editable templates and DB-enforced atomic deduplication.

## Quick start

Prerequisites: Node.js `>= 20` and a [Neon](https://neon.tech) PostgreSQL database.

```bash
npm ci
npm run setup-secrets   # creates .dev.vars (mode 0600, min 12-char admin password)
npm run migrate         # applies schema.sql inside a single transaction
npm run dev             # runs local Cloudflare Worker + static assets
```

To populate a **non-production** empty database with 5 demo rooms and 10 sample tenants:

```bash
npm run seed
# Wipe and re-seed demo data (blocked when NODE_ENV=production or ALLOW_DB_RESET=false):
npm run seed -- --reset
```

> `npm run seed` never overwrites PINs on existing tenants. Set `DEMO_TENANT_PIN` in `.dev.vars` to customize the demo PIN for fresh seeds.

## Environment variables & secrets

See [`.dev.vars.example`](./.dev.vars.example) for the complete list. For production Cloudflare Workers, configure secrets with `npx wrangler secret put <NAME>`:

- **Required:** `DATABASE_URL`, `ENCRYPTION_KEY` (32 bytes base64), `SESSION_SECRET` (32+ bytes base64), `ADMIN_PASSWORD_HASH` (PBKDF2-SHA256 `pbkdf2:iterations:salt:hash`).
- **Recommended (new databases):** `PHONE_HASH_KEY` (32+ bytes base64 for HMAC key separation; falls back to `ENCRYPTION_KEY` if omitted).
- **Optional SMS:** `HOUSE_NAME`, `SMS_MODE` (`mock` | `sandbox` | `live`), `ADMIN_PHONE`, `AT_USERNAME` (required only for `live`), `AT_API_KEY`, `AT_SENDER_ID`.
- **Optional ZRA Smart Invoice:** `ZRA_VSDC_SANDBOX_URL`, `ZRA_VSDC_SANDBOX_API_KEY`, `ZRA_VSDC_PRODUCTION_URL`, `ZRA_VSDC_PRODUCTION_API_KEY`. See [`ZRA_MODULE.md`](./ZRA_MODULE.md).

## Verification & CI

```bash
npm run typecheck                  # TypeScript strict check
npm run check:js                   # Syntax check public/*.js and scripts/*.mjs
npm test                           # Unit, Hono API RBAC/validation, SQL splitter, and PGlite PostgreSQL tests
npx wrangler deploy --dry-run      # Verify Worker bundle
```

GitHub Actions (`.github/workflows/ci.yml`) runs all of the above plus double-applying unmodified `schema.sql` against `postgres:16`.

## Security overview

- Database-backed login lockout (5 failed attempts / 15 minutes) for both admin passwords and tenant PINs.
- Strict PBKDF2 hash format validation (`32`-byte digest, `>= 16`-byte salt, `10,000–600,000` iterations).
- `HttpOnly`, `SameSite=Lax`, `Secure` (on HTTPS) session cookies, same-origin CSRF checks (`Origin` / `Sec-Fetch-Site`) on mutating `/api/*` requests, `Cache-Control: no-store` on `/api/*`, and strict security headers including `Content-Security-Policy` and `X-Frame-Options: DENY`.
- Raw PostgreSQL error strings are mapped via SQLSTATE codes before returning API responses.
