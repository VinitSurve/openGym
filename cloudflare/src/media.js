// Application media object store (Supabase Storage) + D1 metadata, magic-byte sniffing, MP4 validation, and GC.
import { HASH_RE, MEDIA_TYPES, MediaError, mediaConfig, referencedHashes } from '../../api/media.js';
import { sha256Hex } from './crypto.js';
import { json, readBody, readBoundedBytes } from './http.js';
import { windowTake } from './rate-limit.js';
import { audit } from './audit.js';
import { sessionOf } from './session.js';
import { readState } from './data.js';

export { HASH_RE, MEDIA_TYPES, MediaError, mediaConfig, referencedHashes };

const MB = 1024 * 1024;
const HOUR = 3600000;
const DAY = 24 * HOUR;
const EXT_MIME = Object.fromEntries(Object.entries(MEDIA_TYPES).map(([mime, t]) => [t.ext, mime]));
const MP4_BRANDS = new Set([
  'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'M4VP',
  'dash', 'mmp4', 'MSNV', '3gp4', '3gp5', '3gp6', '3g2a',
]);
const dec = new TextDecoder('latin1');

function ebmlDocType(b) {
  const vint = (i, keep) => {
    if (i >= b.length || b[i] === 0) return null;
    const first = b[i];
    let len = 1;
    while (!(first & (0x80 >> (len - 1)))) {
      len++;
      if (len > 8) return null;
    }
    if (i + len > b.length) return null;
    let v = keep ? first : first & (0xff >> len);
    for (let k = 1; k < len; k++) v = v * 256 + b[i + k];
    return { value: v, len };
  };
  const hs = vint(4, false);
  if (!hs) return null;
  let i = 4 + hs.len;
  const end = Math.min(b.length, i + hs.value);
  while (i < end) {
    const id = vint(i, true);
    const sz = id && vint(i + id.len, false);
    if (!sz) return null;
    const body = i + id.len + sz.len;
    if (id.value === 0x4282) {
      if (body + sz.value > b.length) return null;
      return dec.decode(b.subarray(body, body + sz.value)).replace(/\0+$/, '');
    }
    i = body + sz.value;
  }
  return null;
}

export function sniffMediaBytes(b) {
  const u8 = b instanceof Uint8Array ? b : new Uint8Array(b || 0);
  const as = mime => ({ mime, ...MEDIA_TYPES[mime] });
  const at = (off, ...bytes) => bytes.every((x, i) => u8[off + i] === x);
  const ascii = (off, len) => (u8.length >= off + len ? dec.decode(u8.subarray(off, off + len)) : '');
  if (at(0, 0xff, 0xd8, 0xff)) return as('image/jpeg');
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return as('image/png');
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return as('image/gif');
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return as('image/webp');
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    return ascii(12, 4) === 'fmt ' && u8.length >= 22 && dv.getUint16(20, true) === 1 ? as('audio/wav') : null;
  }
  if (ascii(4, 4) === 'ftyp') {
    const brand = ascii(8, 4);
    if (brand === 'qt  ') return as('video/quicktime');
    if (MP4_BRANDS.has(brand)) return as('video/mp4');
    return null;
  }
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return ebmlDocType(u8) === 'webm' ? as('video/webm') : null;
  return null;
}

