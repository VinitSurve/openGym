-- openGym Cloudflare D1 Migration 0002:
-- 1. Generalize media metadata away from Workers KV (Supabase Storage object keys).
-- 2. Add Google Drive OAuth connections, PKCE states, and Private Progress Photo metadata.

PRAGMA foreign_keys = ON;

ALTER TABLE media_objects ADD COLUMN provider TEXT NOT NULL DEFAULT 'supabase';
ALTER TABLE shared_media ADD COLUMN provider TEXT NOT NULL DEFAULT 'supabase';

CREATE TABLE IF NOT EXISTS drive_connections (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  google_sub TEXT,
  google_email TEXT,
  sealed_refresh_token TEXT NOT NULL,
  access_token_sealed TEXT,
  access_expires_at INTEGER,
  scope TEXT NOT NULL,
  root_folder_id TEXT,
  status TEXT NOT NULL DEFAULT 'connected',
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS drive_oauth_states (
  state TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_verifier TEXT NOT NULL,
  redirect_to TEXT NOT NULL DEFAULT '/#/progress-photos',
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drive_oauth_exp ON drive_oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS progress_photos (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  drive_file_id TEXT,
  drive_folder_id TEXT,
  folder_path TEXT NOT NULL,
  capture_date TEXT NOT NULL,
  captured_at INTEGER NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('front', 'side', 'back')),
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'uploaded' CHECK (status IN ('pending_upload', 'uploaded', 'pending_metadata', 'failed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_progress_photos_user_date
  ON progress_photos(user_id, capture_date DESC, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_progress_photos_drive
  ON progress_photos(user_id, drive_file_id);
