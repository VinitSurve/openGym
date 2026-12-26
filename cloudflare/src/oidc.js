// OIDC authentication routes for Cloudflare Workers + D1.
import { createProvider } from '../../api/oidc/provider.js';
import { verifyIdToken, allowedAlgs, OidcError } from '../../api/oidc/jwt.js';
import { accessOf, nameFor } from '../../api/oidc/accounts.js';
import { APP_RETURNS, gated } from '../../api/oidc/config.js';
import {
  randomBase64Url, sha256Base64Url, timingSafeEqualStr,
  normalizeEmail, nameKey,
} from './crypto.js';
import { json, readBody, cookieValues, limitAddress } from './http.js';
import { windowTake, backoffRetryAfter, backoffFail } from './rate-limit.js';
import { audit, auditFail } from './audit.js';
import {
  userRowToObj, isAdmin, isOwner, publicUser, makeSession,
  sessionOf, sessionCookie, requireAdmin,
} from './session.js';
import { passkeyCount, passwordWayIn, proveOwner } from './auth.js';

const FLOW_TTL_MS = 10 * 60000;
const HANDOFF_TTL_MS = 2 * 60000;
const TICKET_TTL_MS = 2 * 60000;
const PROOF_WINDOW_MS = 5 * 60000;
const TOKEN_CODES = new Set(['nonce', 'expired', 'audience', 'issuer', 'signature', 'alg', 'no-key', 'malformed', 'stale']);

let cachedProviderKey = '';
let cachedProvider = null;
function getProvider(cfg) {
  const k = `${cfg.oidc.issuer}|${cfg.oidc.clientId}`;
  if (!cachedProvider || cachedProviderKey !== k) {
    cachedProvider = createProvider(cfg.oidc);
    cachedProviderKey = k;
  }
  return cachedProvider;
}

