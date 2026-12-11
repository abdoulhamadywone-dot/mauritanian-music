# Account and artist API contract

## Status

All routes below are implemented in `src/server/auth.js` and `src/server/studio.js`, and covered by `scripts/test-accounts.test.mjs`. They respond only when `ACCOUNTS_ENABLED` is `"true"` and D1 is bound; registration, password reset and invitations additionally require email delivery (`RESEND_API_KEY`, `EMAIL_FROM`, `APP_ORIGIN`). Activation steps: `docs/ACCOUNTS-ACTIVATION.md`.

Implementation notes and additions to the original plan:

- Invitation acceptance is `POST /api/studio/invitations/accept` with `{ "token" }` (the emailed one-time token identifies the invitation).
- Additional routes: `POST /api/studio/artists` (create a profile; the creator becomes owner), `GET /api/studio/releases/:id`, `DELETE /api/studio/releases/:id` (drafts only), `POST /api/studio/releases/:id/tracks` (audio upload, metadata in `X-Track-*` headers, URI-encoded when `X-Metadata-Encoding: uri`), `PATCH`/`DELETE /api/studio/tracks/:id` (drafts only), `GET /api/studio/tracks/:id/audio` (private preview), `POST /api/studio/releases/:id/unschedule` and `/restore`, `DELETE /api/studio/artists/:id/invitations/:inviteId`.
- CSRF protection: every mutation requires an `Origin` equal to the site origin (or `APP_ORIGIN`) and, except audio uploads, a JSON body.
- Platform administrators are flagged by `users.is_platform_admin` (migration 0004), set only with `wrangler d1 execute`.
- Scheduled releases are published by the Worker cron trigger (`*/5 * * * *`) with a single conditional `UPDATE … WHERE status = 'scheduled' AND scheduled_at <= now`, so a release cannot be published twice.

## Common request and data rules

- All account and artist-management routes require HTTPS.
- Accept JSON only, enforce a documented small body-size limit, and use strict field allowlists.
- Normalize email addresses consistently; use generic responses so callers cannot discover whether an address is registered.
- Hash passwords with a dedicated, versioned password-hashing configuration. Never log passwords, raw session tokens, verification tokens, reset tokens, or invitation tokens.
- Generate cryptographically random session and one-time tokens; store only cryptographic hashes of tokens in D1.
- Use prepared D1 statements. Validate IDs, enum values, lengths, URLs, and state transitions on the server.
- Every artist-owned read or write must check active membership in D1. Browser visibility and client-supplied role claims are never authorization.
- Keep public catalogue responses separate from private Studio responses. Draft and archived releases must never leak into public catalogue queries.
- Add audit records for sensitive account, membership, release, and verification actions without storing secrets.

## Identity routes

| Method and path | Purpose | Required protections |
| --- | --- | --- |
| POST /api/auth/register | Create a pending account and send verification | Rate limit; password policy; generic response; hashed one-time token |
| POST /api/auth/login | Authenticate and issue a session cookie | Rate limit; generic failure response; active and verified account |
| POST /api/auth/logout | Revoke current session | CSRF and Origin validation |
| GET /api/auth/session | Return minimal current-account summary | Valid, unexpired, non-revoked session |
| POST /api/auth/verify-email | Consume verification token | Hash lookup; expiry; atomic one-time use |
| POST /api/auth/resend-verification | Send another verification email | Generic response; cooldown; rate limit |
| POST /api/auth/forgot-password | Start password reset | Generic response; rate limit; no account disclosure |
| POST /api/auth/reset-password | Change password using reset token | Hash lookup; expiry; atomic one-time use; revoke all sessions |
| POST /api/auth/change-password | Change password for signed-in user | Current password check; CSRF; rotate/revoke sessions |

## Artist workspace routes

All routes require an active, verified account and server-side membership checks for the target artist.

