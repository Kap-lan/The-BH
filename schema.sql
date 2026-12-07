CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SEQUENCE IF NOT EXISTS receipt_seq START 1;

-- 1. ROOMS
CREATE TABLE IF NOT EXISTS rooms (
  id                    SERIAL PRIMARY KEY,
  room_number           TEXT NOT NULL UNIQUE,
  capacity              INTEGER NOT NULL DEFAULT 4 CHECK (capacity > 0),
  monthly_rent_ngwee    INTEGER NOT NULL CHECK (monthly_rent_ngwee > 0),
  default_deposit_ngwee INTEGER NOT NULL DEFAULT 0 CHECK (default_deposit_ngwee >= 0),
  notes                 TEXT,
  is_active             BOOLEAN NOT NULL DEFAULT TRUE,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. TENANTS (PII encrypted at app layer; anonymized on delete)
CREATE TABLE IF NOT EXISTS tenants (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id             INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
  full_name_enc       TEXT,
  phone_enc           TEXT,
  phone_hash          TEXT UNIQUE,
  pin_hash            TEXT,
  failed_pin_attempts INTEGER NOT NULL DEFAULT 0,
  pin_locked_until    TIMESTAMPTZ,
  session_version     INTEGER NOT NULL DEFAULT 1,
  due_day             INTEGER NOT NULL DEFAULT 8 CHECK (due_day BETWEEN 1 AND 28),
  rent_override_ngwee INTEGER CHECK (rent_override_ngwee > 0),
  move_in_date        DATE NOT NULL DEFAULT CURRENT_DATE,
  move_out_date       DATE,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  deleted_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Safe migration for existing databases created before Tenant Portal auth
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS pin_hash TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS failed_pin_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS pin_locked_until TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS admin_auth_state (
  id              SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until    TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO admin_auth_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS tenant_suggestions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID REFERENCES tenants(id) ON DELETE SET NULL,
  category    TEXT NOT NULL CHECK (category IN ('maintenance', 'billing', 'facilities', 'other')),
  message_enc TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'reviewed')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  CHECK ((status = 'new' AND reviewed_at IS NULL) OR (status = 'reviewed' AND reviewed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_tenant_suggestions_status_created
  ON tenant_suggestions (status, created_at DESC);

CREATE TABLE IF NOT EXISTS landlord_profile (
  id                         SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  legal_name                 TEXT,
  pacra_reg_no               TEXT,
  tpin                       TEXT CHECK (tpin IS NULL OR tpin ~ '^[0-9]{10}$'),
  zra_fiscalization_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
  zra_smart_invoice_mode     TEXT NOT NULL DEFAULT 'mock'
                             CHECK (zra_smart_invoice_mode IN ('mock', 'sandbox', 'production')),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO landlord_profile (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS leases (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  room_id             INTEGER NOT NULL REFERENCES rooms(id) ON DELETE RESTRICT,
  start_date          DATE NOT NULL,
  end_date            DATE,
  monthly_rent_ngwee  INTEGER NOT NULL CHECK (monthly_rent_ngwee > 0),
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_date IS NULL OR end_date >= start_date)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_leases_one_active_per_tenant
  ON leases (tenant_id) WHERE status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS idx_leases_tenant_start_date
  ON leases (tenant_id, start_date);

INSERT INTO leases (tenant_id, room_id, start_date, end_date, monthly_rent_ngwee, status)
SELECT
  t.id,
  t.room_id,
  t.move_in_date,
  CASE
    WHEN t.move_out_date >= t.move_in_date THEN t.move_out_date
    WHEN t.move_out_date IS NULL THEN NULL
    ELSE t.move_in_date
  END,
  COALESCE(t.rent_override_ngwee, r.monthly_rent_ngwee),
  CASE WHEN t.is_active AND t.deleted_at IS NULL THEN 'active' ELSE 'ended' END
FROM tenants t
JOIN rooms r ON r.id = t.room_id
ON CONFLICT (tenant_id, start_date) DO NOTHING;

CREATE OR REPLACE FUNCTION record_tenant_lease_on_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
DECLARE
  lease_rent_ngwee INTEGER;
BEGIN
  IF NEW.room_id IS NOT NULL THEN
    SELECT COALESCE(NEW.rent_override_ngwee, r.monthly_rent_ngwee)
    INTO lease_rent_ngwee
    FROM rooms r
    WHERE r.id = NEW.room_id;

    INSERT INTO leases (
      tenant_id, room_id, start_date, end_date, monthly_rent_ngwee, status
    )
    VALUES (
      NEW.id,
      NEW.room_id,
      NEW.move_in_date,
      CASE
        WHEN NEW.is_active AND NEW.deleted_at IS NULL THEN NULL
        ELSE GREATEST(COALESCE(NEW.move_out_date, CURRENT_DATE), NEW.move_in_date)
      END,
      lease_rent_ngwee,
      CASE WHEN NEW.is_active AND NEW.deleted_at IS NULL THEN 'active' ELSE 'ended' END
    );
  END IF;
  RETURN NEW;
END
$function$;

DROP TRIGGER IF EXISTS trg_record_tenant_lease_on_insert ON tenants;
CREATE TRIGGER trg_record_tenant_lease_on_insert
AFTER INSERT ON tenants
FOR EACH ROW EXECUTE FUNCTION record_tenant_lease_on_insert();

CREATE OR REPLACE FUNCTION close_tenant_lease_on_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.room_id IS NULL OR NOT NEW.is_active OR NEW.deleted_at IS NOT NULL THEN
    UPDATE leases
    SET status = 'ended',
        end_date = GREATEST(COALESCE(NEW.move_out_date, CURRENT_DATE), start_date)
    WHERE tenant_id = NEW.id AND status = 'active';
  END IF;
  RETURN NEW;
END
$function$;

DROP TRIGGER IF EXISTS trg_close_tenant_lease_on_update ON tenants;
CREATE TRIGGER trg_close_tenant_lease_on_update
AFTER UPDATE OF room_id, move_out_date, is_active, deleted_at ON tenants
FOR EACH ROW EXECUTE FUNCTION close_tenant_lease_on_update();

-- 3. CHARGES (Monthly rent due & security deposits)
CREATE TABLE IF NOT EXISTS charges (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  room_id       INTEGER NOT NULL REFERENCES rooms(id),
  charge_type   TEXT NOT NULL DEFAULT 'rent' CHECK (charge_type IN ('rent', 'deposit')),
  period_month  DATE NOT NULL,
  due_date      DATE NOT NULL,
  amount_ngwee  INTEGER NOT NULL CHECK (amount_ngwee > 0),
  description   TEXT NOT NULL DEFAULT 'Monthly Rent',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_charges_unique_rent_month
  ON charges (tenant_id, period_month)
  WHERE charge_type = 'rent';

CREATE UNIQUE INDEX IF NOT EXISTS idx_charges_unique_deposit
  ON charges (tenant_id)
  WHERE charge_type = 'deposit';

-- 4. PAYMENTS (Gateway-ready: manual now, Lenco collections & webhooks later)
CREATE TABLE IF NOT EXISTS payments (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  charge_id      UUID REFERENCES charges(id) ON DELETE SET NULL,
  category       TEXT NOT NULL DEFAULT 'rent' CHECK (category IN ('rent', 'deposit')),
  currency_code  CHAR(3) NOT NULL DEFAULT 'ZMW' CHECK (currency_code = 'ZMW'),
  paid_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  amount_ngwee   INTEGER NOT NULL CHECK (amount_ngwee > 0),
  method         TEXT NOT NULL CHECK (method IN ('mtn', 'airtel', 'cash')),
  reference      TEXT,
  provider       TEXT NOT NULL DEFAULT 'manual',
  external_id    TEXT UNIQUE,
  status         TEXT NOT NULL DEFAULT 'confirmed'
                 CHECK (status IN ('pending', 'confirmed', 'failed', 'reversed')),
  receipt_number TEXT NOT NULL UNIQUE,
  notes          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tenants_room_active
  ON tenants (room_id)
  WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_charges_tenant_type
  ON charges (tenant_id, charge_type, due_date);

CREATE INDEX IF NOT EXISTS idx_payments_tenant_cat
  ON payments (tenant_id, category, status, paid_at DESC);

CREATE INDEX IF NOT EXISTS idx_payments_confirmed_rent_paid_at
  ON payments (paid_at)
  WHERE category = 'rent' AND status = 'confirmed';

-- 5. SMS TEMPLATES & LOGS (Editable reminders + deduplicated cron sends)
CREATE TABLE IF NOT EXISTS sms_templates (
  key           TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  body_template TEXT NOT NULL,
  days_offset   INTEGER NOT NULL DEFAULT 0,
  is_enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sms_logs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID REFERENCES tenants(id) ON DELETE SET NULL,
  template_key        TEXT NOT NULL,
  recipient_role      TEXT NOT NULL CHECK (recipient_role IN ('tenant', 'admin')),
  period_key          TEXT,
  message_enc         TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'mocked', 'failed')),
  provider_message_id TEXT,
  error_text          TEXT,
  sent_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Safe migration to allow atomic 'pending' SMS claims on existing databases
ALTER TABLE sms_logs DROP CONSTRAINT IF EXISTS sms_logs_status_check;
ALTER TABLE sms_logs
  ADD CONSTRAINT sms_logs_status_check
  CHECK (status IN ('pending', 'sent', 'mocked', 'failed'));

DROP INDEX IF EXISTS idx_sms_logs_dedupe;
CREATE UNIQUE INDEX idx_sms_logs_dedupe
  ON sms_logs (tenant_id, template_key, period_key)
  WHERE tenant_id IS NOT NULL AND period_key IS NOT NULL AND status IN ('pending', 'sent', 'mocked');

CREATE INDEX IF NOT EXISTS idx_sms_logs_sent_at
  ON sms_logs (sent_at DESC);

-- 6. VERSIONED ZRA TAX CONFIGURATION
CREATE TABLE IF NOT EXISTS tax_configs (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  effective_from                DATE NOT NULL UNIQUE,
  residential_vat_basis_points  INTEGER NOT NULL DEFAULT 0 CHECK (residential_vat_basis_points BETWEEN 0 AND 10000),
  commercial_vat_basis_points   INTEGER NOT NULL CHECK (commercial_vat_basis_points BETWEEN 0 AND 10000),
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tax_config_bands (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tax_config_id       UUID NOT NULL REFERENCES tax_configs(id) ON DELETE RESTRICT,
  band_order          INTEGER NOT NULL CHECK (band_order > 0),
  lower_bound_ngwee   BIGINT NOT NULL CHECK (lower_bound_ngwee >= 0),
  upper_bound_ngwee   BIGINT CHECK (upper_bound_ngwee > lower_bound_ngwee),
  rate_basis_points   INTEGER NOT NULL CHECK (rate_basis_points BETWEEN 0 AND 10000),
  UNIQUE (tax_config_id, band_order),
  UNIQUE (tax_config_id, lower_bound_ngwee)
);

INSERT INTO tax_configs (effective_from, residential_vat_basis_points, commercial_vat_basis_points)
VALUES ('2026-01-01', 0, 1600), ('2027-01-01', 0, 1650)
ON CONFLICT (effective_from) DO NOTHING;

INSERT INTO tax_config_bands (tax_config_id, band_order, lower_bound_ngwee, upper_bound_ngwee, rate_basis_points)
SELECT id, 1, 0, 3000000, 0 FROM tax_configs WHERE effective_from = '2026-01-01'
ON CONFLICT (tax_config_id, band_order) DO NOTHING;
INSERT INTO tax_config_bands (tax_config_id, band_order, lower_bound_ngwee, upper_bound_ngwee, rate_basis_points)
SELECT id, 2, 3000000, 80000000, 400 FROM tax_configs WHERE effective_from = '2026-01-01'
ON CONFLICT (tax_config_id, band_order) DO NOTHING;
INSERT INTO tax_config_bands (tax_config_id, band_order, lower_bound_ngwee, upper_bound_ngwee, rate_basis_points)
SELECT id, 3, 80000000, NULL, 1600 FROM tax_configs WHERE effective_from = '2026-01-01'
ON CONFLICT (tax_config_id, band_order) DO NOTHING;

INSERT INTO tax_config_bands (tax_config_id, band_order, lower_bound_ngwee, upper_bound_ngwee, rate_basis_points)
SELECT id, 1, 0, 3000000, 0 FROM tax_configs WHERE effective_from = '2027-01-01'
ON CONFLICT (tax_config_id, band_order) DO NOTHING;
INSERT INTO tax_config_bands (tax_config_id, band_order, lower_bound_ngwee, upper_bound_ngwee, rate_basis_points)
SELECT id, 2, 3000000, 80000000, 400 FROM tax_configs WHERE effective_from = '2027-01-01'
ON CONFLICT (tax_config_id, band_order) DO NOTHING;
INSERT INTO tax_config_bands (tax_config_id, band_order, lower_bound_ngwee, upper_bound_ngwee, rate_basis_points)
SELECT id, 3, 80000000, NULL, 1600 FROM tax_configs WHERE effective_from = '2027-01-01'
ON CONFLICT (tax_config_id, band_order) DO NOTHING;

-- 7. INVOICES AND CREDIT NOTES
CREATE TABLE IF NOT EXISTS invoices (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  source_charge_id      UUID UNIQUE REFERENCES charges(id) ON DELETE RESTRICT,
  invoice_number        TEXT UNIQUE,
  invoice_year          INTEGER,
  billing_period_start  DATE NOT NULL,
  billing_period_end    DATE NOT NULL,
  due_date              DATE NOT NULL,
  currency_code         CHAR(3) NOT NULL DEFAULT 'ZMW' CHECK (currency_code = 'ZMW'),
  status                TEXT NOT NULL DEFAULT 'DRAFT'
                        CHECK (status IN ('DRAFT', 'ISSUED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE', 'VOIDED_BY_CREDIT_NOTE')),
  subtotal_ngwee        BIGINT NOT NULL DEFAULT 0 CHECK (subtotal_ngwee >= 0),
  vat_amount_ngwee      BIGINT NOT NULL DEFAULT 0 CHECK (vat_amount_ngwee >= 0),
  total_ngwee           BIGINT NOT NULL DEFAULT 0 CHECK (total_ngwee >= 0),
  issued_at             TIMESTAMPTZ,
  zra_fiscalized        BOOLEAN NOT NULL DEFAULT FALSE,
  sdc_id                TEXT,
  fiscal_invoice_number TEXT,
  fiscal_signature      TEXT,
  vsdc_timestamp        TIMESTAMPTZ,
  zra_qr_url             TEXT,
  zra_fiscalization_status TEXT NOT NULL DEFAULT 'not_started'
                          CHECK (zra_fiscalization_status IN ('not_started', 'processing', 'failed', 'fiscalized')),
  zra_fiscalization_started_at TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (billing_period_end >= billing_period_start),
  CHECK ((status = 'DRAFT' AND invoice_number IS NULL AND invoice_year IS NULL AND issued_at IS NULL)
      OR (status <> 'DRAFT' AND invoice_number IS NOT NULL AND invoice_year IS NOT NULL AND issued_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS invoice_number_counters (
  invoice_year  INTEGER PRIMARY KEY,
  last_number   INTEGER NOT NULL DEFAULT 0 CHECK (last_number >= 0)
);

DROP INDEX IF EXISTS idx_invoices_tenant_billing_period;
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_tenant_billing_period
  ON invoices (tenant_id, billing_period_start, billing_period_end)
  WHERE source_charge_id IS NOT NULL AND status <> 'VOIDED_BY_CREDIT_NOTE';

CREATE TABLE IF NOT EXISTS invoice_lines (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id            UUID NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  source_charge_id      UUID UNIQUE REFERENCES charges(id) ON DELETE RESTRICT,
  line_type             TEXT NOT NULL CHECK (line_type IN ('rent', 'deposit', 'commercial_addon', 'other')),
  description           TEXT NOT NULL,
  amount_ngwee          BIGINT NOT NULL CHECK (amount_ngwee > 0),
  vat_amount_ngwee      BIGINT NOT NULL DEFAULT 0 CHECK (vat_amount_ngwee >= 0),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE VIEW invoice_line_items AS
  SELECT * FROM invoice_lines;

CREATE OR REPLACE FUNCTION create_invoice_draft_with_lines(
  p_tenant_id UUID,
  p_period_start DATE,
  p_period_end DATE,
  p_due_date DATE,
  p_lines JSONB
)
RETURNS SETOF invoices
LANGUAGE plpgsql
AS $function$
DECLARE
  invoice_row invoices%ROWTYPE;
  line_row RECORD;
BEGIN
  IF p_period_end < p_period_start THEN
    RAISE EXCEPTION 'Billing period end date cannot be earlier than start date';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM tenants WHERE id = p_tenant_id AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Tenant not found or has been removed';
  END IF;

  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' THEN
    RAISE EXCEPTION 'Invoice lines must be a JSON array';
  END IF;

  IF jsonb_array_length(p_lines) = 0 OR jsonb_array_length(p_lines) > 50 THEN
    RAISE EXCEPTION 'Add between 1 and 50 invoice lines';
  END IF;

  INSERT INTO invoices (tenant_id, billing_period_start, billing_period_end, due_date)
  VALUES (p_tenant_id, p_period_start, p_period_end, p_due_date)
  RETURNING * INTO invoice_row;

  FOR line_row IN
    SELECT * FROM jsonb_to_recordset(p_lines) AS line(line_type TEXT, description TEXT, amount_ngwee BIGINT)
  LOOP
    INSERT INTO invoice_lines (invoice_id, line_type, description, amount_ngwee)
    VALUES (invoice_row.id, line_row.line_type, line_row.description, line_row.amount_ngwee);
  END LOOP;

  RETURN NEXT invoice_row;
END
$function$;

CREATE OR REPLACE FUNCTION delete_draft_invoice(p_invoice_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $function$
DECLARE
  invoice_status TEXT;
BEGIN
  SELECT status INTO invoice_status
  FROM invoices
  WHERE id = p_invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  IF invoice_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Issued invoices cannot be deleted';
  END IF;

  DELETE FROM invoice_lines WHERE invoice_id = p_invoice_id;
  DELETE FROM invoices WHERE id = p_invoice_id;
  RETURN TRUE;
END
$function$;

CREATE TABLE IF NOT EXISTS credit_notes (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id            UUID NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  credit_note_number    TEXT UNIQUE,
  credit_note_year      INTEGER,
  status                TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ISSUED')),
  currency_code         CHAR(3) NOT NULL DEFAULT 'ZMW' CHECK (currency_code = 'ZMW'),
  amount_ngwee          BIGINT NOT NULL CHECK (amount_ngwee > 0),
  vat_amount_ngwee      BIGINT NOT NULL DEFAULT 0 CHECK (vat_amount_ngwee >= 0),
  reason                TEXT NOT NULL,
  issued_at             TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((status = 'DRAFT' AND credit_note_number IS NULL AND credit_note_year IS NULL AND issued_at IS NULL)
      OR (status = 'ISSUED' AND credit_note_number IS NOT NULL AND credit_note_year IS NOT NULL AND issued_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS credit_note_number_counters (
  credit_note_year  INTEGER PRIMARY KEY,
  last_number       INTEGER NOT NULL DEFAULT 0 CHECK (last_number >= 0)
);

CREATE TABLE IF NOT EXISTS invoice_payment_allocations (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id      UUID NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  payment_id      UUID NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  amount_ngwee    BIGINT NOT NULL CHECK (amount_ngwee > 0),
  reversed_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (invoice_id, payment_id)
);

ALTER TABLE invoice_payment_allocations
  ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ;

-- 8. SEPARATE REFUNDABLE DEPOSIT LEDGER AND OPERATING EXPENSES
CREATE TABLE IF NOT EXISTS deposits (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE RESTRICT,
  expected_amount_ngwee BIGINT NOT NULL DEFAULT 0 CHECK (expected_amount_ngwee >= 0),
  currency_code         CHAR(3) NOT NULL DEFAULT 'ZMW' CHECK (currency_code = 'ZMW'),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION create_tenant_with_initial_charges(
  p_room_id INTEGER,
  p_full_name_enc TEXT,
  p_phone_enc TEXT,
  p_phone_hash TEXT,
  p_pin_hash TEXT,
  p_due_day INTEGER,
  p_rent_override_ngwee INTEGER,
  p_move_in_date DATE,
  p_charge_deposit_ngwee INTEGER,
  p_charge_first_month_rent BOOLEAN
)
RETURNS SETOF tenants
LANGUAGE plpgsql
AS $function$
DECLARE
  room_row rooms%ROWTYPE;
  tenant_row tenants%ROWTYPE;
  occupied_count INTEGER;
  rent_amount INTEGER;
BEGIN
  SELECT * INTO room_row
  FROM rooms
  WHERE id = p_room_id AND is_active = TRUE
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Selected room not found';
  END IF;

  SELECT COUNT(*)::INTEGER INTO occupied_count
  FROM tenants
  WHERE room_id = p_room_id AND is_active = TRUE AND deleted_at IS NULL;

  IF occupied_count >= room_row.capacity THEN
    RAISE EXCEPTION 'Room is already full (%/% beds occupied)', occupied_count, room_row.capacity;
  END IF;

  INSERT INTO tenants (
    room_id, full_name_enc, phone_enc, phone_hash, pin_hash, due_day, rent_override_ngwee, move_in_date
  )
  VALUES (
    p_room_id, p_full_name_enc, p_phone_enc, p_phone_hash, p_pin_hash,
    p_due_day, p_rent_override_ngwee, p_move_in_date
  )
  RETURNING * INTO tenant_row;

  IF p_charge_deposit_ngwee > 0 THEN
    INSERT INTO charges (
      tenant_id, room_id, charge_type, period_month, due_date, amount_ngwee, description
    )
    VALUES (
      tenant_row.id, p_room_id, 'deposit',
      date_trunc('month', p_move_in_date)::DATE, p_move_in_date,
      p_charge_deposit_ngwee, 'Security Deposit'
    );

    INSERT INTO deposits (tenant_id, expected_amount_ngwee)
    VALUES (tenant_row.id, p_charge_deposit_ngwee);
  END IF;

  IF p_charge_first_month_rent THEN
    rent_amount := COALESCE(p_rent_override_ngwee, room_row.monthly_rent_ngwee);
    INSERT INTO charges (
      tenant_id, room_id, charge_type, period_month, due_date, amount_ngwee, description
    )
    VALUES (
      tenant_row.id,
      p_room_id,
      'rent',
      date_trunc('month', p_move_in_date)::DATE,
      make_date(EXTRACT(YEAR FROM p_move_in_date)::INTEGER, EXTRACT(MONTH FROM p_move_in_date)::INTEGER, p_due_day),
      rent_amount,
      'Monthly Rent'
    );
  END IF;

  RETURN NEXT tenant_row;
END
$function$;

CREATE TABLE IF NOT EXISTS deposit_transactions (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deposit_id               UUID NOT NULL REFERENCES deposits(id) ON DELETE RESTRICT,
  transaction_type         TEXT NOT NULL
                           CHECK (transaction_type IN ('received', 'reversal', 'refund', 'forfeiture_rent', 'forfeiture_damages')),
  currency_code            CHAR(3) NOT NULL DEFAULT 'ZMW' CHECK (currency_code = 'ZMW'),
  amount_ngwee             BIGINT NOT NULL CHECK (amount_ngwee > 0),
  effective_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  payment_id                UUID REFERENCES payments(id) ON DELETE RESTRICT,
  reverses_transaction_id   UUID REFERENCES deposit_transactions(id) ON DELETE RESTRICT,
  ytd_rent_after_zmw        NUMERIC(18, 2) NOT NULL DEFAULT 0,
  tax_withheld_for_zra_zmw  NUMERIC(18, 2) NOT NULL DEFAULT 0,
  net_landlord_cash_zmw     NUMERIC(18, 2) NOT NULL DEFAULT 0,
  tax_config_id             UUID REFERENCES tax_configs(id) ON DELETE RESTRICT,
  notes                     TEXT,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_deposit_forfeiture_rent_effective_at
  ON deposit_transactions (effective_at)
  WHERE transaction_type = 'forfeiture_rent';

CREATE TABLE IF NOT EXISTS invoice_deposit_allocations (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id               UUID NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  deposit_transaction_id   UUID NOT NULL REFERENCES deposit_transactions(id) ON DELETE RESTRICT,
  amount_ngwee             BIGINT NOT NULL CHECK (amount_ngwee > 0),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (invoice_id, deposit_transaction_id)
);

ALTER TABLE deposit_transactions
  ADD COLUMN IF NOT EXISTS currency_code CHAR(3) NOT NULL DEFAULT 'ZMW' CHECK (currency_code = 'ZMW'),
  ADD COLUMN IF NOT EXISTS ytd_rent_after_zmw NUMERIC(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_withheld_for_zra_zmw NUMERIC(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS net_landlord_cash_zmw NUMERIC(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_config_id UUID REFERENCES tax_configs(id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_deposit_transactions_payment_type
  ON deposit_transactions (payment_id, transaction_type)
  WHERE payment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS landlord_expenses (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  currency_code  CHAR(3) NOT NULL DEFAULT 'ZMW' CHECK (currency_code = 'ZMW'),
  expense_date   DATE NOT NULL,
  category       TEXT NOT NULL,
  amount_ngwee   BIGINT NOT NULL CHECK (amount_ngwee > 0),
  notes          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_landlord_expenses_date
  ON landlord_expenses (expense_date);

ALTER TABLE landlord_expenses
  ADD COLUMN IF NOT EXISTS currency_code CHAR(3) NOT NULL DEFAULT 'ZMW'
    CHECK (currency_code = 'ZMW');

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS ytd_rent_after_zmw NUMERIC(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_withheld_for_zra_zmw NUMERIC(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS net_landlord_cash_zmw NUMERIC(18, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_config_id UUID REFERENCES tax_configs(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS vat_amount_ngwee BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS currency_code CHAR(3) NOT NULL DEFAULT 'ZMW'
    CHECK (currency_code = 'ZMW'),
  ADD COLUMN IF NOT EXISTS zra_fiscalized BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS sdc_id TEXT,
  ADD COLUMN IF NOT EXISTS fiscal_invoice_number TEXT,
  ADD COLUMN IF NOT EXISTS fiscal_signature TEXT,
  ADD COLUMN IF NOT EXISTS vsdc_timestamp TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS zra_qr_url TEXT,
  ADD COLUMN IF NOT EXISTS zra_fiscalization_status TEXT NOT NULL DEFAULT 'not_started'
    CHECK (zra_fiscalization_status IN ('not_started', 'processing', 'failed', 'fiscalized')),
  ADD COLUMN IF NOT EXISTS zra_fiscalization_started_at TIMESTAMPTZ;

ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS zra_fiscalized BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS sdc_id TEXT,
  ADD COLUMN IF NOT EXISTS fiscal_invoice_number TEXT,
  ADD COLUMN IF NOT EXISTS fiscal_signature TEXT,
  ADD COLUMN IF NOT EXISTS vsdc_timestamp TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS zra_qr_url TEXT,
  ADD COLUMN IF NOT EXISTS zra_fiscalization_status TEXT NOT NULL DEFAULT 'not_started'
    CHECK (zra_fiscalization_status IN ('not_started', 'processing', 'failed', 'fiscalized')),
  ADD COLUMN IF NOT EXISTS zra_fiscalization_started_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS zra_filing_reminders (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_month          DATE NOT NULL,
  reminder_day          INTEGER NOT NULL CHECK (reminder_day IN (1, 10, 13)),
  status                TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'sent', 'mocked', 'failed')),
  message_enc           TEXT NOT NULL,
  provider_message_id   TEXT,
  error_text            TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at               TIMESTAMPTZ,
  UNIQUE (return_month, reminder_day)
);

CREATE OR REPLACE FUNCTION protect_confirmed_payment_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('confirmed', 'reversed') THEN
      RAISE EXCEPTION 'Confirmed or reversed payments cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status = 'reversed' AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.paid_at IS DISTINCT FROM OLD.paid_at
       OR NEW.amount_ngwee IS DISTINCT FROM OLD.amount_ngwee
       OR NEW.method IS DISTINCT FROM OLD.method
       OR NEW.currency_code IS DISTINCT FROM OLD.currency_code
       OR NEW.reference IS DISTINCT FROM OLD.reference
       OR NEW.provider IS DISTINCT FROM OLD.provider
       OR NEW.receipt_number IS DISTINCT FROM OLD.receipt_number
  ) THEN
    RAISE EXCEPTION 'Reversed payments are immutable';
  END IF;

  IF OLD.status = 'confirmed' AND NEW.status = 'reversed'
      AND (OLD.zra_fiscalized OR OLD.zra_fiscalization_status = 'processing') THEN
    RAISE EXCEPTION 'Fiscalized or processing receipts require resolution before reversal';
  END IF;

  IF OLD.zra_fiscalized = TRUE AND (
       NEW.zra_fiscalized IS DISTINCT FROM OLD.zra_fiscalized
       OR NEW.zra_fiscalization_status IS DISTINCT FROM OLD.zra_fiscalization_status
       OR NEW.zra_fiscalization_started_at IS DISTINCT FROM OLD.zra_fiscalization_started_at
       OR NEW.sdc_id IS DISTINCT FROM OLD.sdc_id
       OR NEW.fiscal_invoice_number IS DISTINCT FROM OLD.fiscal_invoice_number
       OR NEW.fiscal_signature IS DISTINCT FROM OLD.fiscal_signature
       OR NEW.vsdc_timestamp IS DISTINCT FROM OLD.vsdc_timestamp
       OR NEW.zra_qr_url IS DISTINCT FROM OLD.zra_qr_url
  ) THEN
    RAISE EXCEPTION 'Fiscalized ZRA receipt details cannot be modified';
  END IF;

  IF OLD.status = 'confirmed' AND (
       NEW.status NOT IN ('confirmed', 'reversed')
       OR (OLD.zra_fiscalized = TRUE AND NEW.status = 'reversed')
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.paid_at IS DISTINCT FROM OLD.paid_at
       OR NEW.amount_ngwee IS DISTINCT FROM OLD.amount_ngwee
       OR NEW.method IS DISTINCT FROM OLD.method
       OR NEW.currency_code IS DISTINCT FROM OLD.currency_code
       OR NEW.reference IS DISTINCT FROM OLD.reference
       OR NEW.provider IS DISTINCT FROM OLD.provider
       OR NEW.receipt_number IS DISTINCT FROM OLD.receipt_number
  ) THEN
    RAISE EXCEPTION 'Confirmed payment details cannot be changed; reverse the payment instead';
  END IF;

  RETURN NEW;
END
$function$;

DROP TRIGGER IF EXISTS trg_protect_confirmed_payment_immutability ON payments;
CREATE TRIGGER trg_protect_confirmed_payment_immutability
BEFORE UPDATE OR DELETE ON payments
FOR EACH ROW EXECUTE FUNCTION protect_confirmed_payment_immutability();

CREATE OR REPLACE FUNCTION rental_tax_liability_ngwee(p_ytd_rent_ngwee BIGINT, p_payment_date DATE)
RETURNS BIGINT
LANGUAGE SQL
STABLE
AS $function$
  SELECT COALESCE(ROUND(SUM(
    GREATEST(
      0,
      LEAST(p_ytd_rent_ngwee, COALESCE(b.upper_bound_ngwee, p_ytd_rent_ngwee)) - b.lower_bound_ngwee
    )::numeric * b.rate_basis_points / 10000.0
  )), 0)::BIGINT
  FROM tax_configs c
  JOIN tax_config_bands b ON b.tax_config_id = c.id
  WHERE c.id = (
    SELECT id
    FROM tax_configs
    WHERE effective_from <= p_payment_date
    ORDER BY effective_from DESC
    LIMIT 1
  )
$function$;

CREATE OR REPLACE FUNCTION recalculate_rental_tax_year(p_tax_year INTEGER)
RETURNS VOID
LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(62041, p_tax_year);

  WITH income_events AS (
    SELECT
      p.id,
      'payment'::TEXT AS event_source,
      p.amount_ngwee::BIGINT AS amount_ngwee,
      p.paid_at AS event_at
    FROM payments p
    WHERE p.category = 'rent'
      AND p.status = 'confirmed'
      AND EXTRACT(YEAR FROM p.paid_at AT TIME ZONE 'Africa/Lusaka')::INTEGER = p_tax_year
    UNION ALL
    SELECT
      d.id,
      'deposit_forfeiture'::TEXT AS event_source,
      d.amount_ngwee::BIGINT AS amount_ngwee,
      d.effective_at AS event_at
    FROM deposit_transactions d
    WHERE d.transaction_type = 'forfeiture_rent'
      AND EXTRACT(YEAR FROM d.effective_at AT TIME ZONE 'Africa/Lusaka')::INTEGER = p_tax_year
  ),
  ordered_events AS (
    SELECT
      e.*,
      (e.event_at AT TIME ZONE 'Africa/Lusaka')::DATE AS event_date,
      SUM(e.amount_ngwee) OVER (
        ORDER BY e.event_at, e.event_source, e.id
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) AS ytd_after_ngwee
    FROM income_events e
  ),
  computed AS (
    SELECT
      oe.*,
      rental_tax_liability_ngwee(oe.ytd_after_ngwee::BIGINT, oe.event_date)
        - rental_tax_liability_ngwee((oe.ytd_after_ngwee - oe.amount_ngwee)::BIGINT, oe.event_date) AS marginal_tax_ngwee,
      (
        SELECT id FROM tax_configs
        WHERE effective_from <= oe.event_date
        ORDER BY effective_from DESC
        LIMIT 1
      ) AS applied_tax_config_id
    FROM ordered_events oe
  )
  UPDATE payments p
  SET ytd_rent_after_zmw = c.ytd_after_ngwee / 100.0,
      tax_withheld_for_zra_zmw = c.marginal_tax_ngwee / 100.0,
      net_landlord_cash_zmw = (p.amount_ngwee - c.marginal_tax_ngwee) / 100.0,
      tax_config_id = c.applied_tax_config_id
  FROM computed c
  WHERE c.event_source = 'payment' AND p.id = c.id;

  WITH income_events AS (
    SELECT
      p.id,
      'payment'::TEXT AS event_source,
      p.amount_ngwee::BIGINT AS amount_ngwee,
      p.paid_at AS event_at
    FROM payments p
    WHERE p.category = 'rent'
      AND p.status = 'confirmed'
      AND EXTRACT(YEAR FROM p.paid_at AT TIME ZONE 'Africa/Lusaka')::INTEGER = p_tax_year
    UNION ALL
    SELECT
      d.id,
      'deposit_forfeiture'::TEXT AS event_source,
      d.amount_ngwee::BIGINT AS amount_ngwee,
      d.effective_at AS event_at
    FROM deposit_transactions d
    WHERE d.transaction_type = 'forfeiture_rent'
      AND EXTRACT(YEAR FROM d.effective_at AT TIME ZONE 'Africa/Lusaka')::INTEGER = p_tax_year
  ),
  ordered_events AS (
    SELECT
      e.*,
      (e.event_at AT TIME ZONE 'Africa/Lusaka')::DATE AS event_date,
      SUM(e.amount_ngwee) OVER (
        ORDER BY e.event_at, e.event_source, e.id
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) AS ytd_after_ngwee
    FROM income_events e
  ),
  computed AS (
    SELECT
      oe.*,
      rental_tax_liability_ngwee(oe.ytd_after_ngwee::BIGINT, oe.event_date)
        - rental_tax_liability_ngwee((oe.ytd_after_ngwee - oe.amount_ngwee)::BIGINT, oe.event_date) AS marginal_tax_ngwee,
      (
        SELECT id FROM tax_configs
        WHERE effective_from <= oe.event_date
        ORDER BY effective_from DESC
        LIMIT 1
      ) AS applied_tax_config_id
    FROM ordered_events oe
  )
  UPDATE deposit_transactions d
  SET ytd_rent_after_zmw = c.ytd_after_ngwee / 100.0,
      tax_withheld_for_zra_zmw = c.marginal_tax_ngwee / 100.0,
      net_landlord_cash_zmw = (d.amount_ngwee - c.marginal_tax_ngwee) / 100.0,
      tax_config_id = c.applied_tax_config_id
  FROM computed c
  WHERE c.event_source = 'deposit_forfeiture' AND d.id = c.id;

  UPDATE payments p
  SET ytd_rent_after_zmw = 0,
      tax_withheld_for_zra_zmw = 0,
      net_landlord_cash_zmw = 0,
      tax_config_id = NULL
  WHERE p.category = 'rent'
    AND p.status <> 'confirmed'
    AND EXTRACT(YEAR FROM p.paid_at AT TIME ZONE 'Africa/Lusaka')::INTEGER = p_tax_year;
END
$function$;

CREATE OR REPLACE FUNCTION refresh_payment_financial_snapshots()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
DECLARE
  old_year INTEGER;
  new_year INTEGER;
  v_deposit_id UUID;
  receipt_transaction_id UUID;
  current_balance_ngwee BIGINT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    old_year := EXTRACT(YEAR FROM OLD.paid_at AT TIME ZONE 'Africa/Lusaka')::INTEGER;
    IF OLD.category = 'rent' AND OLD.status = 'confirmed' THEN
      PERFORM recalculate_rental_tax_year(old_year);
    END IF;
  END IF;

  IF NEW.category = 'rent' AND NEW.status = 'confirmed' THEN
    new_year := EXTRACT(YEAR FROM NEW.paid_at AT TIME ZONE 'Africa/Lusaka')::INTEGER;
    PERFORM recalculate_rental_tax_year(new_year);
  ELSE
    UPDATE payments
    SET ytd_rent_after_zmw = 0,
        tax_withheld_for_zra_zmw = 0,
        net_landlord_cash_zmw = CASE
          WHEN NEW.status = 'confirmed' AND NEW.category = 'rent' THEN NEW.amount_ngwee / 100.0
          ELSE 0
        END,
        tax_config_id = NULL
    WHERE id = NEW.id;
  END IF;

  IF NEW.category = 'deposit' AND NEW.status = 'confirmed' THEN
    INSERT INTO deposits (tenant_id)
    VALUES (NEW.tenant_id)
    ON CONFLICT (tenant_id) DO NOTHING;

    SELECT id INTO v_deposit_id FROM deposits WHERE tenant_id = NEW.tenant_id;
    INSERT INTO deposit_transactions (deposit_id, transaction_type, amount_ngwee, effective_at, payment_id)
    VALUES (v_deposit_id, 'received', NEW.amount_ngwee, NEW.paid_at, NEW.id)
    ON CONFLICT (payment_id, transaction_type) WHERE payment_id IS NOT NULL DO NOTHING;
  ELSIF TG_OP = 'UPDATE' AND OLD.category = 'deposit' AND OLD.status = 'confirmed'
      AND (NEW.category <> 'deposit' OR NEW.status <> 'confirmed') THEN
    SELECT id INTO v_deposit_id FROM deposits WHERE tenant_id = OLD.tenant_id FOR UPDATE;
    SELECT id INTO receipt_transaction_id
    FROM deposit_transactions
    WHERE payment_id = OLD.id AND transaction_type = 'received';

    IF v_deposit_id IS NOT NULL AND receipt_transaction_id IS NOT NULL THEN
      SELECT db.balance_ngwee INTO current_balance_ngwee
      FROM deposit_balances db
      WHERE db.deposit_id = v_deposit_id;

      IF OLD.amount_ngwee > COALESCE(current_balance_ngwee, 0) THEN
        RAISE EXCEPTION 'Cannot reverse this deposit payment because part or all of the deposit has already been refunded or forfeited';
      END IF;

      INSERT INTO deposit_transactions (
        deposit_id, transaction_type, amount_ngwee, effective_at, payment_id, reverses_transaction_id,
        notes
      )
      VALUES (
        v_deposit_id, 'reversal', OLD.amount_ngwee, NOW(), OLD.id, receipt_transaction_id,
        'Reversal of deposit payment'
      )
      ON CONFLICT (payment_id, transaction_type) WHERE payment_id IS NOT NULL DO NOTHING;
    END IF;
  END IF;

  RETURN NULL;
END
$function$;

DROP TRIGGER IF EXISTS trg_refresh_payment_financial_snapshots ON payments;
CREATE TRIGGER trg_refresh_payment_financial_snapshots
AFTER INSERT OR UPDATE OF status, category, paid_at, amount_ngwee ON payments
FOR EACH ROW EXECUTE FUNCTION refresh_payment_financial_snapshots();

CREATE OR REPLACE FUNCTION enforce_invoice_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'Issued invoices cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' OR NEW.invoice_number IS NOT NULL OR NEW.issued_at IS NOT NULL THEN
      RAISE EXCEPTION 'Invoices must be created as unnumbered drafts';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.zra_fiscalized = TRUE AND (
       NEW.zra_fiscalized IS DISTINCT FROM OLD.zra_fiscalized
       OR NEW.zra_fiscalization_status IS DISTINCT FROM OLD.zra_fiscalization_status
       OR NEW.zra_fiscalization_started_at IS DISTINCT FROM OLD.zra_fiscalization_started_at
       OR NEW.sdc_id IS DISTINCT FROM OLD.sdc_id
       OR NEW.fiscal_invoice_number IS DISTINCT FROM OLD.fiscal_invoice_number
       OR NEW.fiscal_signature IS DISTINCT FROM OLD.fiscal_signature
       OR NEW.vsdc_timestamp IS DISTINCT FROM OLD.vsdc_timestamp
       OR NEW.zra_qr_url IS DISTINCT FROM OLD.zra_qr_url
  ) THEN
    RAISE EXCEPTION 'Fiscalized ZRA invoice details cannot be modified';
  END IF;

  IF OLD.status <> 'DRAFT' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.source_charge_id IS DISTINCT FROM OLD.source_charge_id
       OR NEW.billing_period_start IS DISTINCT FROM OLD.billing_period_start
       OR NEW.billing_period_end IS DISTINCT FROM OLD.billing_period_end
       OR NEW.due_date IS DISTINCT FROM OLD.due_date
       OR NEW.currency_code IS DISTINCT FROM OLD.currency_code
       OR NEW.subtotal_ngwee IS DISTINCT FROM OLD.subtotal_ngwee
       OR NEW.vat_amount_ngwee IS DISTINCT FROM OLD.vat_amount_ngwee
       OR NEW.total_ngwee IS DISTINCT FROM OLD.total_ngwee
       OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
       OR NEW.invoice_year IS DISTINCT FROM OLD.invoice_year
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at THEN
      RAISE EXCEPTION 'Financial details of an issued invoice cannot be changed';
    END IF;
  ELSIF NEW.status NOT IN ('DRAFT', 'ISSUED') THEN
    RAISE EXCEPTION 'A draft invoice can only be issued or remain a draft';
  END IF;

  IF OLD.status = 'DRAFT' AND NEW.status = 'ISSUED'
     AND (NEW.invoice_number IS NULL OR NEW.invoice_year IS NULL OR NEW.issued_at IS NULL) THEN
    RAISE EXCEPTION 'Issued invoices require a number, year, and issue date';
  END IF;

  RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION enforce_invoice_line_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
DECLARE
  invoice_status TEXT;
  target_invoice_id UUID;
BEGIN
  target_invoice_id := CASE WHEN TG_OP = 'INSERT' THEN NEW.invoice_id ELSE OLD.invoice_id END;
  SELECT status INTO invoice_status FROM invoices WHERE id = target_invoice_id;
  IF invoice_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Lines on an issued invoice cannot be changed';
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.invoice_id IS DISTINCT FROM OLD.invoice_id THEN
    SELECT status INTO invoice_status FROM invoices WHERE id = NEW.invoice_id;
    IF invoice_status <> 'DRAFT' THEN
      RAISE EXCEPTION 'Lines cannot be moved to an issued invoice';
    END IF;
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$function$;

CREATE OR REPLACE FUNCTION enforce_credit_note_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'ISSUED' THEN
      RAISE EXCEPTION 'Issued credit notes cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.status = 'ISSUED' AND (
       NEW.invoice_id IS DISTINCT FROM OLD.invoice_id
       OR NEW.credit_note_number IS DISTINCT FROM OLD.credit_note_number
       OR NEW.credit_note_year IS DISTINCT FROM OLD.credit_note_year
       OR NEW.currency_code IS DISTINCT FROM OLD.currency_code
       OR NEW.amount_ngwee IS DISTINCT FROM OLD.amount_ngwee
       OR NEW.vat_amount_ngwee IS DISTINCT FROM OLD.vat_amount_ngwee
       OR NEW.reason IS DISTINCT FROM OLD.reason
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
  ) THEN
    RAISE EXCEPTION 'Financial details of an issued credit note cannot be changed';
  END IF;

  IF TG_OP = 'INSERT' AND (NEW.status <> 'DRAFT' OR NEW.credit_note_number IS NOT NULL) THEN
    RAISE EXCEPTION 'Credit notes must be created as unnumbered drafts';
  END IF;

  RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION issue_invoice(p_invoice_id UUID)
RETURNS invoices
LANGUAGE plpgsql
AS $function$
DECLARE
  invoice_row invoices%ROWTYPE;
  next_number INTEGER;
  numbering_year INTEGER;
  line_subtotal BIGINT;
  line_vat BIGINT;
  commercial_vat_basis_points INTEGER;
  income_row RECORD;
  remaining_invoice_ngwee BIGINT;
  allocation_ngwee BIGINT;
BEGIN
  SELECT * INTO invoice_row FROM invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invoice not found';
  END IF;
  IF invoice_row.status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Only draft invoices can be issued';
  END IF;

  IF EXISTS (
    SELECT 1 FROM invoice_lines
    WHERE invoice_id = p_invoice_id AND line_type = 'commercial_addon'
  ) THEN
    SELECT c.commercial_vat_basis_points INTO commercial_vat_basis_points
    FROM tax_configs c
    WHERE c.effective_from <= (NOW() AT TIME ZONE 'Africa/Lusaka')::DATE
    ORDER BY c.effective_from DESC
    LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'No commercial VAT configuration is effective on the issue date';
    END IF;
  END IF;

  UPDATE invoice_lines
  SET vat_amount_ngwee = CASE
    WHEN line_type = 'commercial_addon' THEN
      ROUND(amount_ngwee::NUMERIC * commercial_vat_basis_points / 10000.0)::BIGINT
    ELSE 0
  END
  WHERE invoice_id = p_invoice_id;

  SELECT COALESCE(SUM(amount_ngwee), 0), COALESCE(SUM(vat_amount_ngwee), 0)
  INTO line_subtotal, line_vat
  FROM invoice_lines
  WHERE invoice_id = p_invoice_id;
  IF line_subtotal <= 0 THEN
    RAISE EXCEPTION 'An invoice must have at least one positive line before issue';
  END IF;

  numbering_year := EXTRACT(YEAR FROM NOW() AT TIME ZONE 'Africa/Lusaka')::INTEGER;
  INSERT INTO invoice_number_counters (invoice_year, last_number)
  VALUES (numbering_year, 0)
  ON CONFLICT (invoice_year) DO NOTHING;
  UPDATE invoice_number_counters
  SET last_number = last_number + 1
  WHERE invoice_year = numbering_year
  RETURNING last_number INTO next_number;

  UPDATE invoices
  SET status = 'ISSUED',
      invoice_year = numbering_year,
      invoice_number = 'INV-' || numbering_year || '-' || LPAD(next_number::TEXT, 4, '0'),
      issued_at = NOW(),
      subtotal_ngwee = line_subtotal,
      vat_amount_ngwee = line_vat,
      total_ngwee = line_subtotal + line_vat
  WHERE id = p_invoice_id
  RETURNING * INTO invoice_row;

  PERFORM pg_advisory_xact_lock(62042, hashtext(invoice_row.tenant_id::text));

  remaining_invoice_ngwee := invoice_row.total_ngwee;
  FOR income_row IN
    SELECT p.id, p.amount_ngwee - COALESCE(SUM(a.amount_ngwee) FILTER (WHERE a.reversed_at IS NULL), 0) AS available_ngwee
    FROM payments p
    LEFT JOIN invoice_payment_allocations a ON a.payment_id = p.id
    WHERE p.tenant_id = invoice_row.tenant_id
      AND p.category = 'rent'
      AND p.status = 'confirmed'
    GROUP BY p.id
    HAVING p.amount_ngwee > COALESCE(SUM(a.amount_ngwee) FILTER (WHERE a.reversed_at IS NULL), 0)
    ORDER BY MIN(p.paid_at), p.id
  LOOP
    EXIT WHEN remaining_invoice_ngwee <= 0;
    allocation_ngwee := LEAST(remaining_invoice_ngwee, income_row.available_ngwee);
    INSERT INTO invoice_payment_allocations (invoice_id, payment_id, amount_ngwee)
    VALUES (p_invoice_id, income_row.id, allocation_ngwee);
    remaining_invoice_ngwee := remaining_invoice_ngwee - allocation_ngwee;
  END LOOP;

  FOR income_row IN
    SELECT d.id, d.amount_ngwee - COALESCE(SUM(a.amount_ngwee), 0) AS available_ngwee
    FROM deposit_transactions d
    JOIN deposits dep ON dep.id = d.deposit_id
    LEFT JOIN invoice_deposit_allocations a ON a.deposit_transaction_id = d.id
    WHERE dep.tenant_id = invoice_row.tenant_id
      AND d.transaction_type = 'forfeiture_rent'
    GROUP BY d.id
    HAVING d.amount_ngwee > COALESCE(SUM(a.amount_ngwee), 0)
    ORDER BY MIN(d.effective_at), d.id
  LOOP
    EXIT WHEN remaining_invoice_ngwee <= 0;
    allocation_ngwee := LEAST(remaining_invoice_ngwee, income_row.available_ngwee);
    INSERT INTO invoice_deposit_allocations (invoice_id, deposit_transaction_id, amount_ngwee)
    VALUES (p_invoice_id, income_row.id, allocation_ngwee);
    remaining_invoice_ngwee := remaining_invoice_ngwee - allocation_ngwee;
  END LOOP;

  PERFORM refresh_invoice_payment_status(p_invoice_id);
  SELECT * INTO invoice_row FROM invoices WHERE id = p_invoice_id;
  RETURN invoice_row;
END
$function$;

CREATE OR REPLACE FUNCTION issue_credit_note(p_credit_note_id UUID)
RETURNS credit_notes
LANGUAGE plpgsql
AS $function$
DECLARE
  credit_note_row credit_notes%ROWTYPE;
  next_number INTEGER;
  numbering_year INTEGER;
  issued_credit_amount BIGINT;
  issued_credit_vat BIGINT;
  issued_credit_total BIGINT;
  invoice_subtotal BIGINT;
  invoice_vat BIGINT;
  invoice_total BIGINT;
  invoice_status TEXT;
  invoice_fiscalized BOOLEAN;
  invoice_fiscal_status TEXT;
BEGIN
  SELECT * INTO credit_note_row FROM credit_notes WHERE id = p_credit_note_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Credit note not found';
  END IF;
  IF credit_note_row.status <> 'DRAFT' THEN
    RAISE EXCEPTION 'Only draft credit notes can be issued';
  END IF;

  SELECT subtotal_ngwee, vat_amount_ngwee, total_ngwee, status, zra_fiscalized, zra_fiscalization_status
  INTO invoice_subtotal, invoice_vat, invoice_total, invoice_status, invoice_fiscalized, invoice_fiscal_status
  FROM invoices WHERE id = credit_note_row.invoice_id FOR UPDATE;
  IF invoice_fiscalized THEN
    RAISE EXCEPTION 'A fiscalized invoice cannot be credited here until ZRA Smart Invoice credit note fiscalization is supported';
  END IF;
  IF invoice_fiscal_status = 'processing' THEN
    RAISE EXCEPTION 'Wait for invoice fiscalization to finish before issuing a credit note';
  END IF;
  IF invoice_status IN ('DRAFT', 'VOIDED_BY_CREDIT_NOTE') THEN
    RAISE EXCEPTION 'Credit notes require an issued invoice that has not been fully credited';
  END IF;
  SELECT COALESCE(SUM(amount_ngwee), 0), COALESCE(SUM(vat_amount_ngwee), 0)
  INTO issued_credit_amount, issued_credit_vat
  FROM credit_notes
  WHERE invoice_id = credit_note_row.invoice_id AND status = 'ISSUED';
  issued_credit_total := issued_credit_amount + issued_credit_vat;
  IF issued_credit_amount + credit_note_row.amount_ngwee > invoice_subtotal
     OR issued_credit_vat + credit_note_row.vat_amount_ngwee > invoice_vat THEN
    RAISE EXCEPTION 'Credit notes cannot exceed the invoice subtotal or VAT';
  END IF;

  numbering_year := EXTRACT(YEAR FROM NOW() AT TIME ZONE 'Africa/Lusaka')::INTEGER;
  INSERT INTO credit_note_number_counters (credit_note_year, last_number)
  VALUES (numbering_year, 0)
  ON CONFLICT (credit_note_year) DO NOTHING;
  UPDATE credit_note_number_counters
  SET last_number = last_number + 1
  WHERE credit_note_year = numbering_year
  RETURNING last_number INTO next_number;

  UPDATE credit_notes
  SET status = 'ISSUED',
      credit_note_year = numbering_year,
      credit_note_number = 'CN-' || numbering_year || '-' || LPAD(next_number::TEXT, 4, '0'),
      issued_at = NOW()
  WHERE id = p_credit_note_id
  RETURNING * INTO credit_note_row;

  PERFORM refresh_invoice_payment_status(credit_note_row.invoice_id);

  RETURN credit_note_row;
END
$function$;

CREATE OR REPLACE FUNCTION create_invoice_for_rent_charge()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
DECLARE
  invoice_id UUID;
BEGIN
  IF NEW.charge_type <> 'rent' THEN
    RETURN NEW;
  END IF;

  INSERT INTO invoices (
    tenant_id, source_charge_id, billing_period_start, billing_period_end, due_date
  )
  VALUES (
    NEW.tenant_id,
    NEW.id,
    NEW.period_month,
    (NEW.period_month + INTERVAL '1 month' - INTERVAL '1 day')::DATE,
    NEW.due_date
  )
  RETURNING id INTO invoice_id;

  INSERT INTO invoice_lines (invoice_id, source_charge_id, line_type, description, amount_ngwee)
  VALUES (invoice_id, NEW.id, 'rent', NEW.description, NEW.amount_ngwee);

  PERFORM issue_invoice(invoice_id);
  RETURN NEW;
END
$function$;

DROP TRIGGER IF EXISTS trg_create_invoice_for_rent_charge ON charges;
CREATE TRIGGER trg_create_invoice_for_rent_charge
AFTER INSERT ON charges
FOR EACH ROW EXECUTE FUNCTION create_invoice_for_rent_charge();

DROP TRIGGER IF EXISTS trg_enforce_invoice_immutability ON invoices;
CREATE TRIGGER trg_enforce_invoice_immutability
BEFORE INSERT OR UPDATE OR DELETE ON invoices
FOR EACH ROW EXECUTE FUNCTION enforce_invoice_immutability();

DROP TRIGGER IF EXISTS trg_enforce_invoice_line_immutability ON invoice_lines;
CREATE TRIGGER trg_enforce_invoice_line_immutability
BEFORE INSERT OR UPDATE OR DELETE ON invoice_lines
FOR EACH ROW EXECUTE FUNCTION enforce_invoice_line_immutability();

DROP TRIGGER IF EXISTS trg_enforce_credit_note_immutability ON credit_notes;
CREATE TRIGGER trg_enforce_credit_note_immutability
BEFORE INSERT OR UPDATE OR DELETE ON credit_notes
FOR EACH ROW EXECUTE FUNCTION enforce_credit_note_immutability();

CREATE OR REPLACE FUNCTION refresh_invoice_payment_status(p_invoice_id UUID)
RETURNS VOID
LANGUAGE plpgsql
AS $function$
DECLARE
  invoice_row invoices%ROWTYPE;
  credited_ngwee BIGINT;
  allocated_ngwee BIGINT;
  balance_ngwee BIGINT;
  next_status TEXT;
BEGIN
  SELECT * INTO invoice_row FROM invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND OR invoice_row.status = 'DRAFT' THEN
    RETURN;
  END IF;

  SELECT COALESCE(SUM(amount_ngwee + vat_amount_ngwee), 0)
  INTO credited_ngwee
  FROM credit_notes
  WHERE invoice_id = p_invoice_id AND status = 'ISSUED';

  SELECT COALESCE(SUM(amount_ngwee), 0)
  INTO allocated_ngwee
  FROM invoice_payment_allocations
  WHERE invoice_id = p_invoice_id AND reversed_at IS NULL;
  allocated_ngwee := allocated_ngwee + COALESCE((
    SELECT SUM(amount_ngwee)
    FROM invoice_deposit_allocations
    WHERE invoice_id = p_invoice_id
  ), 0);

  balance_ngwee := GREATEST(invoice_row.total_ngwee - credited_ngwee, 0);
  IF credited_ngwee >= invoice_row.total_ngwee THEN
    next_status := 'VOIDED_BY_CREDIT_NOTE';
  ELSIF allocated_ngwee >= balance_ngwee THEN
    next_status := 'PAID';
  ELSIF allocated_ngwee > 0 THEN
    next_status := 'PARTIALLY_PAID';
  ELSIF invoice_row.due_date < (NOW() AT TIME ZONE 'Africa/Lusaka')::DATE THEN
    next_status := 'OVERDUE';
  ELSE
    next_status := 'ISSUED';
  END IF;

  UPDATE invoices SET status = next_status WHERE id = p_invoice_id;
END
$function$;

CREATE OR REPLACE FUNCTION allocate_confirmed_payment_to_invoices()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
DECLARE
  invoice_row RECORD;
  remaining_ngwee BIGINT;
  invoice_balance_ngwee BIGINT;
  allocation_ngwee BIGINT;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'confirmed' AND NEW.status <> 'confirmed' THEN
    PERFORM pg_advisory_xact_lock(62042, hashtext(OLD.tenant_id::text));
    FOR invoice_row IN
      UPDATE invoice_payment_allocations
      SET reversed_at = NOW()
      WHERE payment_id = OLD.id AND reversed_at IS NULL
      RETURNING invoice_id
    LOOP
      PERFORM refresh_invoice_payment_status(invoice_row.invoice_id);
    END LOOP;
    RETURN NULL;
  END IF;

  IF NEW.status <> 'confirmed' OR NEW.category <> 'rent'
     OR (TG_OP = 'UPDATE' AND OLD.status = 'confirmed') THEN
    RETURN NULL;
  END IF;

  PERFORM pg_advisory_xact_lock(62042, hashtext(NEW.tenant_id::text));

  remaining_ngwee := NEW.amount_ngwee;
  FOR invoice_row IN
    SELECT id, total_ngwee
    FROM invoices
    WHERE tenant_id = NEW.tenant_id AND status IN ('ISSUED', 'OVERDUE', 'PARTIALLY_PAID')
    ORDER BY due_date, issued_at, id
    FOR UPDATE
  LOOP
    EXIT WHEN remaining_ngwee <= 0;

    SELECT GREATEST(
      invoice_row.total_ngwee
      - COALESCE((
        SELECT SUM(cn.amount_ngwee + cn.vat_amount_ngwee)
        FROM credit_notes cn
        WHERE cn.invoice_id = invoice_row.id AND cn.status = 'ISSUED'
      ), 0)
      - COALESCE((
        SELECT SUM(a.amount_ngwee)
        FROM invoice_payment_allocations a
        WHERE a.invoice_id = invoice_row.id AND a.reversed_at IS NULL
      ), 0)
      - COALESCE((
        SELECT SUM(a.amount_ngwee)
        FROM invoice_deposit_allocations a
        WHERE a.invoice_id = invoice_row.id
      ), 0),
      0
    ) INTO invoice_balance_ngwee;

    allocation_ngwee := LEAST(remaining_ngwee, invoice_balance_ngwee);
    IF allocation_ngwee > 0 THEN
      INSERT INTO invoice_payment_allocations (invoice_id, payment_id, amount_ngwee)
      VALUES (invoice_row.id, NEW.id, allocation_ngwee);
      remaining_ngwee := remaining_ngwee - allocation_ngwee;
      PERFORM refresh_invoice_payment_status(invoice_row.id);
    END IF;
  END LOOP;

  RETURN NULL;
END
$function$;

DROP TRIGGER IF EXISTS trg_allocate_confirmed_payment_to_invoices ON payments;
CREATE TRIGGER trg_allocate_confirmed_payment_to_invoices
AFTER INSERT OR UPDATE OF status ON payments
FOR EACH ROW EXECUTE FUNCTION allocate_confirmed_payment_to_invoices();

CREATE OR REPLACE FUNCTION allocate_rent_forfeiture_to_invoices()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
DECLARE
  v_tenant_id UUID;
  invoice_row RECORD;
  remaining_ngwee BIGINT;
  invoice_balance_ngwee BIGINT;
  allocation_ngwee BIGINT;
BEGIN
  IF NEW.transaction_type <> 'forfeiture_rent' THEN
    RETURN NULL;
  END IF;

  SELECT tenant_id INTO v_tenant_id FROM deposits WHERE id = NEW.deposit_id;
  IF v_tenant_id IS NULL THEN
    RETURN NULL;
  END IF;

  PERFORM pg_advisory_xact_lock(62042, hashtext(v_tenant_id::text));

  remaining_ngwee := NEW.amount_ngwee;
  FOR invoice_row IN
    SELECT i.id, i.total_ngwee
    FROM invoices i
    WHERE i.tenant_id = v_tenant_id
      AND i.status IN ('ISSUED', 'OVERDUE', 'PARTIALLY_PAID')
    ORDER BY i.due_date, i.issued_at, i.id
    FOR UPDATE OF i
  LOOP
    EXIT WHEN remaining_ngwee <= 0;
    SELECT GREATEST(
      invoice_row.total_ngwee
      - COALESCE((
        SELECT SUM(cn.amount_ngwee + cn.vat_amount_ngwee)
        FROM credit_notes cn
        WHERE cn.invoice_id = invoice_row.id AND cn.status = 'ISSUED'
      ), 0)
      - COALESCE((
        SELECT SUM(a.amount_ngwee)
        FROM invoice_payment_allocations a
        WHERE a.invoice_id = invoice_row.id AND a.reversed_at IS NULL
      ), 0)
      - COALESCE((
        SELECT SUM(a.amount_ngwee)
        FROM invoice_deposit_allocations a
        WHERE a.invoice_id = invoice_row.id
      ), 0),
      0
    ) INTO invoice_balance_ngwee;
    allocation_ngwee := LEAST(remaining_ngwee, invoice_balance_ngwee);
    IF allocation_ngwee > 0 THEN
      INSERT INTO invoice_deposit_allocations (invoice_id, deposit_transaction_id, amount_ngwee)
      VALUES (invoice_row.id, NEW.id, allocation_ngwee);
      remaining_ngwee := remaining_ngwee - allocation_ngwee;
      PERFORM refresh_invoice_payment_status(invoice_row.id);
    END IF;
  END LOOP;
  RETURN NULL;
END
$function$;

DROP TRIGGER IF EXISTS trg_allocate_rent_forfeiture_to_invoices ON deposit_transactions;
CREATE TRIGGER trg_allocate_rent_forfeiture_to_invoices
AFTER INSERT ON deposit_transactions
FOR EACH ROW EXECUTE FUNCTION allocate_rent_forfeiture_to_invoices();

CREATE OR REPLACE FUNCTION protect_invoice_allocation_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.reversed_at IS NULL AND NEW.reversed_at IS NOT NULL
     AND (NEW.id, NEW.invoice_id, NEW.payment_id, NEW.amount_ngwee, NEW.created_at)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.invoice_id, OLD.payment_id, OLD.amount_ngwee, OLD.created_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Invoice payment allocations are immutable except for reversal';
END
$function$;

DROP TRIGGER IF EXISTS trg_protect_invoice_payment_allocation ON invoice_payment_allocations;
CREATE TRIGGER trg_protect_invoice_payment_allocation
BEFORE UPDATE OR DELETE ON invoice_payment_allocations
FOR EACH ROW EXECUTE FUNCTION protect_invoice_allocation_immutability();

CREATE OR REPLACE FUNCTION protect_invoice_deposit_allocation_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'Invoice deposit allocations are immutable';
END
$function$;

DROP TRIGGER IF EXISTS trg_protect_invoice_deposit_allocation ON invoice_deposit_allocations;
CREATE TRIGGER trg_protect_invoice_deposit_allocation
BEFORE UPDATE OR DELETE ON invoice_deposit_allocations
FOR EACH ROW EXECUTE FUNCTION protect_invoice_deposit_allocation_immutability();

CREATE OR REPLACE FUNCTION protect_deposit_transaction_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND
     (NEW.deposit_id, NEW.transaction_type, NEW.amount_ngwee, NEW.effective_at, NEW.payment_id,
      NEW.reverses_transaction_id, NEW.notes, NEW.created_at)
     IS NOT DISTINCT FROM
     (OLD.deposit_id, OLD.transaction_type, OLD.amount_ngwee, OLD.effective_at, OLD.payment_id,
      OLD.reverses_transaction_id, OLD.notes, OLD.created_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Deposit ledger entries are immutable';
END
$function$;

DROP TRIGGER IF EXISTS trg_protect_deposit_transaction_immutability ON deposit_transactions;
CREATE TRIGGER trg_protect_deposit_transaction_immutability
BEFORE UPDATE OR DELETE ON deposit_transactions
FOR EACH ROW EXECUTE FUNCTION protect_deposit_transaction_immutability();

CREATE OR REPLACE FUNCTION recalculate_tax_after_deposit_forfeiture()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.transaction_type = 'forfeiture_rent' THEN
    PERFORM recalculate_rental_tax_year(
      EXTRACT(YEAR FROM NEW.effective_at AT TIME ZONE 'Africa/Lusaka')::INTEGER
    );
  END IF;
  RETURN NULL;
END
$function$;

DROP TRIGGER IF EXISTS trg_recalculate_tax_after_deposit_forfeiture ON deposit_transactions;
CREATE TRIGGER trg_recalculate_tax_after_deposit_forfeiture
AFTER INSERT ON deposit_transactions
FOR EACH ROW EXECUTE FUNCTION recalculate_tax_after_deposit_forfeiture();

CREATE OR REPLACE VIEW tenant_rent_obligations AS
SELECT
  i.id,
  i.tenant_id,
  date_trunc('month', i.billing_period_start)::date AS period_month,
  i.due_date,
  GREATEST(
    i.total_ngwee - COALESCE((
      SELECT SUM(cn.amount_ngwee + cn.vat_amount_ngwee)
      FROM credit_notes cn
      WHERE cn.invoice_id = i.id AND cn.status = 'ISSUED'
    ), 0),
    0
  )::BIGINT AS amount_ngwee,
  i.created_at
FROM invoices i
WHERE i.status <> 'DRAFT'
UNION ALL
SELECT
  c.id,
  c.tenant_id,
  c.period_month,
  c.due_date,
  c.amount_ngwee::BIGINT AS amount_ngwee,
  c.created_at
FROM charges c
WHERE c.charge_type = 'rent'
  AND NOT EXISTS (
    SELECT 1 FROM invoices i WHERE i.source_charge_id = c.id
  );

CREATE OR REPLACE FUNCTION record_deposit_adjustment(
  p_tenant_id UUID,
  p_transaction_type TEXT,
  p_amount_ngwee BIGINT,
  p_effective_at TIMESTAMPTZ,
  p_notes TEXT
)
RETURNS deposit_transactions
LANGUAGE plpgsql
AS $function$
DECLARE
  deposit_row deposits%ROWTYPE;
  available_ngwee BIGINT;
  v_effective_date DATE;
  v_current_date DATE;
  unpaid_as_of_effective BIGINT;
  unpaid_current BIGINT;
  rent_owed_ngwee BIGINT;
  transaction_row deposit_transactions%ROWTYPE;
BEGIN
  IF p_transaction_type IS NULL
     OR p_transaction_type NOT IN ('refund', 'forfeiture_rent', 'forfeiture_damages') THEN
    RAISE EXCEPTION 'Unsupported deposit transaction type';
  END IF;
  IF p_amount_ngwee <= 0 THEN
    RAISE EXCEPTION 'Deposit adjustment amount must be positive';
  END IF;
  IF p_effective_at IS NULL OR p_notes IS NULL OR BTRIM(p_notes) = '' THEN
    RAISE EXCEPTION 'Deposit adjustments require an effective date and reason';
  END IF;

  SELECT * INTO deposit_row FROM deposits WHERE tenant_id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No deposit ledger exists for this tenant';
  END IF;

  SELECT balance_ngwee INTO available_ngwee
  FROM deposit_balances WHERE deposit_id = deposit_row.id;
  IF p_amount_ngwee > available_ngwee THEN
    RAISE EXCEPTION 'Deposit adjustment exceeds the refundable balance';
  END IF;

  IF p_transaction_type = 'forfeiture_rent' THEN
    v_effective_date := (p_effective_at AT TIME ZONE 'Africa/Lusaka')::DATE;
    v_current_date := GREATEST(v_effective_date, (NOW() AT TIME ZONE 'Africa/Lusaka')::DATE);

    SELECT
      COALESCE((SELECT SUM(o.amount_ngwee) FROM tenant_rent_obligations o
                WHERE o.tenant_id = p_tenant_id
                  AND o.due_date <= v_effective_date), 0)
      - COALESCE((SELECT SUM(p.amount_ngwee::BIGINT) FROM payments p
                  WHERE p.tenant_id = p_tenant_id AND p.category = 'rent' AND p.status = 'confirmed'
                    AND (p.paid_at AT TIME ZONE 'Africa/Lusaka')::DATE <= v_effective_date), 0)
      - COALESCE((SELECT SUM(d.amount_ngwee) FROM deposit_transactions d
                  WHERE d.deposit_id = deposit_row.id AND d.transaction_type = 'forfeiture_rent'
                    AND (d.effective_at AT TIME ZONE 'Africa/Lusaka')::DATE <= v_effective_date), 0)
    INTO unpaid_as_of_effective;

    SELECT
      COALESCE((SELECT SUM(o.amount_ngwee) FROM tenant_rent_obligations o
                WHERE o.tenant_id = p_tenant_id
                  AND o.due_date <= v_current_date), 0)
      - COALESCE((SELECT SUM(p.amount_ngwee::BIGINT) FROM payments p
                  WHERE p.tenant_id = p_tenant_id AND p.category = 'rent' AND p.status = 'confirmed'), 0)
      - COALESCE((SELECT SUM(d.amount_ngwee) FROM deposit_transactions d
                  WHERE d.deposit_id = deposit_row.id AND d.transaction_type = 'forfeiture_rent'), 0)
    INTO unpaid_current;

    rent_owed_ngwee := GREATEST(LEAST(unpaid_as_of_effective, unpaid_current), 0);
    IF p_amount_ngwee > rent_owed_ngwee THEN
      RAISE EXCEPTION 'Rent forfeiture cannot exceed the tenant''s unpaid rent balance';
    END IF;
  END IF;

  INSERT INTO deposit_transactions (
    deposit_id, transaction_type, amount_ngwee, effective_at, notes
  )
  VALUES (
    deposit_row.id, p_transaction_type, p_amount_ngwee, p_effective_at, p_notes
  )
  RETURNING * INTO transaction_row;
  RETURN transaction_row;
END
$function$;

CREATE OR REPLACE VIEW deposit_balances AS
SELECT
  d.id AS deposit_id,
  d.tenant_id,
  d.expected_amount_ngwee,
  COALESCE(SUM(
    CASE
      WHEN t.transaction_type = 'received' THEN t.amount_ngwee
      WHEN t.transaction_type IN ('reversal', 'refund', 'forfeiture_rent', 'forfeiture_damages') THEN -t.amount_ngwee
      ELSE 0
    END
  ), 0)::BIGINT AS balance_ngwee
FROM deposits d
LEFT JOIN deposit_transactions t ON t.deposit_id = d.id
GROUP BY d.id;

INSERT INTO deposits (tenant_id, expected_amount_ngwee)
SELECT c.tenant_id, SUM(c.amount_ngwee)::BIGINT
FROM charges c
WHERE c.charge_type = 'deposit'
GROUP BY c.tenant_id
ON CONFLICT (tenant_id) DO NOTHING;

INSERT INTO deposits (tenant_id, expected_amount_ngwee)
SELECT DISTINCT p.tenant_id, 0::BIGINT
FROM payments p
WHERE p.category = 'deposit' AND p.status IN ('confirmed', 'reversed')
ON CONFLICT (tenant_id) DO NOTHING;

INSERT INTO deposit_transactions (deposit_id, transaction_type, amount_ngwee, effective_at, payment_id)
SELECT d.id, 'received', p.amount_ngwee, p.paid_at, p.id
FROM payments p
JOIN deposits d ON d.tenant_id = p.tenant_id
WHERE p.category = 'deposit' AND p.status IN ('confirmed', 'reversed')
ON CONFLICT (payment_id, transaction_type) WHERE payment_id IS NOT NULL DO NOTHING;

INSERT INTO deposit_transactions (
  deposit_id, transaction_type, amount_ngwee, effective_at, payment_id, reverses_transaction_id, notes
)
SELECT d.id, 'reversal', p.amount_ngwee, NOW(), p.id, t.id, 'Reversal of deposit payment'
FROM payments p
JOIN deposits d ON d.tenant_id = p.tenant_id
JOIN deposit_transactions t ON t.payment_id = p.id AND t.transaction_type = 'received'
WHERE p.category = 'deposit' AND p.status = 'reversed'
ON CONFLICT (payment_id, transaction_type) WHERE payment_id IS NOT NULL DO NOTHING;

DO $function$
DECLARE
  payment_year INTEGER;
BEGIN
  FOR payment_year IN
    SELECT DISTINCT tax_year
    FROM (
      SELECT EXTRACT(YEAR FROM paid_at AT TIME ZONE 'Africa/Lusaka')::INTEGER AS tax_year
      FROM payments WHERE category = 'rent'
      UNION
      SELECT EXTRACT(YEAR FROM effective_at AT TIME ZONE 'Africa/Lusaka')::INTEGER AS tax_year
      FROM deposit_transactions WHERE transaction_type = 'forfeiture_rent'
    ) years
  LOOP
    PERFORM recalculate_rental_tax_year(payment_year);
  END LOOP;
END
$function$;
