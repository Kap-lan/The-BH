import { neon, NeonQueryFunction } from '@neondatabase/serverless';
import type { PaymentCategory, PaymentMethod, RoomRow, TenantFinancialRow } from './types';

export type DbClient = NeonQueryFunction<false, false>;

export function getDb(databaseUrl: string): DbClient {
  return neon(databaseUrl);
}

export async function listRooms(sql: DbClient, includeInactive = false): Promise<RoomRow[]> {
  const rows = await sql`
    SELECT
      r.id,
      r.room_number,
      r.capacity,
      r.monthly_rent_ngwee,
      r.default_deposit_ngwee,
      r.notes,
      r.is_active,
      COUNT(t.id)::int AS occupied_count
    FROM rooms r
    LEFT JOIN tenants t
      ON t.room_id = r.id
      AND t.is_active = TRUE
      AND t.deleted_at IS NULL
    WHERE (${includeInactive}::boolean OR r.is_active = TRUE)
    GROUP BY r.id
    ORDER BY r.room_number ASC
  `;
  return rows as RoomRow[];
}

export async function createRoom(
  sql: DbClient,
  input: {
    roomNumber: string;
    capacity: number;
    monthlyRentNgwee: number;
    defaultDepositNgwee: number;
    notes: string | null;
  }
) {
  const rows = await sql`
    INSERT INTO rooms (room_number, capacity, monthly_rent_ngwee, default_deposit_ngwee, notes)
    VALUES (
      ${input.roomNumber},
      ${input.capacity},
      ${input.monthlyRentNgwee},
      ${input.defaultDepositNgwee},
      ${input.notes}
    )
    ON CONFLICT (room_number) DO UPDATE
    SET
      capacity = EXCLUDED.capacity,
      monthly_rent_ngwee = EXCLUDED.monthly_rent_ngwee,
      default_deposit_ngwee = EXCLUDED.default_deposit_ngwee,
      notes = EXCLUDED.notes,
      is_active = TRUE
    WHERE rooms.is_active = FALSE
    RETURNING id, room_number, capacity, monthly_rent_ngwee, default_deposit_ngwee, notes, is_active
  `;
  return rows[0];
}

export async function deleteRoom(
  sql: DbClient,
  roomId: number
): Promise<'deleted' | 'in_use' | 'not_found'> {
  const deletedRows = await sql`
    DELETE FROM rooms AS r
    WHERE r.id = ${roomId}
      AND NOT EXISTS (SELECT 1 FROM tenants t WHERE t.room_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM charges c WHERE c.room_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.room_id = r.id)
    RETURNING r.id
  `;
  if (deletedRows.length > 0) return 'deleted';

  const existingRows = await sql`SELECT id FROM rooms WHERE id = ${roomId}`;
  return existingRows.length > 0 ? 'in_use' : 'not_found';
}

export async function listTenantsWithBalances(
  sql: DbClient,
  includeInactive = false
): Promise<TenantFinancialRow[]> {
  const rows = await sql`
    WITH rent_charge_totals AS (
      SELECT
        tenant_id,
        COALESCE(SUM(amount_ngwee), 0)::bigint AS rent_charged_ngwee
      FROM tenant_rent_obligations
      GROUP BY tenant_id
    ),
    deposit_charge_totals AS (
      SELECT
        tenant_id,
        COALESCE(SUM(amount_ngwee), 0)::bigint AS deposit_charged_ngwee
      FROM charges
      WHERE charge_type = 'deposit'
      GROUP BY tenant_id
    ),
    payment_totals AS (
      SELECT
        tenant_id,
        COALESCE(SUM(amount_ngwee), 0)::bigint AS rent_paid_ngwee
      FROM (
        SELECT tenant_id, amount_ngwee::bigint
        FROM payments
        WHERE category = 'rent' AND status = 'confirmed'
        UNION ALL
        SELECT d.tenant_id, tx.amount_ngwee
        FROM deposit_transactions tx
        JOIN deposits d ON d.id = tx.deposit_id
        WHERE tx.transaction_type = 'forfeiture_rent'
      ) rent_settlements
      GROUP BY tenant_id
    ),
    deposit_paid_totals AS (
      SELECT
        d.tenant_id,
        COALESCE(SUM(
          CASE
            WHEN tx.transaction_type = 'received' THEN tx.amount_ngwee
            WHEN tx.transaction_type = 'reversal' THEN -tx.amount_ngwee
            ELSE 0
          END
        ), 0)::bigint AS deposit_paid_ngwee
      FROM deposits d
      LEFT JOIN deposit_transactions tx ON tx.deposit_id = d.id
      GROUP BY d.tenant_id
    ),
    deposit_held_totals AS (
      SELECT tenant_id, COALESCE(SUM(balance_ngwee), 0)::bigint AS deposit_held_ngwee
      FROM deposit_balances
      GROUP BY tenant_id
    )
    SELECT
      t.id,
      t.room_id,
      r.room_number,
      t.full_name_enc,
      t.phone_enc,
      t.due_day,
      t.rent_override_ngwee,
      r.monthly_rent_ngwee AS room_rent_ngwee,
      t.move_in_date::text,
      t.move_out_date::text,
      t.is_active,
      t.deleted_at::text,
      (t.pin_hash IS NOT NULL) AS has_pin,
      COALESCE(rct.rent_charged_ngwee, 0)::bigint AS rent_charged_ngwee,
      COALESCE(pt.rent_paid_ngwee, 0)::bigint AS rent_paid_ngwee,
      COALESCE(dct.deposit_charged_ngwee, 0)::bigint AS deposit_charged_ngwee,
      COALESCE(dpt.deposit_paid_ngwee, 0)::bigint AS deposit_paid_ngwee,
      COALESCE(dht.deposit_held_ngwee, 0)::bigint AS deposit_held_ngwee
    FROM tenants t
    LEFT JOIN rooms r ON r.id = t.room_id
    LEFT JOIN rent_charge_totals rct ON rct.tenant_id = t.id
    LEFT JOIN deposit_charge_totals dct ON dct.tenant_id = t.id
    LEFT JOIN payment_totals pt ON pt.tenant_id = t.id
    LEFT JOIN deposit_paid_totals dpt ON dpt.tenant_id = t.id
    LEFT JOIN deposit_held_totals dht ON dht.tenant_id = t.id
    WHERE (${includeInactive}::boolean OR (t.is_active = TRUE AND t.deleted_at IS NULL))
    ORDER BY t.is_active DESC, r.room_number ASC NULLS LAST, t.created_at ASC
  `;
  return rows.map((row) => ({
    ...(row as TenantFinancialRow),
    rent_charged_ngwee: Number(row.rent_charged_ngwee || 0),
    rent_paid_ngwee: Number(row.rent_paid_ngwee || 0),
    deposit_charged_ngwee: Number(row.deposit_charged_ngwee || 0),
    deposit_paid_ngwee: Number(row.deposit_paid_ngwee || 0),
    deposit_held_ngwee: Number(row.deposit_held_ngwee || 0),
  }));
}

export async function createTenant(
  sql: DbClient,
  input: {
    roomId: number;
    fullNameEnc: string;
    phoneEnc: string;
    phoneHash: string;
    pinHash: string;
    dueDay: number;
    rentOverrideNgwee: number | null;
    moveInDate: string;
    chargeDepositNgwee: number;
    chargeFirstMonthRent: boolean;
  }
) {
  const rows = await sql`
    SELECT id, room_id, due_day, move_in_date::text
    FROM create_tenant_with_initial_charges(
      ${input.roomId},
      ${input.fullNameEnc},
      ${input.phoneEnc},
      ${input.phoneHash},
      ${input.pinHash},
      ${input.dueDay},
      ${input.rentOverrideNgwee},
      ${input.moveInDate}::date,
      ${input.chargeDepositNgwee},
      ${input.chargeFirstMonthRent}
    )
  `;
  return rows[0] as { id: string; room_id: number; due_day: number; move_in_date: string };
}

