#!/usr/bin/env node
/* Backup, transform, import, and verify self-hosted openGym DATA_DIR -> Cloudflare D1 + Supabase Storage.
 *
 * Non-destructive: source DATA_DIR is only ever read. Creates a full backup copy first, checks
 * duplicates and referential integrity, chunks user states > 60 KB, enforces Supabase <= 50 MiB
 * media limits, excludes legacy personal dayPhotos from Supabase uploads, rolls back any Supabase object
 * whose D1 insert fails, and verifies imported row counts + PRAGMA foreign_key_check + storage objects.
 *
 * Usage:
 *   node scripts/cloudflare/migrate-data.mjs --source /path/to/data --local
 *   SUPABASE_SERVICE_ROLE_KEY=... node scripts/cloudflare/migrate-data.mjs --source /path/to/data --remote --backup-dir ./backups/run1
 *   node scripts/cloudflare/migrate-data.mjs --source /path/to/data --dry-run
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { reminderOf as checkinReminderOf } from '../../api/checkin-reminder.js';
import { wrappedSummary } from '../../api/wrapped.js';
import { referencedHashes } from '../../api/media.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WRANGLER_CFG = path.join(ROOT, 'cloudflare/wrangler.jsonc');
const CF_DIR = path.join(ROOT, 'cloudflare');
// D1 rejects individual SQL literal statements larger than 100 KB (`SQLITE_TOOBIG`), so
// SQL-file imports chunk states above 60 KB cleanly while runtime reads join any chunk size.
const CHUNK_SIZE = 60 * 1024;
const MEDIA_MAX_BYTES = 50 * 1024 * 1024;
const HASH_RE = /^[a-f0-9]{64}$/;
const DEFAULT_SUPABASE_URL = 'https://kcemzxgpoheboysipdiy.supabase.co';
const DEFAULT_SUPABASE_BUCKET = 'opengym-media';

const EXT_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  wav: 'audio/wav',
};

function parseArgs(argv) {
  const opts = {
    source: process.env.DATA_DIR || '',
    remote: false,
    dryRun: false,
    backupDir: '',
    envName: '',
    dbName: '',
    includeAudit: true,
    includeSecret: false,
    verifyKvSample: 25,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--source' && argv[i + 1]) opts.source = path.resolve(argv[++i]);
    else if (a === '--remote') opts.remote = true;
    else if (a === '--local') opts.remote = false;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--backup-dir' && argv[i + 1]) opts.backupDir = path.resolve(argv[++i]);
    else if (a === '--env' && argv[i + 1]) opts.envName = argv[++i];
    else if (a === '--db' && argv[i + 1]) opts.dbName = argv[++i];
    else if (a === '--no-audit') opts.includeAudit = false;
    else if (a === '--include-server-secret') opts.includeSecret = true;
    else if (a === '--verify-kv-all') opts.verifyKvSample = Infinity;
  }
  opts.dbName ||= opts.envName === 'staging' ? 'opengym-staging-db' : 'opengym-db';
  return opts;
}

const sqlStr = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const sqlInt = (v, fallback = 0) => (v == null || !Number.isFinite(Number(v)) ? fallback : Math.trunc(Number(v)));
const sqlNullInt = (v) => (v == null || !Number.isFinite(Number(v)) ? 'NULL' : String(Math.trunc(Number(v))));
const sqlJson = (v, fallback = null) => (v == null ? (fallback == null ? 'NULL' : sqlStr(JSON.stringify(fallback))) : sqlStr(JSON.stringify(v)));

const readJsonIfExists = (file) => {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};

function backupSourceDir(sourceDir, backupDir) {
  fs.mkdirSync(backupDir, { recursive: true });
  fs.cpSync(sourceDir, backupDir, { recursive: true, preserveTimestamps: true });
  return backupDir;
}

function d1Exec(dbName, envName, argsList) {
  const envArgs = envName ? ['--env', envName] : ['--env='];
  return execFileSync('npx', ['wrangler', 'd1', 'execute', dbName, ...envArgs, ...argsList, '-c', WRANGLER_CFG], {
    cwd: CF_DIR,
    encoding: 'utf8',
  });
}

function supabaseConfig(opts) {
  const url = String(opts.supabaseUrl || process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/+$/, '');
  const bucket = String(opts.supabaseBucket || process.env.SUPABASE_BUCKET || DEFAULT_SUPABASE_BUCKET).trim();
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return { url, bucket, key };
}

function keyToObjectPath(kvKey) {
  const parts = String(kvKey || '').split(':').filter(Boolean);
  if (!parts.length || parts.some(p => p === 'progress' || p === 'progress-photos' || p === '..')) {
    throw new Error(`Refusing non-app object path: ${kvKey}`);
  }
  return parts.map(encodeURIComponent).join('/');
}

async function supabasePutFile(sb, key, filePath, meta) {
  const bytes = fs.readFileSync(filePath);
  const objPath = keyToObjectPath(key);
  const res = await fetch(`${sb.url}/storage/v1/object/${encodeURIComponent(sb.bucket)}/${objPath}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${sb.key}`,
      apikey: sb.key,
      'Content-Type': meta.mime || 'application/octet-stream',
      'x-upsert': 'true',
    },
    body: bytes,
  });
  if (!res.ok) throw new Error(`Supabase upload failed (${res.status}) for ${key}`);
}

async function supabaseDeleteKey(sb, key) {
  const objPath = keyToObjectPath(key);
  const res = await fetch(`${sb.url}/storage/v1/object/${encodeURIComponent(sb.bucket)}/${objPath}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${sb.key}`, apikey: sb.key },
  });
  if (!res.ok && res.status !== 404) throw new Error(`Supabase delete failed (${res.status}) for ${key}`);
}

async function supabaseObjectExists(sb, key) {
  const objPath = keyToObjectPath(key);
  const res = await fetch(`${sb.url}/storage/v1/object/${encodeURIComponent(sb.bucket)}/${objPath}`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${sb.key}`, apikey: sb.key },
  });
  return res.ok;
}

export function buildMigrationPlan(sourceDir, { includeAudit = true, includeSecret = false } = {}) {
  if (!fs.existsSync(sourceDir)) throw new Error(`Source directory does not exist: ${sourceDir}`);
  const db = readJsonIfExists(path.join(sourceDir, 'db.json')) || {};
  const org = readJsonIfExists(path.join(sourceDir, 'org.json')) || {};
  const coach = readJsonIfExists(path.join(sourceDir, 'coach.json'));
  const sharedItems = readJsonIfExists(path.join(sourceDir, 'shared/items.json'));
  const sharedBlock = readJsonIfExists(path.join(sourceDir, 'shared/blocklist.json'));
  const vapid = readJsonIfExists(path.join(sourceDir, 'vapid.json'));
  const warnings = [];
  const statements = [];
  const mediaQueue = [];
  const expected = {
    users: 0,
    passkeys: 0,
    invites: 0,
    device_links: 0,
    push_subscriptions: 0,
    watch_links: 0,
    api_tokens: 0,
    oauth_clients: 0,
    user_states: 0,
    user_state_chunks: 0,
    media_objects: 0,
    gyms: 0,
    gym_staff: 0,
    free_trainers: 0,
    gym_memberships: 0,
    grants: 0,
    consents: 0,
    trainer_codes: 0,
    share_log: 0,
    share_inbox: 0,
    share_undo: 0,
    shared_items: 0,
    shared_blocklist: 0,
    shared_media: 0,
    integrations: 0,
    integration_outbox: 0,
    coach_jobs: 0,
    audit_log: 0,
  };

  // 1. Users (check duplicate emails/nameKeys/legacy scrypt hashes)
  const validUids = new Set();
  const seenEmails = new Set();
  let legacyScryptUsers = 0;
  for (const u of Array.isArray(db.users) ? db.users : []) {
    if (!u?.id || validUids.has(u.id)) continue;
    if (typeof u.pw?.h === 'string' && u.pw.h.startsWith('$scrypt$')) {
      legacyScryptUsers++;
      warnings.push(
        `User ${u.id} carries a legacy $scrypt$ hash (~45+ ms CPU vs Workers Free 10 ms limit); preserve hash and sign in via passkey, admin reset code (POST /api/admin/user/reset), or temporary Workers Paid window to rehash to PBKDF2-SHA256.`
      );
    }
    let email = u.email ? String(u.email).trim().toLowerCase() : null;
    if (email && seenEmails.has(email)) {
      warnings.push(`Duplicate email "${email}" on user ${u.id}; clearing duplicate email to preserve unique constraint.`);
      email = null;
    }
    if (email) seenEmails.add(email);
    validUids.add(u.id);
    const nameKey = u.nameKey || String(u.name || u.id).trim().toLowerCase();
    statements.push(
      `INSERT OR REPLACE INTO users (id, name, name_key, email, pw_hash, pw_set_at, pw_reset_json, sv, is_admin, admin_from, is_owner, disabled, invited_by, oidc_iss, oidc_sub, oidc_email, oidc_linked, last_pull, last_reminder, last_nudge, last_checkin, wrapped_push, created_at) VALUES (${[
        sqlStr(u.id),
        sqlStr(u.name || u.id),
        sqlStr(nameKey),
        sqlStr(email),
        sqlStr(u.pw?.h || null),
        sqlStr(u.pw?.set || null),
        sqlJson(u.pwReset),
        sqlInt(u.sv, 0),
        u.admin ? 1 : 0,
        sqlStr(u.adminFrom || null),
        u.owner ? 1 : 0,
        u.disabled ? 1 : 0,
        sqlStr(u.invitedBy || null),
        sqlStr(u.oidc?.iss || null),
        sqlStr(u.oidc?.sub || null),
        sqlStr(u.oidc?.email || null),
        sqlStr(u.oidc?.linked || null),
        sqlNullInt(u.lastPull),
        sqlStr(u.lastReminder || null),
        sqlStr(u.lastNudge || null),
        sqlStr(u.lastCheckin || null),
        sqlNullInt(u.wrappedPush),
        sqlStr(u.created || new Date().toISOString()),
      ].join(',')});`,
    );
    expected.users++;
  }

  // 2. Passkeys, subscriptions, device links, watch links, api tokens, invites, oauth clients
  for (const c of Array.isArray(db.creds) ? db.creds : []) {
    if (!c?.id || !validUids.has(c.uid)) { warnings.push(`Skipped orphan passkey ${c?.id || '?'}`); continue; }
    statements.push(
      `INSERT OR REPLACE INTO passkeys (id, user_id, public_key, counter, transports_json, name, created_at, last_used) VALUES (${[
        sqlStr(c.id), sqlStr(c.uid), sqlStr(c.publicKey), sqlInt(c.counter, 0),
        sqlJson(Array.isArray(c.transports) ? c.transports : []),
        sqlStr(c.name || null), sqlStr(c.created || new Date().toISOString()), sqlStr(c.lastUsed || null),
      ].join(',')});`,
    );
    expected.passkeys++;
  }

  for (const inv of Array.isArray(db.invites) ? db.invites : []) {
    if (!inv?.code) continue;
    const usedBy = inv.usedBy && validUids.has(inv.usedBy) ? inv.usedBy : null;
    statements.push(
      `INSERT OR REPLACE INTO invites (code, note, created_by, created_at, used_by, used_at, revoked) VALUES (${[
        sqlStr(inv.code), sqlStr(inv.note || ''), sqlStr(inv.createdBy || null),
        sqlStr(inv.created || new Date().toISOString()), sqlStr(usedBy), sqlStr(inv.usedAt || null), inv.revoked ? 1 : 0,
      ].join(',')});`,
    );
    expected.invites++;
  }

  for (const dl of Array.isArray(db.deviceLinks) ? db.deviceLinks : []) {
    if (!dl?.hash || !validUids.has(dl.uid)) continue;
    statements.push(
      `INSERT OR REPLACE INTO device_links (hash, user_id, kind, by_uid, expires_at, created_at) VALUES (${[
        sqlStr(dl.hash), sqlStr(dl.uid), sqlStr(dl.kind || 'link'), sqlStr(dl.by || null),
        sqlInt(dl.exp, Date.now() + 3600_000), sqlInt(dl.created, Date.now()),
      ].join(',')});`,
    );
    expected.device_links++;
  }

  for (const sub of Array.isArray(db.subs) ? db.subs : []) {
    if (!sub?.endpoint || !validUids.has(sub.uid) || !sub.keys?.p256dh || !sub.keys?.auth) continue;
    statements.push(
      `INSERT OR REPLACE INTO push_subscriptions (endpoint, user_id, p256dh, auth, device_id, created_at) VALUES (${[
        sqlStr(sub.endpoint), sqlStr(sub.uid), sqlStr(sub.keys.p256dh), sqlStr(sub.keys.auth),
        sqlStr(sub.deviceId || null), sqlStr(sub.created || new Date().toISOString()),
      ].join(',')});`,
    );
    expected.push_subscriptions++;
  }

  for (const wl of Array.isArray(db.watchLinks) ? db.watchLinks : []) {
    if (!wl?.id || !validUids.has(wl.uid) || !wl.tokenHash) continue;
    statements.push(
      `INSERT OR REPLACE INTO watch_links (id, user_id, sv, token_hash, name, created_at, seen_at) VALUES (${[
        sqlStr(wl.id), sqlStr(wl.uid), sqlInt(wl.sv, 0), sqlStr(wl.tokenHash),
        sqlStr(wl.name || 'Watch'), sqlInt(wl.created, Date.now()), sqlInt(wl.seen, Date.now()),
      ].join(',')});`,
    );
    expected.watch_links++;
  }

  for (const tk of Array.isArray(db.apiTokens) ? db.apiTokens : []) {
    if (!tk?.id || !validUids.has(tk.uid) || !tk.tokenHash) continue;
    statements.push(
      `INSERT OR REPLACE INTO api_tokens (id, user_id, sv, token_hash, hint, name, scopes_json, kind, seal, connector_json, aexp, exp, created_at, used_at) VALUES (${[
        sqlStr(tk.id), sqlStr(tk.uid), sqlInt(tk.sv, 0), sqlStr(tk.tokenHash),
        sqlStr(tk.hint || ''), sqlStr(tk.name || 'Token'), sqlJson(tk.scopes || []),
        sqlStr(tk.kind || null), sqlStr(tk.seal || null), sqlJson(tk.connector),
        sqlNullInt(tk.aexp), sqlNullInt(tk.exp), sqlInt(tk.created, Date.now()), sqlNullInt(tk.used),
      ].join(',')});`,
    );
    expected.api_tokens++;
  }

  for (const oc of Array.isArray(db.oauthClients) ? db.oauthClients : []) {
    if (!oc?.client_id) continue;
    statements.push(
      `INSERT OR REPLACE INTO oauth_clients (id, name, redirects_json, grants_json, created_at, used_at) VALUES (${[
        sqlStr(oc.client_id), sqlStr(oc.client_name || oc.client_id),
        sqlJson(oc.redirect_uris || []), sqlJson(oc.grant_types || ['authorization_code']),
        sqlInt(oc.created_at, Date.now()), sqlNullInt(oc.used_at),
      ].join(',')});`,
    );
    expected.oauth_clients++;
  }

  // 3. Per-user state files (`state-<uid>.json`)
  const domainSummary = { workouts: 0, routines: 0, referencedMedia: 0, missingSourceMedia: 0, legacyProgressPhotosExcluded: 0, legacyScryptUsers };
  const stateRefsByUser = new Map();
  const dayPhotoHashesByUser = new Map();
  for (const file of fs.readdirSync(sourceDir)) {
    const m = /^state-(.+)\.json$/.exec(file);
    if (!m) continue;
    const uid = m[1];
    if (!validUids.has(uid)) { warnings.push(`Skipped orphan state file ${file}`); continue; }
    const raw = fs.readFileSync(path.join(sourceDir, file), 'utf8');
    const st = JSON.parse(raw);
    domainSummary.workouts += Array.isArray(st.workouts) ? st.workouts.length : 0;
    domainSummary.routines += Array.isArray(st.routines) ? st.routines.length : 0;
    const dpSet = new Set();
    if (st?.dayPhotos && typeof st.dayPhotos === 'object') {
      for (const entry of Object.values(st.dayPhotos)) {
        const list = Array.isArray(entry) ? entry : (Array.isArray(entry?.v) ? entry.v : []);
        for (const p of list) {
          const h = typeof p?.m === 'string' ? p.m.toLowerCase() : typeof p?.hash === 'string' ? p.hash.toLowerCase() : '';
          if (HASH_RE.test(h)) dpSet.add(h);
        }
      }
    }
    dayPhotoHashesByUser.set(uid, dpSet);
    const refs = referencedHashes(st);
    const appRefs = new Set([...refs].filter(h => !dpSet.has(h)));
    domainSummary.referencedMedia += appRefs.size;
    domainSummary.legacyProgressPhotosExcluded += dpSet.size;
    if (dpSet.size > 0) {
      warnings.push(`User ${uid} has ${dpSet.size} legacy dayPhoto hash(es); excluded from Supabase upload (personal progress photos belong in Google Drive).`);
    }
    stateRefsByUser.set(uid, appRefs);
    const serialized = JSON.stringify(st);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    const chunked = serialized.length > CHUNK_SIZE ? 1 : 0;
    const r = st?.reminder;
    const remOn = !!(r && typeof r === 'object' && r.on);
    const chk = checkinReminderOf(st);
    const checkinJson = chk.on && Object.keys(chk.items).length > 0
      ? JSON.stringify({ on: true, items: chk.items, tz: chk.tz || r?.tz || 'UTC', time: chk.time })
      : null;

    statements.push(`DELETE FROM user_state_chunks WHERE user_id = ${sqlStr(uid)};`);
    statements.push(
      `INSERT OR REPLACE INTO user_states (user_id, rev, wid, wids_json, ts, bytes, chunked, lang, reminder_on, reminder_tz, reminder_time, reminder_nudge, checkin_json, coach_consent_at, wrapped_json, state_json) VALUES (${[
        sqlStr(uid), sqlInt(st._rev, 0), sqlStr(st._wid || null), sqlJson(st._wids || []),
        sqlNullInt(st._ts), bytes, chunked, sqlStr(typeof st.lang === 'string' ? st.lang.slice(0, 16) : 'en'),
        remOn ? 1 : 0, sqlStr(typeof r?.tz === 'string' ? r.tz.slice(0, 64) : null),
        sqlStr(remOn && typeof r?.time === 'string' ? r.time.slice(0, 8) : null),
        remOn && r?.nudge ? 1 : 0, sqlStr(checkinJson),
        sqlStr(st?.coach?.consent?.agreedAt ? String(st.coach.consent.agreedAt) : null),
        sqlStr(JSON.stringify(wrappedSummary(st))),
        chunked ? sqlStr('{}') : sqlStr(serialized),
      ].join(',')});`,
    );
    expected.user_states++;
    if (chunked) {
      for (let i = 0, idx = 0; i < serialized.length; i += CHUNK_SIZE, idx++) {
        statements.push(
          `INSERT INTO user_state_chunks (user_id, chunk_idx, data) VALUES (${sqlStr(uid)}, ${idx}, ${sqlStr(serialized.slice(i, i + CHUNK_SIZE))});`,
        );
        expected.user_state_chunks++;
      }
    }
  }

  // 4. Media uploads (`uploads/<uid>/<hash>.<ext>`)
  const uploadsRoot = path.join(sourceDir, 'uploads');
  if (fs.existsSync(uploadsRoot)) {
    for (const uid of fs.readdirSync(uploadsRoot)) {
      const userDir = path.join(uploadsRoot, uid);
      if (!fs.statSync(userDir).isDirectory()) continue;
      if (!validUids.has(uid)) { warnings.push(`Skipped orphan uploads dir for ${uid}`); continue; }
      for (const fname of fs.readdirSync(userDir)) {
        const m = /^([a-f0-9]{64})\.([a-z0-9]+)$/i.exec(fname);
        if (!m) continue;
        const hash = m[1].toLowerCase();
        const ext = m[2].toLowerCase();
        const mime = EXT_MIME[ext];
        if (!mime || !HASH_RE.test(hash)) { warnings.push(`Skipped unrecognized media ${uid}/${fname}`); continue; }
        const fullPath = path.join(userDir, fname);
        const stat = fs.statSync(fullPath);
        if (stat.size > MEDIA_MAX_BYTES) {
          warnings.push(`Skipped oversized media ${uid}/${fname} (${(stat.size / (1024 * 1024)).toFixed(1)} MiB > 50 MiB Supabase cap).`);
          continue;
        }
        if (dayPhotoHashesByUser.get(uid)?.has(hash)) {
          warnings.push(`Excluded personal dayPhoto ${uid}/${fname} from Supabase Storage migration (use Google Drive export).`);
          continue;
        }
        const kvKey = `media:${uid}:${hash}`;
        const sql = `INSERT OR REPLACE INTO media_objects (user_id, hash, ext, mime, size, kv_key, provider, unreferenced_since, created_at) VALUES (${[
          sqlStr(uid), sqlStr(hash), sqlStr(ext), sqlStr(mime), stat.size, sqlStr(kvKey), sqlStr('supabase'), 'NULL', Math.trunc(stat.mtimeMs || Date.now()),
        ].join(',')});`;
        mediaQueue.push({ kind: 'user', uid, hash, ext, mime, size: stat.size, kvKey, filePath: fullPath, sql });
        expected.media_objects++;
      }
    }
  }
  const uploadedByUser = new Map();
  for (const m of mediaQueue) {
    if (m.kind !== 'user') continue;
    if (!uploadedByUser.has(m.uid)) uploadedByUser.set(m.uid, new Set());
    uploadedByUser.get(m.uid).add(m.hash);
  }
  for (const [uid, refs] of stateRefsByUser.entries()) {
    const have = uploadedByUser.get(uid) || new Set();
    for (const h of refs) {
      if (!have.has(h)) {
        domainSummary.missingSourceMedia++;
        warnings.push(`Referenced media hash ${h.slice(0, 12)}… for user ${uid} has no local file in uploads/`);
      }
    }
  }

  // 5. Trainers / Org (`org.json`)
  const validGyms = new Set();
  for (const g of Array.isArray(org.gyms) ? org.gyms : []) {
    if (!g?.id) continue;
    validGyms.add(g.id);
    statements.push(
      `INSERT OR REPLACE INTO gyms (id, name, contact, created_at, disabled) VALUES (${[
        sqlStr(g.id), sqlStr(g.name || g.id), sqlStr(g.contact || ''), sqlInt(g.created, Date.now()), g.disabled ? 1 : 0,
      ].join(',')});`,
    );
    expected.gyms++;
  }
  for (const st of Array.isArray(org.staff) ? org.staff : []) {
    if (!validGyms.has(st.gymId) || !validUids.has(st.uid)) continue;
    statements.push(
      `INSERT OR REPLACE INTO gym_staff (gym_id, user_id, role, since, until, source) VALUES (${[
        sqlStr(st.gymId), sqlStr(st.uid), sqlStr(st.role || 'trainer'), sqlInt(st.since, Date.now()), sqlNullInt(st.until), sqlStr(st.source || null),
      ].join(',')});`,
    );
    expected.gym_staff++;
  }
  for (const ft of Array.isArray(org.trainers) ? org.trainers : []) {
    if (!validUids.has(ft.uid)) continue;
    statements.push(
      `INSERT OR REPLACE INTO free_trainers (user_id, since, until, source) VALUES (${[
        sqlStr(ft.uid), sqlInt(ft.since, Date.now()), sqlNullInt(ft.until), sqlStr(ft.source || null),
      ].join(',')});`,
    );
    expected.free_trainers++;
  }
  for (const gm of Array.isArray(org.memberships) ? org.memberships : []) {
    if (!validGyms.has(gm.gymId) || !validUids.has(gm.uid)) continue;
    statements.push(
      `INSERT OR REPLACE INTO gym_memberships (gym_id, user_id, since, until) VALUES (${[
        sqlStr(gm.gymId), sqlStr(gm.uid), sqlInt(gm.since, Date.now()), sqlNullInt(gm.until),
      ].join(',')});`,
    );
    expected.gym_memberships++;
  }
  for (const gr of Array.isArray(org.grants) ? org.grants : []) {
    if (!gr?.id || !validUids.has(gr.memberId)) continue;
    statements.push(
      `INSERT OR REPLACE INTO grants (id, member_id, kind, grantee_id, gym_id, scopes_json, status, pair_id, consent_id, offer_until, created_at, updated_at, ended_at, ended_by) VALUES (${[
        sqlStr(gr.id), sqlStr(gr.memberId), sqlStr(gr.kind || 'trainer'), sqlStr(gr.granteeId),
        sqlStr(gr.gymId || null), sqlJson(gr.scopes || []), sqlStr(gr.status || 'active'),
        sqlStr(gr.pairId || null), sqlStr(gr.consentId || null), sqlNullInt(gr.offerUntil),
        sqlInt(gr.created, Date.now()), sqlInt(gr.updated, Date.now()), sqlNullInt(gr.endedAt), sqlStr(gr.endedBy || null),
      ].join(',')});`,
    );
    expected.grants++;
  }
  for (const cs of Array.isArray(org.consents) ? org.consents : []) {
    if (!cs?.id || !validUids.has(cs.memberId)) continue;
    statements.push(
      `INSERT OR REPLACE INTO consents (id, kind, member_id, subject_id, version, lang, accepted_at, revoked_at) VALUES (${[
        sqlStr(cs.id), sqlStr(cs.kind || 'grant'), sqlStr(cs.memberId), sqlStr(cs.subjectId || ''),
        sqlInt(cs.version, 1), sqlStr(cs.lang || 'en'), sqlInt(cs.acceptedAt, Date.now()), sqlNullInt(cs.revokedAt),
      ].join(',')});`,
    );
    expected.consents++;
  }
  for (const tc of Array.isArray(org.codes) ? org.codes : []) {
    if (!tc?.id || !tc?.hash || !validUids.has(tc.ownerId)) continue;
    statements.push(
      `INSERT OR REPLACE INTO trainer_codes (id, hash, kind, owner_id, gym_id, uses, max_uses, expires_at, created_at, revoked_at) VALUES (${[
        sqlStr(tc.id), sqlStr(tc.hash), sqlStr(tc.kind || 'trainer'), sqlStr(tc.ownerId),
        sqlStr(tc.gymId || null), sqlInt(tc.uses, 0), sqlInt(tc.maxUses, 1),
        sqlInt(tc.expiresAt, Date.now() + 86400_000), sqlInt(tc.created, Date.now()), sqlNullInt(tc.revokedAt),
      ].join(',')});`,
    );
    expected.trainer_codes++;
  }

  // 6. Share logs / inbox / undo (`share/<uid>.json`)
  const shareDir = path.join(sourceDir, 'share');
  if (fs.existsSync(shareDir)) {
    for (const file of fs.readdirSync(shareDir)) {
      const m = /^(.+)\.json$/.exec(file);
      if (!m) continue;
      const uid = m[1];
      if (!validUids.has(uid)) continue;
      const sh = readJsonIfExists(path.join(shareDir, file)) || {};
      for (const l of Array.isArray(sh.log) ? sh.log : []) {
        if (!l?.id) continue;
        statements.push(
          `INSERT OR REPLACE INTO share_log (id, user_id, at, ev, day, cat, grant_id, actor_json, peer_json, msg, n, last_at) VALUES (${[
            sqlStr(l.id), sqlStr(uid), sqlInt(l.at, Date.now()), sqlStr(l.ev || 'share'),
            sqlStr(l.day || null), sqlStr(l.cat || null), sqlStr(l.grantId || null),
            sqlJson(l.actor), sqlJson(l.peer), sqlStr(l.msg || null), sqlNullInt(l.n), sqlNullInt(l.lastAt),
          ].join(',')});`,
        );
        expected.share_log++;
      }
      for (const ib of Array.isArray(sh.inbox) ? sh.inbox : []) {
        if (!ib?.id) continue;
        statements.push(
          `INSERT OR REPLACE INTO share_inbox (id, user_id, at, status, seen, kind, grant_id, gym_id, from_json, data_json, expires_at, answered_at) VALUES (${[
            sqlStr(ib.id), sqlStr(uid), sqlInt(ib.at, Date.now()), sqlStr(ib.status || 'open'),
            ib.seen ? 1 : 0, sqlStr(ib.kind || 'routine'), sqlStr(ib.grantId || null), sqlStr(ib.gymId || null),
            sqlJson(ib.from), sqlJson(ib.data || {}), sqlNullInt(ib.expiresAt), sqlNullInt(ib.answeredAt),
          ].join(',')});`,
        );
        expected.share_inbox++;
      }
      for (const un of Array.isArray(sh.undo) ? sh.undo : []) {
        if (!un?.id) continue;
        statements.push(
          `INSERT OR REPLACE INTO share_undo (id, user_id, at, data_json, undone_at) VALUES (${[
            sqlStr(un.id), sqlStr(uid), sqlInt(un.at, Date.now()), sqlJson(un.data || {}), sqlNullInt(un.undoneAt),
          ].join(',')});`,
        );
        expected.share_undo++;
      }
    }
  }

  // 7. Community Library (`shared/items.json`, `shared/blocklist.json`, `shared/media/*`)
  for (const it of Array.isArray(sharedItems) ? sharedItems : []) {
    if (!it?.id || !validUids.has(it.owner)) continue;
    statements.push(
      `INSERT OR REPLACE INTO shared_items (id, type, gym_id, owner_id, src, title, desc, lang, payload_json, media_json, version, rev, status, consent_json, imports_count, importers_json, reports_json, mod_json, created_at, updated_at) VALUES (${[
        sqlStr(it.id), sqlStr(it.type || 'routine'), sqlStr(it.gymId || null), sqlStr(it.owner),
        sqlStr(it.src || null), sqlStr(it.title || ''), sqlStr(it.desc || ''), sqlStr(it.lang || 'en'),
        sqlJson(it.payload || {}), sqlJson(it.media || []), sqlInt(it.version, 1), sqlInt(it.rev, 1),
        sqlStr(it.status || 'live'), sqlJson(it.consent || {}), sqlInt(it.stats?.imports, 0),
        sqlJson(it.importers || []), sqlJson(it.reports || []), sqlJson(it.mod),
        sqlInt(it.createdAt, Date.now()), sqlInt(it.updatedAt, Date.now()),
      ].join(',')});`,
    );
    expected.shared_items++;
  }
  for (const b of Array.isArray(sharedBlock) ? sharedBlock : []) {
    if (!b?.hash) continue;
    statements.push(
      `INSERT OR REPLACE INTO shared_blocklist (hash, at, why) VALUES (${sqlStr(b.hash)}, ${sqlInt(b.at, Date.now())}, ${sqlStr(b.why || '')});`,
    );
    expected.shared_blocklist++;
  }
  const sharedMediaDir = path.join(sourceDir, 'shared/media');
  if (fs.existsSync(sharedMediaDir)) {
    for (const fname of fs.readdirSync(sharedMediaDir)) {
      const m = /^([a-f0-9]{64})\.([a-z0-9]+)$/i.exec(fname);
      if (!m) continue;
      const hash = m[1].toLowerCase();
      const ext = m[2].toLowerCase();
      const mime = EXT_MIME[ext];
      if (!mime) continue;
      const fullPath = path.join(sharedMediaDir, fname);
      const stat = fs.statSync(fullPath);
      if (stat.size > MEDIA_MAX_BYTES) {
        warnings.push(`Skipped oversized shared media ${fname} (> 50 MiB Supabase cap).`);
        continue;
      }
      const kvKey = `shared:${hash}`;
      const sql = `INSERT OR REPLACE INTO shared_media (hash, ext, mime, size, kv_key, provider, created_at) VALUES (${[
        sqlStr(hash), sqlStr(ext), sqlStr(mime), stat.size, sqlStr(kvKey), sqlStr('supabase'), Math.trunc(stat.mtimeMs || Date.now()),
      ].join(',')});`;
      mediaQueue.push({ kind: 'shared', hash, ext, mime, size: stat.size, kvKey, filePath: fullPath, sql });
      expected.shared_media++;
    }
  }

  // 8. Integrations (`integrations/u-<uid>.json` + `integrations/outbox.json`)
  const intDir = path.join(sourceDir, 'integrations');
  if (fs.existsSync(intDir)) {
    for (const file of fs.readdirSync(intDir)) {
      const m = /^u-(.+)\.json$/.exec(file);
      if (!m) continue;
      const uid = m[1];
      if (!validUids.has(uid)) continue;
      const list = readJsonIfExists(path.join(intDir, file)) || [];
      for (const conn of Array.isArray(list) ? list : []) {
        if (!conn?.id) continue;
        statements.push(
          `INSERT OR REPLACE INTO integrations (id, user_id, provider, label, events_json, paused, secrets_json, info_json, status, failures, last_ok, last_error_json, log_json, created_at, updated_at) VALUES (${[
            sqlStr(conn.id), sqlStr(uid), sqlStr(conn.provider || 'webhook'), sqlStr(conn.label || ''),
            sqlJson(conn.events || []), conn.paused ? 1 : 0, sqlJson(conn.secrets || {}), sqlJson(conn.info || {}),
            sqlStr(conn.status || 'ok'), sqlInt(conn.failures, 0), sqlNullInt(conn.lastOk),
            sqlJson(conn.lastError), sqlJson(conn.log || []), sqlInt(conn.created, Date.now()), sqlInt(conn.updated, Date.now()),
          ].join(',')});`,
        );
        expected.integrations++;
      }
    }
    const outbox = readJsonIfExists(path.join(intDir, 'outbox.json')) || {};
    for (const j of Array.isArray(outbox.jobs) ? outbox.jobs : []) {
      if (!j?.id || !validUids.has(j.uid)) continue;
      statements.push(
        `INSERT OR REPLACE INTO integration_outbox (id, job_key, user_id, conn_id, provider, ev, payload_json, attempts, status, msg, created_at, next_at, failed_at) VALUES (${[
          sqlStr(j.id), sqlStr(j.key || j.id), sqlStr(j.uid), sqlStr(j.connId || ''),
          sqlStr(j.provider || 'webhook'), sqlStr(j.ev || 'workout.finished'), sqlJson(j.payload || {}),
          sqlInt(j.attempts, 0), sqlStr(j.status || 'queued'), sqlStr(j.msg || null),
          sqlInt(j.created, Date.now()), sqlInt(j.nextAt, Date.now()), sqlNullInt(j.failedAt),
        ].join(',')});`,
      );
      expected.integration_outbox++;
    }
  }

  // 9. Coach config (`coach.json`)
  if (coach && typeof coach === 'object') {
    statements.push(
      `INSERT OR REPLACE INTO coach_config (id, config_json, updated_at) VALUES (1, ${sqlJson(coach)}, ${Date.now()});`,
    );
  }

  // 10. VAPID keys (`vapid.json`) -> `app_config`
  if (vapid?.publicKey && vapid?.privateKey) {
    const now = Date.now();
    statements.push(`INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES ('vapid_public', ${sqlStr(vapid.publicKey)}, ${now});`);
    statements.push(`INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES ('vapid_private', ${sqlStr(vapid.privateKey)}, ${now});`);
  }

  const secretPath = path.join(sourceDir, 'secret');
  if (fs.existsSync(secretPath)) {
    if (includeSecret) {
      const sec = fs.readFileSync(secretPath, 'utf8').trim();
      if (sec) statements.push(`INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES ('server_secret', ${sqlStr(sec)}, ${Date.now()});`);
    } else {
      warnings.push('Found source secret file; omitted from SQL for safety. Set it via: npx wrangler secret put SERVER_SECRET --env= -c cloudflare/wrangler.jsonc');
    }
  }

  // 11. Audit log (`audit.log`)
  const auditFile = path.join(sourceDir, 'audit.log');
  if (includeAudit && fs.existsSync(auditFile)) {
    const lines = fs.readFileSync(auditFile, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        statements.push(
          `INSERT INTO audit_log (ts, ev, ok, uid, name, tgt, tname, msg, act, ip) VALUES (${[
            sqlInt(Date.parse(e.t) || e.ts || Date.now()), sqlStr(e.ev || 'event'), e.ok === false ? 0 : 1,
            sqlStr(e.uid || null), sqlStr(e.name || null), sqlStr(e.tgt || null), sqlStr(e.tname || null),
            sqlStr(e.msg || null), sqlStr(e.act || null), sqlStr(e.ip || null),
          ].join(',')});`,
        );
        expected.audit_log++;
      } catch {
        warnings.push('Skipped malformed line in audit.log');
      }
    }
  }

  return { statements, mediaQueue, expected, domainSummary, warnings };
}

function queryD1Json(dbName, envName, sql, isRemote) {
  const target = isRemote ? '--remote' : '--local';
  const out = d1Exec(dbName, envName, [target, '--command', sql, '--json']);
  return JSON.parse(out)?.[0]?.results || [];
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.source) {
    console.error('Usage: node scripts/cloudflare/migrate-data.mjs --source <DATA_DIR> [--local|--remote] [--dry-run] [--backup-dir <dir>]');
    process.exit(1);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = opts.backupDir || path.join(os.tmpdir(), `opengym-backup-${stamp}`);
  console.log(`[1/4] Creating non-destructive backup copy: ${opts.source} -> ${backupDir}`);
  backupSourceDir(opts.source, backupDir);

  console.log('[2/4] Transforming records and checking constraints...');
  const plan = buildMigrationPlan(backupDir, {
    includeAudit: opts.includeAudit,
    includeSecret: opts.includeSecret,
  });
  for (const w of plan.warnings) console.warn(`WARN: ${w}`);
  console.log('Expected migration counts:', JSON.stringify(plan.expected));

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengym-d1-mig-'));
  const MAX_BATCH_BYTES = 250 * 1024;
  const MAX_BATCH_STMTS = 150;
  const sqlFiles = [];
  let cur = [];
  let curBytes = 0;
  const flushBatch = () => {
    if (!cur.length) return;
    const f = path.join(workDir, `mig_${String(sqlFiles.length + 1).padStart(3, '0')}.sql`);
    fs.writeFileSync(f, cur.join('\n') + '\n', 'utf8');
    sqlFiles.push(f);
    cur = [];
    curBytes = 0;
  };
  for (const stmt of plan.statements) {
    if (cur.length >= MAX_BATCH_STMTS || (cur.length > 0 && curBytes + stmt.length > MAX_BATCH_BYTES)) {
      flushBatch();
    }
    cur.push(stmt);
    curBytes += stmt.length + 1;
  }
  flushBatch();

  if (opts.dryRun) {
    console.log(`[DRY-RUN] Generated ${sqlFiles.length} SQL file(s) in ${workDir} and ${plan.mediaQueue.length} KV upload(s). No remote/local changes made.`);
    return;
  }

  const target = opts.remote ? '--remote' : '--local';
  console.log(`[3/4] Importing ${sqlFiles.length} SQL batch(es) into ${opts.dbName} (${target})...`);
  for (let i = 0; i < sqlFiles.length; i++) {
    d1Exec(opts.dbName, opts.envName, [target, '--file', sqlFiles[i], '--yes']);
  }

  const sb = supabaseConfig(opts);
  const canUploadSupabase = !!(sb.url && sb.key);
  if (opts.remote && plan.mediaQueue.length > 0 && !canUploadSupabase) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is required when migrating media remotely (--remote).');
  }

  console.log(`[3b/4] Uploading ${plan.mediaQueue.length} app media object(s) (${canUploadSupabase ? `Supabase ${sb.bucket}` : 'local metadata-only, no SUPABASE_SERVICE_ROLE_KEY'}) with orphan rollback...`);
  for (const m of plan.mediaQueue) {
    if (canUploadSupabase) {
      await supabasePutFile(sb, m.kvKey, m.filePath, { mime: m.mime, ext: m.ext, size: m.size });
    }
    try {
      const mSqlFile = path.join(workDir, `media_${m.hash.slice(0, 12)}.sql`);
      fs.writeFileSync(mSqlFile, m.sql + '\n', 'utf8');
      d1Exec(opts.dbName, opts.envName, [target, '--file', mSqlFile, '--yes']);
    } catch (err) {
      if (canUploadSupabase) {
        console.error(`D1 metadata write failed for ${m.kvKey}; rolling back Supabase object...`);
        try { await supabaseDeleteKey(sb, m.kvKey); } catch { /* best-effort rollback */ }
      }
      throw err;
    }
  }

  console.log('[4/4] Verifying destination D1 counts, foreign keys, and storage objects...');
  const fkRows = queryD1Json(opts.dbName, opts.envName, 'PRAGMA foreign_key_check;', opts.remote);
  if (fkRows.length > 0) {
    console.error('Foreign key violations detected:', fkRows);
    process.exit(1);
  }

  const tableNames = Object.keys(plan.expected);
  const countSql = `SELECT ${tableNames.map((t) => `(SELECT COUNT(*) FROM ${t}) AS ${t}`).join(', ')};`;
  const countRows = queryD1Json(opts.dbName, opts.envName, countSql, opts.remote);
  const counts = countRows?.[0] || {};
  let mismatches = 0;
  for (const [table, exp] of Object.entries(plan.expected)) {
    const actual = Number(counts[table] ?? 0);
    const ok = actual >= exp;
    if (!ok) mismatches++;
    console.log(`  ${table}: actual=${actual}, expected>=${exp} ${ok ? 'OK' : 'MISMATCH'}`);
  }

  const mediaCheckList = canUploadSupabase ? plan.mediaQueue.slice(0, opts.verifyKvSample) : [];
  let mediaMissing = 0;
  for (const m of mediaCheckList) {
    if (!(await supabaseObjectExists(sb, m.kvKey))) {
      mediaMissing++;
      console.error(`  Supabase object missing: ${m.kvKey}`);
    }
  }
  console.log(`Verified ${mediaCheckList.length}/${plan.mediaQueue.length} Supabase objects (missing: ${mediaMissing}${canUploadSupabase ? '' : ', skipped remote check in local CI without SUPABASE_SERVICE_ROLE_KEY'}).`);

  const reconciliation = {
    completedAt: new Date().toISOString(),
    target: { dbName: opts.dbName, env: opts.envName || 'production', remote: opts.remote, storage: canUploadSupabase ? 'supabase' : 'local-metadata-only' },
    domainSummary: plan.domainSummary,
    expectedCounts: plan.expected,
    actualCounts: counts,
    foreignKeyViolations: fkRows.length,
    mediaChecked: mediaCheckList.length,
    mediaMissing,
    kvMissing: mediaMissing,
    warningsCount: plan.warnings.length,
  };
  fs.writeFileSync(path.join(backupDir, 'reconciliation-report.json'), JSON.stringify(reconciliation, null, 2) + '\n', 'utf8');

  fs.rmSync(workDir, { recursive: true, force: true });
  if (mismatches > 0 || mediaMissing > 0) {
    console.error(`Migration verification failed: mismatches=${mismatches}, mediaMissing=${mediaMissing}`);
    process.exit(1);
  }
  console.log(`Migration complete and verified. Backup + reconciliation report retained at: ${backupDir}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
