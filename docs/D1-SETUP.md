# Cloudflare D1 — Mauritanian Music

This repository contains three ordered D1 migrations: catalogue/community (0001), identity/artist ownership (0002), and artist studio/releases (0003).

## What the schema prepares

- Artist profiles, biographies, location, language, and verification status.
- Albums linked to artists.
- Tracks linked to R2 objects, artists, and albums.
- Public/private playlists and ordered playlist tracks.
- User favorites and artist follows.

## Important security boundary

The schema is a data foundation, not an authentication system. Do not expose write endpoints for playlists, favorites, artist profiles, or verification until user identity is established and authorization is checked on the server. Artist verification must remain an administrator-controlled action.

## Activation checklist

1. Create a Cloudflare D1 database for the Mauritanian Music Worker.
2. Bind it in the Worker configuration using the binding name `DB` and the database ID supplied by Cloudflare.
3. Apply migrations in numerical order: `0001_catalogue_and_community.sql`, `0002_identity_and_artist_ownership.sql`, then `0003_artist_studio_and_releases.sql`.
4. Add server routes that use prepared statements and validate every input.
5. Add authentication and ownership checks before enabling user-specific writes.

See `docs/ARTIST-STUDIO.md` for the future artist workspace, `docs/ACCOUNT-SECURITY.md` for account/session security, and `docs/ACCOUNT-API-CONTRACT.md` for the planned routes, role boundaries, release state machine, and required security tests. See `docs/CATALOGUE-R2-D1-SYNC.md` before importing the existing R2 catalogue. These documents are implementation requirements, not active APIs. The migrations only create schema; they do not activate authentication.

The current application continues to use R2 as its audio source. These migrations do not move or delete audio files and do not change the existing upload/playback API.

## Local migration checks

Run the repeatable SQLite schema and constraint checks with Python 3 (standard library only):

```bash
python3 scripts/test-migrations.py
```

This validates that all three migrations apply in order, expected tables exist, representative valid records can be inserted, invalid role/release/track values are rejected, non-empty ISRC values are unique, and artist deletion cascades to albums. This local check does not apply migrations to Cloudflare D1.
