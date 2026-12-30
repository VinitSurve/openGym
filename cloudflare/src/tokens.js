// Scoped API tokens (ogt_), calendar ICS feed, and MCP OAuth 2.1 routes on D1.
import {
  TOKEN_PREFIX, TOKEN_CATEGORIES, TOKEN_DAYS, DEFAULT_DAYS, TOKENS_MAX,
  ScopeError, cleanTokenScopes, grantsNothing, scopedState, mergeScoped, readCategories,
} from '../../api/tokens.js';
import {
  authServerMetadata, protectedResourceMetadata, registerClient,
  isCimdId, cimdClient, startAuthorize, describeRequest, approve, deny,
  basicClientId, exchange, refresh, revocable,
} from '../../api/oauth.js';
import { buildIcs } from '../../api/integrations/calendar.js';
import {
  randomBase64Url, randomHex, sha256Hex, deriveSealKey, sealText, openSealedText,
} from './crypto.js';
import { json, readBody, readForm, text, limitAddress } from './http.js';
import { isPrivateAddr } from './net-guard.js';
import { windowTake } from './rate-limit.js';
import { audit, auditFail } from './audit.js';
import { sessionOf, userRowToObj } from './session.js';
import { readState, readStateMeta, commitState, records } from './data.js';

const DAY = 86400000;
const TOKEN_NAME_CLEAN = v => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 40) || 'API token';
const hashToken = v => sha256Hex('opengym-token:' + v);
const tooMany = secs => json(429, { error: 'too many attempts, try again later', code: 'locked', retryAfter: secs }, { 'Retry-After': String(secs) });

function rowToToken(r) {
  if (!r) return null;
  return {
    id: r.id,
    userId: r.user_id,
    sv: r.sv,
    h: r.token_hash,
    hint: r.hint,
    name: r.name,
    scopes: JSON.parse(r.scopes_json || '{}'),
    kind: r.kind || null,
    seal: r.seal || null,
    connector: r.connector_json ? JSON.parse(r.connector_json) : null,
    aexp: r.aexp || null,
    exp: r.exp || null,
    created: r.created_at,
    used: r.used_at || null,
  };
}

export async function appendShareLog(db, uid, { ev, actor, peer, cat, grantId, msg }) {
  const id = 'l_' + randomBase64Url(6);
  const now = Date.now();
  await db.prepare(
    'INSERT INTO share_log (id, user_id, at, ev, cat, grant_id, actor_json, peer_json, msg) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(
    id, uid, now, ev, cat || null, grantId || null,
    actor ? JSON.stringify(actor) : null,
    peer ? JSON.stringify(peer) : null,
    msg ? String(msg).slice(0, 200) : null
  ).run();
}

async function noteTokenRead(db, t) {
  const day = new Date().toISOString().slice(0, 10);
  const now = Date.now();
  const actor = { kind: 'token', id: t.row.id, name: t.row.name };
  for (const cat of readCategories(t.row.scopes)) {
    const existing = await db.prepare(
      'SELECT id, n FROM share_log WHERE user_id = ? AND ev = ? AND day = ? AND cat = ? AND actor_json LIKE ? LIMIT 1'
    ).bind(t.user.id, 'access', day, cat, `%"id":"${t.row.id}"%`).first();
    if (existing) {
      await db.prepare('UPDATE share_log SET n = ?, last_at = ? WHERE id = ?').bind((existing.n || 1) + 1, now, existing.id).run();
    } else {
      await db.prepare(
        'INSERT INTO share_log (id, user_id, at, ev, day, cat, actor_json, n, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)'
      ).bind('l_' + randomBase64Url(6), t.user.id, now, 'access', day, cat, JSON.stringify(actor), now).run();
    }
  }
}

