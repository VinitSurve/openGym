// D1-backed security audit log with retention and IP masking.
import { clientIp, limitAddress } from './http.js';
import { windowTake } from './rate-limit.js';

export async function audit(db, request, cfg, ev, f = {}) {
  if (!cfg.auditOn) return;
  const uid = f.user ? f.user.id : (f.uid || null);
  const name = f.user ? String(f.user.name || '').slice(0, 40) : (f.name ? String(f.name).slice(0, 40) : null);
  const tgt = f.target ? f.target.id : null;
  const tname = f.target ? String(f.target.name || '').slice(0, 40) : null;
  const msg = f.msg ? String(f.msg).slice(0, 120) : null;
  const act = f.act ? String(f.act).slice(0, 40) : null;
  const ip = request ? clientIp(request, cfg) : null;
  try {
    await db.prepare(
      'INSERT INTO audit_log (ts, ev, ok, uid, name, tgt, tname, msg, act, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(Date.now(), ev, f.ok === false ? 0 : 1, uid, name, tgt, tname, msg, act, ip).run();
  } catch (e) {
    console.error('audit write failed:', e?.message || e);
  }
}

export async function auditFail(db, request, cfg, ev, f = {}) {
  if (!cfg.auditOn) return;
  const addr = request ? limitAddress(request) : 'cli';
  const w1 = await windowTake(db, `fa:${ev}|${addr}`, 10, 60000);
  if (w1) return;
  const w2 = await windowTake(db, `faa:${ev}`, 120, 60000);
  if (w2) return;
  await audit(db, request, cfg, ev, f);
}

export async function pruneAudit(db, cfg, now = Date.now()) {
  if (!cfg.auditOn) return;
  if (cfg.auditDays > 0) {
    const cut = now - cfg.auditDays * 86400000;
    await db.prepare('DELETE FROM audit_log WHERE ts < ?').bind(cut).run();
  }
  if (cfg.auditMax > 0) {
    await db.prepare(
      'DELETE FROM audit_log WHERE id NOT IN (SELECT id FROM audit_log ORDER BY id DESC LIMIT ?)'
    ).bind(cfg.auditMax).run();
  }
}

export async function queryAudit(db, cfg, { limit = 100, before = null, cat = '' } = {}) {
  const lim = Math.max(1, Math.min(200, Number(limit) || 100));
  const conds = [];
  const binds = [];
  if (cfg.auditDays > 0) {
    conds.push('ts >= ?');
    binds.push(Date.now() - cfg.auditDays * 86400000);
  }
  if (cat === 'fail') {
    conds.push('ok = 0');
  } else if (cat) {
    conds.push('ev LIKE ?');
    binds.push(cat + '.%');
  }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  const countRow = await db.prepare(`SELECT COUNT(*) AS c FROM audit_log ${where}`).bind(...binds).first();
  const total = Math.min(cfg.auditMax || Infinity, Number(countRow?.c || 0));

  const pageConds = [...conds];
  const pageBinds = [...binds];
  if (before != null && Number.isFinite(before)) {
    pageConds.push('id < ?');
    pageBinds.push(before);
  }
  const pageWhere = pageConds.length ? 'WHERE ' + pageConds.join(' AND ') : '';
  const { results } = await db.prepare(
    `SELECT id, ts, ev, ok, uid, name, tgt, tname, msg, act, ip FROM audit_log ${pageWhere} ORDER BY id DESC LIMIT ?`
  ).bind(...pageBinds, lim).all();

  const events = (results || []).map(r => ({
    id: r.id,
    ts: r.ts,
    ev: r.ev,
    ok: !!r.ok,
    ...(r.uid ? { uid: r.uid } : {}),
    ...(r.name ? { name: r.name } : {}),
    ...(r.tgt ? { tgt: r.tgt } : {}),
    ...(r.tname ? { tname: r.tname } : {}),
    ...(r.msg ? { msg: r.msg } : {}),
    ...(r.act ? { act: r.act } : {}),
    ...(r.ip ? { ip: r.ip } : {}),
  }));

  return {
    events,
    total,
    nextBefore: events.length === lim ? events[events.length - 1].id : null,
    enabled: cfg.auditOn,
    ip_mode: cfg.auditIp,
    retention: { max: cfg.auditMax, days: cfg.auditDays },
    now: Date.now(),
  };
}
