# Catalogue migration: R2 to D1

## Current source of truth

The live catalogue is currently read from Cloudflare R2 object listings and each object's custom metadata. The audio bytes live in the `mauritanian-music-audio` bucket. The Worker routes `GET /api/tracks`, `POST /api/upload`, and `GET/HEAD /api/audio/:key` use this R2 model.

The development-branch Wrangler configuration declares D1 as binding `DB`, and the Worker health route can test the binding. However, the remote migrations have not yet been applied and the live public catalogue still reads from R2. Do not switch public reads to D1 until an explicit, tested cutover is complete.

## Required mapping

| Existing R2 metadata | Future D1 field |
| --- | --- |
| Object key | `tracks.r2_key` (preserve exactly) |
| Metadata title | `tracks.title` |
| Metadata artist | Resolve to `artists.display_name` and `tracks.artist_id` |
| Metadata genre | `tracks.genre` |
| Metadata language | `tracks.language` |
| Metadata album | Resolve to `albums.title` and `tracks.album_id` where a reliable artist + album match exists |
| Metadata artistCity / artistBio | Artist profile fields |
| Metadata artistInstagram / artistYoutube | Artist profile social-link fields |
| Object content type, size, upload time | Keep available from R2 object headers/listing; do not fabricate relational values |

The current R2 metadata has artist and album names, not stable artist or album IDs. Import tooling must normalize and review name matches, report ambiguous cases, and must not silently merge two different artists with the same display name. Unmatched or ambiguous records remain in R2 and must be reported for manual review.

## Safe import requirements

1. Use the intended D1 database bound as `DB`; do not point test scripts at production by default.
2. Apply migrations 0001, 0002, and 0003 in order, exactly once, using the guarded manual GitHub Actions workflow after the development PR is merged and the Cloudflare secrets are configured.
3. Build a dry-run importer that paginates through the full R2 listing, reads custom metadata, and reports totals, missing metadata, duplicate normalized names, invalid values, and proposed artist/album mappings.
4. Require an explicit confirmation before writing imported records.
5. Use deterministic IDs or a durable mapping table so rerunning the importer is idempotent.
6. Preserve every R2 object key byte-for-byte as `tracks.r2_key`. Never move, rename, overwrite, or delete audio objects during catalogue import.
7. Import only metadata that can be mapped safely. Keep a reconciliation report of imported, skipped, ambiguous, and failed objects.
8. Compare R2 object counts and keys against D1 rows after import. Verify every D1 track points to an existing R2 object.
9. Keep public catalogue reads on R2 until reconciliation passes and a separate cutover is reviewed.
10. Preserve a rollback path to R2-only reads. Rollback must not delete D1 data or R2 objects.

## Cutover and regression requirements

- Switch `GET /api/tracks` to a D1-backed query only after import reconciliation and authorization/publication filtering are tested.
- Keep audio delivery on R2 through the existing `/api/audio/:key` route.
- Keep the existing admin upload route working during the transition. New uploads must be reflected consistently in whichever catalogue source is authoritative.
- Test pagination beyond 1,000 objects, empty metadata, special characters in names, duplicate artist names, missing R2 objects, and albums with incomplete metadata.
- Test that drafts and scheduled releases are never returned by public catalogue queries.
- Compare the public catalogue before and after cutover for track count, title, artist, language, genre, and playable URL.
- Do not enable artist account uploads or release publishing as part of the catalogue migration alone.

## Explicit non-goals

The current D1 binding is configuration only. This plan does not yet import the R2 catalogue, activate account routes, change the public catalogue source, migrate audio bytes, or deploy any code. It is a safety and implementation contract for the later, separately tested catalogue cutover.