export async function anonymizeTenant(sql: DbClient, tenantId: string): Promise<boolean> {
  const rows = await sql`
    UPDATE tenants
    SET
      full_name_enc = NULL,
      phone_enc = NULL,
      phone_hash = NULL,
      pin_hash = NULL,
      failed_pin_attempts = 0,
      pin_locked_until = NULL,
      session_version = session_version + 1,
      room_id = NULL,
      is_active = FALSE,
      move_out_date = COALESCE(move_out_date, (NOW() AT TIME ZONE 'Africa/Lusaka')::date),
      deleted_at = NOW()
    WHERE id = ${tenantId}::uuid AND deleted_at IS NULL
    RETURNING id
  `;
  return rows.length > 0;
}

export async function generateMonthlyRentCharges(sql: DbClient, yearMonth: string) {
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) {
    throw new Error('Month must be in YYYY-MM format');
  }
  const [year, month] = yearMonth.split('-').map(Number);
  const periodMonth = `${yearMonth}-01`;

  const rows = await sql`
    INSERT INTO charges (tenant_id, room_id, charge_type, period_month, due_date, amount_ngwee, description)
    SELECT
      t.id,
      t.room_id,
      'rent',
      ${periodMonth}::date,
      make_date(${year}, ${month}, t.due_day),
      COALESCE(t.rent_override_ngwee, r.monthly_rent_ngwee),
      'Monthly Rent'
    FROM tenants t
    JOIN rooms r ON r.id = t.room_id
    WHERE t.is_active = TRUE
      AND t.deleted_at IS NULL
      AND t.room_id IS NOT NULL
      AND t.move_in_date <= (${periodMonth}::date + INTERVAL '1 month' - INTERVAL '1 day')::date
    ON CONFLICT (tenant_id, period_month) WHERE charge_type = 'rent'
    DO NOTHING
    RETURNING id, tenant_id, amount_ngwee, due_date::text
  `;
  return rows;
}

export async function listInvoices(sql: DbClient, tenantId?: string, limit = 200) {
  await sql`
    UPDATE invoices
    SET status = 'OVERDUE'
    WHERE status = 'ISSUED'
      AND due_date < (NOW() AT TIME ZONE 'Africa/Lusaka')::date
  `;
  const rows = await sql`
    SELECT
      i.id,
      i.tenant_id,
      i.invoice_number,
      i.billing_period_start::text,
      i.billing_period_end::text,
      i.due_date::text,
      i.currency_code,
      i.status,
      i.zra_fiscalized,
      i.sdc_id,
      i.fiscal_invoice_number,
      i.fiscal_signature,
      i.vsdc_timestamp::text,
      i.zra_qr_url,
      i.zra_fiscalization_status,
      CASE WHEN i.status = 'DRAFT' THEN COALESCE(SUM(il.amount_ngwee), 0)
        ELSE i.subtotal_ngwee END AS subtotal_ngwee,
      CASE WHEN i.status = 'DRAFT' THEN COALESCE(SUM(il.vat_amount_ngwee), 0)
        ELSE i.vat_amount_ngwee END AS vat_amount_ngwee,
      CASE WHEN i.status = 'DRAFT' THEN COALESCE(SUM(il.amount_ngwee + il.vat_amount_ngwee), 0)
        ELSE i.total_ngwee END AS total_ngwee,
      i.issued_at::text,
      t.full_name_enc,
      COALESCE(
        json_agg(json_build_object(
          'id', il.id,
          'lineType', il.line_type,
          'description', il.description,
          'amountNgwee', il.amount_ngwee,
          'vatAmountNgwee', il.vat_amount_ngwee
        )) FILTER (WHERE il.id IS NOT NULL),
        '[]'::json
      ) AS lines,
      COALESCE((
        SELECT SUM(a.amount_ngwee)
        FROM invoice_payment_allocations a
        WHERE a.invoice_id = i.id AND a.reversed_at IS NULL
      ), 0)
      + COALESCE((
        SELECT SUM(a.amount_ngwee)
        FROM invoice_deposit_allocations a
        WHERE a.invoice_id = i.id
      ), 0)::bigint AS paid_ngwee,
      COALESCE((
        SELECT SUM(cn.amount_ngwee + cn.vat_amount_ngwee)
        FROM credit_notes cn
        WHERE cn.invoice_id = i.id AND cn.status = 'ISSUED'
      ), 0)::bigint AS credited_ngwee,
      COALESCE((
        SELECT json_agg(json_build_object(
          'id', cn.id,
          'number', cn.credit_note_number,
          'status', cn.status,
          'amountNgwee', cn.amount_ngwee,
          'vatAmountNgwee', cn.vat_amount_ngwee,
          'reason', cn.reason
        ) ORDER BY cn.created_at)
        FROM credit_notes cn
        WHERE cn.invoice_id = i.id
      ), '[]'::json) AS credit_notes
    FROM invoices i
    JOIN tenants t ON t.id = i.tenant_id
    LEFT JOIN invoice_lines il ON il.invoice_id = i.id
    WHERE (${tenantId ?? null}::uuid IS NULL OR i.tenant_id = ${tenantId ?? null}::uuid)
    GROUP BY i.id, t.full_name_enc
    ORDER BY i.created_at DESC
    LIMIT ${limit + 1}
  `;
  const hasMore = rows.length > limit;
  return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore };
}

export async function createInvoiceDraftWithLines(
  sql: DbClient,
  input: {
    tenantId: string;
    periodStart: string;
    periodEnd: string;
    dueDate: string;
    lines: Array<{
      lineType: 'rent' | 'commercial_addon' | 'other';
      description: string;
      amountNgwee: number;
    }>;
  }
) {
  const rows = await sql`
    SELECT * FROM create_invoice_draft_with_lines(
      ${input.tenantId}::uuid,
      ${input.periodStart}::date,
      ${input.periodEnd}::date,
      ${input.dueDate}::date,
      ${JSON.stringify(input.lines.map((line) => ({
        line_type: line.lineType,
        description: line.description,
        amount_ngwee: line.amountNgwee,
      })))}::jsonb
    )
  `;
  return rows[0];
}

export async function issueInvoice(sql: DbClient, invoiceId: string) {
  const rows = await sql`SELECT * FROM issue_invoice(${invoiceId}::uuid)`;
  return rows[0] ?? null;
}

export async function deleteDraftInvoice(sql: DbClient, invoiceId: string): Promise<boolean> {
  const rows = await sql`SELECT delete_draft_invoice(${invoiceId}::uuid) AS deleted`;
  return Boolean(rows[0]?.deleted);
}

export async function createCreditNoteDraft(
  sql: DbClient,
  input: { invoiceId: string; amountNgwee: number; vatAmountNgwee: number; reason: string }
) {
  const rows = await sql`
    INSERT INTO credit_notes (invoice_id, amount_ngwee, vat_amount_ngwee, reason)
    SELECT
      i.id,
      ${input.amountNgwee},
      ${input.vatAmountNgwee},
      ${input.reason}
    FROM invoices i
    WHERE i.id = ${input.invoiceId}::uuid
      AND i.status NOT IN ('DRAFT', 'VOIDED_BY_CREDIT_NOTE')
    RETURNING id, invoice_id, status, amount_ngwee, vat_amount_ngwee, reason
  `;
  return rows[0] ?? null;
}

export async function deleteDraftCreditNote(
  sql: DbClient,
  creditNoteId: string
): Promise<'deleted' | 'issued' | 'not_found'> {
  const deleted = await sql`
    DELETE FROM credit_notes
    WHERE id = ${creditNoteId}::uuid AND status = 'DRAFT'
    RETURNING id
  `;
  if (deleted.length > 0) return 'deleted';
  const existing = await sql`SELECT status FROM credit_notes WHERE id = ${creditNoteId}::uuid`;
  return existing.length > 0 ? 'issued' : 'not_found';
}

export async function issueCreditNote(sql: DbClient, creditNoteId: string) {
  const rows = await sql`SELECT * FROM issue_credit_note(${creditNoteId}::uuid)`;
  return rows[0] ?? null;
}

