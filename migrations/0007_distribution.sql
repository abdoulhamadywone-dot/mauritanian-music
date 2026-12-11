-- MrMusify: distribution to external platforms (YouTube Music, Spotify...).
-- Artists prepare their release here; an admin validates it and sends it
-- to the distribution partner, then records the store links.
PRAGMA foreign_keys = ON;

ALTER TABLE albums ADD COLUMN phonographic_line TEXT NOT NULL DEFAULT '';
ALTER TABLE albums ADD COLUMN cover_content_type TEXT;
ALTER TABLE albums ADD COLUMN cover_width INTEGER;
ALTER TABLE albums ADD COLUMN cover_height INTEGER;

ALTER TABLE tracks ADD COLUMN songwriters TEXT NOT NULL DEFAULT '';
ALTER TABLE tracks ADD COLUMN producers TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS distribution_requests (
  id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  artist_id TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  requested_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'delivered', 'live', 'rejected', 'cancelled')),
  platforms TEXT NOT NULL DEFAULT '[]',
  rights_confirmed_at TEXT NOT NULL,
  admin_note TEXT NOT NULL DEFAULT '',
  partner_reference TEXT NOT NULL DEFAULT '',
  links TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- At most one request in progress per release.
CREATE UNIQUE INDEX IF NOT EXISTS idx_distribution_active_release
  ON distribution_requests(release_id) WHERE status IN ('pending', 'approved', 'delivered', 'live');
CREATE INDEX IF NOT EXISTS idx_distribution_queue
  ON distribution_requests(status, created_at);
