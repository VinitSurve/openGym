// Passkey (WebAuthn), password, device-link, recovery, pairing, and account management routes on D1.
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server';
import {
  MAX_PASSKEYS, passkeyName, transportsOf,
} from '../../api/passkeys-store.js';
import { verifyError, isMisconfigured } from '../../api/verify-error.js';
import {
  MIN_LENGTH, MAX_LENGTH, passwordProblem, passwordLength, nameKey,
  normalizeEmail, maskEmail, hashPassword, verifyPassword, needsRehash,
  makeCode12, makeCode8, cleanCodeText, hashResetCode, resetCodeMatches, RESET_TTL_MS,
  randomBase64Url, sha256Hex, fromBase64Url, toBase64Url, sameHexDigest,
} from './crypto.js';
import { json, readBody, text, limitAddress } from './http.js';
import { windowTake, backoffRetryAfter, backoffFail, backoffAttempt, backoffClear } from './rate-limit.js';
import { audit, auditFail } from './audit.js';
import {
  userRowToObj, isAdmin, isOwner, oidcWayIn, publicUser, makeSession,
  sessionOf, sessionCookie, clearCookie, removeAccount,
} from './session.js';
import { PROOF_WINDOW_MS } from '../../api/oidc/routes.js';

const enc = new TextEncoder();
const DEVICE_LINK_TTL_MS = 10 * 60 * 1000;
export const RECOVERY_TTL_MS = 24 * 3600 * 1000;
const PAIR_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

const POLICY_ERRORS = {
  'too-short': `the password needs at least ${MIN_LENGTH} characters`,
  'too-long': `the password can have at most ${MAX_LENGTH} characters`,
  'too-common': 'this password is too easy to guess',
};
const EMAIL_ERRORS = {
  invalid: { error: 'that is not an e-mail address', code: 'email-invalid' },
  taken: { error: 'another profile already uses this e-mail address', code: 'email-taken' },
};
const WRONG = { error: 'wrong name or password', code: 'bad-credentials' };
const LIMIT = { error: `a profile can have at most ${MAX_PASSKEYS} passkeys`, code: 'passkey-limit' };
const LINK_INVALID = { error: 'that code is wrong, used or expired', code: 'link-invalid' };

const verifyAnswer = (e, cfg) => ({
  error: verifyError(e, { rpId: cfg.rpId, origin: cfg.origin }),
  ...(isMisconfigured(e) ? { code: 'origin-mismatch', expected: cfg.origin } : {}),
});

function rpIdForRequest(request, cfg) {
  const origin = String(request?.headers?.get('origin') || '').trim().replace(/\/+$/, '');
  if (origin && cfg?.allowedOriginSet?.has(origin)) {
    try { return new URL(origin).hostname; } catch { /* ignore */ }
  }
  return cfg.rpId;
}

const tooMany = secs => json(429, { error: 'too many attempts, try again later', code: 'locked', retryAfter: secs }, { 'Retry-After': String(secs) });

const hashLinkCode = code => sha256Hex('opengym-link:' + cleanCodeText(code));

async function putChallenge(db, data) {
  const now = Date.now();
  await db.prepare('DELETE FROM auth_challenges WHERE expires_at < ?').bind(now).run();
  const cid = randomBase64Url(16);
  await db.prepare(
    'INSERT INTO auth_challenges (cid, kind, challenge, user_id, name, invite_code, sv, proof, link_hash, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(
    cid,
    data.kind,
    data.challenge,
    data.uid || null,
    data.name || null,
    data.code || null,
    data.sv ?? null,
    data.proof || null,
    data.lh || null,
    now + CHALLENGE_TTL_MS
  ).run();
  return cid;
}

async function takeChallenge(db, cid) {
  if (typeof cid !== 'string' || !cid) return null;
  const row = await db.prepare('SELECT * FROM auth_challenges WHERE cid = ?').bind(cid).first();
  if (!row) return null;
  await db.prepare('DELETE FROM auth_challenges WHERE cid = ?').bind(cid).run();
  if (row.expires_at < Date.now()) return null;
  return {
    cid: row.cid,
    kind: row.kind,
    challenge: row.challenge,
    uid: row.user_id,
    name: row.name,
    code: row.invite_code,
    sv: row.sv,
    proof: row.proof,
    lh: row.link_hash,
  };
}

export async function passkeyCount(db, uid) {
  const r = await db.prepare('SELECT COUNT(*) AS c FROM passkeys WHERE user_id = ?').bind(uid).first();
  return Number(r?.c || 0);
}

export async function listPasskeysD1(db, uid) {
  const { results } = await db.prepare('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at ASC').bind(uid).all();
  return (results || []).map(c => ({
    id: c.id,
    name: c.name || null,
    created: c.created_at || null,
    lastUsed: c.last_used || null,
    transports: transportsOf(JSON.parse(c.transports_json || '[]')),
  }));
}

export const hasPassword = u => !!(u && u.pw && typeof u.pw.h === 'string');
export const passwordWayIn = (u, cfg) => cfg.passwordLogin && hasPassword(u);
export const otherWaysIn = (u, cfg) => (passwordWayIn(u, cfg) ? 1 : 0) + (oidcWayIn(u, cfg) ? 1 : 0);

async function nameTaken(db, name, exceptId = null) {
  const k = nameKey(name);
  const now = Date.now();
  const { results } = await db.prepare('SELECT id, name_key, email, pw_hash, pw_reset_json FROM users WHERE name_key = ? OR email = ?').bind(k, k).all();
  for (const r of results || []) {
    if (r.id === exceptId) continue;
    if (r.email === k) return true;
    const reset = r.pw_reset_json ? JSON.parse(r.pw_reset_json) : null;
    const holds = !!r.pw_hash || !!(reset && reset.exp > now);
    if (holds && r.name_key === k) return true;
  }
  return false;
}

async function emailTaken(db, email, exceptId = null) {
  return nameTaken(db, email, exceptId);
}

async function loginTarget(db, body) {
  const onlyEmail = body.identifier === undefined && body.name === undefined;
  const k = nameKey(text(body.identifier ?? body.name ?? body.email).slice(0, 300));
  if (!k) return null;
  const resolve = async () => {
    if (k.includes('@')) {
      const r = await db.prepare('SELECT * FROM users WHERE email = ? AND pw_hash IS NOT NULL').bind(k).first();
      if (r) return userRowToObj(r);
    }
    if (onlyEmail) return null;
    const r = await db.prepare('SELECT * FROM users WHERE name_key = ? AND pw_hash IS NOT NULL LIMIT 1').bind(k).first();
    return userRowToObj(r);
  };
  const user = await resolve();
  return { k, user, resolve, email: k.includes('@'), key: user ? 'acct:' + user.id : 'id:' + k };
}

