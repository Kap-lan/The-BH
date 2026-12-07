import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const envPath = path.resolve('.dev.vars');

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

function hashPassword(password) {
  const iterations = 100000;
  const salt = crypto.randomBytes(16);
  const derived = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  return `pbkdf2:${iterations}:${salt.toString('base64')}:${derived.toString('base64')}`;
}

async function main() {
  const existing = parseEnvFile(envPath);
  const rl = readline.createInterface({ input, output });

  try {
    console.log('\n--- Boarding House Rent Book: Local Secrets Setup ---\n');
    const dbPrompt = existing.DATABASE_URL
      ? `Neon DATABASE_URL [press Enter to keep existing]: `
      : `Paste your Neon DATABASE_URL (postgresql://...): `;
    const dbInput = (await rl.question(dbPrompt)).trim();
    const databaseUrl = dbInput || existing.DATABASE_URL || '';

    if (!databaseUrl.startsWith('postgres')) {
      console.error('\nError: A valid Neon PostgreSQL URL (postgresql://...) is required.');
      process.exit(1);
    }

    const password = (await rl.question('Choose an admin login password (min 6 chars): ')).trim();
    if (password.length < 6) {
      console.error('\nError: Password must be at least 6 characters.');
      process.exit(1);
    }

    const encryptionKey = existing.ENCRYPTION_KEY || crypto.randomBytes(32).toString('base64');
    const sessionSecret = existing.SESSION_SECRET || crypto.randomBytes(32).toString('base64');
    const adminPasswordHash = hashPassword(password);

    const content = [
      `DATABASE_URL="${databaseUrl}"`,
      `ENCRYPTION_KEY="${encryptionKey}"`,
      `SESSION_SECRET="${sessionSecret}"`,
      `ADMIN_PASSWORD_HASH="${adminPasswordHash}"`,
      '',
    ].join('\n');

    fs.writeFileSync(envPath, content, 'utf8');
    console.log('\nSaved secrets to .dev.vars');
    console.log('Next step: run `npm run seed` to create the tables and load the 5-room demo data.\n');
  } finally {
    rl.close();
  }
}

main();
