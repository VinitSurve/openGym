// Web Push subscriptions, rest timers, and Cron reminder/nudge/wrapped scheduler on D1.
import { dayReminderPush, nudgePush, restTimerPush, testPush } from '../../api/push-messages.js';
import { dueKeys as checkinDueKeys, dueKind as checkinDueKind, checkinPush } from '../../api/checkin-reminder.js';
import { excusedOn, nudgeFor, nudgeWindowOpen, toneOf } from '../../api/nudge.js';
import { effectiveRoutineId } from '../../api/queue.js';
import { wrappedPushYear, wrappedPushOwed, wrappedPush } from '../../api/wrapped.js';
import { sha256Bytes, timingSafeEqualBytes } from './crypto.js';
import { json, readBody } from './http.js';
import { pushEndpointError } from './net-guard.js';
import { windowTake } from './rate-limit.js';
import { sessionOf } from './session.js';
import { readState, readStateMeta, livePresence } from './data.js';
import { getVapidKeys } from './config.js';
import { sendWebPushNotification } from './webpush.js';

const MAX_SUBS_PER_USER = 20;
const MAX_REST_TIMERS_PER_USER = 5;
const MAX_PUSH_KEY = 256;
const PUSH_KEY_RE = /^[A-Za-z0-9_\-+/]+={0,2}$/;
const REMINDER_WINDOW_MIN = 15;

const deviceIdOf = v => (typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : undefined);

function pushKeyError(v) {
  if (typeof v !== 'string' || !v || v.length > MAX_PUSH_KEY || !PUSH_KEY_RE.test(v)) return 'invalid subscription keys';
  return null;
}

export function userNow(tz, nowMs = Date.now()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(new Date(nowMs));
    const g = t => parts.find(p => p.type === t)?.value;
    const date = `${g('year')}-${g('month')}-${g('day')}`;
    return { date, hhmm: `${g('hour')}:${g('minute')}`, weekday: new Date(date + 'T12:00:00Z').getUTCDay() };
  } catch {
    return null;
  }
}

