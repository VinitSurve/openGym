// Zepp OS Watch Relay mailbox & pairing routes on D1.
import {
  WATCH_CODE_TTL_MS, WATCH_IDLE_MS, WATCH_LINKS_MAX,
  boxOf, putSnapshot, pushEvents, queuedEvents, ackEvents,
} from '../../api/watch-relay.js';
import { makeCode12, cleanCodeText, randomBase64Url, randomHex, sha256Hex } from './crypto.js';
import { json, readBody, text, limitAddress } from './http.js';
import { backoffRetryAfter, backoffFail } from './rate-limit.js';
import { audit, auditFail } from './audit.js';
import { sessionOf, userRowToObj } from './session.js';

const hashCode = code => sha256Hex('opengym-watch-code:' + cleanCodeText(code));
const hashLinkToken = token => sha256Hex('opengym-watch:' + token);
const linkName = v => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) || 'Zepp OS watch';

export function watchRoutes({ db, secret, cfg }) {
  async function watchLinkFor(request) {
    const auth = request.headers.get('authorization') || '';
    if (!auth.startsWith('Bearer ')) return null;
    const tok = auth.slice(7).trim();
    if (typeof tok !== 'string' || !tok.startsWith('ogw_') || tok.length > 100) return null;
    const h = await hashLinkToken(tok);
    const link = await db.prepare('SELECT * FROM watch_links WHERE token_hash = ?').bind(h).first();
    const now = Date.now();
    if (!link || now - (link.seen_at || link.created_at) >= WATCH_IDLE_MS) return null;
    const u = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(link.user_id).first());
    if (!u || u.disabled || (u.sv || 0) !== link.sv) return null;
    if (now - (link.seen_at || 0) >= 3600e3) {
      await db.prepare('UPDATE watch_links SET seen_at = ? WHERE id = ?').bind(now, link.id).run();
    }
    return link;
  }

  async function listWatchLinks(userId) {
    const { results } = await db.prepare('SELECT id, name, created_at, seen_at FROM watch_links WHERE user_id = ? ORDER BY created_at ASC').bind(userId).all();
    return (results || []).map(l => ({ id: l.id, name: l.name, created: l.created_at, seen: l.seen_at }));
  }

  async function readBox(userId) {
    const row = await db.prepare('SELECT snapshot, snap_at, events_json FROM watch_mailboxes WHERE user_id = ?').bind(userId).first();
    if (!row) return boxOf(null);
    return boxOf({
      snapshot: row.snapshot,
      snapAt: row.snap_at,
      events: JSON.parse(row.events_json || '[]'),
    });
  }

  async function writeBox(userId, box) {
    await db.prepare(
      'INSERT INTO watch_mailboxes (user_id, snapshot, snap_at, events_json) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(user_id) DO UPDATE SET snapshot = excluded.snapshot, snap_at = excluded.snap_at, events_json = excluded.events_json'
    ).bind(userId, box.snapshot, box.snapAt, JSON.stringify(box.events)).run();
  }

  return {
    'POST /api/watch/pair': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const code = makeCode12();
      const h = await hashCode(code);
      const now = Date.now();
      const exp = now + WATCH_CODE_TTL_MS;
      await db.batch([
        db.prepare('DELETE FROM watch_codes WHERE user_id = ? OR expires_at <= ?').bind(s.user.id, now),
        db.prepare('INSERT INTO watch_codes (hash, user_id, expires_at) VALUES (?, ?, ?)').bind(h, s.user.id, exp),
      ]);
      await audit(db, request, cfg, 'auth.watch.pair', { user: s.user });
      return json(200, { code, exp });
    },

    'POST /api/watch/redeem': async request => {
      const body = await readBody(request);
      const addrKey = 'addr:watch|' + limitAddress(request);
      const w = await backoffRetryAfter(db, addrKey);
      if (w) return json(429, { error: 'too many attempts, try again later', code: 'locked', retryAfter: w }, { 'Retry-After': String(w) });
      const clean = cleanCodeText(text(body.code));
      let row = null;
      if (clean.length === 12) {
        const h = await hashCode(clean);
        row = await db.prepare('SELECT * FROM watch_codes WHERE hash = ?').bind(h).first();
        if (row) await db.prepare('DELETE FROM watch_codes WHERE hash = ?').bind(h).run();
      }
      const user = row && row.expires_at > Date.now()
        ? userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first())
        : null;
      if (!user || user.disabled) {
        await backoffFail(db, addrKey, { free: 20, baseMs: 30000, maxMs: 15 * 60000, forgetMs: 3600000 });
        await auditFail(db, request, cfg, 'auth.watch.fail', { ok: false, msg: 'code-invalid' });
        return json(400, { error: 'invalid or expired code', code: 'pair-invalid' });
      }
      const now = Date.now();
      const token = 'ogw_' + randomBase64Url(32);
      const linkId = randomHex(6);
      const name = linkName(text(body.name));
      const { results: mine } = await db.prepare('SELECT id FROM watch_links WHERE user_id = ? ORDER BY seen_at ASC').bind(user.id).all();
      const stmts = [
        db.prepare('DELETE FROM watch_links WHERE seen_at < ?').bind(now - WATCH_IDLE_MS),
      ];
      if ((mine || []).length >= WATCH_LINKS_MAX) {
        for (const old of mine.slice(0, mine.length - WATCH_LINKS_MAX + 1)) {
          stmts.push(db.prepare('DELETE FROM watch_links WHERE id = ?').bind(old.id));
        }
      }
      stmts.push(
        db.prepare(
          'INSERT INTO watch_links (id, user_id, sv, token_hash, name, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).bind(linkId, user.id, user.sv || 0, await hashLinkToken(token), name, now, now)
      );
      await db.batch(stmts);
      await audit(db, request, cfg, 'auth.watch.ok', { user, msg: name });
      return json(200, { token, id: linkId, name: user.name || '' });
    },

    'GET /api/watch/links': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      return json(200, { links: await listWatchLinks(s.user.id) });
    },

    'POST /api/watch/unlink': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      const id = text(body.id) || null;
      if (id) await db.prepare('DELETE FROM watch_links WHERE user_id = ? AND id = ?').bind(s.user.id, id).run();
      else await db.prepare('DELETE FROM watch_links WHERE user_id = ?').bind(s.user.id).run();
      const links = await listWatchLinks(s.user.id);
      if (!links.length) await db.prepare('DELETE FROM watch_mailboxes WHERE user_id = ?').bind(s.user.id).run();
      await audit(db, request, cfg, 'auth.watch.unlink', { user: s.user });
      return json(200, { ok: true, links });
    },

    'PUT /api/watch/snapshot': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      const links = await listWatchLinks(s.user.id);
      if (!links.length) return json(409, { error: 'no watch paired', code: 'no-watch' });
      const box = await readBox(s.user.id);
      if (!putSnapshot(box, body.json)) return json(400, { error: 'not a snapshot' });
      await writeBox(s.user.id, box);
      return json(200, { ok: true });
    },

    'GET /api/watch/events': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const links = await listWatchLinks(s.user.id);
      const seen = links.reduce((m, l) => Math.max(m, l.seen || 0), 0);
      const events = links.length ? queuedEvents(await readBox(s.user.id)) : [];
      return json(200, { events, paired: links.length, seen });
    },

    'POST /api/watch/ack': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      const box = await readBox(s.user.id);
      if (ackEvents(box, body.ids)) await writeBox(s.user.id, box);
      return json(200, { ok: true });
    },

    'GET /api/watch/box': async request => {
      const link = await watchLinkFor(request);
      if (!link) return json(401, { error: 'not paired', code: 'watch-unpaired' });
      const box = await readBox(link.user_id);
      return json(200, { json: box.snapshot, at: box.snapAt });
    },

    'POST /api/watch/box': async request => {
      const link = await watchLinkFor(request);
      if (!link) return json(401, { error: 'not paired', code: 'watch-unpaired' });
      const body = await readBody(request);
      if (!(await watchLinkFor(request))) return json(401, { error: 'not paired', code: 'watch-unpaired' });
      const box = await readBox(link.user_id);
      const accepted = pushEvents(box, body.events);
      if (accepted.length) await writeBox(link.user_id, box);
      return json(200, { accepted, json: box.snapshot, at: box.snapAt });
    },
  };
}
