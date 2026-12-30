// Community Library routes (/api/shared* and /api/admin/shared*) on D1 + Supabase Storage.
import { publicLibraryConfig, PERSONAL_TYPES, TEXT } from '../../api/library/config.js';
import { cleanText, cleanLang, cleanPayload, refsOf, refObjects, searchTextOf, LibraryError } from '../../api/library/clean.js';
import { autoHide, REPORT_REASONS } from '../../api/library/moderation.js';
import { currentConsent, consentCurrent, consentRecord } from '../../api/consent.js';
import { originFor } from '../../api/origin.js';
import { HASH_RE, MEDIA_TYPES, MediaError } from '../../api/media.js';
import { randomBase64Url } from './crypto.js';
import { json, readBody } from './http.js';
import { windowTake } from './rate-limit.js';
import { audit } from './audit.js';
import { sessionOf, isAdmin, requireAdmin, userRowToObj } from './session.js';
import { appendShareLog } from './tokens.js';
import { mediaUsage, mediaResponse } from './media.js';

export { publicLibraryConfig };

const PAGE = 50;
const MB = 1024 * 1024;
const EXT_MIME = Object.fromEntries(Object.entries(MEDIA_TYPES).map(([mime, t]) => [t.ext, mime]));
const KIND_OF = { 'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image', 'image/gif': 'gif', 'video/mp4': 'video', 'video/quicktime': 'video', 'video/webm': 'video', 'audio/wav': 'audio' };
const KINDS_FOR = {
  sound: ['audio'],
  exercise: ['image', 'gif', 'video'],
  avatar: ['image'],
  photo: ['image', 'gif', 'video'],
  progress: ['image'],
  formvideo: ['video', 'image'],
};
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const newItemId = () => {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return 's_' + [...b].map(x => B32[x & 31]).join('');
};
const ITEM_ID_RE = /^s_[a-z2-7]{16}$/;
export { ITEM_ID_RE };