export function mp4InfoBytes(u8) {
  try {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const size = u8.byteLength;
    const u64 = off => {
      const hi = dv.getUint32(off, false);
      const lo = dv.getUint32(off + 4, false);
      const v = hi * 0x100000000 + lo;
      return v > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : v;
    };
    const unknownDur = (d, ver) => d === 0 || d === (ver === 1 ? Number.MAX_SAFE_INTEGER : 0xffffffff);
    const boxAt = (pos, end) => {
      if (end - pos < 8) return null;
      let sz = dv.getUint32(pos, false);
      let headerLen = 8;
      if (sz === 1) {
        if (end - pos < 16) return null;
        sz = u64(pos + 8);
        if (sz === Number.MAX_SAFE_INTEGER) return null;
        headerLen = 16;
      } else if (sz === 0) sz = end - pos;
      if (sz < headerLen || pos + sz > end) return null;
      return { type: dec.decode(u8.subarray(pos + 4, pos + 8)), body: pos + headerLen, bodyLen: sz - headerLen, end: pos + sz };
    };
    let pos = 0, count = 0, brand = null, moov = null;
    while (pos < size) {
      if (++count > 10000) return null;
      const b = boxAt(pos, size);
      if (!b) return null;
      if (count === 1) {
        if (b.type !== 'ftyp' || b.bodyLen < 4) return null;
        brand = dec.decode(u8.subarray(b.body, b.body + 4));
      }
      if (b.type === 'moov') { moov = b; break; }
      pos = b.end;
    }
    if (!moov || moov.bodyLen + 8 > 8 * MB) return null;
    let timescale = 0, dur = null, fragDur = null, sawMvhd = false;
    pos = moov.body;
    while (pos < moov.end) {
      if (++count > 10000) return null;
      const b = boxAt(pos, moov.end);
      if (!b) return null;
      if (b.type === 'mvhd' && !sawMvhd) {
        sawMvhd = true;
        if (b.bodyLen < 20) return null;
        const ver = u8[b.body];
        if (ver === 1) {
          if (b.bodyLen < 32) return null;
          timescale = dv.getUint32(b.body + 20, false);
          dur = u64(b.body + 24);
          if (unknownDur(dur, 1)) dur = null;
        } else {
          timescale = dv.getUint32(b.body + 12, false);
          dur = dv.getUint32(b.body + 16, false);
          if (unknownDur(dur, 0)) dur = null;
        }
      } else if (b.type === 'mvex') {
        let p = b.body;
        while (p < b.end) {
          if (++count > 10000) return null;
          const c = boxAt(p, b.end);
          if (!c) return null;
          if (c.type === 'mehd' && c.bodyLen >= 8) {
            const ver = u8[c.body];
            const wide = ver === 1 && c.bodyLen >= 12;
            const d = wide ? u64(c.body + 4) : dv.getUint32(c.body + 4, false);
            if (!unknownDur(d, wide ? 1 : 0)) fragDur = d;
          }
          p = c.end;
        }
      }
      pos = b.end;
    }
    if (!sawMvhd || !timescale) return null;
    const ticks = dur ?? fragDur;
    return { brand, durationSec: ticks == null ? null : Math.round((ticks / timescale) * 1000) / 1000 };
  } catch {
    return null;
  }
}

export async function mediaUsage(db, cfg, uid) {
  const row = await db.prepare('SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS count FROM media_objects WHERE user_id = ?').bind(uid).first();
  const quotaBytes = cfg.mediaLimits.quotaMB > 0 ? Math.round(cfg.mediaLimits.quotaMB * MB) : 0;
  return { bytes: Number(row?.bytes || 0), count: Number(row?.count || 0), quotaBytes };
}

export async function noteMediaState(db, uid, state, now = Date.now()) {
  const { results } = await db.prepare('SELECT hash, unreferenced_since FROM media_objects WHERE user_id = ?').bind(uid).all();
  if (!results?.length) return;
  const refs = referencedHashes(state);
  const stmts = [];
  for (const row of results) {
    if (refs.has(row.hash)) {
      if (row.unreferenced_since != null) {
        stmts.push(db.prepare('UPDATE media_objects SET unreferenced_since = NULL WHERE user_id = ? AND hash = ?').bind(uid, row.hash));
      }
    } else if (row.unreferenced_since == null) {
      stmts.push(db.prepare('UPDATE media_objects SET unreferenced_since = ? WHERE user_id = ? AND hash = ?').bind(now, uid, row.hash));
    }
  }
  if (stmts.length) await db.batch(stmts);
}

export async function sweepUserMedia(db, kv, cfg, uid, { graceMs = cfg.mediaLimits.gcGraceDays * DAY, now = Date.now() } = {}) {
  const { results: mediaRows } = await db.prepare('SELECT * FROM media_objects WHERE user_id = ?').bind(uid).all();
  if (!mediaRows?.length) return { removed: 0, freedBytes: 0, skipped: false };
  const S = await readState(db, uid);
  if (!S) return { removed: 0, freedBytes: 0, skipped: true };
  await noteMediaState(db, uid, S, now);
  const refs = referencedHashes(S);
  let removed = 0;
  let freedBytes = 0;
  for (const row of mediaRows) {
    if (refs.has(row.hash)) continue;
    const since = row.unreferenced_since ?? now;
    if (graceMs > 0 && now - since < graceMs) continue;
    await kv.delete(row.kv_key).catch(() => {});
    await db.prepare('DELETE FROM media_objects WHERE user_id = ? AND hash = ?').bind(uid, row.hash).run();
    removed++;
    freedBytes += row.size;
  }
  return { removed, freedBytes, skipped: false };
}

