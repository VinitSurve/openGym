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
| **Milestone 6** | Deployment & Secret Configuration | Completed | 100% |
| **Milestone 7** | Complete QA (Unit, Integration, Security, E2E, PWA) | Completed | 100% |
| **Milestone 8** | Final Documentation & PR | Completed | 100% |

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

### Milestone 6 — Deployment & Secret Configuration (Completed)
- Applied D1 schema migration `0001_initial.sql` remotely to `opengym-db` (`86 commands in 6.62ms`).
- Seeded all `13,108` built-in licensed exercise media SHA-256 hashes remotely into `catalogue_blocklist` (`2.66 MB` D1 database size).
- Provisioned encrypted `SERVER_SECRET` via `wrangler secret put SERVER_SECRET`.
- Configured production bindings in `cloudflare/wrangler.jsonc`: `ORIGIN = "https://opengym.survevinit56.workers.dev"`, `RP_ID = "opengym.survevinit56.workers.dev"`, `MEDIA_VIDEO_MAX_MB = 24`, `SHARE_VIDEO_MAX_MB = 24`, and `"html_handling": "none"` (required so `/index.html` returns `200 OK` without a `307` redirect that aborts `sw.js` precaching).
- Deployed Worker (`opengym`) + `13,366` static assets (`426.53 KiB` gzipped Worker script < 3 MiB free cap) + `* * * * *` Cron trigger -> Version ID `a68dfc94-2423-4740-8d8b-b2307f62d6fb`, live at `https://opengym.survevinit56.workers.dev`.

### Milestone 7 — Complete QA (Unit, Integration, Security, E2E, PWA) (Completed)
- Added `cloudflare/worker.test.mjs` using an in-memory SQLite (`node:sqlite`) D1 shim running `0001_initial.sql`, KV shim, and Web `CompressionStream('gzip')`.
- Verified `8/8` integration and security suites passing (`node --test cloudflare/worker.test.mjs`): health & free-tier config (`videoMB=24`), PBKDF2-SHA256 & legacy scrypt rehash, RBAC & session revocation, gzipped & >750 KB chunked state sync + `409` conflict handling, CSRF origin rejection, SQLi safety, scoped `ogt_` API tokens & `.ics` calendar, KV media upload/magic-byte validation/cross-user isolation/orphan-blob rollback, SSRF blocking, and Cron rest-timer execution.
- Added `scripts/cloudflare/e2e_prod.py` and executed live headless Chromium Playwright QA against `https://opengym.survevinit56.workers.dev`: verified `/api/health`, `/api/config`, 401/403 security controls, manifest/icons/180px exercise media, Service Worker registration/activation/control, UI password account creation, D1 persistence across hard reloads, KV media upload/download & SSRF guard, offline launch & reload via Service Worker cache, reconnection sync recovery, clean account deletion, and zero console/page errors.

### Milestone 8 — Final Documentation & PR (Completed)
- Updated `README.md` and `docs/ARCHITECTURE.md` (including full Route & Static-Build Parity Checklist).
- Completed documentation suite: `docs/cloudflare-deployment.md`, `docs/database-schema.md`, `docs/data-migration.md`, `docs/security.md`, `docs/testing.md`, `docs/free-tier-limits.md`, `docs/rollback.md`, and `docs/migration-progress.md`.
- Pushed `cloudflare-native-migration` to `https://github.com/VinitSurve/openGym` and opened PR #8 against `main`.

