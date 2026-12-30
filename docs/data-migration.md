# Data Migration Guide (Self-Hosted `DATA_DIR` -> Cloudflare D1 & Supabase Storage)

> [!IMPORTANT]
> **Production Data Status:** No real self-hosted `DATA_DIR` was present on the build workstation during this migration, so **real production user data has NOT yet been migrated** to remote `opengym-db` / Supabase `opengym-media`. All migration, chunking, FK, media-reference, legacy `dayPhotos` exclusion, and reconciliation checks were verified using synthetic fixture data on local D1. Running `migrate-data.mjs` from the host holding your production `DATA_DIR` is an explicit prerequisite before decommissioning that host.

This document covers migrating existing self-hosted openGym persistent data (`DATA_DIR`) to Cloudflare D1 and Supabase Storage without data loss or mutation of the original source directory.

## 1. Source Data Inventory

Self-hosted openGym (`api/server.js`) stores persistent state under `DATA_DIR`:

| Source File / Directory | Target Storage | Target Table / Path |
|---|---|---|
| `db.json` (`users`, `creds`, `invites`, `subs`, `deviceLinks`, `watchLinks`, `apiTokens`, `oauthClients`) | Cloudflare D1 | `users`, `passkeys`, `invites`, `push_subscriptions`, `device_links`, `watch_links`, `api_tokens`, `oauth_clients` |
| `state-<uid>.json` | Cloudflare D1 | `user_states` (and `user_state_chunks` when `> 60 KB` in SQL batches) |
| `uploads/<uid>/<hash>.<ext>` (workout/exercise media) | Supabase Storage (`opengym-media`) + D1 | `media/<uid>/<hash>` + `media_objects` (`provider='supabase'`); legacy `dayPhotos` hashes are excluded |
| `org.json` | Cloudflare D1 | `gyms`, `gym_staff`, `free_trainers`, `gym_memberships`, `grants`, `consents`, `trainer_codes` |
| `share/<uid>.json` | Cloudflare D1 | `share_log`, `share_inbox`, `share_undo` |
| `shared/items.json`, `shared/blocklist.json`, `shared/media/*` | D1 + Supabase Storage | `shared_items`, `shared_blocklist`, `shared_media`, `opengym-media` (`shared/<hash>`) |
| `integrations/u-<uid>.json`, `integrations/outbox.json` | Cloudflare D1 | `integrations`, `integration_outbox` |
| `coach.json` | Cloudflare D1 | `coach_config` |
| `vapid.json` | Cloudflare D1 | `app_config` (`vapid_public`, `vapid_private`) |
| `secret` | Cloudflare Worker Secret | `wrangler secret put SERVER_SECRET` (do not store in SQL/Git) |
| `audit.log` | Cloudflare D1 | `audit_log` |
| `api/library/catalogue-hashes.json` (13,108 hashes) | Cloudflare D1 | `catalogue_blocklist` |

## 2. Schema Migration & Catalogue Blocklist Seeding

Before importing user data, apply the D1 schema and seed the licensed-media blocklist:

```bash
# Apply D1 schema locally or remotely
npx wrangler d1 migrations apply opengym-db --local --env="" -c cloudflare/wrangler.jsonc
npx wrangler d1 migrations apply opengym-db --remote --env="" -c cloudflare/wrangler.jsonc

# Seed catalogue_blocklist (13,108 SHA-256 hashes)
node scripts/cloudflare/seed-catalogue-hashes.mjs --local
node scripts/cloudflare/seed-catalogue-hashes.mjs --remote
```

## 3. Running `DATA_DIR` Migration (`migrate-data.mjs`)

`scripts/cloudflare/migrate-data.mjs` never modifies `--source`:

1. Copies `--source` to a timestamped backup directory (`--backup-dir`, or system temp by default).
2. Validates email uniqueness, filters orphan child rows against valid user IDs, flags any `legacyScryptUsers` in `reconciliation-report.json`, chunks states `> 60 KB`, and checks Supabase Storage object size limits (`<= 50 MiB` per media file, excluding legacy `dayPhotos`).
3. Imports SQL batches to D1, uploads binary application/shared media blobs to Supabase Storage (`opengym-media`) when `SUPABASE_SERVICE_ROLE_KEY` is set, and rolls back any uploaded Supabase object if the D1 `media_objects` insert fails.
4. Runs `PRAGMA foreign_key_check;`, compares destination row counts against source counts, and verifies sampled Supabase Storage objects.

### Dry-run

```bash
node scripts/cloudflare/migrate-data.mjs --source /path/to/data --dry-run
```

### Local D1/KV verification run

```bash
node scripts/cloudflare/migrate-data.mjs --source /path/to/data --local --backup-dir ./backups/local-check
```

### Production import

```bash
# Preserve existing session/sealing compatibility by uploading the existing secret first:
wrangler secret put SERVER_SECRET --env="" -c cloudflare/wrangler.jsonc < /path/to/data/secret

# Run full backup, import, and post-import verification:
node scripts/cloudflare/migrate-data.mjs --source /path/to/data --remote --backup-dir ./backups/prod-migration
```

## 4. Known Constraints & Edge Cases

- **Legacy media `> 50 MiB`**: Supabase Storage Free enforces a `50 MiB` per-object limit (`MEDIA_VIDEO_MAX_MB=50`), so `migrate-data.mjs` skips oversized files with warnings rather than failing the import. Legacy personal `dayPhotos` hashes are excluded from Supabase Storage migration (personal progress photos live exclusively in Google Drive).
- **Passkeys (WebAuthn)**: Passkeys are bound to `RP_ID`. If migrating from a custom domain or `localhost`, users can sign in with their password or use Account -> Recovery / Device Link on the `workers.dev` or Vercel origin to register a passkey bound to the new origin.
- **Legacy scrypt password hashes (`$scrypt$v=1$ln=15,r=8,p=1`)**: Imported hashes verify via `node:crypto.scrypt` (`32 MiB`, measured ~45.8 ms CPU locally) and auto-rehash to hardware-accelerated WebCrypto `PBKDF2-SHA256` (`100,000` iterations) on first login. Because Cloudflare Workers Free enforces a `10 ms` CPU limit per invocation, `migrate-data.mjs` records `legacyScryptUsers` in `reconciliation-report.json` without weakening or resetting hashes; affected migrated users can sign in via an existing passkey, redeem an admin one-time reset code (`POST /api/admin/user/reset`), or complete initial rehashing under a temporary Workers Paid window.
