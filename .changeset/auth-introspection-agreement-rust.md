---
"afd-rust": minor
---

### Breaking changes

- **`JwtVerifier::with_introspection` returns `Result`** ([#3928](https://github.com/lushly-dev/afd/issues/3928)). It refuses an introspection verifier whose `TokenVerifier::rules` accept another `resource`, `require_bound_tokens` or `scope_qualifier` than the JWT verifier's, with `AuthConfigError::InvalidOption` naming the setting, as TypeScript and Python already do. Before, a server could publish one scope qualifier while introspection stripped another. A host verifier that says no rules is accepted as before. Migrate by adding `?` (or `.unwrap()` in tests) after the call.

### Changed

- **`Authorization::new` takes the verifier's scope qualifier and bound-token rule as the metadata's defaults** ([#3928](https://github.com/lushly-dev/afd/issues/3928)), as TypeScript's `createMcpHandler` and Python's `create_auth_layer` do. A `ProtectedResource` with no `scope_qualifier`, given a verifier whose rules set one, now publishes the verifier's instead of failing configuration. One that never called `with_bound_tokens_required`, given a verifier that requires bound tokens, now publishes `tls_client_certificate_bound_access_tokens: true` instead of failing. A qualifier or binding rule that differs from the verifier's, a qualifier set on the metadata alone included, is still refused. Because the binding rule now remembers whether it was set, a `ProtectedResource` that called `with_bound_tokens_required(false)` no longer compares equal (`PartialEq`) to one that never called it, though both publish the same document on their own.
