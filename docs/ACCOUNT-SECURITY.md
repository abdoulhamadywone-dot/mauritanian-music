# Account and artist-space security plan

## Current status

The D1 migrations prepare the data model for user accounts, sessions, email verification, password reset, artist ownership, invitations, release management, and a minimal security audit trail. The development-branch Wrangler configuration declares D1 as `DB`, but the remote migrations have not yet been applied.

**Update:** the server-side routes, sessions, CSRF checks, rate limits, email delivery and membership checks are now implemented and tested (`scripts/test-accounts.test.mjs`). They stay disabled until `ACCOUNTS_ENABLED` is set to `"true"` after the activation steps in `docs/ACCOUNTS-ACTIVATION.md`. Passwords use PBKDF2-HMAC-SHA256 with 100 000 iterations (the Workers maximum) and a per-user random salt, in a versioned format.

## Identity model

- Each account has a normalized unique email address and a password hash. Never store plaintext passwords.
- Password hashing must use a dedicated password-hashing algorithm such as PBKDF2 through Web Crypto with a strong, versioned work factor, or a reputable maintained password-hashing implementation compatible with Workers. Do not use a fast general-purpose hash such as plain SHA-256 for passwords.
- Verification and password-reset links must use cryptographically random one-time tokens. Store only a hash of each token, enforce short expiry, and mark tokens used atomically.
- Sessions must use high-entropy random bearer tokens. Store only token hashes in D1. Deliver sessions only in Secure, HttpOnly, SameSite cookies; rotate on login and privilege changes; revoke on logout, password reset, and account suspension.
- Rate-limit registration, login, verification, reset, and invitation endpoints. Avoid revealing whether an email address has an account.
- Add CSRF protection for state-changing cookie-authenticated requests, validate Origin, and use strict input limits.

## Artist ownership and permissions

- An artist profile is owned by one or more explicit rows in `artist_memberships`.
- `owner` can manage the artist's profile, releases, and team invitations. `editor` can manage profile content and releases but cannot transfer ownership or invite owners.
- Every profile, album, and track mutation must check the authenticated user’s membership on the server. Hiding buttons in the browser is not authorization.
- Artist verification remains administrator-only. Never let an artist set their own `verified` flag.
- Validate social links as HTTPS URLs and render user-provided text as escaped text, never raw HTML.

## Required rollout before enabling accounts

1. Merge the reviewed development PR only after the complete feature batch and CI checks are ready.
2. Apply D1 migrations 0001 to 0004 to the intended remote database using the guarded manual GitHub Actions workflow. The workflow requires the Cloudflare account ID and a D1-scoped API token in GitHub Actions secrets, plus a matching database-ID confirmation.
3. Implement and test account routes, cookie sessions, CSRF, rate limits, verification and reset delivery.
4. Configure an email delivery provider and store its API credential as a Worker secret, never in source code.
5. Implement artist membership checks for every profile, album, and track write route.
6. Add tests for expired/reused tokens, revoked sessions, cross-account access, suspended accounts, and role boundaries.
7. Only then expose registration and the artist dashboard as active features.

## Existing audio storage

R2 remains the audio-file store. These schema changes do not move, overwrite, or delete audio objects. Existing upload/playback endpoints continue to use the current admin upload token until a separately reviewed artist-upload authorization flow replaces it.
