-- MrMusify: more public links on artist profiles. Distributors ask for them
-- before approving a label for YouTube Content ID (official videos, verified
-- store profiles, active social networks).
ALTER TABLE artists ADD COLUMN tiktok_url TEXT NOT NULL DEFAULT '';
ALTER TABLE artists ADD COLUMN facebook_url TEXT NOT NULL DEFAULT '';
ALTER TABLE artists ADD COLUMN spotify_url TEXT NOT NULL DEFAULT '';
ALTER TABLE artists ADD COLUMN apple_music_url TEXT NOT NULL DEFAULT '';
ALTER TABLE artists ADD COLUMN audiomack_url TEXT NOT NULL DEFAULT '';
ALTER TABLE artists ADD COLUMN boomplay_url TEXT NOT NULL DEFAULT '';
