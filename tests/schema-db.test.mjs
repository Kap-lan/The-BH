import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { splitSqlStatements } from '../scripts/split-sql.mjs';

const buildDir = process.env.BH_TEST_BUILD_DIR;
assert.ok(buildDir, 'Run tests via `npm test` (BH_TEST_BUILD_DIR is required)');

const dbMod = await import(pathToFileURL(path.join(buildDir, 'db.mjs')).href);
const schemaStatements = splitSqlStatements(fs.readFileSync(path.resolve('schema.sql'), 'utf8'));

function wrapPgliteAsNeon(pg) {
  return async function sql(strings, ...values) {
    let text = '';
    for (let i = 0; i < strings.length; i++) {
      text += strings[i];
      if (i < values.length) text += `$${i + 1}`;
    }
    const result = await pg.query(text, values);
    return result.rows;
  };
}

async function createFreshDb() {
  const pg = new PGlite({ extensions: { pgcrypto } });
  for (const stmt of schemaStatements) {
    await pg.exec(stmt);
  }
  return { pg, sql: wrapPgliteAsNeon(pg) };
}

test('postgres: full unmodified schema.sql applies idempotently twice (with pgcrypto)', async () => {
  const pg = new PGlite({ extensions: { pgcrypto } });
  try {
    for (let run = 1; run <= 2; run++) {
      for (const stmt of schemaStatements) {
        await pg.exec(stmt);
      }
    }
    const { rows } = await pg.query(
      "SELECT COUNT(*)::int AS cnt FROM information_schema.views WHERE table_name = 'tenant_rent_obligations'"
    );
    assert.equal(rows[0].cnt, 1);
  } finally {
    await pg.close();
  }
});

test('postgres: mid-month move-in uses GREATEST(due_day, move_in_date)', async () => {
  const { pg, sql } = await createFreshDb();
  try {
    const room = await dbMod.createRoom(sql, {
      roomNumber: 'R-101',
      capacity: 4,
      monthlyRentNgwee: 100000,
      defaultDepositNgwee: 100000,
      notes: null,
    });
    const tenant = await dbMod.createTenant(sql, {
      roomId: room.id,
      fullNameEnc: 'enc-name',
      phoneEnc: 'enc-phone',
      phoneHash: 'hash-1',
      pinHash: 'pbkdf2:100000:salt:digest',
      dueDay: 8,
      rentOverrideNgwee: null,
      moveInDate: '2026-05-20',
      chargeDepositNgwee: 100000,
      chargeFirstMonthRent: true,
    });
    const charges = await dbMod.listChargesForTenant(sql, tenant.id);
    const rentCharge = charges.find((c) => c.charge_type === 'rent');
    assert.equal(rentCharge.due_date, '2026-05-20');
  } finally {
    await pg.close();
  }
});