async function findTokenD1(db, tok, now = Date.now()) {
  if (typeof tok !== 'string' || !tok.startsWith(TOKEN_PREFIX) || tok.length !== TOKEN_PREFIX.length + 43) return null;
  const h = await hashToken(tok);
  const row = rowToToken(await db.prepare('SELECT * FROM api_tokens WHERE token_hash = ?').bind(h).first());
  if (!row || (row.exp && row.exp <= now) || (row.aexp && row.aexp <= now)) return null;
  const user = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(row.userId).first());
  if (!user || user.disabled || (user.sv || 0) !== row.sv) return null;
  return { row, user };
}

async function listTokensD1(db, user, now = Date.now()) {
  const { results } = await db.prepare(
    'SELECT * FROM api_tokens WHERE user_id = ? AND sv = ? AND (exp IS NULL OR exp > ?) ORDER BY created_at ASC'
  ).bind(user.id, user.sv || 0, now).all();
  return (results || []).map(rowToToken).map(r => ({
    id: r.id,
    name: r.name,
    hint: r.hint,
    scopes: { ...r.scopes },
    created: r.created,
    exp: r.exp || null,
    used: r.used || null,
    ...(r.kind ? { kind: r.kind } : {}),
    ...(r.connector ? { connector: { assistant: r.connector.assistant || 'other', client: r.connector.name || '' } } : {}),
  }));
}

async function createTokenD1(db, user, { name, scopes, days, kind, evictConnector = false }, now = Date.now()) {
  await db.prepare('DELETE FROM api_tokens WHERE (exp IS NOT NULL AND exp <= ?) OR (user_id = ? AND sv != ?)').bind(now, user.id, user.sv || 0).run();
  const clean = cleanTokenScopes(scopes);
  if (grantsNothing(clean)) throw new ScopeError(400, 'nothing-granted', 'a token needs at least one thing it may see');
  const { results } = await db.prepare('SELECT * FROM api_tokens WHERE user_id = ?').bind(user.id).all();
  const mine = (results || []).map(rowToToken);
  if (mine.length >= TOKENS_MAX && evictConnector) {
    const old = mine.filter(r => !!r.connector).sort((a, b) => (a.used || a.created) - (b.used || b.created))[0];
    if (old) await db.prepare('DELETE FROM api_tokens WHERE id = ?').bind(old.id).run();
  }
  const countRow = await db.prepare('SELECT COUNT(*) AS c FROM api_tokens WHERE user_id = ?').bind(user.id).first();
  if (Number(countRow?.c || 0) >= TOKENS_MAX) {
    throw new ScopeError(409, 'too-many', `at most ${TOKENS_MAX} tokens per profile: revoke one first`);
  }
  const d = days == null ? DEFAULT_DAYS : Number(days);
  if (!TOKEN_DAYS.includes(d)) throw new ScopeError(400, 'bad-days', 'days must be one of ' + TOKEN_DAYS.join(', '));
  const token = TOKEN_PREFIX + randomBase64Url(32);
  const row = {
    id: 't_' + randomHex(6),
    userId: user.id,
    sv: user.sv || 0,
    h: await hashToken(token),
    hint: token.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + 6),
    name: TOKEN_NAME_CLEAN(name),
    scopes: clean,
    created: now,
    exp: d ? now + d * DAY : null,
    used: null,
    ...(kind ? { kind } : {}),
  };
  await db.prepare(
    'INSERT INTO api_tokens (id, user_id, sv, token_hash, hint, name, scopes_json, kind, exp, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(row.id, row.userId, row.sv, row.h, row.hint, row.name, JSON.stringify(row.scopes), row.kind || null, row.exp, row.created).run();
  return { token, row };
}

export function wellKnownPath(p, cfg) {
  if (!cfg.appBase || !p.startsWith('/.well-known/')) return p;
  for (const doc of ['oauth-authorization-server', 'openid-configuration', 'oauth-protected-resource']) {
    const at = '/.well-known/' + doc + cfg.appBase;
    if (p === at) return '/.well-known/' + doc;
    if (p === at + '/mcp') return '/.well-known/' + doc + '/mcp';
  }
  return p;
}

