-- openGym Cloudflare D1 Initial Schema (0001_initial.sql)
-- Relational schema replacing data/db.json, state-<uid>.json, org.json,
-- share/<uid>.json, shared/items.json, integrations/, coach.json, and audit.log.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS app_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  email TEXT UNIQUE,
  pw_hash TEXT,
  pw_set_at TEXT,
  pw_reset_json TEXT,
  sv INTEGER NOT NULL DEFAULT 0,
  is_admin INTEGER NOT NULL DEFAULT 0,
  admin_from TEXT,
  is_owner INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  invited_by TEXT,
  oidc_iss TEXT,
  oidc_sub TEXT,
  oidc_email TEXT,
  oidc_linked TEXT,
  last_pull INTEGER,
  last_reminder TEXT,
  last_nudge TEXT,
  last_checkin TEXT,
  wrapped_push INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_name_key ON users(name_key);
CREATE INDEX IF NOT EXISTS idx_users_oidc ON users(oidc_iss, oidc_sub);

CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports_json TEXT NOT NULL DEFAULT '[]',
  name TEXT,
  created_at TEXT NOT NULL,
  last_used TEXT
);
CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys(user_id);

CREATE TABLE IF NOT EXISTS invites (
  code TEXT PRIMARY KEY,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT,
  created_at TEXT NOT NULL,
  used_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  used_at TEXT,
  revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS device_links (
  hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'link',
  by_uid TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_links_user ON device_links(user_id);
CREATE INDEX IF NOT EXISTS idx_device_links_exp ON device_links(expires_at);

CREATE TABLE IF NOT EXISTS auth_challenges (
  cid TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  challenge TEXT NOT NULL,
  user_id TEXT,
  name TEXT,
  invite_code TEXT,
  sv INTEGER,
  proof TEXT,
  link_hash TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_challenges_exp ON auth_challenges(expires_at);

CREATE TABLE IF NOT EXISTS pairings (
  code TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pairings_user ON pairings(user_id);
CREATE INDEX IF NOT EXISTS idx_pairings_exp ON pairings(expires_at);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  device_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);

CREATE TABLE IF NOT EXISTS rest_timers (
  timer_key TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT,
  fire_at INTEGER NOT NULL,
  lang TEXT NOT NULL DEFAULT 'en',
  next_label TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rest_timers_fire ON rest_timers(fire_at);
CREATE INDEX IF NOT EXISTS idx_rest_timers_user ON rest_timers(user_id);

CREATE TABLE IF NOT EXISTS user_states (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  rev INTEGER NOT NULL DEFAULT 0,
  wid TEXT,
  wids_json TEXT NOT NULL DEFAULT '[]',
  ts INTEGER,
  bytes INTEGER NOT NULL DEFAULT 0,
  chunked INTEGER NOT NULL DEFAULT 0,
  lang TEXT NOT NULL DEFAULT 'en',
  reminder_on INTEGER NOT NULL DEFAULT 0,
  reminder_tz TEXT,
  reminder_time TEXT,
  reminder_nudge INTEGER NOT NULL DEFAULT 0,
  checkin_json TEXT,
  coach_consent_at TEXT,
  wrapped_json TEXT,
  state_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_states_reminder ON user_states(reminder_on);

CREATE TABLE IF NOT EXISTS user_state_chunks (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chunk_idx INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (user_id, chunk_idx)
);

CREATE TABLE IF NOT EXISTS media_objects (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  hash TEXT NOT NULL,
  ext TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  kv_key TEXT NOT NULL,
  unreferenced_since INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, hash)
);
CREATE INDEX IF NOT EXISTS idx_media_gc ON media_objects(unreferenced_since);

CREATE TABLE IF NOT EXISTS watch_codes (
  hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watch_codes_user ON watch_codes(user_id);

CREATE TABLE IF NOT EXISTS watch_links (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sv INTEGER NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watch_links_user ON watch_links(user_id);

CREATE TABLE IF NOT EXISTS watch_mailboxes (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  snapshot TEXT,
  snap_at INTEGER NOT NULL DEFAULT 0,
  events_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sv INTEGER NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  hint TEXT NOT NULL,
  name TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  kind TEXT,
  seal TEXT,
  connector_json TEXT,
  aexp INTEGER,
  exp INTEGER,
  created_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirects_json TEXT NOT NULL,
  grants_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_requests (
  id TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_requests_exp ON oauth_requests(expires_at);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_codes_exp ON oauth_codes(expires_at);

CREATE TABLE IF NOT EXISTS oidc_flows (
  state TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oidc_handoffs (
  code TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oidc_tickets (
  ticket TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS presence (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  ex_idx INTEGER NOT NULL DEFAULT 0,
  ex_total INTEGER NOT NULL DEFAULT 0,
  sets_done INTEGER NOT NULL DEFAULT 0,
  sets_total INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  hidden_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_presence_updated ON presence(updated_at);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL DEFAULT 0,
  calm_until INTEGER
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_last ON rate_limits(last_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  ev TEXT NOT NULL,
  ok INTEGER NOT NULL,
  uid TEXT,
  name TEXT,
  tgt TEXT,
  tname TEXT,
  msg TEXT,
  act TEXT,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);

CREATE TABLE IF NOT EXISTS gyms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS gym_staff (
  gym_id TEXT NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  since INTEGER NOT NULL,
  until INTEGER,
  source TEXT,
  PRIMARY KEY (gym_id, user_id, role, since)
);
CREATE INDEX IF NOT EXISTS idx_gym_staff_user ON gym_staff(user_id);

CREATE TABLE IF NOT EXISTS free_trainers (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  since INTEGER NOT NULL,
  until INTEGER,
  source TEXT,
  PRIMARY KEY (user_id, since)
);

CREATE TABLE IF NOT EXISTS gym_memberships (
  gym_id TEXT NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  since INTEGER NOT NULL,
  until INTEGER,
  PRIMARY KEY (gym_id, user_id, since)
);
CREATE INDEX IF NOT EXISTS idx_gym_memberships_user ON gym_memberships(user_id);

CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  grantee_id TEXT NOT NULL,
  gym_id TEXT,
  scopes_json TEXT NOT NULL,
  status TEXT NOT NULL,
  pair_id TEXT,
  consent_id TEXT,
  offer_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER,
  ended_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_grants_member ON grants(member_id);
CREATE INDEX IF NOT EXISTS idx_grants_grantee ON grants(grantee_id);

CREATE TABLE IF NOT EXISTS consents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  lang TEXT NOT NULL,
  accepted_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_consents_member ON consents(member_id);

CREATE TABLE IF NOT EXISTS trainer_codes (
  id TEXT PRIMARY KEY,
  hash TEXT UNIQUE NOT NULL,
  kind TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  gym_id TEXT,
  uses INTEGER NOT NULL DEFAULT 0,
  max_uses INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_trainer_codes_owner ON trainer_codes(owner_id);

CREATE TABLE IF NOT EXISTS share_log (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  ev TEXT NOT NULL,
  day TEXT,
  cat TEXT,
  grant_id TEXT,
  actor_json TEXT,
  peer_json TEXT,
  msg TEXT,
  n INTEGER,
  last_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_share_log_user_at ON share_log(user_id, at);

CREATE TABLE IF NOT EXISTS share_inbox (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  seen INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL,
  grant_id TEXT,
  gym_id TEXT,
  from_json TEXT,
  data_json TEXT NOT NULL,
  expires_at INTEGER,
  answered_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_share_inbox_user ON share_inbox(user_id, at);

CREATE TABLE IF NOT EXISTS share_undo (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  undone_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_share_undo_user ON share_undo(user_id, at);

CREATE TABLE IF NOT EXISTS shared_items (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  gym_id TEXT,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  src TEXT,
  title TEXT NOT NULL,
  desc TEXT NOT NULL DEFAULT '',
  lang TEXT NOT NULL DEFAULT 'en',
  payload_json TEXT NOT NULL,
  media_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  rev INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  consent_json TEXT NOT NULL,
  imports_count INTEGER NOT NULL DEFAULT 0,
  importers_json TEXT NOT NULL DEFAULT '[]',
  reports_json TEXT NOT NULL DEFAULT '[]',
  mod_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shared_items_status ON shared_items(status, type);
CREATE INDEX IF NOT EXISTS idx_shared_items_owner ON shared_items(owner_id);

CREATE TABLE IF NOT EXISTS shared_media (
  hash TEXT PRIMARY KEY,
  ext TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  kv_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS shared_blocklist (
  hash TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  why TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS catalogue_blocklist (
  hash TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  events_json TEXT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0,
  secrets_json TEXT NOT NULL,
  info_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok',
  failures INTEGER NOT NULL DEFAULT 0,
  last_ok INTEGER,
  last_error_json TEXT,
  log_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_integrations_user ON integrations(user_id);

CREATE TABLE IF NOT EXISTS integration_outbox (
  id TEXT PRIMARY KEY,
  job_key TEXT UNIQUE NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conn_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  ev TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  msg TEXT,
  created_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL,
  failed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON integration_outbox(status, next_at);
CREATE INDEX IF NOT EXISTS idx_outbox_user ON integration_outbox(user_id);

CREATE TABLE IF NOT EXISTS integration_done (
  job_key TEXT PRIMARY KEY,
  done_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS integration_nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coach_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coach_profile_auth (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  auth_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coach_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  error_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coach_jobs_user ON coach_jobs(user_id, created_at);

CREATE TABLE IF NOT EXISTS coach_pending (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  pending_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coach_cohort (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  sharing INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT,
  updated_at INTEGER NOT NULL
);
