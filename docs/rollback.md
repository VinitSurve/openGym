# Rollback Procedures

Use these procedures to roll back a Worker deployment, revert D1 schema changes, or restore openGym back to self-hosted Node.js (`api/server.js`) without data loss.

## 1. Exporting a D1 Snapshot Before Any Change

```bash
npx wrangler d1 export opengym-db --remote --env="" --output="./backups/d1-snapshot-$(date +%Y%m%d-%H%M%S).sql" -c cloudflare/wrangler.jsonc
```

## 2. Rolling Back the Cloudflare Worker Deployment

Every `wrangler deploy` creates an immutable Worker version. To roll back immediately to a previous working version:

```bash
# List recent versions/deployments
npx wrangler deployments list --env="" -c cloudflare/wrangler.jsonc

# Roll back to the prior deployment version
npx wrangler rollback --env="" -c cloudflare/wrangler.jsonc
```

## 3. Rolling Back the D1 Schema (`0002` & `0001`)

> [!WARNING]
> Dropping tables destroys D1-stored state. Always run `wrangler d1 export` first.

The rollback scripts live outside `cloudflare/migrations/` (in `cloudflare/migrations_rollback/`) so Wrangler does not accidentally execute them during forward migrations:

```bash
# Local reset (0002 first, then 0001 if doing a full reset)
npx wrangler d1 execute opengym-db --local --env="" --file cloudflare/migrations_rollback/0002_rollback.sql -c cloudflare/wrangler.jsonc
npx wrangler d1 execute opengym-db --local --env="" --file cloudflare/migrations_rollback/0001_rollback.sql -c cloudflare/wrangler.jsonc

# Remote rollback of 0002 only (destructive for drive_connections/progress_photos — export first!)
npx wrangler d1 execute opengym-db --remote --env="" --file cloudflare/migrations_rollback/0002_rollback.sql -c cloudflare/wrangler.jsonc
```

## 4. Reverting Data Migration to Self-Hosted Node.js

`scripts/cloudflare/migrate-data.mjs` never modifies the original `DATA_DIR` and preserves a timestamped backup copy:

1. Point the Node.js backend (`api/server.js`) back at the preserved original `DATA_DIR` (or the timestamped backup).
2. Remove the temporary Wrangler migration artifacts if desired, leaving the self-hosted `db.json` and `state-<uid>.json` untouched.
3. Unregister or update client Service Worker caches only if static asset paths changed (`CACHE` in `dist/sw.js` bumps automatically on every build).