test('postgres: manual invoices, credit notes, draft deletion, and balance reconciliation', async () => {
  const { pg, sql } = await createFreshDb();
  try {
    const room = await dbMod.createRoom(sql, {
      roomNumber: 'R-201',
      capacity: 2,
      monthlyRentNgwee: 100000,
      defaultDepositNgwee: 0,
      notes: null,
    });
    const tenant = await dbMod.createTenant(sql, {
      roomId: room.id,
      fullNameEnc: 'enc-name',
      phoneEnc: 'enc-phone',
      phoneHash: 'hash-2',
      pinHash: 'pbkdf2:100000:salt:digest',
      dueDay: 8,
      rentOverrideNgwee: null,
      moveInDate: '2026-05-01',
      chargeDepositNgwee: 0,
      chargeFirstMonthRent: false,
    });

    // Period end < period start is rejected
    await assert.rejects(
      () => dbMod.createInvoiceDraftWithLines(sql, {
        tenantId: tenant.id,
        periodStart: '2026-05-31',
        periodEnd: '2026-05-01',
        dueDate: '2026-05-08',
        lines: [{ lineType: 'rent', description: 'Invalid', amountNgwee: 50000 }],
      }),
      /period end/i
    );

    // Draft invoice does not count toward rent_charged_ngwee & can be deleted
    const draft = await dbMod.createInvoiceDraftWithLines(sql, {
      tenantId: tenant.id,
      periodStart: '2026-05-01',
      periodEnd: '2026-05-31',
      dueDate: '2026-05-08',
      lines: [{ lineType: 'rent', description: 'Draft rent', amountNgwee: 100000 }],
    });
    assert.equal((await dbMod.listTenantsWithBalances(sql))[0].rent_charged_ngwee, 0);
    // Credit note draft on a DRAFT invoice returns null
    assert.equal(
      await dbMod.createCreditNoteDraft(sql, {
        invoiceId: draft.id,
        amountNgwee: 10000,
        vatAmountNgwee: 0,
        reason: 'Should fail on draft',
      }),
      null
    );
    assert.equal(await dbMod.deleteDraftInvoice(sql, draft.id), true);

    // Issued manual invoice IS counted in tenant balance, portal data, active charges, and receipt!
    const inv2 = await dbMod.createInvoiceDraftWithLines(sql, {
      tenantId: tenant.id,
      periodStart: '2026-05-01',
      periodEnd: '2026-05-31',
      dueDate: '2026-05-08',
      lines: [{ lineType: 'rent', description: 'May Rent', amountNgwee: 120000 }],
    });
    await dbMod.issueInvoice(sql, inv2.id);

    // Issued invoice cannot be deleted
    await assert.rejects(() => dbMod.deleteDraftInvoice(sql, inv2.id), /Issued invoices/i);

    // Partial credit note (K200) reduces net obligation from K1,200 to K1,000
    const cnDraft = await dbMod.createCreditNoteDraft(sql, {
      invoiceId: inv2.id,
      amountNgwee: 20000,
      vatAmountNgwee: 0,
      reason: 'Proration discount',
    });
    assert.ok(cnDraft);
    // Also verify draft credit note can be deleted
    const cnTemp = await dbMod.createCreditNoteDraft(sql, {
      invoiceId: inv2.id,
      amountNgwee: 5000,
      vatAmountNgwee: 0,
      reason: 'Temp draft',
    });
    assert.equal(await dbMod.deleteDraftCreditNote(sql, cnTemp.id), 'deleted');

    await dbMod.issueCreditNote(sql, cnDraft.id);
    assert.equal(await dbMod.deleteDraftCreditNote(sql, cnDraft.id), 'issued');

    const { payment } = await dbMod.logManualPayment(sql, {
      tenantId: tenant.id,
      category: 'rent',
      amountNgwee: 40000,
      method: 'cash',
      reference: null,
      paidAt: '2026-05-10',
      notes: 'Part payment',
    });

    const bal = (await dbMod.listTenantsWithBalances(sql))[0];
    const receipt = await dbMod.getPaymentReceiptById(sql, payment.id);
    const portal = await dbMod.getTenantPortalData(sql, tenant.id);
    const activeCharges = await dbMod.listActiveRentCharges(sql);

    assert.equal(bal.rent_charged_ngwee, 100000);
    assert.equal(receipt.rent_charged_ngwee, 100000);
    assert.equal(portal.tenant.rent_charged_ngwee, 100000);
    assert.equal(activeCharges[0].amount_ngwee, 100000);

    // Full remaining credit voids invoice, and a replacement invoice for the same period is allowed!
    const cnRest = await dbMod.createCreditNoteDraft(sql, {
      invoiceId: inv2.id,
      amountNgwee: 100000,
      vatAmountNgwee: 0,
      reason: 'Void invoice',
    });
    await dbMod.issueCreditNote(sql, cnRest.id);
    // Credit note draft on VOIDED_BY_CREDIT_NOTE invoice returns null
    assert.equal(
      await dbMod.createCreditNoteDraft(sql, {
        invoiceId: inv2.id,
        amountNgwee: 1000,
        vatAmountNgwee: 0,
        reason: 'Already voided',
      }),
      null
    );
    const replacement = await dbMod.createInvoiceDraftWithLines(sql, {
      tenantId: tenant.id,
      periodStart: '2026-05-01',
      periodEnd: '2026-05-31',
      dueDate: '2026-05-15',
      lines: [{ lineType: 'rent', description: 'Replacement May Rent', amountNgwee: 90000 }],
    });
    await dbMod.issueInvoice(sql, replacement.id);
    assert.equal((await dbMod.listTenantsWithBalances(sql))[0].rent_charged_ngwee, 90000);
  } finally {
    await pg.close();
  }
});

