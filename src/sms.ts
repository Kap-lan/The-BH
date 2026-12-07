import { decryptText, encryptText, normalizeZambianPhone } from './crypto';
import { computeTenantRentStatus, diffDaysIso, getLusakaToday, type RentChargeItem } from './dashboard';
import {
  getDb,
  claimSmsLog,
  claimZraFilingReminder,
  finishSmsLog,
  finishZraFilingReminder,
  getLandlordProfile,
  getZraMonthlyReturn,
  listActiveRentCharges,
  listSmsTemplates,
  listTenantsWithBalances,
} from './db';
import type { Env, PaymentMethod } from './types';

function formatZmw(ngwee: number): string {
  const amount = (ngwee / 100).toFixed(2);
  return `K${Number(amount).toLocaleString('en-ZM', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function methodLabel(m: PaymentMethod): string {
  if (m === 'mtn') return 'MTN MoMo';
  if (m === 'airtel') return 'Airtel Money';
  return 'Cash';
}

export function renderSmsTemplate(
  template: string,
  vars: Record<string, string | number>
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) =>
    vars[key] !== undefined ? String(vars[key]) : ''
  );
}

interface SendResult {
  status: 'sent' | 'mocked' | 'failed';
  providerMessageId: string | null;
  errorText: string | null;
}

export async function sendSms(env: Env, toPhone: string, message: string): Promise<SendResult> {
  const configuredMode: string = env.SMS_MODE || 'mock';
  if (configuredMode !== 'mock' && configuredMode !== 'sandbox' && configuredMode !== 'live') {
    return {
      status: 'failed',
      providerMessageId: null,
      errorText: 'SMS_MODE must be mock, sandbox, or live',
    };
  }
  const mode = configuredMode;
  if (mode === 'mock') {
    return {
      status: 'mocked',
      providerMessageId: `mock-${Date.now()}`,
      errorText: null,
    };
  }

  if (!env.AT_API_KEY || (mode === 'live' && !env.AT_USERNAME)) {
    return {
      status: 'failed',
      providerMessageId: null,
      errorText: mode === 'live'
        ? 'AT_USERNAME or AT_API_KEY is not configured'
        : 'AT_API_KEY is not configured',
    };
  }

  const endpoint =
    mode === 'sandbox'
      ? 'https://api.sandbox.africastalking.com/version1/messaging'
      : 'https://api.africastalking.com/version1/messaging';

  const params = new URLSearchParams();
  params.set('username', mode === 'sandbox' ? 'sandbox' : env.AT_USERNAME!);
  params.set('to', toPhone);
  params.set('message', message);
  params.set('bulkSmsMode', '1');
  if (env.AT_SENDER_ID) {
    params.set('from', env.AT_SENDER_ID);
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        apiKey: env.AT_API_KEY,
      },
      body: params.toString(),
      signal: AbortSignal.timeout(15000),
    });

    let data: {
      SMSMessageData?: {
        Message?: string;
        Recipients?: Array<{ status?: string; statusCode?: number; messageId?: string }>;
      };
    };
    try {
      data = await res.json();
    } catch {
      return {
        status: 'failed',
        providerMessageId: null,
        errorText: 'Provider returned invalid JSON',
      };
    }

    const recipient = data.SMSMessageData?.Recipients?.[0];
    if (!res.ok) {
      return {
        status: 'failed',
        providerMessageId: null,
        errorText: `HTTP ${res.status}: ${data.SMSMessageData?.Message || 'Provider error'}`,
      };
    }

    if (!recipient || typeof recipient.status !== 'string') {
      return {
        status: 'failed',
        providerMessageId: null,
        errorText: 'Provider did not confirm delivery to a recipient',
      };
    }

    if (recipient.status.toLowerCase() !== 'success') {
      return {
        status: 'failed',
        providerMessageId: recipient.messageId ?? null,
        errorText: `AT status: ${recipient.status}`,
      };
    }

    return {
      status: 'sent',
      providerMessageId: recipient?.messageId ?? null,
      errorText: null,
    };
  } catch (err) {
    return {
      status: 'failed',
      providerMessageId: null,
      errorText: err instanceof Error ? err.message : 'Network error sending SMS',
    };
  }
}

export async function runScheduledReminders(env: Env) {
  const sql = getDb(env.DATABASE_URL);
  const todayIso = getLusakaToday();
  const houseName = env.HOUSE_NAME || 'Zoi Boarding House';

  const [templates, tenantRows, rentCharges] = await Promise.all([
    listSmsTemplates(sql),
    listTenantsWithBalances(sql, false),
    listActiveRentCharges(sql),
  ]);

  const templateMap = new Map(templates.map((t) => [t.key, t]));
  const chargesByTenant = new Map<string, RentChargeItem[]>();
  for (const ch of rentCharges) {
    const arr = chargesByTenant.get(ch.tenant_id);
    if (arr) arr.push(ch);
    else chargesByTenant.set(ch.tenant_id, [ch]);
  }

  let attempted = 0;
  let sentOrMocked = 0;
  let skippedAlreadySent = 0;
  let failed = 0;

  for (const row of tenantRows) {
    if (!row.phone_enc || !row.full_name_enc) continue;

    const computed = computeTenantRentStatus(
      chargesByTenant.get(row.id) ?? [],
      row.rent_charged_ngwee,
      row.rent_paid_ngwee,
      row.deposit_charged_ngwee,
      row.deposit_paid_ngwee,
      todayIso
    );

    if (computed.rentBalanceNgwee <= 0 || !computed.oldestUnpaidDueDate) {
      continue;
    }

    const daysDiff = diffDaysIso(todayIso, computed.oldestUnpaidDueDate);
    let matchedKey: 'before_due' | 'on_due' | 'overdue' | null = null;
    let periodKey: string | null = null;

    const beforeTpl = templateMap.get('before_due');
    const onDueTpl = templateMap.get('on_due');
    const overdueTpl = templateMap.get('overdue');

    if (beforeTpl?.is_enabled && beforeTpl.days_offset > 0 && daysDiff === -beforeTpl.days_offset) {
      matchedKey = 'before_due';
      periodKey = computed.oldestUnpaidDueDate;
    } else if (onDueTpl?.is_enabled && daysDiff === 0) {
      matchedKey = 'on_due';
      periodKey = computed.oldestUnpaidDueDate;
    } else if (
      overdueTpl?.is_enabled &&
      daysDiff >= Math.max(1, overdueTpl.days_offset) &&
      (daysDiff - Math.max(1, overdueTpl.days_offset)) % 7 === 0
    ) {
      matchedKey = 'overdue';
      periodKey = `${computed.oldestUnpaidDueDate}:${todayIso}`;
    }

    if (!matchedKey || !periodKey) continue;

    let logId: string | null = null;
    try {
      const fullName = await decryptText(row.full_name_enc, env.ENCRYPTION_KEY);
      const phone = await decryptText(row.phone_enc, env.ENCRYPTION_KEY);
      const tpl = templateMap.get(matchedKey)!;

      const message = renderSmsTemplate(tpl.body_template, {
        name: fullName,
        room: row.room_number || 'your room',
        amount: formatZmw(computed.rentBalanceNgwee),
        due_date: computed.oldestUnpaidDueDate,
        days_overdue: Math.max(0, daysDiff),
        house: houseName,
      });

      const messageEnc = await encryptText(message, env.ENCRYPTION_KEY);
      logId = await claimSmsLog(sql, {
        tenantId: row.id,
        templateKey: matchedKey,
        recipientRole: 'tenant',
        periodKey,
        messageEnc,
      });
      if (!logId) {
        skippedAlreadySent++;
        continue;
      }

      attempted++;
      const result = await sendSms(env, phone, message);
      await finishSmsLog(sql, logId, {
        status: result.status,
        providerMessageId: result.providerMessageId,
        errorText: result.errorText,
      });

      if (result.status === 'failed') failed++;
      else sentOrMocked++;
    } catch (err) {
      failed++;
      const errorText = err instanceof Error ? err.message : 'Unexpected SMS reminder error';
      console.error(`SMS reminder failed for tenant ${row.id}:`, err);
      if (logId) {
        try {
          await finishSmsLog(sql, logId, {
            status: 'failed',
            providerMessageId: null,
            errorText,
          });
        } catch (finishErr) {
          console.error(`Could not mark SMS log ${logId} as failed:`, finishErr);
        }
      }
    }
  }

  return {
    today: todayIso,
    mode: env.SMS_MODE || 'mock',
    attempted,
    sentOrMocked,
    skippedAlreadySent,
    failed,
  };
}

export async function runZraFilingReminder(env: Env) {
  const todayIso = getLusakaToday();
  const today = new Date(`${todayIso}T00:00:00Z`);
  const reminderDay = today.getUTCDate();
  if (![1, 10, 13].includes(reminderDay)) {
    return { today: todayIso, skipped: true, reason: 'not_a_reminder_day' };
  }

  const previousMonthDate = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
  const returnMonth = `${previousMonthDate.getUTCFullYear()}-${String(previousMonthDate.getUTCMonth() + 1).padStart(2, '0')}`;
  const deadlineDate = new Date(Date.UTC(previousMonthDate.getUTCFullYear(), previousMonthDate.getUTCMonth() + 1, 14));
  const deadline = new Intl.DateTimeFormat('en-ZM', {
    dateStyle: 'long',
    timeZone: 'Africa/Lusaka',
  }).format(deadlineDate);
  const sql = getDb(env.DATABASE_URL);
  const [profile, report] = await Promise.all([
    getLandlordProfile(sql),
    getZraMonthlyReturn(sql, returnMonth),
  ]);
  const taxDueNgwee = Number(report.tax_due_ngwee || 0);
  const nilReturnNote = taxDueNgwee === 0
    ? ' Tax is ZMW 0.00; submit a Nil Return on ZRA TaxOnline before the deadline.'
    : '';
  const message =
    `ZRA reminder: submit the ${returnMonth} rental income return and pay ZMW ${(taxDueNgwee / 100).toFixed(2)} by ${deadline}.${nilReturnNote}`;
  const messageEnc = await encryptText(message, env.ENCRYPTION_KEY);
  const claimed = await claimZraFilingReminder(sql, returnMonth, reminderDay, messageEnc);
  if (!claimed) {
    return { today: todayIso, returnMonth, skipped: true, reason: 'already_attempted' };
  }

  let result: SendResult;
  const mode = env.SMS_MODE || 'mock';
  try {
    if (mode !== 'mock' && !env.ADMIN_PHONE) {
      result = {
        status: 'failed',
        providerMessageId: null,
        errorText: 'ADMIN_PHONE is not configured',
      };
    } else {
      const recipient = mode === 'mock'
        ? env.ADMIN_PHONE || 'admin'
        : normalizeZambianPhone(env.ADMIN_PHONE || '');
      result = await sendSms(env, recipient, message);
    }
  } catch (err) {
    result = {
      status: 'failed',
      providerMessageId: null,
      errorText: err instanceof Error ? err.message : 'Could not prepare ZRA reminder SMS',
    };
  }
  await finishZraFilingReminder(sql, returnMonth, reminderDay, result);
  return {
    today: todayIso,
    returnMonth,
    deadline,
    taxDueNgwee,
    fiscalProfileConfigured: Boolean(profile?.legal_name && profile.tpin),
    attempted: true,
    status: result.status,
    errorText: result.errorText,
  };
}

export async function notifyAdminPaymentLogged(
  env: Env,
  input: {
    paymentId: string;
    tenantId: string;
    tenantName: string;
    roomNumber: string | null;
    amountNgwee: number;
    method: PaymentMethod;
    receiptNumber: string;
  }
) {
  const sql = getDb(env.DATABASE_URL);
  const templates = await listSmsTemplates(sql);
  const tpl = templates.find((t) => t.key === 'payment_logged');
  if (!tpl || !tpl.is_enabled) return;

  const message = renderSmsTemplate(tpl.body_template, {
    name: input.tenantName,
    room: input.roomNumber || 'No room',
    amount: formatZmw(input.amountNgwee),
    method: methodLabel(input.method),
    receipt: input.receiptNumber,
    house: env.HOUSE_NAME || 'Zoi Boarding House',
  });

  const messageEnc = await encryptText(message, env.ENCRYPTION_KEY);
  const logId = await claimSmsLog(sql, {
    tenantId: input.tenantId,
    templateKey: 'payment_logged',
    recipientRole: 'admin',
    periodKey: input.paymentId,
    messageEnc,
  });
  if (!logId) return;

  const mode = env.SMS_MODE || 'mock';
  let result: SendResult;
  try {
    if (mode !== 'mock') {
      if (!env.ADMIN_PHONE) {
        result = {
          status: 'failed',
          providerMessageId: null,
          errorText: 'ADMIN_PHONE is not configured',
        };
      } else {
        const normalized = normalizeZambianPhone(env.ADMIN_PHONE);
        result = await sendSms(env, normalized, message);
      }
    } else {
      result = await sendSms(env, env.ADMIN_PHONE || 'admin', message);
    }
  } catch (err) {
    result = {
      status: 'failed',
      providerMessageId: null,
      errorText: err instanceof Error ? err.message : 'Could not prepare admin payment SMS',
    };
  }

  await finishSmsLog(sql, logId, {
    status: result.status,
    providerMessageId: result.providerMessageId,
    errorText: result.errorText,
  });
}
