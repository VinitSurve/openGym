// WebCrypto-first cryptography, session signing, AES-GCM sealing, and Workers-safe password hashing.
import {
  MIN_LENGTH, MAX_LENGTH, EMAIL_MAX, RESET_TTL_MS,
  passwordLength, passwordProblem, nameKey, normalizeEmail, maskEmail
} from '../../api/password.js';

export { MIN_LENGTH, MAX_LENGTH, EMAIL_MAX, RESET_TTL_MS, passwordLength, passwordProblem, nameKey, normalizeEmail, maskEmail };

const enc = new TextEncoder();
const dec = new TextDecoder();

export function randomBytes(n) {
  const buf = new Uint8Array(n);
  crypto.getRandomValues(buf);
  return buf;
}

export function toBase64Url(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < u8.length; i += 0x8000) {
    bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const b64 = String(str).replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < u8.length; i += 0x8000) {
    bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function fromBase64(str) {
  const bin = atob(String(str));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toHex(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < u8.length; i++) out += u8[i].toString(16).padStart(2, '0');
  return out;
}

export function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export const randomBase64Url = n => toBase64Url(randomBytes(n));
export const randomHex = n => toHex(randomBytes(n));

export async function sha256Bytes(input) {
  const data = typeof input === 'string' ? enc.encode(input) : input;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

export async function sha256Hex(input) {
  return toHex(await sha256Bytes(input));
}

export async function sha256Base64Url(input) {
  return toBase64Url(await sha256Bytes(input));
}

export function timingSafeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return timingSafeEqualBytes(enc.encode(a), enc.encode(b));
}

export function sameHexDigest(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  return timingSafeEqualBytes(fromHex(a), fromHex(b));
}

/* ---------- HMAC Session Signing ---------- */

async function importHmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function hmacSign(secret, payload) {
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(payload)));
  return payload + '.' + toBase64Url(sig);
}

export async function hmacVerify(secret, token) {
  if (typeof token !== 'string') return null;
  const i = token.lastIndexOf('.');
  if (i < 0) return null;
  const payload = token.slice(0, i);
  const mac = token.slice(i + 1);
  try {
    const sigBytes = fromBase64Url(mac);
    const key = await importHmacKey(secret);
    const ok = await crypto.subtle.verify('HMAC', key, sigBytes, enc.encode(payload));
    return ok ? payload : null;
  } catch {
    return null;
  }
}

/* ---------- AES-256-GCM Sealing (wire-compatible with api/integrations/crypto.js) ---------- */

export async function deriveSealKey(secret) {
  if (!secret || String(secret).length < 16) throw new Error('seal key needs a secret');
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(String(secret)), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('opengym-integrations-v1'), info: enc.encode('seal') },
    baseKey,
    256
  );
  return crypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function sealText(aesKey, plaintext, aad = '') {
  const iv = randomBytes(12);
  const ctWithTag = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(String(aad)), tagLength: 128 },
      aesKey,
      enc.encode(String(plaintext))
    )
  );
  // Node format stores `v1.<iv>.<tag>.<ciphertext>` whereas WebCrypto appends 16-byte tag at end.
  const ct = ctWithTag.subarray(0, ctWithTag.length - 16);
  const tag = ctWithTag.subarray(ctWithTag.length - 16);
  return `v1.${toBase64Url(iv)}.${toBase64Url(tag)}.${toBase64Url(ct)}`;
}

export async function openSealedText(aesKey, blob, aad = '') {
  if (!aesKey || typeof blob !== 'string') return null;
  const parts = blob.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const iv = fromBase64Url(parts[1]);
    const tag = fromBase64Url(parts[2]);
    const ct = fromBase64Url(parts[3]);
    if (iv.length !== 12 || tag.length !== 16) return null;
    const combined = new Uint8Array(ct.length + tag.length);
    combined.set(ct, 0);
    combined.set(tag, ct.length);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(String(aad)), tagLength: 128 },
      aesKey,
      combined
    );
    return dec.decode(pt);
  } catch {
    return null;
  }
}

/* ---------- VAPID P-256 Key Generation ---------- */

export async function generateVapikKeysWebCrypto() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return {
    publicKey: toBase64Url(rawPub),
    privateKey: jwk.d,
  };
}