export async function listPayments(sql: DbClient, limit = 50) {
  const rows = await sql`
    SELECT
      p.id,
      p.tenant_id,
      t.full_name_enc,
      t.deleted_at::text,
      r.room_number,
      p.category,
      p.paid_at::text,
      (p.paid_at AT TIME ZONE 'Africa/Lusaka')::date::text AS paid_date_local,
      p.amount_ngwee,
      p.method,
      p.reference,
      p.provider,
      p.status,
      p.receipt_number,
      p.notes,
      p.ytd_rent_after_zmw,
      p.tax_withheld_for_zra_zmw,
      p.net_landlord_cash_zmw,
      p.zra_fiscalized,
      p.zra_fiscalization_status
    FROM payments p
    JOIN tenants t ON t.id = p.tenant_id
    LEFT JOIN rooms r ON r.id = t.room_id
    ORDER BY p.paid_at DESC, p.created_at DESC
    LIMIT ${limit + 1}
  `;
  const hasMore = rows.length > limit;
  return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore };
}

export interface PaymentReceiptRow {
  id: string;
  tenant_id: string;
  category: PaymentCategory;
  paid_at: string;
  paid_date_local: string;
  amount_ngwee: number;
  method: PaymentMethod;
  reference: string | null;
  provider: string;
  status: string;
  receipt_number: string;
  notes: string | null;
  ytd_rent_after_zmw: string | number;
  tax_withheld_for_zra_zmw: string | number;
  net_landlord_cash_zmw: string | number;
  zra_fiscalized: boolean;
  sdc_id: string | null;
  fiscal_invoice_number: string | null;
  fiscal_signature: string | null;
  vsdc_timestamp: string | null;
  zra_qr_url: string | null;
  full_name_enc: string | null;
  phone_enc: string | null;
  tenant_is_active: boolean;
  deleted_at: string | null;
  room_number: string | null;
  rent_charged_ngwee: number;
  rent_paid_ngwee: number;
  deposit_charged_ngwee: number;
  deposit_paid_ngwee: number;
  deposit_held_ngwee: number;
}

export async function getPaymentReceiptById(
  sql: DbClient,
  paymentId: string
): Promise<PaymentReceiptRow | null> {
  const rows = await sql`
    WITH target_payment AS (
      SELECT *
      FROM payments
      WHERE id = ${paymentId}::uuid
    ),
    tenant_rent_charges AS (
      SELECT
        tenant_id,
        COALESCE(SUM(amount_ngwee), 0)::bigint AS rent_charged_ngwee
      FROM tenant_rent_obligations
      WHERE tenant_id = (SELECT tenant_id FROM target_payment)
      GROUP BY tenant_id
    ),
    tenant_deposit_charges AS (
      SELECT
        tenant_id,
        COALESCE(SUM(amount_ngwee), 0)::bigint AS deposit_charged_ngwee
      FROM charges
      WHERE tenant_id = (SELECT tenant_id FROM target_payment)
        AND charge_type = 'deposit'
      GROUP BY tenant_id
    ),
    tenant_payments AS (
      SELECT
        tenant_id,
        COALESCE(SUM(amount_ngwee), 0)::bigint AS rent_paid_ngwee
      FROM (
        SELECT tenant_id, amount_ngwee::bigint
        FROM payments
        WHERE tenant_id = (SELECT tenant_id FROM target_payment)
          AND category = 'rent' AND status = 'confirmed'
        UNION ALL
        SELECT d.tenant_id, tx.amount_ngwee
        FROM deposit_transactions tx
        JOIN deposits d ON d.id = tx.deposit_id
        WHERE d.tenant_id = (SELECT tenant_id FROM target_payment)
          AND tx.transaction_type = 'forfeiture_rent'
      ) rent_settlements
      GROUP BY tenant_id
    ),
    deposit_paid_totals AS (
      SELECT
        d.tenant_id,
        COALESCE(SUM(
          CASE
            WHEN tx.transaction_type = 'received' THEN tx.amount_ngwee
            WHEN tx.transaction_type = 'reversal' THEN -tx.amount_ngwee
            ELSE 0
          END
        ), 0)::bigint AS deposit_paid_ngwee
      FROM deposits d
      LEFT JOIN deposit_transactions tx ON tx.deposit_id = d.id
      WHERE d.tenant_id = (SELECT tenant_id FROM target_payment)
      GROUP BY d.tenant_id
    ),
    deposit_held_totals AS (
      SELECT tenant_id, COALESCE(SUM(balance_ngwee), 0)::bigint AS deposit_held_ngwee
      FROM deposit_balances
      WHERE tenant_id = (SELECT tenant_id FROM target_payment)
      GROUP BY tenant_id
    )
    SELECT
      p.id,
      p.tenant_id,
      p.category,
      p.paid_at::text,
      (p.paid_at AT TIME ZONE 'Africa/Lusaka')::date::text AS paid_date_local,
      p.amount_ngwee,
      p.method,
      p.reference,
      p.provider,
      p.status,
      p.receipt_number,
      p.notes,
      p.ytd_rent_after_zmw,
      p.tax_withheld_for_zra_zmw,
      p.net_landlord_cash_zmw,
      p.zra_fiscalized,
      p.sdc_id,
      p.fiscal_invoice_number,
      p.fiscal_signature,
      p.vsdc_timestamp::text,
      p.zra_qr_url,
      t.full_name_enc,
      t.phone_enc,
      t.is_active AS tenant_is_active,
      t.deleted_at::text,
      r.room_number,
      COALESCE(trc.rent_charged_ngwee, 0)::bigint AS rent_charged_ngwee,
      COALESCE(tp.rent_paid_ngwee, 0)::bigint AS rent_paid_ngwee,
      COALESCE(tdc.deposit_charged_ngwee, 0)::bigint AS deposit_charged_ngwee,
      COALESCE(dpt.deposit_paid_ngwee, 0)::bigint AS deposit_paid_ngwee,
      COALESCE(dht.deposit_held_ngwee, 0)::bigint AS deposit_held_ngwee
    FROM target_payment p
    JOIN tenants t ON t.id = p.tenant_id
    LEFT JOIN rooms r ON r.id = t.room_id
    LEFT JOIN tenant_rent_charges trc ON trc.tenant_id = t.id
    LEFT JOIN tenant_deposit_charges tdc ON tdc.tenant_id = t.id
    LEFT JOIN tenant_payments tp ON tp.tenant_id = t.id
    LEFT JOIN deposit_paid_totals dpt ON dpt.tenant_id = t.id
    LEFT JOIN deposit_held_totals dht ON dht.tenant_id = t.id
  `;
  const row = rows[0] as PaymentReceiptRow | undefined;
  if (!row) return null;
  return {
    ...row,
    amount_ngwee: Number(row.amount_ngwee),
    rent_charged_ngwee: Number(row.rent_charged_ngwee || 0),
    rent_paid_ngwee: Number(row.rent_paid_ngwee || 0),
    deposit_charged_ngwee: Number(row.deposit_charged_ngwee || 0),
    deposit_paid_ngwee: Number(row.deposit_paid_ngwee || 0),
    deposit_held_ngwee: Number(row.deposit_held_ngwee || 0),
  };
}

