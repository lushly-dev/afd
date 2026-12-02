# Auth profiles: the shapes (step U1)

- Date: 2026-12-02
- Area: phase 5, auth and hosted
- Pull request: [#3796](https://github.com/lushly-dev/afd/pull/3796), on `lush/umbel-auth-profiles-u1`

Step U1 of the [auth profiles specification](../phases/5-auth-hosted/auth-profiles.spec.md), the second pull request
of [#3624](https://github.com/lushly-dev/afd/issues/3624): the keys, presets and record shapes, with nothing acting
on them yet.

- Configuration version 9 (D236) reads `auth.scope_qualifier`; an issuer's `preset`, `audience`, `token_types`,
  `token_id_claim`, `client_id_claim` and `scope_claims` (`ClaimProfileConfig`, defaults today's rules); and a person
  login's `scopes`, `claims_supported_check` and declared `assurance` rules. Versions 5 to 8 refuse each with "needs
  config_version = 9" (`is_v9_key`). Every rule of 3.2 and 6.1 is checked at open naming its key. The reading lives
  in a new `src/workspace/auth_profiles.rs`, keeping `hosted.rs` under its frozen size ceiling.
- `src/auth/presets.rs` holds `better-auth` and `entra` as data. A preset fills only what the file leaves out and
  records each key it filled (`preset_filled`) for step U4's doctor; `entra` fills `[auth] scope_qualifier` from
  `http.public_url` and leaves `max_token_lifetime_s` alone (D203).
- `umbel_store::Evidence` and the `declared` assurance (`Assurance::declared`, `with_evidence`), admitted at envelope
  version 4 only, with a shared conformance case; `AssuranceLevel::Declared`, last; the SDK re-exports `Evidence`.
- The schemas: person decision version 2's optional `evidence`, envelope version 4's `declared` assurance,
  principal version 1's `declared` `humanPresent`, workspace configuration version 9's keys, and three examples.

Fail closed until U3: a login with declared rules only fails `auth.person` and its ID tokens are refused at return,
both pinned by tests in `src/person/oidc.rs`. `umbel_sdk::PersonDecision.evidence` waits for U3, since adding it would
change a plugin's test in a host pull request. These readings, and the others the text left open, are the
specification's [amendments from step U1](../phases/5-auth-hosted/auth-profiles.spec.md#amendments-from-step-u1).

A review round then tightened the shapes: `verified_levels` takes `declared` from version 9 only; the ID-token guard
compares `audience` with the login client ids only when `token_types` admits `JWT`; a preset's `services` and the
qualifier default reach introspected access-token issuers; mode `gateway` refuses a profiled issuer that leaves
`access_tokens` out by its own rule first; `scopes` lose their length cap; the `declared` assurance checks its
`namespace` and `authTime` as the schema does and refuses `evidence: null`; and the record lane's decision check and
the PostgreSQL certification count (212 space cases) follow the new conformance case. The amendments say each.

Verified 2026-12-02, under `umask 022`: `cargo test --test it` for `auth_profiles_config`, `schemas`, `config_v5` to
`config_v9`, `person_*`, `doctor_auth` and `auth_*`; `cargo test --lib`; `cargo test -p umbel-store`,
`-p umbel-store-embedded` and `-p umbel-sdk`; `cargo clippy` for the workspace and the library's feature sets;
`cargo fmt --check`; `cargo check -p umbel-store-postgres --all-targets` (its tests need PostgreSQL and were not run);
`node scripts/check-doc-lines.mjs` and `node scripts/check-doc-links.mjs`. Left: U2 (tokens), U3 (the person page)
and U4 (the doctor).
