---
"@lushly-dev/afd-auth": patch
---

Fix five faults in `@lushly-dev/afd-auth` (#6216):

- `SessionSync.readRefreshLock()` now treats corrupted non-JSON values in `localStorage` as no live lock rather than storage unavailability, so cross-tab lock acquisition overwrites them and resumes mutual exclusion.
- `auth-sign-in` (`watchAuthState`) now tracks an `unauthenticated` emission during `adapter.signIn()` and fails with `PROVIDER_ERROR` after a short grace window if no post-sign-in session fetch starts, rather than waiting out the full `signInTimeoutMs` and returning `SIGN_IN_PENDING`.
- `BetterAuthSessionAdapter.dispose()` now cleans up and settles any in-flight `refresh()` (during `refetch()` or while waiting for the store to settle) and prevents post-disposal state updates.
- `BetterAuthAdapter` `sessions.revokeSession('others' | 'all')` now clears cached session handle-to-token mappings so revoked handles cannot be replayed without re-listing.
- `MockDirectory` now prevents an `admin` from inviting an `owner` or removing an `owner`, matching Better Auth's organization role rules.
