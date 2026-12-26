// User state persistence, optimistic sync conflict handling, nudge-check, and live presence on D1.
import { stampPut, highestStamp } from '../../api/sync-stamps.js';
import { excusedOn, nudgeFor } from '../../api/nudge.js';
import { wrappedSummary } from '../../api/wrapped.js';
import { reminderOf as checkinReminderOf } from '../../api/checkin-reminder.js';
import { randomHex } from './crypto.js';
import { json, readBody, text } from './http.js';
import { sessionOf } from './session.js';

const CHUNK_SIZE = 700 * 1024;
const PULL_NOTE_MS = 10 * 60 * 1000;
export const PRESENCE_TTL = 70000;
export const PRESENCE_HIDDEN_GRACE = 45000;

export const record = x => !!x && typeof x === 'object' && !Array.isArray(x);
export const records = v => (Array.isArray(v) ? v.filter(record) : []);

export function forClient(S) {
  if (!S || typeof S !== 'object' || !('_unstamped' in S || '_prior' in S)) return S;
  const { _unstamped, _prior, ...rest } = S;
  return rest;
}

export async function readStateMeta(db, uid) {
  return db.prepare(
    'SELECT user_id, rev, wid, wids_json, ts, bytes, chunked, lang, reminder_on, reminder_tz, reminder_time, reminder_nudge, checkin_json, coach_consent_at, wrapped_json FROM user_states WHERE user_id = ?'
  ).bind(uid).first();
}

export async function readState(db, uid) {
  const row = await db.prepare('SELECT chunked, state_json FROM user_states WHERE user_id = ?').bind(uid).first();
  if (!row) return null;
  let raw = row.state_json;
  if (row.chunked) {
    const { results } = await db.prepare('SELECT data FROM user_state_chunks WHERE user_id = ? ORDER BY chunk_idx ASC').bind(uid).all();
    raw = (results || []).map(r => r.data).join('');
  }
  if (!raw) return null;
  return JSON.parse(raw);
}

function extractSummary(state) {
  const r = state?.reminder;
  const remOn = !!(r && typeof r === 'object' && r.on);
  const chk = checkinReminderOf(state);
  return {
    lang: typeof state?.lang === 'string' ? state.lang.slice(0, 16) : 'en',
    reminderOn: remOn ? 1 : 0,
    reminderTz: remOn && typeof r.tz === 'string' ? r.tz.slice(0, 64) : (typeof r?.tz === 'string' ? r.tz.slice(0, 64) : null),
    reminderTime: remOn && typeof r.time === 'string' ? r.time.slice(0, 8) : null,
    reminderNudge: remOn && r.nudge ? 1 : 0,
    checkinJson: chk.on && Object.keys(chk.items).length > 0 ? JSON.stringify({ on: true, items: chk.items, tz: chk.tz || r?.tz || 'UTC', time: chk.time }) : null,
    coachConsentAt: state?.coach?.consent?.agreedAt ? String(state.coach.consent.agreedAt) : null,
    wrappedJson: JSON.stringify(wrappedSummary(state)),
  };
}

