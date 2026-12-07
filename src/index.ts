import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import {
  createSessionToken,
  decryptText,
  encryptText,
  generateRandomPin,
  hashPhone,
  hashSecret,
  normalizeZambianPhone,
  verifyPassword,
  verifySessionToken,
} from './crypto';
import {
  anonymizeTenant,
  beginInvoiceFiscalization,
  beginPaymentFiscalization,
  deleteDraftCreditNote,
  deleteDraftInvoice,
  deleteRoom,
  createRoom,
  createLandlordExpense,
  createTenantSuggestion,
  recordDepositAdjustment,
  createCreditNoteDraft,
  createInvoiceDraftWithLines,
  createTenant,
  findActiveTenantByPhoneHash,
  generateMonthlyRentCharges,
  getDb,
  getMonthlyCollections,
  getMonthlyExpenses,
  getLandlordProfile,
  getInvoiceFiscalizationDocument,
  getPaymentReceiptById,
  getPaymentFiscalizationDocument,
  getTenantPortalData,
  getTenantReceiptById,
  getZraMonthlyReturn,
  issueCreditNote,
  issueInvoice,
  listActiveRentCharges,
  listChargesForTenant,
  listInvoices,
  listPayments,
  listLandlordExpenses,
  listDepositLedgers,
  listRooms,
  listSmsLogs,
  listSmsTemplates,
  listTenantSuggestions,
  listTenantsWithBalances,
  logManualPayment,
  reversePayment,
  reviewTenantSuggestion,
  saveInvoiceFiscalization,
  savePaymentFiscalization,
  failInvoiceFiscalization,
  failPaymentFiscalization,
  recordFailedPinAttempt,
  resetPinLock,
  setTenantPinHash,
  updateLandlordProfile,
  updateSmsTemplate,
} from './db';
import {
  computeTenantRentStatus,
  getLusakaToday,
  type RentChargeItem,
} from './dashboard';
import { notifyAdminPaymentLogged, runScheduledReminders, runZraFilingReminder } from './sms';
import {
  createZraQrDataUri,
  ZraSmartInvoiceService,
  type ZraSmartInvoiceProfile,
} from './zra';
import type { Env, PaymentCategory, PaymentMethod } from './types';

const ADMIN_COOKIE = 'bh_admin_session';
const TENANT_COOKIE = 'bh_tenant_session';

const app = new Hono<{ Bindings: Env; Variables: { tenantId: string } }>();

function zmwToNgwee(zmw: unknown): number {
  const num = typeof zmw === 'number' ? zmw : Number(zmw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error('Amount must be greater than 0 ZMW');
  }
  const amountNgwee = Math.round(num * 100);
  if (amountNgwee < 1) {
    throw new Error('Amount must be at least 0.01 ZMW');
  }
  return amountNgwee;
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return 'Unexpected server error';
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isYearMonth(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return false;
  const [year, month] = value.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 7) === value;
}

function zraFiscalizationProfile(profile: Record<string, unknown>): ZraSmartInvoiceProfile {
  const mode = profile.zra_smart_invoice_mode;
  if (mode !== 'mock' && mode !== 'sandbox' && mode !== 'production') {
    throw new Error('Invalid ZRA Smart Invoice mode in landlord profile');
  }
  return {
    legalName: typeof profile.legal_name === 'string' ? profile.legal_name : null,
    pacraRegNo: typeof profile.pacra_reg_no === 'string' ? profile.pacra_reg_no : null,
    tpin: typeof profile.tpin === 'string' ? profile.tpin : null,
    mode,
  };
}

function fiscalizationPayload(fields: {
  sdc_id: unknown;
  fiscal_invoice_number: unknown;
  fiscal_signature: unknown;
  vsdc_timestamp: unknown;
  zra_qr_url: unknown;
  zra_fiscalized: unknown;
}) {
  if (fields.zra_fiscalized !== true) return null;
  if (
    typeof fields.sdc_id !== 'string' ||
    typeof fields.fiscal_invoice_number !== 'string' ||
    typeof fields.fiscal_signature !== 'string' ||
    typeof fields.vsdc_timestamp !== 'string' ||
    typeof fields.zra_qr_url !== 'string'
  ) {
    throw new Error('Fiscalized document is missing required ZRA verification fields');
  }
  return {
    zraFiscalized: true,
    sdcId: fields.sdc_id,
    fiscalInvoiceNumber: fields.fiscal_invoice_number,
    fiscalSignature: fields.fiscal_signature,
    vsdcTimestamp: fields.vsdc_timestamp,
    zraQrUrl: fields.zra_qr_url,
    qrDataUri: createZraQrDataUri(fields.zra_qr_url),
  };
}

async function buildZraReturn(sql: ReturnType<typeof getDb>, month: string) {
  const [profile, totals] = await Promise.all([
    getLandlordProfile(sql),
    getZraMonthlyReturn(sql, month),
  ]);
  const [year, monthNumber] = month.split('-').map(Number);
  const filingDeadline = new Date(Date.UTC(year, monthNumber, 14)).toISOString().slice(0, 10);
  const filingDeadlineLabel = new Intl.DateTimeFormat('en-ZM', {
    dateStyle: 'long',
    timeZone: 'Africa/Lusaka',
  }).format(new Date(`${filingDeadline}T12:00:00Z`));
  const taxDueNgwee = Number(totals.tax_due_ngwee || 0);
  const grossRentCollectedNgwee = Number(totals.gross_rent_collected_ngwee || 0);
  const forfeitedRentNgwee = Number(totals.forfeited_rent_ngwee || 0);
  return {
    month,
    landlordLegalName: profile?.legal_name || null,
    pacraRegNo: profile?.pacra_reg_no || null,
    tpin: profile?.tpin || null,
    grossRentCollectedNgwee,
    taxableForfeituresNgwee: forfeitedRentNgwee,
    totalTaxableRentNgwee: grossRentCollectedNgwee + forfeitedRentNgwee,
    ytdRentNgwee: Number(totals.ytd_rent_ngwee || 0),
    taxDueNgwee,
    paymentCount: Number(totals.payment_count || 0),
    filingDeadline,
    filingDeadlineLabel,
    nilReturnRequired: taxDueNgwee === 0,
    nilReturnNotice: taxDueNgwee === 0
      ? 'Tax due is ZMW 0.00. You must still submit a Nil Return on ZRA TaxOnline before the filing deadline.'
      : null,
  };
}

