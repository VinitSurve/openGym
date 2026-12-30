// Session verification, cookie creation, admin/owner resolution, and account deletion on D1.
import { hmacSign, hmacVerify } from './crypto.js';
import { cookieToken, json } from './http.js';
import { disconnectUserDrive } from './drive.js';

export const userRowToObj = row => {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    nameKey: row.name_key,
    email: row.email || null,
    pw: row.pw_hash ? { h: row.pw_hash, set: row.pw_set_at } : null,
    pwReset: row.pw_reset_json ? JSON.parse(row.pw_reset_json) : null,
    sv: Number(row.sv) || 0,
    admin: !!row.is_admin,
    adminFrom: row.admin_from || null,
    owner: !!row.is_owner,
    disabled: !!row.disabled,
    invitedBy: row.invited_by || null,
    oidc: row.oidc_iss && row.oidc_sub ? {
      iss: row.oidc_iss,
      sub: row.oidc_sub,
      ...(row.oidc_email ? { email: row.oidc_email } : {}),
      ...(row.oidc_linked ? { linked: row.oidc_linked } : {}),
    } : null,
    lastPull: row.last_pull || null,
    lastReminder: row.last_reminder || null,
    lastNudge: row.last_nudge || null,
    lastCheckin: row.last_checkin || null,
    wrappedPush: row.wrapped_push || null,
    created: row.created_at,
  };
};

export const isAdmin = (user, cfg) => !!user && (user.admin === true || cfg.adminUids.includes(user.id));

export async function ownerId(db, cfg) {
  const flagged = await db.prepare('SELECT id, is_admin FROM users WHERE is_owner = 1').first();
  if (flagged && (flagged.is_admin || cfg.adminUids.includes(flagged.id))) return flagged.id;
  for (const id of cfg.adminUids) {
    const u = await db.prepare('SELECT id FROM users WHERE id = ?').bind(id).first();
    if (u) return u.id;
  }
  const oldest = await db.prepare('SELECT id FROM users WHERE is_admin = 1 ORDER BY created_at ASC LIMIT 1').first();
  return oldest?.id || null;
}

export async function isOwner(user, db, cfg) {
  if (!user || !isAdmin(user, cfg)) return false;
  return user.id === (await ownerId(db, cfg));
}

export function oidcWayIn(user, cfg) {
  return !!(cfg.oidc.enabled && user?.oidc && String(user.oidc.iss || '').replace(/\/+$/, '') === cfg.oidc.issuer);
}

export function publicUser(user, cfg, ownerFlag = false) {
  return {
    id: user.id,
    name: user.name,
    admin: isAdmin(user, cfg),
    ...(ownerFlag ? { owner: true } : {}),
    ...(oidcWayIn(user, cfg) ? { oidc: true } : {}),
  };
}

export async function makeSession(user, secret, cfg, kind = 'b', at = null) {
  const exp = Date.now() + cfg.sessionDays * 86400000;
  const payload = `${user.id}:${exp}:${user.sv || 0}:${kind}${at ? ':' + Math.floor(at).toString(36) : ''}`;
  return hmacSign(secret, payload);
}

export async function sessionUser(tok, db, secret) {
  if (!tok) return null;
  const payload = await hmacVerify(secret, tok);
  if (!payload) return null;
  const [uid, exp, ver, kind, at] = payload.split(':');
  if (!uid || +exp < Date.now()) return null;
  const row = await db.prepare('SELECT * FROM users WHERE id = ?').bind(uid).first();
  const user = userRowToObj(row);
  if (!user || user.disabled) return null;
  const claimed = ver === undefined ? 0 : Number(ver);
  if (!Number.isInteger(claimed) || claimed !== (user.sv || 0)) return null;
  return { user, exp: +exp, kind: kind || null, at: at ? parseInt(at, 36) || null : null };
}

export async function sessionOf(request, db, secret, cfg) {
  const auth = request.headers.get('authorization') || '';
  const cookie = cookieToken(request, cfg);
  const tok = cookie || (auth.startsWith('Bearer ') ? auth.slice(7).trim() : null);
  const s = await sessionUser(tok, db, secret);
  return s ? { ...s, bearer: !cookie } : null;
}

