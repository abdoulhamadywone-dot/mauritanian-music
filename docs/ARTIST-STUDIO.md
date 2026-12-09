# Artist studio and release workflow

## Scope

Migration `0003_artist_studio_and_releases.sql` extends the D1 model for an eventual artist workspace. It adds:
- Public artist website and social-link fields.
- Album release type (single, EP, album, compilation), lifecycle status, scheduling and publication timestamps, UPC and copyright line.
- Track sequence number, ISRC and explicit-content flag.
- An administrator-reviewed artist verification request queue.

Existing album rows default to `published` to preserve their current meaning. Existing tracks remain unchanged; new optional fields are empty or unset.

## Release workflow intended for the artist workspace

1. An authenticated artist owner/editor creates a draft album or single.
2. The artist adds tracks, assigns track numbers, language, ISRC and explicit-content information.
3. The artist reviews the release details and artwork.
4. The artist publishes immediately or schedules a release.
5. Server-side authorization checks the artist membership and role on every operation.
6. Only platform administrators can approve or reject verification requests.

## Current interface preview

The listening app now includes a read-only Studio Artiste preview. It selects an artist from the published R2 catalogue and derives published-track, album/EP and language counts, plus a profile-completion checklist from actual metadata. It links to the artist's public profile and filters the catalogue to that artist.

The preview deliberately has no edit, publish, delete, or account controls. It is not authentication and does not grant ownership. These actions remain disabled until secure account sessions, membership checks and protected Worker routes exist.

## Not active yet

This migration is a data-model preparation only. The Worker currently has no D1 binding, no artist account login, no release CRUD endpoints, no scheduler, and no verification-review interface. Do not expose the release status fields as editable until authentication, ownership checks, validation, audit logging and the corresponding API routes have been implemented and tested.

Apply migrations in this order after D1 is created and bound as `DB`:
1. `0001_catalogue_and_community.sql`
2. `0002_identity_and_artist_ownership.sql`
3. `0003_artist_studio_and_releases.sql`