export async function saveStateRow(db, uid, state, expectedRev) {
  let serialized;
  try {
    serialized = JSON.stringify(state);
  } catch (e) {
    if (e instanceof RangeError) return { status: 400, body: { error: 'invalid state' } };
    throw e;
  }
  const bytes = new TextEncoder().encode(serialized).byteLength;
  const sum = extractSummary(state);
  const chunked = serialized.length > CHUNK_SIZE ? 1 : 0;
  const stmts = [];

  if (expectedRev === 0) {
    stmts.push(
      db.prepare(
        'INSERT INTO user_states (user_id, rev, wid, wids_json, ts, bytes, chunked, lang, reminder_on, reminder_tz, reminder_time, reminder_nudge, checkin_json, coach_consent_at, wrapped_json, state_json) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(
        uid,
        state._rev,
        state._wid,
        JSON.stringify(state._wids || []),
        state._ts || null,
        bytes,
        chunked,
        sum.lang,
        sum.reminderOn,
        sum.reminderTz,
        sum.reminderTime,
        sum.reminderNudge,
        sum.checkinJson,
        sum.coachConsentAt,
        sum.wrappedJson,
        chunked ? '' : serialized
      )
    );
  } else {
    stmts.push(
      db.prepare(
        'UPDATE user_states SET rev = ?, wid = ?, wids_json = ?, ts = ?, bytes = ?, chunked = ?, lang = ?, reminder_on = ?, reminder_tz = ?, reminder_time = ?, reminder_nudge = ?, checkin_json = ?, coach_consent_at = ?, wrapped_json = ?, state_json = ? ' +
        'WHERE user_id = ? AND rev = ?'
      ).bind(
        state._rev,
        state._wid,
        JSON.stringify(state._wids || []),
        state._ts || null,
        bytes,
        chunked,
        sum.lang,
        sum.reminderOn,
        sum.reminderTz,
        sum.reminderTime,
        sum.reminderNudge,
        sum.checkinJson,
        sum.coachConsentAt,
        sum.wrappedJson,
        chunked ? '' : serialized,
        uid,
        expectedRev
      )
    );
  }
  stmts.push(db.prepare('DELETE FROM user_state_chunks WHERE user_id = ?').bind(uid));
  if (chunked) {
    for (let i = 0, idx = 0; i < serialized.length; i += CHUNK_SIZE, idx++) {
      stmts.push(
        db.prepare('INSERT INTO user_state_chunks (user_id, chunk_idx, data) VALUES (?, ?, ?)')
          .bind(uid, idx, serialized.slice(i, i + CHUNK_SIZE))
      );
    }
  }
  try {
    const res = await db.batch(stmts);
    if (expectedRev > 0 && res[0]?.meta?.changes === 0) {
      return { conflict: true };
    }
    if (expectedRev === 0 && res[0]?.meta?.changes === 0) {
      return { conflict: true };
    }
  } catch (e) {
    if (/UNIQUE constraint/i.test(String(e?.message || ''))) return { conflict: true };
    throw e;
  }
  return { ok: true, bytes };
}

export async function commitState(db, cfg, uid, cur, state, { overRead = false, stamped = false, onAfterWrite = null } = {}) {
  const curRev = cur?._rev || 0;
  const running = state.active && typeof state.active === 'object' && !Array.isArray(state.active) ? state.active : null;
  delete state.active;

  const storedReset = Number(cur?.resetAt) || 0;
  if (storedReset > (Number(state.resetAt) || 0)) {
    state.resetAt = cur.resetAt;
    if (cur.resetIds && typeof cur.resetIds === 'object') state.resetIds = cur.resetIds;
    else delete state.resetIds;
  }

  const report = {};
  try {
    stampPut(cur, state, { overRead, stamped, report });
  } catch (e) {
    if (e instanceof RangeError) return { status: 400, body: { error: 'invalid state' } };
    throw e;
  }

  state._rev = curRev + 1;
  if (report.changed) state._rev = curRev + 2;
  state._wids = [...(Array.isArray(cur?._wids) ? cur._wids : []), ...(cur?._wid ? [cur._wid] : [])]
    .filter(x => typeof x === 'string')
    .slice(-cfg.widKeep);
  state._wid = randomHex(8);

  const saved = await saveStateRow(db, uid, state, curRev);
  if (saved.conflict) {
    const latest = await readState(db, uid);
    return { status: 409, body: { error: 'conflict', rev: latest?._rev || 0, state: forClient(latest) } };
  }
  if (saved.status) return saved;

  if (onAfterWrite) {
    await onAfterWrite(uid, cur, state, { active: running });
  }
  return { status: 200, body: { ok: true, ts: state._ts || null, rev: curRev + 1, wid: state._wid } };
}

export async function writeStateAs(db, cfg, uid, fn, { skipIf = null, onAfterWrite = null } = {}) {
  const cur = await readState(db, uid);
  if (!cur) throw Object.assign(new Error('they have not synced this profile with the server yet'), { status: 409, code: 'not-synced' });
  const next = structuredClone(cur);
  const t = Math.max(Date.now(), highestStamp(cur) + 1);
  const result = fn(next, t);
  if (skipIf && skipIf(result)) return result;
  stampPut(cur, next, { stamped: true, now: t });
  const curRev = cur._rev || 0;
  next._rev = curRev + 1;
  next._ts = t;
  next._wids = [...(Array.isArray(cur._wids) ? cur._wids : []), ...(cur._wid ? [cur._wid] : [])]
    .filter(x => typeof x === 'string')
    .slice(-cfg.widKeep);
  next._wid = randomHex(8);
  delete next.active;

  const saved = await saveStateRow(db, uid, next, curRev);
  if (saved.conflict) throw Object.assign(new Error('conflict while writing profile'), { status: 409, code: 'conflict' });
  if (onAfterWrite) await onAfterWrite(uid, cur, next, {});
  return result;
}

export async function notePull(db, user, now = Date.now()) {
  if (user.lastPull && now - user.lastPull < PULL_NOTE_MS) return;
  await db.prepare('UPDATE users SET last_pull = ? WHERE id = ?').bind(now, user.id).run();
}

