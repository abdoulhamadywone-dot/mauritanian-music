-- MrMusify: a "treasurer" can pay artists with their own account (no admin key),
-- and the monthly payout cycle is tracked so reminders are sent only once.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS platform_roles (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('treasurer')),
  granted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, role)
);

-- One row per closed month: when the "to pay" list was sent and the reminder.
CREATE TABLE IF NOT EXISTS payout_runs (
  month TEXT PRIMARY KEY CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  payable_mru REAL NOT NULL DEFAULT 0,
  artist_count INTEGER NOT NULL DEFAULT 0,
  notified_at TEXT,
  reminded_at TEXT
);

-- Who recorded each payment (admin key = NULL, treasurer = their user id).
ALTER TABLE artist_payouts ADD COLUMN recorded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
