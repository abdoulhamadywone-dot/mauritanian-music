-- Monetisation: qualified listens, advertising campaigns, ad revenue sharing
-- with artists and payout bookkeeping. Amounts are in Mauritanian ouguiya (MRU).
--
-- Artists are identified by an "artist key":
--   artist:<artists.id>   for tracks released from the Artist Studio
--   name:<normalised name> for tracks uploaded from the admin page
-- An empty artist key means the revenue is not attributed to any artist.

-- Platform settings editable from the admin page.
CREATE TABLE IF NOT EXISTS monetisation_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- One ticket per started playback. A listen only counts when the ticket is
-- completed at least 30 seconds after it was issued (checked on the server).
CREATE TABLE IF NOT EXISTS listen_tickets (
  id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  artist_key TEXT NOT NULL DEFAULT '',
  artist_name TEXT NOT NULL DEFAULT '',
  device_hash TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_listen_tickets_started ON listen_tickets(started_at);

-- Per-device daily counters used for anti-fraud caps (pseudonymous hash, no IP).
CREATE TABLE IF NOT EXISTS device_daily_counters (
  day TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  counter TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, device_hash, counter)
);

-- Qualified listens aggregated per day and per track.
CREATE TABLE IF NOT EXISTS track_listens_daily (
  day TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  artist_key TEXT NOT NULL DEFAULT '',
  artist_name TEXT NOT NULL DEFAULT '',
  listens INTEGER NOT NULL DEFAULT 0 CHECK (listens >= 0),
  PRIMARY KEY (day, r2_key)
);
CREATE INDEX IF NOT EXISTS idx_track_listens_artist ON track_listens_daily(artist_key, day);

-- Advertising campaigns sold by the platform. Each impression is worth
-- price_mru / target_impressions; a campaign ends once its target is reached.
CREATE TABLE IF NOT EXISTS ad_campaigns (
  id TEXT PRIMARY KEY,
  advertiser TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('audio', 'banner')),
  media_key TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL,
  link_url TEXT,
  price_mru INTEGER NOT NULL CHECK (price_mru >= 0),
  target_impressions INTEGER NOT NULL CHECK (target_impressions > 0),
  impressions INTEGER NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  clicks INTEGER NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'ended')),
  starts_on TEXT,
  ends_on TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (impressions <= target_impressions)
);
CREATE INDEX IF NOT EXISTS idx_ad_campaigns_serving ON ad_campaigns(kind, status);

-- One ticket per served ad, tied to the track playing (or about to play).
CREATE TABLE IF NOT EXISTS ad_tickets (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL DEFAULT '',
  artist_key TEXT NOT NULL DEFAULT '',
  artist_name TEXT NOT NULL DEFAULT '',
  device_hash TEXT NOT NULL,
  served_at INTEGER NOT NULL,
  counted_at INTEGER,
  clicked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ad_tickets_served ON ad_tickets(served_at);

-- Counted impressions aggregated per day, campaign and attributed track.
CREATE TABLE IF NOT EXISTS ad_impressions_daily (
  day TEXT NOT NULL,
  campaign_id TEXT NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL DEFAULT '',
  artist_key TEXT NOT NULL DEFAULT '',
  artist_name TEXT NOT NULL DEFAULT '',
  impressions INTEGER NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  PRIMARY KEY (day, campaign_id, r2_key)
);
CREATE INDEX IF NOT EXISTS idx_ad_impressions_artist ON ad_impressions_daily(artist_key, day);

-- Payments made to artists (recorded by the admin after a mobile money transfer).
CREATE TABLE IF NOT EXISTS artist_payouts (
  id TEXT PRIMARY KEY,
  artist_key TEXT NOT NULL CHECK (artist_key <> ''),
  artist_name TEXT NOT NULL,
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  amount_mru REAL NOT NULL CHECK (amount_mru > 0),
  method TEXT NOT NULL,
  reference TEXT NOT NULL DEFAULT '',
  paid_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_artist_payouts_artist ON artist_payouts(artist_key, month);