| Method and path | Purpose | Authorization |
| --- | --- | --- |
| GET /api/studio/artists | List artists the account may manage | Any active membership |
| GET /api/studio/artists/:artistId | Read managed artist profile | Any active membership |
| PATCH /api/studio/artists/:artistId | Update profile and HTTPS social links | Owner or editor |
| GET /api/studio/artists/:artistId/releases | List releases and their states | Owner or editor |
| POST /api/studio/artists/:artistId/releases | Create a draft single, EP, album, or compilation | Owner or editor |
| PATCH /api/studio/releases/:releaseId | Update a draft release | Owner or editor; verify release belongs to artist |
| POST /api/studio/releases/:releaseId/submit | Validate and publish or schedule a release | Owner or editor; enforce release workflow |
| POST /api/studio/releases/:releaseId/archive | Archive a release | Owner or editor; preserve audit history |
| POST /api/studio/artists/:artistId/invitations | Invite an editor | Owner only |
| POST /api/studio/invitations/:inviteId/accept | Accept an invitation | Matching verified email; one-time token |
| DELETE /api/studio/artists/:artistId/members/:userId | Remove an editor | Owner only; prevent loss of final owner |
| POST /api/studio/artists/:artistId/verification-requests | Submit verification evidence | Owner or editor |
| GET /api/admin/verification-requests | Review verification queue | Platform administrator only |
| POST /api/admin/verification-requests/:requestId/review | Approve or reject request | Platform administrator only |

Editors cannot invite members, transfer ownership, or review verification. Artist verification is never self-approved. An owner cannot be removed as the final owner without a safe ownership transfer.

## Session, CSRF, and abuse protections

- Session cookies use Secure, HttpOnly, SameSite=Lax or stricter, Path=/, and a bounded expiry.
- Rotate session identifiers after login and privilege changes. Revoke sessions on logout, password reset, and account suspension.
- Mutating cookie-authenticated requests require a valid Origin and CSRF protection. Reject cross-origin state changes.
- Apply server-side per-IP and per-account rate limits to registration, login, verification, reset, invitations, uploads, and verification submissions.
- Re-check account status, session validity, and artist membership on every protected request.
- Return consistent JSON errors; do not expose stack traces, SQL details, password validity, or account existence.
- Never put reusable session tokens in URLs.

## Release lifecycle

Allowed transitions:

- draft -> scheduled
- draft -> published
- scheduled -> published
- scheduled -> draft (cancel schedule)
- published -> archived
- archived -> draft (restore for editing)

The server must reject all other transitions. A scheduled release remains private before its publication time. A scheduler must re-check status and due time transactionally before publishing; a client-provided timestamp is never proof that a release is due.

Before publication, validate the artist, title, supported release type, track ordering, required audio objects, and metadata. Validate UPC/ISRC values and uniqueness when supplied. Preserve explicit-content status on every track.

## Email delivery

Verification, password reset, and invitations require a configured email provider. Provider credentials belong in Cloudflare Worker secrets, never in Git, browser code, D1 rows, or chat messages. Email links must use a configured canonical application origin and one-time random tokens. Do not enable registration until delivery, expiry, replay, and failure behavior are tested.

## Required security and regression tests

- Registration normalization and duplicate-address behavior.
- Expired, malformed, replayed, and already-used verification/reset/invitation tokens.
- Session expiry, rotation, logout revocation, password-reset revocation, and suspended-account rejection.
- CSRF and invalid/missing Origin rejection for every mutation.
- Rate limits and generic responses that do not reveal account existence.
- User A cannot read or modify User B's artist, release, track, or invitation.
- Editors cannot invite members, transfer ownership, or review verification.
- Owners cannot remove the final owner without a safe ownership transfer.
- Non-admin users cannot approve or reject verification requests.
- Scheduled releases remain private until due and cannot be published twice.
- Invalid URLs, oversized bodies, unexpected fields, and SQL injection payloads are rejected safely.
- Existing public R2 catalogue, upload, and audio range playback continue to work.

## Activation checklist

1. Create Cloudflare D1 and bind it as DB; record the database ID in Wrangler configuration.
2. Apply migrations 0001 to 0004 once, in order, to the intended database.
3. Configure an email provider secret and canonical application origin.
4. Implement identity routes and security middleware.
5. Implement membership-checked Studio routes and the release state machine.
6. Add automated tests for every required security case above.
7. Review logs, rate limits, backup/restore, and operational recovery.
8. Only after all checks pass, enable registration and replace the read-only Studio preview.

## Existing platform compatibility

R2 audio objects and current playback URLs are unchanged. The admin upload-token flow still works. Studio uploads are R2 objects with `customMetadata.source = "studio"`; the public catalogue and `/api/audio/*` expose them only when their release is `published` in D1, and hide them if D1 cannot be queried.
