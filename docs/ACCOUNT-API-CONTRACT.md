# Account and artist API contract (planned)

## Status

This document defines the implementation contract for a future authenticated artist workspace. **None of these account or artist-management endpoints are active today.** The current Worker continues to expose the existing public catalogue/audio routes and the token-protected upload route only.

Do not add browser-side mock authentication or expose write controls until the server-side checks below are implemented and tested.

## Authentication routes

| Method and route | Purpose | Required behavior |
| --- | --- | --- |
| POST /api/auth/register | Create a pending account | Normalize email; validate password; return the same neutral response for duplicate and new addresses; send a one-time verification link. |
| POST /api/auth/verify-email | Verify an address | Accept a high-entropy one-time token; atomically mark it used; reject expired, reused, or unknown tokens. |
| POST /api/auth/login | Start a session | Verify the password hash; reject pending/suspended accounts without disclosing account state; rotate/create a session token. |
| GET /api/auth/session | Read current session | Return only safe account fields and current artist memberships; never return hashes or raw session tokens. |
| POST /api/auth/logout | End a session | Revoke the current session server-side and expire the cookie. |
| POST /api/auth/forgot-password | Request password reset | Always return a neutral response; rate-limit and send a one-time reset link only when appropriate. |
| POST /api/auth/reset-password | Set a new password | Atomically consume the reset token, update the password hash, revoke all existing sessions, and require a fresh login. |

## Artist-management routes

Every route below requires an active authenticated account and a server-side membership check. The artist ID must come from a validated route parameter, never from a client-supplied owner claim.

| Method and route | Permission | Purpose |
| --- | --- | --- |
| GET /api/artist/:artistId/studio | owner or editor | Return only that artist's editable profile and release data. |
| PATCH /api/artist/:artistId/profile | owner or editor | Update biography, city, website and social links. |
| POST /api/artist/:artistId/releases | owner or editor | Create a draft single, EP, album or compilation. |
| PATCH /api/artist/:artistId/releases/:releaseId | owner or editor | Update draft metadata and track order. |
| POST /api/artist/:artistId/releases/:releaseId/publish | owner or editor | Validate the complete release, then publish or schedule it. |
| POST /api/artist/:artistId/invitations | owner only | Invite an editor using a hashed, expiring one-time token. |
| POST /api/artist/:artistId/invitations/:inviteId/accept | invited account | Accept a valid invitation for the matching normalized email. |
| POST /api/artist/:artistId/verification-requests | owner or editor | Submit evidence for administrator review. |
| GET /api/admin/artist-verification-requests | platform admin only | List requests awaiting review. |
| POST /api/admin/artist-verification-requests/:requestId/review | platform admin only | Approve or reject with an audit entry. |

Editors cannot transfer ownership, invite owners, or change verification status. Artist verification is never self-approved.

## Request and response rules

- Accept JSON only for metadata routes; enforce a small documented body-size limit and reject unknown or malformed fields.
- Normalize email addresses consistently before uniqueness checks and invitation matching.
- Trim and length-limit all text fields. Validate website and social links as HTTPS URLs; do not accept javascript:, data:, or arbitrary HTML.
- Validate release types, status transitions, track numbers, UPC/ISRC formats and scheduled timestamps on the server.
- Use prepared D1 statements. Never interpolate user input into SQL.
- Return a consistent JSON error shape with an appropriate HTTP status; do not expose stack traces, SQL details, password validity, or whether an email is registered.
- Keep public catalogue responses separate from private Studio responses. Draft and archived releases must never leak into public catalogue queries.

## Session and request protections

- Generate cryptographically random session and one-time tokens. Store only token hashes in D1.
- Use a Secure, HttpOnly, SameSite cookie with a narrow path and a bounded expiry. Rotate sessions on login and privilege changes; revoke them on logout, password reset and suspension.
- Require CSRF protection on every state-changing cookie-authenticated request. Validate the Origin against the configured application origin; reject missing or unexpected origins where browser requests are expected.
- Rate-limit registration, login, verification, password reset, invitations, uploads and verification submissions. Use a shared server-side limiter, not browser-only counters.
- Use generic responses for login, registration and password-reset flows to reduce account enumeration.
- Record security-relevant actions (login failures where appropriate, password changes, invitation creation/acceptance, membership changes, release publication and verification decisions) without logging passwords, raw tokens or secret values.
- Re-check account status, session validity and artist membership on every protected request. Do not rely on hidden buttons or client-side role values.

## Email delivery and configuration

The Worker must use a configured email provider for verification, reset and invitation messages. Store provider credentials as Cloudflare Worker secrets. Never commit credentials or ask the site owner to paste them into chat. Email links must use the configured canonical application origin and one-time tokens; never put a reusable session token in a URL.

## Required tests before activation

1. Registration duplicate-address behavior and email normalization.
2. Expired, reused, malformed and unknown verification/reset/invitation tokens.
3. Session expiry, rotation, logout, password-reset revocation and suspended-account rejection.
4. CSRF and invalid-Origin rejection on every state-changing route.
5. Rate-limit behavior and generic responses that do not reveal account existence.
6. Cross-artist access denial, cross-account access denial and owner/editor permission boundaries.
7. Draft/archived release privacy and publication validation.
8. Verification approval restricted to platform administrators, with an audit record.
9. Existing public R2 catalogue, upload and audio range playback regression tests.

Only after these tests pass should the read-only Studio preview be replaced with active account and release-management controls.
