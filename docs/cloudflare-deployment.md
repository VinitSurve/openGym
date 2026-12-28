# Cloudflare Deployment Guide (Workers Free + D1 + Supabase + Google Drive)

This guide covers building, configuring, deploying, and maintaining openGym on Cloudflare's genuinely **Free** tier — no custom domain, no paid Workers plan, no billing activation, and no R2.

## 1. Provisioned Infrastructure Resources

| Resource | Name / ID | Plan / Role |
|---|---|---|
| Worker & Cron (`* * * * *`) | `opengym` (`production`), `opengym-staging` (`staging`) | Workers Free |
| Production URL | `https://opengym.survevinit56.workers.dev` | Free `workers.dev` |
| Staging URL | `https://opengym-staging.survevinit56.workers.dev` | Free `workers.dev` |
| D1 Database (`DB`) | `opengym-db` (`a6af1566-abdc-4447-9d2a-f025cb2161d7`) | D1 Free (`500 MB`) |
| Staging D1 (`DB`) | `opengym-staging-db` (`ad54d34e-bf10-44c6-8314-891960869773`) | D1 Free (`500 MB`) |
| Supabase Project & Bucket | `opengym` (`kcemzxgpoheboysipdiy`), private bucket `opengym-media` (`ap-south-1`, `50 MiB` cap) | Supabase Free (App & Shared Library media only) |
| Google Drive Folder Layout | `openGym/Progress Photos/User/<uid>/<YYYY>/<MM>/` | Personal Progress Photos exclusively (`drive.file` scope) |
| Static Assets (`ASSETS`) | `./dist` (`html_handling: none`, `/`, `/demo/`, `/routines/`, docs) | Unlimited free static requests |

## 2. Reproducible Setup & Redeploy Commands

```bash
# 1. Authenticate Wrangler (standard OAuth without billing permissions)
npx wrangler login
npx wrangler whoami

# 2. Install dependencies & build frontend + 180 px licensed exercise media (dist/)
cd api && npm ci --ignore-scripts && cd ..
cd frontend && npm ci --ignore-scripts && cd ..
cd cloudflare && npm ci --ignore-scripts && cd ..
bash cloudflare/build.sh

# 3. Apply D1 schema migrations remotely
npx wrangler d1 migrations apply opengym-db --remote --env= -c cloudflare/wrangler.jsonc

# 4. Seed built-in licensed exercise media blocklist (13,108 hashes) into D1
node scripts/cloudflare/seed-catalogue-hashes.mjs --remote

# 5. Provision strong SERVER_SECRET (at least 32 random bytes, never committed to Git)
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' | \
  npx wrangler secret put SERVER_SECRET --env= -c cloudflare/wrangler.jsonc

# 6. Deploy Staging first, verify E2E, then deploy Production
npx wrangler secret put SERVER_SECRET --env staging -c cloudflare/wrangler.jsonc
npx wrangler d1 migrations apply opengym-staging-db --remote --env staging -c cloudflare/wrangler.jsonc
node scripts/cloudflare/seed-catalogue-hashes.mjs --remote --env staging
npx wrangler deploy --env staging -c cloudflare/wrangler.jsonc
python3 -u scripts/cloudflare/e2e_prod.py --url https://opengym-staging.survevinit56.workers.dev

npx wrangler deploy --env= -c cloudflare/wrangler.jsonc
python3 -u scripts/cloudflare/e2e_prod.py --url https://opengym.survevinit56.workers.dev
```

## 3. Configuration (`cloudflare/wrangler.jsonc`)

