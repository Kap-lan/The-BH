import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { formatEnvLine, parseEnvFile } from './env.mjs';

const envPath = path.resolve('.dev.vars');
const MIN_PASSWORD_LENGTH = 12;

function hashPassword(password) {
  const iterations = 100000;
  const salt = crypto.randomBytes(16);
  const derived = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  return `pbkdf2:${iterations}:${salt.toString('base64')}:${derived.toString('base64')}`;
}

async function promptSecret(promptText) {
  if (!input.isTTY) {
    const rl = readline.createInterface({ input, output });
    try {
      return (await rl.question(promptText)).trim();
    } finally {
      rl.close();
    }
  }

  return new Promise((resolve, reject) => {
    output.write(promptText);
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    let value = '';

    const cleanup = () => {
      input.removeListener('data', onData);
      input.setRawMode(Boolean(wasRaw));
      input.pause();
    };

    const onData = (chunk) => {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          output.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          output.write('\n');
          reject(new Error('Setup cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            output.write('\b \b');
          }
          continue;
        }
        value += ch;
        output.write('*');
      }
    };

    input.on('data', onData);
  });
}

async function main() {
  const existing = parseEnvFile(envPath);
  const rl = readline.createInterface({ input, output });
  let databaseUrl = '';

  try {
    console.log('\n--- Boarding House Rent Book: Local Secrets Setup ---\n');
    const dbPrompt = existing.DATABASE_URL
      ? 'Neon DATABASE_URL [press Enter to keep existing]: '
      : 'Paste your Neon DATABASE_URL (postgresql://...): ';
    const dbInput = (await rl.question(dbPrompt)).trim();
    databaseUrl = dbInput || existing.DATABASE_URL || '';
  } finally {
    rl.close();
  }

  if (!databaseUrl.startsWith('postgres')) {
    console.error('\nError: A valid Neon PostgreSQL URL (postgresql://...) is required.');
    process.exit(1);
  }

  const pwdPrompt = existing.ADMIN_PASSWORD_HASH
    ? `Choose an admin login password (min ${MIN_PASSWORD_LENGTH} chars, or press Enter to keep existing): `
    : `Choose an admin login password (min ${MIN_PASSWORD_LENGTH} chars): `;
  const password = await promptSecret(pwdPrompt);

  let adminPasswordHash = existing.ADMIN_PASSWORD_HASH || '';
  if (password.length > 0) {
    if (password.length < MIN_PASSWORD_LENGTH) {
      console.error(`\nError: Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      process.exit(1);
    }
    adminPasswordHash = hashPassword(password);
  } else if (!adminPasswordHash) {
    console.error(`\nError: Password is required (min ${MIN_PASSWORD_LENGTH} chars).`);
    process.exit(1);
  }

  const isBrandNew = !existing.ENCRYPTION_KEY;
  const encryptionKey = existing.ENCRYPTION_KEY || crypto.randomBytes(32).toString('base64');
  // Separate HMAC key for tenant phone lookup on fresh setups; existing databases without PHONE_HASH_KEY
  // continue falling back to ENCRYPTION_KEY unless explicitly rotated.
  const phoneHashKey = existing.PHONE_HASH_KEY || (isBrandNew ? crypto.randomBytes(32).toString('base64') : undefined);
  const sessionSecret = existing.SESSION_SECRET || crypto.randomBytes(32).toString('base64');

  const merged = {
    ...existing,
    DATABASE_URL: databaseUrl,
    ENCRYPTION_KEY: encryptionKey,
    ...(phoneHashKey ? { PHONE_HASH_KEY: phoneHashKey } : {}),
    SESSION_SECRET: sessionSecret,
    ADMIN_PASSWORD_HASH: adminPasswordHash,
  };

  const primaryOrder = [
    'DATABASE_URL',
    'ENCRYPTION_KEY',
    'PHONE_HASH_KEY',
    'SESSION_SECRET',
    'ADMIN_PASSWORD_HASH',
  ];
  const lines = [];
  for (const key of primaryOrder) {
    if (merged[key] !== undefined) {
      lines.push(formatEnvLine(key, merged[key]));
    }
  }
  for (const [key, value] of Object.entries(merged)) {
    if (!primaryOrder.includes(key)) {
      lines.push(formatEnvLine(key, value));
    }
  }
  lines.push('');

  fs.writeFileSync(envPath, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(envPath, 0o600);
  } catch {
    // Best-effort on platforms that ignore POSIX file modes (e.g. Windows)
  }

  console.log('\nSaved secrets to .dev.vars (existing optional variables preserved, mode 0600).');
  console.log('Next step: run `npm run migrate` (existing DB) or `npm run seed` (fresh demo DB).\n');
}

main().catch((err) => {
  console.error(`\n${err.message}`);
  process.exit(1);
});
