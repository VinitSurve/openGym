// HTTP helpers, CORS, CSRF, gzip-safe body parsing, and IP extraction for Cloudflare Workers.
import { isPrivateAddr } from './net-guard.js';

export class HttpError extends Error {
  constructor(status, message, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const text = v => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

export function json(status, obj, extraHeaders = {}) {
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else if (v != null) {
      headers.set(k, String(v));
    }
  }
  return new Response(JSON.stringify(obj), { status, headers });
}

const normOrigin = v => String(v || '').trim().replace(/\/+$/, '');

function isAllowedOrigin(cfg, origin) {
  const clean = normOrigin(origin);
  if (!clean) return false;
  if (cfg?.allowedOriginSet) return cfg.allowedOriginSet.has(clean);
  return clean === normOrigin(cfg?.origin);
}

export function withCors(request, response, cfg = null) {
  const origin = request.headers.get('origin');
  if (!origin) return response;
  const h = new Headers(response.headers);
  h.set('Access-Control-Allow-Origin', origin);
  if (!cfg || isAllowedOrigin(cfg, origin)) {
    h.set('Access-Control-Allow-Credentials', 'true');
  }
  h.append('Vary', 'Origin');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
}

const APP_ORIGINS = new Set(['https://localhost', 'capacitor://localhost', 'http://localhost']);

export function handleOptions(request, cfg = null) {
  const origin = request.headers.get('origin') || '';
  const pna = String(request.headers.get('access-control-request-private-network') || '').toLowerCase() === 'true'
    && APP_ORIGINS.has(origin);
  const headers = {
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, CF-Access-Client-Id, CF-Access-Client-Secret, X-OpenGym-Account, If-Match, Content-Encoding, X-Capture-Date, X-Capture-Category, X-Idempotency-Key, X-Captured-At, X-Photo-Width, X-Photo-Height, X-Photo-Note',
    'Access-Control-Max-Age': '86400',
    ...(origin ? {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      ...(!cfg || isAllowedOrigin(cfg, origin) ? { 'Access-Control-Allow-Credentials': 'true' } : {}),
    } : {}),
    ...(pna ? { 'Access-Control-Allow-Private-Network': 'true' } : {}),
  };
  return new Response(null, { status: 204, headers });
}

export async function readBoundedBytes(stream, maxBytes) {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, 'body too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export async function readBody(request, { gzip = false, maxBytes = 5 * 1024 * 1024 } = {}) {
  const cl = Number(request.headers.get('content-length'));
  if (Number.isFinite(cl) && cl > maxBytes) throw new HttpError(413, 'body too large');
  const raw = await readBoundedBytes(request.body, maxBytes);
  if (!raw.byteLength) return {};
  const ct = request.headers.get('content-type') || '';
  if (!/^application\/json\s*(;|$)/i.test(ct)) {
    throw new HttpError(415, 'content-type must be application/json');
  }
  let bytes = raw;
  if (gzip) {
    const encHeader = String(request.headers.get('content-encoding') || '').trim().toLowerCase();
    if (encHeader === 'gzip') {
      try {
        const ds = new DecompressionStream('gzip');
        const decompressedStream = new Blob([raw]).stream().pipeThrough(ds);
        bytes = await readBoundedBytes(decompressedStream, maxBytes);
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, 'invalid gzip');
      }
    } else if (encHeader && encHeader !== 'identity') {
      throw new HttpError(415, 'content-encoding must be gzip or none');
    }
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HttpError(400, 'invalid json');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'invalid json');
  }
  return body;
}

export async function readForm(request, maxBytes = 16384) {
  const raw = await readBoundedBytes(request.body, maxBytes);
  const str = new TextDecoder().decode(raw);
  const ct = request.headers.get('content-type') || '';
  if (/json/i.test(ct)) {
    try {
      const o = JSON.parse(str || '{}');
      return new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)]));
    } catch {
      return new URLSearchParams();
    }
  }
  return new URLSearchParams(str);
}

/* ---------- CSRF & Cookies ---------- */

export const CSRF_EXEMPT = new Set([
  'POST /api/oauth/register',
  'POST /api/oauth/token',
  'POST /api/oauth/revoke',
  'POST /api/pair/redeem',
  'POST /api/watch/redeem',
  'POST /api/watch/box',
  'POST /api/oidc/app/redeem',
  'PUT /api/token/data',
]);

export const PASSKEY_ROUTES = new Set([
  'POST /api/register/options',
  'POST /api/register/verify',
  'POST /api/login/options',
  'POST /api/login/verify',
]);

export const SIGN_IN_ROUTES = new Set([
  'POST /api/login/password',
  'POST /api/register/password',
  'POST /api/login/password-reset',
  'POST /api/device-link/options',
  'POST /api/device-link/verify',
]);

export function cookieValues(request, name) {
  const out = [];
  for (const c of (request.headers.get('cookie') || '').split(';')) {
    const i = c.indexOf('=');
    if (i < 0) continue;
    if (c.slice(0, i).trim() === name) out.push(c.slice(i + 1).trim());
  }
  return out;
}

export function cookieToken(request, cfg) {
  const primary = cfg.secure ? '__Host-gymsid' : 'gymsid';
  const legacy = 'gymsid';
  for (const name of (primary === legacy ? [primary] : [primary, legacy])) {
    const vals = cookieValues(request, name);
    if (!vals.length) continue;
    if (vals.some(v => v !== vals[0])) return null;
    return vals[0];
  }
  return null;
}

export function csrfOk(request, key, cfg, bearerValid) {
  if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return true;
  if (CSRF_EXEMPT.has(key)) return true;
  if (!PASSKEY_ROUTES.has(key) && !SIGN_IN_ROUTES.has(key) && bearerValid) return true;
  const origin = request.headers.get('origin');
  const cleanOrigin = normOrigin(origin);
  const originAllowed = !cleanOrigin || isAllowedOrigin(cfg, cleanOrigin);
  const site = request.headers.get('sec-fetch-site');
  if (site) {
    if (site === 'same-origin' || site === 'none') return originAllowed;
    if (site === 'cross-site' || site === 'same-site') return Boolean(cleanOrigin && originAllowed);
    return false;
  }
  return originAllowed;
}

/* ---------- IP Address Handling ---------- */

export function clientIp(request, cfg) {
  if (cfg.auditIp === 'off') return null;
  const raw = String(request.headers.get('cf-connecting-ip') || '').trim()
    || String(request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || String(request.headers.get('x-real-ip') || '').trim();
  const ip = raw.replace(/^\[|\]$/g, '').slice(0, 45);
  if (!/^[0-9a-fA-F:.]{3,45}$/.test(ip)) return null;
  if (cfg.auditIp === 'full') return ip;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip.replace(/\.\d{1,3}$/, '.0/24');
  const g = ip.split(':').filter(Boolean).slice(0, 3).join(':');
  return g ? g + '::/48' : null;
}

export function limitAddress(request) {
  const raw = String(request.headers.get('cf-connecting-ip') || '').trim()
    || String(request.headers.get('x-real-ip') || '').trim()
    || String(request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
  const ip = raw.replace(/^\[|\]$/g, '').toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
  if (ip.includes(':')) {
    const parts = ip.split(':').filter(Boolean).slice(0, 4);
    return parts.join(':') + '::/64';
  }
  return 'unknown';
}

export { isPrivateAddr };
