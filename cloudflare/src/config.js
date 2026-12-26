// Runtime configuration and secret resolution for the openGym Cloudflare Worker.
import { generateVapikKeysWebCrypto, randomHex } from './crypto.js';
import { libraryConfig } from '../../api/library/config.js';
import { oidcConfig } from '../../api/oidc/config.js';

const yes = (v, def = false) => (v == null || v === '' ? def : /^(1|true|yes|on)$/i.test(String(v)));
const no = (v, def = true) => (v == null || v === '' ? def : !/^(0|false|no|off)$/i.test(String(v)));

function num(env, key, def, min) {
  const raw = env[key];
  if (raw == null || String(raw).trim() === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : def;
}

export function mediaLimitsFromEnv(env) {
  // Supabase Storage `opengym-media` bucket enforces a 50 MiB max object limit on free tier.
  const rawVideo = num(env, 'MEDIA_VIDEO_MAX_MB', 50, 0.001);
  return {
    enabled: no(env.MEDIA_UPLOADS, true),
    quotaMB: num(env, 'MEDIA_QUOTA_MB', 200, 0),
    imageMB: num(env, 'MEDIA_IMAGE_MAX_MB', 2, 0.001),
    gifMB: num(env, 'MEDIA_GIF_MAX_MB', 8, 0.001),
    videoMB: Math.min(rawVideo, 50),
    videoSec: num(env, 'MEDIA_VIDEO_MAX_SEC', 60, 1),
    audioMB: num(env, 'MEDIA_AUDIO_MAX_MB', 2, 0.001),
    gcGraceDays: num(env, 'MEDIA_GC_GRACE_DAYS', 14, 0),
    uploadsPerHour: Math.floor(num(env, 'MEDIA_UPLOADS_PER_HOUR', 600, 1)),
    minFreeMB: 0,
  };
}

let cachedVapid = null;
const devSecretCache = new WeakMap();

export class ConfigError extends Error {
  constructor(message, code = 'missing-server-secret') {
    super(message);
    this.status = 503;
    this.code = code;
  }
}

export function isLocalDevEnv(env, requestUrl) {
  if (env?.DEV_MODE === '1' || env?.ALLOW_INSECURE_LOCAL_SECRET === '1') return true;
  const envName = String(env?.ENVIRONMENT || '').trim().toLowerCase();
  if (envName === 'production' || envName === 'staging') return false;
  if (env?.RP_ID && String(env.RP_ID).trim() !== 'localhost') return false;
  const origin = env?.ORIGIN ? String(env.ORIGIN).trim() : String(requestUrl || '');
  return /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(origin);
}

function isValidSecret(raw, minLen) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (s.length < minLen) return false;
  if (/^(.)\1+$/.test(s)) return false;
  const low = s.toLowerCase();
  if (['changeme', 'secret', 'password', 'default', 'placeholder'].includes(low)) return false;
  return true;
}

export async function getServerSecret(env, db, requestUrl = '') {
  const localDev = isLocalDevEnv(env, requestUrl);
  const raw = env?.SERVER_SECRET;
  if (raw != null && String(raw).trim() !== '') {
    const trimmed = String(raw).trim();
    const minLen = localDev ? 16 : 32;
    if (!isValidSecret(trimmed, minLen)) {
      throw new ConfigError(`SERVER_SECRET is invalid (requires >= ${minLen} non-trivial characters)`, 'invalid-server-secret');
    }
    return trimmed;
  }

  // Production and staging MUST fail closed when SERVER_SECRET is absent.
  if (!localDev) {
    throw new ConfigError('SERVER_SECRET must be configured in production and staging environments', 'missing-server-secret');
  }

  if (devSecretCache.has(db)) return devSecretCache.get(db);
  const row = await db.prepare('SELECT value FROM app_config WHERE key = ?').bind('server_secret').first();
  if (row?.value) {
    devSecretCache.set(db, row.value);
    return row.value;
  }
  // Auto-bootstrap a random secret in D1 strictly for local development (http://localhost).
  const secret = randomHex(32);
  await db.prepare('INSERT OR IGNORE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)')
    .bind('server_secret', secret, Date.now()).run();
  const reread = await db.prepare('SELECT value FROM app_config WHERE key = ?').bind('server_secret').first();
  const resolved = reread?.value || secret;
  devSecretCache.set(db, resolved);
  return resolved;
}

export async function getVapidKeys(env, db) {
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
    return {
      publicKey: String(env.VAPID_PUBLIC_KEY).trim(),
      privateKey: String(env.VAPID_PRIVATE_KEY).trim(),
    };
  }
  if (cachedVapid) return cachedVapid;
  const pub = await db.prepare('SELECT value FROM app_config WHERE key = ?').bind('vapid_public').first();
  const priv = await db.prepare('SELECT value FROM app_config WHERE key = ?').bind('vapid_private').first();
  if (pub?.value && priv?.value) {
    cachedVapid = { publicKey: pub.value, privateKey: priv.value };
    return cachedVapid;
  }
  const generated = await generateVapikKeysWebCrypto();
  const now = Date.now();
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)').bind('vapid_public', generated.publicKey, now),
    db.prepare('INSERT OR IGNORE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)').bind('vapid_private', generated.privateKey, now),
  ]);
  const p2 = await db.prepare('SELECT value FROM app_config WHERE key = ?').bind('vapid_public').first();
  const k2 = await db.prepare('SELECT value FROM app_config WHERE key = ?').bind('vapid_private').first();
  cachedVapid = { publicKey: p2?.value || generated.publicKey, privateKey: k2?.value || generated.privateKey };
  return cachedVapid;
}