export async function bearerAuthenticates(request, db, secret, cfg) {
  const auth = request.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ') || cookieToken(request, cfg)) return false;
  return !!(await sessionUser(auth.slice(7).trim(), db, secret));
}

export async function sessionCookie(user, secret, cfg, at = null) {
  const secureAttr = cfg.secure ? ' Secure;' : '';
  const primary = cfg.secure ? '__Host-gymsid' : 'gymsid';
  const legacy = 'gymsid';
  const val = await makeSession(user, secret, cfg, 'c', at);
  const fresh = `${primary}=${val}; Path=/; Max-Age=${cfg.sessionDays * 86400}; HttpOnly;${secureAttr} SameSite=${cfg.sameSite}`;
  if (primary === legacy) return [fresh];
  return [fresh, `${legacy}=; Path=/; Max-Age=0; HttpOnly;${secureAttr} SameSite=${cfg.sameSite}`];
}

export function clearCookie(cfg) {
  const secureAttr = cfg.secure ? ' Secure;' : '';
  const primary = cfg.secure ? '__Host-gymsid' : 'gymsid';
  const legacy = 'gymsid';
  const expire = name => `${name}=; Path=/; Max-Age=0; HttpOnly;${secureAttr} SameSite=${cfg.sameSite}`;
  return primary === legacy ? [expire(legacy)] : [expire(primary), expire(legacy)];
}

export async function requireAdmin(request, db, secret, cfg, auditFn) {
  const s = await sessionOf(request, db, secret, cfg);
  if (!s) return { error: json(401, { error: 'not signed in' }) };
  if (!isAdmin(s.user, cfg)) {
    await auditFn(db, request, cfg, 'admin.denied', { ok: false, user: s.user });
    return { error: json(403, { error: 'forbidden' }) };
  }
  return { user: s.user, session: s };
}

export async function requireOwner(request, db, secret, cfg, auditFn) {
  const r = await requireAdmin(request, db, secret, cfg, auditFn);
  if (r.error) return r;
  if (!(await isOwner(r.user, db, cfg))) {
    await auditFn(db, request, cfg, 'admin.denied', { ok: false, user: r.user });
    return { error: json(403, { error: 'only the owner can do this' }) };
  }
  return r;
}

export async function removeAccount(db, kv, uid, { env = null, secret = '', cfg = null, fetchImpl = fetch } = {}) {
  // Revoke Google Drive OAuth grant (best-effort) and wipe Drive tokens before cascading user deletion.
  if (secret) {
    try {
      await disconnectUserDrive(db, env, secret, cfg, uid, fetchImpl);
    } catch {
      await db.prepare('DELETE FROM drive_connections WHERE user_id = ?').bind(uid).run().catch(() => {});
    }
  } else {
    await db.prepare('DELETE FROM drive_connections WHERE user_id = ?').bind(uid).run().catch(() => {});
  }
  // Fetch storage keys before cascading delete removes media_objects rows.
  const { results: mediaRows } = await db.prepare('SELECT kv_key FROM media_objects WHERE user_id = ?').bind(uid).all();
  // Anonymize trainer/lead references in other members' share logs.
  for (const col of ['actor_json', 'peer_json']) {
    const { results: logs } = await db.prepare(`SELECT id, ${col} AS j FROM share_log WHERE ${col} LIKE ?`).bind(`%"id":"${uid}"%`).all();
    for (const row of logs || []) {
      try {
        const obj = JSON.parse(row.j);
        if (obj?.id === uid && obj.kind !== 'self') {
          await db.prepare(`UPDATE share_log SET ${col} = ? WHERE id = ?`).bind(JSON.stringify({ kind: obj.kind, id: null, name: '' }), row.id).run();
        }
      } catch { /* ignore */ }
    }
  }
  await db.prepare('DELETE FROM users WHERE id = ?').bind(uid).run();
  if (kv && mediaRows?.length) {
    await Promise.all(mediaRows.map(r => kv.delete(r.kv_key).catch(() => {})));
  }
}