export async function logManualPayment(
  sql: DbClient,
  input: {
    tenantId: string;
    category: PaymentCategory;
    amountNgwee: number;
    method: PaymentMethod;
    reference: string | null;
    paidAt: string | null;
    notes: string | null;
    idempotencyKey?: string | null;
  }
) {
  const paidAtSql = input.paidAt ? `${input.paidAt}T12:00:00Z` : new Date().toISOString();
  const idempotencyKey = input.idempotencyKey?.trim() || null;

  const rows = await sql`
    INSERT INTO payments (
      tenant_id, category, paid_at, amount_ngwee, method, reference, provider, status, receipt_number, idempotency_key, notes
    )
    SELECT
      t.id,
      ${input.category},
      ${paidAtSql}::timestamptz,
      ${input.amountNgwee},
      ${input.method},
      ${input.reference},
      'manual',
      'confirmed',
      'BH-' || to_char(${paidAtSql}::timestamptz AT TIME ZONE 'Africa/Lusaka', 'YYYYMM') || '-' || lpad(nextval('receipt_seq')::text, 4, '0'),
      ${idempotencyKey},
      ${input.notes}
    FROM tenants t
    WHERE t.id = ${input.tenantId}::uuid AND t.deleted_at IS NULL
    ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
    RETURNING id
  `;

  let paymentId: string;
  let duplicate = false;
  if (rows.length === 0) {
    if (idempotencyKey) {
      const existing = await sql`
        SELECT id, tenant_id, category, amount_ngwee, method
        FROM payments
        WHERE idempotency_key = ${idempotencyKey}
        LIMIT 1
      `;
      if (existing.length > 0) {
        if (
          existing[0].tenant_id !== input.tenantId ||
          existing[0].category !== input.category ||
          Number(existing[0].amount_ngwee) !== input.amountNgwee ||
          existing[0].method !== input.method
        ) {
          return { payment: null, duplicate: true, conflict: true as const };
        }
        paymentId = existing[0].id as string;
        duplicate = true;
      } else {
        throw new Error('Tenant not found or has been removed');
      }
    } else {
      throw new Error('Tenant not found or has been removed');
    }
  } else {
    paymentId = rows[0].id as string;
  }

  const paymentRows = await sql`
    SELECT
      p.id, p.tenant_id, p.category, p.paid_at::text,
      (p.paid_at AT TIME ZONE 'Africa/Lusaka')::date::text AS paid_date_local,
      p.amount_ngwee, p.method, p.reference, p.status,
      p.receipt_number, p.notes, p.ytd_rent_after_zmw, p.tax_withheld_for_zra_zmw, p.net_landlord_cash_zmw,
      p.zra_fiscalized, p.zra_fiscalization_status,
      t.full_name_enc, r.room_number
    FROM payments p
    JOIN tenants t ON t.id = p.tenant_id
    LEFT JOIN rooms r ON r.id = t.room_id
    WHERE p.id = ${paymentId}::uuid
  `;
  return { payment: paymentRows[0], duplicate, conflict: false as const };
}

export async function reversePayment(sql: DbClient, paymentId: string) {
  const rows = await sql`
    UPDATE payments
    SET status = 'reversed'
    WHERE id = ${paymentId}::uuid
      AND status = 'confirmed'
      AND zra_fiscalized = FALSE
      AND zra_fiscalization_status <> 'processing'
    RETURNING id
  `;
  if (rows.length > 0) return 'reversed' as const;

  const existingRows = await sql`
    SELECT status, zra_fiscalized, zra_fiscalization_status
    FROM payments
    WHERE id = ${paymentId}::uuid
  `;
  if (existingRows.length === 0) return 'not_found' as const;
  if (
    existingRows[0].status === 'confirmed' &&
    existingRows[0].zra_fiscalization_status === 'processing'
  ) {
    return 'fiscalizing' as const;
  }
  if (existingRows[0].status === 'confirmed' && existingRows[0].zra_fiscalized) {
    return 'fiscalized' as const;
  }
  return existingRows[0].status === 'reversed' ? 'already_reversed' as const : 'not_confirmed' as const;
}

export async function listChargesForTenant(sql: DbClient, tenantId: string) {
  const rows = await sql`
    SELECT id, charge_type, period_month::text, due_date::text, amount_ngwee, description
    FROM charges
    WHERE tenant_id = ${tenantId}::uuid
    ORDER BY due_date DESC, created_at DESC
  `;
  return rows;
}

export async function listActiveRentCharges(sql: DbClient) {
  const rows = await sql`
    SELECT
      o.tenant_id,
      o.due_date::text,
      o.period_month::text,
      o.amount_ngwee::bigint AS amount_ngwee
    FROM tenant_rent_obligations o
    JOIN tenants t ON t.id = o.tenant_id
    WHERE o.amount_ngwee > 0
      AND t.is_active = TRUE
      AND t.deleted_at IS NULL
    ORDER BY o.due_date ASC, o.created_at ASC
  `;
  return rows.map((row) => ({
    tenant_id: String(row.tenant_id),
    due_date: String(row.due_date),
    period_month: String(row.period_month),
    amount_ngwee: Number(row.amount_ngwee || 0),
  }));
}

export async function getMonthlyCollections(sql: DbClient, yearMonth: string) {
  const monthStart = `${yearMonth}-01`;
  const rows = await sql`
    SELECT
      COALESCE(SUM(amount_ngwee), 0)::bigint AS total_ngwee,
      COALESCE(SUM(amount_ngwee) FILTER (WHERE category = 'rent'), 0)::bigint AS rent_ngwee,
      COALESCE(SUM(amount_ngwee) FILTER (WHERE category = 'deposit'), 0)::bigint AS deposit_ngwee,
      COALESCE(SUM(amount_ngwee) FILTER (WHERE method = 'mtn'), 0)::bigint AS mtn_ngwee,
      COALESCE(SUM(amount_ngwee) FILTER (WHERE method = 'airtel'), 0)::bigint AS airtel_ngwee,
      COALESCE(SUM(amount_ngwee) FILTER (WHERE method = 'cash'), 0)::bigint AS cash_ngwee,
      COALESCE(ROUND(SUM(tax_withheld_for_zra_zmw) FILTER (WHERE category = 'rent') * 100), 0)::bigint
        AS tax_reserve_ngwee,
      COALESCE(ROUND(SUM(net_landlord_cash_zmw) FILTER (WHERE category = 'rent') * 100), 0)::bigint
        AS net_landlord_cash_ngwee,
      COALESCE((
        SELECT SUM(d.amount_ngwee)
        FROM deposit_transactions d
        WHERE d.transaction_type = 'forfeiture_rent'
          AND (d.effective_at AT TIME ZONE 'Africa/Lusaka')::date >= ${monthStart}::date
          AND (d.effective_at AT TIME ZONE 'Africa/Lusaka')::date < (${monthStart}::date + INTERVAL '1 month')::date
      ), 0)::bigint AS forfeited_rent_ngwee,
      COALESCE((
        SELECT ROUND(SUM(d.tax_withheld_for_zra_zmw) * 100)
        FROM deposit_transactions d
        WHERE d.transaction_type = 'forfeiture_rent'
          AND (d.effective_at AT TIME ZONE 'Africa/Lusaka')::date >= ${monthStart}::date
          AND (d.effective_at AT TIME ZONE 'Africa/Lusaka')::date < (${monthStart}::date + INTERVAL '1 month')::date
      ), 0)::bigint AS forfeiture_tax_reserve_ngwee,
      COALESCE((
        SELECT ROUND(SUM(d.net_landlord_cash_zmw) * 100)
        FROM deposit_transactions d
        WHERE d.transaction_type = 'forfeiture_rent'
          AND (d.effective_at AT TIME ZONE 'Africa/Lusaka')::date >= ${monthStart}::date
          AND (d.effective_at AT TIME ZONE 'Africa/Lusaka')::date < (${monthStart}::date + INTERVAL '1 month')::date
      ), 0)::bigint AS forfeiture_net_cash_ngwee,
      COUNT(*)::int AS payment_count
    FROM payments
    WHERE status = 'confirmed'
      AND (paid_at AT TIME ZONE 'Africa/Lusaka')::date >= ${monthStart}::date
      AND (paid_at AT TIME ZONE 'Africa/Lusaka')::date < (${monthStart}::date + INTERVAL '1 month')::date
  `;
  const row = rows[0];
  return {
    total_ngwee: Number(row.total_ngwee || 0),
    rent_ngwee: Number(row.rent_ngwee || 0),
    deposit_ngwee: Number(row.deposit_ngwee || 0),
    mtn_ngwee: Number(row.mtn_ngwee || 0),
    airtel_ngwee: Number(row.airtel_ngwee || 0),
    cash_ngwee: Number(row.cash_ngwee || 0),
    tax_reserve_ngwee: Number(row.tax_reserve_ngwee || 0),
    net_landlord_cash_ngwee: Number(row.net_landlord_cash_ngwee || 0),
    forfeited_rent_ngwee: Number(row.forfeited_rent_ngwee || 0),
    forfeiture_tax_reserve_ngwee: Number(row.forfeiture_tax_reserve_ngwee || 0),
    forfeiture_net_cash_ngwee: Number(row.forfeiture_net_cash_ngwee || 0),
    payment_count: Number(row.payment_count || 0),
  };
}