function csvCell(value: string | number | boolean | null): string {
  const text = value === null ? '' : String(value);
  const safeText = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${safeText.replace(/"/g, '""')}"`;
}

// Health check
app.get('/api/health', (c) => c.json({ ok: true }));

// --- ADMIN AUTH ROUTES ---
app.post('/api/auth/login', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { password?: string };
  if (!body.password) {
    return c.json({ error: 'Password is required' }, 400);
  }
  const ok = await verifyPassword(body.password, c.env.ADMIN_PASSWORD_HASH);
  if (!ok) {
    return c.json({ error: 'Invalid password' }, 401);
  }
  const token = await createSessionToken(c.env.SESSION_SECRET, { role: 'admin' });
  const isHttps = new URL(c.req.url).protocol === 'https:';
  setCookie(c, ADMIN_COOKIE, token, {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'Lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 7,
  });
  return c.json({ ok: true });
});

app.post('/api/auth/logout', (c) => {
  deleteCookie(c, ADMIN_COOKIE, { path: '/' });
  return c.json({ ok: true });
});

app.get('/api/auth/me', async (c) => {
  const token = getCookie(c, ADMIN_COOKIE);
  const session = token ? await verifySessionToken(token, c.env.SESSION_SECRET) : null;
  return c.json({ authenticated: session?.role === 'admin' });
});

// --- TENANT AUTH ROUTES ---
app.post('/api/auth/tenant-login', async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as { phone?: string; pin?: string };
    const normalizedPhone = normalizeZambianPhone(body.phone ?? '');
    const pin = String(body.pin ?? '').trim();
    if (!/^\d{6}$/.test(pin)) {
      return c.json({ error: 'Enter your 6-digit PIN' }, 400);
    }

    const sql = getDb(c.env.DATABASE_URL);
    const pHash = await hashPhone(normalizedPhone, c.env.ENCRYPTION_KEY);
    const tenant = await findActiveTenantByPhoneHash(sql, pHash);

    if (!tenant || !tenant.pin_hash) {
      return c.json({ error: 'Invalid phone number or PIN' }, 401);
    }

    if (tenant.pin_locked_until && new Date(tenant.pin_locked_until).getTime() > Date.now()) {
      return c.json(
        { error: 'Too many wrong attempts. Try again in 15 minutes or ask the caretaker to reset your PIN.' },
        429
      );
    }

    const ok = await verifyPassword(pin, tenant.pin_hash);
    if (!ok) {
      await recordFailedPinAttempt(sql, tenant.id);
      return c.json({ error: 'Invalid phone number or PIN' }, 401);
    }

    await resetPinLock(sql, tenant.id);
    const token = await createSessionToken(c.env.SESSION_SECRET, {
      role: 'tenant',
      tenantId: tenant.id,
    });
    const isHttps = new URL(c.req.url).protocol === 'https:';
    setCookie(c, TENANT_COOKIE, token, {
      httpOnly: true,
      secure: isHttps,
      sameSite: 'Lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 7,
    });
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.post('/api/auth/tenant-logout', (c) => {
  deleteCookie(c, TENANT_COOKIE, { path: '/' });
  return c.json({ ok: true });
});

app.get('/api/auth/tenant-me', async (c) => {
  const token = getCookie(c, TENANT_COOKIE);
  const session = token ? await verifySessionToken(token, c.env.SESSION_SECRET) : null;
  if (session?.role === 'tenant') {
    return c.json({ authenticated: true, tenantId: session.tenantId });
  }
  return c.json({ authenticated: false });
});

// Strict Role Guards:
// 1. /api/tenant/* -> tenant session ONLY
// 2. All other protected /api/* -> admin session ONLY (tenants get 403)
app.use('/api/*', async (c, next) => {
  if (
    c.req.path === '/api/health' ||
    c.req.path.startsWith('/api/auth/') ||
    c.req.path === '/api/webhooks/lenco'
  ) {
    return next();
  }

  if (c.req.path.startsWith('/api/tenant/')) {
    const tenantToken = getCookie(c, TENANT_COOKIE);
    const tenantSession = tenantToken
      ? await verifySessionToken(tenantToken, c.env.SESSION_SECRET)
      : null;
    if (!tenantSession || tenantSession.role !== 'tenant') {
      return c.json({ error: 'Tenant sign-in required' }, 401);
    }
    c.set('tenantId', tenantSession.tenantId);
    return next();
  }

  const adminToken = getCookie(c, ADMIN_COOKIE);
  const adminSession = adminToken
    ? await verifySessionToken(adminToken, c.env.SESSION_SECRET)
    : null;
  if (!adminSession || adminSession.role !== 'admin') {
    const tenantToken = getCookie(c, TENANT_COOKIE);
    const tenantSession = tenantToken
      ? await verifySessionToken(tenantToken, c.env.SESSION_SECRET)
      : null;
    if (tenantSession?.role === 'tenant') {
      return c.json({ error: 'Admin privileges required' }, 403);
    }
    return c.json({ error: 'Unauthorized' }, 401);
  }
  return next();
});

// --- ROOMS ---
app.get('/api/rooms', async (c) => {
  try {
    const sql = getDb(c.env.DATABASE_URL);
    const includeInactive = c.req.query('includeInactive') === 'true';
    const rooms = await listRooms(sql, includeInactive);
    return c.json({ rooms });
  } catch (err) {
    console.error('GET /api/rooms failed:', err);
    return c.json({ error: formatError(err) }, 500);
  }
});

app.post('/api/rooms', async (c) => {
  try {
    const body = (await c.req.json()) as {
      roomNumber?: string;
      capacity?: number;
      monthlyRentZmw?: number;
      defaultDepositZmw?: number;
      notes?: string;
    };
    const roomNumber = (body.roomNumber ?? '').trim();
    if (!roomNumber) return c.json({ error: 'Room number is required' }, 400);
    if (roomNumber.length > 80) return c.json({ error: 'Room number must be 80 characters or fewer' }, 400);

    const capacity = Number(body.capacity ?? 4);
    if (!Number.isInteger(capacity) || capacity < 1) {
      return c.json({ error: 'Capacity must be at least 1' }, 400);
    }

    const monthlyRentNgwee = zmwToNgwee(body.monthlyRentZmw);
    const defaultDepositZmw = body.defaultDepositZmw === undefined
      ? 0
      : Number(body.defaultDepositZmw);
    if (!Number.isFinite(defaultDepositZmw) || defaultDepositZmw < 0) {
      return c.json({ error: 'Default deposit must be zero or a positive amount' }, 400);
    }
    const defaultDepositNgwee = defaultDepositZmw > 0
      ? zmwToNgwee(defaultDepositZmw)
      : 0;

    const sql = getDb(c.env.DATABASE_URL);
    const room = await createRoom(sql, {
      roomNumber,
      capacity,
      monthlyRentNgwee,
      defaultDepositNgwee,
      notes: body.notes?.trim() || null,
    });
    if (!room) {
      return c.json({ error: 'A room with this name/number already exists' }, 409);
    }
    return c.json({ room }, 201);
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.delete('/api/rooms/:id', async (c) => {
  const roomId = Number(c.req.param('id'));
  if (!Number.isInteger(roomId) || roomId <= 0) {
    return c.json({ error: 'Invalid room ID' }, 400);
  }

  try {
    const result = await deleteRoom(getDb(c.env.DATABASE_URL), roomId);
    if (result === 'not_found') {
      return c.json({ error: 'Room not found' }, 404);
    }
    if (result === 'in_use') {
      return c.json({ error: 'This room has tenant or charge history and cannot be deleted' }, 409);
    }
    return c.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/rooms/:id failed:', err);
    return c.json({ error: formatError(err) }, 500);
  }
});

// --- TENANTS ---
app.get('/api/tenants', async (c) => {
  try {
    const includeInactive = c.req.query('includeInactive') === 'true';
    const sql = getDb(c.env.DATABASE_URL);
    const rows = await listTenantsWithBalances(sql, includeInactive);

    const tenants = await Promise.all(
      rows.map(async (row) => {
        const fullName = row.full_name_enc
          ? await decryptText(row.full_name_enc, c.env.ENCRYPTION_KEY)
          : 'Removed Tenant';
        const phone = row.phone_enc
          ? await decryptText(row.phone_enc, c.env.ENCRYPTION_KEY)
          : null;
        const rentBalanceNgwee = row.rent_charged_ngwee - row.rent_paid_ngwee;
        const depositBalanceNgwee = row.deposit_charged_ngwee - row.deposit_paid_ngwee;

        return {
          id: row.id,
          roomId: row.room_id,
          roomNumber: row.room_number,
          fullName,
          phone,
          dueDay: row.due_day,
          monthlyRentNgwee: row.rent_override_ngwee ?? row.room_rent_ngwee ?? 0,
          moveInDate: row.move_in_date,
          moveOutDate: row.move_out_date,
          isActive: row.is_active,
          deletedAt: row.deleted_at,
          hasPin: row.has_pin,
          rentChargedNgwee: row.rent_charged_ngwee,
          rentPaidNgwee: row.rent_paid_ngwee,
          rentBalanceNgwee,
          depositChargedNgwee: row.deposit_charged_ngwee,
          depositPaidNgwee: row.deposit_paid_ngwee,
          depositHeldNgwee: row.deposit_held_ngwee,
          depositBalanceNgwee,
          totalBalanceNgwee: rentBalanceNgwee + depositBalanceNgwee,
        };
      })
    );

    return c.json({ tenants });
  } catch (err) {
    console.error('GET /api/tenants failed:', err);
    return c.json({ error: formatError(err) }, 500);
  }
});

app.post('/api/tenants', async (c) => {
  try {
    const body = (await c.req.json()) as {
      roomId?: number;
      fullName?: string;
      phone?: string;
      dueDay?: number;
      rentOverrideZmw?: number | null;
      moveInDate?: string;
      chargeDepositZmw?: number;
      chargeFirstMonthRent?: boolean;
      pin?: string;
    };

    const fullName = (body.fullName ?? '').trim();
    if (!fullName) return c.json({ error: 'Tenant name is required' }, 400);
    if (fullName.length > 200) return c.json({ error: 'Tenant name must be 200 characters or fewer' }, 400);

    const normalizedPhone = normalizeZambianPhone(body.phone ?? '');
    const roomId = Number(body.roomId);
    if (!Number.isInteger(roomId) || roomId <= 0) {
      return c.json({ error: 'Select a valid room' }, 400);
    }

    const dueDay = Number(body.dueDay ?? 8);
    if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 28) {
      return c.json({ error: 'Due day must be between 1 and 28' }, 400);
    }

    const pin = body.pin ? String(body.pin).trim() : generateRandomPin();
    if (!/^\d{6}$/.test(pin)) {
      return c.json({ error: 'Tenant PIN must be 6 digits' }, 400);
    }

    const moveInDate = body.moveInDate || getLusakaToday();
    if (!isIsoDate(moveInDate)) {
      return c.json({ error: 'Enter a valid move-in date in YYYY-MM-DD format' }, 400);
    }

    const rentOverrideZmw = body.rentOverrideZmw == null
      ? null
      : Number(body.rentOverrideZmw);
    if (rentOverrideZmw !== null && (!Number.isFinite(rentOverrideZmw) || rentOverrideZmw < 0)) {
      return c.json({ error: 'Rent override must be zero or a positive amount' }, 400);
    }
    const rentOverrideNgwee = rentOverrideZmw && rentOverrideZmw > 0
      ? zmwToNgwee(rentOverrideZmw)
      : null;

    const chargeDepositZmw = body.chargeDepositZmw === undefined
      ? 0
      : Number(body.chargeDepositZmw);
    if (!Number.isFinite(chargeDepositZmw) || chargeDepositZmw < 0) {
      return c.json({ error: 'Security deposit must be zero or a positive amount' }, 400);
    }
    const chargeDepositNgwee = chargeDepositZmw > 0
      ? zmwToNgwee(chargeDepositZmw)
      : 0;

    const fullNameEnc = await encryptText(fullName, c.env.ENCRYPTION_KEY);
    const phoneEnc = await encryptText(normalizedPhone, c.env.ENCRYPTION_KEY);
    const phoneHash = await hashPhone(normalizedPhone, c.env.ENCRYPTION_KEY);
    const pinHash = await hashSecret(pin);

    const sql = getDb(c.env.DATABASE_URL);
    const tenant = await createTenant(sql, {
      roomId,
      fullNameEnc,
      phoneEnc,
      phoneHash,
      pinHash,
      dueDay,
      rentOverrideNgwee,
      moveInDate,
      chargeDepositNgwee,
      chargeFirstMonthRent: body.chargeFirstMonthRent !== false,
    });

    return c.json({ tenant, generatedPin: pin }, 201);
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.post('/api/tenants/:id/pin', async (c) => {
  try {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { pin?: string };
    const pin = body.pin ? String(body.pin).trim() : generateRandomPin();
    if (!/^\d{6}$/.test(pin)) {
      return c.json({ error: 'PIN must be 6 digits' }, 400);
    }
    const pinHash = await hashSecret(pin);
    const sql = getDb(c.env.DATABASE_URL);
    const ok = await setTenantPinHash(sql, id, pinHash);
    if (!ok) {
      return c.json({ error: 'Active tenant not found' }, 404);
    }
    return c.json({ pin });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

// Option B: Delete/anonymize tenant PII while preserving historical financial totals
app.delete('/api/tenants/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const sql = getDb(c.env.DATABASE_URL);
    const updated = await anonymizeTenant(sql, id);
    if (!updated) {
      return c.json({ error: 'Tenant not found' }, 404);
    }
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.get('/api/tenants/:id/charges', async (c) => {
  try {
    const sql = getDb(c.env.DATABASE_URL);
    const charges = await listChargesForTenant(sql, c.req.param('id'));
    return c.json({ charges });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

// --- CHARGES ---
app.post('/api/charges/generate', async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as { month?: string };
    const month = body.month || getLusakaToday().slice(0, 7);
    if (!isYearMonth(month)) {
      return c.json({ error: 'Month must be in YYYY-MM format' }, 400);
    }
    const sql = getDb(c.env.DATABASE_URL);
    const created = await generateMonthlyRentCharges(sql, month);
    return c.json({ month, createdCount: created.length });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

// --- INVOICES & CREDIT NOTES ---
app.get('/api/invoices', async (c) => {
  try {
    const sql = getDb(c.env.DATABASE_URL);
    const rows = await listInvoices(sql, c.req.query('tenantId'));
    const invoices = await Promise.all(rows.map(async (row) => ({
      ...row,
      tenantName: row.full_name_enc
        ? await decryptText(row.full_name_enc as string, c.env.ENCRYPTION_KEY)
        : 'Removed Tenant',
    })));
    return c.json({ invoices });
  } catch (err) {
    return c.json({ error: formatError(err) }, 500);
  }
});

app.get('/api/zra/profile', async (c) => {
  try {
    c.header('Cache-Control', 'no-store');
    const profile = await getLandlordProfile(getDb(c.env.DATABASE_URL));
    if (!profile) return c.json({ error: 'Landlord profile is not initialized' }, 500);
    return c.json({
      profile: {
        legalName: profile.legal_name,
        pacraRegNo: profile.pacra_reg_no,
        tpin: profile.tpin,
        fiscalizationEnabled: profile.zra_fiscalization_enabled,
        fiscalizationMode: profile.zra_smart_invoice_mode,
      },
    });
  } catch (err) {
    return c.json({ error: formatError(err) }, 500);
  }
});

app.put('/api/zra/profile', async (c) => {
  try {
    c.header('Cache-Control', 'no-store');
    const body = (await c.req.json()) as {
      legalName?: string;
      pacraRegNo?: string;
      tpin?: string;
      fiscalizationEnabled?: boolean;
      fiscalizationMode?: string;
    };
    const legalName = body.legalName?.trim() || null;
    const pacraRegNo = body.pacraRegNo?.trim() || null;
    const tpin = body.tpin?.trim() || null;
    if (legalName && legalName.length > 200) return c.json({ error: 'Legal name must be 200 characters or fewer' }, 400);
    if (pacraRegNo && pacraRegNo.length > 100) return c.json({ error: 'PACRA registration number must be 100 characters or fewer' }, 400);
    if (tpin && !/^\d{10}$/.test(tpin)) return c.json({ error: 'ZRA TPIN must contain exactly 10 digits' }, 400);
    if (typeof body.fiscalizationEnabled !== 'boolean') {
      return c.json({ error: 'Choose whether Smart Invoice fiscalization is enabled' }, 400);
    }
    if (
      body.fiscalizationMode !== 'mock' &&
      body.fiscalizationMode !== 'sandbox' &&
      body.fiscalizationMode !== 'production'
    ) {
      return c.json({ error: 'Fiscalization mode must be mock, sandbox, or production' }, 400);
    }

    const profile = await updateLandlordProfile(getDb(c.env.DATABASE_URL), {
      legalName,
      pacraRegNo,
      tpin,
      fiscalizationEnabled: body.fiscalizationEnabled,
      fiscalizationMode: body.fiscalizationMode,
    });
    if (!profile) return c.json({ error: 'Landlord profile is not initialized' }, 500);
    return c.json({ profile });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.get('/api/zra/returns', async (c) => {
  try {
    c.header('Cache-Control', 'no-store');
    const month = c.req.query('month') || getLusakaToday().slice(0, 7);
    if (!isYearMonth(month)) return c.json({ error: 'Month must be in YYYY-MM format' }, 400);
    const report = await buildZraReturn(getDb(c.env.DATABASE_URL), month);
    return c.json({ report });
  } catch (err) {
    return c.json({ error: formatError(err) }, 500);
  }
});

app.get('/api/zra/returns/:month/export', async (c) => {
  try {
    const month = c.req.param('month');
    const format = c.req.query('format') || 'csv';
    if (!isYearMonth(month)) return c.json({ error: 'Month must be in YYYY-MM format' }, 400);
    if (format !== 'csv' && format !== 'json') {
      return c.json({ error: 'Export format must be csv or json' }, 400);
    }
    const headers = {
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="zra-return-${month}.${format}"`,
    };
    const report = await buildZraReturn(getDb(c.env.DATABASE_URL), month);
    if (format === 'json') {
      return new Response(JSON.stringify(report, null, 2), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...headers,
        },
      });
    }
    const columns: Array<[string, string | number | boolean | null]> = [
      ['Return month', report.month],
      ['Landlord legal name', report.landlordLegalName],
      ['PACRA registration number', report.pacraRegNo],
      ['ZRA TPIN', report.tpin],
      ['Gross rent collected (ZMW)', (report.grossRentCollectedNgwee / 100).toFixed(2)],
      ['Taxable deposit forfeitures (ZMW)', (report.taxableForfeituresNgwee / 100).toFixed(2)],
      ['Total taxable rent (ZMW)', (report.totalTaxableRentNgwee / 100).toFixed(2)],
      ['Cumulative YTD rent (ZMW)', (report.ytdRentNgwee / 100).toFixed(2)],
      ['Rental tax due this month (ZMW)', (report.taxDueNgwee / 100).toFixed(2)],
      ['Payment count', report.paymentCount],
      ['Filing deadline', report.filingDeadline],
      ['Nil Return required', report.nilReturnRequired],
    ];
    const csv = columns.map(([label, value]) => `${csvCell(label)},${csvCell(value)}`).join('\r\n');
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        ...headers,
      },
    });
  } catch (err) {
    return c.json({ error: formatError(err) }, 500);
  }
});

