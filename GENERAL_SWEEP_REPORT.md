# General Application Sweep

## Summary

Reviewed the Worker API, database access and schema, admin and tenant browser code, SMS reminders, and shared styling. Fixed several input-validation, persistence, refresh-error, and reminder-delivery issues. Added a warm ivory, forest-green, and terracotta visual theme.

## Changes made

- Tenant setup now creates the tenant, initial rent/deposit charges, and deposit ledger row in one database function call. The room row is locked while checking capacity, preventing concurrent requests from assigning more tenants than available beds.
- Manual invoice drafts and their line items are created in one database function call, so a failed line insert cannot leave a partial draft.
- Tightened room/tenant input validation and date/month validation in the API. Monthly charge generation now defaults to the Zambia-local month.
- SMS sending now requires the provider to confirm the recipient, uses a request timeout, fails closed for invalid `SMS_MODE` configuration, and avoids suppressing the actual due-day message when the “before due” offset is zero.
- Corrected an SMS reminder error log label.
- Admin and tenant UI refresh failures are now reported separately from successful writes in affected flows. Fixed API header merging, notice timer cleanup, and error handling for logout, SMS refresh, and payment refresh.
- Refreshed shared colors, cards, focus and disabled states, and mobile tab behavior.

## Validation

Passed:

- `npm run typecheck`
- `npm run test:sql` — 3 tests passed
- `node --check public\app.js`
- `node --check public\tenant.js`
- `npx wrangler deploy --dry-run`
- Local browser check at desktop and 390px mobile widths; admin and tenant login pages loaded with styling, and neither page overflowed horizontally at the tested mobile width.

Wrangler emitted an update-available warning; the project dependency was not upgraded as part of this sweep.

## Security review (2026-12-06)

A dedicated read-only security review reported no vulnerabilities in the reviewed project. No security code changes were made because the review returned no actionable findings.

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|

This result is not a substitute for a penetration test or database-backed verification. The existing limitations below still apply.

## Remaining risks and limitations

- No external penetration test or live Neon security/configuration review was performed.
- SQL tests verify statement splitting and quoted function bodies; they do not execute the schema against PostgreSQL. The new database functions still need validation on a non-production Neon/PostgreSQL database.
- The new schema functions must be deployed before the updated tenant and invoice endpoints are used. No database migration was run during this review.
- The local Worker was used to verify static page rendering only. No authenticated database-backed workflows were exercised because production bindings and credentials were not available. File/static previews do not serve the Worker API and can show misleading API errors.
- Lenco payment prompts and live SMS/ZRA provider operations remain unconnected or unverified. Keep provider modes disabled/mock until their contracts and credentials are configured.
- The dashboard could not be visually reviewed in an authenticated session. Only the admin and tenant login pages were checked in-browser.
- The existing payment-flow review notes that manual payment entry has no idempotency key; check the receipt list before retrying after an uncertain network response.

## Follow-up hardening (2026-12-07)

A subsequent audit and hardening pass addressed several items listed above:

- **Financial reconciliation & DB integrity:** Added the `tenant_rent_obligations` view, partial unique invoice period index (allowing re-issue after `VOIDED_BY_CREDIT_NOTE`), per-tenant advisory locks across invoice/payment/forfeiture allocation, non-double-allocation of rent payments over `invoice_deposit_allocations`, deposit reversal refundable-balance guards, rent-forfeiture cap against both effective-date and current unpaid rent, and draft invoice/credit-note deletion endpoints.
- **Security & auth:** Closed an empty-digest PBKDF2 `verifyPassword` edge case, added DB-backed admin login lockout (`admin_auth_state`), tenant `session_version` token revocation on PIN reset and anonymization, optional `PHONE_HASH_KEY` HMAC separation, security headers (`CSP`, `X-Frame-Options`, `no-store`), same-origin CSRF checks, SQLSTATE error mapping, and removed automatic `"123456"` PIN backfilling from `scripts/seed.mjs`.
- **Reliability & idempotency:** Added `Idempotency-Key` support on `POST /api/payments`, atomic `'pending'` SMS log claims, retryable ZRA filing reminders (plus UI panel), fiscalization claim guards & immutability triggers, standard-SQL backslash handling in `split-sql.mjs`, and transactional `schema.sql` migration execution.
- **Verification:** Added `npm test` (unit, Hono API RBAC/validation, SQL splitter, and full PostgreSQL `schema.sql` tests via `@electric-sql/pglite` with `pgcrypto`) plus `.github/workflows/ci.yml` running against `postgres:16`. Live Neon migrations and external provider credentials remain unexecuted in CI/sandbox environments.