export function oidcRoutes({ db, secret, cfg }) {
  if (!cfg.oidc.enabled) return {};
  const ocfg = cfg.oidc;
  const provider = getProvider(cfg);
  const FLOW_COOKIE = cfg.secure ? '__Host-gymoidc' : 'gymoidc';
  const secAttr = cfg.secure ? ' Secure;' : '';
  const flowCookie = v => `${FLOW_COOKIE}=${v}; Path=/; Max-Age=${FLOW_TTL_MS / 1000}; HttpOnly;${secAttr} SameSite=Lax`;
  const clearFlowCookie = `${FLOW_COOKIE}=; Path=/; Max-Age=0; HttpOnly;${secAttr} SameSite=Lax`;
  const NO_LEAK = { 'Cache-Control': 'no-store', Pragma: 'no-cache', 'Referrer-Policy': 'no-referrer' };

  const redirect = (location, cookies = []) => {
    const h = new Headers({ Location: location, ...NO_LEAK });
    for (const c of cookies) h.append('Set-Cookie', c);
    return new Response(null, { status: 302, headers: h });
  };
  const resolveReturnOrigin = (request, rawRet) => {
    const candidates = [rawRet, request?.headers?.get('referer'), request?.headers?.get('origin')];
    for (const c of candidates) {
      if (!c) continue;
      try {
        const u = new URL(String(c));
        const o = u.origin.replace(/\/+$/, '');
        if (cfg.allowedOriginSet?.has(o)) return o;
      } catch { /* ignore */ }
    }
    return ocfg.appBase;
  };
  const webLanding = (flow, q) => `${flow?.retOrigin || ocfg.appBase}/?${q}#/${flow && (flow.mode === 'link' || flow.mode === 'reauth') ? 'settings/account' : ''}`;
  const finishError = (flow, code) => {
    if (flow?.mode === 'app') {
      return redirect(`${flow.app.ret}?error=${encodeURIComponent(code)}&astate=${encodeURIComponent(flow.app.astate)}`, [clearFlowCookie]);
    }
    return redirect(webLanding(flow, 'oidc-error=' + encodeURIComponent(code)), [clearFlowCookie]);
  };

  const throttled = async request => {
    const addr = limitAddress(request);
    return (await windowTake(db, 'oidc|' + addr, 30, 60000)) || (await backoffRetryAfter(db, 'addr:oidc|' + addr));
  };
  const strike = request => backoffFail(db, 'addr:oidc|' + limitAddress(request), { free: 20, baseMs: 30000, maxMs: 15 * 60000, forgetMs: 3600000 });

  async function verifiedClaims(flow, code, meta) {
    const tok = await provider.exchange({ code, verifier: flow.verifier });
    const claims = await verifyIdToken(tok.id_token, {
      jwks: await provider.jwks(),
      refetch: () => provider.jwks({ force: true }),
      issuer: meta.issuer,
      clientId: ocfg.clientId,
      nonce: flow.nonce,
      now: Date.now(),
      algs: allowedAlgs(meta.id_token_signing_alg_values_supported),
      maxAgeSec: flow.mode === 'reauth' ? PROOF_WINDOW_MS / 1000 : null,
    });
    const needs = claims[ocfg.groupsClaim] === undefined || claims.email === undefined;
    if (needs && tok.access_token) {
      const ui = await provider.userinfo(tok.access_token);
      if (ui && typeof ui === 'object' && ui.sub === claims.sub) {
        const { iss, aud, exp, iat, nonce, azp, ...rest } = ui;
        return { ...rest, ...claims };
      }
    }
    return claims;
  }

  async function applyRoles(user, roles) {
    if (!ocfg.roleRules.length) return;
    if (roles.admin && !isAdmin(user, cfg)) {
      await db.prepare('UPDATE users SET is_admin = 1, admin_from = ? WHERE id = ?').bind('oidc', user.id).run();
      user.admin = true;
      user.adminFrom = 'oidc';
    } else if (!roles.admin && user.adminFrom === 'oidc' && !user.owner) {
      await db.prepare('UPDATE users SET is_admin = 0, admin_from = NULL WHERE id = ?').bind(user.id).run();
      user.admin = false;
      user.adminFrom = null;
    }
  }

  async function oidcStatus() {
    const m = provider.meta;
    const linked = await db.prepare('SELECT COUNT(*) AS c FROM users WHERE oidc_iss IS NOT NULL').first();
    return {
      enabled: true,
      issuer: ocfg.issuer,
      clientId: ocfg.clientId,
      confidential: !!ocfg.clientSecret,
      scopes: ocfg.scopes,
      label: ocfg.label,
      only: ocfg.only,
      redirectUri: ocfg.redirectUri,
      groupsClaim: ocfg.groupsClaim,
      allowedGroups: ocfg.allowedGroups,
      roleRules: ocfg.roleRules.length,
      linkByEmail: ocfg.linkByEmail,
      logout: ocfg.logout && !!m?.end_session_endpoint,
      logoutAsked: ocfg.logout,
      reachable: !!m,
      keys: provider.keyCount,
      algs: m ? allowedAlgs(m.id_token_signing_alg_values_supported) : [],
      lastOk: provider.status.lastOk,
      lastError: provider.status.lastError,
      lastErrorAt: provider.status.lastErrorAt,
      linked: Number(linked?.c || 0),
      plainHttp: ocfg.issuer.startsWith('http:'),
    };
  }

  return {
    'GET /api/oidc/start': async request => {
      const q = new URL(request.url).searchParams;
      const mode = q.get('mode') || 'web';
      if (!['web', 'app', 'link', 'reauth'].includes(mode)) return json(400, { error: 'unknown mode' });
      let app = null;
      if (mode === 'app') {
        const ret = q.get('return') || '';
        const challenge = q.get('challenge') || '';
        const astate = q.get('astate') || '';
        if (!APP_RETURNS.includes(ret)) return json(400, { error: 'that return address is not allowed', code: 'oidc-return' });
        if (!/^[A-Za-z0-9_-]{43}$/.test(challenge) || !/^[A-Za-z0-9_-]{16,128}$/.test(astate)) {
          return json(400, { error: 'bad app parameters', code: 'oidc-app' });
        }
        app = { ret, challenge, astate };
      }
      const retOrigin = resolveReturnOrigin(request, q.get('ret'));
      const flow0 = { mode, app, retOrigin };
      if (await throttled(request)) return finishError(flow0, 'throttled');
      let uid = null;
      if (mode === 'link') {
        const tkId = q.get('ticket') || '';
        const tk = await db.prepare('SELECT * FROM oidc_tickets WHERE ticket = ?').bind(tkId).first();
        if (tk) await db.prepare('DELETE FROM oidc_tickets WHERE ticket = ?').bind(tkId).run();
        const s = await sessionOf(request, db, secret, cfg);
        if (!tk || tk.expires_at < Date.now() || !s || tk.user_id !== s.user.id) return finishError(flow0, 'link-expired');
        uid = s.user.id;
      } else if (mode === 'reauth') {
        const s = await sessionOf(request, db, secret, cfg);
        if (!s || !s.user.oidc) return finishError(flow0, 'link-expired');
        uid = s.user.id;
      }
      let meta;
      try { meta = await provider.discover(); }
      catch {
        await auditFail(db, request, cfg, 'auth.oidc.fail', { ok: false, msg: 'provider-down' });
        return finishError(flow0, 'provider');
      }
      const state = randomBase64Url(32);
      const nonce = randomBase64Url(32);
      const verifier = randomBase64Url(48);
      const binding = randomBase64Url(32);
      const now = Date.now();
      await db.batch([
        db.prepare('DELETE FROM oidc_flows WHERE expires_at < ?').bind(now),
        db.prepare('INSERT INTO oidc_flows (state, data_json, expires_at) VALUES (?, ?, ?)').bind(
          state,
          JSON.stringify({ mode, app, uid, retOrigin, nonce, verifier, bind: await sha256Base64Url(binding) }),
          now + FLOW_TTL_MS
        ),
      ]);
      const u = new URL(meta.authorization_endpoint);
      const p = u.searchParams;
      p.set('response_type', 'code');
      p.set('client_id', ocfg.clientId);
      p.set('redirect_uri', ocfg.redirectUri);
      p.set('scope', ocfg.scopes.join(' '));
      p.set('state', state);
      p.set('nonce', nonce);
      p.set('code_challenge', await sha256Base64Url(verifier));
      p.set('code_challenge_method', 'S256');
      if (mode === 'reauth') p.set('prompt', 'login');
      return redirect(u.toString(), [flowCookie(binding)]);
    },

    'GET /api/oidc/callback': async request => {
      const q = new URL(request.url).searchParams;
      if (await throttled(request)) return finishError(null, 'throttled');
      const state = q.get('state') || '';
      const flowRow = state
        ? await db.prepare('DELETE FROM oidc_flows WHERE state = ? RETURNING *').bind(state).first()
        : null;
      const flow = flowRow && Number(flowRow.expires_at) >= Date.now() ? JSON.parse(flowRow.data_json) : null;
      let bound = false;
      if (flow) {
        for (const v of cookieValues(request, FLOW_COOKIE)) {
          if (timingSafeEqualStr(await sha256Base64Url(v), flow.bind)) { bound = true; break; }
        }
      }
      if (!flow || !bound) {
        await strike(request);
        await auditFail(db, request, cfg, 'auth.oidc.fail', { ok: false, msg: 'state' });
        return finishError(null, 'state');
      }
      if (q.get('error')) {
        const why = q.get('error') === 'access_denied' ? 'cancelled' : 'provider';
        await auditFail(db, request, cfg, 'auth.oidc.fail', { ok: false, msg: 'provider:' + String(q.get('error')).slice(0, 40) });
        return finishError(flow, why);
      }
      const code = q.get('code');
      if (!code || code.length > 4096) return finishError(flow, 'provider');
      let claims;
      try {
        const meta = await provider.discover();
        claims = await verifiedClaims(flow, code, meta);
      } catch (e) {
        const why = e instanceof OidcError && TOKEN_CODES.has(e.code) ? e.code : 'provider';
        if (why !== 'provider') await strike(request);
        await auditFail(db, request, cfg, 'auth.oidc.fail', { ok: false, msg: why });
        return finishError(flow, why === 'provider' ? 'provider' : 'token');
      }
      const at = Date.now();
      const emailNorm = typeof claims.email === 'string' && claims.email_verified === true ? normalizeEmail(claims.email) : null;
      const issNorm = String(claims.iss || '').replace(/\/+$/, '');

      if (flow.mode === 'link' || flow.mode === 'reauth') {
        const s = await sessionOf(request, db, secret, cfg);
        if (!s || s.user.id !== flow.uid) return finishError(flow, 'link-expired');
        const user = s.user;
        const otherRow = await db.prepare('SELECT id FROM users WHERE oidc_iss = ? AND oidc_sub = ?').bind(issNorm, claims.sub).first();
        if (flow.mode === 'reauth') {
          if (!otherRow || otherRow.id !== user.id) {
            await audit(db, request, cfg, 'auth.oidc.fail', { ok: false, user, msg: 'wrong-account' });
            return finishError(flow, 'wrong-account');
          }
        } else {
          if (otherRow && otherRow.id !== user.id) {
            await audit(db, request, cfg, 'auth.oidc.fail', { ok: false, user, msg: 'taken' });
            return finishError(flow, 'taken');
          }
          if (user.oidc && (!otherRow || otherRow.id !== user.id)) return finishError(flow, 'already-linked');
        }
        const { roles, allowed } = accessOf(claims, ocfg);
        if (!allowed) {
          await audit(db, request, cfg, 'auth.oidc.denied', { ok: false, user, msg: 'group' });
          return finishError(flow, 'group');
        }
        if (flow.mode === 'link') {
          await db.prepare('UPDATE users SET oidc_iss = ?, oidc_sub = ?, oidc_email = ?, oidc_linked = ? WHERE id = ?')
            .bind(issNorm, claims.sub, emailNorm, new Date(at).toISOString(), user.id).run();
          user.oidc = { iss: issNorm, sub: claims.sub, email: emailNorm, linked: new Date(at).toISOString() };
          await audit(db, request, cfg, 'auth.oidc.link', { user });
        } else {
          await audit(db, request, cfg, 'auth.oidc.reauth', { user });
        }
        await applyRoles(user, roles);
        return redirect(webLanding(flow, 'oidc=' + (flow.mode === 'link' ? 'linked' : 'confirmed')), [
          clearFlowCookie,
          ...(await sessionCookie(user, secret, cfg, at)),
        ]);
      }

      const { roles, allowed } = accessOf(claims, ocfg);
      let userRow = await db.prepare('SELECT * FROM users WHERE oidc_iss = ? AND oidc_sub = ?').bind(issNorm, claims.sub).first();
      let user = userRowToObj(userRow);
      if (user) {
        if (user.disabled) {
          await audit(db, request, cfg, 'auth.oidc.denied', { ok: false, user, msg: 'disabled' });
          return finishError(flow, 'disabled');
        }
        if (!allowed) {
          if (gated(ocfg)) await db.prepare('UPDATE users SET sv = sv + 1 WHERE id = ?').bind(user.id).run();
          await audit(db, request, cfg, 'auth.oidc.denied', { ok: false, user, msg: 'group' });
          return finishError(flow, 'group');
        }
      } else {
        if (!allowed) {
          await audit(db, request, cfg, 'auth.oidc.denied', { ok: false, msg: 'group' });
          return finishError(flow, 'group');
        }
        if (ocfg.linkByEmail && emailNorm) {
          const emailRow = await db.prepare('SELECT * FROM users WHERE email = ?').bind(emailNorm).first();
          if (emailRow) {
            user = userRowToObj(emailRow);
            if (user.disabled) return finishError(flow, 'disabled');
            await db.prepare('UPDATE users SET oidc_iss = ?, oidc_sub = ?, oidc_email = ?, oidc_linked = ? WHERE id = ?')
              .bind(issNorm, claims.sub, emailNorm, new Date(at).toISOString(), user.id).run();
            user.oidc = { iss: issNorm, sub: claims.sub, email: emailNorm, linked: new Date(at).toISOString() };
            await audit(db, request, cfg, 'auth.oidc.link', { user, msg: 'email' });
          }
        }
        if (!user) {
          if (cfg.inviteOnly) {
            await audit(db, request, cfg, 'auth.oidc.denied', { ok: false, msg: 'invite' });
            return finishError(flow, 'invite');
          }
          const taken = async n => !!(await db.prepare('SELECT id FROM users WHERE name_key = ?').bind(nameKey(n)).first());
          let baseName = nameFor(claims, () => false);
          let candidate = baseName;
          for (let i = 2; await taken(candidate); i++) candidate = `${baseName.slice(0, 35)} (${i})`;
          const uid = randomBase64Url(12);
          const created = new Date(at).toISOString();
          const countRow = await db.prepare('SELECT COUNT(*) AS c FROM users').first();
          const firstAdmin = cfg.firstUserAdmin && Number(countRow?.c || 0) === 0;
          await db.prepare(
            'INSERT INTO users (id, name, name_key, sv, is_admin, is_owner, oidc_iss, oidc_sub, oidc_email, oidc_linked, created_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(uid, candidate, nameKey(candidate), firstAdmin ? 1 : 0, firstAdmin ? 1 : 0, issNorm, claims.sub, emailNorm, created, created).run();
          user = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(uid).first());
          await audit(db, request, cfg, 'auth.oidc.create', { user });
        }
      }
      await applyRoles(user, roles);
      await audit(db, request, cfg, 'auth.oidc.ok', { user, msg: flow.mode });
      if (flow.mode === 'app') {
        const hcode = randomBase64Url(32);
        await db.prepare('INSERT INTO oidc_handoffs (code, data_json, expires_at) VALUES (?, ?, ?)').bind(
          hcode,
          JSON.stringify({ uid: user.id, challenge: flow.app.challenge, at }),
          Date.now() + HANDOFF_TTL_MS
        ).run();
        return redirect(`${flow.app.ret}?code=${hcode}&astate=${encodeURIComponent(flow.app.astate)}`, [clearFlowCookie]);
      }
      return redirect(webLanding(flow, 'oidc=signed-in'), [clearFlowCookie, ...(await sessionCookie(user, secret, cfg, at))]);
    },

    'POST /api/oidc/app/redeem': async request => {
      const body = await readBody(request);
      if (await throttled(request)) return json(429, { error: 'too many attempts, try again later', code: 'locked' });
      const code = typeof body.code === 'string' ? body.code : '';
      const row = await db.prepare('SELECT * FROM oidc_handoffs WHERE code = ?').bind(code).first();
      if (row) await db.prepare('DELETE FROM oidc_handoffs WHERE code = ?').bind(code).run();
      const h = row && row.expires_at >= Date.now() ? JSON.parse(row.data_json) : null;
      const verifier = typeof body.verifier === 'string' ? body.verifier : '';
      const user = h ? userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(h.uid).first()) : null;
      if (!h || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !timingSafeEqualStr(await sha256Base64Url(verifier), h.challenge) || !user || user.disabled) {
        await strike(request);
        await auditFail(db, request, cfg, 'auth.oidc.fail', { ok: false, msg: 'app-redeem' });
        return json(400, { error: 'that sign-in has expired, try again', code: 'oidc-invalid' });
      }
      await audit(db, request, cfg, 'auth.oidc.app', { user });
      const ownerFlag = await isOwner(user, db, cfg);
      return json(200, { token: await makeSession(user, secret, cfg, 'b', h.at), user: publicUser(user, cfg, ownerFlag) });
    },

    'POST /api/oidc/link': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      if (s.user.oidc) return json(409, { error: 'already linked', code: 'already-linked' });
      const p = await proveOwner(db, request, cfg, s, body, 'oidc-link');
      if (p.error) return p.error;
      const fresh = await sessionOf(request, db, secret, cfg);
      if (!fresh || fresh.user.id !== s.user.id) return json(401, { error: 'not signed in' });
      const ticket = randomBase64Url(32);
      await db.batch([
        db.prepare('DELETE FROM oidc_tickets WHERE user_id = ?').bind(s.user.id),
        db.prepare('INSERT INTO oidc_tickets (ticket, user_id, expires_at) VALUES (?, ?, ?)').bind(ticket, s.user.id, Date.now() + TICKET_TTL_MS),
      ]);
      return json(200, { url: '/api/oidc/start?mode=link&ticket=' + ticket });
    },

    'POST /api/oidc/unlink': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      if (!s.user.oidc) return json(200, { ok: true });
      const other = async u => (await passkeyCount(db, u.id)) + (passwordWayIn(u, cfg) ? 1 : 0);
      const last = () => json(409, { error: 'the provider is the only way into this profile', code: 'last-way-in' });
      if ((await other(s.user)) < 1) return last();
      const p = await proveOwner(db, request, cfg, s, body, 'oidc-unlink');
      if (p.error) return p.error;
      const fresh = await sessionOf(request, db, secret, cfg);
      if (!fresh || fresh.user.id !== s.user.id) return json(401, { error: 'not signed in' });
      if ((await other(fresh.user)) < 1) return last();
      await db.prepare('UPDATE users SET oidc_iss = NULL, oidc_sub = NULL, oidc_email = NULL, oidc_linked = NULL WHERE id = ?').bind(s.user.id).run();
      await applyRoles(fresh.user, { admin: false });
      await audit(db, request, cfg, 'auth.oidc.unlink', { user: fresh.user });
      return json(200, { ok: true });
    },

    'GET /api/admin/oidc': async request => {
      const a = await requireAdmin(request, db, secret, cfg, audit);
      if (a.error) return a.error;
      return json(200, await oidcStatus());
    },

    'POST /api/admin/oidc/check': async request => {
      const a = await requireAdmin(request, db, secret, cfg, audit);
      if (a.error) return a.error;
      let ok = true;
      try { await provider.discover({ force: true }); await provider.jwks({ force: true }); }
      catch { ok = false; }
      await audit(db, request, cfg, 'admin.oidc.check', { user: a.user, ok });
      return json(200, await oidcStatus());
    },
  };
}
