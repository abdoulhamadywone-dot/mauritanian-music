-- Mauritanian Music: account activation support.
-- Apply after migrations 0001, 0002 and 0003.
-- Adds server-side rate limiting storage, the platform-administrator flag,
-- invitation revocation and the link between a studio track and its R2 object.
PRAGMA foreign_keys = ON;

-- Fixed-window counters used by the Worker to throttle sensitive routes
-- (registration, login, password reset, invitations, uploads...).
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);

-- Platform administrators review artist verification requests.
-- Never settable through the API: grant it manually with wrangler d1 execute.
ALTER TABLE users ADD COLUMN is_platform_admin INTEGER NOT NULL DEFAULT 0
  CHECK (is_platform_admin IN (0, 1));

ALTER TABLE artist_invites ADD COLUMN revoked_at TEXT;

-- Size and content type of the uploaded studio audio object, for display
-- and for validating a release before publication.
ALTER TABLE tracks ADD COLUMN audio_size INTEGER;
ALTER TABLE tracks ADD COLUMN audio_content_type TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_artist_invites_artist ON artist_invites(artist_id, created_at DESC);