- **`ORIGIN` and `RP_ID`**: Locked to `https://opengym.survevinit56.workers.dev` and `opengym.survevinit56.workers.dev` so WebAuthn passkeys and CSRF origin checks bind strictly to the production subdomain.
- **Supabase Storage (`SUPABASE_URL`, `SUPABASE_BUCKET`, `SUPABASE_SERVICE_ROLE_KEY`)**: Stores application exercise/workout/shared media privately under `media/<uid>/<sha256>` and `shared/<sha256>` up to `50 MiB` (`MEDIA_VIDEO_MAX_MB=50`). Set `SUPABASE_SERVICE_ROLE_KEY` exclusively via `npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY` on both environments — never in `wrangler.jsonc` or frontend code.
- **Google Drive Progress Photos (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`)**: Enables per-user PKCE OAuth (`https://www.googleapis.com/auth/drive.file`) and resumable uploads for the Private Progress Camera. Register both authorized redirect URIs in Google Cloud Console before configuring secrets:
  - Staging: `https://opengym-staging.survevinit56.workers.dev/api/progress-photos/drive/callback`
  - Production: `https://opengym.survevinit56.workers.dev/api/progress-photos/drive/callback`
  ```bash
  npx wrangler secret put GOOGLE_CLIENT_ID --env staging -c cloudflare/wrangler.jsonc
  npx wrangler secret put GOOGLE_CLIENT_SECRET --env staging -c cloudflare/wrangler.jsonc
  npx wrangler secret put GOOGLE_CLIENT_ID --env= -c cloudflare/wrangler.jsonc
  npx wrangler secret put GOOGLE_CLIENT_SECRET --env= -c cloudflare/wrangler.jsonc
  ```
- **VAPID Web Push keys**: Generated automatically on first use via WebCrypto P-256 and stored in `app_config` (`vapid_public`, `vapid_private`), or overridden cleanly via `wrangler secret put VAPID_PRIVATE_KEY` and `vars.VAPID_PUBLIC_KEY`.
- **Optional third-party secrets**:
  - Strava OAuth: `wrangler secret put STRAVA_CLIENT_ID` & `STRAVA_CLIENT_SECRET`
  - OIDC SSO: `wrangler secret put OIDC_CLIENT_SECRET` + `OIDC_ISSUER` / `OIDC_CLIENT_ID` in `vars`
  - AI Coach HTTP providers: set API keys via `wrangler secret put ANTHROPIC_API_KEY` (or OpenAI/Gemini/OpenRouter) or configure per-user keys in Settings -> Coach.

## 4. Local Development & Monitoring

```bash
# Run local Worker + D1 + KV dev server
npx wrangler d1 migrations apply opengym-db --local --env= -c cloudflare/wrangler.jsonc
node scripts/cloudflare/seed-catalogue-hashes.mjs --local
npx wrangler dev -c cloudflare/wrangler.jsonc

# Tail live production Worker logs
npx wrangler tail --env= -c cloudflare/wrangler.jsonc
```

## 5. Vercel Frontend & Cross-Origin PWA Hosting

When openGym's React PWA is hosted on Vercel (`vercel.json` -> `bash scripts/vercel/build.sh`) against the Cloudflare Worker API:

- Set `VITE_API_BASE` in Vercel Environment Variables (`https://opengym-staging.survevinit56.workers.dev` for Preview/Staging; `https://opengym.survevinit56.workers.dev` for Production). Both `frontend/src/lib/app-base.js` and `frontend/vite.config.js` (`sw.js` `pushsubscriptionchange`) stamp that origin at build time.
- Set `ALLOWED_ORIGINS` on the corresponding Cloudflare Worker environment (`cloudflare/wrangler.jsonc`) to the exact Vercel origin (no wildcards), enabling `Access-Control-Allow-Credentials: true`, `SameSite=None; Secure; HttpOnly` session cookies, multi-origin WebAuthn `allowedRpIds`, and Drive OAuth redirect-back allowlisting.

## 6. Google OAuth Consent Screen Readiness (`Testing` vs `Production`)

The Google Cloud project (`opengym-518907`) currently configures its External OAuth Consent Screen in **`Testing`** publishing status for `survevinit56@gmail.com` with scope `https://www.googleapis.com/auth/drive.file`.

### Implications of Remaining in `Testing`
- **100-test-user limit**: Only explicitly listed test users (up to 100 total over the app's testing lifetime) can authorize Google Drive; any other Google account receives `Access blocked (403 access_denied)`.
- **7-day refresh-token expiry**: Per Google OAuth policy for External apps in `Testing` status, issued refresh tokens expire **7 days** after authorization (`invalid_grant`), requiring users to click **Connect Google Drive** weekly (automatically marked `revoked` in `drive_connections` without deleting Drive photos or D1 metadata).

### Manual Steps to Move to Google OAuth `Production` (Do Before Multi-User Rollout)
1. Open Google Cloud Console -> **Google Auth platform / OAuth consent screen** (`opengym-518907`).
2. Confirm **Authorized domains**, **App homepage**, **Privacy policy link** (`/privacy.html`), and **Developer contact email** are populated and match the deployed openGym origin.
3. Click **Publish App** to move Publishing Status from **Testing** to **In production** (removes the 7-day refresh token expiration and 100-user cap).
4. Complete Google's app verification prompt for `https://www.googleapis.com/auth/drive.file` (per-file user-created/opened scope — the narrowest non-full-Drive scope; Google may still request an app homepage/privacy/demo-video check or brand verification for External Production apps before removing the "unverified app" warning).

## 7. Production Cutover Checklist (Vercel + Cloudflare + Windows DATA_DIR)

Progress Photos and the camera remain **strictly optional** and are not required during onboarding, login, or production launch (`google` consent stays in `Testing` until explicitly approved for multi-user publishing).

1. **Confirm legacy Windows `DATA_DIR` decision**:
   - Inspect whether `db.json` and `state-*.json` exist on the legacy Windows host before cutover (`node scripts/cloudflare/migrate-data.mjs --source <WIN_DATA_DIR> --dry-run` to inspect user counts and `legacyScryptUsers`).
   - Either run `migrate-data.mjs --remote` against a backed-up D1 snapshot, or obtain explicit approval for a fresh start on `opengym-db`.
2. **Production Cloudflare Worker & D1 prerequisites (`cloudflare/wrangler.jsonc`)**:
   - Set exact production Vercel origin in `vars.ALLOWED_ORIGINS` (e.g. exact `https://<prod-app>.vercel.app` domain, never wildcards).
   - Export pre-cutover production D1 backup (`wrangler d1 export opengym-db --remote --env=""`), apply migrations (`0001`, `0002`), and seed `catalogue_blocklist`.
   - Set Worker secrets (`SERVER_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, optional `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, optional `VAPID_PRIVATE_KEY`) via `npx wrangler secret put ... --env=""`.
3. **Production Vercel Frontend**:
   - Set `VITE_API_BASE=https://opengym.survevinit56.workers.dev` in Vercel Production environment variables so both `app-base.js` and `dist/sw.js` target the production Worker.
4. **Legacy host retention**:
   - Keep the Windows self-hosted `DATA_DIR` read-only offline backup intact through the post-cutover observation window for instant rollback (`docs/rollback.md`).