export async function getMonthlyExpenses(sql: DbClient, yearMonth: string) {
  const monthStart = `${yearMonth}-01`;
  const rows = await sql`
    SELECT COALESCE(SUM(amount_ngwee), 0)::bigint AS total_ngwee
    FROM landlord_expenses
    WHERE expense_date >= ${monthStart}::date
      AND expense_date < (${monthStart}::date + INTERVAL '1 month')::date
  `;
  return rows[0] as { total_ngwee: number };
}

export async function listLandlordExpenses(sql: DbClient, limit = 100) {
  const rows = await sql`
    SELECT id, expense_date::text, category, amount_ngwee, notes, created_at::text
    FROM landlord_expenses
    ORDER BY expense_date DESC, created_at DESC
    LIMIT ${limit + 1}
  `;
  const hasMore = rows.length > limit;
  return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore };
}

export async function createLandlordExpense(
  sql: DbClient,
  input: { expenseDate: string; category: string; amountNgwee: number; notes: string | null }
) {
  const rows = await sql`
    INSERT INTO landlord_expenses (expense_date, category, amount_ngwee, notes)
    VALUES (${input.expenseDate}::date, ${input.category}, ${input.amountNgwee}, ${input.notes})
    RETURNING id, expense_date::text, category, amount_ngwee, notes, created_at::text
  `;
  return rows[0];
}

export async function recordDepositAdjustment(
  sql: DbClient,
  input: {
    tenantId: string;
    transactionType: 'refund' | 'forfeiture_rent' | 'forfeiture_damages';
    amountNgwee: number;
    effectiveAt: string;
    notes: string | null;
  }
) {
  const rows = await sql`
    SELECT * FROM record_deposit_adjustment(
      ${input.tenantId}::uuid,
      ${input.transactionType},
      ${input.amountNgwee},
      ${input.effectiveAt}::timestamptz,
      ${input.notes}
    )
  `;
  return rows[0] ?? null;
}

export async function listDepositLedgers(sql: DbClient) {
  const rows = await sql`
    SELECT
      d.id,
      d.tenant_id,
      d.expected_amount_ngwee,
      db.balance_ngwee,
      t.full_name_enc,
      r.room_number,
      COALESCE(json_agg(json_build_object(
        'id', tx.id,
        'transactionType', tx.transaction_type,
        'amountNgwee', tx.amount_ngwee,
        'effectiveAt', tx.effective_at,
        'notes', tx.notes,
        'taxWithheldZmw', tx.tax_withheld_for_zra_zmw
      ) ORDER BY tx.effective_at DESC) FILTER (WHERE tx.id IS NOT NULL), '[]'::json) AS transactions
    FROM deposits d
    JOIN deposit_balances db ON db.deposit_id = d.id
    JOIN tenants t ON t.id = d.tenant_id
    LEFT JOIN rooms r ON r.id = t.room_id
    LEFT JOIN deposit_transactions tx ON tx.deposit_id = d.id
    GROUP BY d.id, db.balance_ngwee, t.full_name_enc, r.room_number
    ORDER BY t.full_name_enc NULLS LAST
  `;
  return rows;
}

export interface SmsTemplateRow {
  key: string;
  label: string;
  body_template: string;
  days_offset: number;
  is_enabled: boolean;
  updated_at: string;
}

export const DEFAULT_SMS_TEMPLATES: Array<{
  key: string;
  label: string;
  body_template: string;
  days_offset: number;
}> = [
  {
    key: 'before_due',
    label: 'Before Due Date (Tenant)',
    body_template:
      'Hi {{name}}, reminder from {{house}}: rent of {{amount}} for {{room}} is due on {{due_date}}. Thank you.',
    days_offset: 3,
  },
  {
    key: 'on_due',
    label: 'On Due Date (Tenant)',
    body_template:
      'Hi {{name}}, your rent of {{amount}} for {{room}} is due today ({{due_date}}). Please pay via MTN, Airtel, or Cash. Thank you.',
    days_offset: 0,
  },
  {
    key: 'overdue',
    label: 'Overdue Rent (Tenant, weekly)',
    body_template:
      'Hi {{name}}, your rent of {{amount}} for {{room}} is {{days_overdue}} day(s) overdue (due {{due_date}}). Please settle soon. Thank you.',
    days_offset: 3,
  },
  {
    key: 'payment_logged',
    label: 'Payment Alert (To Me)',
    body_template:
      'Payment logged: {{name}} ({{room}}) paid {{amount}} via {{method}}. Receipt: {{receipt}}.',
    days_offset: 0,
  },
];

export async function ensureDefaultSmsTemplates(sql: DbClient) {
  for (const t of DEFAULT_SMS_TEMPLATES) {
    await sql`
      INSERT INTO sms_templates (key, label, body_template, days_offset)
      VALUES (${t.key}, ${t.label}, ${t.body_template}, ${t.days_offset})
      ON CONFLICT (key) DO NOTHING
    `;
  }
}

export async function listSmsTemplates(sql: DbClient): Promise<SmsTemplateRow[]> {
  const query = () => sql`
    SELECT key, label, body_template, days_offset, is_enabled, updated_at::text
    FROM sms_templates
    ORDER BY
      CASE key
        WHEN 'before_due' THEN 1
        WHEN 'on_due' THEN 2
        WHEN 'overdue' THEN 3
        WHEN 'payment_logged' THEN 4
        ELSE 5
      END
  `;
  let rows = await query();
  const existingKeys = new Set(rows.map((r) => String(r.key)));
  if (DEFAULT_SMS_TEMPLATES.some((t) => !existingKeys.has(t.key))) {
    await ensureDefaultSmsTemplates(sql);
    rows = await query();
  }
  return rows as SmsTemplateRow[];
}

export async function updateSmsTemplate(
  sql: DbClient,
  key: string,
  input: { bodyTemplate: string; daysOffset: number; isEnabled: boolean }
): Promise<SmsTemplateRow | null> {
  const rows = await sql`
    UPDATE sms_templates
    SET
      body_template = ${input.bodyTemplate},
      days_offset = ${input.daysOffset},
      is_enabled = ${input.isEnabled},
      updated_at = NOW()
    WHERE key = ${key}
    RETURNING key, label, body_template, days_offset, is_enabled, updated_at::text
  `;
  return (rows[0] as SmsTemplateRow) ?? null;
}

export async function claimSmsLog(
  sql: DbClient,
  input: {
    tenantId: string;
    templateKey: string;
    recipientRole: 'tenant' | 'admin';
    periodKey: string;
    messageEnc: string;
  }
): Promise<string | null> {
  // Recover stale pending claims older than 10 minutes (e.g. crashed Worker)
  await sql`
    UPDATE sms_logs
    SET status = 'failed',
        error_text = COALESCE(error_text, 'Previous SMS attempt timed out')
    WHERE tenant_id = ${input.tenantId}::uuid
      AND template_key = ${input.templateKey}
      AND period_key = ${input.periodKey}
      AND status = 'pending'
      AND sent_at < NOW() - INTERVAL '10 minutes'
  `;
  const rows = await sql`
    INSERT INTO sms_logs (
      tenant_id, template_key, recipient_role, period_key, message_enc, status
    )
    VALUES (
      ${input.tenantId}::uuid,
      ${input.templateKey},
      ${input.recipientRole},
      ${input.periodKey},
      ${input.messageEnc},
      'pending'
    )
    ON CONFLICT (tenant_id, template_key, period_key)
      WHERE tenant_id IS NOT NULL AND period_key IS NOT NULL AND status IN ('pending', 'sent', 'mocked')
      DO NOTHING
    RETURNING id
  `;
  return (rows[0]?.id as string | undefined) ?? null;
}

export async function finishSmsLog(
  sql: DbClient,
  logId: string,
  input: {
    status: 'sent' | 'mocked' | 'failed';
    providerMessageId: string | null;
    errorText: string | null;
  }
) {
  await sql`
    UPDATE sms_logs
    SET status = ${input.status},
        provider_message_id = ${input.providerMessageId},
        error_text = ${input.errorText},
        sent_at = NOW()
    WHERE id = ${logId}::uuid
  `;
}