async function passwordAttempt(db, request, cfg, acctKey) {
  const addr = 'addr:password|' + limitAddress(request);
  const acct = 'acct:' + acctKey;
  const wait = (await backoffRetryAfter(db, acct)) || (await backoffRetryAfter(db, addr));
  if (wait) return { blocked: tooMany(wait) };
  const byName = await backoffAttempt(db, acct, { free: 5, baseMs: 60000, maxMs: 3600000, forgetMs: 86400000 });
  const byAddr = await backoffAttempt(db, addr, { free: 20, baseMs: 30000, maxMs: 15 * 60000, forgetMs: 3600000 });
  const settle = async () => { await byName.undo(); await byAddr.undo(); };
  return {
    async verify(pw, stored) {
      try { return passwordLength(pw) <= MAX_LENGTH && (await verifyPassword(pw, stored)); }
      catch (e) { await settle(); throw e; }
    },
    async failed(user, msg, unknown = 'unknown-name', { ev = 'auth.password.fail', act } = {}) {
      await audit(db, request, cfg, ev, user ? { ok: false, user, msg, act } : { ok: false, msg: unknown, act });
      if (byName.lock) await audit(db, request, cfg, 'auth.password.locked', user ? { ok: false, user } : { ok: false, msg: unknown });
      if (byAddr.lock) await audit(db, request, cfg, 'auth.throttled', { ok: false, msg: 'password' });
    },
    async ok() {
      await backoffClear(db, acct);
      await byAddr.undo();
    },
    void: settle,
  };
}

async function passkeyStepUp(db, cfg, user, body) {
  const c = await takeChallenge(db, body.cid);
  if (c?.kind !== 'login') return false;
  const cred = await db.prepare('SELECT * FROM passkeys WHERE id = ? AND user_id = ?').bind(text(body.credential?.id), user.id).first();
  if (!cred) return false;
  try {
    const v = await verifyAuthenticationResponse({
      response: body.credential,
      expectedChallenge: c.challenge,
      expectedOrigin: cfg.allowedOrigins || cfg.origin,
      expectedRPID: cfg.allowedRpIds || cfg.rpId,
      requireUserVerification: false,
      credential: {
        id: cred.id,
        publicKey: fromBase64Url(cred.public_key),
        counter: cred.counter,
        transports: JSON.parse(cred.transports_json || '[]'),
      },
    });
    if (!v.verified) return false;
    await db.prepare('UPDATE passkeys SET counter = ?, last_used = ? WHERE id = ?')
      .bind(v.authenticationInfo.newCounter, new Date().toISOString(), cred.id).run();
    return true;
  } catch {
    return false;
  }
}

export async function proveOwner(db, request, cfg, session, body, act) {
  const user = session.user;
  if (body.provider === true && cfg.oidc.enabled) {
    if (user.oidc && session.at && Date.now() - session.at <= PROOF_WINDOW_MS) return { proof: 'provider' };
    return { error: json(403, { error: 'sign in with your provider again first', code: 'reauth-required' }) };
  }
  if (body.credential) {
    if (await passkeyStepUp(db, cfg, user, body)) return { proof: 'passkey' };
    await audit(db, request, cfg, 'auth.proof.fail', { ok: false, user, msg: 'step-up-failed', act });
    return { error: json(403, { error: 'the passkey could not be verified', code: 'passkey' }) };
  }
  if (!passwordWayIn(user, cfg)) {
    return { error: json(403, { error: 'confirm with your passkey first', code: 'passkey-required' }) };
  }
  const current = typeof body.current === 'string' ? body.current : '';
  const wrongCurrent = () => ({ error: json(403, { error: 'your current password is not right', code: 'current-wrong' }) });
  if (!current) return { error: json(403, { error: 'enter your current password', code: 'current-required' }) };

  const check = await passwordAttempt(db, request, cfg, 'acct:' + user.id);
  if (check.blocked) return { error: check.blocked };
  const recHash = user.pw.h;
  if (!(await check.verify(current, recHash))) {
    await check.failed(user, 'bad-current', undefined, { ev: 'auth.proof.fail', act });
    return wrongCurrent();
  }
  const freshRow = await db.prepare('SELECT pw_hash FROM users WHERE id = ?').bind(user.id).first();
  if (!freshRow || freshRow.pw_hash !== recHash) {
    await check.void();
    return wrongCurrent();
  }
  await check.ok();
  return { proof: 'password' };
}

async function claimFirstAdmin(db, request, cfg, user) {
  if (!cfg.firstUserAdmin) return;
  const countRow = await db.prepare('SELECT COUNT(*) AS c FROM users').first();
  if (Number(countRow?.c || 0) !== 0) return;
  user.admin = true;
  user.owner = true;
  await audit(db, request, cfg, 'admin.first-user', { user });
}

export async function issueRecovery(db, request, cfg, target, by) {
  const newSv = (target.sv || 0) + 1;
  const code = makeCode12();
  const h = await hashLinkCode(code);
  const now = Date.now();
  const exp = now + RECOVERY_TTL_MS;
  await db.batch([
    db.prepare('UPDATE users SET sv = ? WHERE id = ?').bind(newSv, target.id),
    db.prepare('DELETE FROM pairings WHERE user_id = ?').bind(target.id),
    db.prepare('DELETE FROM device_links WHERE user_id = ?').bind(target.id),
    db.prepare('DELETE FROM presence WHERE user_id = ?').bind(target.id),
    db.prepare('INSERT INTO device_links (hash, user_id, kind, by_uid, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(h, target.id, 'recovery', by ? by.id : 'server', exp, now),
  ]);
  await audit(db, request, cfg, by ? 'admin.recovery.create' : 'server.recovery.create', {
    ...(by ? { user: by } : {}),
    target,
    msg: by ? null : 'recover',
  });
  return { code, link: { h, userId: target.id, exp, created: now, kind: 'recovery', by: by ? by.id : 'server' } };
}

async function findDeviceLink(db, code, now = Date.now()) {
  await db.prepare('DELETE FROM device_links WHERE expires_at <= ?').bind(now).run();
  if (cleanCodeText(code).length !== 12) return null;
  const h = await hashLinkCode(code);
  const row = await db.prepare('SELECT * FROM device_links WHERE hash = ?').bind(h).first();
  if (!row || row.expires_at <= now) return null;
  return row;
}

async function moreOptions(db, cfg, user, request = null) {
  const { results } = await db.prepare('SELECT id, transports_json FROM passkeys WHERE user_id = ?').bind(user.id).all();
  return generateRegistrationOptions({
    rpName: cfg.rpName,
    rpID: rpIdForRequest(request, cfg),
    userID: enc.encode(user.id),
    userName: user.name,
    userDisplayName: user.name,
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    excludeCredentials: (results || []).map(c => ({ id: c.id, transports: JSON.parse(c.transports_json || '[]') })),
  });
}

async function newPasskey(db, request, cfg, c, body, ev, user) {
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: body.credential,
      expectedChallenge: c.challenge,
      expectedOrigin: cfg.allowedOrigins || cfg.origin,
      expectedRPID: cfg.allowedRpIds || cfg.rpId,
      requireUserVerification: false,
    });
  } catch (e) {
    await audit(db, request, cfg, ev, { ok: false, user, msg: 'verify-error' });
    return { error: json(400, verifyAnswer(e, cfg)) };
  }
  if (!verification.verified) {
    await audit(db, request, cfg, ev, { ok: false, user, msg: 'not-verified' });
    return { error: json(400, { error: 'not verified' }) };
  }
  const { credential } = verification.registrationInfo;
  return {
    cred: {
      id: credential.id,
      publicKey: toBase64Url(credential.publicKey),
      counter: credential.counter || 0,
      transports: transportsOf(body.credential?.response?.transports),
      name: passkeyName(body.name) || null,
    },
  };
}

