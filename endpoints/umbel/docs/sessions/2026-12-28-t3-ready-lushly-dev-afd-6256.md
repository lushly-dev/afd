# Shared deployments agree across local paths, secret names and member order

- Date: 2026-12-28
- Area: phase 6, backends
- Pull request: [#6334](https://github.com/lushly-dev/afd/pull/6334) (Closes [#6256](https://github.com/lushly-dev/afd/issues/6256))

Two servers of one `shared` deployment refused each other (`deployment.config`) when they differed
only in where a certificate or the gateway's keys are stored, in a secret's variable name, or in
the order of a group's members. `Config::canonical_peer_json` normalised all of that and then added
`policyVersion`, the hash of `[auth]` and `[access]` as written.

- `policyVersion` is no longer in the peer digest. `Config::policy_version` and every principal's
  `policyVersion` are unchanged.
- The digest payload is version 12, so a version 11 server and a version 12 server refuse each
  other. Stop every server of a shared deployment before starting the new build.
- The raw hash also caught any key the projection forgot. `peer_digest.rs` now names every field of
  the `[auth]` and `[access]` structures or hashes the whole structure, so a new one cannot be missed, and
  `deployment_config_digest_covers_every_auth_and_access_setting` changes each setting in turn. Two
  are not isolated there: `verify` changes together with the `introspection` table it needs, and an
  issuer's alias was checked by reading only.

Checked: no `[auth]` or `[access]` setting was missing from the digest. Verified on 2026-12-28 with
`cargo test -p umbel --features store-postgres --lib -- config_digest:: peer_digest::`; the pull
request lists the rest. Left as it was: the digest still holds the `bearer_env` name of a plugin or
an HTTP model, which are outside `[auth]` and `[access]`.