function parseAllowedOrigins(env, primaryOrigin) {
  const seen = new Set([primaryOrigin]);
  const raw = String(env?.ALLOWED_ORIGINS || '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
  for (const item of raw) {
    try {
      const u = new URL(item);
      if (u.protocol === 'https:' || (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname))) {
        seen.add(u.origin.replace(/\/+$/, ''));
      }
    } catch { /* ignore invalid origin */ }
  }
  return [...seen];
}

export function buildConfig(env, requestUrl) {
  const u = requestUrl ? new URL(requestUrl) : new URL('http://localhost:8787');
  const origin = (env.ORIGIN ? String(env.ORIGIN).trim() : u.origin).replace(/\/+$/, '');
  const rpId = env.RP_ID ? String(env.RP_ID).trim() : u.hostname;
  const basePathRaw = String(env.BASE_PATH || '').trim().replace(/\/+$/, '');
  const appBase = basePathRaw && !basePathRaw.startsWith('/') ? '/' + basePathRaw : basePathRaw;
  const appOrigin = origin + appBase;
  const secure = /^https:/i.test(origin);
  const allowedOrigins = parseAllowedOrigins(env, origin);
  const allowedOriginSet = new Set(allowedOrigins);
  const allowedRpIds = [...new Set([rpId, ...allowedOrigins.map(o => new URL(o).hostname)])];
  const crossOriginFrontend = allowedOrigins.length > 1;
  const ssRaw = String(env.SESSION_SAMESITE || '').trim().toLowerCase();
  const sameSite = ssRaw === 'strict' ? 'Strict' : (ssRaw === 'none' || (crossOriginFrontend && secure)) ? 'None' : 'Lax';
  const adminUids = String(env.ADMIN_UIDS || '').split(',').map(s => s.trim()).filter(Boolean);
  const defaultLangRaw = String(env.DEFAULT_LANG || '').trim();
  const defaultLang = /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})?$/.test(defaultLangRaw) ? defaultLangRaw : '';
  const auditIpRaw = String(env.AUDIT_IP || 'net').trim();
  const auditIp = /^full$/i.test(auditIpRaw) ? 'full' : /^(1|true|yes|on|net)$/i.test(auditIpRaw) ? 'net' : 'off';

  return {
    origin,
    allowedOrigins,
    allowedOriginSet,
    allowedRpIds,
    crossOriginFrontend,
    rpId,
    rpName: String(env.RP_NAME || 'openGym'),
    appBase,
    appOrigin,
    secure,
    sameSite,
    sessionDays: Math.max(1, +(env.SESSION_DAYS || 90) || 90),
    adminUids,
    inviteOnly: yes(env.INVITE_ONLY, false),
    firstUserAdmin: yes(env.FIRST_USER_ADMIN, true),
    allowGuest: no(env.ALLOW_GUEST, true),
    passwordLogin: yes(env.PASSWORD_LOGIN, true),
    trainers: yes(env.TRAINERS, true),
    trainersLeadAccess: String(env.TRAINERS_LEAD_ACCESS || 'row'),
    adminDataView: yes(env.ADMIN_DATA_VIEW, false),
    library: libraryConfig(env),
    oidc: oidcConfig(env, { origin }),
    defaultLang,
    apiTokens: no(env.API_TOKENS, true),
    mcpOn: yes(env.MCP, false),
    tokenReadsPerMin: Math.max(1, +(env.TOKEN_READS_PER_MIN || 120) || 120),
    tokenWritesPerHour: Math.max(1, +(env.TOKEN_WRITES_PER_HOUR || 60) || 60),
    oauthAnonPerMin: Math.max(1, +(env.OAUTH_ANON_PER_MIN || 30) || 30),
    auditOn: no(env.AUDIT_LOG, true),
    auditMax: Math.max(0, +(env.AUDIT_MAX || 5000) || 0),
    auditDays: Math.max(0, +(env.AUDIT_DAYS || 90) || 0),
    auditIp,
    shareLogDays: Math.max(0, +(env.SHARE_LOG_DAYS || 365) || 0),
    mediaLimits: mediaLimitsFromEnv(env),
    integrations: String(env.INTEGRATIONS || '').split(/[\s,]+/).map(s => s.trim().toLowerCase()).filter(Boolean),
    integrationsAllowLan: yes(env.INTEGRATIONS_ALLOW_LAN, false),
    coachDisabled: yes(env.COACH_DISABLED, false),
    vapidSubject: String(env.VAPID_SUBJECT || (secure ? origin : 'mailto:admin@localhost')),
    maxBody: 5 * 1024 * 1024,
    widKeep: 50,
  };
}