async function passkeyState(db, cfg, user) {
  const passkeys = await listPasskeysD1(db, user.id);
  return {
    passkeys,
    password: passwordWayIn(user, cfg),
    lastWayIn: passkeys.length + otherWaysIn(user, cfg) <= 1,
  };
}

async function lastAdminLeaving(db, cfg, u) {
  if (!isAdmin(u, cfg)) return false;
  const total = await db.prepare('SELECT COUNT(*) AS c FROM users').first();
  if (Number(total?.c || 0) <= 1) return false;
  const { results } = await db.prepare('SELECT id, is_admin FROM users').all();
  const admins = (results || []).filter(r => r.is_admin || cfg.adminUids.includes(r.id));
  return admins.length <= 1;
}

export async function throttleCheck(db, request, key) {
  const THROTTLED = {
    'POST /api/login/password': 'password',
    'POST /api/login/password-reset': 'password',
    'POST /api/register/password': 'signup',
    'POST /api/account/password': 'password',
    'DELETE /api/account/password': null,
    'POST /api/account/email': 'email',
    'DELETE /api/account/email': null,
    'POST /api/device-link/options': 'link',
    'POST /api/device-link/verify': 'link',
    'POST /api/account/passkeys/options': null,
    'POST /api/account/device-link': null,
    'POST /api/pair/create': null,
    'POST /api/watch/redeem': 'watch',
    'POST /api/watch/pair': null,
    'DELETE /api/account/passkeys': null,
    'POST /api/account/delete': null,
  };
  if (!(key in THROTTLED)) return null;
  const addr = limitAddress(request);
  const kind = THROTTLED[key];
  const w1 = await windowTake(db, `burst:${addr}`, 60, 60000);
  if (w1) return tooMany(w1);
  if (kind) {
    const w2 = await backoffRetryAfter(db, `addr:${kind}|${addr}`);
    if (w2) return tooMany(w2);
  }
  return null;
}

async function strikeAddress(db, request, cfg, kind) {
  const addr = `addr:${kind}|` + limitAddress(request);
  const lock = await backoffFail(db, addr, { free: 20, baseMs: 30000, maxMs: 15 * 60000, forgetMs: 3600000 });
  if (lock) await audit(db, request, cfg, 'auth.throttled', { ok: false, msg: kind });
}

