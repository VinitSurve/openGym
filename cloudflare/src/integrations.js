// Integrations hub (webhook + Strava + D1 outbox) for Cloudflare Workers.
import { detectEvents, eventData, envelope, testData, EVENTS } from '../../api/integrations/events.js';
import { stravaProvider } from '../../api/integrations/providers/strava.js';
import { MAX_ATTEMPTS, BASE_MS, CAP_MS, RETRY_AFTER_CAP_MS, DONE_KEEP_MS, FAILED_MAX, PAYLOAD_MAX, backoffDelay } from '../../api/integrations/outbox.js';
import {
  deriveSealKey, sealText, openSealedText, randomBase64Url, randomHex, toHex,
  hmacSign, hmacVerify,
} from './crypto.js';
import { json, readBody } from './http.js';
import { outboundUrlError } from './net-guard.js';
import { windowTake } from './rate-limit.js';
import { audit } from './audit.js';
import { sessionOf } from './session.js';

const enc = new TextEncoder();
const MAX_CONNECTIONS = 20;
const LOG_MAX = 50;
const OAUTH_STATE_MS = 10 * 60_000;

const newId = prefix => `${prefix}_${randomHex(8)}`;
const maskUrl = raw => {
  try {
    const u = new URL(raw);
    const p = u.pathname === '/' ? '' : u.pathname.slice(0, 12) + (u.pathname.length > 12 ? '…' : '');
    return u.origin + p;
  } catch {
    return '';
  }
};

function cleanEvents(list, allowed) {
  const out = [...new Set((Array.isArray(list) ? list : []).filter(e => allowed.includes(e)))];
  return out.length ? out : ['workout.finished'];
}

async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message))));
}

function workerWebhookProvider() {
  const events = EVENTS.slice();
  return {
    id: 'webhook',
    kind: 'webhook',
    category: 'fitness',
    events,
    max: 5,
    configured: () => true,
    connect(input) {
      const urlErr = outboundUrlError(input?.url);
      if (urlErr) throw Object.assign(new Error(urlErr), { status: 400, code: 'bad-url' });
      const label = String(input?.label || '').trim().slice(0, 60) || new URL(String(input.url).trim()).hostname;
      const signingSecret = 'whsec_' + randomBase64Url(24);
      return {
        label,
        events: cleanEvents(input?.events, events),
        info: { url: maskUrl(String(input.url).trim()) },
        secrets: { url: String(input.url).trim(), secret: signingSecret },
        reveal: { secret: signingSecret },
      };
    },
    update(input, rec) {
      const patch = {};
      if (typeof input?.label === 'string' && input.label.trim()) patch.label = input.label.trim().slice(0, 60);
      if (Array.isArray(input?.events)) patch.events = cleanEvents(input.events, events);
      if (typeof input?.paused === 'boolean') patch.paused = input.paused;
      if (!Object.keys(patch).length && rec) return {};
      return patch;
    },
    async deliver(job, reveal) {
      const url = await reveal('url');
      const whSecret = await reveal('secret');
      if (!url || !whSecret) return { ok: false, retry: false, code: 'sealed', msg: 'Its settings cannot be read any more.' };
      const urlErr = outboundUrlError(url);
      if (urlErr) return { ok: false, retry: false, code: 'blocked', msg: urlErr };
      const body = JSON.stringify(job.payload);
      const t = Math.floor(Date.now() / 1000);
      const sig = await hmacSha256Hex(whSecret, `${t}.${body}`);
      const started = Date.now();
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'openGym-Worker/1.4.7',
            'X-OpenGym-Event': job.payload?.type || job.ev,
            'X-OpenGym-Delivery': job.id,
            'X-OpenGym-Signature': `t=${t},v1=${sig}`,
          },
          body,
          redirect: 'error',
        });
        const ms = Date.now() - started;
        if (res.ok) return { ok: true, status: res.status, ms };
        const retry = res.status === 429 || res.status >= 500;
        const ra = Number(res.headers.get('retry-after'));
        return {
          ok: false,
          retry,
          retryAfterMs: Number.isFinite(ra) && ra > 0 ? Math.min(RETRY_AFTER_CAP_MS, ra * 1000) : 0,
          status: res.status,
          ms,
          code: 'http-' + res.status,
          msg: `HTTP ${res.status}`,
        };
      } catch (e) {
        return { ok: false, retry: true, ms: Date.now() - started, code: 'network', msg: e?.message || 'network error' };
      }
    },
  };
}

