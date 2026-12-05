---
"afd-python": minor
---

### Added

- **Per-issuer JWT claim profiles and the scope qualifier** (`spec/authorization.md` M3.2, M3.3, M5 to M7; [#3623](https://github.com/lushly-dev/afd/issues/3623), step A4):
  - `ClaimProfile(token_types=("at+jwt",), audience=None, token_id_claim="jti", client_id_claim="client_id", scope_claims=("scope",))` is frozen. Every setting left out is RFC 9068's rule, and an invalid one raises `ValueError` naming it. `DEFAULT_CLAIM_PROFILE` and the types `TokenType`, `TokenIdClaim`, `ClientIdClaim` and `ScopeClaim` are exported from `afd.server`.
  - `JwtIssuer(profile=...)` verifies an issuer's tokens under its profile, and `check_jws_header` and `check_claims` take it as a last `profile` argument:
    - **Audience:** a profile's `audience` is compared byte for byte, and `credentials.resource` stays the resource.
    - **ID-token guard:** a profile that admits `JWT` refuses a token that has no scope claim, or that carries `nonce`, `at_hash` or `c_hash`.
    - **`typ`:** the comparison now folds ASCII case only.
  - `scope_qualifier` on `create_token_rules` (and `TokenRules`) strips a qualifier from each granted scope, introspection included; `parse_scope_claim` takes it as a `qualifier` argument.
  - `scope_qualifier` on `create_protected_resource` (and `ProtectedResource`) prefixes it to every published scope: `scopes_supported`, both challenges' `scope=`, the 403's and `INSUFFICIENT_SCOPE`'s suggestions, `details.scopes` and the JSON-RPC `data.scopes`. `ProtectedResource.published_scopes(scopes)` gives scopes as the resource publishes them.
  - `McpAuthOptions.scope_qualifier` defaults to the verifier's. A value given is validated and must agree with the verifier's.
  - A `JwtVerifier` refuses an introspection verifier whose qualifier differs from its own.
  - Without a profile or a qualifier, nothing changes.
  - Every case of `spec/vectors/authorization.json` runs, with none skipped: `test_authorization_cases.py` loads every section but `principalBindings`, which `test_principal_binding.py` loads.
- **`authorization` profile 1.1:** `PYTHON_SUPPORTED_PROFILES["authorization"]` is `"1.1"`, so `_meta["dev.afd/contract"]` advertises `authorization` at 1.1.
