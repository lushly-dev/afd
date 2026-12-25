# jsonschema 0.64.1

- Date: 2026-12-24
- Area: every other area (dependencies)
- Pull request: on `lush/deps-jsonschema-064`, superseding Dependabot's [#4403](https://github.com/lushly-dev/afd/pull/4403)

The `jsonschema` crate moved from 0.63.2 to 0.64.1 in every Umbel crate that declares it, with
`endpoints/umbel/Cargo.lock` and `endpoints/loam-os/Cargo.lock` together: the Loam OS host builds
Umbel by path, and #4403 failed its `--locked` checks because only Umbel's lockfile moved.

Two changes of the crate reach Umbel's calls, and they are kept as the crate now answers:

- **An external `$ref` inside a `then` or `else` with no `if` beside it** is no longer fetched, so
  a plugin's config schema (`src/plugins/config.rs`) or a `sources-filesystem` pack's
  `data/schema.json` holding one is accepted where it was refused. JSON Schema ignores such a
  branch, so what validates does not change.
- **`multipleOf`** is exact for extreme values, such as numbers past 2^53.

None of Umbel's own schemas has a `then` or `else` without an `if`, and the one `multipleOf` in the
shared vectors is 5.

Verified 2026-12-24 on Windows, on `main` with wit-bindgen 0.64: `cargo clippy --locked` on both
workspaces, the Loam OS tests, and Umbel's workspace tests without the PostgreSQL crates. One test
missed its time limit on a busy machine and passes alone; the pull request has the counts.