test('postgres: deposit reversal guard, forfeiture cap, non-double-allocation, and writable-CTE tax recalculation', async () => {
  const { pg, sql } = await createFreshDb();
  try {
    const room = await dbMod.createRoom(sql, {
      roomNumber: 'R-301',
      capacity: 4,
      monthlyRentNgwee: 2000000, // K20,000 so we cross the K30,000 0% -> 4% 2026 tax band!
      defaultDepositNgwee: 2000000,
      notes: null,
    });
    const tenant = await dbMod.createTenant(sql, {
      roomId: room.id,
      fullNameEnc: 'enc-name',
      phoneEnc: 'enc-phone',
      phoneHash: 'hash-3',
      pinHash: 'pbkdf2:100000:salt:digest',
      dueDay: 8,
      rentOverrideNgwee: null,
      moveInDate: '2026-02-01',
      chargeDepositNgwee: 2000000,
      chargeFirstMonthRent: false,
    });

    // Generate two monthly rent charges via generateMonthlyRentCharges (creates issued invoices!)
    await dbMod.generateMonthlyRentCharges(sql, '2026-02');
    await dbMod.generateMonthlyRentCharges(sql, '2026-03');

    // Pay K20,000 security deposit
    const { payment: depPay } = await dbMod.logManualPayment(sql, {
      tenantId: tenant.id,
      category: 'deposit',
      amountNgwee: 2000000,
      method: 'mtn',
      reference: 'MTN-DEP-1',
      paidAt: '2026-02-01',
      notes: null,
    });
    assert.equal((await dbMod.listTenantsWithBalances(sql))[0].deposit_held_ngwee, 2000000);

    // Refund K5,000 -> refundable balance becomes K15,000
    await dbMod.recordDepositAdjustment(sql, {
      tenantId: tenant.id,
      transactionType: 'refund',
      amountNgwee: 500000,
      effectiveAt: '2026-02-05T12:00:00Z',
      notes: 'Partial refund',
    });

    // Reversing original K20,000 deposit payment MUST fail (only K15,000 refundable left!)
    await assert.rejects(
      () => dbMod.reversePayment(sql, depPay.id),
      /already been refunded or forfeited/i
    );

    // Forfeit K15,000 toward unpaid Feb rent (K20,000 unpaid) -> succeeds!
    await dbMod.recordDepositAdjustment(sql, {
      tenantId: tenant.id,
      transactionType: 'forfeiture_rent',
      amountNgwee: 1500000,
      effectiveAt: '2026-02-15T12:00:00Z',
      notes: 'Applied to Feb rent',
    });

    // Pay K25,000 rent cash on 2026-03-10 -> crosses K30,000 threshold (total YTD rent = K40,000)!
    // Feb invoice (K20k) already has K15k deposit allocation, so cash should allocate ONLY K5k to Feb and K20k to Mar!
    const { payment: rentPay } = await dbMod.logManualPayment(sql, {
      tenantId: tenant.id,
      category: 'rent',
      amountNgwee: 2500000,
      method: 'airtel',
      reference: 'AIR-RENT-1',
      paidAt: '2026-03-10',
      notes: null,
    });

    const allocs = await pg.query(
      'SELECT invoice_id, amount_ngwee::bigint AS amt FROM invoice_payment_allocations WHERE payment_id = $1 ORDER BY amount_ngwee',
      [rentPay.id]
    );
    assert.deepEqual(allocs.rows.map((r) => Number(r.amt)), [500000, 2000000]);

    // Verify single-pass writable CTE updated BOTH payments and deposit_transactions tax snapshots:
    // Event 1: forfeiture_rent K15,000 -> YTD K15,000, tax K0 (within K30,000 0% band)
    // Event 2: rent payment K25,000 -> YTD K40,000, tax = 4% of (40,000 - 30,000) = K400.00!
    const depTx = await pg.query(
      "SELECT ytd_rent_after_zmw::numeric AS ytd, tax_withheld_for_zra_zmw::numeric AS tax FROM deposit_transactions WHERE transaction_type = 'forfeiture_rent'"
    );
    assert.equal(Number(depTx.rows[0].ytd), 15000);
    assert.equal(Number(depTx.rows[0].tax), 0);

    const payRow = await pg.query(
      'SELECT ytd_rent_after_zmw::numeric AS ytd, tax_withheld_for_zra_zmw::numeric AS tax, net_landlord_cash_zmw::numeric AS net FROM payments WHERE id = $1',
      [rentPay.id]
    );
    assert.equal(Number(payRow.rows[0].ytd), 40000);
    assert.equal(Number(payRow.rows[0].tax), 400);
    assert.equal(Number(payRow.rows[0].net), 24600);

    // Unrefunded deposit reversal sets deposit_paid_ngwee back to 0 and net_landlord_cash_zmw = 0
    const { payment: depPay2 } = await dbMod.logManualPayment(sql, {
      tenantId: tenant.id,
      category: 'deposit',
      amountNgwee: 100000,
      method: 'cash',
      reference: null,
      paidAt: '2026-03-11',
      notes: null,
    });
    assert.equal(await dbMod.reversePayment(sql, depPay2.id), 'reversed');
    const revRow = await pg.query('SELECT net_landlord_cash_zmw::numeric AS net FROM payments WHERE id = $1', [depPay2.id]);
    assert.equal(Number(revRow.rows[0].net), 0);
    // Still K20,000 net deposit paid (first deposit paid minus 0 reversed; second deposit canceled out)
    const finalBal = (await dbMod.listTenantsWithBalances(sql))[0];
    assert.equal(finalBal.deposit_paid_ngwee, 2000000);
    assert.equal(finalBal.deposit_held_ngwee, 0);

    // Forfeiture applied to rent when all rent is ALREADY settled must be rejected!
    await dbMod.logManualPayment(sql, {
      tenantId: tenant.id,
      category: 'deposit',
      amountNgwee: 200000,
      method: 'cash',
      reference: null,
      paidAt: '2026-03-12',
      notes: 'Extra deposit',
    });
    await assert.rejects(
      () => dbMod.recordDepositAdjustment(sql, {
        tenantId: tenant.id,
        transactionType: 'forfeiture_rent',
        amountNgwee: 100000,
        effectiveAt: '2026-02-10T12:00:00Z', // even backdated before March payment!
        notes: 'Should fail because current unpaid rent is 0',
      }),
      /cannot exceed the tenant's unpaid rent balance/i
    );
  } finally {
    await pg.close();
  }
});

