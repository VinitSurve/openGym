# Verification & Testing Guide

## 1. Upstream Unit & Build Checks

```bash
# Node API unit & parity suite (1,177 tests)
cd api && npm test

# Frontend TypeScript check & production Vite build
cd frontend && npm run typecheck && npm run build

# Frontend Vitest suite (1,025 test files; watch-sync.sim.test.js verified standalone for wall-clock timing)
cd frontend && npm test
```

## 2. Cloudflare Bundle & Worker Integration / Security Suite

```bash
# Build frontend + licensed 180 px exercise media into dist/ (13,367 files)
bash cloudflare/build.sh

# Worker syntax, D1 migration & dry-run bundle size check (must stay < 3 MiB gzipped)
npx wrangler d1 migrations apply opengym-db --local --env= -c cloudflare/wrangler.jsonc
npx wrangler deploy --dry-run --env= -c cloudflare/wrangler.jsonc

# Worker integration & security test suite (uses node:sqlite D1 shim + KV shim + gzip CompressionStream)
node --test cloudflare/worker.test.mjs
```

### Worker Test Coverage (`cloudflare/worker.test.mjs`)

- `/api/health`, `/api/config` (`videoMB` clamped to 24 MiB), static asset passthrough, `/demo/`, `/routines/`, `/site` -> `/site.html` redirect, and static `/.well-known/` fallback.
- Fail-closed `SERVER_SECRET` enforcement in `production`/`staging` (missing secret, `< 32` chars, trivial repeated chars -> `503` without writing D1 or leaking values) vs local dev bootstrap.
- First-user admin/owner registration with PBKDF2-SHA256, non-admin secondary users, RBAC enforcement (`401`/`403`/`200`), and `POST /api/logout/all` `sv` revocation.
- Legacy `$scrypt$` password hash verification and transparent PBKDF2-SHA256 rehash on login.
- Plain and `gzip` state pushes (`PUT /api/data`), optimistic `409` conflict handling, `> 750 KB` state chunking roundtrip via `user_state_chunks`, and cross-user isolation (`X-OpenGym-Account` `409`).
- Cross-origin CSRF blocking (`403 origin-mismatch`) and parameterized SQL injection resilience.
- Scoped API tokens (`ogt_`) read/write enforcement and `.ics` calendar feed output.
- KV media uploads, magic-byte spoofing rejection (`415`), cross-user isolation (`404`), `catalogue_blocklist`, and KV orphan cleanup on simulated D1 failure.
- SSRF blocking on `POST /api/push/subscribe` and `POST /api/integrations/connect`, plus `scheduled()` Cron processing of due `rest_timers`.

## 3. Data Migration Verification (`migrate-data.mjs` & `seed-catalogue-hashes.mjs`)

```bash
# Catalogue blocklist seeding (13,108 hashes)
node scripts/cloudflare/seed-catalogue-hashes.mjs --local

# Self-hosted DATA_DIR -> D1/KV migration with backup, FK check, count check & KV verification
node scripts/cloudflare/migrate-data.mjs --source /path/to/data --local --backup-dir ./backups/check
```

## 4. Production End-to-End & PWA Verification

Once deployed to `https://opengym.<subdomain>.workers.dev`, run:

```bash
python3 scripts/cloudflare/e2e_prod.py --url https://opengym.<subdomain>.workers.dev
```

This Playwright suite verifies:
- Real browser load of the deployed `workers.dev` URL with zero console/page errors.
- Web App Manifest & icons loading, and active Service Worker registration (`navigator.serviceWorker.ready`).
- Password account creation, routine & workout creation, and D1 persistence across hard reloads.
- True offline mode (`offline=True` context), reload from Service Worker shell cache, offline workout logging, reconnection (`offline=False`), and background sync verification against `/api/data`.
