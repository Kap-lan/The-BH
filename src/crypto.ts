const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function importAesKey(base64Key: string): Promise<CryptoKey> {
  if (typeof base64Key !== 'string' || base64Key.length === 0) {
    throw new Error('ENCRYPTION_KEY must be configured');
  }
  const raw = fromBase64(base64Key);
  if (raw.length !== 32) {
    throw new Error('ENCRYPTION_KEY must decode to 32 bytes');
  }
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

async function importHmacKey(base64Key: string): Promise<CryptoKey> {
  if (typeof base64Key !== 'string' || base64Key.length === 0) {
    throw new Error('HMAC key must be configured');
  }
  const raw = fromBase64(base64Key);
  if (raw.length < 32) {
    throw new Error('HMAC key must decode to at least 32 bytes');
  }
  return crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export async function encryptText(plain: string, base64Key: string): Promise<string> {
  const key = await importAesKey(base64Key);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(plain)
  );
  return `v1:${toBase64(iv)}:${toBase64(new Uint8Array(encrypted))}`;
}

export async function decryptText(payload: string, base64Key: string): Promise<string> {
  const parts = payload.split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted payload format');
  }
  const key = await importAesKey(base64Key);
  const iv = fromBase64(parts[1]);
  const ciphertext = fromBase64(parts[2]);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    ciphertext
  );
  return decoder.decode(decrypted);
}

export async function hashPhone(normalizedPhone: string, base64Key: string): Promise<string> {
  const key = await importHmacKey(base64Key);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(normalizedPhone));
  return toBase64(new Uint8Array(sig));
}

export function normalizeZambianPhone(input: string): string {
  const cleaned = input.replace(/[\s\-()]/g, '');
  let normalized = cleaned;
  if (/^0\d{9}$/.test(cleaned)) {
    normalized = `+260${cleaned.slice(1)}`;
  } else if (/^260\d{9}$/.test(cleaned)) {
    normalized = `+${cleaned}`;
  }
  if (!/^\+260\d{9}$/.test(normalized)) {
    throw new Error('Enter a valid Zambian phone number (e.g. +260977123456 or 0977123456)');
  }
  return normalized;
}

export async function hashSecret(secretText: string): Promise<string> {
  const iterations = 100000;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secretText),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    256
  );
  return `pbkdf2:${iterations}:${toBase64(salt)}:${toBase64(new Uint8Array(bits))}`;
}

export function generateRandomPin(): string {
  const bytes = crypto.getRandomValues(new Uint32Array(1));
  const num = 100000 + (bytes[0] % 900000);
  return String(num);
}

const MIN_PBKDF2_ITERATIONS = 10000;
const MAX_PBKDF2_ITERATIONS = 600000;
const EXPECTED_HASH_BYTES = 32;
const MIN_SALT_BYTES = 16;

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split(':');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') {
    return false;
  }
  const iterations = Number(parts[1]);
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    return false;
  }
  let salt: Uint8Array;
  let expected: Uint8Array;
  try {
    salt = fromBase64(parts[2]);
    expected = fromBase64(parts[3]);
  } catch {
    return false;
  }
  if (salt.length < MIN_SALT_BYTES || expected.length !== EXPECTED_HASH_BYTES) {
    return false;
  }
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    expected.length * 8
  );
  return timingSafeEqual(new Uint8Array(bits), expected);
}

export type SessionPayload =
  | { role: 'admin'; exp: number }
  | { role: 'tenant'; tenantId: string; sv?: number; exp: number };

export async function createSessionToken(
  secret: string,
  claims: { role: 'admin' } | { role: 'tenant'; tenantId: string; sv: number } = { role: 'admin' },
  ttlSeconds = 60 * 60 * 24 * 7
): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = toBase64(encoder.encode(JSON.stringify({ ...claims, exp })));
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return `${payload}.${toBase64(new Uint8Array(sig))}`;
}

export async function verifySessionToken(
  token: string,
  secret: string
): Promise<SessionPayload | null> {
  if (typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  try {
    const key = await importHmacKey(secret);
    const sigBytes = fromBase64(sigB64);
    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(payload));
    if (!valid) return null;
    const data = JSON.parse(decoder.decode(fromBase64(payload))) as {
      role?: string;
      sub?: string;
      tenantId?: string;
      sv?: unknown;
      exp?: number;
    };
    if (typeof data.exp !== 'number' || data.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    if (data.role === 'tenant' && typeof data.tenantId === 'string' && data.tenantId) {
      const sv = typeof data.sv === 'number' && Number.isInteger(data.sv) ? data.sv : undefined;
      return { role: 'tenant', tenantId: data.tenantId, sv, exp: data.exp };
    }
    if (data.role === 'admin' || data.sub === 'admin') {
      return { role: 'admin', exp: data.exp };
    }
    return null;
  } catch {
    return null;
  }
}
