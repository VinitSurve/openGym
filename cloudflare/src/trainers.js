// Trainers, gym leads, studios, member sharing, inbox, and undo routes on D1.
import { CATEGORY_IDS, cleanScopes, leadScopes, leadModeOf, TRAINER_DEFAULTS, rank } from '../../api/trainers/scopes.js';
import { summarize, project, customNames, progressPhotos } from '../../api/trainers/projections.js';
import { cleanOps, applyOps, applyRestores, fingerprintOf, OpError, OP_CATEGORY, customCopy, routineCopy } from '../../api/trainers/ops.js';
import { currentConsent, consentCurrent, consentRecord } from '../../api/consent.js';
import { originFor } from '../../api/origin.js';
import { trainerPush } from '../../api/trainers/notify.js';
import { randomBase64Url, sha256Hex } from './crypto.js';
import { json, readBody } from './http.js';
import { windowTake, backoffRetryAfter, backoffFail, backoffClear } from './rate-limit.js';
import { audit } from './audit.js';
import { sessionOf, requireAdmin, userRowToObj } from './session.js';
import { readState, readStateMeta, writeStateAs } from './data.js';
import { appendShareLog } from './tokens.js';
import { sendPush } from './push.js';
import { mediaResponse } from './media.js';

const DAY = 86400000;
const OFFER_DAYS = 30;
const UNDO_DAYS = 30;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const isISO = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z'));
const txt = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, n) : '');
const idOf = v => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null);
const newId = prefix => prefix + randomBase64Url(9);
const normalizeCode = v => {
  const s = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^(TR|GY)(?=[A-Z0-9]{10}$)/, '');
  return s.length === 10 ? s : null;
};
const makeCode = (prefix = 'TR') => {
  const b = new Uint8Array(10);
  crypto.getRandomValues(b);
  let s = '';
  for (let i = 0; i < 10; i++) s += CODE_ALPHABET[b[i] & 31];
  return `${prefix}-${s.slice(0, 5)}-${s.slice(5)}`;
};
const hashCode = norm => sha256Hex('trainer-code:' + norm);

