---
"afd-python": patch
---

### Fixed

- **`auth-sign-in` fails quickly with `PROVIDER_ERROR` when the provider reports no session during `adapter.sign_in()`** ([#6296](https://github.com/lushly-dev/afd/issues/6296)). `_AuthStateWatcher` now remembers the last settled state emitted while `sign_in()` is running and applies the same 100 ms provisional grace window as TypeScript (`@lushly-dev/afd-auth`), so a provider reporting no session during sign-in fails with non-retryable `PROVIDER_ERROR` instead of returning `SIGN_IN_PENDING` after the full `sign_in_timeout_ms` limit, while a stale `unauthenticated` emission followed by a post-sign-in `loading` or `authenticated` transition still succeeds.
