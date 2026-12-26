# Cloudflare-Native Migration Progress

Target Repository: `https://github.com/VinitSurve/openGym`  
Branch: `cloudflare-native-migration`

## Milestone Status

| Milestone | Description | Status | Completion |
|---|---|---|---|
| **Milestone 1** | Full Audit & Target Architecture | Completed | 100% |
| **Milestone 2** | Cloudflare Infrastructure Setup | Completed | 100% |
| **Milestone 3** | Backend Migration (Workers + D1 + KV) | Completed | 100% |
| **Milestone 4** | Frontend & PWA Integration | Completed | 100% |
| **Milestone 5** | Data Migration Tooling & Verification | Completed | 100% |
| **Milestone 6** | Deployment & Secret Configuration | Pending | 0% |
| **Milestone 7** | Complete QA (Unit, Integration, Security, E2E, PWA) | In Progress | 0% |
| **Milestone 8** | Final Documentation & PR | Pending | 0% |

## Milestone Log

### Milestone 1 — Full Audit (Completed)
- Audited `api/server.js` (124 routes) and sub-routers (`coach`, `integrations`, `library`, `oidc`, `trainers`: 71 additional routes).
- Audited all Node.js APIs (`node:fs`, `node:http`, `node:https`, `node:net`, `node:dns`, `node:child_process`, `node:zlib`, `node:crypto`).
- Audited `frontend/public/sw.js`, `frontend/public/manifest.json`, `frontend/src/lib/api.js`, `frontend/src/lib/media-sync.js`, `frontend/src/lib/media-store-idb.js`, and `frontend/src/store/useStore.js`.
- Verified static assets budget: `frontend/dist` (257 files, 52 MB) + `catalogue/media` (13,109 files, 215 MB) = ~13,366 files (< 20,000 Workers Free limit).
- Verified baseline tests: `api npm test` (1,177/1,177 passing), `frontend npm run typecheck` (passing), `frontend npm run build` (passing).
- Documented feature classification and free-tier architecture in `docs/ARCHITECTURE.md` and `docs/free-tier-limits.md`.

### Milestone 2 — Cloudflare Infrastructure Setup (Completed)
- Verified Cloudflare account (`533529cec05b1e13e87b7d363a210918`, Free plan; Wrangler OAuth token has no billing scope; existing `lucifer-staging-db` untouched).
- Created Cloudflare D1 database `opengym-db` (`a6af1566-abdc-4447-9d2a-f025cb2161d7`, region `APAC`).
- Created Cloudflare Workers KV namespace `opengym_media` (`1e55429f1d44495896ef823bcc913443`).
- Configured `cloudflare/wrangler.jsonc` (`nodejs_compat`, `ASSETS` with `run_worker_first: ["/api/*", "/.well-known/*"]`, `DB`, `MEDIA_KV`, 1-minute Cron Trigger, `workers_dev: true`).
- Created `cloudflare/build.sh`, `cloudflare/package.json`, and `cloudflare/_headers`.
- Verified `bash cloudflare/build.sh` (13,367 files staged) and `npx wrangler deploy --dry-run -c cloudflare/wrangler.jsonc`.

### Milestone 3 — Backend Migration (Completed)
- **Step 3.1 (D1 Schema & Migrations)**: Created `cloudflare/migrations/0001_initial.sql` (48 normalized tables + indexes), `cloudflare/migrations_rollback/0001_rollback.sql`, and `docs/database-schema.md`. Verified locally via `wrangler d1 migrations apply --local`.
- **Step 3.2 (Core & Auth)**: Implemented `config.js`, `crypto.js` (WebCrypto PBKDF2-SHA256 + AES-GCM + HMAC), `http.js` (gzip DecompressionStream, CORS, CSRF), `rate-limit.js` (D1-backed backoff/windows), `audit.js`, `session.js`, `auth.js`, and `oidc.js`.
- **Step 3.3 (Data, Media, Push & Subsystems)**: Implemented `data.js` (chunked `user_states`), `tokens.js` (`ogt_` + ICS + OAuth 2.1), `media.js` (KV blobs + orphan rollback + MP4/magic sniffing), `webpush.js` + `push.js` (RFC 8291/8292 + Cron reminders), `admin.js`, `watch.js`, `integrations.js`, `library.js`, `trainers.js`, `coach.js`, and `cloudflare/worker.js`.
- Verified Wrangler bundle builds cleanly (`2231.53 KiB` raw / `426.53 KiB` gzipped < 3 MiB Workers Free limit).