### Consolidation Milestone — Review Fixes, CI, Parity, Hardening & Staging E2E (Completed)
- **Production Secret Hardening (`45e98c792`)**: Updated `cloudflare/src/config.js` and `cloudflare/worker.js` so `production`/`staging` strictly fail closed with HTTP `503` when `SERVER_SECRET` is missing, `< 32` chars, or trivial — never writing fallback secrets to D1 `app_config` — while keeping isolated per-DB dev auto-bootstrap on localhost; added dedicated assertions in `cloudflare/worker.test.mjs` (`9/9` passing).
- **Route Parity Restoration (`35aeb533b`)**: Updated `cloudflare/build.sh`, `cloudflare/_headers`, `cloudflare/worker.js`, and `cloudflare/wrangler.jsonc` to restore `/demo/` (sharing root `/exercise-media/` under the 20,000 free asset limit with `X-Frame-Options: SAMEORIGIN`), `/routines/` (`scripts/routines/build.mjs`), informational website pages (`/site.html` + `302` `/site/`, `/docs.html`, `/api.html`, `/brand.html`, `/privacy.html`, `/img/*`), and `/.well-known/*` static assets alongside the root openGym PWA (`13,932` files total < 20,000 limit).
- **Migration Reconciliation & Data Audit (`7560a3fda`)**: Confirmed no real `DATA_DIR` was present on the build workstation (explicitly documented as pending prerequisite in `docs/data-migration.md`); enhanced `scripts/cloudflare/migrate-data.mjs` and `scripts/cloudflare/seed-catalogue-hashes.mjs` with `--env` targeting, workout/routine/media-reference reconciliation checks, single-SELECT scalar count verification, and zero-secret `reconciliation-report.json` output.
- **Free Staging Environment & Full E2E (`7f5a80cd0`)**: Provisioned free `opengym-staging-db` (`ad54d34e-bf10-44c6-8314-891960869773`) and `opengym_media_staging` (`5d2f33e2121a4278a473ef2210f0dedc`), deployed `opengym-staging` (`https://opengym-staging.survevinit56.workers.dev`, Version `7ff9a7b7-db52-48b8-a1e2-603f31cfc516`), promoted production `opengym` (Version `daa4e9ea-213b-40c3-94de-fee9cf177e49`), and passed full Playwright E2E + PWA + Parity + WebAuthn RP_ID + VAPID Push Key checks on both staging and production (`users: 0` cleanly preserved).
- **GitHub Actions Cloudflare CI (`ece4240b3`)**: Added `cloudflare` path filter, dedicated `cloudflare` verification job (Worker syntax, D1 migration + rollback + 13,108-hash seed, `worker.test.mjs`, synthetic `migrate-data.mjs`, frontend typecheck + full parity `build.sh`, and Wrangler dry-run for production & staging), and gated `tests-ok` on `cloudflare`.