export function getProviders(env, cfg) {
  const all = {
    webhook: workerWebhookProvider(),
    strava: stravaProvider({ env, fetchFn: (...a) => fetch(...a) }),
  };
  const active = {};
  for (const id of cfg.integrations) {
    if (all[id] && all[id].configured(env)) active[id] = all[id];
  }
  return active;
}

function rowToRec(r) {
  return {
    id: r.id,
    uid: r.user_id,
    provider: r.provider,
    label: r.label,
    events: JSON.parse(r.events_json || '[]'),
    paused: !!r.paused,
    secrets: JSON.parse(r.secrets_json || '{}'),
    info: JSON.parse(r.info_json || '{}'),
    status: r.status,
    failures: r.failures || 0,
    lastOk: r.last_ok || null,
    lastError: r.last_error_json ? JSON.parse(r.last_error_json) : null,
    log: JSON.parse(r.log_json || '[]'),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

async function sealMap(secret, uid, connId, map) {
  const key = await deriveSealKey(secret);
  const out = {};
  for (const [k, v] of Object.entries(map || {})) {
    out[k] = await sealText(key, v, `${uid}:${connId}:${k}`);
  }
  return out;
}

async function revealSecret(secret, uid, rec, name) {
  const blob = rec?.secrets?.[name];
  if (!blob) return null;
  const key = await deriveSealKey(secret);
  return openSealedText(key, blob, `${uid}:${rec.id}:${name}`);
}

async function settleJob(db, rec, ev, res, final, now = Date.now()) {
  const log = [...rec.log, { at: now, ev, ok: !!res?.ok, ...(res?.status != null ? { status: res.status } : {}), ...(res?.ms != null ? { ms: res.ms } : {}), ...(res?.ok ? {} : { msg: String(res?.msg || '').slice(0, 160) }) }].slice(-LOG_MAX);
  let status = rec.status;
  let failures = rec.failures;
  let lastOk = rec.lastOk;
  let lastError = rec.lastError;
  let paused = rec.paused;
  if (res?.ok) {
    status = 'ok';
    failures = 0;
    lastOk = now;
    lastError = null;
  } else {
    failures = (failures || 0) + 1;
    lastError = { at: now, msg: String(res?.msg || 'Delivery failed.').slice(0, 160), code: res?.code || 'error' };
    if (final || res?.gone) status = 'attention';
    if (res?.gone) paused = true;
  }
  await db.prepare(
    'UPDATE integrations SET log_json = ?, status = ?, failures = ?, last_ok = ?, last_error_json = ?, paused = ?, updated_at = ? WHERE id = ? AND user_id = ?'
  ).bind(JSON.stringify(log), status, failures, lastOk, lastError ? JSON.stringify(lastError) : null, paused ? 1 : 0, now, rec.id, rec.uid).run();
}

export async function processIntegrationOutbox(db, env, cfg, secret, now = Date.now()) {
  const providers = getProviders(env, cfg);
  if (!Object.keys(providers).length) return;
  await db.prepare('DELETE FROM integration_done WHERE done_at < ?').bind(now - DONE_KEEP_MS).run();

  const { results: due } = await db.prepare(
    'SELECT * FROM integration_outbox WHERE status = ? AND next_at <= ? ORDER BY next_at ASC LIMIT 20'
  ).bind('queued', now).all();

  for (const jobRow of due || []) {
    const p = providers[jobRow.provider];
    const recRow = await db.prepare('SELECT * FROM integrations WHERE id = ? AND user_id = ?').bind(jobRow.conn_id, jobRow.user_id).first();
    if (!p || !recRow) {
      await db.prepare('DELETE FROM integration_outbox WHERE id = ?').bind(jobRow.id).run();
      continue;
    }
    const rec = rowToRec(recRow);
    if (rec.paused) {
      await db.prepare('UPDATE integration_outbox SET next_at = ? WHERE id = ?').bind(now + 3600_000, jobRow.id).run();
      continue;
    }
    const job = { id: jobRow.id, key: jobRow.job_key, uid: jobRow.user_id, conn: jobRow.conn_id, provider: jobRow.provider, ev: jobRow.ev, payload: JSON.parse(jobRow.payload_json) };
    const reveal = name => revealSecret(secret, rec.uid, rec, name);
    const extras = {
      info: { ...rec.info },
      async reseal(map) {
        const nextSecrets = { ...rec.secrets, ...(await sealMap(secret, rec.uid, rec.id, map)) };
        await db.prepare('UPDATE integrations SET secrets_json = ? WHERE id = ?').bind(JSON.stringify(nextSecrets), rec.id).run();
      },
    };
    let res;
    try { res = await p.deliver(job, reveal, extras); }
    catch (e) { res = { ok: false, retry: true, msg: e?.message || 'delivery failed' }; }

    const attempts = (jobRow.attempts || 0) + 1;
    if (res?.ok) {
      await db.batch([
        db.prepare('DELETE FROM integration_outbox WHERE id = ?').bind(jobRow.id),
        db.prepare('INSERT OR REPLACE INTO integration_done (job_key, done_at) VALUES (?, ?)').bind(jobRow.job_key, now),
      ]);
      await settleJob(db, rec, jobRow.ev, res, true, now);
    } else {
      const final = !res?.retry || attempts >= MAX_ATTEMPTS;
      if (final) {
        await db.prepare('UPDATE integration_outbox SET status = ?, attempts = ?, failed_at = ?, msg = ? WHERE id = ?')
          .bind('failed', attempts, now, String(res?.msg || '').slice(0, 160), jobRow.id).run();
      } else {
        const after = Math.min(RETRY_AFTER_CAP_MS, Math.max(0, res?.retryAfterMs || 0));
        const nextAt = now + Math.max(backoffDelay(attempts), after);
        await db.prepare('UPDATE integration_outbox SET attempts = ?, next_at = ?, msg = ? WHERE id = ?')
          .bind(attempts, nextAt, String(res?.msg || '').slice(0, 160), jobRow.id).run();
      }
      await settleJob(db, rec, jobRow.ev, res, final, now);
    }
  }
}

export async function enqueueIntegrationEvents(db, env, cfg, uid, prevState, nextState, extra = {}) {
  const providers = getProviders(env, cfg);
  if (!Object.keys(providers).length) return;
  const { results } = await db.prepare('SELECT * FROM integrations WHERE user_id = ?').bind(uid).all();
  if (!results?.length) return;

  const events = detectEvents(prevState, nextState, extra);
  if (!events.length) return;
  const now = Date.now();
  const recs = results.map(rowToRec).filter(r => providers[r.provider] && !r.paused);

  for (const e of events) {
    const data = eventData(e.type, e, { next: nextState, prev: prevState });
    for (const r of recs) {
      if (!r.events.includes(e.type)) continue;
      const key = `${r.provider}:${r.id}:${e.type}:${e.entityId}`;
      const seenDone = await db.prepare('SELECT 1 FROM integration_done WHERE job_key = ?').bind(key).first();
      const seenOutbox = await db.prepare('SELECT 1 FROM integration_outbox WHERE job_key = ?').bind(key).first();
      if (seenDone || seenOutbox) continue;
      const id = newId('evt');
      const payload = envelope({ id, type: e.type, data, at: now });
      const bodyStr = JSON.stringify(payload);
      if (bodyStr.length > PAYLOAD_MAX) continue;
      await db.prepare(
        'INSERT OR IGNORE INTO integration_outbox (id, job_key, user_id, conn_id, provider, ev, payload_json, attempts, status, created_at, next_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)'
      ).bind(id, key, uid, r.id, r.provider, e.type, bodyStr, 'queued', now, now).run();
    }
  }
}

export function integrationRoutes({ db, env, secret, cfg }) {
  const providers = getProviders(env, cfg);
  const ids = Object.keys(providers);
  const active = ids.length > 0;
  const base = cfg.appOrigin.replace(/\/$/, '');
  const callbackUrl = base + '/api/integrations/oauth/callback';
  const back = q => new Response(null, {
    status: 302,
    headers: { Location: base + '/#/settings/integrations?' + new URLSearchParams(q).toString(), 'Cache-Control': 'no-store' },
  });

  async function viewOf(uid, rec) {
    const secretKeys = Object.keys(rec.secrets || {});
    let sealedError = false;
    for (const k of secretKeys) {
      if ((await revealSecret(secret, uid, rec, k)) == null) { sealedError = true; break; }
    }
    const qCount = await db.prepare('SELECT COUNT(*) AS c FROM integration_outbox WHERE user_id = ? AND conn_id = ? AND status = ?').bind(uid, rec.id, 'queued').first();
    const fCount = await db.prepare('SELECT COUNT(*) AS c FROM integration_outbox WHERE user_id = ? AND conn_id = ? AND status = ?').bind(uid, rec.id, 'failed').first();
    return {
      id: rec.id,
      provider: rec.provider,
      label: rec.label,
      events: rec.events,
      paused: rec.paused,
      status: sealedError || rec.status === 'attention' ? 'attention' : rec.paused ? 'paused' : 'connected',
      info: rec.info,
      createdAt: rec.createdAt,
      lastOk: rec.lastOk,
      lastError: sealedError ? { at: rec.updatedAt, msg: 'Its settings cannot be read any more. Add it again.', code: 'sealed' } : rec.lastError,
      failures: rec.failures,
      queued: Number(qCount?.c || 0),
      failed: Number(fCount?.c || 0),
    };
  }

  const guard = fn => async request => {
    const s = await sessionOf(request, db, secret, cfg);
    if (!s) return json(401, { error: 'not signed in' });
    try { return await fn(request, s.user); }
    catch (e) {
      if (!e?.status) throw e;
      return json(
        e.status,
        { error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.retryAfter ? { retryAfter: e.retryAfter } : {}) },
        e.retryAfter ? { 'Retry-After': String(e.retryAfter) } : {}
      );
    }
  };

  const requireOwn = async (uid, id) => {
    const row = typeof id === 'string' ? await db.prepare('SELECT * FROM integrations WHERE id = ? AND user_id = ?').bind(id, uid).first() : null;
    if (!row || !providers[row.provider]) throw Object.assign(new Error('no such connection'), { status: 404, code: 'missing' });
    return rowToRec(row);
  };

  return {
    'GET /api/integrations': guard(async (request, user) => {
      if (!active) return json(200, { providers: [], connections: [] });
      const { results } = await db.prepare('SELECT * FROM integrations WHERE user_id = ? ORDER BY created_at ASC').bind(user.id).all();
      const connections = [];
      for (const r of (results || []).map(rowToRec)) {
        if (providers[r.provider]) connections.push(await viewOf(user.id, r));
      }
      return json(200, {
        providers: ids.map(id => ({ id, kind: providers[id].kind, category: providers[id].category, events: providers[id].events, max: providers[id].max })),
        connections,
      });
    }),

    'POST /api/integrations/connect': guard(async (request, user) => {
      if (!active) return json(404, { error: 'integrations are off on this server', code: 'off' });
      const wait = await windowTake(db, `intg:act:${user.id}`, 20, 60000);
      if (wait) return json(429, { error: 'slow down a little', code: 'rate', retryAfter: wait }, { 'Retry-After': String(wait) });
      const body = await readBody(request);
      const pid = typeof body.provider === 'string' ? body.provider.slice(0, 40) : '';
      const p = providers[pid];
      if (!p) return json(404, { error: 'no such integration', code: 'missing' });
      if (p.kind === 'oauth') return json(400, { error: 'connect it through its sign-in', code: 'oauth' });
      const countRow = await db.prepare('SELECT COUNT(*) AS c FROM integrations WHERE user_id = ? AND provider = ?').bind(user.id, p.id).first();
      if (Number(countRow?.c || 0) >= p.max) return json(409, { error: `at most ${p.max} of these per profile`, code: 'too-many' });
      const totalRow = await db.prepare('SELECT COUNT(*) AS c FROM integrations WHERE user_id = ?').bind(user.id).first();
      if (Number(totalRow?.c || 0) >= MAX_CONNECTIONS) return json(409, { error: 'too many connections', code: 'too-many' });

      const made = p.connect(body);
      const id = newId('c');
      const now = Date.now();
      const secrets = await sealMap(secret, user.id, id, made.secrets || {});
      const log = [{ at: now, ev: 'connected', ok: true }];
      await db.prepare(
        'INSERT INTO integrations (id, user_id, provider, label, events_json, paused, secrets_json, info_json, status, failures, log_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 0, ?, ?, ?)'
      ).bind(id, user.id, p.id, made.label, JSON.stringify(made.events), JSON.stringify(secrets), JSON.stringify(made.info || {}), 'ok', JSON.stringify(log), now, now).run();

      const rec = rowToRec(await db.prepare('SELECT * FROM integrations WHERE id = ?').bind(id).first());
      await audit(db, request, cfg, 'integration.connect', { user, msg: `${pid}: ${made.label}` });
      return json(200, { connection: await viewOf(user.id, rec), ...(made.reveal ? { reveal: made.reveal } : {}) });
    }),

    'POST /api/integrations/update': guard(async (request, user) => {
      if (!active) return json(404, { error: 'integrations are off on this server', code: 'off' });
      const wait = await windowTake(db, `intg:act:${user.id}`, 20, 60000);
      if (wait) return json(429, { error: 'slow down a little', code: 'rate', retryAfter: wait }, { 'Retry-After': String(wait) });
      const body = await readBody(request);
      const rec = await requireOwn(user.id, typeof body.id === 'string' ? body.id.slice(0, 40) : null);
      const patch = providers[rec.provider].update ? providers[rec.provider].update(body, rec) : {};
      const nextLabel = patch.label ?? rec.label;
      const nextEvents = patch.events ?? rec.events;
      const nextPaused = patch.paused ?? rec.paused;
      const nextStatus = patch.paused === false ? 'ok' : rec.status;
      const nextFail = patch.paused === false ? 0 : rec.failures;
      await db.prepare('UPDATE integrations SET label = ?, events_json = ?, paused = ?, status = ?, failures = ?, updated_at = ? WHERE id = ?')
        .bind(nextLabel, JSON.stringify(nextEvents), nextPaused ? 1 : 0, nextStatus, nextFail, Date.now(), rec.id).run();
      const updated = rowToRec(await db.prepare('SELECT * FROM integrations WHERE id = ?').bind(rec.id).first());
      return json(200, { connection: await viewOf(user.id, updated) });
    }),

    'POST /api/integrations/disconnect': guard(async (request, user) => {
      if (!active) return json(404, { error: 'integrations are off on this server', code: 'off' });
      const body = await readBody(request);
      const rec = await requireOwn(user.id, typeof body.id === 'string' ? body.id.slice(0, 40) : null);
      await db.batch([
        db.prepare('DELETE FROM integrations WHERE id = ? AND user_id = ?').bind(rec.id, user.id),
        db.prepare('DELETE FROM integration_outbox WHERE user_id = ? AND conn_id = ?').bind(user.id, rec.id),
      ]);
      await audit(db, request, cfg, 'integration.disconnect', { user, msg: `${rec.provider}: ${rec.label}` });
      return json(200, { ok: true });
    }),

    'POST /api/integrations/test': guard(async (request, user) => {
      if (!active) return json(404, { error: 'integrations are off on this server', code: 'off' });
      const wait = await windowTake(db, `intg:test:${user.id}`, 6, 60000);
      if (wait) return json(429, { error: 'slow down a little', code: 'rate', retryAfter: wait }, { 'Retry-After': String(wait) });
      const body = await readBody(request);
      const rec = await requireOwn(user.id, typeof body.id === 'string' ? body.id.slice(0, 40) : null);
      const ev = EVENTS.includes(body.type) ? body.type : rec.events[0] || 'workout.finished';
      const now = Date.now();
      const job = { id: newId('evt'), uid: user.id, conn: rec.id, provider: rec.provider, ev: 'test', payload: envelope({ id: newId('evt'), type: ev, data: testData(ev, now), at: now, test: true }) };
      const res = await providers[rec.provider].deliver(job, name => revealSecret(secret, user.id, rec, name), { info: { ...rec.info }, reseal: async () => {} });
      await settleJob(db, rec, 'test', res, !res?.ok, now);
      return json(200, { ok: !!res?.ok, status: res?.status || null, ms: res?.ms || 0, msg: res?.msg || '' });
    }),

    'POST /api/integrations/retry': guard(async (request, user) => {
      if (!active) return json(404, { error: 'integrations are off on this server', code: 'off' });
      const body = await readBody(request);
      const rec = await requireOwn(user.id, typeof body.id === 'string' ? body.id.slice(0, 40) : null);
      await db.prepare('UPDATE integration_outbox SET status = ?, attempts = 0, next_at = ? WHERE user_id = ? AND conn_id = ? AND status = ?')
        .bind('queued', Date.now(), user.id, rec.id, 'failed').run();
      await processIntegrationOutbox(db, env, cfg, secret);
      const updated = rowToRec(await db.prepare('SELECT * FROM integrations WHERE id = ?').bind(rec.id).first());
      return json(200, { connection: await viewOf(user.id, updated) });
    }),

    'GET /api/integrations/oauth/start': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      const provider = (new URL(request.url).searchParams.get('provider') || '').slice(0, 40);
      if (!s) return back({ intg: provider, error: 'signin' });
      const p = providers[provider];
      if (!active || !p || p.kind !== 'oauth') return back({ intg: provider, error: 'off' });
      const nonce = randomBase64Url(12);
      const state = await hmacSign(secret, JSON.stringify({ u: s.user.id, p: provider, n: nonce, exp: Date.now() + OAUTH_STATE_MS }));
      const url = p.authorizeUrl(state, callbackUrl);
      return new Response(null, { status: 302, headers: { Location: url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
    },

    'GET /api/integrations/oauth/callback': async request => {
      const q = Object.fromEntries(new URL(request.url).searchParams);
      const s = await sessionOf(request, db, secret, cfg);
      try {
        if (q.error) throw Object.assign(new Error('denied'), { status: 400, code: 'denied' });
        const rawState = await hmacVerify(secret, String(q.state || ''));
        if (!rawState) throw Object.assign(new Error('bad state'), { status: 400, code: 'state' });
        const st = JSON.parse(rawState);
        if (!st?.u || !st?.p || !st?.n || st.exp < Date.now()) throw Object.assign(new Error('expired'), { status: 400, code: 'state' });
        if (s && s.user.id !== st.u) throw Object.assign(new Error('wrong user'), { status: 403, code: 'user' });
        const used = await db.prepare('SELECT 1 FROM integration_nonces WHERE nonce = ?').bind(st.n).first();
        if (used) throw Object.assign(new Error('replayed'), { status: 400, code: 'state' });
        await db.prepare('INSERT INTO integration_nonces (nonce, expires_at) VALUES (?, ?)').bind(st.n, st.exp).run();
        const p = providers[st.p];
        if (!p || p.kind !== 'oauth') throw Object.assign(new Error('off'), { status: 404, code: 'off' });
        const made = await p.callback(q);
        const id = newId('c');
        const now = Date.now();
        const secrets = await sealMap(secret, st.u, id, made.secrets || {});
        await db.prepare(
          'INSERT INTO integrations (id, user_id, provider, label, events_json, paused, secrets_json, info_json, status, failures, log_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 0, ?, ?, ?)'
        ).bind(id, st.u, p.id, made.label, JSON.stringify(made.events), JSON.stringify(secrets), JSON.stringify(made.info || {}), 'ok', JSON.stringify([{ at: now, ev: 'connected', ok: true }]), now, now).run();
        await audit(db, request, cfg, 'integration.connect', { user: s?.user || { id: st.u }, msg: `${p.id}: ${made.label}` });
        return back({ intg: p.id, connected: '1' });
      } catch (e) {
        return back({ intg: 'strava', error: e?.code || 'error' });
      }
    },

    'GET /api/integrations/log': guard(async (request, user) => {
      const id = new URL(request.url).searchParams.get('id');
      const rec = await requireOwn(user.id, id ? id.slice(0, 40) : null);
      return json(200, { log: [...rec.log].reverse() });
    }),
  };
}
