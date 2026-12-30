# Cloudflare Free-Tier Limits & Guardrails

openGym is engineered to run entirely within Cloudflare's **Free** tier with **no billing account activation, no credit card, no paid plans, and no R2 subscription**.

## Published Free-Tier Quotas

| Resource | Free Plan Limit | openGym Design & Usage |
|---|---|---|
| **Workers Free** | `100,000` requests/day | Static assets (`/` HTML, JS, CSS, `/exercise-media/*`, `sw.js`, `manifest.json`) are served directly by Cloudflare Static Assets (`run_worker_first` scoped only to `/api/*` and `/.well-known/*`), costing **0 Worker requests**. Cron runs once/minute (`1,440` invocations/day = `1.44%` of daily limit). |
| **Workers CPU Time** | `10 ms` CPU time per HTTP invocation | Password hashing uses WebCrypto `PBKDF2-SHA256` (hardware-accelerated, < 5 ms). `GET /api/data/rev` reads a single indexed integer column without parsing profile JSON. Catalogue media hashes are checked via indexed D1 lookup instead of parsing an 878 KB JSON bundle on cold start. |
| **Workers Bundle Size** | `3 MiB` compressed | Worker stays minimal by keeping `catalogue-hashes.json` in D1 and zero heavy Node dependencies (`web-push`, `undici` removed). |
| **Workers Static Assets** | `20,000` files/version, `25 MiB`/file | `frontend/dist` (~257 files) + `catalogue/media` (13,109 files) = ~13,366 files, all well under 25 MiB. |
| **D1 Free** | `5,000,000` rows read/day, `100,000` rows written/day, `500 MB`/DB | User state is stored in `user_states` (1 row read/write per sync, chunked only above 750 KB) rather than rewriting hundreds of workout rows per set. `GET /api/data/rev` reads 1 row. Cron reminders read only `reminder_on = 1` rows. |
| **D1 Max Row Size** | `1 MB` (approx. string/blob ceiling) | States > 750 KB automatically split overflow payload into `user_state_chunks` within a D1 batch transaction. |
| **Workers KV** | Not required (removed from runtime) | Media moved to Supabase Storage (`opengym-media`) & personal progress photos to Google Drive; D1 handles auth challenges, rate limits, and metadata |
| **Supabase Free** | `1 GB` storage, `50 MiB` max object | Dedicated private bucket `opengym-media` for workout/exercise & library media only (`MEDIA_VIDEO_MAX_MB=50`); personal progress photos are rejected (`403`) |
| **Google Drive (User Quota)** | Per-user Drive quota | Stores private Front/Side/Back progress photos under `openGym/Progress Photos/User/<uid>/<YYYY>/<MM>/`; quota errors (`403 storageQuotaExceeded`) return HTTP `507` cleanly |

## Behavior When Limits Are Reached (Safe Failure Mode)

1. **D1 / Supabase / Drive Quota Exhaustion**:
   - D1/storage failures return `503 Service Unavailable` or `507 Insufficient Storage` (Google Drive `storageQuotaExceeded`) with structured JSON errors without mutating partial state.
   - All workout/exercise client state persists locally in `localStorage` (`gym_state_v1`) and app media blobs in browser `IndexedDB` (`opengym-media`), so the PWA continues operating offline and retries later. Private progress photos remain exclusively in memory and never fall back to local disk/IDB/Cache Storage.
2. **Supabase Write Before D1 Metadata Failure (Orphan Prevention)**:
   - On `PUT /api/media/{hash}`, bytes are validated in memory (SHA-256 hash + magic bytes + MP4 duration), uploaded to Supabase Storage (`opengym-media`), and then recorded in D1 `media_objects`.
   - If the D1 insert fails, the Worker immediately deletes the Supabase object (`kv.delete`) and returns `500`/`503` so no orphaned object consumes Supabase's 1 GB free quota.
   - Hourly Cron (`sweepAllMedia`) queries only `unreferenced_since IS NOT NULL` rows and bounds work (`maxUsers=25`, `maxDeletes=100` per hourly tick) to stay comfortably within the 10 ms Workers CPU cap.
3. **Upload > 50 MiB**:
   - `mediaLimits` caps `MEDIA_VIDEO_MAX_MB` and `SHARE_VIDEO_MAX_MB` at `50` MiB (Supabase Free per-object ceiling). Larger files receive `413 media-too-large`, while the browser keeps local workout media in IndexedDB.
4. **CPU Limit Protection**:
   - Body decompression (`gzip`) and JSON parsing enforce the `5 MiB` ceiling. New passwords use WebCrypto `PBKDF2-SHA256` (<5 ms CPU); migrated legacy `$scrypt$` (`ln=15,r=8,p=1`, ~45.8 ms CPU measured) can exceed the 10 ms Workers Free limit on first login, so `migrate-data.mjs` flags `legacyScryptUsers` for passkey sign-in, admin reset code, or temporary Workers Paid rehashing.