export async function listSmsLogs(sql: DbClient, limit = 40) {
  const rows = await sql`
    SELECT
      l.id,
      l.tenant_id,
      l.template_key,
      l.recipient_role,
      l.period_key,
      l.message_enc,
      l.status,
      l.provider_message_id,
      l.error_text,
      l.sent_at::text,
      t.full_name_enc
    FROM sms_logs l
    LEFT JOIN tenants t ON t.id = l.tenant_id
    ORDER BY l.sent_at DESC
    LIMIT ${limit + 1}
  `;
  const hasMore = rows.length > limit;
  return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore };
}

export async function getAdminAuthState(sql: DbClient) {
  const rows = await sql`
    SELECT failed_attempts, locked_until::text
    FROM admin_auth_state
    WHERE id = 1
  `;
  return (rows[0] as { failed_attempts: number; locked_until: string | null } | undefined) ?? {
    failed_attempts: 0,
    locked_until: null,
  };
}

export async function recordFailedAdminLogin(sql: DbClient) {
  await sql`
    INSERT INTO admin_auth_state (id, failed_attempts, locked_until, updated_at)
    VALUES (1, 1, NULL, NOW())
    ON CONFLICT (id) DO UPDATE
    SET
      failed_attempts = CASE
        WHEN admin_auth_state.locked_until IS NOT NULL AND admin_auth_state.locked_until <= NOW() THEN 1
        ELSE admin_auth_state.failed_attempts + 1
      END,
      locked_until = CASE
        WHEN (
          CASE
            WHEN admin_auth_state.locked_until IS NOT NULL AND admin_auth_state.locked_until <= NOW() THEN 1
            ELSE admin_auth_state.failed_attempts + 1
          END
        ) >= 5 THEN NOW() + INTERVAL '15 minutes'
        ELSE NULL
      END,
      updated_at = NOW()
  `;
}

export async function resetAdminAuthLock(sql: DbClient) {
  await sql`
    UPDATE admin_auth_state
    SET failed_attempts = 0, locked_until = NULL, updated_at = NOW()
    WHERE id = 1
  `;
}

export async function findActiveTenantByPhoneHash(sql: DbClient, phoneHash: string) {
  const rows = await sql`
    SELECT
      id,
      pin_hash,
      failed_pin_attempts,
      pin_locked_until::text,
      session_version
    FROM tenants
    WHERE phone_hash = ${phoneHash}
      AND is_active = TRUE
      AND deleted_at IS NULL
    LIMIT 1
  `;
  return (rows[0] as {
    id: string;
    pin_hash: string | null;
    failed_pin_attempts: number;
    pin_locked_until: string | null;
    session_version: number;
  }) ?? null;
}

export async function getActiveTenantSessionVersion(
  sql: DbClient,
  tenantId: string
): Promise<number | null> {
  const rows = await sql`
    SELECT session_version
    FROM tenants
    WHERE id = ${tenantId}::uuid
      AND is_active = TRUE
      AND deleted_at IS NULL
    LIMIT 1
  `;
  if (rows.length === 0) return null;
  return Number(rows[0].session_version);
}

export async function recordFailedPinAttempt(sql: DbClient, tenantId: string) {
  await sql`
    UPDATE tenants
    SET
      failed_pin_attempts = CASE
        WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= NOW() THEN 1
        ELSE failed_pin_attempts + 1
      END,
      pin_locked_until = CASE
        WHEN (
          CASE
            WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= NOW() THEN 1
            ELSE failed_pin_attempts + 1
          END
        ) >= 5 THEN NOW() + INTERVAL '15 minutes'
        ELSE NULL
      END
    WHERE id = ${tenantId}::uuid
  `;
}

export async function resetPinLock(sql: DbClient, tenantId: string) {
  await sql`
    UPDATE tenants
    SET failed_pin_attempts = 0, pin_locked_until = NULL
    WHERE id = ${tenantId}::uuid
  `;
}

export async function setTenantPinHash(
  sql: DbClient,
  tenantId: string,
  pinHash: string
): Promise<boolean> {
  const rows = await sql`
    UPDATE tenants
    SET
      pin_hash = ${pinHash},
      failed_pin_attempts = 0,
      pin_locked_until = NULL,
      session_version = session_version + 1
    WHERE id = ${tenantId}::uuid AND is_active = TRUE AND deleted_at IS NULL
    RETURNING id
  `;
  return rows.length > 0;
}

export async function getTenantPortalData(sql: DbClient, tenantId: string) {
  const tenantRows = await sql`
    WITH rct AS (
      SELECT COALESCE(SUM(amount_ngwee), 0)::bigint AS rent_charged_ngwee
      FROM tenant_rent_obligations
      WHERE tenant_id = ${tenantId}::uuid
    ),
    dct AS (
      SELECT COALESCE(SUM(amount_ngwee), 0)::bigint AS deposit_charged_ngwee
      FROM charges
      WHERE tenant_id = ${tenantId}::uuid AND charge_type = 'deposit'
    ),
    pt AS (
      SELECT COALESCE(SUM(amount_ngwee), 0)::bigint AS rent_paid_ngwee
      FROM (
        SELECT amount_ngwee::bigint
        FROM payments
        WHERE tenant_id = ${tenantId}::uuid AND category = 'rent' AND status = 'confirmed'
        UNION ALL
        SELECT tx.amount_ngwee
        FROM deposit_transactions tx
        JOIN deposits d ON d.id = tx.deposit_id
        WHERE d.tenant_id = ${tenantId}::uuid AND tx.transaction_type = 'forfeiture_rent'
      ) rent_settlements
    ),
    dpt AS (
      SELECT COALESCE(SUM(
        CASE
          WHEN tx.transaction_type = 'received' THEN tx.amount_ngwee
          WHEN tx.transaction_type = 'reversal' THEN -tx.amount_ngwee
          ELSE 0
        END
      ), 0)::bigint AS deposit_paid_ngwee
      FROM deposits d
      LEFT JOIN deposit_transactions tx ON tx.deposit_id = d.id
      WHERE d.tenant_id = ${tenantId}::uuid
    ),
    dht AS (
      SELECT COALESCE(SUM(balance_ngwee), 0)::bigint AS deposit_held_ngwee
      FROM deposit_balances
      WHERE tenant_id = ${tenantId}::uuid
    )
    SELECT
      t.id,
      t.room_id,
      r.room_number,
      t.full_name_enc,
      t.phone_enc,
      t.due_day,
      t.rent_override_ngwee,
      r.monthly_rent_ngwee AS room_rent_ngwee,
      t.move_in_date::text,
      rct.rent_charged_ngwee,
      pt.rent_paid_ngwee,
      dct.deposit_charged_ngwee,
      dpt.deposit_paid_ngwee,
      dht.deposit_held_ngwee
    FROM tenants t
    LEFT JOIN rooms r ON r.id = t.room_id
    CROSS JOIN rct
    CROSS JOIN dct
    CROSS JOIN pt
    CROSS JOIN dpt
    CROSS JOIN dht
    WHERE t.id = ${tenantId}::uuid
      AND t.is_active = TRUE
      AND t.deleted_at IS NULL
    LIMIT 1
  `;
  if (tenantRows.length === 0) return null;

  const [rentCharges, payments] = await Promise.all([
    sql`
      SELECT tenant_id, due_date::text, period_month::text, amount_ngwee::bigint AS amount_ngwee
      FROM tenant_rent_obligations
      WHERE tenant_id = ${tenantId}::uuid AND amount_ngwee > 0
      ORDER BY due_date ASC, created_at ASC
    `,
    sql`
      SELECT
        id,
        category,
        (paid_at AT TIME ZONE 'Africa/Lusaka')::date::text AS paid_date,
        paid_at::text,
        amount_ngwee,
        method,
        reference,
        status,
        receipt_number,
        notes,
        zra_fiscalized,
        sdc_id,
        fiscal_invoice_number,
        fiscal_signature,
        vsdc_timestamp::text,
        zra_qr_url
      FROM payments
      WHERE tenant_id = ${tenantId}::uuid
      ORDER BY paid_at DESC, created_at DESC
      LIMIT 31
    `,
  ]);

  const rawTenant = tenantRows[0];
  const hasMorePayments = payments.length > 30;
  return {
    tenant: {
      id: String(rawTenant.id),
      room_id: rawTenant.room_id === null ? null : Number(rawTenant.room_id),
      room_number: (rawTenant.room_number as string | null) ?? null,
      full_name_enc: (rawTenant.full_name_enc as string | null) ?? null,
      phone_enc: (rawTenant.phone_enc as string | null) ?? null,
      due_day: Number(rawTenant.due_day),
      rent_override_ngwee: rawTenant.rent_override_ngwee === null ? null : Number(rawTenant.rent_override_ngwee),
      room_rent_ngwee: rawTenant.room_rent_ngwee === null ? null : Number(rawTenant.room_rent_ngwee),
      move_in_date: String(rawTenant.move_in_date),
      rent_charged_ngwee: Number(rawTenant.rent_charged_ngwee || 0),
      rent_paid_ngwee: Number(rawTenant.rent_paid_ngwee || 0),
      deposit_charged_ngwee: Number(rawTenant.deposit_charged_ngwee || 0),
      deposit_paid_ngwee: Number(rawTenant.deposit_paid_ngwee || 0),
      deposit_held_ngwee: Number(rawTenant.deposit_held_ngwee || 0),
    },
    rentCharges: rentCharges.map((ch) => ({
      tenant_id: String(ch.tenant_id),
      due_date: String(ch.due_date),
      period_month: String(ch.period_month),
      amount_ngwee: Number(ch.amount_ngwee || 0),
    })),
    payments: hasMorePayments ? payments.slice(0, 30) : payments,
    hasMorePayments,
  };
}