export function trainerRoutes({ db, kv, env, secret, cfg, onAfterWrite }) {
  const leadMode = leadModeOf(cfg.trainersLeadAccess);
  const off = () => json(404, { error: 'trainers are off on this server', code: 'trainers-off' });

  const guard = (budget, maxPerMin, fn) => async request => {
    if (!cfg.trainers) return off();
    const s = await sessionOf(request, db, secret, cfg);
    if (!s) return json(401, { error: 'not signed in' });
    const wait = await windowTake(db, `trn:${budget}:${s.user.id}`, maxPerMin, 60000);
    if (wait) return json(429, { error: 'slow down a little', code: 'rate-limited', retryAfter: wait }, { 'Retry-After': String(wait) });
    try { return await fn(request, s.user); }
    catch (e) {
      if (e instanceof OpError || e?.status) {
        return json(e.status || 400, { error: e.message, code: e.code || 'error', ...(e.extra || {}) });
      }
      throw e;
    }
  };

  const adminGuard = fn => async request => {
    if (!cfg.trainers) return off();
    const a = await requireAdmin(request, db, secret, cfg, audit);
    if (a.error) return a.error;
    return fn(request, a.user);
  };

  async function usersMap() {
    const { results } = await db.prepare('SELECT id, name, disabled FROM users').all();
    return new Map((results || []).map(r => [r.id, r]));
  }

  async function loadOrg() {
    const [gyms, staff, trainers, memberships, grants, codes] = await Promise.all([
      db.prepare('SELECT * FROM gyms').all(),
      db.prepare('SELECT * FROM gym_staff').all(),
      db.prepare('SELECT * FROM free_trainers').all(),
      db.prepare('SELECT * FROM gym_memberships').all(),
      db.prepare('SELECT * FROM grants').all(),
      db.prepare('SELECT * FROM trainer_codes').all(),
    ]);
    return {
      gyms: (gyms.results || []).map(g => ({ id: g.id, name: g.name, contact: g.contact, created: g.created_at, disabled: !!g.disabled })),
      staff: (staff.results || []).map(s => ({ gymId: s.gym_id, userId: s.user_id, role: s.role, since: s.since, until: s.until, source: s.source })),
      trainers: (trainers.results || []).map(t => ({ userId: t.user_id, since: t.since, until: t.until, source: t.source })),
      memberships: (memberships.results || []).map(m => ({ gymId: m.gym_id, userId: m.user_id, since: m.since, until: m.until })),
      grants: (grants.results || []).map(g => ({
        id: g.id, memberId: g.member_id, kind: g.kind, granteeId: g.grantee_id, gymId: g.gym_id,
        scopes: JSON.parse(g.scopes_json || '{}'), status: g.status, pairId: g.pair_id, consentId: g.consent_id,
        offerUntil: g.offer_until, created: g.created_at, updated: g.updated_at, endedAt: g.ended_at, endedBy: g.ended_by,
      })),
      codes: (codes.results || []).map(c => ({
        id: c.id, hash: c.hash, kind: c.kind, ownerId: c.owner_id, gymId: c.gym_id,
        uses: c.uses, maxUses: c.max_uses, expires: c.expires_at, created: c.created_at, revokedAt: c.revoked_at,
      })),
    };
  }

  function pausedWhy(o, g) {
    if (g.status !== 'active') return null;
    if (g.gymId) {
      const gy = o.gyms.find(x => x.id === g.gymId);
      if (!gy || gy.disabled) return 'gym-off';
      if (g.kind === 'trainer' && !o.staff.some(s => s.gymId === g.gymId && s.userId === g.granteeId && s.role === 'trainer' && !s.until)) return 'left-gym';
    } else if (g.kind === 'trainer' && !o.trainers.some(t => t.userId === g.granteeId && !t.until)) {
      return 'not-trainer';
    }
    return null;
  }

  function accessFor(o, actorId, memberId) {
    const levels = {};
    const via = {};
    for (const c of CATEGORY_IDS) {
      let best = 'off';
      let bestVia = null;
      for (const g of o.grants) {
        if (g.memberId !== memberId || g.status !== 'active' || pausedWhy(o, g)) continue;
        const okActor = g.kind === 'trainer'
          ? g.granteeId === actorId
          : (g.kind === 'lead' && o.staff.some(s => s.gymId === g.granteeId && s.userId === actorId && s.role === 'lead' && !s.until));
        if (!okActor) continue;
        const lv = g.scopes?.[c] || 'off';
        if (rank(lv) > rank(best)) {
          best = lv;
          bestVia = g.id;
        }
      }
      levels[c] = best;
      if (bestVia) via[c] = bestVia;
    }
    return { levels, via, any: Object.values(levels).some(l => l !== 'off') };
  }

  async function notifyMember(uid, kind, args, bodyExtra = null) {
    const meta = await readStateMeta(db, uid);
    const lang = meta?.lang || 'en';
    const copy = trainerPush(lang, kind, args, bodyExtra);
    if (copy) await sendPush(db, env, cfg, uid, copy);
  }

  async function addInboxItem(uid, item) {
    const id = 'i_' + randomBase64Url(8);
    const now = Date.now();
    const { kind, grantId, gymId, from, expires, ...rest } = item;
    await db.prepare(
      'INSERT INTO share_inbox (id, user_id, at, status, seen, kind, grant_id, gym_id, from_json, data_json, expires_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)'
    ).bind(id, uid, now, 'open', kind, grantId || null, gymId || null, from ? JSON.stringify(from) : null, JSON.stringify(rest), expires || null).run();
    return { id, at: now, status: 'open', seen: false, ...item };
  }

  async function readInbox(uid) {
    const { results } = await db.prepare('SELECT * FROM share_inbox WHERE user_id = ? ORDER BY at ASC').bind(uid).all();
    return (results || []).map(r => ({
      id: r.id,
      at: r.at,
      status: r.status,
      seen: !!r.seen,
      kind: r.kind,
      ...(r.grant_id ? { grantId: r.grant_id } : {}),
      ...(r.gym_id ? { gymId: r.gym_id } : {}),
      ...(r.from_json ? { from: JSON.parse(r.from_json) } : {}),
      ...(r.expires_at ? { expires: r.expires_at } : {}),
      ...(r.answered_at ? { answeredAt: r.answered_at } : {}),
      ...JSON.parse(r.data_json || '{}'),
    }));
  }

  async function readUndos(uid) {
    const { results } = await db.prepare('SELECT * FROM share_undo WHERE user_id = ? ORDER BY at ASC').bind(uid).all();
    return (results || []).map(r => ({
      id: r.id,
      at: r.at,
      ...(r.undone_at ? { undoneAt: r.undone_at } : {}),
      ...JSON.parse(r.data_json || '{}'),
    }));
  }

  async function applyFor(member, ops, by, { accepted = false, grantId = null } = {}) {
    const recs = await writeStateAs(db, cfg, member.id, (S, t) => {
      const r = applyOps(S, ops, { by, t });
      return { recs: r, fp: fingerprintOf(S, r.flatMap(x => x.touched)) };
    }, { onAfterWrite });
    const cats = [...new Set(recs.recs.map(r => r.cat))];
    const undoId = 'u_' + randomBase64Url(8);
    const now = Date.now();
    const undoPayload = {
      by, grantId, accepted, cats, summary: recs.recs.map(r => r.summary),
      inverse: recs.recs.flatMap(r => r.inverse), touched: recs.recs.flatMap(r => r.touched), fp: recs.fp,
    };
    await db.prepare('INSERT INTO share_undo (id, user_id, at, data_json) VALUES (?, ?, ?, ?)')
      .bind(undoId, member.id, now, JSON.stringify(undoPayload)).run();
    const summaryLine = recs.recs.map(r => `${r.summary.kind}${r.summary.name ? ' ' + r.summary.name : ''}${r.summary.d ? ' ' + r.summary.d : ''}`).join(', ').slice(0, 200);
    await appendShareLog(db, member.id, {
      ev: accepted ? 'suggest.accept' : 'trainer.change',
      actor: accepted ? { kind: 'self', id: member.id, name: member.name } : by,
      ...(accepted ? { peer: by } : {}),
      cat: cats[0],
      msg: summaryLine,
    });
    return { undo: { id: undoId, ...undoPayload } };
  }

  async function suggestFor(member, ops, by, grantId, message) {
    const S = (await readState(db, member.id)) || {};
    const preview = applyOps(structuredClone(S), ops, { by, t: Date.now() }).map(r => r.summary);
    const cats = [...new Set(ops.map(o => OP_CATEGORY[o.op]))];
    const item = await addInboxItem(member.id, {
      kind: 'suggest', from: by, grantId, ops, summary: preview, cats, ...(message ? { message } : {}),
    });
    const summaryLine = preview.map(s => `${s.kind}${s.name ? ' ' + s.name : ''}${s.d ? ' ' + s.d : ''}`).join(', ').slice(0, 200);
    await appendShareLog(db, member.id, { ev: 'suggest.new', actor: by, cat: cats[0], msg: summaryLine });
    await notifyMember(member.id, 'suggest', [by.name]);
    return item;
  }

  async function endGrantD1(grantId, by) {
    const now = Date.now();
    await db.batch([
      db.prepare("UPDATE grants SET status = 'ended', ended_at = ?, ended_by = ?, updated_at = ? WHERE id = ? AND status != 'ended'").bind(now, by, now, grantId),
      db.prepare('UPDATE consents SET revoked_at = ? WHERE subject_id = ? AND revoked_at IS NULL').bind(now, grantId),
      db.prepare("UPDATE share_inbox SET status = 'expired', answered_at = ? WHERE grant_id = ? AND kind = 'suggest' AND status = 'open'").bind(now, grantId),
    ]);
  }

  async function lookupCodeD1(request, user, typed) {
    const norm = normalizeCode(typed);
    if (!norm) return { error: json(404, { error: 'that code is wrong, used up or expired', code: 'code-invalid' }) };
    const h = await hashCode(norm);
    const row = await db.prepare('SELECT * FROM trainer_codes WHERE hash = ?').bind(h).first();
    const now = Date.now();
    if (!row || row.revoked_at || row.expires_at <= now || row.uses >= row.max_uses) {
      await backoffFail(db, 'trn-code:' + user.id, { free: 10, baseMs: 30000, maxMs: 900000 });
      return { error: json(404, { error: 'that code is wrong, used up or expired', code: 'code-invalid' }) };
    }
    const owner = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(row.owner_id).first());
    if (!owner || owner.disabled) {
      return { error: json(404, { error: 'that code is wrong, used up or expired', code: 'code-invalid' }) };
    }
    await backoffClear(db, 'trn-code:' + user.id);
    return { code: row, owner };
  }

  const todayOf = request => {
    const q = new URL(request.url).searchParams.get('today');
    const server = new Date().toISOString().slice(0, 10);
    return isISO(q) && Math.abs(Date.parse(q) - Date.parse(server)) <= 1.5 * DAY ? q : server;
  };

  return {
    'GET /api/sharing': guard('read', 60, async (request, user) => {
      const o = await loadOrg();
      const names = await usersMap();
      const person = uid => ({ id: uid, name: names.get(uid)?.name || '' });
      const gymCard = gid => {
        const g = o.gyms.find(x => x.id === gid);
        if (!g) return null;
        const leads = o.staff.filter(s => s.gymId === gid && s.role === 'lead' && !s.until).map(s => names.get(s.userId)?.name).filter(Boolean);
        return { id: g.id, name: g.name, contact: g.contact || '', disabled: !!g.disabled, leads };
      };
      const grants = o.grants.filter(g => g.memberId === user.id && g.status !== 'ended');
      const connections = grants.filter(g => g.kind === 'trainer').map(g => {
        const lead = g.pairId ? grants.find(x => x.id === g.pairId) || null : null;
        return {
          id: g.id, status: g.status, paused: pausedWhy(o, g), scopes: g.scopes, since: g.created, updated: g.updated,
          trainer: person(g.granteeId), gym: g.gymId ? gymCard(g.gymId) : null,
          lead: lead ? { id: lead.id, status: lead.status, scopes: lead.scopes, paused: pausedWhy(o, lead) } : null,
        };
      });
      const leadOnly = grants.filter(g => g.kind === 'lead' && !grants.some(t => t.pairId === g.id))
        .map(g => ({ id: g.id, status: g.status, scopes: g.scopes, gym: gymCard(g.gymId), paused: pausedWhy(o, g) }));
      const gyms = o.memberships.filter(m => m.userId === user.id && !m.until).map(m => ({ ...gymCard(m.gymId), since: m.since }));
      return json(200, {
        leadMode, consent: currentConsent('trainer'), leadConsent: currentConsent('lead'),
        defaults: TRAINER_DEFAULTS, connections, leadOnly, gyms, nutrition: 'not-linked',
      });
    }),

    'POST /api/sharing/code': guard('write', 20, async (request, user) => {
      const body = await readBody(request);
      const found = await lookupCodeD1(request, user, body.code);
      if (found.error) return found.error;
      const { code: c, owner } = found;
      const o = await loadOrg();
      const gym = c.gym_id ? o.gyms.find(x => x.id === c.gym_id) : null;
      const gymCard = gym ? { id: gym.id, name: gym.name, contact: gym.contact || '', disabled: !!gym.disabled, leads: [] } : null;
      if (c.kind === 'gym') {
        const mem = o.memberships.some(m => m.gymId === c.gym_id && m.userId === user.id && !m.until);
        return json(200, {
          kind: 'gym', gym: gymCard, leadMode, member: mem,
          leadDefaults: leadMode !== 'none' ? leadScopes(leadMode, null, TRAINER_DEFAULTS) : null,
          consent: currentConsent('lead'), expires: c.expires_at,
        });
      }
      if (c.owner_id === user.id) return json(400, { error: 'that is your own code', code: 'self' });
      return json(200, {
        kind: 'trainer', trainer: { id: owner.id, name: owner.name }, gym: gymCard, leadMode,
        defaults: TRAINER_DEFAULTS,
        leadDefaults: c.gym_id && leadMode !== 'none' ? leadScopes(leadMode, TRAINER_DEFAULTS) : null,
        consent: currentConsent('trainer'), expires: c.expires_at,
      });
    }),

    'POST /api/sharing/connect': guard('write', 20, async (request, user) => {
      const body = await readBody(request);
      const found = await lookupCodeD1(request, user, body.code);
      if (found.error) return found.error;
      const { code: c } = found;
      const now = Date.now();
      if (c.kind === 'gym') {
        if (!consentCurrent('lead', body.consent)) {
          return json(409, { error: 'the consent text changed, please read it again', code: 'consent-outdated', consent: currentConsent('lead') });
        }
        const stmts = [
          db.prepare('UPDATE trainer_codes SET uses = uses + 1 WHERE id = ?').bind(c.id),
          db.prepare('INSERT OR IGNORE INTO gym_memberships (gym_id, user_id, since) VALUES (?, ?, ?)').bind(c.gym_id, user.id, now),
        ];
        let leadId = null;
        if (leadMode !== 'none') {
          leadId = newId('gr_');
          const lScopes = leadScopes(leadMode, body.leadScopes, TRAINER_DEFAULTS);
          const cre = consentRecord({ kind: 'lead', memberId: user.id, subjectId: leadId, lang: body.lang, now });
          stmts.push(
            db.prepare('INSERT INTO consents (id, kind, member_id, subject_id, version, lang, accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(cre.id, 'lead', user.id, leadId, cre.v, cre.lang, cre.at),
            db.prepare('INSERT INTO grants (id, member_id, kind, grantee_id, gym_id, scopes_json, status, consent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(leadId, user.id, 'lead', c.gym_id, c.gym_id, JSON.stringify(lScopes), 'active', cre.id, now, now)
          );
        }
        await db.batch(stmts);
        const gym = await db.prepare('SELECT name FROM gyms WHERE id = ?').bind(c.gym_id).first();
        await appendShareLog(db, user.id, { ev: 'gym.join', actor: { kind: 'self', id: user.id, name: user.name }, grantId: leadId, peer: { kind: 'gym', id: c.gym_id, name: gym?.name || '' } });
        return json(200, { ok: true, gymId: c.gym_id, leadId, status: 'active' });
      }
      if (!consentCurrent('trainer', body.consent)) {
        return json(409, { error: 'the consent text changed, please read it again', code: 'consent-outdated', consent: currentConsent('trainer') });
      }
      const grantId = newId('gr_');
      const scopes = cleanScopes(body.scopes, 'apply');
      const cre = consentRecord({ kind: 'trainer', memberId: user.id, subjectId: grantId, lang: body.lang, now });
      const stmts = [
        db.prepare('UPDATE trainer_codes SET uses = uses + 1 WHERE id = ?').bind(c.id),
        db.prepare('INSERT INTO consents (id, kind, member_id, subject_id, version, lang, accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(cre.id, 'trainer', user.id, grantId, cre.v, cre.lang, cre.at),
        db.prepare('INSERT INTO grants (id, member_id, kind, grantee_id, gym_id, scopes_json, status, consent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(grantId, user.id, 'trainer', c.owner_id, c.gym_id || null, JSON.stringify(scopes), 'pending', cre.id, now, now),
      ];
      if (c.gym_id) stmts.push(db.prepare('INSERT OR IGNORE INTO gym_memberships (gym_id, user_id, since) VALUES (?, ?, ?)').bind(c.gym_id, user.id, now));
      await db.batch(stmts);
      await appendShareLog(db, user.id, { ev: 'grant.create', actor: { kind: 'self', id: user.id, name: user.name }, grantId, peer: { kind: 'trainer', id: c.owner_id, name: found.owner.name } });
      return json(200, { ok: true, id: grantId, status: 'pending', leadId: null });
    }),

    'POST /api/sharing/decline': guard('write', 20, async (request, user) => {
      const body = await readBody(request);
      const norm = normalizeCode(body.code);
      if (norm) {
        const row = await db.prepare('SELECT owner_id FROM trainer_codes WHERE hash = ?').bind(await hashCode(norm)).first();
        if (row) {
          const owner = await db.prepare('SELECT name FROM users WHERE id = ?').bind(row.owner_id).first();
          await appendShareLog(db, user.id, { ev: 'invite.decline', actor: { kind: 'self', id: user.id, name: user.name }, peer: { kind: 'trainer', id: row.owner_id, name: owner?.name || '' } });
        }
      }
      return json(200, { ok: true });
    }),

    'POST /api/sharing/update': guard('write', 20, async (request, user) => {
      const body = await readBody(request);
      if (!consentCurrent('trainer', body.consent)) {
        return json(409, { error: 'the consent text changed, please read it again', code: 'consent-outdated', consent: currentConsent('trainer') });
      }
      const g = await db.prepare('SELECT * FROM grants WHERE id = ? AND member_id = ?').bind(idOf(body.id), user.id).first();
      if (!g || g.status === 'ended') return json(404, { error: 'no such connection', code: 'no-grant' });
      const scopes = cleanScopes(body.scopes, g.kind === 'lead' ? 'view' : 'apply');
      await db.prepare('UPDATE grants SET scopes_json = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(scopes), Date.now(), g.id).run();
      await appendShareLog(db, user.id, { ev: 'grant.update', actor: { kind: 'self', id: user.id, name: user.name }, grantId: g.id });
      return json(200, { ok: true, scopes, pairScopes: null });
    }),

    'POST /api/sharing/disconnect': guard('write', 20, async (request, user) => {
      const body = await readBody(request);
      const g = await db.prepare('SELECT * FROM grants WHERE id = ? AND member_id = ?').bind(idOf(body.id), user.id).first();
      if (!g || g.status === 'ended') return json(404, { error: 'no such connection', code: 'no-grant' });
      await endGrantD1(g.id, 'member');
      await appendShareLog(db, user.id, { ev: 'grant.end', actor: { kind: 'self', id: user.id, name: user.name }, grantId: g.id });
      return json(200, { ok: true });
    }),

    'POST /api/sharing/leave': guard('write', 20, async (request, user) => {
      const body = await readBody(request);
      const gid = idOf(body.gymId);
      const now = Date.now();
      await db.prepare('UPDATE gym_memberships SET until = ? WHERE gym_id = ? AND user_id = ? AND until IS NULL').bind(now, gid, user.id).run();
      const { results } = await db.prepare("SELECT id FROM grants WHERE member_id = ? AND gym_id = ? AND status != 'ended'").bind(user.id, gid).all();
      for (const g of results || []) await endGrantD1(g.id, 'leave');
      const gym = await db.prepare('SELECT name FROM gyms WHERE id = ?').bind(gid).first();
      await appendShareLog(db, user.id, { ev: 'gym.leave', actor: { kind: 'self', id: user.id, name: user.name }, peer: { kind: 'gym', id: gid, name: gym?.name || '' } });
      return json(200, { ok: true, ended: (results || []).length });
    }),

    'GET /api/sharing/log': guard('read', 60, async (request, user) => {
      const q = new URL(request.url).searchParams;
      const before = Number(q.get('before')) || Infinity;
      const limit = Math.max(1, Math.min(200, Number(q.get('limit')) || 100));
      const { results } = await db.prepare('SELECT * FROM share_log WHERE user_id = ? AND at < ? ORDER BY at DESC LIMIT ?').bind(user.id, before, limit).all();
      const rows = (results || []).map(r => ({
        id: r.id, at: r.at, ev: r.ev,
        ...(r.day ? { day: r.day } : {}),
        ...(r.cat ? { cat: r.cat } : {}),
        ...(r.grant_id ? { grantId: r.grant_id } : {}),
        ...(r.actor_json ? { actor: JSON.parse(r.actor_json) } : {}),
        ...(r.peer_json ? { peer: JSON.parse(r.peer_json) } : {}),
        ...(r.msg ? { msg: r.msg } : {}),
        ...(r.n != null ? { n: r.n } : {}),
        ...(r.last_at != null ? { last: r.last_at } : {}),
      }));
      return json(200, { log: rows, nextBefore: rows.length === limit ? rows[rows.length - 1].at : null });
    }),

    'GET /api/sharing/export': guard('read', 10, async (request, user) => {
      const o = await loadOrg();
      const { results: logRows } = await db.prepare('SELECT * FROM share_log WHERE user_id = ? ORDER BY at ASC').bind(user.id).all();
      const inbox = await readInbox(user.id);
      const undo = await readUndos(user.id);
      return json(200, {
        exported: Date.now(), server: cfg.origin,
        grants: o.grants.filter(g => g.memberId === user.id),
        memberships: o.memberships.filter(m => m.userId === user.id),
        log: logRows || [], inbox, undo,
      }, { 'Content-Disposition': 'attachment; filename="opengym-sharing.json"' });
    }),

    'GET /api/trainer': guard('list', 60, async (request, user) => {
      const o = await loadOrg();
      const names = await usersMap();
      const person = uid => ({ id: uid, name: names.get(uid)?.name || '' });
      const freeTrainer = o.trainers.some(t => t.userId === user.id && !t.until);
      const staffGyms = o.staff.filter(s => s.userId === user.id && !s.until && s.role === 'trainer');
      const mine = o.grants.filter(g => g.kind === 'trainer' && g.granteeId === user.id && g.status !== 'ended');
      const requests = mine.filter(g => g.status === 'pending' && names.get(g.memberId) && !names.get(g.memberId).disabled)
        .map(g => ({ id: g.id, member: person(g.memberId), gym: g.gymId ? { id: g.gymId, name: o.gyms.find(x => x.id === g.gymId)?.name || '' } : null, scopes: g.scopes, created: g.created }));
      const members = mine.filter(g => g.status === 'active').map(g => {
        const levels = {};
        for (const cat of CATEGORY_IDS) levels[cat] = pausedWhy(o, g) ? 'off' : (g.scopes?.[cat] || 'off');
        return { grantId: g.id, member: person(g.memberId), gym: g.gymId ? { id: g.gymId, name: o.gyms.find(x => x.id === g.gymId)?.name || '' } : null, scopes: g.scopes, levels, paused: pausedWhy(o, g), since: g.created };
      });
      const codes = o.codes.filter(c => c.ownerId === user.id && !c.revokedAt && c.expires > Date.now() && c.uses < c.maxUses)
        .map(c => ({ id: c.id, gymId: c.gymId, uses: c.uses, maxUses: c.maxUses, expires: c.expires }));
      return json(200, {
        canInviteFree: freeTrainer,
        gyms: staffGyms.map(s => { const gm = o.gyms.find(x => x.id === s.gymId); return { id: s.gymId, name: gm?.name || '', disabled: !!gm?.disabled }; }),
        codes, requests, members,
      });
    }),

    'POST /api/trainer/codes': guard('code', 20, async (request, user) => {
      const body = await readBody(request);
      const gymId = body.gymId ? idOf(body.gymId) : null;
      const o = await loadOrg();
      const ok = gymId
        ? o.staff.some(s => s.gymId === gymId && s.userId === user.id && s.role === 'trainer' && !s.until) && !o.gyms.find(g => g.id === gymId)?.disabled
        : o.trainers.some(t => t.userId === user.id && !t.until);
      if (!ok) return json(403, { error: 'you cannot invite members here', code: 'forbidden' });
      const code = makeCode('TR');
      const id = newId('tc_');
      const now = Date.now();
      const maxUses = Math.max(1, Math.min(100, +body.maxUses || 1));
      const days = Math.max(1, Math.min(90, +body.days || 7));
      const expires = now + days * DAY;
      await db.prepare(
        'INSERT INTO trainer_codes (id, hash, kind, owner_id, gym_id, uses, max_uses, expires_at, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)'
      ).bind(id, await hashCode(normalizeCode(code)), 'trainer', user.id, gymId, maxUses, expires, now).run();
      await audit(db, request, cfg, 'trainer.code', { user, msg: gymId || 'free' });
      return json(200, { id, code, link: `${cfg.appOrigin}/#/settings/trainer?code=${encodeURIComponent(code)}`, expires, maxUses, gymId });
    }),

    'POST /api/trainer/codes/revoke': guard('answer', 30, async (request, user) => {
      const body = await readBody(request);
      await db.prepare('UPDATE trainer_codes SET revoked_at = ? WHERE id = ? AND owner_id = ?').bind(Date.now(), idOf(body.id), user.id).run();
      return json(200, { ok: true });
    }),

    'POST /api/trainer/requests/answer': guard('answer', 30, async (request, user) => {
      const body = await readBody(request);
      const g = await db.prepare('SELECT * FROM grants WHERE id = ? AND grantee_id = ? AND kind = ?').bind(idOf(body.id), user.id, 'trainer').first();
      if (!g || g.status !== 'pending') return json(404, { error: 'no such request', code: 'no-grant' });
      const accept = body.accept === true;
      const status = accept ? 'active' : 'ended';
      await db.prepare('UPDATE grants SET status = ?, updated_at = ?, ended_at = ? WHERE id = ?')
        .bind(status, Date.now(), accept ? null : Date.now(), g.id).run();
      const actor = { kind: 'trainer', id: user.id, name: user.name };
      await appendShareLog(db, g.member_id, { ev: accept ? 'grant.accept' : 'grant.decline', actor, grantId: g.id });
      if (accept) await notifyMember(g.member_id, 'connected', [user.name]);
      return json(200, { ok: true, status });
    }),

    'POST /api/trainer/disconnect': guard('answer', 30, async (request, user) => {
      const body = await readBody(request);
      const g = await db.prepare('SELECT * FROM grants WHERE id = ? AND grantee_id = ? AND kind = ?').bind(idOf(body.id), user.id, 'trainer').first();
      if (!g || g.status === 'ended') return json(404, { error: 'no such member', code: 'no-grant' });
      await endGrantD1(g.id, 'trainer');
      await appendShareLog(db, g.member_id, { ev: 'grant.end', actor: { kind: 'trainer', id: user.id, name: user.name }, grantId: g.id });
      return json(200, { ok: true });
    }),

    'GET /api/trainer/members': guard('list', 60, async (request, user) => {
      const o = await loadOrg();
      const names = await usersMap();
      const today = todayOf(request);
      const inactiveDays = Math.max(2, Math.min(60, Number(new URL(request.url).searchParams.get('inactive')) || 7));
      const mine = o.grants.filter(g => g.kind === 'trainer' && g.granteeId === user.id && g.status === 'active');
      const members = [];
      for (const g of mine) {
        const m = names.get(g.memberId);
        if (!m || m.disabled) continue;
        const paused = pausedWhy(o, g);
        const levels = {};
        for (const c of CATEGORY_IDS) levels[c] = paused ? 'off' : (g.scopes?.[c] || 'off');
        const S = paused ? null : await readState(db, m.id);
        const inbox = await readInbox(m.id);
        const pending = inbox.filter(i => i.kind === 'suggest' && i.status === 'open' && i.from?.id === user.id).length;
        const sum = summarize(S, levels, { today, inactiveDays, pending });
        const ids = sum.flags.find(f => f.kind === 'pr')?.ex || [];
        members.push({
          grantId: g.id, member: { id: m.id, name: m.name },
          gym: g.gymId ? { id: g.gymId, name: o.gyms.find(x => x.id === g.gymId)?.name || '' } : null,
          levels, paused, since: g.created, summary: sum, exNames: S && ids.length ? customNames(S, ids) : [],
        });
      }
      const requests = o.grants.filter(g => g.kind === 'trainer' && g.granteeId === user.id && g.status === 'pending' && names.get(g.memberId) && !names.get(g.memberId).disabled).length;
      const leads = o.staff.filter(s => s.userId === user.id && s.role === 'lead' && !s.until).map(s => ({ id: s.gymId, name: o.gyms.find(x => x.id === s.gymId)?.name || '' }));
      return json(200, { today, members, requests, leads });
    }),

    'GET /api/trainer/member': guard('detail', 60, async (request, user) => {
      const q = new URL(request.url).searchParams;
      const member = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(idOf(q.get('id'))).first());
      if (!member || member.disabled) return json(404, { error: 'no such member', code: 'not-found' });
      const o = await loadOrg();
      const acc = accessFor(o, user.id, member.id);
      if (!acc.any) return json(404, { error: 'no such member', code: 'not-found' });
      const today = todayOf(request);
      const before = isISO(q.get('before')) ? q.get('before') : null;
      const S = await readState(db, member.id);
      const proj = project(S, acc.levels, { today, before, limit: Number(q.get('limit')) || 20, nutrition: null });
      const inbox = await readInbox(member.id);
      const undos = await readUndos(member.id);
      const comments = acc.levels.workouts !== 'off' ? inbox.filter(i => i.kind === 'comment' && i.from?.id === user.id).map(i => ({ id: i.id, workoutId: i.workoutId, text: i.text, at: i.at, seen: !!i.seen })) : [];
      const suggestions = inbox.filter(i => i.kind === 'suggest' && i.from?.id === user.id).slice(-20).map(i => ({ id: i.id, at: i.at, status: i.status, summary: i.summary, cats: i.cats }));
      const changes = undos.filter(u => u.by?.id === user.id && !u.accepted).slice(-20).map(u => ({ id: u.id, at: u.at, summary: u.summary, undoneAt: u.undoneAt || null }));
      const grants = o.grants.filter(g => g.memberId === member.id && g.status === 'active' && (g.granteeId === user.id || o.staff.some(s => s.gymId === g.granteeId && s.userId === user.id && s.role === 'lead' && !s.until)))
        .map(g => ({ id: g.id, kind: g.kind, gym: g.gymId ? { id: g.gymId, name: o.gyms.find(x => x.id === g.gymId)?.name || '' } : null, since: g.created, paused: pausedWhy(o, g) }));
      return json(200, {
        member: { id: member.id, name: member.name }, today, levels: acc.levels, grants, ...proj,
        comments, suggestions, changes, pending: inbox.filter(i => i.kind === 'suggest' && i.status === 'open' && i.from?.id === user.id).length,
      });
    }),

    'GET /api/trainer/member/photo': guard('photo', 120, async (request, user) => {
      const q = new URL(request.url).searchParams;
      const member = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(idOf(q.get('id'))).first());
      if (!member || member.disabled) return json(404, { error: 'no such member', code: 'not-found' });
      const o = await loadOrg();
      const acc = accessFor(o, user.id, member.id);
      if (!acc.any) return json(404, { error: 'no such member', code: 'not-found' });
      if (acc.levels.photos === 'off') return json(403, { error: 'they do not share their photos with you', code: 'level' });
      const hash = String(q.get('hash') || '');
      if (!/^[0-9a-f]{64}$/.test(hash)) return json(400, { error: 'hash must be a lowercase sha256', code: 'bad-request' });
      const S = await readState(db, member.id);
      if (!progressPhotos(S).some(p => p.hash === hash)) return json(404, { error: 'no such photo', code: 'media-missing' });
      const row = await db.prepare('SELECT * FROM media_objects WHERE user_id = ? AND hash = ?').bind(member.id, hash).first();
      if (!row) return json(404, { error: 'no such photo', code: 'media-missing' });
      const buf = await kv.get(row.kv_key, 'arrayBuffer');
      if (!buf) return json(404, { error: 'no such photo', code: 'media-missing' });
      return mediaResponse(buf, row.mime, row.ext, hash);
    }),

    'POST /api/trainer/ops': guard('ops', 30, async (request, user) => {
      const body = await readBody(request);
      const member = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(idOf(body.memberId)).first());
      if (!member || member.disabled) return json(404, { error: 'no such member', code: 'not-found' });
      const ops = cleanOps(body.ops);
      const o = await loadOrg();
      const acc = accessFor(o, user.id, member.id);
      const apply = [], sugg = [], refused = [];
      let via = null;
      for (const op of ops) {
        const cat = OP_CATEGORY[op.op];
        const lv = acc.levels[cat];
        if (lv === 'apply') { apply.push(op); via = via || acc.via[cat]; }
        else if (lv === 'suggest') { sugg.push(op); via = via || acc.via[cat]; }
        else refused.push(op);
      }
      if (refused.length === ops.length) {
        return json(acc.any ? 403 : 404, acc.any ? { error: 'they did not let you change that', code: 'level' } : { error: 'no such member', code: 'not-found' });
      }
      const by = { kind: 'trainer', id: user.id, name: user.name };
      let undo = null, item = null;
      if (apply.length) {
        undo = (await applyFor(member, apply, by, { grantId: via })).undo;
        await notifyMember(member.id, 'change', [user.name]);
      }
      if (sugg.length) item = await suggestFor(member, sugg, by, via, txt(body.message, 300));
      return json(200, { ok: true, applied: apply.length, suggested: sugg.length, refused: refused.length, undoId: undo?.id || null, suggestionId: item?.id || null });
    }),

    'POST /api/trainer/assign': guard('list', 20, async (request, user) => {
      const body = await readBody(request);
      const ids = (Array.isArray(body.memberIds) ? body.memberIds : []).map(idOf).filter(Boolean);
      if (!ids.length || ids.length > 50) return json(400, { error: 'one to 50 members', code: 'members' });
      const own = (await readState(db, user.id)) || {};
      const src = (Array.isArray(own.routines) ? own.routines : []).find(r => r && String(r.id) === String(body.routineId));
      if (!src) return json(404, { error: 'no such routine of yours', code: 'no-routine' });
      const day = body.day == null || body.day === '' ? null : Number(body.day);
      if (day != null && !(Number.isInteger(day) && day >= 0 && day <= 6)) return json(400, { error: 'day is 0 (Sunday) to 6', code: 'day' });
      const routine = routineCopy(src);
      const need = new Set(routine.ex.map(e => String(e.id)));
      const customs = (Array.isArray(own.customEx) ? own.customEx : []).filter(c => c && need.has(String(c.id))).map(customCopy);
      const origin_ = originFor({ kind: 'trainer', id: user.id, sourceId: String(src.id), version: Number.isFinite(src._ts) ? 1 : undefined, by: user.name, server: cfg.origin });
      const ops = [
        ...customs.map(exercise => ({ op: 'custom.put', exercise })),
        { op: 'routine.put', routine, origin: origin_ },
        ...(day != null ? [{ op: 'week.add', day }] : []),
      ];
      const o = await loadOrg();
      const names = await usersMap();
      const by = { kind: 'trainer', id: user.id, name: user.name };
      const message = txt(body.message, 300);
      const results = [];
      for (const mid of [...new Set(ids)]) {
        const mRow = names.get(mid);
        const acc = mRow ? accessFor(o, user.id, mid) : { levels: {}, any: false };
        const name = mRow && acc.any ? mRow.name : '';
        if (!mRow || mRow.disabled) { results.push({ memberId: mid, name: '', outcome: 'skipped', reason: 'not-shared' }); continue; }
        const lv = acc.levels.plans || 'off';
        if (lv !== 'apply' && lv !== 'suggest') {
          results.push({ memberId: mid, name, outcome: 'skipped', reason: acc.any ? 'level' : 'not-shared' });
          continue;
        }
        try {
          if (lv === 'apply') {
            await applyFor({ id: mid, name: mRow.name }, ops, by, { grantId: acc.via.plans });
            if (message) await addInboxItem(mid, { kind: 'comment', from: by, grantId: acc.via.plans, text: message, about: routine.name });
            await notifyMember(mid, 'change', [user.name]);
            results.push({ memberId: mid, name, outcome: 'applied' });
          } else {
            await suggestFor({ id: mid, name: mRow.name }, ops, by, acc.via.plans, message);
            results.push({ memberId: mid, name, outcome: 'suggested' });
          }
        } catch (e) {
          results.push({ memberId: mid, name, outcome: 'skipped', reason: e.code || 'error' });
        }
      }
      await audit(db, request, cfg, 'trainer.assign', { user, msg: `${routine.name} → ${results.filter(r => r.outcome !== 'skipped').length}` });
      return json(200, {
        ok: true, results,
        applied: results.filter(r => r.outcome === 'applied').length,
        suggested: results.filter(r => r.outcome === 'suggested').length,
        skipped: results.filter(r => r.outcome === 'skipped').length,
      });
    }),

    'POST /api/trainer/comment': guard('comment', 30, async (request, user) => {
      const body = await readBody(request);
      const member = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(idOf(body.memberId)).first());
      if (!member || member.disabled) return json(404, { error: 'no such member', code: 'not-found' });
      const o = await loadOrg();
      const acc = accessFor(o, user.id, member.id);
      if (acc.levels.workouts === 'off') return json(acc.any ? 403 : 404, { error: 'they do not share workouts with you', code: 'level' });
      const msg = txt(body.text, 1000);
      if (!msg) return json(400, { error: 'say something first', code: 'empty' });
      const S = (await readState(db, member.id)) || {};
      const w = (Array.isArray(S.workouts) ? S.workouts : []).find(x => x && String(x.id ?? `${x.d}|${x.start}`) === String(body.workoutId));
      if (!w) return json(404, { error: 'no such workout', code: 'no-workout' });
      const by = { kind: 'trainer', id: user.id, name: user.name };
      const item = await addInboxItem(member.id, { kind: 'comment', from: by, grantId: acc.via.workouts, workoutId: String(body.workoutId), workout: { d: w.d, name: String(w.name || '').slice(0, 80) }, text: msg });
      await appendShareLog(db, member.id, { ev: 'trainer.comment', actor: by, cat: 'workouts' });
      await notifyMember(member.id, 'comment', [user.name], msg);
      return json(200, { ok: true, id: item.id });
    }),

    'POST /api/trainer/leave-gym': guard('answer', 20, async (request, user) => {
      const body = await readBody(request);
      const gid = idOf(body.gymId);
      const st = await db.prepare("SELECT 1 FROM gym_staff WHERE gym_id = ? AND user_id = ? AND role = 'trainer' AND until IS NULL").bind(gid, user.id).first();
      if (!st) return json(404, { error: 'you do not train there', code: 'not-trainer' });
      await db.prepare("UPDATE gym_staff SET until = ? WHERE gym_id = ? AND user_id = ? AND role = 'trainer' AND until IS NULL").bind(Date.now(), gid, user.id).run();
      await audit(db, request, cfg, 'trainer.leave-gym', { user, msg: gid });
      return json(200, { ok: true, members: 0 });
    }),

    'GET /api/gym': guard('list', 60, async (request, user) => {
      const gid = idOf(new URL(request.url).searchParams.get('id'));
      const o = await loadOrg();
      const isLead = gid && o.staff.some(s => s.gymId === gid && s.userId === user.id && s.role === 'lead' && !s.until);
      const gym = gid ? o.gyms.find(g => g.id === gid) : null;
      if (!isLead || !gym) return json(404, { error: 'no such gym', code: 'not-found' });
      const names = await usersMap();
      const person = uid => ({ id: uid, name: names.get(uid)?.name || '' });
      const today = todayOf(request);
      const trainerIds = o.staff.filter(s => s.gymId === gid && s.role === 'trainer' && !s.until).map(s => s.userId);
      const gymGrants = o.grants.filter(g => g.gymId === gid && g.status === 'active');
      const trainers = trainerIds.map(id => ({ ...person(id), members: gymGrants.filter(g => g.kind === 'trainer' && g.granteeId === id).length }));
      const members = [];
      for (const m of o.memberships.filter(x => x.gymId === gid && !x.until)) {
        const u = names.get(m.userId);
        if (!u || u.disabled) continue;
        const lead = gymGrants.find(g => g.kind === 'lead' && g.memberId === u.id);
        const levels = lead ? cleanScopes(lead.scopes, 'view') : cleanScopes({}, 'view');
        const shares = CATEGORY_IDS.filter(c => rank(levels[c]) > 0);
        const S = shares.length ? await readState(db, u.id) : null;
        members.push({
          member: person(u.id), since: m.since, sharesWithLead: shares.length > 0, levels,
          trainers: gymGrants.filter(g => g.kind === 'trainer' && g.memberId === u.id && trainerIds.includes(g.granteeId)).map(g => person(g.granteeId)),
          summary: summarize(S, levels, { today }),
        });
      }
      const codes = o.codes.filter(c => c.ownerId === user.id && c.kind === 'gym' && c.gymId === gid && !c.revokedAt && c.expires > Date.now()).map(c => ({ id: c.id, uses: c.uses, maxUses: c.maxUses, expires: c.expires }));
      return json(200, {
        gym: { id: gym.id, name: gym.name, contact: gym.contact || '', disabled: !!gym.disabled, leads: o.staff.filter(s => s.gymId === gid && s.role === 'lead' && !s.until).map(s => names.get(s.userId)?.name).filter(Boolean) },
        leadMode, today, trainers, members, codes, iAmTrainer: trainerIds.includes(user.id),
      });
    }),

    'POST /api/gym/code': guard('code', 20, async (request, user) => {
      const body = await readBody(request);
      const gid = idOf(body.gymId);
      const lead = await db.prepare("SELECT 1 FROM gym_staff WHERE gym_id = ? AND user_id = ? AND role = 'lead' AND until IS NULL").bind(gid, user.id).first();
      if (!lead) return json(403, { error: 'only the gym lead hands out its code', code: 'forbidden' });
      const code = makeCode('GY');
      const id = newId('gc_');
      const now = Date.now();
      const maxUses = Math.max(1, Math.min(500, +body.maxUses || 50));
      const days = Math.max(1, Math.min(365, +body.days || 30));
      const expires = now + days * DAY;
      await db.prepare('INSERT INTO trainer_codes (id, hash, kind, owner_id, gym_id, uses, max_uses, expires_at, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)')
        .bind(id, await hashCode(normalizeCode(code)), 'gym', user.id, gid, maxUses, expires, now).run();
      await audit(db, request, cfg, 'gym.code', { user, msg: gid });
      return json(200, { id, code, link: `${cfg.appOrigin}/#/settings/trainer?code=${encodeURIComponent(code)}`, expires, maxUses, gymId: gid });
    }),

    'POST /api/gym/staff': guard('answer', 20, async (request, user) => {
      const body = await readBody(request);
      const gid = idOf(body.gymId);
      const lead = await db.prepare("SELECT 1 FROM gym_staff WHERE gym_id = ? AND user_id = ? AND role = 'lead' AND until IS NULL").bind(gid, user.id).first();
      if (!lead) return json(404, { error: 'no such gym', code: 'not-found' });
      const target = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(idOf(txt(body.user, 80))).first());
      if (!target || target.disabled) return json(404, { error: 'no account with that id', code: 'no-user' });
      const on = body.on !== false;
      if (on) {
        await db.prepare("INSERT OR IGNORE INTO gym_staff (gym_id, user_id, role, since) VALUES (?, ?, 'trainer', ?)").bind(gid, target.id, Date.now()).run();
      } else {
        await db.prepare("UPDATE gym_staff SET until = ? WHERE gym_id = ? AND user_id = ? AND role = 'trainer' AND until IS NULL").bind(Date.now(), gid, target.id).run();
      }
      await audit(db, request, cfg, on ? 'gym.staff.add' : 'gym.staff.remove', { user, target, msg: gid });
      return json(200, { ok: true, trainer: { id: target.id, name: target.name }, on });
    }),

    'GET /api/sharing/inbox': guard('read', 60, async (request, user) => {
      const t = Date.now();
      await db.prepare("UPDATE share_inbox SET status = 'expired', answered_at = ? WHERE user_id = ? AND status = 'open' AND expires_at IS NOT NULL AND expires_at <= ?").bind(t, user.id, t).run();
      const items = (await readInbox(user.id)).reverse().slice(0, 100).map(({ ops, ...rest }) => rest);
      const undo = (await readUndos(user.id)).reverse().slice(0, 50).map(u => ({
        id: u.id, at: u.at, by: u.by, accepted: !!u.accepted, cats: u.cats, summary: u.summary, undoneAt: u.undoneAt || null,
        canUndo: !u.undoneAt && u.at > t - UNDO_DAYS * DAY,
      }));
      const unseen = items.filter(i => !i.seen && i.status === 'open').length;
      return json(200, { items, undo, unseen });
    }),

    'POST /api/sharing/inbox/seen': guard('write', 60, async (request, user) => {
      const body = await readBody(request);
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : null;
      if (!ids) {
        const res = await db.prepare('UPDATE share_inbox SET seen = 1 WHERE user_id = ? AND seen = 0').bind(user.id).run();
        return json(200, { ok: true, seen: res?.meta?.changes || 0 });
      }
      let seen = 0;
      for (const id of ids.slice(0, 100)) {
        const res = await db.prepare('UPDATE share_inbox SET seen = 1 WHERE user_id = ? AND id = ? AND seen = 0').bind(user.id, id).run();
        seen += res?.meta?.changes || 0;
      }
      return json(200, { ok: true, seen });
    }),

    'POST /api/sharing/inbox/answer': guard('write', 30, async (request, user) => {
      const body = await readBody(request);
      const row = await db.prepare('SELECT * FROM share_inbox WHERE id = ? AND user_id = ?').bind(String(body.id || ''), user.id).first();
      if (!row) return json(404, { error: 'nothing like that in your inbox', code: 'no-item' });
      const item = { ...row, ...JSON.parse(row.data_json || '{}'), from: row.from_json ? JSON.parse(row.from_json) : null };
      const done = st => db.prepare('UPDATE share_inbox SET status = ?, seen = 1, answered_at = ? WHERE id = ?').bind(st, Date.now(), item.id).run();
      if (item.kind === 'notice' || item.kind === 'comment') { await done('read'); return json(200, { ok: true, status: 'read' }); }
      if (item.status !== 'open') return json(410, { error: 'that one is not open any more', code: 'not-open', status: item.status });
      const yes = body.accept === true;
      if (item.kind === 'suggest') {
        const g = await db.prepare('SELECT * FROM grants WHERE id = ?').bind(item.grant_id).first();
        if (!g || g.status !== 'active') { await done('expired'); return json(410, { error: 'that connection ended, so the suggestion did too', code: 'expired' }); }
        if (!yes) {
          await done('declined');
          await appendShareLog(db, user.id, { ev: 'suggest.decline', actor: { kind: 'self', id: user.id, name: user.name }, peer: item.from });
          return json(200, { ok: true, status: 'declined' });
        }
        const { undo } = await applyFor(user, item.ops, item.from, { accepted: true, grantId: item.grant_id });
        await done('accepted');
        return json(200, { ok: true, status: 'accepted', undoId: undo.id });
      }
      return json(400, { error: 'cannot answer that', code: 'kind' });
    }),

    'POST /api/sharing/undo': guard('write', 20, async (request, user) => {
      const body = await readBody(request);
      const row = await db.prepare('SELECT * FROM share_undo WHERE id = ? AND user_id = ?').bind(String(body.id || ''), user.id).first();
      if (!row) return json(404, { error: 'nothing to undo there', code: 'no-undo' });
      if (row.undone_at) return json(409, { error: 'already undone', code: 'already-undone' });
      if (row.at < Date.now() - UNDO_DAYS * DAY) return json(410, { error: 'too old to undo', code: 'too-old' });
      const u = JSON.parse(row.data_json || '{}');
      const changed = await writeStateAs(db, cfg, user.id, (S, t) => {
        const now = fingerprintOf(S, u.touched || []);
        const moved = Object.keys(u.fp || {}).some(k => now[k] !== u.fp[k]);
        if (moved && body.force !== true) return true;
        applyRestores(S, u.inverse || [], { t });
        return false;
      }, { skipIf: v => v === true, onAfterWrite });
      if (changed) return json(409, { error: 'you changed it since; undo anyway?', code: 'changed-since' });
      await db.prepare('UPDATE share_undo SET undone_at = ? WHERE id = ?').bind(Date.now(), row.id).run();
      const summaryLine = (u.summary || []).map(s => `${s.kind}${s.name ? ' ' + s.name : ''}`).join(', ').slice(0, 200);
      await appendShareLog(db, user.id, { ev: 'trainer.undo', actor: { kind: 'self', id: user.id, name: user.name }, peer: u.by, msg: summaryLine });
      return json(200, { ok: true });
    }),

    'GET /api/sharing/preview': guard('read', 60, async (request, user) => {
      const g = await db.prepare('SELECT * FROM grants WHERE id = ? AND member_id = ?').bind(idOf(new URL(request.url).searchParams.get('grant')), user.id).first();
      if (!g || g.status === 'ended') return json(404, { error: 'no such connection', code: 'no-grant' });
      const scopes = JSON.parse(g.scopes_json || '{}');
      const levels = cleanScopes(scopes, g.kind === 'lead' ? 'view' : 'apply');
      for (const c of CATEGORY_IDS) if (levels[c] !== 'off') levels[c] = 'view';
      const today = todayOf(request);
      return json(200, {
        member: { id: user.id, name: user.name }, today,
        levels: cleanScopes(scopes, g.kind === 'lead' ? 'view' : 'apply'),
        ...project(await readState(db, user.id), levels, { today, nutrition: null }),
        comments: [], suggestions: [], changes: [],
      });
    }),

    'GET /api/admin/gyms': adminGuard(async () => {
      const o = await loadOrg();
      const names = await usersMap();
      const gyms = o.gyms.map(g => ({
        ...g,
        counts: {
          leads: o.staff.filter(s => s.gymId === g.id && s.role === 'lead' && !s.until).length,
          trainers: o.staff.filter(s => s.gymId === g.id && s.role === 'trainer' && !s.until).length,
          members: o.memberships.filter(m => m.gymId === g.id && !m.until).length,
        },
        staff: o.staff.filter(s => s.gymId === g.id && !s.until).map(s => ({ userId: s.userId, name: names.get(s.userId)?.name || '', role: s.role, since: s.since, ...(s.source ? { source: s.source } : {}) })),
      }));
      return json(200, {
        leadMode, gyms,
        freeTrainers: o.trainers.filter(t => !t.until).map(t => ({ id: t.userId, name: names.get(t.userId)?.name || '', since: t.since })),
        grants: o.grants.filter(g => g.status === 'active').length,
      });
    }),

    'POST /api/admin/gyms/new': adminGuard(async (request, admin) => {
      const body = await readBody(request);
      const name = txt(body.name, 60);
      if (!name) return json(400, { error: 'a gym needs a name', code: 'name' });
      const count = await db.prepare('SELECT COUNT(*) AS c FROM gyms').first();
      if (Number(count?.c || 0) >= 200) return json(400, { error: 'that is a lot of gyms already', code: 'gym-limit' });
      const gym = { id: newId('g_'), name, contact: txt(body.contact, 200), created: Date.now(), disabled: false };
      await db.prepare('INSERT INTO gyms (id, name, contact, created_at, disabled) VALUES (?, ?, ?, ?, 0)').bind(gym.id, gym.name, gym.contact, gym.created).run();
      await audit(db, request, cfg, 'admin.gym.create', { user: admin, msg: name });
      return json(200, { ok: true, gym });
    }),

    'POST /api/admin/gyms/update': adminGuard(async (request, admin) => {
      const body = await readBody(request);
      const gid = idOf(body.id);
      const g = await db.prepare('SELECT * FROM gyms WHERE id = ?').bind(gid).first();
      if (!g) return json(404, { error: 'no such gym', code: 'no-gym' });
      const name = typeof body.name === 'string' ? txt(body.name, 60) : g.name;
      if (!name) return json(400, { error: 'a gym needs a name', code: 'name' });
      const contact = typeof body.contact === 'string' ? txt(body.contact, 200) : g.contact;
      const disabled = typeof body.disabled === 'boolean' ? (body.disabled ? 1 : 0) : g.disabled;
      await db.prepare('UPDATE gyms SET name = ?, contact = ?, disabled = ? WHERE id = ?').bind(name, contact, disabled, gid).run();
      await audit(db, request, cfg, 'admin.gym.update', { user: admin, msg: name });
      return json(200, { ok: true, gym: { id: gid, name, contact, created: g.created_at, disabled: !!disabled } });
    }),

    'POST /api/admin/gyms/staff': adminGuard(async (request, admin) => {
      const body = await readBody(request);
      const role = body.role === 'lead' || body.role === 'trainer' ? body.role : null;
      if (!role) return json(400, { error: 'role is lead or trainer', code: 'role' });
      const target = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(idOf(body.userId)).first());
      if (!target) return json(404, { error: 'no such user' });
      const gid = idOf(body.gymId);
      const g = await db.prepare('SELECT name FROM gyms WHERE id = ?').bind(gid).first();
      if (!g) return json(404, { error: 'no such gym' });
      const on = body.on !== false;
      if (on) {
        const cur = await db.prepare('SELECT 1 FROM gym_staff WHERE gym_id = ? AND user_id = ? AND role = ? AND until IS NULL').bind(gid, target.id, role).first();
        if (!cur) await db.prepare('INSERT INTO gym_staff (gym_id, user_id, role, since) VALUES (?, ?, ?, ?)').bind(gid, target.id, role, Date.now()).run();
      } else {
        await db.prepare('UPDATE gym_staff SET until = ? WHERE gym_id = ? AND user_id = ? AND role = ? AND until IS NULL').bind(Date.now(), gid, target.id, role).run();
      }
      await audit(db, request, cfg, on ? 'admin.gym.staff.add' : 'admin.gym.staff.remove', { user: admin, target, msg: `${role} @ ${g.name}` });
      return json(200, { ok: true });
    }),

    'POST /api/admin/user/trainer': adminGuard(async (request, admin) => {
      const body = await readBody(request);
      const target = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(idOf(body.id)).first());
      if (!target) return json(404, { error: 'no such user' });
      const free = body.free === true;
      if (free) {
        const cur = await db.prepare('SELECT 1 FROM free_trainers WHERE user_id = ? AND until IS NULL').bind(target.id).first();
        if (!cur) await db.prepare('INSERT INTO free_trainers (user_id, since) VALUES (?, ?)').bind(target.id, Date.now()).run();
      } else {
        await db.prepare('UPDATE free_trainers SET until = ? WHERE user_id = ? AND until IS NULL').bind(Date.now(), target.id).run();
      }
      await audit(db, request, cfg, free ? 'admin.trainer.add' : 'admin.trainer.remove', { user: admin, target });
      return json(200, { ok: true, free });
    }),
  };
}
