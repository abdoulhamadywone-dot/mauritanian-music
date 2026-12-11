-- Content categories (music, slam, podcast, humour, religious) chosen by the
-- creator for each release, and each member's "what I don't want to see".
-- Existing releases are music.
ALTER TABLE albums ADD COLUMN category TEXT NOT NULL DEFAULT 'music'
  CHECK (category IN ('music', 'slam', 'podcast', 'humour', 'religious'));

-- Comma-separated categories the member hides ('' = sees everything).
ALTER TABLE users ADD COLUMN hidden_categories TEXT NOT NULL DEFAULT '';
-- 1 once the member answered the question (or chose "see everything").
ALTER TABLE users ADD COLUMN content_preferences_set INTEGER NOT NULL DEFAULT 0
  CHECK (content_preferences_set IN (0, 1));