export async function sweepAllMedia(db, kv, cfg, now = Date.now(), { maxUsers = 25, maxDeletes = 100 } = {}) {
  const { results } = await db.prepare(
    'SELECT user_id FROM media_objects WHERE unreferenced_since IS NOT NULL GROUP BY user_id ORDER BY MIN(unreferenced_since) ASC LIMIT ?'
  ).bind(Math.max(1, Number(maxUsers) || 25)).all();
  let removed = 0, freedBytes = 0;
  for (const r of results || []) {
    const out = await sweepUserMedia(db, kv, cfg, r.user_id, { now });
    removed += out.removed;
    freedBytes += out.freedBytes;
    if (removed >= maxDeletes) break;
  }
  return { removed, freedBytes };
}

export function mediaResponse(bytes, mime, ext, hash) {
  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Disposition': `inline; filename="${hash}.${ext}"`,
      'X-Robots-Tag': 'noindex',
      'Access-Control-Expose-Headers': 'Content-Length',
    },
  });
}

export function mediaRoutes({ db, kv, secret, cfg }) {
  if (!cfg.mediaLimits.enabled) return {};
  const L = cfg.mediaLimits;
  const quotaBytes = L.quotaMB > 0 ? Math.round(L.quotaMB * MB) : 0;
  const capMB = kind => (kind === 'video' ? L.videoMB : kind === 'gif' ? L.gifMB : kind === 'audio' ? L.audioMB : L.imageMB);
  const capOf = kind => Math.round(capMB(kind) * MB);
  const wrongAccount = (request, user) => {
    const want = request.headers.get('x-opengym-account');
    return typeof want === 'string' && want !== '' && want !== String(user.id);
  };
  const ACCOUNT_MISMATCH = { error: 'signed in as another account now', code: 'account-mismatch' };

  return {
    'PUT /api/media/{hash}': async (request, params) => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const { user } = s;
      if (wrongAccount(request, user)) return json(409, ACCOUNT_MISMATCH);
      const wait = await windowTake(db, `mediab:${user.id}`, L.uploadsPerHour, HOUR);
      if (wait) {
        await audit(db, request, cfg, 'media.throttled', { ok: false, user, msg: 'upload' });
        return json(429, { error: 'too many uploads, try again later', code: 'locked', retryAfter: wait }, { 'Retry-After': String(wait) });
      }
      const hash = params.mediaHash;
      if (!HASH_RE.test(String(hash))) throw new MediaError(400, 'bad-request');

      const ct = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const declared = MEDIA_TYPES[ct];
      if (!declared) throw new MediaError(415, 'media-type');
      const cap = Math.min(capOf(declared.kind), 50 * MB);
      const cl = Number(request.headers.get('content-length'));
      if (Number.isFinite(cl) && cl > cap) {
        throw new MediaError(413, 'media-too-large', { maxMB: capMB(declared.kind) });
      }

      const existing = await db.prepare('SELECT * FROM media_objects WHERE user_id = ? AND hash = ?').bind(user.id, hash).first();
      if (existing && (!Number.isFinite(cl) || cl === existing.size)) {
        const kvCheck = await kv.getWithMetadata(existing.kv_key, 'stream');
        if (kvCheck?.value) {
          await kvCheck.value.cancel?.().catch(() => {});
          if (existing.unreferenced_since != null) {
            await db.prepare('UPDATE media_objects SET unreferenced_since = ? WHERE user_id = ? AND hash = ?').bind(Date.now(), user.id, hash).run();
          }
          return json(200, { ok: true, hash, mime: EXT_MIME[existing.ext], size: existing.size, existed: true });
        }
      }

      let bytes;
      try {
        bytes = await readBoundedBytes(request.body, cap);
      } catch (e) {
        if (e.status === 413) throw new MediaError(413, 'media-too-large', { maxMB: capMB(declared.kind) });
        throw e;
      }

      const sha = await sha256Hex(bytes);
      if (sha !== hash) throw new MediaError(400, 'hash-mismatch');
      const sn = sniffMediaBytes(bytes);
      if (!sn || sn.category !== declared.category) throw new MediaError(415, 'media-type');
      if (bytes.byteLength > capOf(sn.kind)) throw new MediaError(413, 'media-too-large', { maxMB: capMB(sn.kind) });
      if (sn.ext === 'mp4' || sn.ext === 'mov') {
        const info = mp4InfoBytes(bytes);
        if (!info) throw new MediaError(415, 'media-invalid');
        if (info.durationSec != null && info.durationSec > L.videoSec + 1) {
          throw new MediaError(413, 'media-too-long', { maxSec: L.videoSec });
        }
      }

      let usage = await mediaUsage(db, cfg, user.id);
      if (quotaBytes && usage.bytes + bytes.byteLength > quotaBytes) {
        await sweepUserMedia(db, kv, cfg, user.id, { graceMs: HOUR });
        usage = await mediaUsage(db, cfg, user.id);
        if (quotaBytes && usage.bytes + bytes.byteLength > quotaBytes) {
          throw new MediaError(413, 'media-quota', { usedMB: Math.round((usage.bytes / MB) * 10) / 10, quotaMB: L.quotaMB });
        }
      }

      const kvKey = `media:${user.id}:${hash}`;
      await kv.put(kvKey, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), {
        metadata: { mime: sn.mime, ext: sn.ext, size: bytes.byteLength },
      });

      const provider = kv.provider || 'supabase';
      try {
        const S = await readState(db, user.id);
        const now = Date.now();
        const referenced = S ? referencedHashes(S).has(hash) : false;
        await db.prepare(
          'INSERT INTO media_objects (user_id, hash, ext, mime, size, kv_key, provider, unreferenced_since, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(user_id, hash) DO UPDATE SET ext = excluded.ext, mime = excluded.mime, size = excluded.size, kv_key = excluded.kv_key, provider = excluded.provider, unreferenced_since = excluded.unreferenced_since'
        ).bind(user.id, hash, sn.ext, sn.mime, bytes.byteLength, kvKey, provider, referenced ? null : now, now).run();
      } catch (err) {
        // Orphan prevention: delete stored object if D1 metadata insert fails.
        await kv.delete(kvKey).catch(() => {});
        throw err;
      }

      return json(201, { ok: true, hash, mime: sn.mime, size: bytes.byteLength, existed: false });
    },

    'GET /api/media/{hash}': async (request, params) => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const row = await db.prepare('SELECT * FROM media_objects WHERE user_id = ? AND hash = ?').bind(s.user.id, params.mediaHash).first();
      if (!row) throw new MediaError(404, 'media-missing');
      const buf = await kv.get(row.kv_key, 'arrayBuffer');
      if (!buf) {
        await db.prepare('DELETE FROM media_objects WHERE user_id = ? AND hash = ?').bind(s.user.id, params.mediaHash).run();
        throw new MediaError(404, 'media-missing');
      }
      return mediaResponse(buf, row.mime, row.ext, params.mediaHash);
    },

    'POST /api/media/missing': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const body = await readBody(request);
      if (wrongAccount(request, s.user)) return json(409, ACCOUNT_MISMATCH);
      const hashes = body.hashes;
      if (!Array.isArray(hashes) || hashes.length > 1000 || !hashes.every(h => typeof h === 'string' && HASH_RE.test(h))) {
        throw new MediaError(400, 'bad-request', { error: 'hashes must be a list of at most 1000 lowercase sha256 hex strings' });
      }
      const { results } = await db.prepare('SELECT hash FROM media_objects WHERE user_id = ?').bind(s.user.id).all();
      const have = new Set((results || []).map(r => r.hash));
      const missing = [...new Set(hashes)].filter(h => !have.has(h));
      return json(200, { missing, usage: await mediaUsage(db, cfg, s.user.id) });
    },

    'POST /api/media/sweep': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      await readBody(request);
      const wait = await windowTake(db, `medias:${s.user.id}`, 10, HOUR);
      if (wait) {
        await audit(db, request, cfg, 'media.throttled', { ok: false, user: s.user, msg: 'sweep' });
        return json(429, { error: 'too many requests, try again later', code: 'locked', retryAfter: wait }, { 'Retry-After': String(wait) });
      }
      const r = await sweepUserMedia(db, kv, cfg, s.user.id, { graceMs: 0 });
      await audit(db, request, cfg, 'media.sweep', {
        user: s.user,
        msg: `${r.removed} file(s), ${(r.freedBytes / MB).toFixed(1)} MB${r.skipped ? ', state unreadable' : ''}`,
      });
      return json(200, { removed: r.removed, freedBytes: r.freedBytes, usage: await mediaUsage(db, cfg, s.user.id) });
    },
  };
}
