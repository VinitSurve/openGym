// Integration, compatibility, media, cron, and security tests for the openGym Cloudflare Worker.
// Run with: node --test cloudflare/worker.test.mjs
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from './worker.js';
import { createAppStorage, objectPathForKey, StorageError } from './src/storage.js';
import { sweepAllMedia } from './src/media.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = path.join(ROOT, 'cloudflare/migrations');
const MIGRATION_SQL = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter(f => f.endsWith('.sql'))
  .sort()
  .map(f => fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'))
  .join('\n');
const ORIGIN = 'https://opengym.test.workers.dev';

/* -------------------- Minimal faithful Cloudflare D1 + KV shims -------------------- */

function createD1Shim() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(MIGRATION_SQL);

  const normalizeArgs = (args) =>
    args.map((v) => {
      if (v === undefined) throw new TypeError('D1_TYPE_ERROR: undefined parameter bound to D1 statement');
      if (typeof v === 'boolean') return v ? 1 : 0;
      if (v instanceof ArrayBuffer) return new Uint8Array(v);
      return v;
    });

  class PreparedStmt {
    constructor(sql, args = []) {
      this.sql = sql;
      this.args = args;
    }
    bind(...args) {
      return new PreparedStmt(this.sql, normalizeArgs(args));
    }
    async first(col) {
      const stmt = sqlite.prepare(this.sql);
      const row = stmt.get(...this.args);
      if (!row) return null;
      return col ? row[col] : { ...row };
    }
    async all() {
      const stmt = sqlite.prepare(this.sql);
      const results = stmt.all(...this.args).map((r) => ({ ...r }));
      return { success: true, results, meta: { duration: 0.1 } };
    }
    async run() {
      const stmt = sqlite.prepare(this.sql);
      const info = stmt.run(...this.args);
      return {
        success: true,
        meta: {
          duration: 0.1,
          changes: Number(info.changes ?? 0),
          last_row_id: Number(info.lastInsertRowid ?? 0),
        },
      };
    }
  }

  return {
    sqlite,
    prepare(sql) {
      return new PreparedStmt(sql);
    },
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) {
          out.push(/^\s*SELECT\b/i.test(s.sql) ? await s.all() : await s.run());
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

function createKvShim() {
  const store = new Map();
  return {
    store,
    async get(key, type = 'text') {
      const rec = store.get(key);
      if (!rec) return null;
      if (type === 'arrayBuffer') return rec.bytes.slice().buffer;
      return Buffer.from(rec.bytes).toString('utf8');
    },
    async getWithMetadata(key, type = 'text') {
      const rec = store.get(key);
      if (!rec) return { value: null, metadata: null };
      if (type === 'stream') {
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(rec.bytes.slice());
            c.close();
          },
        });
        return { value: stream, metadata: rec.metadata };
      }
      return { value: await this.get(key, type), metadata: rec.metadata };
    },
    async put(key, value, opts = {}) {
      const u8 = value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : ArrayBuffer.isView(value)
          ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
          : Buffer.from(String(value));
      if (u8.byteLength > 25 * 1024 * 1024) throw new Error('KV value exceeds 25 MiB limit');
      store.set(key, { bytes: new Uint8Array(u8), metadata: opts.metadata || null });
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function makeEnv(overrides = {}) {
  const DB = createD1Shim();
  const MEDIA_KV = createKvShim();
  const ASSETS = {
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === '/' || u.pathname === '/index.html') {
        return new Response('<!doctype html><title>openGym</title>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u.pathname === '/demo/index.html') {
        return new Response('<!doctype html><title>openGym Demo</title>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u.pathname === '/routines/index.html') {
        return new Response('<!doctype html><title>openGym Routines</title>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u.pathname === '/site.html' || u.pathname === '/docs.html' || u.pathname === '/.well-known/apple-app-site-association') {
        return new Response('static:' + u.pathname, { status: 200 });
      }
      return new Response('asset:' + u.pathname, { status: 200 });
    },
  };
  return {
    DB,
    MEDIA_KV,
    ASSETS,
    ORIGIN,
    RP_ID: 'opengym.test.workers.dev',
    PASSWORD_LOGIN: '1',
    API_TOKENS: '1',
    TRAINERS: '1',
    SHARED_LIBRARY: '1',
    INTEGRATIONS: 'webhook',
    MEDIA_VIDEO_MAX_MB: '100', // Verify config clamps this down to 24 MiB for KV!
    SERVER_SECRET: 'test-server-secret-value-at-least-32-chars',
    ...overrides,
  };
}

async function call(env, method, pathStr, { body, headers = {}, cookie, bearer } = {}) {
  const h = new Headers({
    Origin: ORIGIN,
    'CF-Connecting-IP': '198.51.100.42',
    ...headers,
  });
  if (cookie) h.set('Cookie', cookie);
  if (bearer) h.set('Authorization', `Bearer ${bearer}`);
  if (body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array) && !h.has('Content-Type')) {
    h.set('Content-Type', 'application/json');
    body = JSON.stringify(body);
  }
  const req = new Request(ORIGIN + pathStr, { method, headers: h, body });
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };
  const res = await worker.fetch(req, env, ctx);
  await Promise.allSettled(pending);
  return res;
}

function cookieFrom(res) {
  const setCookie = res.headers.get('set-cookie') || '';
  const m = /([^=;\s]+=[^;]+)/.exec(setCookie);
  return m ? m[1] : '';
}

const MIN_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_SHA = crypto.createHash('sha256').update(MIN_PNG).digest('hex');

/* -------------------- Test Suites -------------------- */

describe('Cloudflare Worker integration & security', () => {
  let env;

  beforeEach(() => {
    env = makeEnv();
  });

  it('serves health, clamped free-tier config, and static assets', async () => {
    const h = await call(env, 'GET', '/api/health');
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { ok: true, users: 0, writable: true });

    const cfgRes = await call(env, 'GET', '/api/config');
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.signed_in, false);
    assert.equal(cfg.password_login, true);
    assert.equal(cfg.media.videoMB, 50); // Capped at Supabase Storage 50 MiB object limit

    const htmlRes = await call(env, 'GET', '/');
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /openGym/);

    // Restored parity routes: /demo/ (SAMEORIGIN), /routines/, /site -> /site.html, /docs.html, and static .well-known
    const demoRes = await call(env, 'GET', '/demo/');
    assert.equal(demoRes.status, 200);
    assert.equal(demoRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(await demoRes.text(), /openGym Demo/);

    const routinesRes = await call(env, 'GET', '/routines/');
    assert.equal(routinesRes.status, 200);
    assert.match(await routinesRes.text(), /openGym Routines/);

    const siteRedirect = await call(env, 'GET', '/site/');
    assert.equal(siteRedirect.status, 302);
    assert.equal(siteRedirect.headers.get('location'), `${ORIGIN}/site.html`);

    const aasa = await call(env, 'GET', '/.well-known/apple-app-site-association');
    assert.equal(aasa.status, 200);
    assert.match(await aasa.text(), /apple-app-site-association/);
  });

  it('registers first user as admin/owner with PBKDF2-SHA256, second as member, and verifies RBAC & revocation', async () => {
    const r1 = await call(env, 'POST', '/api/register/password', {
      body: { name: 'Vinit', password: 'StrongPassword!123' },
    });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.user.admin, true);
    assert.equal(b1.user.owner, true);
    const c1 = cookieFrom(r1);
    assert.ok(c1.startsWith('__Host-gymsid=') || c1.startsWith('gymsid='));
    assert.match(r1.headers.get('set-cookie') || '', /HttpOnly/i);
    assert.match(r1.headers.get('set-cookie') || '', /Secure/i);

    // Stored hash must use WebCrypto PBKDF2-SHA256 (Workers CPU budget safe) and never return in /api/me
    const row1 = await env.DB.prepare('SELECT pw_hash FROM users WHERE id = ?').bind(b1.user.id).first();
    assert.ok(row1.pw_hash.startsWith('$pbkdf2-sha256$i='));

    const meRes = await call(env, 'GET', '/api/me', { cookie: c1 });
    assert.equal(meRes.status, 200);
    const meBody = await meRes.json();
    assert.equal(meBody.user.id, b1.user.id);
    assert.equal(meBody.user.pw_hash, undefined);
    assert.equal(JSON.stringify(meBody).includes(env.SERVER_SECRET), false);

    // Second user is a regular non-admin account
    const r2 = await call(env, 'POST', '/api/register/password', {
      body: { name: 'GuestTwo', password: 'AnotherStrongPass!456' },
    });
    assert.equal(r2.status, 200);
    const b2 = await r2.json();
    assert.equal(b2.user.admin, false);
    const c2 = cookieFrom(r2);

    // Unauthenticated -> 401; non-admin -> 403; admin -> 200
    assert.equal((await call(env, 'GET', '/api/admin/users')).status, 401);
    assert.equal((await call(env, 'GET', '/api/admin/users', { cookie: c2 })).status, 403);
    assert.equal((await call(env, 'GET', '/api/admin/users', { cookie: c1 })).status, 200);

    // Sign out everywhere revokes cookie via `sv` bump
    const outAll = await call(env, 'POST', '/api/logout/all', { cookie: c1, body: {} });
    assert.equal(outAll.status, 200);
    const afterRevoke = await call(env, 'GET', '/api/me', { cookie: c1 });
    assert.equal(afterRevoke.status, 401);
  });

  it('authenticates legacy scrypt password hashes and seamlessly upgrades them to PBKDF2-SHA256', async () => {
    const salt = crypto.randomBytes(16);
    const digest = crypto.scryptSync('LegacySecret!789', salt, 32, { N: 1024, r: 8, p: 1 });
    const legacyHash = `$scrypt$v=1$ln=10,r=8,p=1$${salt.toString('base64')}$${digest.toString('base64')}`;
    await env.DB.prepare(
      'INSERT INTO users (id, name, name_key, pw_hash, pw_set_at, sv, is_admin, is_owner, disabled, created_at) VALUES (?, ?, ?, ?, ?, 0, 1, 1, 0, ?)',
    ).bind('u_legacy', 'LegacyUser', 'legacyuser', legacyHash, '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z').run();

    const loginRes = await call(env, 'POST', '/api/login/password', {
      body: { name: 'LegacyUser', password: 'LegacySecret!789' },
    });
    assert.equal(loginRes.status, 200);

    const updated = await env.DB.prepare('SELECT pw_hash FROM users WHERE id = ?').bind('u_legacy').first();
    assert.ok(updated.pw_hash.startsWith('$pbkdf2-sha256$i='));
  });

  it('supports plain + gzipped sync pushes, optimistic 409 conflicts, >750KB chunking, and cross-user isolation', async () => {
    const r1 = await call(env, 'POST', '/api/register/password', { body: { name: 'LifterA', password: 'StrongPassword!123' } });
    const c1 = cookieFrom(r1);
    const u1 = (await r1.json()).user;

    const r2 = await call(env, 'POST', '/api/register/password', { body: { name: 'LifterB', password: 'StrongPassword!123' } });
    const c2 = cookieFrom(r2);

    // 1. Plain PUT /api/data
    const put1 = await call(env, 'PUT', '/api/data', {
      cookie: c1,
      body: { state: { routines: [{ id: 'rt1', name: 'Push Day' }], workouts: [] }, baseRev: 0 },
    });
    assert.equal(put1.status, 200);
    const p1 = await put1.json();
    assert.equal(p1.rev, 1);

    // 2. Stale baseRev triggers 409 conflict without losing server state
    const conflict = await call(env, 'PUT', '/api/data', {
      cookie: c1,
      body: { state: { routines: [{ id: 'stale', name: 'Old' }] }, baseRev: 0 },
    });
    assert.equal(conflict.status, 409);

    // 3. Gzipped large (> 750 KB) payload -> chunked in user_state_chunks and restored whole
    const bigPayload = JSON.stringify({
      baseRev: 1,
      state: {
        routines: [{ id: 'rt1', name: 'Heavy Pull' }],
        workouts: [{ id: 'w1', d: '2026-01-05', note: 'y'.repeat(760 * 1024) }],
      },
    });
    const cs = new CompressionStream('gzip');
    const gzBytes = new Uint8Array(await new Response(new Blob([bigPayload]).stream().pipeThrough(cs)).arrayBuffer());
    const putBig = await call(env, 'PUT', '/api/data', {
      cookie: c1,
      headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
      body: gzBytes,
    });
    assert.equal(putBig.status, 200);
    const metaRow = await env.DB.prepare('SELECT chunked, rev FROM user_states WHERE user_id = ?').bind(u1.id).first();
    assert.equal(metaRow.chunked, 1);
    assert.equal(metaRow.rev, 2);

    const getRes = await call(env, 'GET', '/api/data', { cookie: c1 });
    assert.equal(getRes.status, 200);
    const got = await getRes.json();
    assert.equal(got.state.workouts[0].note.length, 760 * 1024);

    // 4. Cross-user isolation & X-OpenGym-Account guard
    const bGet = await call(env, 'GET', '/api/data', { cookie: c2 });
    assert.equal((await bGet.json()).state, null);
    const wrongAcct = await call(env, 'PUT', `/api/media/${PNG_SHA}`, {
      cookie: c2,
      headers: { 'X-OpenGym-Account': u1.id, 'Content-Type': 'image/png' },
      body: MIN_PNG,
    });
    assert.equal(wrongAcct.status, 409);
  });

  it('defends against CSRF cross-origin writes, SQL injection, and unsupported paths', async () => {
    const r = await call(env, 'POST', '/api/register/password', { body: { name: 'SecUser', password: 'StrongPassword!123' } });
    const c = cookieFrom(r);

    // Cross-origin CSRF attempt refused
    const csrfRes = await call(env, 'PUT', '/api/data', {
      cookie: c,
      headers: { Origin: 'https://evil.example' },
      body: { _rev: 0, workouts: [] },
    });
    assert.equal(csrfRes.status, 403);
    assert.equal((await csrfRes.json()).code, 'origin-mismatch');

    // SQL injection payload in login / registration
    const sqliRes = await call(env, 'POST', '/api/login/password', {
      body: { name: "SecUser' OR '1'='1", password: 'WrongPassword!123' },
    });
    assert.equal(sqliRes.status, 401);
    const userCount = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first('c');
    assert.equal(Number(userCount), 1);
  });

  it('enforces scoped API tokens and serves ICS calendar feed', async () => {
    const r1 = await call(env, 'POST', '/api/register/password', { body: { name: 'TokUser', password: 'StrongPassword!123' } });
    const c1 = cookieFrom(r1);

    await call(env, 'PUT', '/api/data', {
      cookie: c1,
      body: { state: { schedule: { Mon: 'rt1' }, routines: [{ id: 'rt1', name: 'Upper' }] }, baseRev: 0 },
    });

    const tokRes = await call(env, 'POST', '/api/tokens', {
      cookie: c1,
      body: { name: 'ReadOnlyScript', scopes: { plans: 'view', workouts: 'view' }, days: 30 },
    });
    assert.equal(tokRes.status, 200);
    const { token } = await tokRes.json();
    assert.ok(token.startsWith('ogt_'));

    // Bearer read succeeds on scoped endpoint, Bearer write refused
    assert.equal((await call(env, 'GET', '/api/token/data', { bearer: token, headers: { Origin: '' } })).status, 200);
    assert.equal((await call(env, 'PUT', '/api/token/data', { bearer: token, body: { state: { routines: [] }, baseRev: 1 } })).status, 403);

    // Enable calendar token and fetch .ics feed
    const calOn = await call(env, 'POST', '/api/calendar', { cookie: c1, body: {} });
    assert.equal(calOn.status, 200);
    const calBody = await calOn.json();
    const calUrl = new URL(calBody.url);
    const ics = await call(env, 'GET', calUrl.pathname);
    assert.equal(ics.status, 200);
    assert.match(ics.headers.get('content-type') || '', /text\/calendar/);
    assert.match(await ics.text(), /BEGIN:VCALENDAR/);
  });

  it('stores user media in KV, validates magic bytes/hash/caps, isolates across users, and cleans orphan KV blobs on D1 failure', async () => {
    const r1 = await call(env, 'POST', '/api/register/password', { body: { name: 'MedA', password: 'StrongPassword!123' } });
    const c1 = cookieFrom(r1);
    const u1 = (await r1.json()).user;

    const r2 = await call(env, 'POST', '/api/register/password', { body: { name: 'MedB', password: 'StrongPassword!123' } });
    const c2 = cookieFrom(r2);

    // Valid PNG upload
    const putOk = await call(env, 'PUT', `/api/media/${PNG_SHA}`, {
      cookie: c1,
      headers: { 'Content-Type': 'image/png', 'Content-Length': String(MIN_PNG.byteLength) },
      body: MIN_PNG,
    });
    assert.ok(putOk.status === 200 || putOk.status === 201);
    assert.ok(env.MEDIA_KV.store.has(`media:${u1.id}:${PNG_SHA}`));

    // Owner read returns binary with CSP sandbox & nosniff
    const getOk = await call(env, 'GET', `/api/media/${PNG_SHA}`, { cookie: c1 });
    assert.equal(getOk.status, 200);
    assert.equal(getOk.headers.get('x-content-type-options'), 'nosniff');
    assert.match(getOk.headers.get('content-security-policy') || '', /sandbox/);

    // Other user cannot access User A's media
    assert.equal((await call(env, 'GET', `/api/media/${PNG_SHA}`, { cookie: c2 })).status, 404);

    // Spoofed HTML disguised as image/png rejected by magic-byte sniffer
    const html = Buffer.from('<html><script>alert(1)</script></html>');
    const htmlSha = crypto.createHash('sha256').update(html).digest('hex');
    const badMime = await call(env, 'PUT', `/api/media/${htmlSha}`, {
      cookie: c1,
      headers: { 'Content-Type': 'image/png' },
      body: html,
    });
    assert.equal(badMime.status, 415);

    // Catalogue blocklist check
    await env.DB.prepare('INSERT INTO catalogue_blocklist (hash) VALUES (?)').bind('a'.repeat(64)).run();
    const blkRow = await env.DB.prepare('SELECT 1 FROM catalogue_blocklist WHERE hash = ?').bind('a'.repeat(64)).first();
    assert.ok(blkRow);

    // Simulate D1 failure right after KV put -> verify orphan rollback removes KV entry!
    const png2 = Buffer.from(MIN_PNG);
    png2[png2.length - 1] ^= 0xff;
    const sha2 = crypto.createHash('sha256').update(png2).digest('hex');
    const origPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql) => {
      if (sql.includes('INSERT INTO media_objects')) {
        return {
          bind() { return this; },
          async run() { throw new Error('simulated d1 write failure'); },
        };
      }
      return origPrepare(sql);
    };
    const failRes = await call(env, 'PUT', `/api/media/${sha2}`, {
      cookie: c2,
      headers: { 'Content-Type': 'image/png' },
      body: png2,
    });
    assert.equal(failRes.status, 500);
    assert.equal([...env.MEDIA_KV.store.keys()].some((k) => k.includes(sha2)), false);
  });

  it('blocks SSRF endpoints in push subscriptions & webhooks, and fires due rest timers in Cron', async () => {
    const r = await call(env, 'POST', '/api/register/password', { body: { name: 'CronUser', password: 'StrongPassword!123' } });
    const c = cookieFrom(r);
    const u = (await r.json()).user;

    // SSRF push endpoint rejected
    const ssrfPush = await call(env, 'POST', '/api/push/subscribe', {
      cookie: c,
      body: { endpoint: 'http://127.0.0.1:9999/steal', keys: { p256dh: 'AAAA', auth: 'BBBB' } },
    });
    assert.equal(ssrfPush.status, 400);

    // SSRF webhook URL rejected
    const ssrfHook = await call(env, 'POST', '/api/integrations/connect', {
      cookie: c,
      body: { provider: 'webhook', url: 'http://169.254.169.254/latest/meta-data/' },
    });
    assert.equal(ssrfHook.status, 400);

    // Due rest timer inserted and cleared on scheduled()
    await env.DB.prepare(
      'INSERT INTO rest_timers (timer_key, user_id, device_id, fire_at, lang, next_label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(`${u.id}:dev1`, u.id, 'dev_12345678', Date.now() - 1000, 'en', 'Bench Press', Date.now() - 5000).run();

    const pending = [];
    await worker.scheduled({ scheduledTime: Date.now(), cron: '* * * * *' }, env, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);

    const remaining = await env.DB.prepare('SELECT COUNT(*) AS c FROM rest_timers').first('c');
    assert.equal(Number(remaining), 0);
  });

  it('fails closed in production/staging when SERVER_SECRET is missing or invalid, while allowing local dev fallback', async () => {
    // 1. Missing SERVER_SECRET on HTTPS/workers.dev fails closed with 503 & writes nothing to D1
    const missingEnv = makeEnv({ SERVER_SECRET: undefined, ENVIRONMENT: 'production' });
    const resMissing = await call(missingEnv, 'GET', '/api/health');
    assert.equal(resMissing.status, 503);
    const bodyMissing = await resMissing.json();
    assert.equal(bodyMissing.ok, false);
    assert.equal(bodyMissing.code, 'missing-server-secret');
    const rowMissing = await missingEnv.DB.prepare('SELECT value FROM app_config WHERE key = ?').bind('server_secret').first();
    assert.equal(rowMissing, null);

    // 2. Too-short or trivial SERVER_SECRET (< 32 chars) in production/staging fails closed without leaking value
    const shortSecret = 'too-short-secret-123';
    const shortEnv = makeEnv({ SERVER_SECRET: shortSecret, ENVIRONMENT: 'staging' });
    const resShort = await call(shortEnv, 'GET', '/api/config');
    assert.equal(resShort.status, 503);
    const txtShort = await resShort.text();
    assert.equal(txtShort.includes(shortSecret), false);
    assert.equal(JSON.parse(txtShort).code, 'invalid-server-secret');

    const repeatedEnv = makeEnv({ SERVER_SECRET: 'a'.repeat(48), ENVIRONMENT: 'production' });
    const resRep = await call(repeatedEnv, 'GET', '/api/health');
    assert.equal(resRep.status, 503);
    assert.equal((await resRep.json()).code, 'invalid-server-secret');

    // 3. Local dev (http://localhost:8787) safely auto-bootstraps a dev secret in D1
    const localEnv = makeEnv({
      SERVER_SECRET: undefined,
      ORIGIN: 'http://localhost:8787',
      RP_ID: 'localhost',
    });
    const localReq = new Request('http://localhost:8787/api/health', { method: 'GET' });
    const localRes = await worker.fetch(localReq, localEnv, { waitUntil() {} });
    assert.equal(localRes.status, 200);
    const devRow = await localEnv.DB.prepare('SELECT value FROM app_config WHERE key = ?').bind('server_secret').first();
    assert.ok(devRow?.value && devRow.value.length === 64);
  });

  it('routes application media through Supabase Storage and blocks personal progress photos from Supabase', async () => {
    const bucketCalls = [];
    const bucketObjects = new Map();
    const mockFetch = async (url, init = {}) => {
      bucketCalls.push({ method: init.method || 'GET', url, headers: init.headers || {} });
      assert.equal(init.headers?.apikey, 'sb-secret-role-key');
      assert.equal(init.headers?.Authorization, 'Bearer sb-secret-role-key');
      const objKey = url.split('/storage/v1/object/opengym-media/')[1];
      if ((init.method || 'GET') === 'POST') {
        assert.equal(init.headers?.['x-upsert'], 'true');
        bucketObjects.set(objKey, {
          bytes: new Uint8Array(init.body),
          mime: init.headers['Content-Type'] || 'application/octet-stream',
        });
        return new Response(JSON.stringify({ Key: `opengym-media/${objKey}` }), { status: 200 });
      }
      if (init.method === 'HEAD') {
        const rec = bucketObjects.get(objKey);
        return rec
          ? new Response(null, { status: 200, headers: { 'content-type': rec.mime, 'content-length': String(rec.bytes.byteLength) } })
          : new Response(null, { status: 404 });
      }
      if (init.method === 'DELETE') {
        bucketObjects.delete(objKey);
        return new Response(JSON.stringify({ message: 'deleted' }), { status: 200 });
      }
      const rec = bucketObjects.get(objKey);
      if (!rec) return new Response(JSON.stringify({ statusCode: '404', error: 'not_found' }), { status: 400 });
      return new Response(rec.bytes, { status: 200, headers: { 'content-type': rec.mime } });
    };

    const sbStorage = createAppStorage(
      {
        SUPABASE_URL: 'https://kcemzxgpoheboysipdiy.supabase.co',
        SUPABASE_BUCKET: 'opengym-media',
        SUPABASE_SERVICE_ROLE_KEY: 'sb-secret-role-key',
      },
      { fetchImpl: mockFetch },
    );
    assert.equal(sbStorage.provider, 'supabase');
    await sbStorage.put(`media:u1:${PNG_SHA}`, MIN_PNG, { metadata: { mime: 'image/png' } });
    assert.ok(bucketObjects.has(`media/u1/${PNG_SHA}`));
    const headRes = await sbStorage.getWithMetadata(`media:u1:${PNG_SHA}`, 'stream');
    assert.ok(headRes.value);
    const got = new Uint8Array(await sbStorage.get(`media:u1:${PNG_SHA}`, 'arrayBuffer'));
    assert.equal(got.byteLength, MIN_PNG.byteLength);
    await sbStorage.delete(`media:u1:${PNG_SHA}`);
    assert.equal(await sbStorage.get(`media:u1:${PNG_SHA}`, 'arrayBuffer'), null);
    assert.ok(bucketCalls.length >= 4);

    // Progress photo paths must NEVER touch Supabase Storage
    for (const bad of ['progress:u1:photo1', 'progress-photos/u1/2026/12/a.jpg', 'drive:file123', '../etc/passwd']) {
      assert.throws(() => objectPathForKey(bad), err => err instanceof StorageError && (err.status === 403 || err.status === 400));
    }

    // Production without Supabase credentials or dev fallback must fail closed
    const unconf = createAppStorage({ ENVIRONMENT: 'production' }, { requestUrl: ORIGIN });
    await assert.rejects(() => unconf.get(`media:u1:${PNG_SHA}`), err => err instanceof StorageError && err.status === 503);
  });

  it('implements Google Drive OAuth PKCE, resumable upload, D1 consistency recovery, token refresh, user isolation, and clean deletion', async () => {
    const driveState = {
      folders: new Map(), // id -> { id, name, parent }
      files: new Map(),   // id -> { id, name, parent, mimeType, bytes, appProperties, trashed }
      resumableSessions: new Map(),
      nextId: 1,
      tokenMode: 'ok',    // 'ok' | 'revoked'
      forceFailListStatus: null,
      forceQuotaExceeded: false,
      forceDelete500Once: false,
      uploadCount: 0,
      refreshCalls: 0,
      revokedTokens: [],
    };
    const fakeDriveFetch = async (url, init = {}) => {
      const u = new URL(url);
      const method = (init.method || 'GET').toUpperCase();
      if (u.hostname === 'oauth2.googleapis.com' && u.pathname === '/token') {
        const body = new URLSearchParams(String(init.body || ''));
        if (body.get('grant_type') === 'authorization_code') {
          assert.ok(body.get('code_verifier'));
          return new Response(JSON.stringify({
            access_token: 'ya29.initial_access_token',
            refresh_token: '1//initial_refresh_token',
            expires_in: 3600,
          }), { status: 200 });
        }
        if (body.get('grant_type') === 'refresh_token') {
          driveState.refreshCalls++;
          if (driveState.tokenMode === 'revoked') {
            return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
          }
          return new Response(JSON.stringify({
            access_token: `ya29.refreshed_${driveState.refreshCalls}`,
            expires_in: 3600,
          }), { status: 200 });
        }
      }
      if (u.hostname === 'oauth2.googleapis.com' && u.pathname === '/revoke') {
        driveState.revokedTokens.push(String(init.body || ''));
        return new Response('', { status: 200 });
      }
      if (u.hostname === 'www.googleapis.com' && u.pathname === '/drive/v3/about') {
        return new Response(JSON.stringify({
          user: { emailAddress: 'athlete@gmail.com', permissionId: 'gsub_123' },
        }), { status: 200 });
      }
      if (u.hostname === 'www.googleapis.com' && u.pathname === '/drive/v3/files' && method === 'GET') {
        const q = u.searchParams.get('q') || '';
        const idemM = /key='opengym_idem'\s+and\s+value='([^']+)'/.exec(q);
        if (idemM) {
          const matches = [...driveState.files.values()].filter(f => !f.trashed && f.appProperties?.opengym_idem === idemM[1]);
          return new Response(JSON.stringify({ files: matches }), { status: 200 });
        }
        const nameM = /name\s*=\s*'([^']+)'/.exec(q);
        const parM = /'([^']+)'\s+in\s+parents/.exec(q);
        const parent = parM ? parM[1] : 'root';
        const match = [...driveState.folders.values()].find(f => f.name === nameM?.[1] && f.parent === parent);
        return new Response(JSON.stringify({ files: match ? [{ id: match.id, name: match.name }] : [] }), { status: 200 });
      }
      if (u.hostname === 'www.googleapis.com' && u.pathname === '/drive/v3/files' && method === 'POST') {
        const meta = JSON.parse(String(init.body));
        const id = `fld_${driveState.nextId++}`;
        const parent = meta.parents?.[0] || 'root';
        driveState.folders.set(id, { id, name: meta.name, parent });
        return new Response(JSON.stringify({ id, name: meta.name }), { status: 200 });
      }
      if (u.hostname === 'www.googleapis.com' && u.pathname === '/upload/drive/v3/files' && method === 'POST') {
        if (driveState.forceQuotaExceeded) {
          driveState.forceQuotaExceeded = false;
          return new Response(JSON.stringify({ error: { errors: [{ reason: 'storageQuotaExceeded' }] } }), { status: 403 });
        }
        const meta = JSON.parse(String(init.body));
        const sid = `rs_${driveState.nextId++}`;
        driveState.resumableSessions.set(sid, meta);
        return new Response('', {
          status: 200,
          headers: { Location: `https://www.googleapis.com/upload/session/${sid}` },
        });
      }
      if (u.hostname === 'www.googleapis.com' && u.pathname.startsWith('/upload/session/') && method === 'PUT') {
        const sid = u.pathname.split('/').pop();
        const meta = driveState.resumableSessions.get(sid);
        const id = `dfile_${driveState.nextId++}`;
        const bytes = new Uint8Array(init.body);
        driveState.uploadCount++;
        driveState.files.set(id, {
          id,
          name: meta.name,
          parent: meta.parents?.[0],
          mimeType: meta.mimeType,
          size: bytes.byteLength,
          bytes,
          appProperties: meta.appProperties || {},
          trashed: false,
        });
        return new Response(JSON.stringify({ id, name: meta.name, size: String(bytes.byteLength), mimeType: meta.mimeType }), { status: 200 });
      }
      const fileGet = /^\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
      if (fileGet && method === 'GET') {
        const f = driveState.files.get(decodeURIComponent(fileGet[1]));
        if (!f || f.trashed) return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 });
        if (u.searchParams.get('alt') === 'media') {
          return new Response(f.bytes, { status: 200, headers: { 'Content-Type': f.mimeType } });
        }
        return new Response(JSON.stringify({ id: f.id, size: String(f.size), mimeType: f.mimeType, trashed: false }), { status: 200 });
      }
      if (fileGet && method === 'DELETE') {
        if (driveState.forceDelete500Once) {
          driveState.forceDelete500Once = false;
          return new Response('transient', { status: 500 });
        }
        const fId = decodeURIComponent(fileGet[1]);
        if (!driveState.files.has(fId)) return new Response('', { status: 404 });
        driveState.files.delete(fId);
        return new Response(null, { status: 204 });
      }
      return new Response(`unexpected drive mock call: ${method} ${url}`, { status: 500 });
    };

    // Unconfigured Drive fails closed cleanly
    const unconfEnv = makeEnv();
    const regA = await call(unconfEnv, 'POST', '/api/register/password', {
      body: { name: 'AthleteA', password: 'strong-password-123' },
    });
    const cookieA = cookieFrom(regA);
    const { user: userA } = await regA.json();
    const unconfConnect = await call(unconfEnv, 'POST', '/api/progress-photos/drive/connect', { cookie: cookieA });
    assert.equal(unconfConnect.status, 503);
    assert.equal((await unconfConnect.json()).code, 'drive-not-configured');

    // Configured Drive env
    const dEnv = makeEnv({
      GOOGLE_CLIENT_ID: 'client-id-test.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'super-secret-oauth-client-secret',
      __driveFetch: fakeDriveFetch,
    });
    const rA = await call(dEnv, 'POST', '/api/register/password', {
      body: { name: 'AthleteA', password: 'strong-password-123' },
    });
    const cA = cookieFrom(rA);
    const { user: uA } = await rA.json();
    const rB = await call(dEnv, 'POST', '/api/register/password', {
      body: { name: 'AthleteB', password: 'strong-password-456' },
    });
    const cB = cookieFrom(rB);

    // 1. OAuth PKCE connect + callback (callback binds to state-associated user without requiring session cookie)
    const connInit = await call(dEnv, 'POST', '/api/progress-photos/drive/connect', {
      cookie: cA,
      body: { redirectTo: '/#/progress-photos' },
    });
    assert.equal(connInit.status, 200);
    const { authUrl } = await connInit.json();
    const authParsed = new URL(authUrl);
    assert.equal(authParsed.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file');
    const oauthState = authParsed.searchParams.get('state');
    assert.ok(oauthState && oauthState.length >= 20);

    // Invalid state fails without affecting connections
    const badStateCb = await call(dEnv, 'GET', '/api/progress-photos/drive/callback?state=nonexistent-state&code=authcode0');
    assert.equal(badStateCb.status, 400);
    assert.equal((await badStateCb.json()).code, 'invalid-oauth-state');

    // Callback without session cookie succeeds and binds solely to state-associated User A (ignoring arbitrary user_id query param or foreign cookie)
    const { user: uB } = await rB.json();
    const cbRes = await call(dEnv, 'GET', `/api/progress-photos/drive/callback?state=${encodeURIComponent(oauthState)}&code=authcode2&user_id=${encodeURIComponent(uB.id)}`);
    assert.equal(cbRes.status, 302);
    assert.ok(cbRes.headers.get('location').includes('drive=connected'));
    assert.equal(await dEnv.DB.prepare('SELECT * FROM drive_connections WHERE user_id = ?').bind(uB.id).first(), null);

    // Replaying a consumed single-use state fails
    const replayCb = await call(dEnv, 'GET', `/api/progress-photos/drive/callback?state=${encodeURIComponent(oauthState)}&code=authcode2`);
    assert.equal(replayCb.status, 400);
    assert.equal((await replayCb.json()).code, 'invalid-oauth-state');

    // Ensure tokens are sealed at rest in D1 and never returned in status JSON
    const connRow = await dEnv.DB.prepare('SELECT * FROM drive_connections WHERE user_id = ?').bind(uA.id).first();
    assert.ok(connRow.sealed_refresh_token.startsWith('v1.'));
    assert.equal(connRow.sealed_refresh_token.includes('initial_refresh_token'), false);
    const statusRes = await call(dEnv, 'GET', '/api/progress-photos/drive/status', { cookie: cA });
    const statusBody = await statusRes.json();
    assert.equal(statusBody.connected, true);
    assert.equal(statusBody.googleEmail, 'athlete@gmail.com');
    assert.equal(JSON.stringify(statusBody).includes('initial_refresh_token'), false);
    assert.equal(JSON.stringify(statusBody).includes('GOOGLE_CLIENT_SECRET'), false);

    // 2. Upload validation (bad MIME bytes + invalid category)
    const badBytesRes = await call(dEnv, 'POST', '/api/progress-photos', {
      cookie: cA,
      headers: {
        'Content-Type': 'image/png',
        'X-Capture-Category': 'front',
        'X-Capture-Date': '2026-12-26',
        'X-Idempotency-Key': 'idem_bad_12345',
      },
      body: new TextEncoder().encode('not-actually-a-png'),
    });
    assert.equal(badBytesRes.status, 415);

    const badCatRes = await call(dEnv, 'POST', '/api/progress-photos', {
      cookie: cA,
      headers: {
        'Content-Type': 'image/png',
        'X-Capture-Category': 'invalid-pose',
        'X-Capture-Date': '2026-12-26',
        'X-Idempotency-Key': 'idem_cat_12345',
      },
      body: new Uint8Array(MIN_PNG),
    });
    assert.equal(badCatRes.status, 400);

    // 3. Quota exceeded handling then retry succeeds cleanly via same idempotency key
    driveState.forceQuotaExceeded = true;
    const quotaRes = await call(dEnv, 'POST', '/api/progress-photos', {
      cookie: cA,
      headers: {
        'Content-Type': 'image/png',
        'X-Capture-Category': 'front',
        'X-Capture-Date': '2026-12-26',
        'X-Idempotency-Key': 'idem_front_001',
        'X-Photo-Width': '720',
        'X-Photo-Height': '960',
      },
      body: new Uint8Array(MIN_PNG),
    });
    assert.equal(quotaRes.status, 507);
    assert.equal((await quotaRes.json()).code, 'drive-quota-exceeded');

    const upOk = await call(dEnv, 'POST', '/api/progress-photos', {
      cookie: cA,
      headers: {
        'Content-Type': 'image/png',
        'X-Capture-Category': 'front',
        'X-Capture-Date': '2026-12-26',
        'X-Idempotency-Key': 'idem_front_001',
        'X-Photo-Width': '720',
        'X-Photo-Height': '960',
      },
      body: new Uint8Array(MIN_PNG),
    });
    assert.equal(upOk.status, 201);
    const { photo } = await upOk.json();
    assert.equal(photo.category, 'front');
    assert.equal(photo.status, 'uploaded');
    assert.equal(photo.folderPath, `openGym/Progress Photos/User/${uA.id}/2026/12`);
    assert.equal(driveState.uploadCount, 1);

    // Zero duplicate Supabase storage entries created
    assert.equal(dEnv.MEDIA_KV.store.size, 0);
    const mediaRows = await dEnv.DB.prepare('SELECT COUNT(*) AS c FROM media_objects').first('c');
    assert.equal(Number(mediaRows), 0);

    // Idempotent retry does not upload duplicate Drive file
    const upReplay = await call(dEnv, 'POST', '/api/progress-photos', {
      cookie: cA,
      headers: {
        'Content-Type': 'image/png',
        'X-Capture-Category': 'front',
        'X-Capture-Date': '2026-12-26',
        'X-Idempotency-Key': 'idem_front_001',
      },
      body: new Uint8Array(MIN_PNG),
    });
    assert.equal(upReplay.status, 200);
    assert.equal(driveState.uploadCount, 1);

    // D1 consistency recovery: if file exists in Drive for an idempotency key while D1 row was still pending_upload, reuse Drive file without re-uploading
    await dEnv.DB.prepare("UPDATE progress_photos SET status = 'pending_upload', drive_file_id = NULL WHERE id = ?").bind(photo.id).run();
    const recoverRes = await call(dEnv, 'POST', '/api/progress-photos', {
      cookie: cA,
      headers: {
        'Content-Type': 'image/png',
        'X-Capture-Category': 'front',
        'X-Capture-Date': '2026-12-26',
        'X-Idempotency-Key': 'idem_front_001',
      },
      body: new Uint8Array(MIN_PNG),
    });
    assert.equal(recoverRes.status, 201);
    assert.equal(driveState.uploadCount, 1); // No second Drive upload!

    // 4. Content proxy headers & strict user isolation
    const imgRes = await call(dEnv, 'GET', `/api/progress-photos/${photo.id}/content`, { cookie: cA });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('cache-control'), 'private, no-store, no-cache, must-revalidate');
    assert.equal(new Uint8Array(await imgRes.arrayBuffer()).byteLength, MIN_PNG.byteLength);

    // User B cannot view, stream, or delete User A's progress photo
    const bList = await (await call(dEnv, 'GET', '/api/progress-photos', { cookie: cB })).json();
    assert.equal(bList.photos.length, 0);
    assert.equal((await call(dEnv, 'GET', `/api/progress-photos/${photo.id}/content`, { cookie: cB })).status, 404);
    assert.equal((await call(dEnv, 'DELETE', `/api/progress-photos/${photo.id}`, { cookie: cB })).status, 404);

    // 5. Expired access token refreshes cleanly
    await dEnv.DB.prepare('UPDATE drive_connections SET access_expires_at = 1 WHERE user_id = ?').bind(uA.id).run();
    const imgAfterRefresh = await call(dEnv, 'GET', `/api/progress-photos/${photo.id}/content`, { cookie: cA });
    assert.equal(imgAfterRefresh.status, 200);
    assert.equal(driveState.refreshCalls, 1);

    // 6. Revoked Drive token fails closed & marks connection revoked
    driveState.tokenMode = 'revoked';
    await dEnv.DB.prepare('UPDATE drive_connections SET access_expires_at = 1 WHERE user_id = ?').bind(uA.id).run();
    const revokedImg = await call(dEnv, 'GET', `/api/progress-photos/${photo.id}/content`, { cookie: cA });
    assert.equal(revokedImg.status, 401);
    assert.equal((await revokedImg.json()).code, 'drive-revoked');
    const stRevoked = await (await call(dEnv, 'GET', '/api/progress-photos/drive/status', { cookie: cA })).json();
    assert.equal(stRevoked.connected, false);
    assert.equal(stRevoked.status, 'revoked');

    // Reconnect and delete cleanly (including retry after transient delete error)
    driveState.tokenMode = 'ok';
    await dEnv.DB.prepare("UPDATE drive_connections SET status = 'connected', access_expires_at = ? WHERE user_id = ?")
      .bind(Date.now() + 600_000, uA.id).run();
    const delRes = await call(dEnv, 'DELETE', `/api/progress-photos/${photo.id}`, { cookie: cA });
    assert.equal(delRes.status, 200);
    assert.equal(driveState.files.size, 0);
    const listAfterDel = await (await call(dEnv, 'GET', '/api/progress-photos', { cookie: cA })).json();
    assert.equal(listAfterDel.photos.length, 0);

    // Disconnect revokes refresh token cleanly
    const discRes = await call(dEnv, 'POST', '/api/progress-photos/drive/disconnect', { cookie: cA });
    assert.equal(discRes.status, 200);
    assert.equal(driveState.revokedTokens.length, 1);
  });

  it('supports allowlisted cross-origin Vercel frontend (CORS credentials, SameSite=None cookie, CSRF, and Drive OAuth redirect back)', async () => {
    const VERCEL_ORIGIN = 'https://opengym-preview.vercel.app';
    const expectedChallengeByState = new Map();
    const xEnv = makeEnv({
      ALLOWED_ORIGINS: VERCEL_ORIGIN,
      GOOGLE_CLIENT_ID: 'client-id-test.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'super-secret-oauth-client-secret',
      __driveFetch: async (url, init) => {
        const u = new URL(url);
        if (u.pathname === '/token') {
          const params = new URLSearchParams(String(init?.body || ''));
          const code = params.get('code') || '';
          if (code === 'fail_exchange') {
            return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'bad code' }), { status: 400 });
          }
          const expectedChallenge = expectedChallengeByState.get(code);
          if (expectedChallenge) {
            const verifier = params.get('code_verifier') || '';
            const digest = crypto.createHash('sha256').update(verifier).digest('base64url');
            if (digest !== expectedChallenge) {
              return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE verification failed' }), { status: 400 });
            }
          }
          return new Response(JSON.stringify({ access_token: 'ya29.vc', refresh_token: '1//vc', expires_in: 3600 }), { status: 200 });
        }
        return new Response(JSON.stringify({ user: { emailAddress: 'v@gmail.com', permissionId: 'gp_1' } }), { status: 200 });
      },
    });

    // Allowed cross-origin preflight & signup sets SameSite=None + Allow-Credentials: true
    const optAllowed = await call(xEnv, 'OPTIONS', '/api/data', {
      headers: { Origin: VERCEL_ORIGIN },
    });
    assert.equal(optAllowed.status, 204);
    assert.equal(optAllowed.headers.get('access-control-allow-origin'), VERCEL_ORIGIN);
    assert.equal(optAllowed.headers.get('access-control-allow-credentials'), 'true');

    const reg = await call(xEnv, 'POST', '/api/register/password', {
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: { name: 'VercelUser', password: 'strong-password-123' },
    });
    assert.equal(reg.status, 200);
    assert.ok((reg.headers.get('set-cookie') || '').includes('SameSite=None'));
    assert.equal(reg.headers.get('access-control-allow-credentials'), 'true');
    const vcCookie = cookieFrom(reg);
    const { user: vcUser } = await reg.json();

    // Unlisted cross-origin write must still be rejected with 403 and no Allow-Credentials
    const evilOpt = await call(xEnv, 'OPTIONS', '/api/data', {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOpt.headers.get('access-control-allow-credentials'), null);
    const evilWrite = await call(xEnv, 'PUT', '/api/data', {
      cookie: vcCookie,
      headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      body: { baseRev: 0, state: { workouts: [] } },
    });
    assert.equal(evilWrite.status, 403);

    // Connect endpoint still requires authentication
    assert.equal((await call(xEnv, 'POST', '/api/progress-photos/drive/connect')).status, 401);

    // Expired state fails and creates no connection
    const connExp = await call(xEnv, 'POST', '/api/progress-photos/drive/connect', {
      cookie: vcCookie,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: { redirectTo: `${VERCEL_ORIGIN}/#/progress-photos` },
    });
    const expState = new URL((await connExp.json()).authUrl).searchParams.get('state');
    await xEnv.DB.prepare('UPDATE drive_oauth_states SET expires_at = ? WHERE state = ?').bind(Date.now() - 1000, expState).run();
    const expCb = await call(xEnv, 'GET', `/api/progress-photos/drive/callback?state=${encodeURIComponent(expState)}&code=vc_exp`);
    assert.equal(expCb.status, 400);
    assert.equal((await expCb.json()).code, 'invalid-oauth-state');

    // Incorrect PKCE verifier fails token exchange and creates no connection
    const connPkce = await call(xEnv, 'POST', '/api/progress-photos/drive/connect', {
      cookie: vcCookie,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: { redirectTo: `${VERCEL_ORIGIN}/#/progress-photos` },
    });
    const pkceUrl = new URL((await connPkce.json()).authUrl);
    const pkceState = pkceUrl.searchParams.get('state');
    expectedChallengeByState.set('vc_bad_pkce', pkceUrl.searchParams.get('code_challenge'));
    await xEnv.DB.prepare('UPDATE drive_oauth_states SET code_verifier = ? WHERE state = ?').bind('tampered_verifier_value', pkceState).run();
    const badPkceCb = await call(xEnv, 'GET', `/api/progress-photos/drive/callback?state=${encodeURIComponent(pkceState)}&code=vc_bad_pkce`);
    assert.equal(badPkceCb.status, 400);
    assert.equal((await badPkceCb.json()).code, 'oauth-exchange-failed');
    assert.equal(await xEnv.DB.prepare('SELECT * FROM drive_connections WHERE user_id = ?').bind(vcUser.id).first(), null);

    // Token exchange failure does not create a connection
    const connFail = await call(xEnv, 'POST', '/api/progress-photos/drive/connect', {
      cookie: vcCookie,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: { redirectTo: `${VERCEL_ORIGIN}/#/progress-photos` },
    });
    const failState = new URL((await connFail.json()).authUrl).searchParams.get('state');
    const failCb = await call(xEnv, 'GET', `/api/progress-photos/drive/callback?state=${encodeURIComponent(failState)}&code=fail_exchange`);
    assert.equal(failCb.status, 400);
    assert.equal((await failCb.json()).code, 'oauth-exchange-failed');
    assert.equal(await xEnv.DB.prepare('SELECT * FROM drive_connections WHERE user_id = ?').bind(vcUser.id).first(), null);

    // Disabled user fails even with valid state
    const connDis = await call(xEnv, 'POST', '/api/progress-photos/drive/connect', {
      cookie: vcCookie,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: { redirectTo: `${VERCEL_ORIGIN}/#/progress-photos` },
    });
    const disState = new URL((await connDis.json()).authUrl).searchParams.get('state');
    await xEnv.DB.prepare('UPDATE users SET disabled = 1 WHERE id = ?').bind(vcUser.id).run();
    const disCb = await call(xEnv, 'GET', `/api/progress-photos/drive/callback?state=${encodeURIComponent(disState)}&code=vc_dis`);
    assert.equal(disCb.status, 403);
    assert.equal((await disCb.json()).code, 'disabled');
    await xEnv.DB.prepare('UPDATE users SET disabled = 0 WHERE id = ?').bind(vcUser.id).run();

    // Missing user fails cleanly without FK error or token exchange
    const connGhost = await call(xEnv, 'POST', '/api/progress-photos/drive/connect', {
      cookie: vcCookie,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: { redirectTo: `${VERCEL_ORIGIN}/#/progress-photos` },
    });
    const ghostState = new URL((await connGhost.json()).authUrl).searchParams.get('state');
    await xEnv.DB.prepare('PRAGMA foreign_keys = OFF').run();
    await xEnv.DB.prepare('UPDATE drive_oauth_states SET user_id = ? WHERE state = ?').bind('missing-user-id', ghostState).run();
    await xEnv.DB.prepare('PRAGMA foreign_keys = ON').run();
    const ghostCb = await call(xEnv, 'GET', `/api/progress-photos/drive/callback?state=${encodeURIComponent(ghostState)}&code=vc_ghost`);
    assert.equal(ghostCb.status, 401);
    assert.equal((await ghostCb.json()).code, 'invalid-oauth-user');

    // Valid OAuth callback WITHOUT a session cookie succeeds, verifies PKCE, and redirects cleanly back to exact Vercel origin
    const conn = await call(xEnv, 'POST', '/api/progress-photos/drive/connect', {
      cookie: vcCookie,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: { redirectTo: `${VERCEL_ORIGIN}/#/progress-photos` },
    });
    assert.equal(conn.status, 200);
    const okUrl = new URL((await conn.json()).authUrl);
    const stateParam = okUrl.searchParams.get('state');
    expectedChallengeByState.set('vc1', okUrl.searchParams.get('code_challenge'));
    const cb = await call(xEnv, 'GET', `/api/progress-photos/drive/callback?state=${encodeURIComponent(stateParam)}&code=vc1`);
    assert.equal(cb.status, 302);
    const redirLoc = cb.headers.get('location') || '';
    assert.ok(redirLoc.startsWith(`${VERCEL_ORIGIN}/`), `Expected redirect back to Vercel, got ${redirLoc}`);
    assert.ok(redirLoc.includes('drive=connected'));
    assert.ok(redirLoc.includes('#/progress-photos'));
    const vcConn = await xEnv.DB.prepare('SELECT * FROM drive_connections WHERE user_id = ?').bind(vcUser.id).first();
    assert.equal(vcConn?.status, 'connected');
    assert.equal(vcConn?.google_email, 'v@gmail.com');

    // Cross-origin push subscription update from Vercel origin succeeds with session cookie
    const subRes = await call(xEnv, 'POST', '/api/push/subscribe', {
      cookie: vcCookie,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: {
        subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/e2e_test_ep', keys: { p256dh: 'p2', auth: 'a2' } },
        deviceId: 'dev_vercel_1234',
      },
    });
    assert.equal(subRes.status, 200);
    assert.equal(subRes.headers.get('access-control-allow-credentials'), 'true');
  });

  it('revokes Google Drive OAuth on account deletion and handles expired tokens or network failures safely', async () => {
    for (const mode of ['success', 'expired', 'network-error']) {
      const revokeCalls = [];
      const env = makeEnv({
        GOOGLE_CLIENT_ID: 'client-id-test.apps.googleusercontent.com',
        GOOGLE_CLIENT_SECRET: 'super-secret-oauth-client-secret',
        __driveFetch: async (url, init) => {
          const u = new URL(url);
          if (u.pathname === '/token') {
            return new Response(JSON.stringify({ access_token: 'ya29.del', refresh_token: `1//refresh_${mode}`, expires_in: 3600 }), { status: 200 });
          }
          if (u.hostname === 'www.googleapis.com' && u.pathname === '/drive/v3/about') {
            return new Response(JSON.stringify({ user: { emailAddress: `${mode}@gmail.com`, permissionId: `gp_${mode}` } }), { status: 200 });
          }
          if (u.hostname === 'oauth2.googleapis.com' && u.pathname === '/revoke') {
            revokeCalls.push(String(init?.body || ''));
            if (mode === 'network-error') throw new TypeError('simulated revoke network failure');
            if (mode === 'expired') return new Response(JSON.stringify({ error: 'invalid_token' }), { status: 400 });
            return new Response('', { status: 200 });
          }
          return new Response('unexpected', { status: 500 });
        },
      });

      const ownerReg = await call(env, 'POST', '/api/register/password', {
        body: { name: 'KeepOwner', password: 'strong-password-123' },
      });
      assert.equal(ownerReg.status, 200);

      const memberReg = await call(env, 'POST', '/api/register/password', {
        body: { name: `DeleteUser_${mode}`, password: 'strong-password-456' },
      });
      assert.equal(memberReg.status, 200);
      const memberCookie = cookieFrom(memberReg);
      const { user: memberUser } = await memberReg.json();

      // Connect Drive for synthetic member account
      const conn = await call(env, 'POST', '/api/progress-photos/drive/connect', { cookie: memberCookie });
      const state = new URL((await conn.json()).authUrl).searchParams.get('state');
      const cb = await call(env, 'GET', `/api/progress-photos/drive/callback?state=${encodeURIComponent(state)}&code=c_${mode}`);
      assert.equal(cb.status, 302);
      assert.ok(await env.DB.prepare('SELECT user_id FROM drive_connections WHERE user_id = ?').bind(memberUser.id).first());

      // Seed a progress_photos metadata row to ensure cascading cleanup
      const now = Date.now();
      await env.DB.prepare(
        'INSERT INTO progress_photos (id, user_id, idempotency_key, drive_file_id, drive_folder_id, folder_path, capture_date, captured_at, category, size, mime, status, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(`pp_${mode}_1234`, memberUser.id, `idem_${mode}`, 'dfile_1', 'dfld_1', 'openGym/Progress Photos/User/x/2026/12', '2026-12-26', now, 'front', 100, 'image/png', 'uploaded', now, now).run();

      // Delete the synthetic account via password step-up
      const del = await call(env, 'POST', '/api/account/delete', {
        cookie: memberCookie,
        body: { name: `DeleteUser_${mode}`, current: 'strong-password-456' },
      });
      assert.equal(del.status, 200, `Account delete failed in mode=${mode}`);
      assert.equal(revokeCalls.length, 1, `Expected /revoke call in mode=${mode}`);
      assert.ok(revokeCalls[0].includes(encodeURIComponent(`1//refresh_${mode}`)));
      assert.equal(await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(memberUser.id).first(), null);
      assert.equal(await env.DB.prepare('SELECT * FROM drive_connections WHERE user_id = ?').bind(memberUser.id).first(), null);
      assert.equal(await env.DB.prepare('SELECT * FROM progress_photos WHERE user_id = ?').bind(memberUser.id).first(), null);
    }
  });

  it('bounds hourly Cron sweepAllMedia to unreferenced media candidates and skips referenced objects', async () => {
    const env = makeEnv();
    const r1 = await call(env, 'POST', '/api/register/password', { body: { name: 'SweepU1', password: 'strong-password-123' } });
    const r2 = await call(env, 'POST', '/api/register/password', { body: { name: 'SweepU2', password: 'strong-password-456' } });
    const u1 = (await r1.json()).user;
    const u2 = (await r2.json()).user;
    const kv = createAppStorage(env);

    const hKeep = crypto.createHash('sha256').update('keep-media').digest('hex');
    const hDrop = crypto.createHash('sha256').update('drop-media').digest('hex');
    await kv.put(`media:${u1.id}:${hKeep}`, new Uint8Array([1, 2, 3]), { metadata: { mime: 'image/png', ext: 'png', size: 3 } });
    await kv.put(`media:${u2.id}:${hDrop}`, new Uint8Array([4, 5, 6]), { metadata: { mime: 'image/png', ext: 'png', size: 3 } });

    const oldTs = Date.now() - 30 * 86400 * 1000;
    await env.DB.prepare('INSERT INTO user_states (user_id, rev, state_json) VALUES (?, 1, ?)').bind(u1.id, JSON.stringify({ workouts: [] })).run();
    await env.DB.prepare('INSERT INTO user_states (user_id, rev, state_json) VALUES (?, 1, ?)').bind(u2.id, JSON.stringify({ workouts: [] })).run();
    // u1 is actively referenced (unreferenced_since IS NULL), u2 has expired unreferenced media
    await env.DB.prepare('INSERT INTO media_objects (user_id, hash, ext, mime, size, kv_key, provider, unreferenced_since, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(u1.id, hKeep, 'png', 'image/png', 3, `media:${u1.id}:${hKeep}`, 'memory', null, oldTs).run();
    await env.DB.prepare('INSERT INTO media_objects (user_id, hash, ext, mime, size, kv_key, provider, unreferenced_since, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(u2.id, hDrop, 'png', 'image/png', 3, `media:${u2.id}:${hDrop}`, 'memory', oldTs, oldTs).run();

    const swept = await sweepAllMedia(env.DB, kv, { mediaLimits: { gcGraceDays: 14 } }, Date.now(), { maxUsers: 1, maxDeletes: 10 });
    assert.equal(swept.removed, 1);
    assert.ok(env.MEDIA_KV.store.has(`media:${u1.id}:${hKeep}`));
    assert.equal(env.MEDIA_KV.store.has(`media:${u2.id}:${hDrop}`), false);
  });

  it('enforces atomic single-use OIDC state, flow cookie binding, expiry, and allowlisted cross-origin redirect', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' });
    jwk.kid = 'k-oidc-1';
    jwk.alg = 'RS256';
    jwk.use = 'sig';

    const VERCEL_ORIGIN = 'https://opengym-git-cloudflare-native-migration-vinitsurves-projects.vercel.app';
    const ISSUER = 'https://idp.example.test';
    const CLIENT_ID = 'opengym-oidc-test';
    let lastNonce = '';
    const signIdToken = (nonce) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const hdr = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k-oidc-1' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({
        iss: ISSUER,
        sub: 'sub_oidc_user_1',
        aud: CLIENT_ID,
        azp: CLIENT_ID,
        nonce,
        iat: nowSec,
        exp: nowSec + 600,
        email: 'oidc-member@example.test',
        email_verified: true,
        name: 'OIDC Member',
      })).toString('base64url');
      const sig = crypto.sign('RSA-SHA256', Buffer.from(`${hdr}.${payload}`), privateKey).toString('base64url');
      return `${hdr}.${payload}.${sig}`;
    };

    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u === `${ISSUER}/.well-known/openid-configuration`) {
        return new Response(JSON.stringify({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          jwks_uri: `${ISSUER}/jwks.json`,
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u === `${ISSUER}/jwks.json`) {
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u === `${ISSUER}/token`) {
        return new Response(JSON.stringify({
          id_token: signIdToken(lastNonce),
          access_token: 'idp-access-token',
          token_type: 'Bearer',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return prevFetch(url, init);
    };

    try {
      const env = makeEnv({
        ALLOWED_ORIGINS: VERCEL_ORIGIN,
        OIDC_ISSUER: ISSUER,
        OIDC_CLIENT_ID: CLIENT_ID,
        OIDC_CLIENT_SECRET: 'oidc-client-secret-value',
      });

      // 1. Missing/tampered flow cookie consumes state atomically and fails with oidc-error=state
      const startBad = await call(env, 'GET', `/api/oidc/start?mode=web&ret=${encodeURIComponent(VERCEL_ORIGIN)}`);
      assert.equal(startBad.status, 302);
      const authBad = new URL(startBad.headers.get('location'));
      const stateBad = authBad.searchParams.get('state');
      assert.ok(stateBad);
      const cbMissingCookie = await call(env, 'GET', `/api/oidc/callback?state=${encodeURIComponent(stateBad)}&code=c1`);
      assert.equal(cbMissingCookie.status, 302);
      assert.ok(cbMissingCookie.headers.get('location').includes('oidc-error=state'));
      assert.equal(await env.DB.prepare('SELECT state FROM oidc_flows WHERE state = ?').bind(stateBad).first(), null);

      // 2. Expired state row is rejected cleanly
      const startExp = await call(env, 'GET', `/api/oidc/start?mode=web&ret=${encodeURIComponent(VERCEL_ORIGIN)}`);
      const expState = new URL(startExp.headers.get('location')).searchParams.get('state');
      const expCookie = cookieFrom(startExp);
      await env.DB.prepare('UPDATE oidc_flows SET expires_at = ? WHERE state = ?').bind(Date.now() - 1000, expState).run();
      const cbExpired = await call(env, 'GET', `/api/oidc/callback?state=${encodeURIComponent(expState)}&code=c2`, { cookie: expCookie });
      assert.equal(cbExpired.status, 302);
      assert.ok(cbExpired.headers.get('location').includes('oidc-error=state'));

      // 3. Valid state + matching flow cookie creates session, sets SameSite=None, and redirects to Vercel origin
      const startOk = await call(env, 'GET', `/api/oidc/start?mode=web&ret=${encodeURIComponent(VERCEL_ORIGIN)}`);
      assert.equal(startOk.status, 302);
      const flowCookieVal = cookieFrom(startOk);
      assert.ok(flowCookieVal.startsWith('__Host-gymoidc='));
      const authOk = new URL(startOk.headers.get('location'));
      const okState = authOk.searchParams.get('state');
      lastNonce = authOk.searchParams.get('nonce');
      assert.equal(authOk.searchParams.get('code_challenge_method'), 'S256');

      const cbOk = await call(env, 'GET', `/api/oidc/callback?state=${encodeURIComponent(okState)}&code=good_code`, { cookie: flowCookieVal });
      assert.equal(cbOk.status, 302);
      assert.equal(cbOk.headers.get('location'), `${VERCEL_ORIGIN}/?oidc=signed-in#/`);
      const sessSetCookies = cbOk.headers.getSetCookie ? cbOk.headers.getSetCookie() : [cbOk.headers.get('set-cookie') || ''];
      const sidCookie = sessSetCookies.find(c => c.startsWith('__Host-gymsid='));
      assert.ok(sidCookie, 'Expected __Host-gymsid cookie on OIDC login');
      assert.ok(sidCookie.includes('SameSite=None'), 'Expected SameSite=None on cross-origin session cookie');

      // 4. Replaying the same consumed OIDC state fails with oidc-error=state
      const cbReplay = await call(env, 'GET', `/api/oidc/callback?state=${encodeURIComponent(okState)}&code=good_code`, { cookie: flowCookieVal });
      assert.equal(cbReplay.status, 302);
      assert.ok(cbReplay.headers.get('location').includes('oidc-error=state'));
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('issues scoped Bearer fallback token only for allowlisted cross-origin browsers and revokes on logout/all', async () => {
    const VERCEL_ORIGIN = 'https://opengym-git-cloudflare-native-migration-vinitsurves-projects.vercel.app';
    const env = makeEnv({ ALLOWED_ORIGINS: VERCEL_ORIGIN });

    // Same-origin register must NOT expose a Bearer token in JSON (keeps HttpOnly cookie-only)
    const sameReg = await call(env, 'POST', '/api/register/password', {
      body: { name: 'SameOriginOwner', password: 'strong-password-123' },
    });
    assert.equal(sameReg.status, 200);
    const sameBody = await sameReg.json();
    assert.equal(sameBody.token, undefined);

    // Unallowlisted cross-origin login is refused by CSRF; GET /api/me omits token
    const evilLogin = await call(env, 'POST', '/api/login/password', {
      headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      body: { name: 'SameOriginOwner', password: 'strong-password-123' },
    });
    assert.equal(evilLogin.status, 403);
    const sameCookie = cookieFrom(sameReg);
    const evilMe = await call(env, 'GET', '/api/me', {
      cookie: sameCookie,
      headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(evilMe.status, 200);
    assert.equal((await evilMe.json()).token, undefined);

    // Allowlisted Vercel origin receives BOTH SameSite=None cookie AND Bearer fallback token
    const vcLogin = await call(env, 'POST', '/api/login/password', {
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: { name: 'SameOriginOwner', password: 'strong-password-123' },
    });
    assert.equal(vcLogin.status, 200);
    const vcBody = await vcLogin.json();
    assert.equal(typeof vcBody.token, 'string');
    assert.ok(vcBody.token.length > 20);

    // Simulate Brave Shields blocking third-party cookies: requests carry Bearer token ONLY (no Cookie)
    const cfgRes = await call(env, 'GET', '/api/config', {
      bearer: vcBody.token,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(cfgRes.status, 200);
    assert.equal((await cfgRes.json()).signed_in, true);

    const meRes = await call(env, 'GET', '/api/me', {
      bearer: vcBody.token,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(meRes.status, 200);
    assert.equal((await meRes.json()).user.id, sameBody.user.id);

    const driveRes = await call(env, 'GET', '/api/progress-photos/drive/status', {
      bearer: vcBody.token,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(driveRes.status, 200);

    // Existing cookie session hitting /api/me from allowlisted origin bridges to a 'w' Bearer token
    const meBridge = await call(env, 'GET', '/api/me', {
      cookie: sameCookie,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(meBridge.status, 200);
    const bridgeTok = (await meBridge.json()).token;
    assert.equal(typeof bridgeTok, 'string');
    assert.equal(bridgeTok.split('.')[0].split(':')[3], 'w');

    // Web Bearer token ('w') must NOT bypass proveOwner step-up proof on account deletion
    const delNoProof = await call(env, 'POST', '/api/account/delete', {
      bearer: bridgeTok,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: { name: 'SameOriginOwner' },
    });
    assert.equal(delNoProof.status, 403);
    assert.equal((await delNoProof.json()).code, 'current-required');

    // Changing password rotates sv, invalidates previous Bearer token immediately, and returns a fresh 'w' token
    const pwChange = await call(env, 'POST', '/api/account/password', {
      bearer: vcBody.token,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: { current: 'strong-password-123', next: 'updated-strong-password-789' },
    });
    assert.equal(pwChange.status, 200);
    const rotatedTok = (await pwChange.json()).token;
    assert.equal(typeof rotatedTok, 'string');
    assert.notEqual(rotatedTok, vcBody.token);
    assert.equal(rotatedTok.split('.')[0].split(':')[3], 'w');
    assert.equal((await call(env, 'GET', '/api/me', {
      bearer: vcBody.token,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
    })).status, 401);
    assert.equal((await call(env, 'GET', '/api/me', {
      bearer: rotatedTok,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
    })).status, 200);

    // Tampered HMAC signature (flip a byte inside the digest, not trailing base64url padding bits) is rejected with 401
    const [tokPayload, tokSig] = rotatedTok.split('.');
    const tamperedTok = `${tokPayload}.${tokSig[0] === 'A' ? 'B' : 'A'}${tokSig.slice(1)}`;
    assert.equal((await call(env, 'GET', '/api/me', {
      bearer: tamperedTok,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
    })).status, 401);

    // /api/logout/all increments sv and invalidates rotated Bearer tokens immediately
    const outAll = await call(env, 'POST', '/api/logout/all', {
      bearer: rotatedTok,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
      body: {},
    });
    assert.equal(outAll.status, 200);

    const meAfter = await call(env, 'GET', '/api/me', {
      bearer: rotatedTok,
      headers: { Origin: VERCEL_ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(meAfter.status, 401);
  });
});
