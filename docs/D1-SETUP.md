# Cloudflare D1 — Mauritanian Music

This repository contains the first database migration at `migrations/0001_catalogue_and_community.sql`.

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
3. Apply this migration with Wrangler: `npx wrangler d1 migrations apply <DATABASE_NAME> --remote`.
4. Add server routes that use prepared statements and validate every input.
5. Add authentication and ownership checks before enabling user-specific writes.

Apply migrations in numerical order: `0001_catalogue_and_community.sql`, `0002_identity_and_artist_ownership.sql`, then `0003_artist_studio_and_releases.sql`.

See `docs/ARTIST-STUDIO.md` for the future artist workspace and release workflow. See `docs/ACCOUNT-SECURITY.md` for the required account, session, verification, password-reset, and artist-ownership security design. Migration 0002 only creates the schema; it does not activate authentication.

The current application continues to use R2 as its audio source. This migration does not move or delete any audio files and does not change the existing upload/playback API.
