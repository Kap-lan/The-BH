import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { neon } from '@neondatabase/serverless';
import { splitSqlStatements } from './split-sql.mjs';

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const out = {};
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function encryptText(plain, base64Key) {
  const key = Buffer.from(base64Key, 'base64');
  if (key.length !== 32) throw new Error('ENCRYPTION_KEY must be 32 bytes base64');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([encrypted, tag]);
  return `v1:${iv.toString('base64')}:${combined.toString('base64')}`;
}

function hashPhone(normalizedPhone, base64Key) {
  const key = Buffer.from(base64Key, 'base64');
  return crypto.createHmac('sha256', key).update(normalizedPhone, 'utf8').digest('base64');
}

function hashPin(pin) {
  const iterations = 100000;
  const salt = crypto.randomBytes(16);
  const derived = crypto.pbkdf2Sync(pin, salt, iterations, 32, 'sha256');
  return `pbkdf2:${iterations}:${salt.toString('base64')}:${derived.toString('base64')}`;
}

function monthDateStr(offsetMonths = 0) {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + offsetMonths);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return { ym: `${y}-${m}`, first: `${y}-${m}-01`, due8: `${y}-${m}-08` };
}

async function applySchema(sql) {
  const raw = fs.readFileSync(path.resolve('schema.sql'), 'utf8');
  const statements = splitSqlStatements(raw);
  await sql.transaction((txn) => statements.map((stmt) => txn(stmt)));
}