### Architecture Completion — Supabase Storage, Google Drive Progress Photos & Private Progress Camera
- **D1 Schema `0002` (`8458ed652`)**: Added `provider` columns to `media_objects`/`shared_media`, created `drive_connections`, `drive_oauth_states`, and `progress_photos` tables + indexes + `0002_rollback.sql`, verified local rollback/re-apply, and applied remotely to both `opengym-staging-db` and `opengym-db`.
- **Supabase Application Media (`a94fb4eab`)**: Provisioned dedicated free Supabase project `opengym` (`kcemzxgpoheboysipdiy`, `ap-south-1`, private bucket `opengym-media`, `50 MiB` cap), verified live upload/auth/unauth/delete, stored `SUPABASE_SERVICE_ROLE_KEY` as encrypted Worker secrets on staging & prod, implemented `cloudflare/src/storage.js` (explicitly rejecting `progress*`/`drive:*` keys with `403 forbidden-storage-scope`), removed `kv_namespaces` from `cloudflare/wrangler.jsonc`, raised video limit to `50 MiB`, and updated `scripts/cloudflare/migrate-data.mjs` to exclude legacy `dayPhotos` from Supabase migration.
- **Google Drive Progress Photos API (`aac1b8622`)**: Implemented `cloudflare/src/drive.js` (`https://www.googleapis.com/auth/drive.file` PKCE OAuth, AES-GCM token sealing, `openGym/Progress Photos/User/<uid>/<YYYY>/<MM>/` folder creation, resumable upload + verification read, D1 idempotency recovery, `no-store` content proxy, token refresh, quota/revoked handling, and coordinated Drive + D1 deletion); verified `11/11` suites passing in `cloudflare/worker.test.mjs`. Pending external credential creation: `GOOGLE_CLIENT_ID` & `GOOGLE_CLIENT_SECRET` in Google Cloud Console (blocked cleanly at human OAuth/console boundary).
- **Private Progress Camera PWA (`a2d390137`)**: Added `frontend/src/lib/progress-photos.js`, upgraded `ProgressPhotos.jsx` (`Front`/`Side`/`Back` pose capture & filter, live `getUserMedia()`, ephemeral in-memory Blob/ObjectURL preview + Retake + XHR upload progress + in-memory retry, Drive history + comparison + deletion), removed gallery pickers (`<input type="file">`) & local persistence from `ProgressPhotos`, added `/progress-photos` SW guard in `frontend/public/sw.js`, and verified `85` photo tests + `37` SW tests + `13,878` static assets.
- **Staging & Production Verification**: Deployed `opengym-staging` (`3b72732c-6ff9-4d99-824a-2412cc226ab3`) and promoted production `opengym` (`db2eeb8b-0ea3-4004-9c70-c8c52cf970c3`, `https://opengym.survevinit56.workers.dev`); verified live Playwright E2E including Supabase upload/retrieval/cleanup, `#/progress-photos` zero-local-storage audit, offline SW reload, reconnection sync, parity routes, and security controls.

### Pre-Production Remediation Milestone (Staging Verified)
- **Service Worker Push Routing (`3be78f966`)**: Stamped build-time `VITE_API_BASE` into `frontend/public/sw.js` (`__API_BASE__` via `frontend/scripts/sw-stamp.mjs` & `vite.config.js`) so `pushsubscriptionchange` posts rotated subscriptions to `<VITE_API_BASE>/api/push/subscribe` with `credentials: 'include'` on Vercel deployments instead of hitting Vercel's SPA rewrite; verified `38/38` SW tests.
- **Google Drive Revocation on Account Deletion (`ca97c36f9`)**: Wired `disconnectUserDrive()` into `removeAccount()` (`cloudflare/src/session.js`, `auth.js`, `admin.js`, `worker.js`) so account/admin deletion revokes the Google OAuth refresh token best-effort and wipes D1 connection/photo records safely even on expired tokens (`400`) or network failures; verified `13/13` Worker tests.
- **Scalability, OIDC, Legacy `$scrypt$` & Parity Hardening (`612c591c1`)**:
  - Audited `POST /api/admin/coach/chatgpt/start` & `/finish`: confirmed deliberate omission (`http://127.0.0.1:1455/auth/callback` loopback & OpenAI hosted-app restriction) cleanly hidden in `AdminCoach.jsx`.
  - Measured legacy `$scrypt$v=1$ln=15,r=8,p=1` (~45.8 ms CPU vs 10 ms Workers Free limit) and added `legacyScryptUsers` migration reporting & safe rehash guidance to `scripts/cloudflare/migrate-data.mjs`.
  - Bounded Cron `sweepAllMedia` (`unreferenced_since IS NOT NULL`, `maxUsers=25`, `maxDeletes=100`), hardened `cloudflare/src/oidc.js` with atomic flow delete + `ALLOWED_ORIGINS` return support, and expanded `.github/workflows/test.yml` `cloudflare` path filters to cover `vercel.json`, `.vercelignore`, `scripts/vercel/**`, and `frontend/public/sw.js`.
- **Documentation & Google OAuth Readiness**: Updated `docs/ARCHITECTURE.md`, `docs/data-migration.md`, `docs/free-tier-limits.md`, `docs/cloudflare-deployment.md` (including `Testing` 100-user / 7-day token expiry & Production publishing guide), and `docs/migration-progress.md`.
