---
"afd-rust": minor
---

### Added

- **Per-issuer JWT claim profiles and scope qualifier (`server-auth` feature; `spec/authorization.md` M3.2, M3.3, M5–M7; [#3623](https://github.com/lushly-dev/afd/issues/3623)):**
  - `ClaimProfile` (`with_token_types`, `with_audience`, `with_token_id_claim`, `with_client_id_claim`, `with_scope_claims`) with enums `TokenType::{AtJwt, Jwt}`, `TokenIdClaim::{Jti, Uti}`, `ClientIdClaim::{ClientId, Azp, Appid}`, and `ScopeClaim::{Scope, Scp, Roles}` (all defaulting to RFC 9068 rules; rejecting empty sets, duplicates, or out-of-range values with `AuthConfigError`).
  - `JwtIssuer::with_profile` and sibling verification functions `check_jws_header_for`, `check_claims_for`, and `parse_scope_claim_with_qualifier` (existing `check_jws_header`, `check_claims`, and `parse_scope_claim` keep their signatures and apply the default profile). When a profile admits `TokenType::Jwt`, rule 7 requires at least one configured scope claim to be present and rejects `nonce`, `at_hash`, and `c_hash` with `RuleCode::Claims`.
  - `TokenRules::with_scope_qualifier` and `ProtectedResource::with_scope_qualifier`: strips the optional qualifier on verification (across `scope`, `scp`, `roles`, and `check_introspection`, dropping a token equal to the qualifier alone before deduplication and limit counting) and prefixes it on published scopes (`scopes_supported`, 401/403 `WWW-Authenticate` challenges, 403 suggestions, and `INSUFFICIENT_SCOPE` `details.scopes` / JSON-RPC `data.scopes`), keeping internal scope decisions bare.
  - All 217 shared vectors in `spec/vectors/authorization.json` now run in `tests/authorization_cases.rs` with zero skips, alongside signed-token and end-to-end bearer-layer tests in `tests/auth_verifier.rs` and `tests/server_auth.rs`.
