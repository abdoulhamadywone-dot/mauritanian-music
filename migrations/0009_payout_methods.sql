-- MrMusify: how each artist wants to be paid (mobile money in Mauritania).
-- Only an owner of the artist profile can set it; every change is emailed to
-- all owners so a hijacked account cannot silently redirect payments.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS artist_payout_methods (
  artist_id TEXT PRIMARY KEY REFERENCES artists(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('bankily', 'masrvi', 'sedad', 'click', 'bimbank')),
  phone TEXT NOT NULL CHECK (length(phone) = 8 AND phone GLOB '[234][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'),
  holder_name TEXT NOT NULL CHECK (length(holder_name) BETWEEN 2 AND 120),
  updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
