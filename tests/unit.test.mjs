import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const buildDir = process.env.BH_TEST_BUILD_DIR;
assert.ok(buildDir, 'Run tests via `npm test` (BH_TEST_BUILD_DIR is required)');

const mod = (name) => import(pathToFileURL(path.join(buildDir, `${name}.mjs`)).href);

const cryptoMod = await mod('crypto');
const dashboardMod = await mod('dashboard');
const zraMod = await mod('zra');
const smsMod = await mod('sms');
const indexMod = await mod('index');

const KEY_A = crypto.randomBytes(32).toString('base64');
const KEY_B = crypto.randomBytes(32).toString('base64');
const SHORT_KEY = crypto.randomBytes(16).toString('base64');

test('crypto: AES-GCM encrypt/decrypt round-trip and key validation', async () => {
  const cipher = await cryptoMod.encryptText('Mutale Banda', KEY_A);
  assert.notEqual(cipher, 'Mutale Banda');
  assert.equal(await cryptoMod.decryptText(cipher, KEY_A), 'Mutale Banda');
  await assert.rejects(() => cryptoMod.decryptText(cipher, KEY_B));
  await assert.rejects(() => cryptoMod.encryptText('test', SHORT_KEY), /32 bytes/);
});

test('crypto: HMAC phone hash supports key separation and rejects short keys', async () => {
  const h1 = await cryptoMod.hashPhone('+260977123456', KEY_A);
  const h2 = await cryptoMod.hashPhone('+260977123456', KEY_A);
  const h3 = await cryptoMod.hashPhone('+260977123456', KEY_B);
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  await assert.rejects(() => cryptoMod.hashPhone('+260977123456', SHORT_KEY), /at least 32 bytes/);
});

test('crypto: normalizeZambianPhone handles valid formats and rejects bad numbers', () => {
  assert.equal(cryptoMod.normalizeZambianPhone('+260977123456'), '+260977123456');
  assert.equal(cryptoMod.normalizeZambianPhone('260966123456'), '+260966123456');
  assert.equal(cryptoMod.normalizeZambianPhone('0955 123-456'), '+260955123456');
  assert.throws(() => cryptoMod.normalizeZambianPhone('012345'));
  assert.throws(() => cryptoMod.normalizeZambianPhone('+447700900123'));
});

test('crypto: verifyPassword blocks empty-hash bypass, bad iterations, short salt, and malformed base64', async () => {
  const hash = await cryptoMod.hashSecret('correct-horse-battery');
  assert.equal(await cryptoMod.verifyPassword('correct-horse-battery', hash), true);
  assert.equal(await cryptoMod.verifyPassword('wrong-password', hash), false);

  const validSalt = crypto.randomBytes(16).toString('base64');
  const shortSalt = crypto.randomBytes(8).toString('base64');
  const validDigest = crypto.randomBytes(32).toString('base64');

  // Empty hash (would call WebCrypto deriveBits(..., 0) if unchecked)
  assert.equal(await cryptoMod.verifyPassword('anything', `pbkdf2:100000:${validSalt}:`), false);
  // Truncated digest
  assert.equal(
    await cryptoMod.verifyPassword('anything', `pbkdf2:100000:${validSalt}:${crypto.randomBytes(16).toString('base64')}`),
    false
  );
  // Short salt
  assert.equal(await cryptoMod.verifyPassword('anything', `pbkdf2:100000:${shortSalt}:${validDigest}`), false);
  // Out-of-bounds or fractional iterations
  assert.equal(await cryptoMod.verifyPassword('anything', `pbkdf2:9999:${validSalt}:${validDigest}`), false);
  assert.equal(await cryptoMod.verifyPassword('anything', `pbkdf2:600001:${validSalt}:${validDigest}`), false);
  assert.equal(await cryptoMod.verifyPassword('anything', `pbkdf2:100000.5:${validSalt}:${validDigest}`), false);
  // Malformed base64
  assert.equal(await cryptoMod.verifyPassword('anything', 'pbkdf2:100000:!!!:@@@'), false);
  // Non-string inputs
  assert.equal(await cryptoMod.verifyPassword(null, hash), false);
  assert.equal(await cryptoMod.verifyPassword({ a: 1 }, hash), false);
  assert.equal(await cryptoMod.verifyPassword('test', undefined), false);
});

