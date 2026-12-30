// Google Drive OAuth 2.0 (PKCE), resumable upload, folder isolation, and D1 consistency for Personal Progress Photos.
import { deriveSealKey, openSealedText, randomBase64Url, sealText, sha256Base64Url } from './crypto.js';
import { json, readBoundedBytes } from './http.js';
import { sniffMediaBytes } from './media.js';
import { windowTake } from './rate-limit.js';
import { audit } from './audit.js';
import { sessionOf, userRowToObj } from './session.js';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const PROGRESS_MAX_BYTES = 15 * 1024 * 1024;
const VALID_CATEGORIES = new Set(['front', 'side', 'back']);
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IDEM_RE = /^[A-Za-z0-9_-]{8,128}$/;
const PHOTO_ID_RE = /^pp_[A-Za-z0-9_-]{8,64}$/;

export class DriveError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function driveConfig(env, cfg) {
  const clientId = String(env?.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = String(env?.GOOGLE_CLIENT_SECRET || '').trim();
  const redirectUri = `${cfg.origin}/api/progress-photos/drive/callback`;
  return {
    configured: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
    redirectUri,
    scope: DRIVE_SCOPE,
  };
}

function sanitizeRedirectTarget(raw, cfg = null) {
  const s = String(raw || '').trim();
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const o = u.origin.replace(/\/+$/, '');
      if (cfg?.allowedOriginSet?.has(o) || o === String(cfg?.origin || '').replace(/\/+$/, '')) {
        return (o + u.pathname + u.search + u.hash).slice(0, 512);
      }
    } catch { /* fall through */ }
    return '/#/progress-photos';
  }
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\')) return '/#/progress-photos';
  return s.slice(0, 256);
}

