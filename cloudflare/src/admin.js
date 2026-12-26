// Admin dashboard, user management, invites, recovery, and audit routes on D1.
import {
  makeCode12, hashResetCode, RESET_TTL_MS, nameKey, randomHex,
} from './crypto.js';
import { json, readBody, text } from './http.js';
import { windowTake } from './rate-limit.js';
import { audit, queryAudit } from './audit.js';
import {
  userRowToObj, isAdmin, isOwner, requireAdmin, requireOwner, removeAccount,
} from './session.js';
import { issueRecovery, hasPassword } from './auth.js';
import { readState, readStateMeta, livePresence, records } from './data.js';
import { appendShareLog } from './tokens.js';

export function adminRoutes({ db, kv, secret, cfg, env = null, fetchImpl = fetch }) {
  const adminGuard = async request => {
    const r = await requireAdmin(request, db, secret, cfg, audit);
    return r;
  };
  const ownerGuard = async request => {
    const r = await requireOwner(request, db, secret, cfg, audit);
    return r;
  };

  async function nameTakenAdmin(name, exceptId) {
    const k = nameKey(name);
    const now = Date.now();
    const { results } = await db.prepare('SELECT id, name_key, email, pw_hash, pw_reset_json FROM users WHERE name_key = ? OR email = ?').bind(k, k).all();
    for (const r of results || []) {
      if (r.id === exceptId) continue;
      if (r.email === k) return true;
      const reset = r.pw_reset_json ? JSON.parse(r.pw_reset_json) : null;
      if ((!!r.pw_hash || !!(reset && reset.exp > now)) && r.name_key === k) return true;
    }
    return false;
  }

  return {
    'GET /api/admin/users': async request => {
      const a = await adminGuard(request);
      if (a.error) return a.error;
      const view = cfg.adminDataView;
      const { results: userRows } = await db.prepare('SELECT * FROM users ORDER BY created_at ASC').all();
      const { results: subRows } = await db.prepare('SELECT DISTINCT user_id FROM push_subscriptions').all();
      const pushSet = new Set((subRows || []).map(r => r.user_id));

      const users = [];
      for (const row of userRows || []) {
        const u = userRowToObj(row);
        const S = (await readState(db, u.id)) || {};
        const workouts = records(S.workouts);
        const last = workouts[workouts.length - 1];
        const live = await livePresence(db, u.id);
        const adminFlag = isAdmin(u, cfg);
        const ownerFlag = await isOwner(u, db, cfg);
        const lastSync = Math.max(S?._ts || 0, u.lastPull || 0) || null;
        users.push({
          id: u.id,
          name: u.name,
          created: u.created || null,
          disabled: !!u.disabled,
          admin: adminFlag,
          owner: ownerFlag,
          invitedBy: u.invitedBy || null,
          workouts: workouts.length,
          ...(view ? { lastWorkout: last ? last.d : null } : {}),
          lastSync,
          hasPush: pushSet.has(u.id),
          live: live ? (view ? live : { startedAt: live.startedAt }) : null,
          ...(cfg.passwordLogin ? { password: hasPassword(u), email: u.email || null } : {}),
        });
      }
      if (view) await audit(db, request, cfg, 'admin.data-view', { user: a.user, msg: 'user list' });
      return json(200, {
        users,
        invite_only: cfg.inviteOnly,
        data_view: view,
        ...(cfg.trainers ? { trainers: true } : {}),
        ...(cfg.passwordLogin ? { password_login: true } : {}),
        now: Date.now(),
      });
    },

    'GET /api/admin/user': async request => {
      const a = await adminGuard(request);
      if (a.error) return a.error;
      const id = new URL(request.url).searchParams.get('id') || '';
      const u = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first());
      if (!u) return json(404, { error: 'no such user' });

      const S = (await readState(db, u.id)) || {};
      const meta = await readStateMeta(db, u.id);
      const bytes = meta?.bytes || 0;
      const hasPush = !!(await db.prepare('SELECT 1 FROM push_subscriptions WHERE user_id = ? LIMIT 1').bind(u.id).first());
      const recLink = await db.prepare('SELECT expires_at FROM device_links WHERE user_id = ? AND kind = ? AND expires_at > ? LIMIT 1')
        .bind(u.id, 'recovery', Date.now()).first();

      let trainerRoles = null;
      let activeGrants = 0;
      if (cfg.trainers) {
        const free = await db.prepare('SELECT 1 FROM free_trainers WHERE user_id = ? AND until IS NULL LIMIT 1').bind(u.id).first();
        const { results: staff } = await db.prepare('SELECT gym_id AS gymId, role, since FROM gym_staff WHERE user_id = ? AND until IS NULL').bind(u.id).all();
        const { results: mem } = await db.prepare('SELECT gym_id FROM gym_memberships WHERE user_id = ? AND until IS NULL').bind(u.id).all();
        const gCount = await db.prepare('SELECT COUNT(*) AS c FROM grants WHERE member_id = ? AND status = ?').bind(u.id, 'active').first();
        trainerRoles = { freeTrainer: !!free, staff: staff || [], memberOf: (mem || []).map(m => m.gym_id) };
        activeGrants = Number(gCount?.c || 0);
      }

      const base = {
        user: {
          id: u.id,
          name: u.name,
          created: u.created || null,
          disabled: !!u.disabled,
          admin: isAdmin(u, cfg),
          owner: await isOwner(u, db, cfg),
          invitedBy: u.invitedBy || null,
          ...(cfg.passwordLogin ? {
            password: hasPassword(u),
            email: u.email || null,
            resetUntil: u.pwReset?.exp > Date.now() ? u.pwReset.exp : null,
          } : {}),
          recoveryUntil: recLink?.expires_at || null,
        },
        unit: S.unit || 'kg',
        lastSync: Math.max(S?._ts || 0, u.lastPull || 0) || null,
        hasPush,
        bytes,
        counts: {
          workouts: records(S.workouts).length,
          bodyweight: records(S.bodyweight).length,
          measurements: records(S.measurements).length,
          routines: records(S.routines).length,
        },
        ...(cfg.trainers ? { roles: trainerRoles, grants: activeGrants } : {}),
        data_view: false,
      };

      if (!cfg.adminDataView) return json(200, base);
      const wait = await windowTake(db, `admind:${a.user.id}`, 30, 60000);
      if (wait) return json(429, { error: 'slow down a little', code: 'rate-limited', retryAfter: wait }, { 'Retry-After': String(wait) });

      await audit(db, request, cfg, 'admin.data-view', { user: a.user, target: u });
      if (u.id !== a.user.id) {
        await appendShareLog(db, u.id, { ev: 'data.admin-view', actor: { kind: 'admin', id: a.user.id, name: a.user.name } });
      }
      return json(200, {
        ...base,
        data_view: true,
        routines: records(S.routines).map(r => ({ id: r.id, name: r.name, emoji: r.emoji, count: records(r.ex).length })),
        bodyweight: records(S.bodyweight),
        workouts: records(S.workouts).reverse().map(({ media, ...w }) => w),
      });
    },

    'POST /api/admin/user/recovery': async request => {
      const a = await adminGuard(request);
      if (a.error) return a.error;
      const body = await readBody(request);
      const u = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(text(body.id)).first());
      if (!u) return json(404, { error: 'no such user' });
      if (u.id === a.user.id) return json(400, { error: 'you are signed in: add a passkey in Settings instead', code: 'self' });
      if (await isOwner(u, db, cfg)) return json(403, { error: 'the owner recovers with wrangler d1 execute', code: 'owner' });
      if (isAdmin(u, cfg) && !(await isOwner(a.user, db, cfg))) {
        await audit(db, request, cfg, 'admin.denied', { ok: false, user: a.user, target: u, msg: 'recovery' });
        return json(403, { error: 'only the owner can make a recovery code for an admin' });
      }
      if (u.disabled) return json(400, { error: 'enable the account first', code: 'disabled' });
      const { code, link } = await issueRecovery(db, request, cfg, u, a.user);
      return json(200, { ok: true, name: u.name, code, expires: link.exp });
    },

    ...(cfg.passwordLogin ? {
      'POST /api/admin/user/password-reset': async request => {
        const a = await adminGuard(request);
        if (a.error) return a.error;
        const body = await readBody(request);
        const u = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(text(body.id)).first());
        if (!u) return json(404, { error: 'no such user' });
        if (isAdmin(u, cfg)) return json(400, { error: 'an admin sets their own password in Settings' });
        if (await nameTakenAdmin(u.name, u.id)) {
          return json(409, { error: 'another profile already signs in with this name', code: 'name-taken' });
        }
        const code = makeCode12();
        const exp = Date.now() + RESET_TTL_MS;
        const pwReset = JSON.stringify({ h: await hashResetCode(code), exp, by: a.user.id });
        await db.batch([
          db.prepare('UPDATE users SET pw_hash = NULL, pw_set_at = NULL, pw_reset_json = ?, sv = sv + 1 WHERE id = ?').bind(pwReset, u.id),
          db.prepare('DELETE FROM pairings WHERE user_id = ?').bind(u.id),
          db.prepare('DELETE FROM device_links WHERE user_id = ?').bind(u.id),
          db.prepare('DELETE FROM presence WHERE user_id = ?').bind(u.id),
        ]);
        await audit(db, request, cfg, 'admin.password.reset', { user: a.user, target: u });
        return json(200, { ok: true, name: u.name, code, expires: exp });
      },
    } : {}),

    'POST /api/admin/user/disable': async request => {
      const a = await adminGuard(request);
      if (a.error) return a.error;
      const body = await readBody(request);
      const u = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(text(body.id)).first());
      if (!u) return json(404, { error: 'no such user' });
      if (isAdmin(u, cfg)) return json(400, { error: 'cannot disable an admin' });
      const disabled = !!body.disabled;
      const stmts = [db.prepare('UPDATE users SET disabled = ? WHERE id = ?').bind(disabled ? 1 : 0, u.id)];
      if (disabled) {
        stmts.push(
          db.prepare('DELETE FROM presence WHERE user_id = ?').bind(u.id),
          db.prepare('DELETE FROM device_links WHERE user_id = ?').bind(u.id)
        );
      }
      await db.batch(stmts);
      await audit(db, request, cfg, disabled ? 'admin.user.disable' : 'admin.user.enable', { user: a.user, target: u });
      return json(200, { ok: true, id: u.id, disabled });
    },

    'POST /api/admin/user/delete': async request => {
      const a = await adminGuard(request);
      if (a.error) return a.error;
      const body = await readBody(request);
      const u = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(text(body.id)).first());
      if (!u) return json(404, { error: 'no such user' });
      if (u.id === a.user.id) return json(400, { error: 'you cannot delete your own account' });
      const { results: allUsers } = await db.prepare('SELECT id, is_admin FROM users').all();
      const adminCount = (allUsers || []).filter(r => r.is_admin || cfg.adminUids.includes(r.id)).length;
      if (isAdmin(u, cfg) && adminCount <= 1) return json(400, { error: 'cannot delete the last admin' });
      if (await isOwner(u, db, cfg)) return json(400, { error: 'the owner cannot be deleted; hand the role to another admin first' });
      if (isAdmin(u, cfg) && !(await isOwner(a.user, db, cfg))) {
        await audit(db, request, cfg, 'admin.denied', { ok: false, user: a.user, target: u });
        return json(403, { error: 'only the owner can delete an admin' });
      }
      const name = u.name;
      await removeAccount(db, kv, u.id, { env, secret, cfg, fetchImpl });
      await audit(db, request, cfg, 'admin.user.delete', { user: a.user, msg: name });
      return json(200, { ok: true, id: u.id });
    },

    'POST /api/admin/user/role': async request => {
      const a = await ownerGuard(request);
      if (a.error) return a.error;
      const body = await readBody(request);
      const u = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(text(body.id)).first());
      if (!u) return json(404, { error: 'no such user' });
      if (u.id === a.user.id) return json(400, { error: 'the owner stays an admin' });
      if (typeof body.admin !== 'boolean') return json(400, { error: 'admin must be true or false' });
      if (cfg.adminUids.includes(u.id)) return json(400, { error: 'this admin is set in ADMIN_UIDS on the server' });
      if (body.admin && u.disabled) return json(400, { error: 'enable the account first' });
      await db.prepare('UPDATE users SET is_admin = ?, is_owner = CASE WHEN ? = 1 THEN is_owner ELSE 0 END WHERE id = ?')
        .bind(body.admin ? 1 : 0, body.admin ? 1 : 0, u.id).run();
      await audit(db, request, cfg, body.admin ? 'admin.role.grant' : 'admin.role.revoke', { user: a.user, target: u });
      return json(200, { ok: true, id: u.id, admin: body.admin });
    },

    'POST /api/admin/owner': async request => {
      const a = await ownerGuard(request);
      if (a.error) return a.error;
      const body = await readBody(request);
      const u = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(text(body.id)).first());
      if (!u) return json(404, { error: 'no such user' });
      if (u.id === a.user.id) return json(400, { error: 'you already are the owner' });
      if (!isAdmin(u, cfg) || u.disabled) return json(400, { error: 'make them an admin first' });
      await db.batch([
        db.prepare('UPDATE users SET is_owner = 0'),
        db.prepare('UPDATE users SET is_owner = 1 WHERE id = ?').bind(u.id),
      ]);
      await audit(db, request, cfg, 'admin.owner.transfer', { user: a.user, target: u });
      return json(200, { ok: true, id: u.id });
    },

    'GET /api/admin/invites': async request => {
      const a = await adminGuard(request);
      if (a.error) return a.error;
      const { results } = await db.prepare(
        'SELECT i.*, u.name AS used_by_name FROM invites i LEFT JOIN users u ON u.id = i.used_by ORDER BY i.created_at DESC'
      ).all();
      const invites = (results || []).map(i => ({
        code: i.code,
        note: i.note,
        createdBy: i.created_by,
        created: i.created_at,
        usedBy: i.used_by || undefined,
        usedAt: i.used_at || undefined,
        usedByName: i.used_by ? (i.used_by_name || null) : null,
      }));
      return json(200, { invites, invite_only: cfg.inviteOnly });
    },

    'POST /api/admin/invites/new': async request => {
      const a = await adminGuard(request);
      if (a.error) return a.error;
      const body = await readBody(request);
      let code;
      for (let i = 0; i < 10; i++) {
        code = randomHex(8).toUpperCase();
        const exists = await db.prepare('SELECT code FROM invites WHERE code = ?').bind(code).first();
        if (!exists) break;
      }
      const invite = {
        code,
        note: text(body.note).slice(0, 60),
        createdBy: a.user.id,
        created: new Date().toISOString(),
      };
      await db.prepare('INSERT INTO invites (code, note, created_by, created_at) VALUES (?, ?, ?, ?)')
        .bind(invite.code, invite.note, invite.createdBy, invite.created).run();
      await audit(db, request, cfg, 'admin.invite.create', { user: a.user, msg: code });
      return json(200, { invite });
    },

    'POST /api/admin/invites/revoke': async request => {
      const a = await adminGuard(request);
      if (a.error) return a.error;
      const body = await readBody(request);
      const code = text(body.code).toUpperCase();
      const inv = await db.prepare('SELECT * FROM invites WHERE code = ?').bind(code).first();
      if (!inv) return json(404, { error: 'no such code' });
      if (inv.used_by) return json(400, { error: 'already used, cannot revoke' });
      await db.prepare('DELETE FROM invites WHERE code = ?').bind(code).run();
      await audit(db, request, cfg, 'admin.invite.revoke', { user: a.user, msg: code });
      return json(200, { ok: true });
    },

    'GET /api/admin/audit': async request => {
      const a = await adminGuard(request);
      if (a.error) return a.error;
      const q = new URL(request.url).searchParams;
      const beforeParam = q.get('before');
      const result = await queryAudit(db, cfg, {
        limit: q.get('limit'),
        before: beforeParam != null ? Number(beforeParam) : null,
        cat: q.get('cat') || '',
      });
      return json(200, result);
    },

    'POST /api/admin/audit/clear': async request => {
      const a = await ownerGuard(request);
      if (a.error) return a.error;
      await db.prepare('DELETE FROM audit_log').run();
      await audit(db, request, cfg, 'admin.audit.clear', { user: a.user });
      return json(200, { ok: true });
    },
  };
}