export interface TenantSuggestionRow {
  id: string;
  tenant_id: string | null;
  category: 'maintenance' | 'billing' | 'facilities' | 'other';
  message_enc: string;
  status: 'new' | 'reviewed';
  created_at: string;
  reviewed_at: string | null;
  full_name_enc: string | null;
  room_number: string | null;
}

export async function createTenantSuggestion(
  sql: DbClient,
  input: {
    tenantId: string;
    category: TenantSuggestionRow['category'];
    messageEnc: string;
  }
) {
  const rows = await sql`
    INSERT INTO tenant_suggestions (tenant_id, category, message_enc)
    SELECT t.id, ${input.category}, ${input.messageEnc}
    FROM tenants t
    WHERE t.id = ${input.tenantId}::uuid
      AND t.is_active = TRUE
      AND t.deleted_at IS NULL
    RETURNING id, created_at::text
  `;
  return (rows[0] as { id: string; created_at: string } | undefined) ?? null;
}

export async function listTenantSuggestions(sql: DbClient): Promise<TenantSuggestionRow[]> {
  const rows = await sql`
    SELECT
      s.id,
      s.tenant_id,
      s.category,
      s.message_enc,
      s.status,
      s.created_at::text,
      s.reviewed_at::text,
      t.full_name_enc,
      r.room_number
    FROM tenant_suggestions s
    LEFT JOIN tenants t ON t.id = s.tenant_id
    LEFT JOIN rooms r ON r.id = t.room_id
    ORDER BY (s.status = 'new') DESC, s.created_at DESC
    LIMIT 200
  `;
  return rows as TenantSuggestionRow[];
}

export async function reviewTenantSuggestion(sql: DbClient, suggestionId: string): Promise<boolean> {
  const rows = await sql`
    UPDATE tenant_suggestions
    SET status = 'reviewed', reviewed_at = NOW()
    WHERE id = ${suggestionId}::uuid AND status = 'new'
    RETURNING id
  `;
  return rows.length > 0;
}

export async function getTenantReceiptById(
  sql: DbClient,
  tenantId: string,
  paymentId: string
) {
  const row = await getPaymentReceiptById(sql, paymentId);
  if (!row || row.tenant_id !== tenantId || !row.tenant_is_active || row.deleted_at !== null) {
    return null;
  }
  return row;
}

export async function getLandlordProfile(sql: DbClient) {
  const rows = await sql`
    SELECT
      legal_name,
      pacra_reg_no,
      tpin,
      zra_fiscalization_enabled,
      zra_smart_invoice_mode,
      updated_at::text
    FROM landlord_profile
    WHERE id = 1
  `;
  return rows[0] ?? null;
}

export async function updateLandlordProfile(
  sql: DbClient,
  input: {
    legalName: string | null;
    pacraRegNo: string | null;
    tpin: string | null;
    fiscalizationEnabled: boolean;
    fiscalizationMode: 'mock' | 'sandbox' | 'production';
  }
) {
  const rows = await sql`
    UPDATE landlord_profile
    SET legal_name = ${input.legalName},
        pacra_reg_no = ${input.pacraRegNo},
        tpin = ${input.tpin},
        zra_fiscalization_enabled = ${input.fiscalizationEnabled},
        zra_smart_invoice_mode = ${input.fiscalizationMode},
        updated_at = NOW()
    WHERE id = 1
    RETURNING legal_name, pacra_reg_no, tpin, zra_fiscalization_enabled,
              zra_smart_invoice_mode, updated_at::text
  `;
  return rows[0] ?? null;
}

export async function getZraMonthlyReturn(sql: DbClient, yearMonth: string) {
  const monthStart = `${yearMonth}-01`;
  const [year, month] = yearMonth.split('-').map(Number);
  const yearStart = `${year}-01-01`;
  const nextMonthDate = new Date(Date.UTC(year, month, 1));
  const nextMonthStart = `${nextMonthDate.getUTCFullYear()}-${String(nextMonthDate.getUTCMonth() + 1).padStart(2, '0')}-01`;
  const rows = await sql`
    WITH income_events AS (
      SELECT
        'payment'::text AS event_source,
        p.amount_ngwee::bigint AS amount_ngwee,
        p.tax_withheld_for_zra_zmw AS tax_zmw,
        (p.paid_at AT TIME ZONE 'Africa/Lusaka')::date AS event_date
      FROM payments p
      WHERE p.category = 'rent' AND p.status = 'confirmed'
        AND p.paid_at >= (${yearStart}::date::timestamp AT TIME ZONE 'Africa/Lusaka')
        AND p.paid_at < (${nextMonthStart}::date::timestamp AT TIME ZONE 'Africa/Lusaka')
      UNION ALL
      SELECT
        'forfeiture'::text AS event_source,
        d.amount_ngwee::bigint AS amount_ngwee,
        d.tax_withheld_for_zra_zmw AS tax_zmw,
        (d.effective_at AT TIME ZONE 'Africa/Lusaka')::date AS event_date
      FROM deposit_transactions d
      WHERE d.transaction_type = 'forfeiture_rent'
        AND d.effective_at >= (${yearStart}::date::timestamp AT TIME ZONE 'Africa/Lusaka')
        AND d.effective_at < (${nextMonthStart}::date::timestamp AT TIME ZONE 'Africa/Lusaka')
    )
    SELECT
      COALESCE(SUM(amount_ngwee) FILTER (
        WHERE event_source = 'payment'
          AND event_date >= ${monthStart}::date
          AND event_date < (${monthStart}::date + INTERVAL '1 month')::date
      ), 0)::bigint AS gross_rent_collected_ngwee,
      COALESCE(SUM(amount_ngwee) FILTER (
        WHERE event_source = 'forfeiture'
          AND event_date >= ${monthStart}::date
          AND event_date < (${monthStart}::date + INTERVAL '1 month')::date
      ), 0)::bigint AS forfeited_rent_ngwee,
      COALESCE(ROUND(SUM(tax_zmw) FILTER (
        WHERE event_date >= ${monthStart}::date
          AND event_date < (${monthStart}::date + INTERVAL '1 month')::date
      ) * 100), 0)::bigint AS tax_due_ngwee,
      COALESCE(SUM(amount_ngwee) FILTER (
        WHERE event_date >= ${yearStart}::date
          AND event_date < (${monthStart}::date + INTERVAL '1 month')::date
      ), 0)::bigint AS ytd_rent_ngwee,
      COUNT(*) FILTER (
        WHERE event_source = 'payment'
          AND event_date >= ${monthStart}::date
          AND event_date < (${monthStart}::date + INTERVAL '1 month')::date
      )::int AS payment_count
    FROM income_events
    WHERE event_date >= ${yearStart}::date
      AND event_date < ${nextMonthStart}::date
  `;
  return rows[0] as {
    gross_rent_collected_ngwee: number;
    forfeited_rent_ngwee: number;
    tax_due_ngwee: number;
    ytd_rent_ngwee: number;
    payment_count: number;
  };
}