function rowToItem(r) {
  if (!r) return null;
  return {
    id: r.id,
    type: r.type,
    gymId: r.gym_id || null,
    owner: r.owner_id,
    src: r.src || null,
    title: r.title,
    desc: r.desc || '',
    lang: r.lang || 'en',
    payload: JSON.parse(r.payload_json || '{}'),
    media: JSON.parse(r.media_json || '[]'),
    version: r.version,
    rev: r.rev,
    status: r.status,
    consent: JSON.parse(r.consent_json || '{}'),
    stats: { imports: r.imports_count || 0 },
    importers: JSON.parse(r.importers_json || '[]'),
    reports: JSON.parse(r.reports_json || '[]'),
    mod: r.mod_json ? JSON.parse(r.mod_json) : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function planSummary(p) {
  const b = p?.bundle || {};
  const routines = (Array.isArray(b.routines) ? b.routines : []).slice(0, 20).map(r => ({ name: String(r?.name || '').slice(0, 60), n: Array.isArray(r?.ex) ? r.ex.length : 0 }));
  const exIds = [];
  for (const r of Array.isArray(b.routines) ? b.routines : []) {
    for (const e of Array.isArray(r?.ex) ? r.ex : []) {
      if (typeof e?.id === 'string' && !exIds.includes(e.id) && exIds.length < 80) exIds.push(e.id);
    }
  }
  return {
    routines,
    programmes: Array.isArray(b.programmes) ? b.programmes.length : 0,
    days: b.week && typeof b.week === 'object' ? Object.keys(b.week).length : 0,
    exIds,
    customEx: Array.isArray(b.customEx) ? b.customEx.length : 0,
  };
}

export function libraryRoutes({ db, kv, secret, cfg }) {
  const lcfg = cfg.library;
  const off = () => json(404, { error: 'the community library is off on this server', code: 'sharing-off' });
  const guard = (budget, maxPerMin, fn) => async (request, params) => {
    if (!lcfg.on) return off();
    const s = await sessionOf(request, db, secret, cfg);
    if (!s) return json(401, { error: 'not signed in' });
    const wait = await windowTake(db, `lib:${budget}:${s.user.id}`, maxPerMin, 60000);
    if (wait) return json(429, { error: 'slow down a little', code: 'rate-limited', retryAfter: wait }, { 'Retry-After': String(wait) });
    try { return await fn(request, s.user, params); }
    catch (e) {
      if (e instanceof LibraryError) return json(e.status, { error: e.message, code: e.code, ...(e.extra || {}) });
      throw e;
    }
  };

  async function isBanned(uid) {
    const r = await db.prepare('SELECT value FROM app_config WHERE key = ?').bind(`share_ban:${uid}`).first();
    return r ? JSON.parse(r.value) : null;
  }

  async function canMember(user, action, item) {
    if (!lcfg.on) return { ok: false, status: 404, reason: 'off' };
    if (action !== 'library:read' && action !== 'library:moderate') {
      if (await isBanned(user.id)) return { ok: false, status: 403, reason: 'banned' };
    }
    if (action === 'library:read') {
      if (item.status === 'removed' && item.owner !== user.id && !isAdmin(user, cfg)) return { ok: false, status: 404, reason: 'not-found' };
      if (item.status !== 'live' && item.owner !== user.id && !isAdmin(user, cfg)) {
        if (!item.gymId || !(await isGymLead(user.id, item.gymId))) return { ok: false, status: 404, reason: 'not-found' };
      }
      if (item.gymId && !isAdmin(user, cfg) && item.owner !== user.id) {
        const mem = await db.prepare('SELECT 1 FROM gym_memberships WHERE gym_id = ? AND user_id = ? AND until IS NULL').bind(item.gymId, user.id).first();
        const stf = await db.prepare('SELECT 1 FROM gym_staff WHERE gym_id = ? AND user_id = ? AND until IS NULL').bind(item.gymId, user.id).first();
        if (!mem && !stf) return { ok: false, status: 404, reason: 'not-found' };
      }
      return { ok: true };
    }
    if (action === 'library:edit') {
      if (item.owner === user.id || isAdmin(user, cfg)) return { ok: true };
      return { ok: false, status: 403, reason: 'forbidden' };
    }
    if (action === 'library:moderate') {
      if (isAdmin(user, cfg)) return { ok: true };
      if (item.gymId && (await isGymLead(user.id, item.gymId))) return { ok: true };
      return { ok: false, status: 403, reason: 'forbidden' };
    }
    return { ok: true };
  }

  async function isGymLead(uid, gid) {
    const r = await db.prepare('SELECT 1 FROM gym_staff WHERE gym_id = ? AND user_id = ? AND role = ? AND until IS NULL').bind(gid, uid, 'lead').first();
    return !!r;
  }

  async function usersMap() {
    const { results } = await db.prepare('SELECT id, name FROM users').all();
    return new Map((results || []).map(r => [r.id, r.name]));
  }

  async function forClient(it, viewer, nameMap, { full = false } = {}) {
    const mine = it.owner === viewer.id;
    const avRow = await db.prepare('SELECT media_json FROM shared_items WHERE owner_id = ? AND type = ? AND status = ? LIMIT 1').bind(it.owner, 'avatar', 'live').first();
    const avatar = avRow ? (JSON.parse(avRow.media_json || '[]')[0] || null) : null;
    const out = {
      id: it.id,
      type: it.type,
      gymId: it.gymId || null,
      title: it.title,
      desc: it.desc,
      lang: it.lang,
      media: it.status === 'removed' ? [] : it.media,
      version: it.version,
      rev: it.rev,
      status: it.status,
      createdAt: it.createdAt,
      updatedAt: it.updatedAt,
      consentId: it.consent?.id || null,
      stats: { imports: it.stats?.imports || 0 },
      by: { id: it.owner, name: nameMap.get(it.owner) || '', avatar },
      at: it.createdAt,
      ...(mine ? { mine: true, ...(it.src ? { src: it.src } : {}) } : {}),
      ...(mine && it.mod && ['hidden', 'removed', 'pending'].includes(it.status) ? { mod: { action: it.mod.action, at: it.mod.at } } : {}),
    };
    if (it.status === 'removed') return out;
    if (full || it.type !== 'plan') out.payload = it.payload;
    else out.summary = planSummary(it.payload);
    return out;
  }

  async function isBlocked(hash) {
    const b1 = await db.prepare('SELECT 1 FROM shared_blocklist WHERE hash = ?').bind(hash).first();
    if (b1) return { blocked: true, catalogue: false };
    const b2 = await db.prepare('SELECT 1 FROM catalogue_blocklist WHERE hash = ?').bind(hash).first();
    if (b2) return { blocked: true, catalogue: true };
    return { blocked: false, catalogue: false };
  }

  async function checkMedia(user, type, payload) {
    const refs = refObjects(payload);
    const missing = [];
    const files = [];
    for (const r of refs) {
      const blk = await isBlocked(r.hash);
      if (blk.blocked) {
        throw new LibraryError(422, 'media-blocked', blk.catalogue
          ? 'that is part of the built-in exercise library, which is licensed and can never be shared'
          : 'that file cannot be shared on this server');
      }
      const f = await db.prepare('SELECT * FROM media_objects WHERE user_id = ? AND hash = ?').bind(user.id, r.hash).first();
      if (!f) { if (!missing.includes(r.hash)) missing.push(r.hash); continue; }
      const mime = EXT_MIME[f.ext];
      const kind = KIND_OF[mime];
      const sameFamily = r.mime === mime || (KIND_OF[r.mime] === 'video' && kind === 'video' && mime !== 'video/webm');
      if (!sameFamily) throw new LibraryError(422, 'media-type', 'that file is not what the item says it is');
      if (!r.poster && !(KINDS_FOR[type] || ['image', 'gif', 'video']).includes(kind)) throw new LibraryError(422, 'media-type', 'that kind of file does not go with this item');
      const capMB = type === 'avatar' ? lcfg.avatarKB / 1024 : kind === 'video' ? lcfg.videoMB : kind === 'gif' ? lcfg.gifMB : kind === 'audio' ? lcfg.soundMB : lcfg.imageMB;
      if (f.size > capMB * MB) throw new LibraryError(413, 'media-too-large', 'that file is too big to share', { maxMB: capMB });
      r.size = f.size;
      files.push({ hash: r.hash, kvKey: f.kv_key, ext: f.ext, mime, size: f.size });
    }
    if (missing.length) return { missing };
    return { files };
  }

  async function putSharedMedia(files) {
    for (const f of files) {
      const existing = await db.prepare('SELECT hash FROM shared_media WHERE hash = ?').bind(f.hash).first();
      if (existing) continue;
      const buf = await kv.get(f.kvKey, 'arrayBuffer');
      if (!buf) continue;
      const sharedKey = `shared:${f.hash}`;
      await kv.put(sharedKey, buf, { metadata: { mime: f.mime, ext: f.ext, size: f.size } });
      const provider = kv.provider || 'supabase';
      await db.prepare('INSERT OR IGNORE INTO shared_media (hash, ext, mime, size, kv_key, provider, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(f.hash, f.ext, f.mime, f.size, sharedKey, provider, Date.now()).run();
    }
  }

  const startStatus = type => (PERSONAL_TYPES.includes(type) || lcfg.review ? 'pending' : 'live');

  return {
    'GET /api/shared': guard('list', 60, async (request, user) => {
      const q = new URL(request.url).searchParams;
      const type = q.get('type') || '';
      const words = cleanText(q.get('q') || '', 80).toLowerCase().split(' ').filter(Boolean);
      const langs = (q.get('lang') || '').split(',').map(s => s.trim()).filter(s => /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(s));
      const sort = q.get('sort') === 'popular' ? 'popular' : 'new';
      const mineOnly = q.get('mine') === '1';
      const gym = q.get('gym') || '';
      const exId = q.get('ex') || '';
      const cursor = Math.max(0, parseInt(q.get('cursor') || '0', 10) || 0);

      const { results } = await db.prepare('SELECT * FROM shared_items').all();
      const all = (results || []).map(rowToItem);
      const filtered = [];
      for (const it of all) {
        if (type && it.type !== type) continue;
        if (exId && (it.type !== 'tip' || it.payload?.exId !== exId)) continue;
        if (!lcfg.types.includes(it.type) && it.owner !== user.id) continue;
        if (mineOnly ? it.owner !== user.id : (it.status !== 'live' && it.owner !== user.id)) continue;
        if (it.status === 'removed' && it.owner !== user.id) continue;
        if (gym && (it.gymId || '') !== (gym === 'server' ? '' : gym)) continue;
        if (langs.length && it.owner !== user.id && !langs.some(l => (it.lang || 'en').split('-')[0] === l.split('-')[0])) continue;
        if (!(await canMember(user, 'library:read', it)).ok) continue;
        if (words.length) {
          const hay = searchTextOf(it);
          if (!words.every(w => hay.includes(w))) continue;
        }
        filtered.push(it);
      }
      filtered.sort(sort === 'popular'
        ? (a, b) => (b.stats?.imports || 0) - (a.stats?.imports || 0) || b.createdAt - a.createdAt
        : (a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));

      const page = filtered.slice(cursor, cursor + PAGE);
      const names = await usersMap();
      const items = [];
      for (const it of page) items.push(await forClient(it, user, names));
      return json(200, { items, next: cursor + PAGE < filtered.length ? String(cursor + PAGE) : null, total: filtered.length });
    }),

    'GET /api/shared/{id}': guard('list', 60, async (request, user, params) => {
      const it = rowToItem(await db.prepare('SELECT * FROM shared_items WHERE id = ?').bind(params.itemId).first());
      if (!it) return json(404, { error: 'no such item', code: 'not-found' });
      const perm = await canMember(user, 'library:read', it);
      if (!perm.ok) return json(perm.status, { error: 'no such item', code: perm.reason });
      const names = await usersMap();
      return json(200, { item: await forClient(it, user, names, { full: true }) });
    }),

    'POST /api/shared': guard('publish', 20, async (request, user) => {
      const body = await readBody(request);
      const gymId = typeof body.gymId === 'string' && body.gymId ? body.gymId : null;
      if (await isBanned(user.id)) return json(403, { error: 'sharing is paused for your account on this server', code: 'banned' });
      const type = String(body.type || '');
      if (!lcfg.types.includes(type)) return json(400, { error: 'that kind of item is not shared on this server', code: 'type-off' });
      const c = body.consent;
      if (!c || typeof c !== 'object' || c.own !== true) return json(400, { error: 'tick that it is yours to share', code: 'consent-own' });
      if (!consentCurrent('library', c)) return json(409, { error: 'the consent text changed, please read it again', code: 'consent-outdated', consent: currentConsent('library') });
      const payload = cleanPayload(type, body.payload);
      const mineCount = await db.prepare("SELECT COUNT(*) AS c FROM shared_items WHERE owner_id = ? AND type = ? AND status IN ('live', 'pending', 'hidden')").bind(user.id, type).first();
      if (type !== 'avatar' && Number(mineCount?.c || 0) >= lcfg.perType) {
        return json(409, { error: 'you shared the most this server takes of these', code: 'too-many', max: lcfg.perType });
      }
      const checked = await checkMedia(user, type, payload);
      if (checked.missing) return json(409, { error: 'upload these files first', code: 'media-missing', missing: checked.missing });
      await putSharedMedia(checked.files);

      const t = Date.now();
      const id = newItemId();
      const title = cleanText(body.title, TEXT.title) || cleanText(payload.name || payload.ex?.n || payload.exName || '', TEXT.title) || 'Untitled';
      const desc = cleanText(body.desc, TEXT.desc, { lines: true });
      const lang = cleanLang(body.lang);
      const media = refsOf(payload);
      const status = startStatus(type);
      const consent = consentRecord({ kind: 'library', memberId: user.id, subjectId: id, lang: body.lang, now: t });
      const src = typeof body.src === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(body.src) ? body.src : null;

      if (type === 'avatar') {
        await db.prepare("UPDATE shared_items SET status = 'withdrawn', updated_at = ? WHERE owner_id = ? AND type = 'avatar' AND status NOT IN ('removed', 'withdrawn')")
          .bind(t, user.id).run();
      }
      await db.prepare(
        'INSERT INTO shared_items (id, type, gym_id, owner_id, src, title, desc, lang, payload_json, media_json, version, rev, status, consent_json, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?)'
      ).bind(id, type, gymId, user.id, src, title, desc, lang, JSON.stringify(payload), JSON.stringify(media), status, JSON.stringify(consent), t, t).run();

      await appendShareLog(db, user.id, { ev: 'library.publish', msg: `${type}: ${title}` });
      await audit(db, request, cfg, 'shared.publish', { user, msg: `${type} ${id}${status === 'pending' ? ' (review)' : ''}` });
      const item = rowToItem(await db.prepare('SELECT * FROM shared_items WHERE id = ?').bind(id).first());
      const names = await usersMap();
      return json(201, { id, status: item.status, item: await forClient(item, user, names, { full: true }) });
    }),

    'PATCH /api/shared/{id}': guard('edit', 20, async (request, user, params) => {
      const body = await readBody(request);
      const it = rowToItem(await db.prepare('SELECT * FROM shared_items WHERE id = ?').bind(params.itemId).first());
      if (!it) return json(404, { error: 'no such item', code: 'not-found' });
      const perm = await canMember(user, 'library:edit', it);
      if (!perm.ok) return json(perm.status, { error: 'not allowed', code: perm.reason });
      if (it.status === 'removed') return json(404, { error: 'no such item', code: 'not-found' });
      if (it.status === 'withdrawn') return json(409, { error: 'that is not shared any more', code: 'withdrawn' });
      const want = Number(request.headers.get('if-match') ?? body.rev);
      if (want !== it.rev) return json(412, { error: 'someone changed it in the meantime', code: 'rev-mismatch', rev: it.rev });

      let nextPayload = it.payload;
      let nextMedia = it.media;
      let nextVersion = it.version;
      let nextStatus = it.status;
      if (body.payload !== undefined) {
        nextPayload = cleanPayload(it.type, body.payload);
        const checked = await checkMedia(user, it.type, nextPayload);
        if (checked.missing) return json(409, { error: 'upload these files first', code: 'media-missing', missing: checked.missing });
        await putSharedMedia(checked.files);
        nextMedia = refsOf(nextPayload);
        nextVersion++;
        if (nextStatus === 'live' && startStatus(it.type) === 'pending') nextStatus = 'pending';
      }
      const nextTitle = typeof body.title === 'string' ? cleanText(body.title, TEXT.title) || it.title : it.title;
      const nextDesc = typeof body.desc === 'string' ? cleanText(body.desc, TEXT.desc, { lines: true }) : it.desc;
      const nextLang = typeof body.lang === 'string' ? cleanLang(body.lang) : it.lang;
      const nextRev = it.rev + 1;
      const t = Date.now();
      await db.prepare(
        'UPDATE shared_items SET title = ?, desc = ?, lang = ?, payload_json = ?, media_json = ?, version = ?, rev = ?, status = ?, updated_at = ? WHERE id = ?'
      ).bind(nextTitle, nextDesc, nextLang, JSON.stringify(nextPayload), JSON.stringify(nextMedia), nextVersion, nextRev, nextStatus, t, it.id).run();
      await audit(db, request, cfg, 'shared.edit', { user, msg: `${it.id} v${nextVersion}` });
      const updated = rowToItem(await db.prepare('SELECT * FROM shared_items WHERE id = ?').bind(it.id).first());
      const names = await usersMap();
      return json(200, { rev: updated.rev, version: updated.version, status: updated.status, item: await forClient(updated, user, names, { full: true }) });
    }),

    'DELETE /api/shared/{id}': guard('edit', 20, async (request, user, params) => {
      await readBody(request);
      const it = rowToItem(await db.prepare('SELECT * FROM shared_items WHERE id = ?').bind(params.itemId).first());
      if (!it) return json(404, { error: 'no such item', code: 'not-found' });
      const perm = await canMember(user, 'library:edit', it);
      if (!perm.ok) return json(perm.status, { error: 'not allowed', code: perm.reason });
      if (it.status !== 'withdrawn') {
        await db.prepare("UPDATE shared_items SET status = 'withdrawn', updated_at = ?, rev = rev + 1 WHERE id = ?").bind(Date.now(), it.id).run();
        await appendShareLog(db, user.id, { ev: 'library.withdraw', msg: `${it.type}: ${it.title}` });
        await audit(db, request, cfg, 'shared.withdraw', { user, msg: it.id });
      }
      return json(200, { status: 'withdrawn' });
    }),

    'POST /api/shared/{id}/import': guard('import', 30, async (request, user, params) => {
      await readBody(request);
      const it = rowToItem(await db.prepare('SELECT * FROM shared_items WHERE id = ?').bind(params.itemId).first());
      if (!it || it.status === 'removed') return json(404, { error: 'no such item', code: 'not-found' });
      const perm = await canMember(user, 'library:read', it);
      if (!perm.ok) return json(perm.status, { error: 'no such item', code: perm.reason });
      if (it.type === 'avatar' || PERSONAL_TYPES.includes(it.type)) return json(403, { error: 'this one is only to look at', code: 'not-importable' });

      const copied = [];
      const quotaBytes = cfg.mediaLimits.quotaMB > 0 ? Math.round(cfg.mediaLimits.quotaMB * MB) : 0;
      for (const h of it.media || []) {
        if ((await isBlocked(h)).blocked) continue;
        const sm = await db.prepare('SELECT * FROM shared_media WHERE hash = ?').bind(h).first();
        if (!sm) continue;
        const have = await db.prepare('SELECT 1 FROM media_objects WHERE user_id = ? AND hash = ?').bind(user.id, h).first();
        if (!have) {
          const usage = await mediaUsage(db, cfg, user.id);
          if (quotaBytes && usage.bytes + sm.size > quotaBytes) {
            return json(413, { error: 'your space for photos and videos is full', code: 'media-quota', usedMB: Math.round((usage.bytes / MB) * 10) / 10, quotaMB: cfg.mediaLimits.quotaMB });
          }
          const buf = await kv.get(sm.kv_key, 'arrayBuffer');
          if (buf) {
            const dstKey = `media:${user.id}:${h}`;
            await kv.put(dstKey, buf, { metadata: { mime: sm.mime, ext: sm.ext, size: sm.size } });
            await db.prepare('INSERT OR IGNORE INTO media_objects (user_id, hash, ext, mime, size, kv_key, provider, unreferenced_since, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .bind(user.id, h, sm.ext, sm.mime, sm.size, dstKey, kv.provider || 'supabase', Date.now(), Date.now()).run();
          }
        }
        copied.push(h);
      }

      if (it.owner !== user.id && !it.importers.includes(user.id)) {
        const nextImporters = [...it.importers, user.id];
        await db.prepare('UPDATE shared_items SET importers_json = ?, imports_count = imports_count + 1 WHERE id = ?')
          .bind(JSON.stringify(nextImporters), it.id).run();
      }
      const names = await usersMap();
      const updated = rowToItem(await db.prepare('SELECT * FROM shared_items WHERE id = ?').bind(it.id).first());
      return json(200, {
        payload: it.payload,
        media: copied,
        type: it.type,
        title: it.title,
        origin: originFor({ kind: 'library', id: it.id, version: it.version, by: names.get(it.owner) || '', server: cfg.origin }),
        item: await forClient(updated, user, names, { full: true }),
      });
    }),

    'GET /api/shared/media/{hash}': guard('list', 120, async (request, user, params) => {
      const h = params.mediaHash;
      if (!HASH_RE.test(h) || (await isBlocked(h)).blocked) return json(404, { error: 'no such file', code: 'media-missing' });
      const sm = await db.prepare('SELECT * FROM shared_media WHERE hash = ?').bind(h).first();
      if (!sm) return json(404, { error: 'no such file', code: 'media-missing' });
      const buf = await kv.get(sm.kv_key, 'arrayBuffer');
      if (!buf) return json(404, { error: 'no such file', code: 'media-missing' });
      return mediaResponse(buf, sm.mime, sm.ext, h);
    }),

    'POST /api/shared/{id}/report': guard('report', 10, async (request, user, params) => {
      const body = await readBody(request);
      const it = rowToItem(await db.prepare('SELECT * FROM shared_items WHERE id = ?').bind(params.itemId).first());
      if (!it || it.status === 'removed' || it.status === 'withdrawn') return json(404, { error: 'no such item', code: 'not-found' });
      if (it.owner === user.id) return json(403, { error: 'that one is yours', code: 'own-item' });
      const reason = REPORT_REASONS.includes(body.reason) ? body.reason : null;
      if (!reason) return json(400, { error: 'pick a reason', code: 'bad-reason', reasons: REPORT_REASONS });
      if (it.reports.some(r => r.by === user.id)) return json(409, { error: 'you reported this already', code: 'already-reported' });
      it.reports.push({ by: user.id, reason, note: cleanText(body.note, TEXT.note, { lines: true }), at: Date.now() });
      const hidden = autoHide(it, lcfg);
      await db.prepare('UPDATE shared_items SET reports_json = ?, status = ?, mod_json = ? WHERE id = ?')
        .bind(JSON.stringify(it.reports), it.status, it.mod ? JSON.stringify(it.mod) : null, it.id).run();
      await audit(db, request, cfg, 'shared.report', { user, msg: `${it.id} ${reason}` });
      if (hidden) await audit(db, request, cfg, 'shared.autohide', { user, msg: `${it.id} ${reason}` });
      return json(200, { ok: true, status: it.status });
    }),

    'GET /api/admin/shared': guard('mod', 30, async (request, user) => {
      const q = new URL(request.url).searchParams;
      const status = q.get('status') || '';
      const reported = q.get('reported') === '1';
      const type = q.get('type') || '';
      const owner = q.get('owner') || '';
      const { results } = await db.prepare('SELECT * FROM shared_items').all();
      const all = (results || []).map(rowToItem);
      const mine = [];
      for (const it of all) if ((await canMember(user, 'library:moderate', it)).ok) mine.push(it);
      if (!mine.length && !isAdmin(user, cfg)) return json(403, { error: 'forbidden', code: 'forbidden' });
      const rows = mine
        .filter(it => (!status || it.status === status) && (!reported || it.reports.length) && (!type || it.type === type) && (!owner || it.owner === owner))
        .sort((a, b) => (b.reports?.length || 0) - (a.reports?.length || 0) || b.updatedAt - a.updatedAt)
        .slice(0, 200);
      const names = await usersMap();
      const items = [];
      for (const it of rows) {
        items.push({
          ...(await forClient(it, user, names, { full: true })),
          owner: { id: it.owner, name: names.get(it.owner) || '', banned: !!(await isBanned(it.owner)) },
          reports: it.reports.map(r => ({ by: names.get(r.by) || '', reason: r.reason, note: r.note, at: r.at })),
          importers: it.importers.length,
          mod: it.mod ? { by: names.get(it.mod.by) || '', at: it.mod.at, action: it.mod.action, reason: it.mod.reason } : null,
          consent: it.consent ? { v: it.consent.v, at: it.consent.at } : null,
        });
      }
      return json(200, {
        items,
        counts: {
          reported: mine.filter(it => it.status !== 'removed' && it.reports.some(r => !it.mod || r.at > it.mod.at)).length,
          pending: mine.filter(it => it.status === 'pending').length,
          all: mine.length,
        },
        review: lcfg.review,
      });
    }),

    'POST /api/admin/shared/{id}': guard('mod', 30, async (request, user, params) => {
      const body = await readBody(request);
      const it = rowToItem(await db.prepare('SELECT * FROM shared_items WHERE id = ?').bind(params.itemId).first());
      if (!it) return json(404, { error: 'no such item', code: 'not-found' });
      if (!(await canMember(user, 'library:moderate', it)).ok) return json(403, { error: 'forbidden', code: 'forbidden' });
      const action = ['approve', 'hide', 'restore', 'remove'].includes(body.action) ? body.action : null;
      if (!action) return json(400, { error: 'approve, hide, restore or remove', code: 'bad-action' });
      const reason = String(body.reason || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
      if (!reason) return json(400, { error: 'a short reason, please', code: 'reason-needed' });
      if (it.status === 'removed') return json(409, { error: 'that one is gone already', code: 'removed' });
      if (it.status === 'withdrawn' && action !== 'remove') return json(409, { error: 'the owner stopped sharing it', code: 'withdrawn' });

      const now = Date.now();
      let copiesRemoved = 0;
      if (action === 'remove') {
        for (const h of it.media || []) {
          await db.prepare('INSERT OR IGNORE INTO shared_blocklist (hash, at, why) VALUES (?, ?, ?)').bind(h, now, 'removed').run();
          const sm = await db.prepare('SELECT kv_key FROM shared_media WHERE hash = ?').bind(h).first();
          if (sm) {
            await kv.delete(sm.kv_key).catch(() => {});
            await db.prepare('DELETE FROM shared_media WHERE hash = ?').bind(h).run();
          }
          for (const impUid of it.importers || []) {
            const mo = await db.prepare('SELECT kv_key FROM media_objects WHERE user_id = ? AND hash = ?').bind(impUid, h).first();
            if (mo) {
              await kv.delete(mo.kv_key).catch(() => {});
              await db.prepare('DELETE FROM media_objects WHERE user_id = ? AND hash = ?').bind(impUid, h).run();
              copiesRemoved++;
            }
          }
        }
        it.status = 'removed';
        it.payload = null;
        it.mod = { by: user.id, at: now, action: 'remove', reason };
        await db.prepare('UPDATE shared_items SET status = ?, payload_json = ?, mod_json = ?, updated_at = ? WHERE id = ?')
          .bind('removed', 'null', JSON.stringify(it.mod), now, it.id).run();
        await appendShareLog(db, it.owner, { ev: 'library.removed', msg: `${it.type}: ${it.title}` });
      } else {
        const nextStatus = action === 'hide' ? 'hidden' : 'live';
        const mod = { by: user.id, at: now, action, reason };
        await db.prepare('UPDATE shared_items SET status = ?, mod_json = ?, rev = rev + 1, updated_at = ? WHERE id = ?')
          .bind(nextStatus, JSON.stringify(mod), now, it.id).run();
      }
      await audit(db, request, cfg, 'shared.' + action, { user, target: { id: it.owner, name: '' }, msg: `${it.id} ${reason}`.slice(0, 120) });
      const updated = rowToItem(await db.prepare('SELECT * FROM shared_items WHERE id = ?').bind(it.id).first());
      const names = await usersMap();
      return json(200, {
        status: updated.status,
        ...(action === 'remove' ? { copiesRemoved } : {}),
        item: await forClient(updated, user, names, { full: true }),
      });
    }),

    'POST /api/admin/users/{uid}/sharing': async (request, params) => {
      if (!lcfg.on) return off();
      const a = await requireAdmin(request, db, secret, cfg, audit);
      if (a.error) return a.error;
      const body = await readBody(request);
      const u = userRowToObj(await db.prepare('SELECT * FROM users WHERE id = ?').bind(params.targetUid).first());
      if (!u) return json(404, { error: 'no such user', code: 'not-found' });
      if (u.id === a.user.id) return json(400, { error: 'not on yourself', code: 'self' });
      const banned = body.banned === true;
      const reason = String(body.reason || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
      if (banned && !reason) return json(400, { error: 'a short reason, please', code: 'reason-needed' });
      const t = Date.now();
      if (banned) {
        await db.prepare('INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)')
          .bind(`share_ban:${u.id}`, JSON.stringify({ banned: true, bannedAt: t, reason }), t).run();
      } else {
        await db.prepare('DELETE FROM app_config WHERE key = ?').bind(`share_ban:${u.id}`).run();
      }
      const { results } = await db.prepare('SELECT * FROM shared_items WHERE owner_id = ?').bind(u.id).all();
      let n = 0;
      for (const row of results || []) {
        const mod = row.mod_json ? JSON.parse(row.mod_json) : null;
        if (banned && row.status === 'live') {
          await db.prepare('UPDATE shared_items SET status = ?, mod_json = ? WHERE id = ?')
            .bind('hidden', JSON.stringify({ by: a.user.id, at: t, action: 'ban', reason }), row.id).run();
          n++;
        } else if (!banned && row.status === 'hidden' && mod?.action === 'ban') {
          await db.prepare('UPDATE shared_items SET status = ?, mod_json = ? WHERE id = ?')
            .bind('live', JSON.stringify({ by: a.user.id, at: t, action: 'unban', reason }), row.id).run();
          n++;
        }
      }
      await audit(db, request, cfg, banned ? 'shared.ban' : 'shared.unban', { user: a.user, target: u, msg: reason || '' });
      return json(200, { banned, items: n });
    },
  };
}
