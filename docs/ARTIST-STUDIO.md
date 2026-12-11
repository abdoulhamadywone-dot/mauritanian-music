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

The listening app includes a read-only Studio Artiste preview. It selects an artist from the published R2 catalogue and derives published-track, album/EP and language counts, plus a profile-completion checklist from actual metadata. It links to the artist's public profile and filters the catalogue to that artist.

The preview deliberately has no edit, publish, delete, or account controls. It is not authentication and does not grant ownership. These actions remain disabled until secure account sessions, membership checks, email delivery, protected Worker routes, and automated authorization tests exist.

## Current technical status

**Update:** the full workflow is implemented (`src/server/studio.js`, `src/studio.js`) and shown in the Studio when accounts are enabled. The read-only preview described above is still shown while `ACCOUNTS_ENABLED` is `"false"`. The notes below describe the state before this implementation.

- The Wrangler configuration on the development branch declares the Cloudflare D1 database as binding `DB`.
- The Worker health route can report whether the binding exists and whether a simple D1 query succeeds.
- Migrations 0001–0004 are present and pass local SQLite integrity tests.
- The remote D1 migrations have not yet been applied.
- No artist account login, release CRUD endpoints, release scheduler, or verification-review interface is active.
- The public catalogue and audio delivery continue to use R2. No R2 audio objects have been moved or deleted.

Do not expose release status fields as editable until authentication, ownership checks, validation, audit logging and the corresponding API routes have been implemented and tested.

After the PR is merged, apply migrations in this order using the guarded manual GitHub Actions workflow:
1. `0001_catalogue_and_community.sql`
2. `0002_identity_and_artist_ownership.sql`
3. `0003_artist_studio_and_releases.sql`
4. `0004_accounts_activation.sql`

The workflow requires Cloudflare Actions secrets and an exact database-ID confirmation. It applies schema only; it does not deploy the Worker or import the existing R2 catalogue.