export function authRoutes({ db, kv, secret, cfg, env = null, fetchImpl = fetch }) {
  const oidcOnlyRefused = user => {
    if (!cfg.oidc.enabled || !cfg.oidc.only || (user && isAdmin(user, cfg))) return null;
    return json(403, { error: `sign in with ${cfg.oidc.label} instead`, code: 'oidc-only' });
  };
  const isCrossOriginAllowed = request => {
    const clean = String(request.headers.get('origin') || '').trim().replace(/\/+$/, '');
    const selfOrigin = String(cfg.origin || '').trim().replace(/\/+$/, '');
    return Boolean(clean && clean !== selfOrigin && cfg.allowedOriginSet?.has(clean));
  };
  // Issue an HttpOnly session cookie everywhere; additionally return a scoped Bearer session
  // token ('w' kind) ONLY to explicitly allowlisted cross-origin browser frontends (e.g. Vercel PWA -> Workers)
  // so Brave Shields / third-party cookie blocking never strands standalone PWAs in a 401 loop.
  const sessionResponse = async (request, user, ownerOverride = null) => {
    const ownerFlag = ownerOverride !== null ? ownerOverride : await isOwner(user, db, cfg);
    const cookies = await sessionCookie(user, secret, cfg);
    const token = isCrossOriginAllowed(request) ? await makeSession(user, secret, cfg, 'w') : null;
    return json(
      200,
      { user: publicUser(user, cfg, ownerFlag), ...(token ? { token } : {}) },
      { 'Set-Cookie': cookies },
    );
  };

  const r = {
    'GET /api/me': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const { user } = s;
      const crossOrigin = isCrossOriginAllowed(request);
      const renew = (s.bearer && s.kind !== 'c' && (s.exp - Date.now() < (cfg.sessionDays * 86400000) / 2 || (crossOrigin && s.kind !== 'w')))
        || (crossOrigin && !s.bearer);
      const renewKind = s.bearer && s.kind === 'b' && !crossOrigin ? 'b' : (crossOrigin ? 'w' : 'b');
      const ownerFlag = await isOwner(user, db, cfg);
      return json(200, {
        user: publicUser(user, cfg, ownerFlag),
        ...(renew ? { token: await makeSession(user, secret, cfg, renewKind) } : {}),
      });
    },

    'POST /api/register/options': async request => {
      const body = await readBody(request);
      const name = text(body.name).trim().slice(0, 40);
      if (!name) return json(400, { error: 'name required' });
      const code = text(body.code).trim().toUpperCase();
      if (cfg.inviteOnly) {
        const inv = await db.prepare('SELECT code FROM invites WHERE code = ? AND used_by IS NULL AND revoked = 0').bind(code).first();
        if (!inv) {
          await audit(db, request, cfg, 'auth.register.denied', { ok: false, name, msg: 'invite-rejected' });
          return json(403, { error: 'a valid invite code is required', code: 'invite' });
        }
      }
      const uid = randomBase64Url(12);
      const options = await generateRegistrationOptions({
        rpName: cfg.rpName,
        rpID: rpIdForRequest(request, cfg),
        userID: enc.encode(uid),
        userName: name,
        userDisplayName: name,
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
        excludeCredentials: [],
      });
      const cid = await putChallenge(db, { kind: 'register', challenge: options.challenge, name, uid, code });
      return json(200, { cid, options });
    },

    'POST /api/register/verify': async request => {
      const body = await readBody(request);
      const c = await takeChallenge(db, text(body.cid));
      if (!c || c.kind !== 'register' || !c.uid) {
        await auditFail(db, request, cfg, 'auth.register.fail', { ok: false, msg: 'challenge-expired' });
        return json(400, { error: 'challenge expired, try again', code: 'challenge-expired' });
      }
      let verification;
      try {
        verification = await verifyRegistrationResponse({
          response: body.credential,
          expectedChallenge: c.challenge,
          expectedOrigin: cfg.origin,
          expectedRPID: cfg.rpId,
          requireUserVerification: false,
        });
      } catch (e) {
        await auditFail(db, request, cfg, 'auth.register.fail', { ok: false, name: c.name, msg: 'verify-error' });
        return json(400, verifyAnswer(e, cfg));
      }
      if (!verification.verified) {
        await auditFail(db, request, cfg, 'auth.register.fail', { ok: false, name: c.name, msg: 'not-verified' });
        return json(400, { error: 'not verified' });
      }
      const { credential } = verification.registrationInfo;
      const existing = await db.prepare('SELECT id FROM passkeys WHERE id = ?').bind(credential.id).first();
      if (existing) {
        await audit(db, request, cfg, 'auth.register.fail', { ok: false, name: c.name, msg: 'credential-exists' });
        return json(409, { error: 'credential already registered' });
      }
      if (cfg.inviteOnly) {
        const inv = await db.prepare('SELECT code FROM invites WHERE code = ? AND used_by IS NULL AND revoked = 0').bind(c.code).first();
        if (!inv) {
          await audit(db, request, cfg, 'auth.register.fail', { ok: false, name: c.name, msg: 'invite-invalid' });
          return json(403, { error: 'invite code is no longer valid, ask for a new one', code: 'invite' });
        }
      }
      const created = new Date().toISOString();
      const user = { id: c.uid, name: c.name, nameKey: nameKey(c.name), admin: false, owner: false, created, sv: 0 };
      await claimFirstAdmin(db, request, cfg, user);
      const stmts = [
        db.prepare(
          'INSERT INTO users (id, name, name_key, sv, is_admin, is_owner, invited_by, created_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?)'
        ).bind(user.id, user.name, user.nameKey, user.admin ? 1 : 0, user.owner ? 1 : 0, cfg.inviteOnly ? c.code : null, created),
        db.prepare(
          'INSERT INTO passkeys (id, user_id, public_key, counter, transports_json, created_at, last_used) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).bind(
          credential.id,
          user.id,
          toBase64Url(credential.publicKey),
          credential.counter || 0,
          JSON.stringify(transportsOf(body.credential?.response?.transports)),
          created,
          created
        ),
      ];
      if (cfg.inviteOnly) {
        stmts.push(db.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE code = ?').bind(user.id, created, c.code));
      }
      await db.batch(stmts);
      await audit(db, request, cfg, 'auth.register.ok', { user, msg: cfg.inviteOnly ? c.code : null });
      return sessionResponse(request, user, user.owner);
    },

    'POST /api/login/options': async request => {
      const options = await generateAuthenticationOptions({
        rpID: rpIdForRequest(request, cfg),
        userVerification: 'preferred',
        allowCredentials: [],
      });
      const cid = await putChallenge(db, { kind: 'login', challenge: options.challenge });
      return json(200, { cid, options });
    },

    'POST /api/login/verify': async request => {
      const body = await readBody(request);
      const c = await takeChallenge(db, text(body.cid));
      if (c?.kind !== 'login') {
        await auditFail(db, request, cfg, 'auth.login.fail', { ok: false, msg: 'challenge-expired' });
        return json(400, { error: 'challenge expired, try again', code: 'challenge-expired' });
      }
      const cred = await db.prepare('SELECT * FROM passkeys WHERE id = ?').bind(text(body.credential?.id)).first();
      if (!cred) {
        await auditFail(db, request, cfg, 'auth.login.fail', { ok: false, msg: 'unknown-credential' });
        return json(404, { error: 'unknown passkey, create a profile first', code: 'unknown-credential' });
      }
      const userRow = await db.prepare('SELECT * FROM users WHERE id = ?').bind(cred.user_id).first();
      const user = userRowToObj(userRow);
      let verification;
      try {
        verification = await verifyAuthenticationResponse({
          response: body.credential,
          expectedChallenge: c.challenge,
          expectedOrigin: cfg.origin,
          expectedRPID: cfg.rpId,
          requireUserVerification: false,
          credential: {
            id: cred.id,
            publicKey: fromBase64Url(cred.public_key),
            counter: cred.counter,
            transports: JSON.parse(cred.transports_json || '[]'),
          },
        });
      } catch (e) {
        await auditFail(db, request, cfg, 'auth.login.fail', { ok: false, user, uid: cred.user_id, msg: 'verify-error' });
        return json(400, verifyAnswer(e, cfg));
      }
      if (!verification.verified) {
        await auditFail(db, request, cfg, 'auth.login.fail', { ok: false, user, uid: cred.user_id, msg: 'not-verified' });
        return json(400, { error: 'not verified' });
      }
      await db.prepare('UPDATE passkeys SET counter = ?, last_used = ? WHERE id = ?')
        .bind(verification.authenticationInfo.newCounter, new Date().toISOString(), cred.id).run();
      if (!user) {
        await audit(db, request, cfg, 'auth.login.fail', { ok: false, uid: cred.user_id, msg: 'user-missing' });
        return json(500, { error: 'user missing' });
      }
      if (user.disabled) {
        await audit(db, request, cfg, 'auth.login.fail', { ok: false, user, msg: 'account-disabled' });
        return json(403, { error: 'this account has been disabled', code: 'disabled' });
      }
      const oidcRef = oidcOnlyRefused(user);
      if (oidcRef) {
        await audit(db, request, cfg, 'auth.login.fail', { ok: false, user, msg: 'oidc-only' });
        return oidcRef;
      }
      await audit(db, request, cfg, 'auth.login.ok', { user });
      return sessionResponse(request, user);
    },

    'POST /api/logout': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (s?.user) await audit(db, request, cfg, 'auth.logout', { user: s.user });
      return json(200, { ok: true }, { 'Set-Cookie': clearCookie(cfg) });
    },

    'POST /api/logout/all': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const user = s.user;
      await db.batch([
        db.prepare('UPDATE users SET sv = sv + 1 WHERE id = ?').bind(user.id),
        db.prepare('DELETE FROM pairings WHERE user_id = ?').bind(user.id),
        db.prepare('DELETE FROM device_links WHERE user_id = ?').bind(user.id),
        db.prepare('DELETE FROM api_tokens WHERE user_id = ?').bind(user.id),
        db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').bind(user.id),
      ]);
      await audit(db, request, cfg, 'auth.logout.all', { user });
      return json(200, { ok: true }, { 'Set-Cookie': clearCookie(cfg) });
    },

    'POST /api/account/delete': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const { user } = s;
      const body = await readBody(request);
      if (typeof body.name !== 'string' || body.name.trim() !== user.name) {
        return json(400, { error: 'type the account name to confirm', code: 'confirm-name' });
      }
      if (await lastAdminLeaving(db, cfg, user)) {
        return json(409, { error: 'the last admin cannot leave while other profiles remain', code: 'last-admin' });
      }
      // Only Capacitor paired-device Bearer tokens ('b') may confirm account deletion without
      // passkey/password step-up when password login is off; web Bearer tokens ('w') always require step-up proof.
      const paired = s.bearer && s.kind === 'b';
      let proof = 'device';
      if (!(paired && !passwordWayIn(user, cfg))) {
        const p = await proveOwner(db, request, cfg, s, body, 'account-delete');
        if (p.error) return p.error;
        proof = p.proof;
      }
      const fresh = await sessionOf(request, db, secret, cfg);
      if (!fresh || fresh.user.id !== user.id) return json(401, { error: 'not signed in' });
      if (await lastAdminLeaving(db, cfg, user)) {
        return json(409, { error: 'the last admin cannot leave while other profiles remain', code: 'last-admin' });
      }
      await removeAccount(db, kv, user.id, { env, secret, cfg, fetchImpl });
      await audit(db, request, cfg, 'auth.account.delete', { user, msg: proof });
      return json(200, { ok: true }, { 'Set-Cookie': clearCookie(cfg) });
    },

    'POST /api/pair/create': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      const p = await proveOwner(db, request, cfg, s, body, 'pair');
      if (p.error) return p.error;
      const fresh = await sessionOf(request, db, secret, cfg);
      if (!fresh || fresh.user.id !== s.user.id) return json(401, { error: 'not signed in' });
      const now = Date.now();
      let code;
      for (let i = 0; i < 10; i++) {
        code = makeCode8();
        const exists = await db.prepare('SELECT code FROM pairings WHERE code = ?').bind(code).first();
        if (!exists) break;
      }
      await db.batch([
        db.prepare('DELETE FROM pairings WHERE user_id = ? OR expires_at < ?').bind(s.user.id, now),
        db.prepare('INSERT INTO pairings (code, user_id, expires_at) VALUES (?, ?, ?)').bind(code, s.user.id, now + PAIR_TTL_MS),
      ]);
      await audit(db, request, cfg, 'auth.pair.create', { user: s.user, msg: p.proof });
      return json(200, { code });
    },

    'POST /api/pair/redeem': async request => {
      const body = await readBody(request);
      const code = text(body.code).trim().toUpperCase();
      const row = await db.prepare('SELECT * FROM pairings WHERE code = ?').bind(code).first();
      if (row) await db.prepare('DELETE FROM pairings WHERE code = ?').bind(code).run();
      if (!row || row.expires_at < Date.now()) {
        await auditFail(db, request, cfg, 'auth.pair.fail', { ok: false, msg: 'code-invalid' });
        return json(400, { error: 'invalid or expired code', code: 'pair-invalid' });
      }
      const userRow = await db.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first();
      const user = userRowToObj(userRow);
      if (!user || user.disabled) {
        await audit(db, request, cfg, 'auth.pair.fail', { ok: false, uid: row.user_id, msg: 'user-unavailable' });
        return json(400, { error: 'invalid or expired code', code: 'pair-invalid' });
      }
      await audit(db, request, cfg, 'auth.pair.ok', { user });
      const ownerFlag = await isOwner(user, db, cfg);
      return json(200, { token: await makeSession(user, secret, cfg), user: publicUser(user, cfg, ownerFlag) });
    },

    /* ---------- Passkeys & Device Links ---------- */
    'GET /api/account/passkeys': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const state = await passkeyState(db, cfg, s.user);
      const blocked = await lastAdminLeaving(db, cfg, s.user);
      return json(200, { ...state, ...(blocked ? { deleteBlocked: 'last-admin' } : {}) });
    },

    'POST /api/account/passkeys/options': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      if ((await passkeyCount(db, s.user.id)) >= MAX_PASSKEYS) return json(409, LIMIT);
      const p = await proveOwner(db, request, cfg, s, body, 'passkey-add');
      if (p.error) return p.error;
      const fresh = await sessionOf(request, db, secret, cfg);
      if (!fresh || fresh.user.id !== s.user.id) return json(401, { error: 'not signed in' });
      const options = await moreOptions(db, cfg, s.user, request);
      const cid = await putChallenge(db, {
        challenge: options.challenge,
        uid: s.user.id,
        kind: 'add',
        sv: fresh.user.sv || 0,
        proof: p.proof,
      });
      return json(200, { cid, options });
    },

    'POST /api/account/passkeys/verify': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      const c = await takeChallenge(db, text(body.cid));
      if (!c || c.kind !== 'add' || c.uid !== s.user.id) {
        await audit(db, request, cfg, 'auth.passkey.fail', { ok: false, user: s.user, msg: 'challenge-expired' });
        return json(400, { error: 'challenge expired, try again', code: 'challenge-expired' });
      }
      const res = await newPasskey(db, request, cfg, c, body, 'auth.passkey.fail', s.user);
      if (res.error) return res.error;
      const fresh = await sessionOf(request, db, secret, cfg);
      if (!fresh || fresh.user.id !== s.user.id || (fresh.user.sv || 0) !== c.sv) return json(401, { error: 'not signed in' });
      const exists = await db.prepare('SELECT id FROM passkeys WHERE id = ?').bind(res.cred.id).first();
      if (exists) {
        await audit(db, request, cfg, 'auth.passkey.fail', { ok: false, user: s.user, msg: 'credential-exists' });
        return json(409, { error: 'credential already registered', code: 'credential-exists' });
      }
      if ((await passkeyCount(db, s.user.id)) >= MAX_PASSKEYS) {
        await audit(db, request, cfg, 'auth.passkey.fail', { ok: false, user: s.user, msg: 'passkey-limit' });
        return json(409, LIMIT);
      }
      const nowIso = new Date().toISOString();
      await db.prepare(
        'INSERT INTO passkeys (id, user_id, public_key, counter, transports_json, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).bind(res.cred.id, s.user.id, res.cred.publicKey, res.cred.counter, JSON.stringify(res.cred.transports), res.cred.name, nowIso).run();
      await audit(db, request, cfg, 'auth.passkey.add', { user: s.user, msg: c.proof });
      return json(200, { ok: true, ...(await passkeyState(db, cfg, s.user)) });
    },

    'POST /api/account/passkeys/rename': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      const id = text(body.id);
      const row = await db.prepare('SELECT id FROM passkeys WHERE id = ? AND user_id = ?').bind(id, s.user.id).first();
      if (!row) return json(404, { error: 'passkey not found', code: 'not-found' });
      const clean = passkeyName(body.name) || null;
      await db.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?').bind(clean, id, s.user.id).run();
      return json(200, { ok: true, ...(await passkeyState(db, cfg, s.user)) });
    },

    'DELETE /api/account/passkeys': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const id = new URL(request.url).searchParams.get('id') || '';
      const body = await readBody(request);
      const row = await db.prepare('SELECT id, name FROM passkeys WHERE id = ? AND user_id = ?').bind(id, s.user.id).first();
      if (!row) return json(404, { error: 'passkey not found', code: 'not-found' });
      const count = await passkeyCount(db, s.user.id);
      if (count - 1 + otherWaysIn(s.user, cfg) < 1) {
        return json(409, { error: 'this passkey is the only way into this profile', code: 'last-way-in' });
      }
      const p = await proveOwner(db, request, cfg, s, body, 'passkey-remove');
      if (p.error) return p.error;
      const fresh = await sessionOf(request, db, secret, cfg);
      if (!fresh || fresh.user.id !== s.user.id) return json(401, { error: 'not signed in' });
      const count2 = await passkeyCount(db, s.user.id);
      if (count2 - 1 + otherWaysIn(fresh.user, cfg) < 1) {
        return json(409, { error: 'this passkey is the only way into this profile', code: 'last-way-in' });
      }
      await db.batch([
        db.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').bind(id, s.user.id),
        db.prepare('DELETE FROM device_links WHERE user_id = ?').bind(s.user.id),
      ]);
      await audit(db, request, cfg, 'auth.passkey.remove', { user: s.user, msg: row.name || null });
      return json(200, { ok: true, ...(await passkeyState(db, cfg, fresh.user)) });
    },

    'POST /api/account/device-link': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      if ((await passkeyCount(db, s.user.id)) >= MAX_PASSKEYS) return json(409, LIMIT);
      const p = await proveOwner(db, request, cfg, s, body, 'device-link');
      if (p.error) return p.error;
      const fresh = await sessionOf(request, db, secret, cfg);
      if (!fresh || fresh.user.id !== s.user.id) return json(401, { error: 'not signed in' });
      const code = makeCode12();
      const h = await hashLinkCode(code);
      const now = Date.now();
      const exp = now + DEVICE_LINK_TTL_MS;
      await db.batch([
        db.prepare('DELETE FROM device_links WHERE user_id = ? OR expires_at <= ?').bind(s.user.id, now),
        db.prepare('INSERT INTO device_links (hash, user_id, kind, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
          .bind(h, s.user.id, 'link', exp, now),
      ]);
      await audit(db, request, cfg, 'auth.link.create', { user: s.user, msg: p.proof });
      return json(200, { code, expires: exp });
    },

    'POST /api/device-link/options': async request => {
      const body = await readBody(request);
      const addrKey = 'addr:link|' + limitAddress(request);
      const w = await backoffRetryAfter(db, addrKey);
      if (w) return tooMany(w);
      const link = await findDeviceLink(db, text(body.code));
      if (!link) {
        await strikeAddress(db, request, cfg, 'link');
        await audit(db, request, cfg, 'auth.link.fail', { ok: false, msg: 'link-invalid' });
        return json(400, LINK_INVALID);
      }
      const userRow = await db.prepare('SELECT * FROM users WHERE id = ?').bind(link.user_id).first();
      const user = userRowToObj(userRow);
      if (!user || user.disabled) {
        await audit(db, request, cfg, 'auth.link.fail', { ok: false, uid: link.user_id, msg: 'user-unavailable' });
        return json(400, LINK_INVALID);
      }
      if (link.kind !== 'recovery' && (await passkeyCount(db, user.id)) >= MAX_PASSKEYS) return json(409, LIMIT);
      const options = await moreOptions(db, cfg, user, request);
      const cid = await putChallenge(db, { challenge: options.challenge, uid: user.id, kind: 'link', lh: link.hash });
      return json(200, { cid, options, id: user.id, name: user.name, ...(link.kind === 'recovery' ? { recovery: true } : {}) });
    },

    'POST /api/device-link/verify': async request => {
      const body = await readBody(request);
      const addrKey = 'addr:link|' + limitAddress(request);
      const w = await backoffRetryAfter(db, addrKey);
      if (w) return tooMany(w);
      const code = text(body.code);
      const c = await takeChallenge(db, text(body.cid));
      const link = await findDeviceLink(db, code);
      if (!link) {
        await strikeAddress(db, request, cfg, 'link');
        await audit(db, request, cfg, 'auth.link.fail', { ok: false, msg: 'link-invalid' });
        return json(400, LINK_INVALID);
      }
      if (!c || c.kind !== 'link' || c.lh !== link.hash || c.uid !== link.user_id) {
        await audit(db, request, cfg, 'auth.link.fail', { ok: false, uid: link.user_id, msg: 'challenge-expired' });
        return json(400, { error: 'challenge expired, try again', code: 'challenge-expired' });
      }
      const ownerRow = await db.prepare('SELECT * FROM users WHERE id = ?').bind(link.user_id).first();
      const owner = userRowToObj(ownerRow);
      const oidcRef = oidcOnlyRefused(owner);
      if (oidcRef) return oidcRef;
      const res = await newPasskey(db, request, cfg, c, body, 'auth.link.fail', owner || { id: link.user_id });
      if (res.error) return res.error;

      const link2 = await findDeviceLink(db, code);
      const user = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(link.user_id).first());
      if (!link2 || link2.hash !== link.hash || !user || user.disabled) {
        await audit(db, request, cfg, 'auth.link.fail', { ok: false, uid: link.user_id, msg: 'link-invalid' });
        return json(400, LINK_INVALID);
      }
      const dup = await db.prepare('SELECT id FROM passkeys WHERE id = ?').bind(res.cred.id).first();
      if (dup) {
        await audit(db, request, cfg, 'auth.link.fail', { ok: false, user, msg: 'credential-exists' });
        return json(409, { error: 'credential already registered', code: 'credential-exists' });
      }
      const recovery = link.kind === 'recovery';
      let droppedName = null;
      const stmts = [];
      const count = await passkeyCount(db, user.id);
      if (count >= MAX_PASSKEYS) {
        if (!recovery) {
          await audit(db, request, cfg, 'auth.link.fail', { ok: false, user, msg: 'passkey-limit' });
          return json(409, LIMIT);
        }
        const oldest = await db.prepare(
          'SELECT id, name FROM passkeys WHERE user_id = ? ORDER BY COALESCE(last_used, created_at) ASC LIMIT 1'
        ).bind(user.id).first();
        if (oldest) {
          droppedName = oldest.name || 'a passkey';
          stmts.push(db.prepare('DELETE FROM passkeys WHERE id = ?').bind(oldest.id));
        }
      }
      const nowIso = new Date().toISOString();
      stmts.push(
        db.prepare(
          'INSERT INTO passkeys (id, user_id, public_key, counter, transports_json, name, created_at, last_used) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(res.cred.id, user.id, res.cred.publicKey, res.cred.counter, JSON.stringify(res.cred.transports), res.cred.name, nowIso, nowIso),
        db.prepare('DELETE FROM device_links WHERE hash = ?').bind(link.hash)
      );
      await db.batch(stmts);
      await audit(db, request, cfg, recovery ? 'auth.recovery.ok' : 'auth.link.ok', {
        user,
        msg: [res.cred.name, droppedName && `replaced ${droppedName}`].filter(Boolean).join(', ') || null,
      });
      return sessionResponse(request, user);
    },
  };

  if (cfg.passwordLogin) {
    Object.assign(r, {
      'POST /api/login/password': async request => {
        const body = await readBody(request);
        const target = await loginTarget(db, body);
        const pw = typeof body.password === 'string' ? body.password : '';
        if (!target || !pw) return json(400, { error: 'name and password required', code: 'missing' });
        const check = await passwordAttempt(db, request, cfg, target.key);
        if (check.blocked) return check.blocked;
        const { user } = target;
        const recHash = user?.pw?.h;
        if (!(await check.verify(pw, recHash))) {
          await check.failed(user, 'bad-password', target.email ? 'unknown-email' : 'unknown-name');
          return json(401, WRONG);
        }
        const resolvedNow = await target.resolve();
        if (!resolvedNow || resolvedNow.id !== user.id || resolvedNow.pw?.h !== recHash) {
          await check.void();
          return json(401, WRONG);
        }
        if (resolvedNow.disabled) {
          await check.void();
          await audit(db, request, cfg, 'auth.password.fail', { ok: false, user: resolvedNow, msg: 'account-disabled' });
          return json(403, { error: 'this account has been disabled', code: 'disabled' });
        }
        await check.ok();
        const oidcRef = oidcOnlyRefused(resolvedNow);
        if (oidcRef) {
          await audit(db, request, cfg, 'auth.password.fail', { ok: false, user: resolvedNow, msg: 'oidc-only' });
          return oidcRef;
        }
        if (needsRehash(recHash)) {
          const newH = await hashPassword(pw);
          await db.prepare('UPDATE users SET pw_hash = ? WHERE id = ? AND pw_hash = ?').bind(newH, resolvedNow.id, recHash).run();
        }
        await audit(db, request, cfg, 'auth.password.ok', { user: resolvedNow });
        return sessionResponse(request, resolvedNow);
      },

      'POST /api/register/password': async request => {
        const body = await readBody(request);
        const name = text(body.name).trim().slice(0, 40);
        if (!name) return json(400, { error: 'name required', code: 'missing' });
        const code = text(body.code).trim().toUpperCase();
        const findInvite = () => db.prepare('SELECT code FROM invites WHERE code = ? AND used_by IS NULL AND revoked = 0').bind(code).first();
        const signupAddrKey = 'addr:signup|' + limitAddress(request);
        if (cfg.inviteOnly) {
          const w = await backoffRetryAfter(db, signupAddrKey);
          if (w) return tooMany(w);
          if (!(await findInvite())) {
            await audit(db, request, cfg, 'auth.register.denied', { ok: false, name, msg: 'invite-rejected' });
            await strikeAddress(db, request, cfg, 'signup');
            return json(403, { error: 'a valid invite code is required', code: 'invite' });
          }
        }
        const problem = passwordProblem(body.password, name);
        if (problem) return json(400, { error: POLICY_ERRORS[problem], code: problem });
        const taken = () => json(409, { error: 'another profile already signs in with this name', code: 'name-taken' });
        const nameIsAddress = name.includes('@');
        const emailAddrKey = 'addr:email|' + limitAddress(request);
        if (nameIsAddress) {
          const w = await backoffRetryAfter(db, emailAddrKey);
          if (w) return tooMany(w);
        } else if (await nameTaken(db, name)) {
          return taken();
        }
        const hasEmail = typeof body.email === 'string' && body.email.trim() !== '';
        const email = hasEmail ? normalizeEmail(body.email) : null;
        if (hasEmail && !email) return json(400, EMAIL_ERRORS.invalid);
        if (email) {
          const w = await backoffRetryAfter(db, emailAddrKey);
          if (w) return tooMany(w);
        }
        const h = await hashPassword(body.password);
        let inv = null;
        if (cfg.inviteOnly) {
          inv = await findInvite();
          if (!inv) {
            await audit(db, request, cfg, 'auth.register.fail', { ok: false, name, msg: 'invite-invalid' });
            return json(403, { error: 'invite code is no longer valid, ask for a new one', code: 'invite' });
          }
        }
        if (await nameTaken(db, name)) {
          if (nameIsAddress) {
            await strikeAddress(db, request, cfg, 'email');
            await audit(db, request, cfg, 'auth.register.fail', { ok: false, msg: 'email-taken' });
          }
          return taken();
        }
        if (email && (await emailTaken(db, email))) {
          await strikeAddress(db, request, cfg, 'email');
          await audit(db, request, cfg, 'auth.register.fail', { ok: false, name, msg: 'email-taken' });
          return json(409, EMAIL_ERRORS.taken);
        }
        const created = new Date().toISOString();
        const user = { id: randomBase64Url(12), name, nameKey: nameKey(name), admin: false, owner: false, created, sv: 0 };
        await claimFirstAdmin(db, request, cfg, user);
        const stmts = [
          db.prepare(
            'INSERT INTO users (id, name, name_key, email, pw_hash, pw_set_at, sv, is_admin, is_owner, invited_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)'
          ).bind(user.id, user.name, user.nameKey, email || null, h, created, user.admin ? 1 : 0, user.owner ? 1 : 0, inv ? inv.code : null, created),
        ];
        if (inv) {
          stmts.push(db.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE code = ?').bind(user.id, created, inv.code));
        }
        await db.batch(stmts);
        await audit(db, request, cfg, 'auth.register.ok', { user, msg: inv ? inv.code + ' · password' : 'password' });
        return sessionResponse(request, user, user.owner);
      },

      'GET /api/account/password': async request => {
        const s = await sessionOf(request, db, secret, cfg);
        if (!s) return json(401, { error: 'not signed in' });
        const { user } = s;
        return json(200, {
          set: hasPassword(user),
          setAt: user.pw?.set || null,
          passkeys: await passkeyCount(db, user.id),
          name: user.name,
          nameTaken: await nameTaken(db, user.name, user.id),
          email: user.email || null,
        });
      },

      'POST /api/account/password': async request => {
        const s = await sessionOf(request, db, secret, cfg);
        if (!s) return json(401, { error: 'not signed in' });
        const { user } = s;
        const body = await readBody(request);
        const problem = passwordProblem(body.next, user.name);
        if (problem) return json(400, { error: POLICY_ERRORS[problem], code: problem });
        const taken = () => json(409, { error: 'another profile already signs in with this name', code: 'name-taken' });
        if (await nameTaken(db, user.name, user.id)) return taken();
        const p = await proveOwner(db, request, cfg, s, body, 'password');
        if (p.error) return p.error;
        const h = await hashPassword(body.next);
        const fresh = await sessionOf(request, db, secret, cfg);
        if (!fresh || fresh.user.id !== user.id) return json(401, { error: 'not signed in' });
        if (await nameTaken(db, user.name, user.id)) return taken();
        const first = !hasPassword(user);
        const nowIso = new Date().toISOString();
        const nextSv = (fresh.user.sv || 0) + 1;
        await db.batch([
          db.prepare('UPDATE users SET pw_hash = ?, pw_set_at = ?, pw_reset_json = NULL, sv = ? WHERE id = ?')
            .bind(h, nowIso, nextSv, user.id),
          db.prepare('DELETE FROM pairings WHERE user_id = ?').bind(user.id),
          db.prepare('DELETE FROM device_links WHERE user_id = ?').bind(user.id),
        ]);
        await backoffClear(db, 'acct:acct:' + user.id);
        await audit(db, request, cfg, first ? 'auth.password.set' : 'auth.password.change', { user, msg: p.proof });
        const updatedUser = { ...fresh.user, sv: nextSv };
        const crossOrigin = isCrossOriginAllowed(request);
        const token = (s.bearer || crossOrigin)
          ? await makeSession(updatedUser, secret, cfg, s.bearer && s.kind === 'b' && !crossOrigin ? 'b' : 'w')
          : null;
        if (s.bearer && !crossOrigin) return json(200, { ok: true, token });
        return json(
          200,
          { ok: true, ...(token ? { token } : {}) },
          { 'Set-Cookie': await sessionCookie(updatedUser, secret, cfg) },
        );
      },

      'DELETE /api/account/password': async request => {
        const s = await sessionOf(request, db, secret, cfg);
        if (!s) return json(401, { error: 'not signed in' });
        const { user } = s;
        const body = await readBody(request);
        const lastWayIn = () => json(409, { error: 'the password is the only way into this profile', code: 'last-way-in' });
        if (!hasPassword(user)) return json(200, { ok: true });
        if (!(await passkeyCount(db, user.id)) && !oidcWayIn(user, cfg)) return lastWayIn();
        const p = await proveOwner(db, request, cfg, s, body, 'password-remove');
        if (p.error) return p.error;
        const fresh = await sessionOf(request, db, secret, cfg);
        if (!fresh || fresh.user.id !== user.id) return json(401, { error: 'not signed in' });
        if (!hasPassword(fresh.user)) return json(200, { ok: true });
        if (!(await passkeyCount(db, user.id)) && !oidcWayIn(fresh.user, cfg)) return lastWayIn();
        await db.prepare('UPDATE users SET pw_hash = NULL, pw_set_at = NULL WHERE id = ?').bind(user.id).run();
        await audit(db, request, cfg, 'auth.password.remove', { user });
        return json(200, { ok: true });
      },

      'POST /api/account/email': async request => {
        const s = await sessionOf(request, db, secret, cfg);
        if (!s) return json(401, { error: 'not signed in' });
        const { user } = s;
        const body = await readBody(request);
        if (body.email == null || (typeof body.email === 'string' && body.email.trim() === '')) {
          if (!user.email) return json(200, { ok: true, email: null });
          const p = await proveOwner(db, request, cfg, s, body, 'email-remove');
          if (p.error) return p.error;
          const fresh = await sessionOf(request, db, secret, cfg);
          if (!fresh || fresh.user.id !== user.id) return json(401, { error: 'not signed in' });
          await db.prepare('UPDATE users SET email = NULL WHERE id = ?').bind(user.id).run();
          await audit(db, request, cfg, 'auth.email.remove', { user, msg: p.proof });
          return json(200, { ok: true, email: null });
        }
        const email = normalizeEmail(body.email);
        if (!email) return json(400, EMAIL_ERRORS.invalid);
        if (email === user.email) return json(200, { ok: true, email });
        const acctEmailKey = 'addr:email|acct:' + user.id;
        const ipEmailKey = 'addr:email|' + limitAddress(request);
        const w = (await backoffRetryAfter(db, acctEmailKey)) || (await backoffRetryAfter(db, ipEmailKey));
        if (w) return tooMany(w);
        const p = await proveOwner(db, request, cfg, s, body, 'email');
        if (p.error) return p.error;
        const fresh = await sessionOf(request, db, secret, cfg);
        if (!fresh || fresh.user.id !== user.id) return json(401, { error: 'not signed in' });
        const w2 = (await backoffRetryAfter(db, acctEmailKey)) || (await backoffRetryAfter(db, ipEmailKey));
        if (w2) return tooMany(w2);
        if (await emailTaken(db, email, user.id)) {
          await strikeAddress(db, request, cfg, 'email');
          await backoffFail(db, acctEmailKey, { free: 20, baseMs: 30000, maxMs: 15 * 60000, forgetMs: 3600000 });
          await audit(db, request, cfg, 'auth.email.fail', { ok: false, user, msg: 'email-taken' });
          return json(409, EMAIL_ERRORS.taken);
        }
        const first = !user.email;
        await db.prepare('UPDATE users SET email = ? WHERE id = ?').bind(email, user.id).run();
        await audit(db, request, cfg, first ? 'auth.email.set' : 'auth.email.change', { user, msg: p.proof + ' · ' + maskEmail(email) });
        return json(200, { ok: true, email });
      },

      'DELETE /api/account/email': async request => {
        const s = await sessionOf(request, db, secret, cfg);
        if (!s) return json(401, { error: 'not signed in' });
        if (!s.user.email) return json(200, { ok: true, email: null });
        const body = await readBody(request);
        const p = await proveOwner(db, request, cfg, s, body, 'email-remove');
        if (p.error) return p.error;
        const fresh = await sessionOf(request, db, secret, cfg);
        if (!fresh || fresh.user.id !== s.user.id) return json(401, { error: 'not signed in' });
        await db.prepare('UPDATE users SET email = NULL WHERE id = ?').bind(s.user.id).run();
        await audit(db, request, cfg, 'auth.email.remove', { user: s.user, msg: p.proof });
        return json(200, { ok: true, email: null });
      },

      'POST /api/login/password-reset': async request => {
        const body = await readBody(request);
        const k = nameKey(text(body.identifier ?? body.name ?? body.email).slice(0, 300));
        const code = text(body.code).slice(0, 64);
        if (!k || !code) return json(400, { error: 'name and code required', code: 'missing' });
        const w = await backoffRetryAfter(db, 'addr:password|' + limitAddress(request));
        if (w) return tooMany(w);
        const findUser = async () => {
          const { results } = await db.prepare('SELECT * FROM users WHERE pw_reset_json IS NOT NULL AND (name_key = ? OR email = ?)').bind(k, k).all();
          for (const row of results || []) {
            const u = userRowToObj(row);
            if (u?.pwReset && (await resetCodeMatches(code, u.pwReset))) return u;
          }
          return null;
        };
        const user = await findUser();
        const invalid = () => json(400, { error: 'that reset code is wrong or has expired', code: 'reset-invalid' });
        if (!user) {
          await strikeAddress(db, request, cfg, 'password');
          await audit(db, request, cfg, 'auth.password.reset', { ok: false, msg: 'reset-invalid' });
          return invalid();
        }
        if (user.disabled) {
          await audit(db, request, cfg, 'auth.password.reset', { ok: false, user, msg: 'account-disabled' });
          return json(403, { error: 'this account has been disabled', code: 'disabled' });
        }
        const oidcRef = oidcOnlyRefused(user);
        if (oidcRef) return oidcRef;
        const problem = passwordProblem(body.next, user.name);
        if (problem) return json(400, { error: POLICY_ERRORS[problem], code: problem });
        if (await nameTaken(db, user.name, user.id)) {
          return json(409, { error: 'another profile already signs in with this name', code: 'name-taken' });
        }
        const h = await hashPassword(body.next);
        if (!(await findUser())) return invalid();
        if (await nameTaken(db, user.name, user.id)) {
          return json(409, { error: 'another profile already signs in with this name', code: 'name-taken' });
        }
        const nowIso = new Date().toISOString();
        const nextSv = (user.sv || 0) + 1;
        await db.batch([
          db.prepare('UPDATE users SET pw_hash = ?, pw_set_at = ?, pw_reset_json = NULL, sv = ? WHERE id = ?')
            .bind(h, nowIso, nextSv, user.id),
          db.prepare('DELETE FROM pairings WHERE user_id = ?').bind(user.id),
          db.prepare('DELETE FROM device_links WHERE user_id = ?').bind(user.id),
        ]);
        await backoffClear(db, 'acct:acct:' + user.id);
        await audit(db, request, cfg, 'auth.password.reset', { user });
        const updatedUser = { ...user, sv: nextSv };
        return sessionResponse(request, updatedUser);
      },
    });
  }

  return r;
}
