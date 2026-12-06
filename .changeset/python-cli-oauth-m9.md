---
"afd-python": minor
---

### Added

- **CLI OAuth 2.1 client** ([`spec/authorization.md`](../spec/authorization.md#m9-the-oauth-client-cli), [#2491](https://github.com/lushly-dev/afd/issues/2491)): `afd auth` (`login`, `status`, `refresh`, `logout`) implementing M9: RFC 9728 protected-resource and RFC 8414 / OIDC Discovery authorization-server metadata discovery with HTTPS/loopback transport security and redirect/size caps; Client ID Metadata Document (CIMD) and pre-registered client flows (with explicit `--issuer` / `AFD_OAUTH_ISSUER` binding for confidential client secrets); authorization code flow with PKCE (`S256`), constant-time `state` check, RFC 9207 `iss` verification, and loopback `127.0.0.1` callback listener; separate owner-only token store (`tokens.json`, `0600`/`0700` on POSIX and restricted SDDL DACL on Windows, atomic writes, cross-process lockfile, refresh rotation); URL, header, and secret redaction; transparent bearer attachment, expiry refresh, reactive 401 retry, and 403 `insufficient_scope` step-up hints across Streamable HTTP `connect`, `tools`, `call`, `batch`, `validate`, and `shell` (refusing automatic attachment on derived routes such as `afd stream` and legacy `sse`/`http`). Loads all 7 sections of `spec/vectors/authorization-client.json` in `python/tests/test_oauth_cases.py`.