app.post('/api/invoices', async (c) => {
  try {
    const body = (await c.req.json()) as {
      tenantId?: string;
      periodStart?: string;
      periodEnd?: string;
      dueDate?: string;
      lines?: Array<{ lineType?: string; description?: string; amountZmw?: number }>;
    };
    if (!body.tenantId) return c.json({ error: 'Select a tenant for this invoice' }, 400);
    if (!isIsoDate(body.periodStart) || !isIsoDate(body.periodEnd) || !isIsoDate(body.dueDate)) {
      return c.json({ error: 'Enter valid billing period and due dates' }, 400);
    }
    if (body.periodEnd < body.periodStart) {
      return c.json({ error: 'Billing period end date cannot be earlier than start date' }, 400);
    }
    if (!Array.isArray(body.lines) || body.lines.length === 0 || body.lines.length > 50) {
      return c.json({ error: 'Add between 1 and 50 invoice lines' }, 400);
    }

    const allowedLineTypes = ['rent', 'commercial_addon', 'other'];
    const lines = body.lines.map((line) => {
      const description = line.description?.trim();
      if (!line.lineType || !allowedLineTypes.includes(line.lineType)) {
        throw new Error('Invoice line type is invalid');
      }
      if (!description || description.length > 200) {
        throw new Error('Invoice line descriptions must be 1-200 characters');
      }
      return {
        lineType: line.lineType as 'rent' | 'commercial_addon' | 'other',
        description,
        amountNgwee: zmwToNgwee(line.amountZmw),
      };
    });

    const sql = getDb(c.env.DATABASE_URL);
    const invoice = await createInvoiceDraftWithLines(sql, {
      tenantId: body.tenantId,
      periodStart: body.periodStart,
      periodEnd: body.periodEnd,
      dueDate: body.dueDate,
      lines,
    });
    return c.json({ invoice }, 201);
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.delete('/api/invoices/:id', async (c) => {
  try {
    const deleted = await deleteDraftInvoice(getDb(c.env.DATABASE_URL), c.req.param('id'));
    if (!deleted) return c.json({ error: 'Invoice not found' }, 404);
    return c.json({ ok: true });
  } catch (err) {
    const msg = formatError(err);
    return c.json({ error: msg }, msg.includes('Issued invoices') ? 409 : 400);
  }
});

app.post('/api/invoices/:id/issue', async (c) => {
  try {
    const invoice = await issueInvoice(getDb(c.env.DATABASE_URL), c.req.param('id'));
    if (!invoice) return c.json({ error: 'Invoice not found' }, 404);
    return c.json({ invoice });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.post('/api/invoices/:id/fiscalize', async (c) => {
  const sql = getDb(c.env.DATABASE_URL);
  const invoiceId = c.req.param('id');
  try {
    const profileRow = await getLandlordProfile(sql);
    if (!profileRow) return c.json({ error: 'Landlord profile is not initialized' }, 500);
    if (!profileRow.zra_fiscalization_enabled) {
      return c.json({ error: 'Enable Smart Invoice fiscalization in the ZRA Tax tab first' }, 409);
    }
    const profile = zraFiscalizationProfile(profileRow);
    const row = await getInvoiceFiscalizationDocument(sql, invoiceId);
    if (!row) return c.json({ error: 'Invoice not found' }, 404);
    if (row.zra_fiscalized) return c.json({ error: 'Invoice is already fiscalized' }, 409);
    if (!['ISSUED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'].includes(String(row.status))) {
      return c.json({ error: 'Only issued invoices can be fiscalized' }, 409);
    }

    const lines = Array.isArray(row.lines) ? row.lines : [];
    const document = {
      type: 'invoice' as const,
      documentNumber: String(row.invoice_number),
      issueDate: String(row.issued_at),
      tenantName: row.full_name_enc
        ? await decryptText(String(row.full_name_enc), c.env.ENCRYPTION_KEY)
        : 'Removed Tenant',
      roomNumber: typeof row.room_number === 'string' ? row.room_number : null,
      currencyCode: 'ZMW' as const,
      subtotalNgwee: Number(row.subtotal_ngwee),
      vatAmountNgwee: Number(row.vat_amount_ngwee),
      totalNgwee: Number(row.total_ngwee),
      lines: lines.map((line: Record<string, unknown>) => ({
        description: String(line.description),
        amountNgwee: Number(line.amountNgwee),
        vatAmountNgwee: Number(line.vatAmountNgwee),
      })),
    };
    const service = new ZraSmartInvoiceService(c.env);
    if (profile.mode === 'mock') {
      return c.json({ result: await service.fiscalize(profile, document) });
    }
    if (!(await beginInvoiceFiscalization(sql, invoiceId))) {
      return c.json({ error: 'Invoice fiscalization is already in progress or unavailable' }, 409);
    }

    const result = await service.fiscalize(profile, document);
    if (result.fiscalized) {
      const saved = await saveInvoiceFiscalization(sql, invoiceId, result.fields);
      if (!saved) throw new Error('VSDC accepted the invoice but the fiscalization result was not saved');
    }
    return c.json({ result });
  } catch (err) {
    try {
      await failInvoiceFiscalization(sql, invoiceId);
    } catch (saveErr) {
      console.error('Could not mark invoice fiscalization as failed:', saveErr);
    }
    return c.json({ error: formatError(err) }, 502);
  }
});

app.post('/api/invoices/:id/credit-notes', async (c) => {
  try {
    const body = (await c.req.json()) as {
      amountZmw?: number;
      vatAmountZmw?: number;
      reason?: string;
    };
    const reason = body.reason?.trim();
    if (!reason || reason.length > 500) {
      return c.json({ error: 'Enter a credit note reason of 1-500 characters' }, 400);
    }
    const vatAmountZmw = body.vatAmountZmw === undefined ? 0 : Number(body.vatAmountZmw);
    if (!Number.isFinite(vatAmountZmw) || vatAmountZmw < 0) {
      return c.json({ error: 'VAT credit must be zero or a positive amount' }, 400);
    }
    const creditNote = await createCreditNoteDraft(getDb(c.env.DATABASE_URL), {
      invoiceId: c.req.param('id'),
      amountNgwee: zmwToNgwee(body.amountZmw),
      vatAmountNgwee: Math.round(vatAmountZmw * 100),
      reason,
    });
    if (!creditNote) {
      return c.json({ error: 'Credit notes require an issued invoice that has not been fully credited' }, 409);
    }
    return c.json({ creditNote }, 201);
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.delete('/api/credit-notes/:id', async (c) => {
  try {
    const result = await deleteDraftCreditNote(getDb(c.env.DATABASE_URL), c.req.param('id'));
    if (result === 'not_found') return c.json({ error: 'Credit note not found' }, 404);
    if (result === 'issued') return c.json({ error: 'Issued credit notes cannot be deleted' }, 409);
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.post('/api/credit-notes/:id/issue', async (c) => {
  try {
    const creditNote = await issueCreditNote(getDb(c.env.DATABASE_URL), c.req.param('id'));
    if (!creditNote) return c.json({ error: 'Credit note not found' }, 404);
    return c.json({ creditNote });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

// --- PAYMENTS ---
app.get('/api/payments', async (c) => {
  try {
    const sql = getDb(c.env.DATABASE_URL);
    const rows = await listPayments(sql, 50);
    const payments = await Promise.all(
      rows.map(async (row) => {
        const tenantName = row.full_name_enc
          ? await decryptText(row.full_name_enc as string, c.env.ENCRYPTION_KEY)
          : 'Removed Tenant';
        return {
          id: row.id,
          tenantId: row.tenant_id,
          tenantName,
          roomNumber: row.room_number,
          category: row.category,
          paidAt: row.paid_at,
          amountNgwee: row.amount_ngwee,
          method: row.method,
          reference: row.reference,
          provider: row.provider,
          status: row.status,
          receiptNumber: row.receipt_number,
          notes: row.notes,
          ytdRentAfterNgwee: Math.round(Number(row.ytd_rent_after_zmw || 0) * 100),
          taxWithheldNgwee: Math.round(Number(row.tax_withheld_for_zra_zmw || 0) * 100),
          netLandlordCashNgwee: Math.round(Number(row.net_landlord_cash_zmw || 0) * 100),
        };
      })
    );
    return c.json({ payments });
  } catch (err) {
    return c.json({ error: formatError(err) }, 500);
  }
});

app.post('/api/payments/:id/reverse', async (c) => {
  try {
    const result = await reversePayment(getDb(c.env.DATABASE_URL), c.req.param('id'));
    if (result === 'not_found') return c.json({ error: 'Payment not found' }, 404);
    if (result === 'already_reversed') return c.json({ error: 'Payment is already reversed' }, 409);
    if (result === 'fiscalized') {
      return c.json({
        error: 'A fiscalized receipt cannot be reversed until its ZRA correction is recorded',
      }, 409);
    }
    if (result === 'fiscalizing') {
      return c.json({
        error: 'Wait for receipt fiscalization to finish before reversing this payment',
      }, 409);
    }
    if (result === 'not_confirmed') {
      return c.json({ error: 'Only confirmed payments can be reversed' }, 409);
    }
    return c.json({ ok: true, status: 'reversed' });
  } catch (err) {
    const msg = formatError(err);
    const status = msg.includes('already been refunded or forfeited') ? 409 : 400;
    return c.json({ error: msg }, status);
  }
});

app.post('/api/payments', async (c) => {
  try {
    const body = (await c.req.json()) as {
      tenantId?: string;
      category?: PaymentCategory;
      amountZmw?: number;
      method?: PaymentMethod;
      reference?: string;
      paidAt?: string;
      notes?: string;
    };

    if (!body.tenantId) return c.json({ error: 'Select a tenant' }, 400);
    if (!body.category || !['rent', 'deposit'].includes(body.category)) {
      return c.json({ error: 'Select rent or security deposit' }, 400);
    }
    const category: PaymentCategory = body.category;
    const method = body.method;
    if (!method || !['mtn', 'airtel', 'cash'].includes(method)) {
      return c.json({ error: 'Method must be mtn, airtel, or cash' }, 400);
    }
    if (body.paidAt && !isIsoDate(body.paidAt)) {
      return c.json({ error: 'Enter a valid payment date in YYYY-MM-DD format' }, 400);
    }

    const amountNgwee = zmwToNgwee(body.amountZmw);
    if (amountNgwee > 2147483647) {
      return c.json({ error: 'Amount exceeds the supported payment limit' }, 400);
    }
    const reference = body.reference?.trim() || null;
    if ((method === 'mtn' || method === 'airtel') && !reference) {
      return c.json({ error: 'Enter the MTN or Airtel transaction reference' }, 400);
    }

    const sql = getDb(c.env.DATABASE_URL);
    const payment = await logManualPayment(sql, {
      tenantId: body.tenantId,
      category,
      amountNgwee,
      method,
      reference,
      paidAt: body.paidAt || null,
      notes: body.notes?.trim() || null,
    });

    // Notify admin via SMS (never fails the payment if SMS fails)
    try {
      const tenantName = payment.full_name_enc
        ? await decryptText(payment.full_name_enc as string, c.env.ENCRYPTION_KEY)
        : 'Tenant';
      await notifyAdminPaymentLogged(c.env, {
        paymentId: payment.id as string,
        tenantId: body.tenantId,
        tenantName,
        roomNumber: (payment.room_number as string | null) ?? null,
        amountNgwee,
        method,
        receiptNumber: payment.receipt_number as string,
      });
    } catch (err) {
      console.error('Payment was recorded, but the admin SMS notification failed:', err);
    }

    return c.json({
      payment: {
        ...payment,
        ytdRentAfterNgwee: Math.round(Number(payment.ytd_rent_after_zmw || 0) * 100),
        taxWithheldNgwee: Math.round(Number(payment.tax_withheld_for_zra_zmw || 0) * 100),
        netLandlordCashNgwee: Math.round(Number(payment.net_landlord_cash_zmw || 0) * 100),
      },
    }, 201);
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.get('/api/payments/:id/receipt', async (c) => {
  try {
    const id = c.req.param('id');
    const sql = getDb(c.env.DATABASE_URL);
    const row = await getPaymentReceiptById(sql, id);
    if (!row) {
      return c.json({ error: 'Receipt not found' }, 404);
    }

    const tenantName = row.full_name_enc
      ? await decryptText(row.full_name_enc as string, c.env.ENCRYPTION_KEY)
      : 'Removed Tenant';
    const tenantPhone = row.phone_enc
      ? await decryptText(row.phone_enc as string, c.env.ENCRYPTION_KEY)
      : null;

    const rentBalanceNgwee = (row.rent_charged_ngwee as number) - (row.rent_paid_ngwee as number);
    const depositBalanceNgwee =
      (row.deposit_charged_ngwee as number) - (row.deposit_paid_ngwee as number);

    return c.json({
      receipt: {
        id: row.id,
        houseName: c.env.HOUSE_NAME || 'Zoi Boarding House',
        receiptNumber: row.receipt_number,
        paidAt: row.paid_at,
        paidDate: row.paid_date_local,
        amountNgwee: row.amount_ngwee,
        category: row.category,
        method: row.method,
        reference: row.reference,
        status: row.status,
        notes: row.notes,
        ytdRentAfterNgwee: Math.round(Number(row.ytd_rent_after_zmw || 0) * 100),
        taxWithheldNgwee: Math.round(Number(row.tax_withheld_for_zra_zmw || 0) * 100),
        netLandlordCashNgwee: Math.round(Number(row.net_landlord_cash_zmw || 0) * 100),
        tenantName,
        tenantPhone,
        roomNumber: row.room_number,
        rentBalanceNgwee,
        depositBalanceNgwee,
        depositHeldNgwee: row.deposit_held_ngwee,
        totalBalanceNgwee: rentBalanceNgwee + depositBalanceNgwee,
        fiscalization: fiscalizationPayload({
          sdc_id: row.sdc_id,
          fiscal_invoice_number: row.fiscal_invoice_number,
          fiscal_signature: row.fiscal_signature,
          vsdc_timestamp: row.vsdc_timestamp,
          zra_qr_url: row.zra_qr_url,
          zra_fiscalized: row.zra_fiscalized,
        }),
      },
    });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.post('/api/payments/:id/fiscalize', async (c) => {
  const sql = getDb(c.env.DATABASE_URL);
  const paymentId = c.req.param('id');
  try {
    const profileRow = await getLandlordProfile(sql);
    if (!profileRow) return c.json({ error: 'Landlord profile is not initialized' }, 500);
    if (!profileRow.zra_fiscalization_enabled) {
      return c.json({ error: 'Enable Smart Invoice fiscalization in the ZRA Tax tab first' }, 409);
    }
    const profile = zraFiscalizationProfile(profileRow);
    const row = await getPaymentFiscalizationDocument(sql, paymentId);
    if (!row) return c.json({ error: 'Receipt not found' }, 404);
    if (row.zra_fiscalized) return c.json({ error: 'Receipt is already fiscalized' }, 409);
    if (row.category !== 'rent' || row.status !== 'confirmed') {
      return c.json({ error: 'Only confirmed rent receipts can be fiscalized' }, 409);
    }

    const amountNgwee = Number(row.amount_ngwee);
    const vatAmountNgwee = Number(row.vat_amount_ngwee || 0);
    const document = {
      type: 'receipt' as const,
      documentNumber: String(row.receipt_number),
      issueDate: String(row.paid_at),
      tenantName: row.full_name_enc
        ? await decryptText(String(row.full_name_enc), c.env.ENCRYPTION_KEY)
        : 'Removed Tenant',
      roomNumber: typeof row.room_number === 'string' ? row.room_number : null,
      currencyCode: 'ZMW' as const,
      subtotalNgwee: amountNgwee,
      vatAmountNgwee,
      totalNgwee: amountNgwee + vatAmountNgwee,
      lines: [{
        description: `Residential rent${typeof row.room_number === 'string' ? ` - Room ${row.room_number}` : ''}`,
        amountNgwee,
        vatAmountNgwee,
      }],
    };
    const service = new ZraSmartInvoiceService(c.env);
    if (profile.mode === 'mock') {
      return c.json({ result: await service.fiscalize(profile, document) });
    }
    if (!(await beginPaymentFiscalization(sql, paymentId))) {
      return c.json({ error: 'Receipt fiscalization is already in progress or unavailable' }, 409);
    }

    const result = await service.fiscalize(profile, document);
    if (result.fiscalized) {
      const saved = await savePaymentFiscalization(sql, paymentId, result.fields);
      if (!saved) throw new Error('VSDC accepted the receipt but the fiscalization result was not saved');
    }
    return c.json({ result });
  } catch (err) {
    try {
      await failPaymentFiscalization(sql, paymentId);
    } catch (saveErr) {
      console.error('Could not mark receipt fiscalization as failed:', saveErr);
    }
    return c.json({ error: formatError(err) }, 502);
  }
});

// --- LANDLORD EXPENSES ---
app.get('/api/expenses', async (c) => {
  try {
    const sql = getDb(c.env.DATABASE_URL);
    const expenses = await listLandlordExpenses(sql);
    return c.json({ expenses });
  } catch (err) {
    return c.json({ error: formatError(err) }, 500);
  }
});

app.post('/api/expenses', async (c) => {
  try {
    const body = (await c.req.json()) as {
      expenseDate?: string;
      category?: string;
      amountZmw?: number;
      notes?: string;
    };
    if (!isIsoDate(body.expenseDate)) {
      return c.json({ error: 'Enter an expense date in YYYY-MM-DD format' }, 400);
    }
    const category = body.category?.trim();
    if (!category || category.length > 80) {
      return c.json({ error: 'Enter an expense category of 1-80 characters' }, 400);
    }
    const notes = body.notes?.trim() || null;
    if (notes && notes.length > 500) return c.json({ error: 'Notes must be 500 characters or fewer' }, 400);

    const expense = await createLandlordExpense(getDb(c.env.DATABASE_URL), {
      expenseDate: body.expenseDate,
      category,
      amountNgwee: zmwToNgwee(body.amountZmw),
      notes,
    });
    return c.json({ expense }, 201);
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.post('/api/deposits/:tenantId/adjustments', async (c) => {
  try {
    const body = (await c.req.json()) as {
      transactionType?: string;
      amountZmw?: number;
      effectiveDate?: string;
      notes?: string;
    };
    const allowedTypes = ['refund', 'forfeiture_rent', 'forfeiture_damages'];
    if (!body.transactionType || !allowedTypes.includes(body.transactionType)) {
      return c.json({ error: 'Select a deposit refund or forfeiture type' }, 400);
    }
    if (!isIsoDate(body.effectiveDate)) {
      return c.json({ error: 'Enter an effective date in YYYY-MM-DD format' }, 400);
    }
    const notes = body.notes?.trim() || null;
    if (!notes) return c.json({ error: 'A reason is required for deposit adjustments' }, 400);
    if (notes.length > 500) return c.json({ error: 'Reason must be 500 characters or fewer' }, 400);

    const adjustment = await recordDepositAdjustment(getDb(c.env.DATABASE_URL), {
      tenantId: c.req.param('tenantId'),
      transactionType: body.transactionType as 'refund' | 'forfeiture_rent' | 'forfeiture_damages',
      amountNgwee: zmwToNgwee(body.amountZmw),
      effectiveAt: `${body.effectiveDate}T12:00:00Z`,
      notes,
    });
    return c.json({ adjustment }, 201);
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.get('/api/deposits', async (c) => {
  try {
    const rows = await listDepositLedgers(getDb(c.env.DATABASE_URL));
    const deposits = await Promise.all(rows.map(async (row) => ({
      ...row,
      tenantName: row.full_name_enc
        ? await decryptText(row.full_name_enc as string, c.env.ENCRYPTION_KEY)
        : 'Removed Tenant',
    })));
    return c.json({ deposits });
  } catch (err) {
    return c.json({ error: formatError(err) }, 500);
  }
});

// --- DASHBOARD ---
app.get('/api/dashboard', async (c) => {
  try {
    const todayIso = getLusakaToday();
    const requestedMonth = c.req.query('month');
    const month = requestedMonth || todayIso.slice(0, 7);
    if (!isYearMonth(month)) {
      return c.json({ error: 'Month must be in YYYY-MM format' }, 400);
    }

    const sql = getDb(c.env.DATABASE_URL);
    const [rooms, tenantRows, rentCharges, collections, expenses] = await Promise.all([
      listRooms(sql),
      listTenantsWithBalances(sql, false),
      listActiveRentCharges(sql),
      getMonthlyCollections(sql, month),
      getMonthlyExpenses(sql, month),
    ]);

    const chargesByTenant = new Map<string, RentChargeItem[]>();
    for (const ch of rentCharges) {
      const list = chargesByTenant.get(ch.tenant_id);
      if (list) list.push(ch);
      else chargesByTenant.set(ch.tenant_id, [ch]);
    }

    const tenants = await Promise.all(
      tenantRows.map(async (row) => {
        const fullName = row.full_name_enc
          ? await decryptText(row.full_name_enc, c.env.ENCRYPTION_KEY)
          : 'Removed Tenant';
        const phone = row.phone_enc
          ? await decryptText(row.phone_enc, c.env.ENCRYPTION_KEY)
          : null;

        const computed = computeTenantRentStatus(
          chargesByTenant.get(row.id) ?? [],
          row.rent_charged_ngwee,
          row.rent_paid_ngwee,
          row.deposit_charged_ngwee,
          row.deposit_paid_ngwee,
          todayIso
        );

        return {
          id: row.id,
          roomId: row.room_id,
          roomNumber: row.room_number,
          fullName,
          phone,
          dueDay: row.due_day,
          monthlyRentNgwee: row.rent_override_ngwee ?? row.room_rent_ngwee ?? 0,
          ...computed,
        };
      })
    );

    const statusOrder: Record<string, number> = {
      overdue: 0,
      partial: 1,
      upcoming: 2,
      paid: 3,
    };
    tenants.sort((a, b) => {
      const rankDiff = statusOrder[a.status] - statusOrder[b.status];
      if (rankDiff !== 0) return rankDiff;
      if (b.daysOverdue !== a.daysOverdue) return b.daysOverdue - a.daysOverdue;
      return b.totalBalanceNgwee - a.totalBalanceNgwee;
    });

    let outstandingRentNgwee = 0;
    let outstandingDepositNgwee = 0;
    let overdueCount = 0;
    let partialCount = 0;
    let paidCount = 0;
    let upcomingCount = 0;

    for (const t of tenants) {
      outstandingRentNgwee += Math.max(0, t.rentBalanceNgwee);
      outstandingDepositNgwee += Math.max(0, t.depositBalanceNgwee);
      if (t.status === 'overdue') overdueCount++;
      else if (t.status === 'partial') partialCount++;
      else if (t.status === 'upcoming') upcomingCount++;
      else paidCount++;
    }

    const roomSummaries = rooms.map((r) => {
      const roomTenants = tenants.filter((t) => t.roomId === r.id);
      const rentOwedNgwee = roomTenants.reduce((sum, t) => sum + Math.max(0, t.rentBalanceNgwee), 0);
      const depositOwedNgwee = roomTenants.reduce((sum, t) => sum + Math.max(0, t.depositBalanceNgwee), 0);
      const rOverdue = roomTenants.filter((t) => t.status === 'overdue').length;
      const rPartial = roomTenants.filter((t) => t.status === 'partial').length;
      const rUpcoming = roomTenants.filter((t) => t.status === 'upcoming').length;
      const rPaid = roomTenants.filter((t) => t.status === 'paid').length;

      let roomStatus: 'empty' | 'overdue' | 'partial' | 'upcoming' | 'paid' = 'paid';
      if (roomTenants.length === 0) roomStatus = 'empty';
      else if (rOverdue > 0) roomStatus = 'overdue';
      else if (rPartial > 0) roomStatus = 'partial';
      else if (rUpcoming > 0) roomStatus = 'upcoming';

      return {
        id: r.id,
        roomNumber: r.room_number,
        capacity: r.capacity,
        occupiedCount: r.occupied_count,
        monthlyRentNgwee: r.monthly_rent_ngwee,
        rentOwedNgwee,
        depositOwedNgwee,
        overdueCount: rOverdue,
        partialCount: rPartial,
        upcomingCount: rUpcoming,
        paidCount: rPaid,
        roomStatus,
      };
    });

    return c.json({
      today: todayIso,
      month,
      collectedThisMonth: {
        totalNgwee: collections.total_ngwee,
        rentNgwee: collections.rent_ngwee,
        depositNgwee: collections.deposit_ngwee,
        mtnNgwee: collections.mtn_ngwee,
        airtelNgwee: collections.airtel_ngwee,
        cashNgwee: collections.cash_ngwee,
        paymentCount: collections.payment_count,
      },
      landlordFinanceThisMonth: {
        grossRentReceivedNgwee: collections.rent_ngwee + Number(collections.forfeited_rent_ngwee),
        zraTaxReserveNgwee:
          Number(collections.tax_reserve_ngwee) + Number(collections.forfeiture_tax_reserve_ngwee),
        netSpendableCashNgwee:
          Number(collections.net_landlord_cash_ngwee) + Number(collections.forfeiture_net_cash_ngwee),
        operatingExpensesNgwee: Number(expenses.total_ngwee),
        operatingProfitBeforeTaxNgwee:
          collections.rent_ngwee + Number(collections.forfeited_rent_ngwee) - Number(expenses.total_ngwee),
      },
      outstanding: {
        rentNgwee: outstandingRentNgwee,
        depositNgwee: outstandingDepositNgwee,
        totalNgwee: outstandingRentNgwee + outstandingDepositNgwee,
        overdueCount,
        partialCount,
        upcomingCount,
        paidCount,
        activeTenantsCount: tenants.length,
      },
      rooms: roomSummaries,
      tenants,
    });
  } catch (err) {
    console.error('POST /api/sms/run-reminders failed:', err);
    return c.json({ error: formatError(err) }, 500);
  }
});

// --- SMS TEMPLATES, LOGS & REMINDERS ---
app.get('/api/sms/templates', async (c) => {
  try {
    const sql = getDb(c.env.DATABASE_URL);
    const templates = await listSmsTemplates(sql);
    return c.json({
      mode: c.env.SMS_MODE || 'mock',
      adminPhoneConfigured: Boolean(c.env.ADMIN_PHONE),
      templates,
    });
  } catch (err) {
    return c.json({ error: formatError(err) }, 500);
  }
});

app.put('/api/sms/templates/:key', async (c) => {
  try {
    const key = c.req.param('key');
    const body = (await c.req.json()) as {
      bodyTemplate?: string;
      daysOffset?: number;
      isEnabled?: boolean;
    };
    const bodyTemplate = (body.bodyTemplate ?? '').trim();
    if (!bodyTemplate) {
      return c.json({ error: 'Message text cannot be empty' }, 400);
    }
    const daysOffset = Number(body.daysOffset ?? 0);
    if (!Number.isInteger(daysOffset) || daysOffset < 0 || daysOffset > 30) {
      return c.json({ error: 'Days offset must be between 0 and 30' }, 400);
    }
    const sql = getDb(c.env.DATABASE_URL);
    const updated = await updateSmsTemplate(sql, key, {
      bodyTemplate,
      daysOffset,
      isEnabled: body.isEnabled !== false,
    });
    if (!updated) return c.json({ error: 'Template not found' }, 404);
    return c.json({ template: updated });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.get('/api/sms/logs', async (c) => {
  try {
    const sql = getDb(c.env.DATABASE_URL);
    const rows = await listSmsLogs(sql, 40);
    const logs = await Promise.all(
      rows.map(async (row) => {
        const message = await decryptText(row.message_enc as string, c.env.ENCRYPTION_KEY);
        const tenantName = row.full_name_enc
          ? await decryptText(row.full_name_enc as string, c.env.ENCRYPTION_KEY)
          : row.recipient_role === 'admin'
            ? 'Admin'
            : 'Removed Tenant';
        return {
          id: row.id,
          templateKey: row.template_key,
          recipientRole: row.recipient_role,
          tenantName,
          message,
          status: row.status,
          providerMessageId: row.provider_message_id,
          errorText: row.error_text,
          sentAt: row.sent_at,
        };
      })
    );

    return c.json({ logs });
  } catch (err) {
    return c.json({ error: formatError(err) }, 500);
  }
});

app.post('/api/sms/run-reminders', async (c) => {
  try {
    const summary = await runScheduledReminders(c.env);
    return c.json({ summary });
  } catch (err) {
    console.error('GET /api/dashboard failed:', err);
    return c.json({ error: formatError(err) }, 500);
  }
});

// --- TENANT PORTAL ROUTES (strictly scoped to session tenantId) ---
app.get('/api/tenant/me', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const sql = getDb(c.env.DATABASE_URL);
    const data = await getTenantPortalData(sql, tenantId);
    if (!data) {
      return c.json({ error: 'Tenant account is inactive' }, 404);
    }

    const todayIso = getLusakaToday();
    const row = data.tenant;
    const fullName = row.full_name_enc
      ? await decryptText(row.full_name_enc, c.env.ENCRYPTION_KEY)
      : 'Tenant';
    const phone = row.phone_enc
      ? await decryptText(row.phone_enc, c.env.ENCRYPTION_KEY)
      : null;

    const computed = computeTenantRentStatus(
      data.rentCharges,
      row.rent_charged_ngwee,
      row.rent_paid_ngwee,
      row.deposit_charged_ngwee,
      row.deposit_paid_ngwee,
      todayIso
    );

    return c.json({
      houseName: c.env.HOUSE_NAME || 'Zoi Boarding House',
      today: todayIso,
      tenant: {
        id: row.id,
        fullName,
        phone,
        roomNumber: row.room_number,
        dueDay: row.due_day,
        monthlyRentNgwee: row.rent_override_ngwee ?? row.room_rent_ngwee ?? 0,
        moveInDate: row.move_in_date,
        depositHeldNgwee: row.deposit_held_ngwee,
        ...computed,
      },
      hasMorePayments: data.hasMorePayments,
      payments: data.payments.map((p) => ({
        id: p.id,
        category: p.category,
        paidDate: p.paid_date,
        amountNgwee: p.amount_ngwee,
        method: p.method,
        reference: p.reference,
        status: p.status,
        receiptNumber: p.receipt_number,
        notes: p.notes,
        zraFiscalized: p.zra_fiscalized,
      })),
    });
  } catch (err) {
    return c.json({ error: formatError(err) }, 500);
  }
});

app.post('/api/tenant/me/suggestions', async (c) => {
  let parsedBody: unknown;
  try {
    parsedBody = await c.req.json();
  } catch {
    return c.json({ error: 'Suggestion details are required' }, 400);
  }
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    return c.json({ error: 'Suggestion details are required' }, 400);
  }
  const body = parsedBody as { category?: string; message?: string };

  const { category, message: rawMessage } = body;
  if (
    category !== 'maintenance' &&
    category !== 'billing' &&
    category !== 'facilities' &&
    category !== 'other'
  ) {
    return c.json({ error: 'Choose a suggestion category' }, 400);
  }
  if (typeof rawMessage !== 'string') {
    return c.json({ error: 'Enter a suggestion' }, 400);
  }
  const message = rawMessage.trim();
  const messageLength = Array.from(message).length;
  if (messageLength < 1 || messageLength > 1000) {
    return c.json({ error: 'Suggestions must be between 1 and 1000 characters' }, 400);
  }

  try {
    const messageEnc = await encryptText(message, c.env.ENCRYPTION_KEY);
    const suggestion = await createTenantSuggestion(getDb(c.env.DATABASE_URL), {
      tenantId: c.get('tenantId'),
      category,
      messageEnc,
    });
    if (!suggestion) {
      return c.json({ error: 'Tenant account is inactive' }, 404);
    }
    return c.json({ suggestion: { id: suggestion.id, createdAt: suggestion.created_at } }, 201);
  } catch (err) {
    console.error('POST /api/tenant/me/suggestions failed:', err);
    return c.json({ error: formatError(err) }, 500);
  }
});

app.get('/api/tenant/me/receipts/:id', async (c) => {
  try {
    const tenantId = c.get('tenantId');
    const paymentId = c.req.param('id');
    const sql = getDb(c.env.DATABASE_URL);
    const row = await getTenantReceiptById(sql, tenantId, paymentId);
    if (!row) {
      return c.json({ error: 'Receipt not found' }, 404);
    }
    if (row.status !== 'confirmed') {
      return c.json({ error: 'A receipt is available only for confirmed payments' }, 409);
    }

    const tenantName = row.full_name_enc
      ? await decryptText(row.full_name_enc as string, c.env.ENCRYPTION_KEY)
      : 'Tenant';
    const rentBalanceNgwee = (row.rent_charged_ngwee as number) - (row.rent_paid_ngwee as number);
    const depositBalanceNgwee =
      (row.deposit_charged_ngwee as number) - (row.deposit_paid_ngwee as number);

    return c.json({
      receipt: {
        id: row.id,
        houseName: c.env.HOUSE_NAME || 'Zoi Boarding House',
        receiptNumber: row.receipt_number,
        paidDate: row.paid_date_local,
        amountNgwee: row.amount_ngwee,
        category: row.category,
        method: row.method,
        reference: row.reference,
        notes: row.notes,
        tenantName,
        roomNumber: row.room_number,
        rentBalanceNgwee,
        depositBalanceNgwee,
        fiscalization: fiscalizationPayload({
          sdc_id: row.sdc_id,
          fiscal_invoice_number: row.fiscal_invoice_number,
          fiscal_signature: row.fiscal_signature,
          vsdc_timestamp: row.vsdc_timestamp,
          zra_qr_url: row.zra_qr_url,
          zra_fiscalized: row.zra_fiscalized,
        }),
      },
    });
  } catch (err) {
    return c.json({ error: formatError(err) }, 400);
  }
});

app.get('/api/suggestions', async (c) => {
  try {
    const rows = await listTenantSuggestions(getDb(c.env.DATABASE_URL));
    const suggestions = await Promise.all(rows.map(async (row) => ({
      id: row.id,
      category: row.category,
      message: await decryptText(row.message_enc, c.env.ENCRYPTION_KEY),
      status: row.status,
      createdAt: row.created_at,
      reviewedAt: row.reviewed_at,
      tenantName: row.full_name_enc
        ? await decryptText(row.full_name_enc, c.env.ENCRYPTION_KEY)
        : 'Removed tenant',
      roomNumber: row.room_number,
    })));
    return c.json({ suggestions });
  } catch (err) {
    console.error('GET /api/suggestions failed:', err);
    return c.json({ error: formatError(err) }, 500);
  }
});

app.post('/api/suggestions/:id/review', async (c) => {
  const suggestionId = c.req.param('id');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(suggestionId)) {
    return c.json({ error: 'Suggestion not found' }, 404);
  }
  try {
    const updated = await reviewTenantSuggestion(getDb(c.env.DATABASE_URL), suggestionId);
    if (!updated) return c.json({ error: 'New suggestion not found' }, 404);
    return c.json({ ok: true });
  } catch (err) {
    console.error('POST /api/suggestions/:id/review failed:', err);
    return c.json({ error: formatError(err) }, 500);
  }
});

// Step 5 (LATER): Automatic mobile money webhook endpoint will plug in here:
// app.post('/api/webhooks/lenco', async (c) => { ... verify signature, match phone_hash or reference, insert confirmed payment with provider='lenco' and external_id ... });

app.get('/tenant', (c) => {
  return c.env.ASSETS.fetch(new Request(new URL('/tenant.html', c.req.url), c.req.raw));
});

// Serve static frontend files for non-API routes
app.all('*', async (c) => {
  return c.env.ASSETS.fetch(c.req.raw);
});

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil((async () => {
      const results = await Promise.allSettled([
        runScheduledReminders(env),
        runZraFilingReminder(env),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') {
          console.error('Scheduled reminder job failed:', result.reason);
        }
      }
    })());
  },
};