async function main() {
  const env = { ...parseEnvFile(path.resolve('.dev.vars')), ...process.env };
  const schemaOnly = process.argv.includes('--schema-only');
  if (!env.DATABASE_URL || (!schemaOnly && !env.ENCRYPTION_KEY)) {
    console.error('Missing required settings in .dev.vars. Run `npm run setup-secrets` first.');
    process.exit(1);
  }

  const reset = process.argv.includes('--reset');
  if (reset && (env.NODE_ENV === 'production' || env.ALLOW_DB_RESET === 'false')) {
    console.error('Refusing to run --reset when NODE_ENV=production or ALLOW_DB_RESET=false.');
    process.exit(1);
  }

  const sql = neon(env.DATABASE_URL);
  console.log('Applying schema.sql to Neon inside a single transaction...');
  await applySchema(sql);
  if (schemaOnly) {
    console.log('Schema applied.');
    return;
  }

  if (reset) {
    console.log('Resetting existing demo data...');
    await sql.transaction((txn) => [
      txn`TRUNCATE TABLE sms_logs, zra_filing_reminders, landlord_expenses, payments, charges, tenants, rooms RESTART IDENTITY CASCADE`,
      txn`TRUNCATE TABLE invoice_number_counters, credit_note_number_counters`,
      txn`UPDATE admin_auth_state SET failed_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE id = 1`,
      txn`ALTER SEQUENCE receipt_seq RESTART WITH 1`,
    ]);
  }

  const existingRooms = await sql`SELECT COUNT(*)::int AS count FROM rooms`;
  if (existingRooms[0].count > 0) {
    console.log('Database already has rooms. No existing tenant PINs or records were modified.');
    console.log('Run `npm run seed -- --reset` on a non-production database to wipe and re-seed demo data.');
    return;
  }

  console.log('Seeding 5 demo rooms (4 beds each)...');
  const demoRooms = [
    { room_number: 'Room 1', capacity: 4, rent: 80000, deposit: 80000 },
    { room_number: 'Room 2', capacity: 4, rent: 85000, deposit: 85000 },
    { room_number: 'Room 3', capacity: 4, rent: 90000, deposit: 90000 },
    { room_number: 'Room 4', capacity: 4, rent: 95000, deposit: 95000 },
    { room_number: 'Room 5', capacity: 4, rent: 100000, deposit: 100000 },
  ];

  const roomMap = {};
  for (const r of demoRooms) {
    const rows = await sql`
      INSERT INTO rooms (room_number, capacity, monthly_rent_ngwee, default_deposit_ngwee)
      VALUES (${r.room_number}, ${r.capacity}, ${r.rent}, ${r.deposit})
      RETURNING id, room_number, monthly_rent_ngwee, default_deposit_ngwee
    `;
    roomMap[r.room_number] = rows[0];
  }

  const prevMonth = monthDateStr(-1);
  const currMonth = monthDateStr(0);

  // 10 sample tenants across the 5 rooms so you can see varied room occupancy & payment states
  const demoTenants = [
    { room: 'Room 1', name: 'Mutale Banda', phone: '+260977100001', paidPrev: 'full', paidCurr: 'full', depositPaid: true, method: 'mtn', ref: 'MTN-261101-A' },
    { room: 'Room 1', name: 'Chanda Mulenga', phone: '+260966100002', paidPrev: 'full', paidCurr: 'partial', depositPaid: true, method: 'airtel', ref: 'AIR-261103-B' },
    { room: 'Room 1', name: 'Mwansa Phiri', phone: '+260977100003', paidPrev: 'full', paidCurr: 'none', depositPaid: true, method: 'cash', ref: null },
    { room: 'Room 2', name: 'Thandiwe Zulu', phone: '+260955100004', paidPrev: 'full', paidCurr: 'full', depositPaid: true, method: 'mtn', ref: 'MTN-261104-C' },
    { room: 'Room 2', name: 'Bwalya Lungu', phone: '+260977100005', paidPrev: 'partial', paidCurr: 'none', depositPaid: false, method: 'airtel', ref: 'AIR-261015-D' },
    { room: 'Room 3', name: 'Natasha Tembo', phone: '+260966100006', paidPrev: 'full', paidCurr: 'full', depositPaid: true, method: 'cash', ref: null },
    { room: 'Room 3', name: 'Kabwe Mwanza', phone: '+260977100007', paidPrev: 'full', paidCurr: 'partial', depositPaid: true, method: 'mtn', ref: 'MTN-261107-E' },
    { room: 'Room 4', name: 'Lombe Chileshe', phone: '+260966100008', paidPrev: 'none', paidCurr: 'none', depositPaid: true, method: 'cash', ref: null },
    { room: 'Room 4', name: 'Bupe Kunda', phone: '+260977100009', paidPrev: 'full', paidCurr: 'full', depositPaid: true, method: 'airtel', ref: 'AIR-261102-F' },
    { room: 'Room 5', name: 'Dalitso Sakala', phone: '+260955100010', paidPrev: 'full', paidCurr: 'none', depositPaid: false, method: 'mtn', ref: 'MTN-261006-G' },
  ];

  const demoPin = env.DEMO_TENANT_PIN || '123456';
  const phoneKey = env.PHONE_HASH_KEY || env.ENCRYPTION_KEY;
  console.log(`Seeding 10 sample tenants (with encrypted PII & demo PIN ${demoPin}), charges, and sample payments...`);
  for (const t of demoTenants) {
    const room = roomMap[t.room];
    const [inserted] = await sql`
      INSERT INTO tenants (room_id, full_name_enc, phone_enc, phone_hash, pin_hash, due_day, move_in_date)
      VALUES (
        ${room.id},
        ${encryptText(t.name, env.ENCRYPTION_KEY)},
        ${encryptText(t.phone, env.ENCRYPTION_KEY)},
        ${hashPhone(t.phone, phoneKey)},
        ${hashPin(demoPin)},
        8,
        ${prevMonth.first}::date
      )
      RETURNING id
    `;
    const tenantId = inserted.id;
    const rent = room.monthly_rent_ngwee;
    const deposit = room.default_deposit_ngwee;

    // Charges: security deposit + previous month rent + current month rent
    await sql`
      INSERT INTO charges (tenant_id, room_id, charge_type, period_month, due_date, amount_ngwee, description)
      VALUES
        (${tenantId}::uuid, ${room.id}, 'deposit', ${prevMonth.first}::date, ${prevMonth.first}::date, ${deposit}, 'Security Deposit'),
        (${tenantId}::uuid, ${room.id}, 'rent', ${prevMonth.first}::date, ${prevMonth.due8}::date, ${rent}, 'Monthly Rent'),
        (${tenantId}::uuid, ${room.id}, 'rent', ${currMonth.first}::date, ${currMonth.due8}::date, ${rent}, 'Monthly Rent')
    `;

    // Track expected security deposit ledger row for every tenant (including unpaid deposits)
    await sql`
      INSERT INTO deposits (tenant_id, expected_amount_ngwee)
      VALUES (${tenantId}::uuid, ${deposit})
      ON CONFLICT (tenant_id) DO NOTHING
    `;

    // Deposit payment if paid
    if (t.depositPaid) {
      await sql`
        INSERT INTO payments (tenant_id, category, paid_at, amount_ngwee, method, reference, provider, status, receipt_number, notes)
        VALUES (
          ${tenantId}::uuid, 'deposit', (${prevMonth.first} || 'T10:00:00Z')::timestamptz,
          ${deposit}, ${t.method}, ${t.ref ? `${t.ref}-DEP` : null}, 'manual', 'confirmed',
          'BH-' || to_char(${prevMonth.first}::date, 'YYYYMM') || '-' || lpad(nextval('receipt_seq')::text, 4, '0'),
          'Move-in security deposit'
        )
      `;
    }

    // Previous month rent payment
    if (t.paidPrev === 'full' || t.paidPrev === 'partial') {
      const amt = t.paidPrev === 'full' ? rent : Math.round(rent / 2);
      await sql`
        INSERT INTO payments (tenant_id, category, paid_at, amount_ngwee, method, reference, provider, status, receipt_number, notes)
        VALUES (
          ${tenantId}::uuid, 'rent', (${prevMonth.due8} || 'T11:30:00Z')::timestamptz,
          ${amt}, ${t.method}, ${t.ref ? `${t.ref}-P` : null}, 'manual', 'confirmed',
          'BH-' || to_char(${prevMonth.first}::date, 'YYYYMM') || '-' || lpad(nextval('receipt_seq')::text, 4, '0'),
          'Previous month rent'
        )
      `;
    }

    // Current month rent payment
    if (t.paidCurr === 'full' || t.paidCurr === 'partial') {
      const amt = t.paidCurr === 'full' ? rent : Math.round(rent * 0.5);
      await sql`
        INSERT INTO payments (tenant_id, category, paid_at, amount_ngwee, method, reference, provider, status, receipt_number, notes)
        VALUES (
          ${tenantId}::uuid, 'rent', (${currMonth.due8} || 'T14:15:00Z')::timestamptz,
          ${amt}, ${t.method}, ${t.ref}, 'manual', 'confirmed',
          'BH-' || to_char(${currMonth.first}::date, 'YYYYMM') || '-' || lpad(nextval('receipt_seq')::text, 4, '0'),
          'Current month rent'
        )
      `;
    }
  }

  console.log('Done! Seeded 5 rooms, 10 tenants, charges, and sample payments.');
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