test('crypto: session tokens preserve role and session_version and reject tampering/expiry', async () => {
  const adminToken = await cryptoMod.createSessionToken(KEY_A, { role: 'admin' }, 60);
  const adminPayload = await cryptoMod.verifySessionToken(adminToken, KEY_A);
  assert.equal(adminPayload?.role, 'admin');
  assert.equal(await cryptoMod.verifySessionToken(adminToken, KEY_B), null);
  assert.equal(await cryptoMod.verifySessionToken(`${adminToken}x`, KEY_A), null);

  const tenantToken = await cryptoMod.createSessionToken(
    KEY_A,
    { role: 'tenant', tenantId: '11111111-1111-1111-1111-111111111111', sv: 3 },
    60
  );
  const tenantPayload = await cryptoMod.verifySessionToken(tenantToken, KEY_A);
  assert.equal(tenantPayload?.role, 'tenant');
  assert.equal(tenantPayload?.sv, 3);

  const expiredToken = await cryptoMod.createSessionToken(KEY_A, { role: 'admin' }, -10);
  assert.equal(await cryptoMod.verifySessionToken(expiredToken, KEY_A), null);
});

test('dashboard: computeTenantRentStatus classifies paid, upcoming, dueToday, overdue, and partial correctly', () => {
  const charges = [
    { tenant_id: 't1', due_date: '2026-05-08', period_month: '2026-05-01', amount_ngwee: 80000 },
    { tenant_id: 't1', due_date: '2026-06-08', period_month: '2026-06-01', amount_ngwee: 80000 },
  ];

  // Before due date
  const upcoming = dashboardMod.computeTenantRentStatus(charges, 160000, 0, 80000, 80000, '2026-05-05');
  assert.equal(upcoming.status, 'upcoming');
  assert.equal(upcoming.dueToday, false);
  assert.equal(upcoming.daysOverdue, 0);

  // On exact due date -> NOT overdue yet!
  const dueToday = dashboardMod.computeTenantRentStatus(charges, 160000, 0, 80000, 80000, '2026-05-08');
  assert.equal(dueToday.status, 'upcoming');
  assert.equal(dueToday.dueToday, true);
  assert.equal(dueToday.daysOverdue, 0);

  // 1 day after due date -> overdue
  const overdue = dashboardMod.computeTenantRentStatus(charges, 160000, 0, 80000, 80000, '2026-05-09');
  assert.equal(overdue.status, 'overdue');
  assert.equal(overdue.dueToday, false);
  assert.equal(overdue.daysOverdue, 1);

  // Partial payment covering first month + half of second month
  const partial = dashboardMod.computeTenantRentStatus(charges, 160000, 120000, 80000, 80000, '2026-06-10');
  assert.equal(partial.status, 'partial');
  assert.equal(partial.daysOverdue, 2);
  assert.equal(partial.oldestUnpaidDueDate, '2026-06-08');
  assert.equal(partial.rentBalanceNgwee, 40000);

  // Fully paid
  const paid = dashboardMod.computeTenantRentStatus(charges, 160000, 160000, 80000, 80000, '2026-06-15');
  assert.equal(paid.status, 'paid');
  assert.equal(paid.daysOverdue, 0);
  assert.equal(paid.oldestUnpaidDueDate, null);

  assert.match(dashboardMod.getLusakaToday(), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(dashboardMod.diffDaysIso('2026-05-10', '2026-05-08'), 2);
});

test('zra: mock mode never mints fiscal fields and sandbox requires legal profile + HTTPS URL', async () => {
  const sampleDoc = {
    type: 'invoice',
    documentNumber: 'INV-2026-0001',
    issueDate: '2026-05-08T10:00:00Z',
    tenantName: 'Mutale Banda',
    roomNumber: 'Room 1',
    currencyCode: 'ZMW',
    subtotalNgwee: 80000,
    vatAmountNgwee: 0,
    totalNgwee: 80000,
    lines: [{ description: 'Monthly Rent', amountNgwee: 80000, vatAmountNgwee: 0 }],
  };

  const mockSvc = new zraMod.ZraSmartInvoiceService({});
  const mockRes = await mockSvc.fiscalize(
    { legalName: null, pacraRegNo: null, tpin: null, mode: 'mock' },
    sampleDoc
  );
  assert.deepEqual(mockRes, { mode: 'mock', fiscalized: false });

  await assert.rejects(
    () => mockSvc.fiscalize({ legalName: '', pacraRegNo: '', tpin: '', mode: 'sandbox' }, sampleDoc),
    /Complete the landlord/
  );

  const httpSvc = new zraMod.ZraSmartInvoiceService({
    ZRA_VSDC_SANDBOX_URL: 'http://insecure.example.com/fiscalize',
    ZRA_VSDC_SANDBOX_API_KEY: 'test-key',
  });
  await assert.rejects(
    () => httpSvc.fiscalize(
      { legalName: 'Zoi Properties', pacraRegNo: '12345', tpin: '1000000001', mode: 'sandbox' },
      sampleDoc
    ),
    /HTTPS/i
  );

  // Verify successful sandbox VSDC round-trip
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      status: 'fiscalized',
      sdcId: 'SDC-ZM-1',
      fiscalInvoiceNumber: 'ZRA-2026-0001',
      fiscalSignature: 'SIG-VALID-123',
      vsdcTimestamp: '2026-05-08T10:00:00Z',
      zraQrUrl: 'https://portal.zra.org.zm/verify/123',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    const okSvc = new zraMod.ZraSmartInvoiceService({
      ZRA_VSDC_SANDBOX_URL: 'https://sandbox.zra.org.zm/vsdc',
      ZRA_VSDC_SANDBOX_API_KEY: 'test-key',
    });
    const okRes = await okSvc.fiscalize(
      { legalName: 'Zoi Properties', pacraRegNo: '12345', tpin: '1000000001', mode: 'sandbox' },
      sampleDoc
    );
    assert.equal(okRes.fiscalized, true);
    assert.equal(okRes.fields.sdcId, 'SDC-ZM-1');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('sms: template rendering and sendSms mode/credential checks', async () => {
  const rendered = smsMod.renderSmsTemplate('Hi {{name}}, due {{amount}} ({{missing}})', {
    name: 'Chanda',
    amount: 'K800.00',
  });
  assert.equal(rendered, 'Hi Chanda, due K800.00 ()');

  const mocked = await smsMod.sendSms({ SMS_MODE: 'mock' }, '+260977123456', 'Hello');
  assert.equal(mocked.status, 'mocked');

  const invalid = await smsMod.sendSms({ SMS_MODE: 'unknown' }, '+260977123456', 'Hello');
  assert.equal(invalid.status, 'failed');

  // Live mode requires AT_USERNAME
  const missingUserLive = await smsMod.sendSms(
    { SMS_MODE: 'live', AT_API_KEY: 'secret' },
    '+260977123456',
    'Hello'
  );
  assert.equal(missingUserLive.status, 'failed');
  assert.match(missingUserLive.errorText, /AT_USERNAME/);

  // Sandbox mode does NOT require AT_USERNAME (uses hardcoded 'sandbox')
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, opts) => {
      assert.match(String(opts.body), /username=sandbox/);
      return new Response(
        JSON.stringify({
          SMSMessageData: { Recipients: [{ status: 'Success', messageId: 'AT-1' }] },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    };
    const sandboxOk = await smsMod.sendSms(
      { SMS_MODE: 'sandbox', AT_API_KEY: 'sandbox-key' },
      '+260977123456',
      'Hello sandbox'
    );
    assert.equal(sandboxOk.status, 'sent');
    assert.equal(sandboxOk.providerMessageId, 'AT-1');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('csvCell: neutralizes formula prefixes including leading whitespace and control chars', () => {
  assert.equal(indexMod.csvCell('normal'), '"normal"');
  assert.equal(indexMod.csvCell('=SUM(A1)'), '"\'=SUM(A1)"');
  assert.equal(indexMod.csvCell('+cmd'), '"\'+cmd"');
  assert.equal(indexMod.csvCell('-1+1'), '"\'-1+1"');
  assert.equal(indexMod.csvCell('@SUM(1,1)'), '"\'@SUM(1,1)"');
  assert.equal(indexMod.csvCell('  =1+1'), '"\'  =1+1"');
  assert.equal(indexMod.csvCell('\t=1+1'), '"\'\t=1+1"');
  assert.equal(indexMod.csvCell('\r\nfoo'), '"\'\r\nfoo"');
  assert.equal(indexMod.csvCell('a"b'), '"a""b"');
});