export async function finishZraFilingReminder(
  sql: DbClient,
  returnMonth: string,
  reminderDay: number,
  input: {
    status: 'sent' | 'mocked' | 'failed';
    providerMessageId: string | null;
    errorText: string | null;
  }
) {
  await sql`
    UPDATE zra_filing_reminders
    SET status = ${input.status},
        provider_message_id = ${input.providerMessageId},
        error_text = ${input.errorText},
        sent_at = NOW()
    WHERE return_month = ${`${returnMonth}-01`}::date
      AND reminder_day = ${reminderDay}
  `;
}

export async function getPaymentFiscalizationDocument(sql: DbClient, paymentId: string) {
  const rows = await sql`
    SELECT
      p.id,
      p.category,
      p.status,
      p.receipt_number,
      p.paid_at::text,
      p.amount_ngwee,
      p.vat_amount_ngwee,
      p.zra_fiscalized,
      p.zra_fiscalization_status,
      t.full_name_enc,
      r.room_number
    FROM payments p
    JOIN tenants t ON t.id = p.tenant_id
    LEFT JOIN rooms r ON r.id = t.room_id
    WHERE p.id = ${paymentId}::uuid
  `;
  return rows[0] ?? null;
}

export async function getInvoiceFiscalizationDocument(sql: DbClient, invoiceId: string) {
  const rows = await sql`
    SELECT
      i.id,
      i.invoice_number,
      i.status,
      i.billing_period_start::text,
      i.billing_period_end::text,
      i.issued_at::text,
      i.subtotal_ngwee,
      i.vat_amount_ngwee,
      i.total_ngwee,
      i.zra_fiscalized,
      i.zra_fiscalization_status,
      t.full_name_enc,
      r.room_number,
      COALESCE(json_agg(json_build_object(
        'description', il.description,
        'amountNgwee', il.amount_ngwee,
        'vatAmountNgwee', il.vat_amount_ngwee
      )) FILTER (WHERE il.id IS NOT NULL), '[]'::json) AS lines
    FROM invoices i
    JOIN tenants t ON t.id = i.tenant_id
    LEFT JOIN rooms r ON r.id = t.room_id
    LEFT JOIN invoice_lines il ON il.invoice_id = i.id
    WHERE i.id = ${invoiceId}::uuid
    GROUP BY i.id, t.full_name_enc, r.room_number
  `;
  return rows[0] ?? null;
}

export async function beginPaymentFiscalization(sql: DbClient, paymentId: string): Promise<boolean> {
  const rows = await sql`
    UPDATE payments
    SET zra_fiscalization_status = 'processing',
        zra_fiscalization_started_at = NOW()
    WHERE id = ${paymentId}::uuid
      AND category = 'rent'
      AND status = 'confirmed'
      AND zra_fiscalized = FALSE
      AND (
        zra_fiscalization_status <> 'processing'
        OR zra_fiscalization_started_at < NOW() - INTERVAL '10 minutes'
      )
    RETURNING id
  `;
  return rows.length > 0;
}

export async function beginInvoiceFiscalization(sql: DbClient, invoiceId: string): Promise<boolean> {
  const rows = await sql`
    UPDATE invoices
    SET zra_fiscalization_status = 'processing',
        zra_fiscalization_started_at = NOW()
    WHERE id = ${invoiceId}::uuid
      AND status IN ('ISSUED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE')
      AND zra_fiscalized = FALSE
      AND (
        zra_fiscalization_status <> 'processing'
        OR zra_fiscalization_started_at < NOW() - INTERVAL '10 minutes'
      )
    RETURNING id
  `;
  return rows.length > 0;
}

export async function savePaymentFiscalization(
  sql: DbClient,
  paymentId: string,
  fields: {
    sdcId: string;
    fiscalInvoiceNumber: string;
    fiscalSignature: string;
    vsdcTimestamp: string;
    zraQrUrl: string;
  }
) {
  const rows = await sql`
    UPDATE payments
    SET zra_fiscalized = TRUE,
        sdc_id = ${fields.sdcId},
        fiscal_invoice_number = ${fields.fiscalInvoiceNumber},
        fiscal_signature = ${fields.fiscalSignature},
        vsdc_timestamp = ${fields.vsdcTimestamp}::timestamptz,
        zra_qr_url = ${fields.zraQrUrl},
        zra_fiscalization_status = 'fiscalized',
        zra_fiscalization_started_at = NULL
    WHERE id = ${paymentId}::uuid
      AND status = 'confirmed'
      AND zra_fiscalized = FALSE
      AND zra_fiscalization_status = 'processing'
    RETURNING id
  `;
  return rows.length > 0;
}

export async function saveInvoiceFiscalization(
  sql: DbClient,
  invoiceId: string,
  fields: {
    sdcId: string;
    fiscalInvoiceNumber: string;
    fiscalSignature: string;
    vsdcTimestamp: string;
    zraQrUrl: string;
  }
) {
  const rows = await sql`
    UPDATE invoices
    SET zra_fiscalized = TRUE,
        sdc_id = ${fields.sdcId},
        fiscal_invoice_number = ${fields.fiscalInvoiceNumber},
        fiscal_signature = ${fields.fiscalSignature},
        vsdc_timestamp = ${fields.vsdcTimestamp}::timestamptz,
        zra_qr_url = ${fields.zraQrUrl},
        zra_fiscalization_status = 'fiscalized',
        zra_fiscalization_started_at = NULL
    WHERE id = ${invoiceId}::uuid
      AND zra_fiscalized = FALSE
      AND zra_fiscalization_status = 'processing'
    RETURNING id
  `;
  return rows.length > 0;
}

export async function failPaymentFiscalization(sql: DbClient, paymentId: string) {
  await sql`
    UPDATE payments
    SET zra_fiscalization_status = 'failed',
        zra_fiscalization_started_at = NULL
    WHERE id = ${paymentId}::uuid AND zra_fiscalization_status = 'processing'
  `;
}

export async function failInvoiceFiscalization(sql: DbClient, invoiceId: string) {
  await sql`
    UPDATE invoices
    SET zra_fiscalization_status = 'failed',
        zra_fiscalization_started_at = NULL
    WHERE id = ${invoiceId}::uuid AND zra_fiscalization_status = 'processing'
  `;
}

export async function claimZraFilingReminder(
  sql: DbClient,
  returnMonth: string,
  reminderDay: number,
  messageEnc: string
): Promise<boolean> {
  const rows = await sql`
    INSERT INTO zra_filing_reminders (return_month, reminder_day, status, message_enc, created_at)
    VALUES (${`${returnMonth}-01`}::date, ${reminderDay}, 'pending', ${messageEnc}, NOW())
    ON CONFLICT (return_month, reminder_day) DO UPDATE
    SET status = 'pending',
        message_enc = EXCLUDED.message_enc,
        provider_message_id = NULL,
        error_text = NULL,
        created_at = NOW(),
        sent_at = NULL
    WHERE zra_filing_reminders.status = 'failed'
       OR (
         zra_filing_reminders.status = 'pending'
         AND zra_filing_reminders.created_at < NOW() - INTERVAL '10 minutes'
       )
    RETURNING id
  `;
  return rows.length > 0;
}

export async function listZraFilingReminders(sql: DbClient, limit = 24) {
  return sql`
    SELECT
      id,
      to_char(return_month, 'YYYY-MM') AS return_month,
      reminder_day,
      status,
      message_enc,
      provider_message_id,
      error_text,
      created_at::text,
      sent_at::text
    FROM zra_filing_reminders
    ORDER BY return_month DESC, reminder_day DESC
    LIMIT ${limit}
  `;
}

