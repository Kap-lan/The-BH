import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const buildDir = process.env.BH_TEST_BUILD_DIR;
assert.ok(buildDir, 'Run tests via `npm test` (BH_TEST_BUILD_DIR is required)');

const mod = (name) => import(pathToFileURL(path.join(buildDir, `${name}.mjs`)).href);
const worker = (await mod('index')).default;
const cryptoMod = await mod('crypto');

const SESSION_SECRET = crypto.randomBytes(32).toString('base64');
const ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
const ADMIN_HASH = await cryptoMod.hashSecret('AdminSecretPass123!');

function makeEnv() {
  return {
    DATABASE_URL: 'postgres://unused:unused@127.0.0.1:1/unused',
    ENCRYPTION_KEY,
    SESSION_SECRET,
    ADMIN_PASSWORD_HASH: ADMIN_HASH,
    SMS_MODE: 'mock',
    ASSETS: {
      fetch: async () => new Response('<html>static</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    },
  };
}

test('api: security headers and Cache-Control policy', async () => {
  const health = await worker.fetch(new Request('https://bh.example.com/api/health'), makeEnv());
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal(health.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(health.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(health.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
  assert.match(health.headers.get('Content-Security-Policy') || '', /default-src 'self'/);
  assert.equal(health.headers.get('Cache-Control'), null);

  const me = await worker.fetch(new Request('https://bh.example.com/api/auth/me'), makeEnv());
  assert.equal(me.status, 200);
  assert.equal(me.headers.get('Cache-Control'), 'no-store');
});

test('api: blocks cross-origin mutations via Origin and Sec-Fetch-Site', async () => {
  const badOrigin = await worker.fetch(
    new Request('https://bh.example.com/api/auth/logout', {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com' },
    }),
    makeEnv()
  );
  assert.equal(badOrigin.status, 403);

  const crossSite = await worker.fetch(
    new Request('https://bh.example.com/api/auth/logout', {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    }),
    makeEnv()
  );
  assert.equal(crossSite.status, 403);

  const sameOrigin = await worker.fetch(
    new Request('https://bh.example.com/api/auth/logout', {
      method: 'POST',
      headers: { Origin: 'https://bh.example.com', 'Sec-Fetch-Site': 'same-origin' },
    }),
    makeEnv()
  );
  assert.equal(sameOrigin.status, 200);
  const setCookie = sameOrigin.headers.get('Set-Cookie') || '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /Secure/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, /Path=\//i);
});

test('api: RBAC guards block unauthenticated access, removed webhook bypass, and tenant->admin escalation', async () => {
  const unauthAdmin = await worker.fetch(new Request('https://bh.example.com/api/tenants'), makeEnv());
  assert.equal(unauthAdmin.status, 401);

  const unauthTenant = await worker.fetch(new Request('https://bh.example.com/api/tenant/me'), makeEnv());
  assert.equal(unauthTenant.status, 401);

  const webhook = await worker.fetch(
    new Request('https://bh.example.com/api/webhooks/lenco', { method: 'POST' }),
    makeEnv()
  );
  assert.equal(webhook.status, 401);

  const tenantToken = await cryptoMod.createSessionToken(
    SESSION_SECRET,
    { role: 'tenant', tenantId: '11111111-1111-1111-1111-111111111111', sv: 1 },
    60
  );
  const escalated = await worker.fetch(
    new Request('https://bh.example.com/api/tenants', {
      headers: { Cookie: `bh_tenant_session=${tenantToken}` },
    }),
    makeEnv()
  );
  assert.equal(escalated.status, 403);
});

test('api: unknown /api/* returns JSON 404 and invalid UUIDs/payloads fail cleanly before DB', async () => {
  const adminToken = await cryptoMod.createSessionToken(SESSION_SECRET, { role: 'admin' }, 60);
  const headers = { Cookie: `bh_admin_session=${adminToken}` };

  const missing = await worker.fetch(
    new Request('https://bh.example.com/api/nonexistent', { headers }),
    makeEnv()
  );
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'Not found' });

  for (const [method, urlPath] of [
    ['POST', '/api/invoices/not-a-uuid/issue'],
    ['DELETE', '/api/invoices/not-a-uuid'],
    ['POST', '/api/invoices/not-a-uuid/fiscalize'],
    ['DELETE', '/api/credit-notes/not-a-uuid'],
    ['POST', '/api/credit-notes/not-a-uuid/issue'],
    ['POST', '/api/payments/not-a-uuid/reverse'],
    ['POST', '/api/payments/not-a-uuid/fiscalize'],
    ['GET', '/api/payments/not-a-uuid/receipt'],
    ['DELETE', '/api/tenants/not-a-uuid'],
    ['POST', '/api/tenants/not-a-uuid/pin'],
    ['POST', '/api/deposits/not-a-uuid/adjustments'],
  ]) {
    const res = await worker.fetch(
      new Request(`https://bh.example.com${urlPath}`, {
        method,
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: method === 'POST' ? '{}' : undefined,
      }),
      makeEnv()
    );
    assert.equal(res.status, 404, `Expected 404 for ${method} ${urlPath}, got ${res.status}`);
  }

  // Non-string login password returns 400
  const badLogin = await worker.fetch(
    new Request('https://bh.example.com/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: { $ne: '' } }),
    }),
    makeEnv()
  );
  assert.equal(badLogin.status, 400);

  // SMS template validation
  const badOffset = await worker.fetch(
    new Request('https://bh.example.com/api/sms/templates/before_due', {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bodyTemplate: 'Hello', daysOffset: 0, isEnabled: true }),
    }),
    makeEnv()
  );
  assert.equal(badOffset.status, 400);

  const tooLongTpl = await worker.fetch(
    new Request('https://bh.example.com/api/sms/templates/on_due', {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bodyTemplate: 'a'.repeat(1001), daysOffset: 0, isEnabled: true }),
    }),
    makeEnv()
  );
  assert.equal(tooLongTpl.status, 400);

  // Invoice periodEnd < periodStart rejected before DB
  const badPeriod = await worker.fetch(
    new Request('https://bh.example.com/api/invoices', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tenantId: '11111111-1111-1111-1111-111111111111',
        periodStart: '2026-06-30',
        periodEnd: '2026-06-01',
        dueDate: '2026-06-08',
        lines: [{ lineType: 'rent', description: 'Rent', amountZmw: 800 }],
      }),
    }),
    makeEnv()
  );
  assert.equal(badPeriod.status, 400);
});
