# openGym D1 Database Schema

The Cloudflare-native backend replaces JSON-file persistence (`data/db.json`, `data/state-<uid>.json`, `data/org.json`, `data/share/`, `data/shared/`, `data/integrations/`, `data/coach.json`, `data/audit.log`) with normalized relational tables in **Cloudflare D1** (`opengym-db`).

## Design Principles

1. **Foreign Keys & Cascades**: Account deletion (`POST /api/account/delete` or `POST /api/admin/user/delete`) cascades cleanly across `passkeys`, `device_links`, `pairings`, `push_subscriptions`, `rest_timers`, `user_states`, `user_state_chunks`, `media_objects`, `watch_links`, `watch_mailboxes`, `api_tokens`, `presence`, `grants`, `consents`, `share_log`, `integrations`, and `coach_*`.
2. **D1 Row-Write & Row-Read Efficiency**:
   - `user_states` stores the profile document as a single row (with automatic overflow chunking into `user_state_chunks` when serialized JSON exceeds 750 KB, well below D1's 1 MB row ceiling).
   - Extracted summary columns (`rev`, `wid`, `reminder_on`, `reminder_tz`, `reminder_time`, `reminder_nudge`, `checkin_json`, `coach_consent_at`, `wrapped_json`) allow `GET /api/data/rev` and the 1-minute Cron Trigger to query metadata without parsing multi-megabyte JSON documents.
3. **Strong Consistency for Auth & Rate Limits**:
   - `auth_challenges`, `pairings`, `device_links`, `watch_codes`, `oauth_codes`, and `rate_limits` live in D1 rather than Workers KV so one-time codes cannot be replayed across isolates or delayed by KV's 60-second eventual consistency.
4. **External Object Storage Metadata**:
   - `media_objects` and `shared_media` store application media metadata, SHA-256 hashes, storage provider (`supabase`), sizes, and GC grace timestamps in D1 while the raw bytes reside in the private **Supabase Storage** bucket (`opengym-media`).
   - `progress_photos` stores personal fitness progress photo metadata (`user_id`, `idempotency_key`, `drive_file_id`, `drive_folder_id`, `folder_path`, `capture_date`, `captured_at`, `category`, `size`, `mime`, `width`, `height`, `note`, `status`) in D1 while private image bytes live exclusively in the user's **Google Drive** (`openGym/Progress Photos/User/<uid>/<YYYY>/<MM>/`).
   - `drive_connections` and `drive_oauth_states` persist AES-GCM-sealed Google OAuth tokens and short-lived PKCE states cleanly separated from Workers KV.

## Table Inventory (51 Tables)

| Domain | Tables |
|---|---|
| **Instance Config** | `app_config` |
| **Auth & Accounts** | `users`, `passkeys`, `invites`, `device_links`, `auth_challenges`, `pairings`, `oidc_flows`, `oidc_handoffs`, `oidc_tickets` |
| **Profile Sync & Presence** | `user_states`, `user_state_chunks`, `presence` |
| **Custom Media Metadata** | `media_objects` |
| **Private Progress Photos (Drive)** | `drive_connections`, `drive_oauth_states`, `progress_photos` |
| **Web Push & Timers** | `push_subscriptions`, `rest_timers` |
| **Watch Relay** | `watch_codes`, `watch_links`, `watch_mailboxes` |
| **API Tokens & MCP OAuth** | `api_tokens`, `oauth_clients`, `oauth_requests`, `oauth_codes` |
| **Security & Auditing** | `rate_limits`, `audit_log` |
| **Trainers & Studios** | `gyms`, `gym_staff`, `free_trainers`, `gym_memberships`, `grants`, `consents`, `trainer_codes`, `share_log`, `share_inbox`, `share_undo` |
| **Community Library** | `shared_items`, `shared_media`, `shared_blocklist`, `catalogue_blocklist` |
| **Integrations** | `integrations`, `integration_outbox`, `integration_done`, `integration_nonces` |
| **AI Coach** | `coach_config`, `coach_profile_auth`, `coach_jobs`, `coach_pending`, `coach_cohort` |

## Migrations

Apply locally:
```bash
npx wrangler d1 migrations apply opengym-db --local -c cloudflare/wrangler.jsonc
```

Apply to production:
```bash
npx wrangler d1 migrations apply opengym-db --remote -c cloudflare/wrangler.jsonc
```

Rollback (destructive):
```bash
npx wrangler d1 execute opengym-db --local --file=cloudflare/migrations_rollback/0001_rollback.sql -c cloudflare/wrangler.jsonc
```