/* ---------- Password Hashing (PBKDF2-SHA256 for Workers 10ms CPU + legacy scrypt verify) ---------- */

const PBKDF2_ITER = 100000;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const normalizePw = pw => String(pw).normalize('NFKC');

async function pbkdf2Derive(pw, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(normalizePw(pw)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    KEY_BYTES * 8
  );
  return new Uint8Array(bits);
}

export async function hashPassword(pw) {
  const salt = randomBytes(SALT_BYTES);
  const key = await pbkdf2Derive(pw, salt, PBKDF2_ITER);
  return `$pbkdf2-sha256$i=${PBKDF2_ITER}$${toBase64(salt)}$${toBase64(key)}`;
}

function parsePbkdf2(stored) {
  const m = /^\$pbkdf2-sha256\$i=(\d+)\$([A-Za-z0-9+/]+=*)\$([A-Za-z0-9+/]+=*)$/.exec(String(stored || ''));
  if (!m) return null;
  const iterations = Number(m[1]);
  if (iterations < 10000 || iterations > 100000) return null;
  const salt = fromBase64(m[2]);
  const key = fromBase64(m[3]);
  if (salt.length < 8 || key.length < 16 || key.length > 128) return null;
  return { kind: 'pbkdf2', iterations, salt, key };
}

function parseScrypt(stored) {
  const m = /^\$scrypt\$v=1\$ln=(\d{1,2}),r=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]+=*)\$([A-Za-z0-9+/]+=*)$/.exec(String(stored || ''));
  if (!m) return null;
  const params = { ln: +m[1], r: +m[2], p: +m[3] };
  if (params.ln < 10 || params.ln > 17 || params.r < 1 || params.r > 16 || params.p < 1 || params.p > 16) return null;
  const salt = fromBase64(m[4]);
  const key = fromBase64(m[5]);
  if (salt.length < 8 || key.length < 16 || key.length > 128) return null;
  return { kind: 'scrypt', params, salt, key };
}

export async function verifyPassword(pw, stored) {
  const pb = parsePbkdf2(stored);
  if (pb) {
    const derived = await pbkdf2Derive(pw, pb.salt, pb.iterations);
    return timingSafeEqualBytes(derived, pb.key);
  }
  const sc = parseScrypt(stored);
  if (sc) {
    // Try node:crypto scrypt for migrated self-hosted hashes (if within CPU budget).
    try {
      const nodeCrypto = await import('node:crypto');
      const derived = await new Promise((resolve, reject) => {
        nodeCrypto.default.scrypt(
          normalizePw(pw),
          sc.salt,
          sc.key.length,
          { N: 2 ** sc.params.ln, r: sc.params.r, p: sc.params.p, maxmem: 128 * 2 ** sc.params.ln * sc.params.r + 16 * 1024 * 1024 },
          (err, out) => (err ? reject(err) : resolve(new Uint8Array(out)))
        );
      });
      return timingSafeEqualBytes(derived, sc.key);
    } catch {
      // Run constant-time dummy PBKDF2 so unknown/unsupported hash doesn't leak timing.
      await pbkdf2Derive(pw, randomBytes(SALT_BYTES), PBKDF2_ITER);
      return false;
    }
  }
  // Dummy PBKDF2 work for missing/invalid stored hashes.
  await pbkdf2Derive(pw, randomBytes(SALT_BYTES), PBKDF2_ITER);
  return false;
}

export function needsRehash(stored) {
  const pb = parsePbkdf2(stored);
  return !pb || pb.iterations < PBKDF2_ITER;
}

/* ---------- Reset & Pairing Codes ---------- */

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function makeCode12() {
  const bytes = randomBytes(12);
  const raw = Array.from(bytes, b => ALPHABET[b % ALPHABET.length]).join('');
  return raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8);
}

export function makeCode8() {
  const bytes = randomBytes(8);
  return Array.from(bytes, b => ALPHABET[b % ALPHABET.length]).join('');
}

export const cleanCodeText = code => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function hashResetCode(code) {
  return sha256Hex('opengym-reset:' + cleanCodeText(code));
}

export async function resetCodeMatches(code, stored, now = Date.now()) {
  if (!stored || typeof stored.h !== 'string' || !(stored.exp > now)) return false;
  return sameHexDigest(await hashResetCode(code), stored.h);
}
