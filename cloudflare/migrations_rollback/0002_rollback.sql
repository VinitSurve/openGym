-- Rollback for 0002_storage_and_progress_photos.sql
DROP INDEX IF EXISTS idx_progress_photos_drive;
DROP INDEX IF EXISTS idx_progress_photos_user_date;
DROP INDEX IF EXISTS idx_drive_oauth_exp;
DROP TABLE IF EXISTS progress_photos;
DROP TABLE IF EXISTS drive_oauth_states;
DROP TABLE IF EXISTS drive_connections;
ALTER TABLE shared_media DROP COLUMN provider;
ALTER TABLE media_objects DROP COLUMN provider;