export async function livePresence(db, uid, now = Date.now()) {
  const p = await db.prepare('SELECT * FROM presence WHERE user_id = ?').bind(uid).first();
  if (!p) return null;
  const listed = now - p.updated_at < PRESENCE_TTL && (p.hidden_at == null || now - p.hidden_at < PRESENCE_HIDDEN_GRACE);
  if (!listed) {
    await db.prepare('DELETE FROM presence WHERE user_id = ?').bind(uid).run();
    return null;
  }
  return {
    name: p.name,
    exIdx: p.ex_idx,
    exTotal: p.ex_total,
    setsDone: p.sets_done,
    setsTotal: p.sets_total,
    startedAt: p.started_at,
    updatedAt: p.updated_at,
  };
}

export function dataRoutes({ db, secret, cfg, onAfterWrite }) {
  return {
    'GET /api/data': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const state = await readState(db, s.user.id);
      await notePull(db, s.user);
      return json(200, { state: forClient(state), rev: state?._rev || 0 });
    },

    'GET /api/data/rev': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const meta = await readStateMeta(db, s.user.id);
      return json(200, { rev: meta?.rev || 0, ...(meta?.wid ? { wid: meta.wid } : {}) });
    },

    'GET /api/nudge-check': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const date = new URL(request.url).searchParams.get('date') || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + 'T00:00:00Z'))) {
        return json(400, { error: 'date must be YYYY-MM-DD', code: 'date-invalid' });
      }
      const doc = (await readState(db, s.user.id)) || {};
      const workouts = Array.isArray(doc.workouts) ? doc.workouts : [];
      const done = workouts.some(w => w && w.d === date) || excusedOn(doc, date);
      let nudge = false;
      try { nudge = !done && !!nudgeFor(doc, date); } catch { nudge = true; }
      return json(200, { date, done, nudge, rev: doc._rev || 0 });
    },

    'PUT /api/data': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const { user } = s;
      const body = await readBody(request, { gzip: true, maxBytes: cfg.maxBody });
      const fresh = await sessionOf(request, db, secret, cfg);
      if (!fresh || fresh.user.id !== user.id) return json(401, { error: 'not signed in' });

      if (!body.state || typeof body.state !== 'object') return json(400, { error: 'state required' });
      if (!Array.isArray(body.state) && !Object.keys(body.state).some(k => k !== '_rev' && k !== '_ts')) {
        return json(400, { error: 'state required' });
      }
      const list = v => v == null || Array.isArray(v);
      if (Array.isArray(body.state) || !list(body.state.workouts) || !list(body.state.routines)) {
        return json(400, { error: 'invalid state' });
      }
      for (const k of ['workouts', 'routines']) {
        if (Array.isArray(body.state[k])) body.state[k] = records(body.state[k]);
      }

      const cur = await readState(db, user.id);
      const curRev = cur?._rev || 0;
      if (
        (body.baseRev != null && body.baseRev !== curRev) ||
        (body.baseRev != null && typeof body.baseWid === 'string' && cur?._wid && body.baseWid !== cur._wid)
      ) {
        return json(409, { error: 'conflict', rev: curRev, state: forClient(cur) });
      }
      const done = await commitState(db, cfg, user.id, cur, body.state, {
        overRead: body.baseRev != null && body.baseRev === curRev,
        stamped: body.stamped === true,
        onAfterWrite,
      });
      return json(done.status, done.body);
    },

    'POST /api/activity': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      const now = Date.now();
      if (body.active) {
        await db.prepare(
          'INSERT INTO presence (user_id, name, ex_idx, ex_total, sets_done, sets_total, started_at, updated_at, hidden_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL) ' +
          'ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, ex_idx = excluded.ex_idx, ex_total = excluded.ex_total, sets_done = excluded.sets_done, sets_total = excluded.sets_total, started_at = excluded.started_at, updated_at = excluded.updated_at, hidden_at = NULL'
        ).bind(
          s.user.id,
          text(body.name).slice(0, 60),
          +body.exIdx || 0,
          +body.exTotal || 0,
          +body.setsDone || 0,
          +body.setsTotal || 0,
          +body.startedAt || now,
          now
        ).run();
      } else if (body.reason === 'hidden') {
        await db.prepare('UPDATE presence SET hidden_at = COALESCE(hidden_at, ?) WHERE user_id = ?').bind(now, s.user.id).run();
      } else {
        await db.prepare('DELETE FROM presence WHERE user_id = ?').bind(s.user.id).run();
      }
      return json(200, { ok: true });
    },
  };
}
