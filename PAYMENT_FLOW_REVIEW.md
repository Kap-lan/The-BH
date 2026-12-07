# Payment Flow Review

Date: 2026-07-14

## Scope

This review followed the payment path from the caretaker payment form through the API, database functions and triggers, reversal/fiscalization handling, and the tenant portal's payment history and receipts. Cleanup was limited to that path; unrelated modules were not broadly refactored.

## Findings and changes

### High: A saved payment could be reported as failed

After `/api/payments` returned success, the admin page awaited a full dashboard refresh inside the same error handler. If that refresh failed, the user saw a generic error even though the payment was already stored, making accidental duplicate entry more likely.

**Fixed:** The receipt confirmation is now shown immediately after the successful save. Refresh errors are reported separately, and the submit button is disabled while the save request is in flight.

### High: Fiscalized receipts could be reversed without a ZRA correction

The reversal path previously allowed a confirmed fiscalized receipt to be reversed, with no corresponding ZRA correction flow. There was also a race where reversal could occur while a production fiscalization request was in progress.

**Fixed:** Reversal now rejects fiscalized and currently-processing receipts in both the API/database path and the payment immutability trigger. Saving a fiscalization result also requires the payment to remain confirmed.

**Intentional limitation:** A fiscalized receipt cannot currently be reversed in the app. A proper ZRA correction/credit workflow must be implemented before that operation can safely be enabled.

### Medium: Non-confirmed entries could appear as receipts

The tenant portal showed pending, failed, and reversed payment rows as ordinary receipts, and its receipt endpoint returned those rows as receipts.

**Fixed:** Tenant history labels the payment status and only offers a receipt for confirmed payments. The tenant receipt endpoint rejects other statuses. Admin receipt views identify non-confirmed entries as payment records and show their status instead of describing the amount as paid.

### Medium: Invalid payment input could silently become a rent payment

The payment API treated any category other than `deposit` as `rent`. It also did not explicitly validate the optional payment date, and amounts that rounded below one ngwee could reach the database as zero.

**Fixed:** Categories and supplied dates are validated, amounts must resolve to at least ZMW 0.01, and values beyond the payment column's supported integer range are rejected with a clear error.

### Medium: Redundant payment queries and broad receipt aggregation

Manual payment creation first checked tenant existence, then inserted, fetched the payment, and performed another full receipt lookup for SMS context. Receipt retrieval also aggregated charges and payments for all tenants before returning one tenant's receipt.

**Fixed:** Tenant eligibility is checked in the insert itself; the post-trigger payment fetch also returns tenant notification details; the redundant receipt lookup was removed from the notification path; and receipt aggregates are scoped to the target tenant.

### Low: SMS notification failures were silent

Admin SMS errors were swallowed after a payment save.

**Fixed:** A notification failure still does not undo a valid payment, but it is now written to the server log for diagnosis.

## Lenco prompt field

The tenant Pay Rent panel now has a mobile number field and a visibly disabled “Send payment prompt” button. The Lenco integration is not connected: the field has no submit handler, no payment API request, and is not stored. The tenant browser script contains no payment-initiation request.

## Validation

Passed:

- `npm run typecheck`
- `npm run test:sql` (3 tests)
- `node --check public\app.js`
- `node --check public\tenant.js`
- `npx wrangler deploy --dry-run`

The SQL test checks schema statement splitting, not execution against PostgreSQL. No Neon database was connected and no migration was applied. The schema-level reversal guard therefore takes effect only after the updated schema is applied through the project's migration process.

## Remaining work / limitations

- Connect Lenco only after its API credentials, request contract, callback verification, and idempotency approach are available. Keep the prompt button disabled until then.
- Add a ZRA-compliant correction flow before allowing reversal of a fiscalized receipt.
- Validate the changed database functions and triggers against a non-production PostgreSQL/Neon database before production migration.
- Client-side submit locking reduces accidental double clicks, but the manual-payment API still has no request idempotency key. A lost response after a committed save can still require checking the receipt list before retrying.
