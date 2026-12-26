# Cloudflare Deployment Guide (Workers Free + D1 + KV + Static Assets)

This guide covers building, configuring, deploying, and maintaining openGym on Cloudflare's genuinely **Free** tier — no custom domain, no paid Workers plan, no billing activation, and no R2.

## 1. Provisioned Cloudflare Resources

| Resource | Name / ID | Plan |
|---|---|---|
| Worker & Cron (`* * * * *`) | `opengym` (`production`), `opengym-staging` (`staging`) | Workers Free |
| Production URL | `https://opengym.survevinit56.workers.dev` | Free `workers.dev` |
| Staging URL | `https://opengym-staging.survevinit56.workers.dev` | Free `workers.dev` |
| D1 Database (`DB`) | `opengym-db` (`a6af1566-abdc-4447-9d2a-f025cb2161d7`) | D1 Free (`500 MB`) |
| Staging D1 (`DB`) | `opengym-staging-db` (`ad54d34e-bf10-44c6-8314-891960869773`) | D1 Free (`500 MB`) |
| Workers KV (`MEDIA_KV`) | `opengym_media` (`1e55429f1d44495896ef823bcc913443`) | KV Free (`1 GB`) |
| Staging KV (`MEDIA_KV`) | `opengym_media_staging` (`5d2f33e2121a4278a473ef2210f0dedc`) | KV Free (`1 GB`) |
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
- **KV Media Cap**: `MEDIA_VIDEO_MAX_MB` and `SHARE_VIDEO_MAX_MB` are set to `24` (Workers KV hard cap is 25 MiB per object).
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