function escapeDriveQuery(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

const aadForUser = uid => `drive-token:${uid}`;

async function sleepMs(ms) {
  if (ms <= 0) return;
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function googleFetchWithRetry(fetchImpl, url, init = {}, { maxRetries = 2 } = {}) {
  let attempt = 0;
  for (;;) {
    const res = await fetchImpl(url, init);
    if ((res.status === 429 || (res.status >= 500 && res.status <= 599)) && attempt < maxRetries) {
      attempt++;
      await sleepMs(120 * attempt);
      continue;
    }
    return res;
  }
}

async function parseGoogleError(res) {
  const text = await res.text().catch(() => '');
  let reason = '';
  let message = text.slice(0, 200);
  try {
    const parsed = JSON.parse(text);
    const err = parsed?.error;
    if (typeof err === 'string') {
      reason = err;
      message = parsed.error_description || err;
    } else if (err && typeof err === 'object') {
      reason = err.errors?.[0]?.reason || err.status || '';
      message = err.message || reason || message;
    }
  } catch { /* plain text */ }
  return { reason, message };
}

function mapDriveApiFailure(status, parsed) {
  const r = String(parsed.reason || '').toLowerCase();
  if (r.includes('storagequotaexceeded') || r.includes('quota')) {
    return new DriveError(507, 'drive-quota-exceeded', 'Your Google Drive storage quota is full.');
  }
  if (status === 429 || r.includes('ratelimit')) {
    return new DriveError(429, 'drive-rate-limited', 'Google Drive API rate limit reached; try again shortly.');
  }
  if (status === 401) {
    return new DriveError(401, 'drive-token-expired', 'Google Drive session expired; reconnect and retry.');
  }
  if (status === 403) {
    return new DriveError(403, 'drive-forbidden', 'Google Drive permission was denied for this action.');
  }
  return new DriveError(502, 'drive-upstream', `Google Drive request failed (${status}).`);
}

async function sealConnectionTokens(secret, userId, { refreshToken, accessToken }) {
  const key = await deriveSealKey(secret);
  const aad = aadForUser(userId);
  return {
    sealedRefresh: refreshToken ? await sealText(key, refreshToken, aad) : null,
    sealedAccess: accessToken ? await sealText(key, accessToken, aad) : null,
  };
}

async function refreshAccessToken(db, env, secret, cfg, row, fetchImpl) {
  const dcfg = driveConfig(env, cfg);
  if (!dcfg.configured) {
    throw new DriveError(503, 'drive-not-configured', 'Google Drive OAuth is not configured on this server.');
  }
  const sealKey = await deriveSealKey(secret);
  const refreshToken = await openSealedText(sealKey, row.sealed_refresh_token, aadForUser(row.user_id));
  if (!refreshToken) {
    throw new DriveError(401, 'drive-revoked', 'Stored Google Drive credential is invalid; reconnect Google Drive.');
  }
  const form = new URLSearchParams({
    client_id: dcfg.clientId,
    client_secret: dcfg.clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  const res = await googleFetchWithRetry(fetchImpl, GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const body = await res.json().catch(() => ({}));
  const now = Date.now();
  if (!res.ok || !body.access_token) {
    const errCode = String(body.error || '').toLowerCase();
    if (errCode === 'invalid_grant' || res.status === 400 || res.status === 401) {
      await db.prepare(
        'UPDATE drive_connections SET status = ?, access_token_sealed = NULL, access_expires_at = NULL, last_error = ?, updated_at = ? WHERE user_id = ?',
      ).bind('revoked', 'Google Drive access was revoked or expired. Reconnect Drive.', now, row.user_id).run();
      throw new DriveError(401, 'drive-revoked', 'Google Drive authorization was revoked. Reconnect Drive.');
    }
    throw new DriveError(502, 'drive-refresh-failed', 'Could not refresh Google Drive authorization.');
  }
  const expiresIn = Math.max(60, Number(body.expires_in || 3600));
  const accessExpiresAt = now + expiresIn * 1000;
  const rotatedRefresh = body.refresh_token || refreshToken;
  const sealed = await sealConnectionTokens(secret, row.user_id, {
    refreshToken: rotatedRefresh,
    accessToken: body.access_token,
  });
  await db.prepare(
    'UPDATE drive_connections SET sealed_refresh_token = ?, access_token_sealed = ?, access_expires_at = ?, status = ?, last_error = NULL, updated_at = ? WHERE user_id = ?',
  ).bind(sealed.sealedRefresh, sealed.sealedAccess, accessExpiresAt, 'connected', now, row.user_id).run();
  return body.access_token;
}

async function getValidAccessToken(db, env, secret, cfg, userId, fetchImpl, { forceRefresh = false } = {}) {
  const row = await db.prepare('SELECT * FROM drive_connections WHERE user_id = ?').bind(userId).first();
  if (!row || row.status === 'revoked') {
    throw new DriveError(409, 'drive-not-connected', 'Connect Google Drive first to store private progress photos.');
  }
  const now = Date.now();
  if (!forceRefresh && row.access_token_sealed && Number(row.access_expires_at || 0) > now + 60_000) {
    const sealKey = await deriveSealKey(secret);
    const cached = await openSealedText(sealKey, row.access_token_sealed, aadForUser(userId));
    if (cached) return { token: cached, conn: row };
  }
  const token = await refreshAccessToken(db, env, secret, cfg, row, fetchImpl);
  const updated = await db.prepare('SELECT * FROM drive_connections WHERE user_id = ?').bind(userId).first();
  return { token, conn: updated || row };
}

async function authedDriveFetch(db, env, secret, cfg, userId, fetchImpl, makeUrlAndInit) {
  let { token, conn } = await getValidAccessToken(db, env, secret, cfg, userId, fetchImpl);
  let res = await googleFetchWithRetry(fetchImpl, makeUrlAndInit(token).url, makeUrlAndInit(token).init);
  if (res.status === 401) {
    ({ token, conn } = await getValidAccessToken(db, env, secret, cfg, userId, fetchImpl, { forceRefresh: true }));
    res = await googleFetchWithRetry(fetchImpl, makeUrlAndInit(token).url, makeUrlAndInit(token).init);
  }
  return { res, token, conn };
}

async function ensureSingleFolder(token, name, parentId, fetchImpl) {
  const parentClause = parentId ? ` and '${escapeDriveQuery(parentId)}' in parents` : ` and 'root' in parents`;
  const q = `name = '${escapeDriveQuery(name)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false${parentClause}`;
  const listUrl = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`;
  const listRes = await googleFetchWithRetry(fetchImpl, listUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!listRes.ok) throw mapDriveApiFailure(listRes.status, await parseGoogleError(listRes));
  const listData = await listRes.json().catch(() => ({}));
  if (listData.files?.[0]?.id) return listData.files[0].id;

  const meta = {
    name,
    mimeType: 'application/vnd.google-apps.folder',
    ...(parentId ? { parents: [parentId] } : {}),
  };
  const createRes = await googleFetchWithRetry(fetchImpl, `${DRIVE_API}/files?fields=id,name`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(meta),
  });
  if (!createRes.ok) throw mapDriveApiFailure(createRes.status, await parseGoogleError(createRes));
  const created = await createRes.json().catch(() => ({}));
  if (!created?.id) throw new DriveError(502, 'drive-folder-error', 'Google Drive did not return folder ID.');
  return created.id;
}

async function ensureUserDateFolder(db, token, conn, userId, captureDate, fetchImpl) {
  const [year, month] = captureDate.split('-');
  let userRootId = conn?.root_folder_id || '';
  if (!userRootId) {
    const appFolder = await ensureSingleFolder(token, 'openGym', null, fetchImpl);
    const photosFolder = await ensureSingleFolder(token, 'Progress Photos', appFolder, fetchImpl);
    const usersFolder = await ensureSingleFolder(token, 'User', photosFolder, fetchImpl);
    userRootId = await ensureSingleFolder(token, userId, usersFolder, fetchImpl);
    await db.prepare('UPDATE drive_connections SET root_folder_id = ?, updated_at = ? WHERE user_id = ?')
      .bind(userRootId, Date.now(), userId).run();
  }
  const yearFolder = await ensureSingleFolder(token, year, userRootId, fetchImpl);
  const monthFolder = await ensureSingleFolder(token, month, yearFolder, fetchImpl);
  const folderPath = `openGym/Progress Photos/User/${userId}/${year}/${month}`;
  return { folderId: monthFolder, folderPath, userRootId };
}

async function findExistingDriveFileByIdem(token, userId, idempotencyKey, fetchImpl) {
  const q = `appProperties has { key='opengym_uid' and value='${escapeDriveQuery(userId)}' } and appProperties has { key='opengym_idem' and value='${escapeDriveQuery(idempotencyKey)}' } and trashed = false`;
  const url = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name,size,mimeType,parents,appProperties)&pageSize=1`;
  const res = await googleFetchWithRetry(fetchImpl, url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw mapDriveApiFailure(res.status, await parseGoogleError(res));
  const data = await res.json().catch(() => ({}));
  return data.files?.[0] || null;
}

async function resumableUploadToDrive(token, { name, folderId, mime, bytes, userId, idempotencyKey, category, captureDate }, fetchImpl) {
  const metadata = {
    name,
    parents: [folderId],
    mimeType: mime,
    appProperties: {
      opengym_uid: String(userId),
      opengym_idem: String(idempotencyKey),
      category: String(category),
      capture_date: String(captureDate),
    },
  };
  const initRes = await googleFetchWithRetry(fetchImpl, `${DRIVE_UPLOAD_API}/files?uploadType=resumable&fields=id,name,size,mimeType,parents`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mime,
      'X-Upload-Content-Length': String(bytes.byteLength),
    },
    body: JSON.stringify(metadata),
  });
  if (!initRes.ok) throw mapDriveApiFailure(initRes.status, await parseGoogleError(initRes));
  const uploadUri = initRes.headers.get('location') || initRes.headers.get('Location');
  if (!uploadUri) throw new DriveError(502, 'drive-resumable-missing', 'Google Drive did not return resumable session URI.');

  const putRes = await googleFetchWithRetry(fetchImpl, uploadUri, {
    method: 'PUT',
    headers: {
      'Content-Type': mime,
      'Content-Range': `bytes 0-${bytes.byteLength - 1}/${bytes.byteLength}`,
    },
    body: bytes,
  });
  if (!putRes.ok) throw mapDriveApiFailure(putRes.status, await parseGoogleError(putRes));
  const uploaded = await putRes.json().catch(() => ({}));
  if (!uploaded?.id) throw new DriveError(502, 'drive-upload-empty', 'Google Drive upload did not confirm a file ID.');

  // Explicit verification read so we never trust unverified upload receipts.
  const verifyRes = await googleFetchWithRetry(fetchImpl, `${DRIVE_API}/files/${encodeURIComponent(uploaded.id)}?fields=id,size,mimeType,trashed`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!verifyRes.ok) throw mapDriveApiFailure(verifyRes.status, await parseGoogleError(verifyRes));
  const verified = await verifyRes.json().catch(() => ({}));
  if (!verified?.id || verified.trashed) {
    throw new DriveError(502, 'drive-verify-failed', 'Uploaded file could not be verified in Google Drive.');
  }
  return verified;
}

function rowToClientPhoto(r) {
  return {
    id: r.id,
    captureDate: r.capture_date,
    capturedAt: r.captured_at,
    category: r.category,
    size: r.size,
    mime: r.mime,
    width: r.width ?? null,
    height: r.height ?? null,
    note: r.note || '',
    status: r.status,
    folderPath: r.folder_path,
    createdAt: r.created_at,
  };
}

export async function disconnectUserDrive(db, env, secret, cfg, userId, fetchImpl = fetch) {
  const row = await db.prepare('SELECT * FROM drive_connections WHERE user_id = ?').bind(userId).first();
  if (row?.sealed_refresh_token) {
    try {
      const sealKey = await deriveSealKey(secret);
      const refresh = await openSealedText(sealKey, row.sealed_refresh_token, aadForUser(userId));
      if (refresh) {
        await fetchImpl(GOOGLE_REVOKE_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: refresh }).toString(),
        }).catch(() => {});
      }
    } catch { /* best-effort revoke */ }
  }
  await db.prepare('DELETE FROM drive_connections WHERE user_id = ?').bind(userId).run();
}

export function driveRoutes({ db, env, secret, cfg, fetchImpl = fetch }) {
  const route = async (fn, request, params) => {
    try {
      return await fn(request, params);
    } catch (e) {
      if (e instanceof DriveError) {
        return json(e.status, { error: e.message, code: e.code, ...e.extra });
      }
      throw e;
    }
  };

  return {
    'GET /api/progress-photos/drive/status': (request, params) => route(async req => {
      const s = await sessionOf(req, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const dcfg = driveConfig(env, cfg);
      const conn = await db.prepare(
        'SELECT google_email, scope, root_folder_id, status, last_error, updated_at FROM drive_connections WHERE user_id = ?',
      ).bind(s.user.id).first();
      const cnt = await db.prepare(
        "SELECT COUNT(*) AS uploaded, SUM(CASE WHEN status IN ('pending_upload','pending_metadata') THEN 1 ELSE 0 END) AS pending FROM progress_photos WHERE user_id = ?",
      ).bind(s.user.id).first();
      return json(200, {
        configured: dcfg.configured,
        redirectUri: dcfg.redirectUri,
        scope: dcfg.scope,
        connected: Boolean(conn && conn.status === 'connected'),
        status: conn?.status || 'disconnected',
        googleEmail: conn?.google_email || null,
        folderRoot: `openGym/Progress Photos/User/${s.user.id}`,
        lastError: conn?.last_error || null,
        updatedAt: conn?.updated_at || null,
        counts: {
          uploaded: Number(cnt?.uploaded || 0),
          pending: Number(cnt?.pending || 0),
        },
      });
    }, request, params),

    'POST /api/progress-photos/drive/connect': (request, params) => route(async req => {
      const s = await sessionOf(req, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const dcfg = driveConfig(env, cfg);
      if (!dcfg.configured) {
        throw new DriveError(
          503,
          'drive-not-configured',
          'Google Drive OAuth credentials (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) are not configured yet.',
          { redirectUri: dcfg.redirectUri, scope: dcfg.scope },
        );
      }
      const wait = await windowTake(db, `drive-auth:${s.user.id}`, 20, 60_000);
      if (wait) return json(429, { error: 'too many requests', retryAfter: wait }, { 'Retry-After': String(wait) });

      let redirectTo = '/#/progress-photos';
      try {
        const text = await req.text();
        if (text) {
          const parsed = JSON.parse(text);
          if (parsed?.redirectTo) redirectTo = sanitizeRedirectTarget(parsed.redirectTo, cfg);
        }
      } catch { /* optional body */ }

      const now = Date.now();
      const state = randomBase64Url(24);
      const codeVerifier = randomBase64Url(48);
      const codeChallenge = await sha256Base64Url(codeVerifier);
      await db.prepare('DELETE FROM drive_oauth_states WHERE expires_at < ?').bind(now).run();
      await db.prepare(
        'INSERT INTO drive_oauth_states (state, user_id, code_verifier, redirect_to, expires_at) VALUES (?, ?, ?, ?, ?)',
      ).bind(state, s.user.id, codeVerifier, redirectTo, now + OAUTH_STATE_TTL_MS).run();

      const authParams = new URLSearchParams({
        client_id: dcfg.clientId,
        redirect_uri: dcfg.redirectUri,
        response_type: 'code',
        scope: DRIVE_SCOPE,
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'false',
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      return json(200, {
        authUrl: `${GOOGLE_AUTH_URL}?${authParams.toString()}`,
        redirectUri: dcfg.redirectUri,
        scope: DRIVE_SCOPE,
      });
    }, request, params),

    'GET /api/progress-photos/drive/callback': (request, params) => route(async req => {
      const url = new URL(req.url);
      const state = url.searchParams.get('state') || '';
      const code = url.searchParams.get('code') || '';
      const oauthErr = url.searchParams.get('error') || '';
      const now = Date.now();
      const stateRow = state
        ? await db.prepare('DELETE FROM drive_oauth_states WHERE state = ? RETURNING *').bind(state).first()
        : null;
      if (!stateRow || Number(stateRow.expires_at) < now) {
        throw new DriveError(400, 'invalid-oauth-state', 'Google Drive authorization state expired or mismatched.');
      }
      const userRow = await db.prepare('SELECT * FROM users WHERE id = ?').bind(stateRow.user_id).first();
      const user = userRowToObj(userRow);
      if (!user) {
        throw new DriveError(401, 'invalid-oauth-user', 'Account for this Google Drive authorization was not found.');
      }
      if (user.disabled) {
        throw new DriveError(403, 'disabled', 'this account has been disabled');
      }
      const resolvedRedirect = sanitizeRedirectTarget(stateRow.redirect_to, cfg);
      const targetUrl = new URL(resolvedRedirect.startsWith('/') ? cfg.origin + resolvedRedirect : resolvedRedirect);
      if (oauthErr || !code) {
        targetUrl.searchParams.set('drive', 'error');
        targetUrl.searchParams.set('reason', oauthErr || 'missing-code');
        return Response.redirect(targetUrl.toString(), 302);
      }

      const dcfg = driveConfig(env, cfg);
      if (!dcfg.configured) {
        throw new DriveError(503, 'drive-not-configured', 'Google Drive OAuth is not configured.');
      }
      const tokenRes = await googleFetchWithRetry(fetchImpl, GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: dcfg.clientId,
          client_secret: dcfg.clientSecret,
          redirect_uri: dcfg.redirectUri,
          code_verifier: stateRow.code_verifier,
          grant_type: 'authorization_code',
        }).toString(),
      });
      const tokenBody = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenBody.access_token) {
        throw new DriveError(400, 'oauth-exchange-failed', 'Could not complete Google Drive authorization exchange.');
      }

      const existing = await db.prepare('SELECT sealed_refresh_token, root_folder_id FROM drive_connections WHERE user_id = ?')
        .bind(user.id).first();
      let refreshToken = tokenBody.refresh_token || '';
      if (!refreshToken && existing?.sealed_refresh_token) {
        refreshToken = await openSealedText(await deriveSealKey(secret), existing.sealed_refresh_token, aadForUser(user.id)) || '';
      }
      if (!refreshToken) {
        throw new DriveError(400, 'missing-refresh-token', 'Google did not issue a refresh token; please reconnect with consent.');
      }

      let googleEmail = null;
      let googleSub = null;
      const aboutRes = await googleFetchWithRetry(fetchImpl, `${DRIVE_API}/about?fields=user(emailAddress,permissionId)`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${tokenBody.access_token}` },
      });
      if (aboutRes.ok) {
        const about = await aboutRes.json().catch(() => ({}));
        googleEmail = about?.user?.emailAddress || null;
        googleSub = about?.user?.permissionId || null;
      }

      const expiresIn = Math.max(60, Number(tokenBody.expires_in || 3600));
      const sealed = await sealConnectionTokens(secret, user.id, {
        refreshToken,
        accessToken: tokenBody.access_token,
      });
      await db.prepare(
        'INSERT INTO drive_connections (user_id, google_sub, google_email, sealed_refresh_token, access_token_sealed, access_expires_at, scope, root_folder_id, status, last_error, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?) ' +
        'ON CONFLICT(user_id) DO UPDATE SET google_sub = excluded.google_sub, google_email = excluded.google_email, sealed_refresh_token = excluded.sealed_refresh_token, access_token_sealed = excluded.access_token_sealed, access_expires_at = excluded.access_expires_at, scope = excluded.scope, status = excluded.status, last_error = NULL, updated_at = excluded.updated_at',
      ).bind(
        user.id, googleSub, googleEmail, sealed.sealedRefresh, sealed.sealedAccess,
        now + expiresIn * 1000, DRIVE_SCOPE, existing?.root_folder_id || null, 'connected', now, now,
      ).run();

      await audit(db, req, cfg, 'drive.connected', { user });
      targetUrl.searchParams.set('drive', 'connected');
      return Response.redirect(targetUrl.toString(), 302);
    }, request, params),

    'POST /api/progress-photos/drive/disconnect': (request, params) => route(async req => {
      const s = await sessionOf(req, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      await disconnectUserDrive(db, env, secret, cfg, s.user.id, fetchImpl);
      await audit(db, req, cfg, 'drive.disconnected', { user: s.user });
      return json(200, { ok: true });
    }, request, params),

    'GET /api/progress-photos': (request, params) => route(async req => {
      const s = await sessionOf(req, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const u = new URL(req.url);
      const cat = u.searchParams.get('category') || '';
      const from = u.searchParams.get('from') || '';
      const to = u.searchParams.get('to') || '';
      const clauses = ['user_id = ?'];
      const binds = [s.user.id];
      if (VALID_CATEGORIES.has(cat)) {
        clauses.push('category = ?');
        binds.push(cat);
      }
      if (ISO_DATE_RE.test(from)) {
        clauses.push('capture_date >= ?');
        binds.push(from);
      }
      if (ISO_DATE_RE.test(to)) {
        clauses.push('capture_date <= ?');
        binds.push(to);
      }
      const { results } = await db.prepare(
        `SELECT * FROM progress_photos WHERE ${clauses.join(' AND ')} ORDER BY capture_date DESC, captured_at DESC`,
      ).bind(...binds).all();
      return json(200, { photos: (results || []).map(rowToClientPhoto) });
    }, request, params),

    'POST /api/progress-photos': (request, params) => route(async req => {
      const s = await sessionOf(req, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const wait = await windowTake(db, `progress-up:${s.user.id}`, 120, 3600_000);
      if (wait) return json(429, { error: 'too many uploads, try again later', retryAfter: wait }, { 'Retry-After': String(wait) });

      const declaredMime = String(req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!ALLOWED_IMAGE_MIMES.has(declaredMime)) {
        throw new DriveError(415, 'invalid-media-type', 'Progress photos must be JPEG, PNG, or WebP.');
      }
      const category = String(req.headers.get('x-capture-category') || '').trim().toLowerCase();
      if (!VALID_CATEGORIES.has(category)) {
        throw new DriveError(400, 'invalid-category', 'category must be front, side, or back');
      }
      const now = Date.now();
      const captureDate = String(req.headers.get('x-capture-date') || new Date(now).toISOString().slice(0, 10)).trim();
      if (!ISO_DATE_RE.test(captureDate)) {
        throw new DriveError(400, 'invalid-capture-date', 'capture date must be YYYY-MM-DD');
      }
      const capturedAtRaw = Number(req.headers.get('x-captured-at') || now);
      const capturedAt = Number.isFinite(capturedAtRaw) && capturedAtRaw > 0 ? Math.trunc(capturedAtRaw) : now;
      const idempotencyKey = String(req.headers.get('x-idempotency-key') || randomBase64Url(18)).trim();
      if (!IDEM_RE.test(idempotencyKey)) {
        throw new DriveError(400, 'invalid-idempotency-key', 'invalid idempotency key');
      }
      const widthRaw = Number(req.headers.get('x-photo-width'));
      const heightRaw = Number(req.headers.get('x-photo-height'));
      const width = Number.isFinite(widthRaw) && widthRaw > 0 && widthRaw <= 12000 ? Math.trunc(widthRaw) : null;
      const height = Number.isFinite(heightRaw) && heightRaw > 0 && heightRaw <= 12000 ? Math.trunc(heightRaw) : null;
      let note = '';
      const rawNote = req.headers.get('x-photo-note');
      if (rawNote) {
        try { note = decodeURIComponent(rawNote).trim().slice(0, 200); } catch { note = String(rawNote).trim().slice(0, 200); }
      }

      const cl = Number(req.headers.get('content-length'));
      if (Number.isFinite(cl) && cl > PROGRESS_MAX_BYTES) {
        throw new DriveError(413, 'photo-too-large', 'Progress photo exceeds 15 MiB limit.');
      }

      const existing = await db.prepare('SELECT * FROM progress_photos WHERE user_id = ? AND idempotency_key = ?')
        .bind(s.user.id, idempotencyKey).first();
      if (existing?.status === 'uploaded' && existing.drive_file_id) {
        return json(200, { ok: true, idempotent: true, photo: rowToClientPhoto(existing) });
      }

      const bytes = await readBoundedBytes(req.body, PROGRESS_MAX_BYTES);
      if (!bytes.byteLength) throw new DriveError(400, 'empty-photo', 'No image bytes received.');
      const sniffed = sniffMediaBytes(bytes);
      if (!sniffed || !ALLOWED_IMAGE_MIMES.has(sniffed.mime)) {
        throw new DriveError(415, 'invalid-image-bytes', 'Uploaded file failed magic-byte image validation.');
      }

      const photoId = existing?.id || `pp_${randomBase64Url(12)}`;
      const { token, conn } = await getValidAccessToken(db, env, secret, cfg, s.user.id, fetchImpl);
      const { folderId, folderPath } = await ensureUserDateFolder(db, token, conn, s.user.id, captureDate, fetchImpl);

      await db.prepare(
        'INSERT INTO progress_photos (id, user_id, idempotency_key, drive_file_id, drive_folder_id, folder_path, capture_date, captured_at, category, size, mime, width, height, note, status, created_at, updated_at) ' +
        'VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(user_id, idempotency_key) DO UPDATE SET drive_folder_id = excluded.drive_folder_id, folder_path = excluded.folder_path, size = excluded.size, mime = excluded.mime, width = excluded.width, height = excluded.height, note = excluded.note, status = ?, updated_at = ?',
      ).bind(
        photoId, s.user.id, idempotencyKey, folderId, folderPath, captureDate, capturedAt, category,
        bytes.byteLength, sniffed.mime, width, height, note, 'pending_upload', now, now, 'pending_upload', now,
      ).run();

      // Consistency recovery: detect already-uploaded Drive object for this idempotency key before uploading again.
      let driveFile = await findExistingDriveFileByIdem(token, s.user.id, idempotencyKey, fetchImpl);
      if (!driveFile) {
        const filename = `${captureDate}_${category}_${photoId}.${sniffed.ext}`;
        driveFile = await resumableUploadToDrive(token, {
          name: filename,
          folderId,
          mime: sniffed.mime,
          bytes,
          userId: s.user.id,
          idempotencyKey,
          category,
          captureDate,
        }, fetchImpl);
      }

      try {
        await db.prepare(
          'UPDATE progress_photos SET drive_file_id = ?, drive_folder_id = ?, folder_path = ?, status = ?, updated_at = ? WHERE id = ? AND user_id = ?',
        ).bind(driveFile.id, folderId, folderPath, 'uploaded', Date.now(), photoId, s.user.id).run();
      } catch (err) {
        // Leave recoverable pending state tied to driveFile.id if transient D1 error allows fallback mark.
        await db.prepare(
          'UPDATE progress_photos SET drive_file_id = ?, status = ?, updated_at = ? WHERE id = ? AND user_id = ?',
        ).bind(driveFile.id, 'pending_metadata', Date.now(), photoId, s.user.id).run().catch(() => {});
        throw err;
      }

      const saved = await db.prepare('SELECT * FROM progress_photos WHERE id = ? AND user_id = ?').bind(photoId, s.user.id).first();
      if (!saved || saved.status !== 'uploaded' || !saved.drive_file_id) {
        throw new DriveError(500, 'metadata-verification-failed', 'Could not verify persisted photo metadata.');
      }
      return json(201, { ok: true, photo: rowToClientPhoto(saved) });
    }, request, params),

    'GET /api/progress-photos/{id}/content': (request, params) => route(async (req, p) => {
      const s = await sessionOf(req, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const id = String(p.photoId || '');
      if (!PHOTO_ID_RE.test(id)) return json(400, { error: 'invalid photo id' });
      const row = await db.prepare('SELECT * FROM progress_photos WHERE id = ? AND user_id = ?').bind(id, s.user.id).first();
      if (!row || !row.drive_file_id) return json(404, { error: 'progress photo not found', code: 'not-found' });

      const { res } = await authedDriveFetch(db, env, secret, cfg, s.user.id, fetchImpl, token => ({
        url: `${DRIVE_API}/files/${encodeURIComponent(row.drive_file_id)}?alt=media`,
        init: { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
      }));
      if (res.status === 404) return json(404, { error: 'photo missing from Google Drive', code: 'drive-file-missing' });
      if (!res.ok) throw mapDriveApiFailure(res.status, await parseGoogleError(res));

      const ext = row.mime === 'image/png' ? 'png' : row.mime === 'image/webp' ? 'webp' : 'jpg';
      return new Response(res.body, {
        status: 200,
        headers: {
          'Content-Type': row.mime || 'image/jpeg',
          'Cache-Control': 'private, no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
          Expires: '0',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Content-Disposition': `inline; filename="${row.capture_date}-${row.category}.${ext}"`,
          'X-Robots-Tag': 'noindex',
        },
      });
    }, request, params),

    'DELETE /api/progress-photos/{id}': (request, params) => route(async (req, p) => {
      const s = await sessionOf(req, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const id = String(p.photoId || '');
      if (!PHOTO_ID_RE.test(id)) return json(400, { error: 'invalid photo id' });
      const row = await db.prepare('SELECT * FROM progress_photos WHERE id = ? AND user_id = ?').bind(id, s.user.id).first();
      if (!row) return json(404, { error: 'progress photo not found', code: 'not-found' });

      if (row.drive_file_id) {
        const { res } = await authedDriveFetch(db, env, secret, cfg, s.user.id, fetchImpl, token => ({
          url: `${DRIVE_API}/files/${encodeURIComponent(row.drive_file_id)}`,
          init: { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
        }));
        if (!res.ok && res.status !== 404) {
          throw mapDriveApiFailure(res.status, await parseGoogleError(res));
        }
      }

      await db.prepare('DELETE FROM progress_photos WHERE id = ? AND user_id = ?').bind(id, s.user.id).run();
      return json(200, { ok: true, id });
    }, request, params),

    'POST /api/progress-photos/reconcile': (request, params) => route(async req => {
      const s = await sessionOf(req, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const { results } = await db.prepare(
        "SELECT * FROM progress_photos WHERE user_id = ? AND status IN ('pending_upload', 'pending_metadata')",
      ).bind(s.user.id).all();
      if (!results?.length) return json(200, { reconciled: 0, cleaned: 0 });

      const { token } = await getValidAccessToken(db, env, secret, cfg, s.user.id, fetchImpl);
      let reconciled = 0;
      let cleaned = 0;
      const now = Date.now();
      for (const row of results) {
        const found = await findExistingDriveFileByIdem(token, s.user.id, row.idempotency_key, fetchImpl);
        if (found?.id) {
          await db.prepare('UPDATE progress_photos SET drive_file_id = ?, status = ?, updated_at = ? WHERE id = ?')
            .bind(found.id, 'uploaded', now, row.id).run();
          reconciled++;
        } else if (now - Number(row.updated_at || 0) > 15 * 60_000) {
          await db.prepare('DELETE FROM progress_photos WHERE id = ? AND user_id = ?').bind(row.id, s.user.id).run();
          cleaned++;
        }
      }
      return json(200, { reconciled, cleaned });
    }, request, params),
  };
}
