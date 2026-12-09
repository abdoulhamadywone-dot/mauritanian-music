-- Mauritanian Music: artist studio and release workflow foundation.
-- Apply after migrations 0001 and 0002. This is schema only; no new write API is enabled.
PRAGMA foreign_keys = ON;

ALTER TABLE artists ADD COLUMN website_url TEXT NOT NULL DEFAULT '';
ALTER TABLE artists ADD COLUMN instagram_url TEXT NOT NULL DEFAULT '';
ALTER TABLE artists ADD COLUMN youtube_url TEXT NOT NULL DEFAULT '';
ALTER TABLE artists ADD COLUMN profile_updated_at TEXT;

ALTER TABLE albums ADD COLUMN release_type TEXT NOT NULL DEFAULT 'album'
  CHECK (release_type IN ('single', 'ep', 'album', 'compilation'));
ALTER TABLE albums ADD COLUMN status TEXT NOT NULL DEFAULT 'published'
  CHECK (status IN ('draft', 'scheduled', 'published', 'archived'));
ALTER TABLE albums ADD COLUMN scheduled_at TEXT;
ALTER TABLE albums ADD COLUMN published_at TEXT;
ALTER TABLE albums ADD COLUMN updated_at TEXT NOT NULL DEFAULT (datetime('now'));
ALTER TABLE albums ADD COLUMN upc TEXT NOT NULL DEFAULT '';
ALTER TABLE albums ADD COLUMN copyright_line TEXT NOT NULL DEFAULT '';

ALTER TABLE tracks ADD COLUMN track_number INTEGER
  CHECK (track_number IS NULL OR track_number > 0);
ALTER TABLE tracks ADD COLUMN isrc TEXT NOT NULL DEFAULT '';
ALTER TABLE tracks ADD COLUMN explicit_content INTEGER NOT NULL DEFAULT 0
  CHECK (explicit_content IN (0, 1));

CREATE UNIQUE INDEX IF NOT EXISTS idx_tracks_isrc_unique
  ON tracks(isrc) WHERE isrc <> '';
CREATE INDEX IF NOT EXISTS idx_albums_release_status
  ON albums(status, scheduled_at, published_at);
CREATE INDEX IF NOT EXISTS idx_tracks_album_sequence
  ON tracks(album_id, track_number);

-- Artist verification requests are reviewed by platform administrators only.
CREATE TABLE IF NOT EXISTS artist_verification_requests (
  id TEXT PRIMARY KEY,
  artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  submitted_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  evidence_url TEXT NOT NULL DEFAULT '',
  submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TEXT,
  review_note TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_artist_verification_queue
  ON artist_verification_requests(status, submitted_at);
