# ZRA returns and Smart Invoice setup

The ZRA Tax tab shows monthly rent receipts by the Lusaka-local date of `payments.paid_at`, cumulative calendar-year rent, monthly tax reserves, the filing deadline, and CSV/JSON exports. Rent forfeited from refundable deposits is itemized separately and included in taxable rent. A zero tax amount still requires a Nil Return on TaxOnline.

The daily Worker schedule sends landlord filing reminders on the 1st, 10th, and 13th for the previous month's return. Reminder attempts are atomically deduplicated by return month and reminder day; `failed` or stale `pending` attempts (>10 minutes) can be reclaimed and retried via the cron job or manually from the ZRA Tax tab (`GET /api/zra/reminders`, `POST /api/zra/reminders/run`). SMS delivery uses the existing Africa's Talking settings; mock mode logs a mock reminder without sending it.

## Database

The schema adds the landlord profile, lease history, fiscal fields, and reminder persistence. Apply it only after confirming `.dev.vars` points at the intended Neon database:

```powershell
npm run migrate
```

The migration has not been applied by this implementation.

## Smart Invoice provider

Fiscalization is off by default. Configure the landlord legal name and 10-digit TPIN in the ZRA Tax tab, enable fiscalization, and select `sandbox` or `production` only after configuring the corresponding HTTPS endpoint and secret:

- `ZRA_VSDC_SANDBOX_URL`
- `ZRA_VSDC_SANDBOX_API_KEY`
- `ZRA_VSDC_PRODUCTION_URL`
- `ZRA_VSDC_PRODUCTION_API_KEY`

Store API keys as Worker secrets; do not put them in source files or `wrangler.toml`. The adapter posts JSON containing `document` and `taxpayer`, uses a stable `Idempotency-Key`, and expects a provider response shaped like:

```json
{
  "status": "fiscalized",
  "sdcId": "provider-issued SDC ID",
  "fiscalInvoiceNumber": "provider-issued fiscal invoice number",
  "fiscalSignature": "provider-issued fiscal signature",
  "vsdcTimestamp": "2026-01-15T10:30:00Z",
  "zraQrUrl": "https://provider-returned-verification-url"
}
```

The adapter does not invent fiscal values or QR URLs. Mock mode returns no fiscal fields. Sandbox and production documents are marked fiscalized only after the HTTPS provider returns and validates every required field; the QR image is generated locally from its returned HTTPS verification URL. Once fiscalized, database triggers prevent modifying fiscal verification fields, reversing fiscalized payment receipts, or issuing credit notes against fiscalized invoices until ZRA credit-note fiscalization is implemented. The exact ZRA-certified middleware contract was not supplied, so the configured endpoint must implement this adapter contract. No live endpoint was called.