test('postgres: fiscalization immutability, atomic SMS/ZRA dedupe, idempotency, lockout, and session_version', async () => {
  const { pg, sql } = await createFreshDb();
  try {
    const room = await dbMod.createRoom(sql, {
      roomNumber: 'R-401',
      capacity: 2,
      monthlyRentNgwee: 80000,
      defaultDepositNgwee: 0,
      notes: null,
    });
    const tenant = await dbMod.createTenant(sql, {
      roomId: room.id,
      fullNameEnc: 'enc-name',
      phoneEnc: 'enc-phone',
      phoneHash: 'hash-4',
      pinHash: 'pbkdf2:100000:salt:digest',
      dueDay: 8,
      rentOverrideNgwee: null,
      moveInDate: '2026-05-01',
      chargeDepositNgwee: 0,
      chargeFirstMonthRent: false,
    });

    // Fiscalize invoice -> lock fiscal fields & block issuing credit notes
    const inv = await dbMod.createInvoiceDraftWithLines(sql, {
      tenantId: tenant.id,
      periodStart: '2026-05-01',
      periodEnd: '2026-05-31',
      dueDate: '2026-05-08',
      lines: [{ lineType: 'rent', description: 'May Rent', amountNgwee: 80000 }],
    });
    await dbMod.issueInvoice(sql, inv.id);
    const cn = await dbMod.createCreditNoteDraft(sql, {
      invoiceId: inv.id,
      amountNgwee: 10000,
      vatAmountNgwee: 0,
      reason: 'Before fiscalize',
    });
    assert.equal(await dbMod.beginInvoiceFiscalization(sql, inv.id), true);
    // Blocked while processing
    await assert.rejects(() => dbMod.issueCreditNote(sql, cn.id), /fiscalization to finish/i);
    assert.equal(
      await dbMod.saveInvoiceFiscalization(sql, inv.id, {
        sdcId: 'SDC-1',
        fiscalInvoiceNumber: 'F-001',
        fiscalSignature: 'SIG-1',
        vsdcTimestamp: '2026-05-08T10:00:00Z',
        zraQrUrl: 'https://zra.example.zm/qr/1',
      }),
      true
    );
    await assert.rejects(() => dbMod.issueCreditNote(sql, cn.id), /fiscalized invoice/i);
    await assert.rejects(
      () => pg.query("UPDATE invoices SET fiscal_signature = 'TAMPERED' WHERE id = $1", [inv.id]),
      /Fiscalized ZRA invoice details cannot be modified/i
    );

    // Idempotent payment + fiscalized payment immutability
    const p1 = await dbMod.logManualPayment(sql, {
      tenantId: tenant.id,
      category: 'rent',
      amountNgwee: 80000,
      method: 'cash',
      reference: null,
      paidAt: '2026-05-08',
      notes: null,
      idempotencyKey: 'idem-key-1',
    });
    assert.equal(p1.duplicate, false);
    const p1Replay = await dbMod.logManualPayment(sql, {
      tenantId: tenant.id,
      category: 'rent',
      amountNgwee: 80000,
      method: 'cash',
      reference: null,
      paidAt: '2026-05-08',
      notes: null,
      idempotencyKey: 'idem-key-1',
    });
    assert.equal(p1Replay.duplicate, true);
    assert.equal(p1Replay.conflict, false);
    assert.equal(p1Replay.payment.id, p1.payment.id);
    const p1Conflict = await dbMod.logManualPayment(sql, {
      tenantId: tenant.id,
      category: 'rent',
      amountNgwee: 90000,
      method: 'cash',
      reference: null,
      paidAt: '2026-05-08',
      notes: null,
      idempotencyKey: 'idem-key-1',
    });
    assert.equal(p1Conflict.conflict, true);

    assert.equal(await dbMod.beginPaymentFiscalization(sql, p1.payment.id), true);
    assert.equal(
      await dbMod.savePaymentFiscalization(sql, p1.payment.id, {
        sdcId: 'SDC-1',
        fiscalInvoiceNumber: 'R-001',
        fiscalSignature: 'SIG-R1',
        vsdcTimestamp: '2026-05-08T10:05:00Z',
        zraQrUrl: 'https://zra.example.zm/qr/r1',
      }),
      true
    );
    await assert.rejects(
      () => pg.query("UPDATE payments SET fiscal_signature = 'TAMPERED' WHERE id = $1", [p1.payment.id]),
      /Fiscalized ZRA receipt details cannot be modified/i
    );

    // Atomic SMS dedupe (pending blocks duplicate, failed allows retry, sent blocks)
    const claim1 = await dbMod.claimSmsLog(sql, {
      tenantId: tenant.id,
      templateKey: 'on_due',
      recipientRole: 'tenant',
      periodKey: '2026-05-08',
      messageEnc: 'enc-msg',
    });
    assert.ok(claim1);
    assert.equal(
      await dbMod.claimSmsLog(sql, {
        tenantId: tenant.id,
        templateKey: 'on_due',
        recipientRole: 'tenant',
        periodKey: '2026-05-08',
        messageEnc: 'enc-msg',
      }),
      null
    );
    await dbMod.finishSmsLog(sql, claim1, { status: 'failed', providerMessageId: null, errorText: 'timeout' });
    const claim2 = await dbMod.claimSmsLog(sql, {
      tenantId: tenant.id,
      templateKey: 'on_due',
      recipientRole: 'tenant',
      periodKey: '2026-05-08',
      messageEnc: 'enc-msg',
    });
    assert.ok(claim2);
    await dbMod.finishSmsLog(sql, claim2, { status: 'sent', providerMessageId: 'AT-2', errorText: null });
    assert.equal(
      await dbMod.claimSmsLog(sql, {
        tenantId: tenant.id,
        templateKey: 'on_due',
        recipientRole: 'tenant',
        periodKey: '2026-05-08',
        messageEnc: 'enc-msg',
      }),
      null
    );

    // Retryable ZRA filing reminder
    assert.equal(await dbMod.claimZraFilingReminder(sql, '2026-04', 1, 'enc-zra'), true);
    assert.equal(await dbMod.claimZraFilingReminder(sql, '2026-04', 1, 'enc-zra'), false);
    await dbMod.finishZraFilingReminder(sql, '2026-04', 1, {
      status: 'failed',
      providerMessageId: null,
      errorText: 'gateway error',
    });
    assert.equal(await dbMod.claimZraFilingReminder(sql, '2026-04', 1, 'enc-zra-retry'), true);
    await dbMod.finishZraFilingReminder(sql, '2026-04', 1, {
      status: 'sent',
      providerMessageId: 'AT-ZRA',
      errorText: null,
    });
    assert.equal(await dbMod.claimZraFilingReminder(sql, '2026-04', 1, 'enc-zra-again'), false);

    // Admin lockout after 5 attempts
    for (let i = 0; i < 4; i++) {
      await dbMod.recordFailedAdminLogin(sql);
      assert.equal((await dbMod.getAdminAuthState(sql)).locked_until, null);
    }
    await dbMod.recordFailedAdminLogin(sql);
    assert.ok((await dbMod.getAdminAuthState(sql)).locked_until);
    await dbMod.resetAdminAuthLock(sql);
    assert.equal((await dbMod.getAdminAuthState(sql)).failed_attempts, 0);

    // Tenant session_version bumps on PIN reset and anonymize
    assert.equal(await dbMod.getActiveTenantSessionVersion(sql, tenant.id), 1);
    await dbMod.setTenantPinHash(sql, tenant.id, 'pbkdf2:100000:newsalt:newdigest');
    assert.equal(await dbMod.getActiveTenantSessionVersion(sql, tenant.id), 2);
    await dbMod.anonymizeTenant(sql, tenant.id);
    assert.equal(await dbMod.getActiveTenantSessionVersion(sql, tenant.id), null);
    assert.equal(await dbMod.getTenantReceiptById(sql, tenant.id, p1.payment.id), null);

    // listSmsTemplates populates 4 defaults
    const templates = await dbMod.listSmsTemplates(sql);
    assert.equal(templates.length, 4);
  } finally {
    await pg.close();
  }
});
