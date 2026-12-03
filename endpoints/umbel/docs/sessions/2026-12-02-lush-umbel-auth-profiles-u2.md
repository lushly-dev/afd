# Auth profiles: tokens (step U2)

- Date: 2026-12-02
- Area: phase 5, auth and hosted
- Pull request: [#3904](https://github.com/lushly-dev/afd/pull/3904), on `lush/umbel-auth-profiles-u2`

Step U2 of the [auth profiles specification](../phases/5-auth-hosted/auth-profiles.spec.md), following A2 ([#3857](https://github.com/lushly-dev/afd/pull/3857)) and U1 ([#3796](https://github.com/lushly-dev/afd/pull/3796)):

- `src/auth/verifier.rs`: `token_rules` attaches `auth.scope_qualifier` to AFD's `TokenRules` when configured (which also applies to `Introspector` via `check_introspection`), and `HostVerifier::from_config` converts each JWT access-token issuer's `ClaimProfileConfig` into `afd::server::auth::ClaimProfile` and passes it to `JwtIssuer::with_profile`.
- `src/surfaces/http.rs`: `protected_resource` attaches `auth.scope_qualifier` to AFD's `ProtectedResource`, qualifying `scopes_supported`, 401 and 403 `WWW-Authenticate` challenges (including layer 6's `TokenGate`), and AFD's `INSUFFICIENT_SCOPE` responses.
- `src/auth/scope_gate.rs`: `insufficient_scope` prefixes missing scopes with `auth.scope_qualifier` in mode `oauth` (leaving mode `gateway` and mode `none` bare) so registry-side `INSUFFICIENT_SCOPE` matches AFD's published scopes.
- `tests/it/auth_profiles_tokens.rs`: end-to-end HTTP tests with `umbel-testkit-idp` covering Entra-shaped person (`oid`, `scp` + `roles`, qualified and bare scopes) and app-only (`idtyp = "app"`) tokens, explicit `appid` / multi-`typ` / custom-qualifier profiles, ID-token and profile-mismatch refusals, qualified metadata / 401 / 403 (`TokenGate` and AFD pre-dispatch) / `INSUFFICIENT_SCOPE`, introspected opaque tokens with `scope_qualifier`, default-profile issuers refusing Entra-shaped tokens as before, and `auth.scope_qualifier` diagnostic mismatch reporting on an injected verifier.

Verified 2026-12-02: `cargo fmt --all --check`, `cargo clippy --locked -p umbel --all-targets -- -D warnings`, `cargo clippy --locked -p umbel --lib --no-default-features -- -D warnings`, `cargo test --locked -p umbel --lib`, `cargo test --locked -p umbel --test it -- auth_ scope_gate`, `cargo test --locked -p umbel --test it_logs auth_tokens`, `pnpm check`, `node scripts/check-doc-lines.mjs`, and `node scripts/check-doc-links.mjs`. Left on [#3624](https://github.com/lushly-dev/afd/issues/3624): U3 (the person page) and U4 (doctor and presets).