export function tokenRoutes({ db, secret, cfg, onAfterWrite }) {
  if (!cfg.apiTokens) return {};

  async function tokenAuth(request) {
    const auth = request.headers.get('authorization') || '';
    const tok = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const found = tok.startsWith(TOKEN_PREFIX) ? await findTokenD1(db, tok) : null;
    if (!found || found.row.kind) {
      await auditFail(db, request, cfg, 'auth.token.fail', { ok: false, msg: tok ? 'token-invalid' : 'no-token' });
      return {
        error: json(401, { error: 'token not accepted', code: 'token-invalid' }, { 'WWW-Authenticate': 'Bearer error="invalid_token"' }),
      };
    }
    const wait = await windowTake(db, `tokr:${found.row.id}`, cfg.tokenReadsPerMin, 60000);
    if (wait) return { error: tooMany(wait) };
    const now = Date.now();
    if (!found.row.used || now - found.row.used >= 60000) {
      await db.prepare('UPDATE api_tokens SET used_at = ? WHERE id = ?').bind(now, found.row.id).run();
    }
    return found;
  }

  async function calView(user) {
    const now = Date.now();
    const row = rowToToken(
      await db.prepare('SELECT * FROM api_tokens WHERE user_id = ? AND kind = ? AND (exp IS NULL OR exp > ?) LIMIT 1')
        .bind(user.id, 'calendar', now).first()
    );
    if (!row || row.sv !== (user.sv || 0)) return { on: false };
    let token = null;
    if (row.seal) {
      const key = await deriveSealKey(secret);
      token = await openSealedText(key, row.seal, 'calendar:' + row.id);
    }
    const calUrl = cfg.appOrigin + '/api/calendar/' + token + '.ics';
    return {
      on: true,
      id: row.id,
      done: row.scopes?.workouts === 'view',
      created: row.created,
      used: row.used || null,
      ...(token ? { url: calUrl } : {}),
    };
  }

  const r = {
    'GET /api/tokens': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      return json(200, {
        tokens: await listTokensD1(db, s.user),
        categories: TOKEN_CATEGORIES,
        days: TOKEN_DAYS,
        defaultDays: DEFAULT_DAYS,
        mcp: cfg.mcpOn,
      });
    },

    'POST /api/tokens': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      let made;
      try {
        made = await createTokenD1(db, s.user, { name: text(body.name), scopes: body.scopes, days: body.days });
      } catch (e) {
        if (e instanceof ScopeError) return json(e.status, { error: e.message, code: e.code });
        throw e;
      }
      await audit(db, request, cfg, 'auth.token.create', { user: s.user, msg: made.row.name });
      await appendShareLog(db, s.user.id, {
        ev: 'token.create',
        actor: { kind: 'self', id: s.user.id, name: '' },
        peer: { kind: 'token', id: made.row.id, name: made.row.name },
        msg: Object.entries(made.row.scopes || {}).filter(([, v]) => v !== 'off').map(([k, v]) => k + ':' + v).join(' '),
      });
      return json(200, { token: made.token, tokens: await listTokensD1(db, s.user), id: made.row.id });
    },

    'POST /api/tokens/revoke': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      const id = text(body.id) || null;
      const { results } = id
        ? await db.prepare('SELECT * FROM api_tokens WHERE user_id = ? AND id = ?').bind(s.user.id, id).all()
        : await db.prepare('SELECT * FROM api_tokens WHERE user_id = ?').bind(s.user.id).all();
      const gone = (results || []).map(rowToToken);
      if (gone.length) {
        if (id) await db.prepare('DELETE FROM api_tokens WHERE user_id = ? AND id = ?').bind(s.user.id, id).run();
        else await db.prepare('DELETE FROM api_tokens WHERE user_id = ?').bind(s.user.id).run();
        await audit(db, request, cfg, 'auth.token.revoke', { user: s.user, msg: gone.length === 1 ? gone[0].name : `${gone.length} tokens` });
        for (const row of gone) {
          await appendShareLog(db, s.user.id, {
            ev: 'token.end',
            actor: { kind: 'self', id: s.user.id, name: '' },
            peer: { kind: 'token', id: row.id, name: row.name },
          });
        }
      }
      return json(200, { ok: true, revoked: gone.length, tokens: await listTokensD1(db, s.user) });
    },

    /* ---------- Calendar feed ---------- */
    'GET /api/calendar': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      return json(200, await calView(s.user));
    },

    'POST /api/calendar': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      const done = body.done === true;
      const scopes = { plans: 'view', workouts: done ? 'view' : 'off' };
      const cur = rowToToken(
        await db.prepare('SELECT * FROM api_tokens WHERE user_id = ? AND kind = ? AND (exp IS NULL OR exp > ?) LIMIT 1')
          .bind(s.user.id, 'calendar', Date.now()).first()
      );
      if (cur && cur.sv === (s.user.sv || 0) && body.renew !== true) {
        const nextScopes = { ...cur.scopes, ...scopes };
        await db.prepare('UPDATE api_tokens SET scopes_json = ? WHERE id = ?').bind(JSON.stringify(nextScopes), cur.id).run();
        return json(200, await calView(s.user));
      }
      const { results: oldCal } = await db.prepare('SELECT * FROM api_tokens WHERE user_id = ? AND kind = ?').bind(s.user.id, 'calendar').all();
      await db.prepare('DELETE FROM api_tokens WHERE user_id = ? AND kind = ?').bind(s.user.id, 'calendar').run();
      let made;
      try {
        made = await createTokenD1(db, s.user, { name: 'Calendar feed', scopes, days: 0, kind: 'calendar' });
      } catch (e) {
        if (e instanceof ScopeError) return json(e.status, { error: e.message, code: e.code });
        throw e;
      }
      const key = await deriveSealKey(secret);
      const seal = await sealText(key, made.token, 'calendar:' + made.row.id);
      await db.prepare('UPDATE api_tokens SET seal = ? WHERE id = ?').bind(seal, made.row.id).run();
      await audit(db, request, cfg, 'auth.token.create', { user: s.user, msg: made.row.name });
      for (const row of (oldCal || []).map(rowToToken)) {
        await appendShareLog(db, s.user.id, { ev: 'token.end', actor: { kind: 'self', id: s.user.id, name: '' }, peer: { kind: 'token', id: row.id, name: row.name } });
      }
      await appendShareLog(db, s.user.id, { ev: 'token.create', actor: { kind: 'self', id: s.user.id, name: '' }, peer: { kind: 'token', id: made.row.id, name: made.row.name } });
      return json(200, await calView(s.user));
    },

    'POST /api/calendar/revoke': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const { results } = await db.prepare('SELECT * FROM api_tokens WHERE user_id = ? AND kind = ?').bind(s.user.id, 'calendar').all();
      if (results?.length) {
        await db.prepare('DELETE FROM api_tokens WHERE user_id = ? AND kind = ?').bind(s.user.id, 'calendar').run();
        const row = rowToToken(results[0]);
        await audit(db, request, cfg, 'auth.token.revoke', { user: s.user, msg: row.name });
        await appendShareLog(db, s.user.id, { ev: 'token.end', actor: { kind: 'self', id: s.user.id, name: '' }, peer: { kind: 'token', id: row.id, name: row.name } });
      }
      return json(200, { on: false });
    },

    'GET /api/calendar/{token}.ics': async (request, params) => {
      const found = await findTokenD1(db, params.calToken);
      if (!found || found.row.kind !== 'calendar') {
        await auditFail(db, request, cfg, 'auth.token.fail', { ok: false, msg: 'token-invalid' });
        return json(404, { error: 'not found' });
      }
      const wait = await windowTake(db, `tokr:${found.row.id}`, cfg.tokenReadsPerMin, 60000);
      if (wait) return tooMany(wait);
      const now = Date.now();
      if (!found.row.used || now - found.row.used >= 60000) {
        await db.prepare('UPDATE api_tokens SET used_at = ? WHERE id = ?').bind(now, found.row.id).run();
      }
      const state = await readState(db, found.user.id);
      const ics = buildIcs(state ? scopedState(state, found.row.scopes) : {}, {
        uid: found.user.id,
        done: found.row.scopes?.workouts === 'view',
        tz: state?.reminder?.tz,
        name: found.user.name || '',
      });
      return new Response(ics, {
        status: 200,
        headers: {
          'Content-Type': 'text/calendar; charset=utf-8',
          'Cache-Control': 'private, max-age=900',
          'Content-Disposition': 'inline; filename="opengym.ics"',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    },

    /* ---------- Scoped token read/write ---------- */
    'GET /api/token/me': async request => {
      const t = await tokenAuth(request);
      if (t.error) return t.error;
      return json(200, {
        user: { id: t.user.id, name: t.user.name || '' },
        token: { id: t.row.id, name: t.row.name, scopes: { ...t.row.scopes }, exp: t.row.exp || null },
      });
    },

    'GET /api/token/data': async request => {
      const t = await tokenAuth(request);
      if (t.error) return t.error;
      const state = await readState(db, t.user.id);
      await noteTokenRead(db, t);
      return json(200, {
        state: state ? scopedState(state, t.row.scopes) : null,
        rev: state?._rev || 0,
        ...(state?._wid ? { wid: state._wid } : {}),
      });
    },

    'GET /api/token/data/rev': async request => {
      const t = await tokenAuth(request);
      if (t.error) return t.error;
      const meta = await readStateMeta(db, t.user.id);
      return json(200, { rev: meta?.rev || 0, ...(meta?.wid ? { wid: meta.wid } : {}) });
    },

    'PUT /api/token/data': async request => {
      const t = await tokenAuth(request);
      if (t.error) return t.error;
      const body = await readBody(request);
      if (!body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
        return json(400, { error: 'state required' });
      }
      if (!Number.isInteger(body.baseRev)) {
        return json(400, { error: 'baseRev required: write over the revision you read', code: 'base-rev' });
      }
      const cur = await readState(db, t.user.id);
      if (!cur) return json(409, { error: 'this profile has not synced from a device yet', code: 'not-synced' });
      const curRev = cur._rev || 0;
      if (body.baseRev !== curRev || (typeof body.baseWid === 'string' && cur._wid && body.baseWid !== cur._wid)) {
        return json(409, { error: 'conflict', rev: curRev, state: scopedState(cur, t.row.scopes), ...(cur._wid ? { wid: cur._wid } : {}) });
      }
      let merged;
      try {
        merged = mergeScoped(cur, body.state, t.row.scopes);
      } catch (e) {
        if (e instanceof ScopeError) {
          await auditFail(db, request, cfg, 'token.denied', { ok: false, user: t.user, msg: t.row.name });
          return json(e.status, { error: e.message, code: e.code });
        }
        throw e;
      }
      if (!merged.touched.length) {
        return json(200, { ok: true, unchanged: true, rev: curRev, ...(cur._wid ? { wid: cur._wid } : {}) });
      }
      const next = merged.next;
      const list = v => v == null || Array.isArray(v);
      if (!list(next.workouts) || !list(next.routines)) return json(400, { error: 'invalid state' });
      for (const k of ['workouts', 'routines']) if (Array.isArray(next[k])) next[k] = records(next[k]);
      const wait = await windowTake(db, `tokw:${t.row.id}`, cfg.tokenWritesPerHour, 3600000);
      if (wait) return tooMany(wait);
      const done = await commitState(db, cfg, t.user.id, cur, next, { overRead: true, stamped: false, onAfterWrite });
      if (done.status === 200) {
        await audit(db, request, cfg, 'token.write', { user: t.user, msg: `${t.row.name}: ${merged.touched.join(', ')}` });
        for (const cat of merged.touched) {
          await appendShareLog(db, t.user.id, { ev: 'token.write', actor: { kind: 'token', id: t.row.id, name: t.row.name }, cat });
        }
      }
      return json(done.status, done.body);
    },
  };

  if (cfg.mcpOn) {
    const oauthOrigin = cfg.appOrigin;
    const mcpResource = oauthOrigin + '/mcp';
    const oauthJson = (status, body) => new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache' },
    });
    const oauthBudget = async request => {
      const wait = await windowTake(db, 'oauth:' + limitAddress(request), cfg.oauthAnonPerMin, 60000);
      return wait ? tooMany(wait) : null;
    };
    const meta = () => json(200, authServerMetadata(oauthOrigin));
    const resource = () => json(200, protectedResourceMetadata(oauthOrigin));

    Object.assign(r, {
      'GET /.well-known/oauth-authorization-server': meta,
      'GET /.well-known/openid-configuration': meta,
      'GET /.well-known/oauth-protected-resource': resource,
      'GET /.well-known/oauth-protected-resource/mcp': resource,

      'POST /api/oauth/register': async request => {
        const w = await oauthBudget(request);
        if (w) return w;
        const body = await readBody(request).catch(() => ({}));
        const mockDb = { oauthClients: [] };
        const res = registerClient(mockDb, body);
        if (res.status === 201) {
          const c = mockDb.oauthClients[0];
          await db.prepare('INSERT INTO oauth_clients (id, name, redirects_json, grants_json, created_at, used_at) VALUES (?, ?, ?, ?, ?, NULL)')
            .bind(c.id, c.name, JSON.stringify(c.redirects), JSON.stringify(c.grants), c.created).run();
        }
        return json(res.status, res.body);
      },

      'GET /api/oauth/authorize': async request => {
        const w = await oauthBudget(request);
        if (w) return w;
        const q = new URL(request.url).searchParams;
        const opts = { issuer: oauthOrigin, resource: mcpResource };
        const cid = q.get('client_id') || '';
        if (isCimdId(cid)) {
          let c;
          try {
            const u = new URL(cid);
            if (isPrivateAddr(u.hostname)) throw new Error('blocked');
            const resp = await fetch(cid, { headers: { Accept: 'application/json', 'User-Agent': 'openGym' }, redirect: 'error' });
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            const txt = await resp.text();
            if (txt.length > 5120) throw new Error('too large');
            c = cimdClient(cid, JSON.parse(txt));
          } catch (e) {
            c = { ok: false, error: e.message || 'fetch failed' };
          }
          if (!c.ok) return new Response('openGym could not start this sign-in: ' + c.error, { status: 400, headers: { 'Cache-Control': 'no-store' } });
          opts.client = c.client;
        }
        const { results } = await db.prepare('SELECT * FROM oauth_clients').all();
        const mockDb = {
          oauthClients: (results || []).map(c => ({
            id: c.id, name: c.name, redirects: JSON.parse(c.redirects_json), grants: JSON.parse(c.grants_json), created: c.created_at, used: c.used_at,
          })),
        };
        const pending = new Map();
        const out = startAuthorize(mockDb, q, pending, Date.now(), opts);
        if (out.ok) {
          await db.prepare('INSERT INTO oauth_requests (id, data_json, expires_at) VALUES (?, ?, ?)').bind(
            out.request.id, JSON.stringify(out.request), out.request.at + 10 * 60000
          ).run();
          return Response.redirect(`${oauthOrigin}/#/connect/${out.request.id}`, 302);
        }
        if (out.redirect) return Response.redirect(out.redirect, 302);
        return new Response('openGym could not start this sign-in: ' + out.error, { status: 400, headers: { 'Cache-Control': 'no-store' } });
      },

      'GET /api/oauth/request': async request => {
        const s = await sessionOf(request, db, secret, cfg);
        if (!s) return json(401, { error: 'not signed in' });
        const id = new URL(request.url).searchParams.get('id') || '';
        const row = await db.prepare('SELECT * FROM oauth_requests WHERE id = ?').bind(id).first();
        if (!row || row.expires_at < Date.now()) {
          return json(404, { error: 'this sign-in has expired; start it again from the assistant', code: 'expired' });
        }
        const reqObj = JSON.parse(row.data_json);
        const pending = new Map([[id, reqObj]]);
        const d = describeRequest(pending, id);
        if (!d) return json(404, { error: 'this sign-in has expired; start it again from the assistant', code: 'expired' });
        return json(200, d);
      },

      'POST /api/oauth/approve': async request => {
        const s = await sessionOf(request, db, secret, cfg);
        if (!s) return json(401, { error: 'not signed in' });
        const body = await readBody(request);
        const id = text(body.id);
        const row = await db.prepare('SELECT * FROM oauth_requests WHERE id = ?').bind(id).first();
        if (!row || row.expires_at < Date.now()) {
          return json(400, { error: 'this sign-in has expired; start it again from the assistant', code: 'expired' });
        }
        const reqObj = JSON.parse(row.data_json);
        const pending = new Map([[id, reqObj]]);
        const codes = new Map();
        try {
          const made = await createTokenD1(db, s.user, {
            name: `${reqObj.clientName} (connector)`,
            scopes: body.scopes,
            days: body.days,
            evictConnector: true,
          });
          const out = approve(pending, codes, id, { scopes: body.scopes, days: body.days }, () => ({
            value: made.token,
            scopes: made.row.scopes,
            expiresIn: made.row.exp ? Math.round((made.row.exp - Date.now()) / 1000) : null,
            row: made.row,
          }));
          if (!out.ok) return json(out.status, { error: out.error, code: 'expired' });
          await db.prepare('UPDATE api_tokens SET connector_json = ?, aexp = ? WHERE id = ?').bind(
            JSON.stringify(made.row.connector || null),
            made.row.aexp || null,
            made.row.id
          ).run();
          const [codeKey, codeVal] = [...codes.entries()][0];
          await db.batch([
            db.prepare('DELETE FROM oauth_requests WHERE id = ?').bind(id),
            db.prepare('INSERT INTO oauth_codes (code, data_json, expires_at) VALUES (?, ?, ?)').bind(codeKey, JSON.stringify(codeVal), Date.now() + 10 * 60000),
          ]);
          await audit(db, request, cfg, 'auth.token.create', { user: s.user, msg: made.row.name });
          await appendShareLog(db, s.user.id, { ev: 'token.create', actor: { kind: 'self', id: s.user.id, name: '' }, peer: { kind: 'token', id: made.row.id, name: made.row.name } });
          return json(200, { redirect: out.redirect });
        } catch (e) {
          if (e instanceof ScopeError) return json(e.status, { error: e.message, code: e.code });
          throw e;
        }
      },

      'POST /api/oauth/deny': async request => {
        const s = await sessionOf(request, db, secret, cfg);
        if (!s) return json(401, { error: 'not signed in' });
        const body = await readBody(request);
        const id = text(body.id);
        const row = await db.prepare('SELECT * FROM oauth_requests WHERE id = ?').bind(id).first();
        if (!row) return json(400, { error: 'this sign-in has expired', code: 'expired' });
        await db.prepare('DELETE FROM oauth_requests WHERE id = ?').bind(id).run();
        const pending = new Map([[id, JSON.parse(row.data_json)]]);
        const out = deny(pending, id);
        return json(200, { redirect: out.redirect });
      },

      'POST /api/oauth/token': async request => {
        const form = await readForm(request);
        if (!form.get('client_id')) {
          const id = basicClientId(request.headers.get('authorization'));
          if (id) form.set('client_id', id);
        }
        if (form.get('grant_type') === 'refresh_token') {
          const { results: tokRows } = await db.prepare('SELECT * FROM api_tokens WHERE connector_json IS NOT NULL').all();
          const { results: userRows } = await db.prepare('SELECT * FROM users').all();
          const { results: clientRows } = await db.prepare('SELECT * FROM oauth_clients').all();
          const mockDb = {
            apiTokens: (tokRows || []).map(rowToToken),
            oauthClients: (clientRows || []).map(c => ({ id: c.id, name: c.name, redirects: JSON.parse(c.redirects_json), grants: JSON.parse(c.grants_json), created: c.created_at, used: c.used_at })),
          };
          const usersById = new Map((userRows || []).map(u => [u.id, userRowToObj(u)]));
          const out = refresh(mockDb, form, uid => usersById.get(uid) || null);
          if (out.changed) {
            const keptIds = new Set(mockDb.apiTokens.map(t => t.id));
            for (const orig of tokRows || []) {
              if (!keptIds.has(orig.id)) {
                await db.prepare('DELETE FROM api_tokens WHERE id = ?').bind(orig.id).run();
              } else {
                const updated = mockDb.apiTokens.find(t => t.id === orig.id);
                if (updated) {
                  await db.prepare('UPDATE api_tokens SET token_hash = ?, hint = ?, connector_json = ?, aexp = ? WHERE id = ?')
                    .bind(updated.h, updated.hint, JSON.stringify(updated.connector), updated.aexp || null, updated.id).run();
                }
              }
            }
          }
          return oauthJson(out.status, out.body);
        }
        const code = form.get('code') || '';
        const row = await db.prepare('SELECT * FROM oauth_codes WHERE code = ?').bind(code).first();
        if (row) await db.prepare('DELETE FROM oauth_codes WHERE code = ?').bind(code).run();
        const codes = row ? new Map([[code, JSON.parse(row.data_json)]]) : new Map();
        const clientRow = form.get('client_id') ? await db.prepare('SELECT * FROM oauth_clients WHERE id = ?').bind(form.get('client_id')).first() : null;
        const mockDb = {
          oauthClients: clientRow ? [{ id: clientRow.id, name: clientRow.name, redirects: JSON.parse(clientRow.redirects_json), grants: JSON.parse(clientRow.grants_json), created: clientRow.created_at, used: clientRow.used_at }] : [],
        };
        const out = exchange(codes, form, mockDb);
        if (out.status === 200 && clientRow) {
          await db.prepare('UPDATE oauth_clients SET used_at = ? WHERE id = ?').bind(Date.now(), clientRow.id).run();
        }
        return oauthJson(out.status, out.body);
      },

      'POST /api/oauth/revoke': async request => {
        const form = await readForm(request);
        const tokVal = form.get('token') || '';
        const { results } = await db.prepare('SELECT * FROM api_tokens WHERE connector_json IS NOT NULL').all();
        const mockDb = { apiTokens: (results || []).map(rowToToken) };
        const hit = revocable(mockDb, tokVal, v => {
          return mockDb.apiTokens.find(r => r.h === v) || null;
        }) || (tokVal.startsWith(TOKEN_PREFIX) ? (await findTokenD1(db, tokVal))?.row : null);
        if (hit && hit.connector) {
          await db.prepare('DELETE FROM api_tokens WHERE id = ?').bind(hit.id).run();
          await appendShareLog(db, hit.userId, { ev: 'token.end', actor: { kind: 'self', id: hit.userId, name: '' }, peer: { kind: 'token', id: hit.id, name: hit.name } });
        }
        return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
      },
    });
  }

  return r;
}