const hhmmToMin = v => {
  const m = /^(\d{2}):(\d{2})$/.exec(v || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
const minutesLate = (time, now) => hhmmToMin(now.hhmm) - hhmmToMin(time);

export async function sendPush(db, env, cfg, userId, payload, deviceId = undefined) {
  const { results } = await db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').bind(userId).all();
  let subs = results || [];
  if (deviceId) subs = subs.filter(s => !s.device_id || s.device_id === deviceId);
  if (!subs.length) return;

  const vapid = await getVapidKeys(env, db);
  const fullVapid = { ...vapid, subject: cfg.vapidSubject };

  for (const sub of subs) {
    const bad = pushEndpointError(sub.endpoint);
    if (bad) {
      await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(sub.endpoint).run();
      continue;
    }
    try {
      await sendWebPushNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload,
        fullVapid
      );
    } catch (e) {
      console.error('push send failed', userId, e.statusCode, e.message);
      if (e.statusCode === 404 || e.statusCode === 410 || e.statusCode === 403) {
        await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(sub.endpoint).run();
      }
    }
  }
}

export async function processDuePushTimersAndReminders(db, env, cfg, nowMs = Date.now()) {
  // 1. Due rest timers
  const { results: dueTimers } = await db.prepare('SELECT * FROM rest_timers WHERE fire_at <= ?').bind(nowMs).all();
  for (const t of dueTimers || []) {
    await db.prepare('DELETE FROM rest_timers WHERE timer_key = ?').bind(t.timer_key).run();
    await sendPush(db, env, cfg, t.user_id, restTimerPush(t.lang, t.next_label), t.device_id || undefined);
  }

  // 2. Reminders, check-ins, nudges, and December Wrapped for users with push subscriptions
  const { results: subUsers } = await db.prepare(
    'SELECT DISTINCT u.id, u.disabled, u.last_reminder, u.last_nudge, u.last_checkin, u.wrapped_push, ' +
    's.lang, s.reminder_on, s.reminder_tz, s.reminder_time, s.reminder_nudge, s.checkin_json, s.wrapped_json ' +
    'FROM users u JOIN push_subscriptions ps ON ps.user_id = u.id LEFT JOIN user_states s ON s.user_id = u.id ' +
    'WHERE u.disabled = 0'
  ).all();

  const wrappedYear = wrappedPushYear(new Date(nowMs));

  for (const row of subUsers || []) {
    try {
      const lang = row.lang || 'en';
      if (wrappedYear && row.wrapped_push !== wrappedYear && row.wrapped_json) {
        const wSum = JSON.parse(row.wrapped_json);
        if (wrappedPushOwed({ wrappedPush: row.wrapped_push }, wSum, wrappedYear)) {
          await db.prepare('UPDATE users SET wrapped_push = ? WHERE id = ?').bind(wrappedYear, row.id).run();
          await sendPush(db, env, cfg, row.id, wrappedPush(wSum.lang || lang, wrappedYear));
        }
      }

      if (row.checkin_json) {
        const chk = JSON.parse(row.checkin_json);
        if (chk?.on) {
          const cNow = userNow(chk.tz || 'UTC', nowMs);
          if (cNow && row.last_checkin !== cNow.date) {
            const cLate = minutesLate(chk.time, cNow);
            if (cLate >= 0 && cLate <= REMINDER_WINDOW_MIN) {
              const S = await readState(db, row.id);
              const kind = checkinDueKind(checkinDueKeys(S, cNow.date));
              if (kind) {
                await db.prepare('UPDATE users SET last_checkin = ? WHERE id = ?').bind(cNow.date, row.id).run();
                await sendPush(db, env, cfg, row.id, checkinPush(lang, kind));
              }
            }
          }
        }
      }

      if (!row.reminder_on) continue;
      const now = userNow(row.reminder_tz || 'UTC', nowMs);
      if (!now) continue;
      const late = minutesLate(row.reminder_time, now);
      const reminderOpen = late >= 0 && late <= REMINDER_WINDOW_MIN && row.last_reminder !== now.date;
      const nudgeOpen = !!row.reminder_nudge && row.last_nudge !== now.date && nudgeWindowOpen(row.reminder_time, now.hhmm);
      if (!reminderOpen && !nudgeOpen) continue;

      const S = await readState(db, row.id);
      if (!S?.reminder?.on) continue;

      if (nudgeOpen && !(await livePresence(db, row.id, nowMs))) {
        const rid = nudgeFor(S, now.date);
        if (rid) {
          const routine = (S.routines || []).find(r => r?.id === rid);
          await db.prepare('UPDATE users SET last_nudge = ? WHERE id = ?').bind(now.date, row.id).run();
          await sendPush(db, env, cfg, row.id, nudgePush(S.lang, toneOf(S.reminder), routine, now.date));
        }
      }

      if (!reminderOpen) continue;
      if ((S.workouts || []).some(w => w?.d === now.date)) continue;
      if (excusedOn(S, now.date)) continue;
      const rid = effectiveRoutineId(S, now.date);
      if (!rid) continue;
      const routine = (S.routines || []).find(r => r?.id === rid);
      await db.prepare('UPDATE users SET last_reminder = ? WHERE id = ?').bind(now.date, row.id).run();
      await sendPush(db, env, cfg, row.id, dayReminderPush(S.lang, routine));
    } catch (e) {
      console.error('cron reminder tick', row.id, e?.message || e);
    }
  }
}

export function pushRoutes({ db, env, secret, cfg }) {
  return {
    'GET /api/push/public-key': async () => {
      const vapid = await getVapidKeys(env, db);
      return json(200, { key: vapid.publicKey });
    },

    'POST /api/push/subscribe': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const { user } = s;
      const body = await readBody(request);
      const sub = body.subscription;
      if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
        return json(400, { error: 'invalid subscription' });
      }
      const bad = pushEndpointError(sub.endpoint) || pushKeyError(sub.keys.p256dh) || pushKeyError(sub.keys.auth);
      if (bad) return json(400, { error: bad });

      const keys = { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) };
      const devId = deviceIdOf(body.deviceId);
      const existing = await db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').bind(sub.endpoint).first();
      if (existing && existing.user_id !== user.id) {
        const d1 = await sha256Bytes(`${existing.p256dh}\n${existing.auth}`);
        const d2 = await sha256Bytes(`${keys.p256dh}\n${keys.auth}`);
        if (!timingSafeEqualBytes(d1, d2)) {
          return json(409, { error: 'this subscription belongs to another account' });
        }
      }

      const storedDevice = devId || existing?.device_id || null;
      const createdAt = existing?.created_at || new Date().toISOString();
      const { results: mine } = await db.prepare('SELECT endpoint FROM push_subscriptions WHERE user_id = ? ORDER BY created_at ASC').bind(user.id).all();
      const filteredMine = (mine || []).filter(m => m.endpoint !== sub.endpoint);
      const stmts = [];
      if (filteredMine.length >= MAX_SUBS_PER_USER) {
        const toDrop = filteredMine.slice(0, filteredMine.length - MAX_SUBS_PER_USER + 1);
        for (const d of toDrop) {
          stmts.push(db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(d.endpoint));
        }
      }
      stmts.push(
        db.prepare(
          'INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, device_id, created_at) VALUES (?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, device_id = excluded.device_id'
        ).bind(sub.endpoint, user.id, keys.p256dh, keys.auth, storedDevice, createdAt)
      );
      await db.batch(stmts);
      return json(200, { ok: true });
    },

    'GET /api/push/status': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const endpoint = new URL(request.url).searchParams.get('endpoint') || '';
      const row = await db.prepare('SELECT device_id FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').bind(s.user.id, endpoint).first();
      return json(200, row ? { subscribed: true, deviceId: row.device_id || null } : { subscribed: false });
    },

    'POST /api/push/unsubscribe': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      await db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').bind(s.user.id, String(body.endpoint || '')).run();
      return json(200, { ok: true });
    },

    'POST /api/push/test': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const wait = await windowTake(db, `pusht:${s.user.id}`, 10, 600000);
      if (wait) return json(429, { error: 'too many requests, try again later', code: 'locked', retryAfter: wait }, { 'Retry-After': String(wait) });
      const meta = await readStateMeta(db, s.user.id);
      await sendPush(db, env, cfg, s.user.id, testPush(meta?.lang));
      return json(200, { ok: true });
    },

    'POST /api/push/rest-timer': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const wait = await windowTake(db, `restt:${s.user.id}`, 60, 60000);
      if (wait) return json(429, { error: 'too many requests, try again later', code: 'locked', retryAfter: wait }, { 'Retry-After': String(wait) });
      const body = await readBody(request);
      const raw = body.seconds;
      const n = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
      if (!(n >= 1)) return json(400, { error: 'seconds required' });
      const sec = Math.min(3600, Math.round(n));
      const devId = deviceIdOf(body.deviceId) || '';
      const key = `${s.user.id}:${devId}`;
      const now = Date.now();
      const meta = await readStateMeta(db, s.user.id);

      const { results: mine } = await db.prepare('SELECT timer_key FROM rest_timers WHERE user_id = ? AND timer_key != ? ORDER BY created_at ASC').bind(s.user.id, key).all();
      const stmts = [];
      if ((mine || []).length >= MAX_REST_TIMERS_PER_USER) {
        for (const old of mine.slice(0, mine.length - MAX_REST_TIMERS_PER_USER + 1)) {
          stmts.push(db.prepare('DELETE FROM rest_timers WHERE timer_key = ?').bind(old.timer_key));
        }
      }
      stmts.push(
        db.prepare(
          'INSERT INTO rest_timers (timer_key, user_id, device_id, fire_at, lang, next_label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(timer_key) DO UPDATE SET fire_at = excluded.fire_at, lang = excluded.lang, next_label = excluded.next_label, created_at = excluded.created_at'
        ).bind(key, s.user.id, devId || null, now + sec * 1000, meta?.lang || 'en', typeof body.next === 'string' ? body.next : null, now)
      );
      await db.batch(stmts);
      return json(200, { ok: true });
    },

    'POST /api/push/rest-timer/cancel': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      const devId = deviceIdOf(body.deviceId);
      if (devId) {
        await db.prepare('DELETE FROM rest_timers WHERE timer_key = ?').bind(`${s.user.id}:${devId}`).run();
      } else {
        await db.prepare('DELETE FROM rest_timers WHERE user_id = ?').bind(s.user.id).run();
      }
      return json(200, { ok: true });
    },
  };
}
