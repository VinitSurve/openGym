# Cloudflare-Native Migration Progress

Target Repository: `https://github.com/VinitSurve/openGym`  
Branch: `cloudflare-native-migration`

## Milestone Status

| Milestone | Description | Status | Completion |
|---|---|---|---|
| **Milestone 1** | Full Audit & Target Architecture | Completed | 100% |
| **Milestone 2** | Cloudflare Infrastructure Setup | Completed | 100% |
| **Milestone 3** | Backend Migration (Workers + D1 + KV) | Completed | 100% |
| **Milestone 4** | Frontend & PWA Integration | In Progress | 0% |
| **Milestone 5** | Data Migration Tooling & Verification | Pending | 0% |
| **Milestone 6** | Deployment & Secret Configuration | Pending | 0% |
| **Milestone 7** | Complete QA (Unit, Integration, Security, E2E, PWA) | Pending | 0% |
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