### Milestone 4 — Frontend & PWA Integration (Completed)
- Verified same-origin `/api/*` routing, `config.signed_in`, `config.gzip_body`, `config.media.videoMB=24`, and `409` optimistic sync conflict handling in `frontend/src/lib/api.js`, `frontend/src/lib/media-limits.js`, and `frontend/src/store/useStore.js`.
- Verified `frontend/public/sw.js` + `dist/sw.js` app shell precaching (`LAZY` asset stamp, `CACHE = 'opengym-rt-...'`), `/api/` network pass-through, and persistent `/exercise-media/` LRU cache (`MEDIA = 'opengym-media-v1'`, 150 MB / 3,000 items).
- Added explicit `Cache-Control: no-cache` headers for `/` and `/index.html` alongside immutable `/assets/*` and `/sw.js` `no-cache, no-store, must-revalidate` in `cloudflare/_headers`.
- Executed `frontend` Vitest suite (`1,024/1,025` files / `11,904` tests on parallel run; timing-sensitive `src/lib/watch-sync.sim.test.js` verified `29/29` passing standalone) and rebuilt `dist/` (`13,367` files staged).

### Milestone 5 — Data Migration Tooling & Verification (Completed)
- Created `scripts/cloudflare/seed-catalogue-hashes.mjs` and seeded all `13,108` SHA-256 hashes from `api/library/catalogue-hashes.json` into local D1 `catalogue_blocklist` (`Verified D1 catalogue_blocklist count: 13108`).
- Created `scripts/cloudflare/migrate-data.mjs`: creates non-destructive `DATA_DIR` backup copy, validates duplicate emails & foreign keys, chunks states (`> 60 KB` for SQL file statement limits), enforces `<= 24 MiB` KV cap, uploads media with KV-orphan rollback on D1 failure, and verifies row counts (`UNION ALL`), `PRAGMA foreign_key_check`, and KV existence.
- Executed synthetic end-to-end migration verification against local D1 & KV (including `760 KB` chunked state -> 13 chunks + PNG media blob -> KV + `org.json` + `audit.log` -> `0` mismatches, `0` missing KV keys).
- Created `docs/data-migration.md` and `docs/rollback.md`, and updated `.gitignore` to ignore `.dev.vars` and `backups/`.

### Milestone 6 — Deployment & Secret Configuration (In Progress)
- Pending remote D1 migrations, catalogue blocklist seeding, `SERVER_SECRET` provisioning, and `wrangler deploy`.

### Milestone 7 — Complete QA (Unit, Integration, Security, E2E, PWA) (In Progress)
- Added `cloudflare/worker.test.mjs` using an in-memory SQLite (`node:sqlite`) D1 shim running `0001_initial.sql`, KV shim, and Web `CompressionStream('gzip')`.
- Verified `8/8` integration and security suites passing (`node --test cloudflare/worker.test.mjs`): health & free-tier config (`videoMB=24`), PBKDF2-SHA256 & legacy scrypt rehash, RBAC & session revocation, gzipped & >750 KB chunked state sync + `409` conflict handling, CSRF origin rejection, SQLi safety, scoped `ogt_` API tokens & `.ics` calendar, KV media upload/magic-byte validation/cross-user isolation/orphan-blob rollback, SSRF blocking, and Cron rest-timer execution.
