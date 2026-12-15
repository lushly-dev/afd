# Share AFD Server Card HTTP helpers with Umbel discovery

- Date: 2026-12-14
- Area: every other area
- Issue: [#5221](https://github.com/lushly-dev/afd/issues/5221)
- Pull request: [#5234](https://github.com/lushly-dev/afd/pull/5234), on `t3/share-rust-http-helpers`

Exported `PublicDocument`, `compute_etag`, `etag_matches_bytes`,
`apply_public_cors_headers`, `plain_text_error`, `reject_disallowed_host`,
`reject_disallowed_host_strict`, and `reject_oversized_body` from
`afd::server::card` and `afd::server` (with `ServerError::InvalidPublicDocument`
and Rust changeset `.changeset/server-card-shared-helpers-rust.md`). Refactored
`endpoints/umbel/src/surfaces/http/discovery.rs` (`AiCatalog`) to delegate to
`PublicDocument`, `reject_disallowed_host_strict`, and `reject_oversized_body`,
removing ~410 duplicated lines while preserving Umbel's stricter fail-closed
empty `allowed_hosts` rule in OAuth mode.

Verified on 2026-12-14:
- `packages/rust`: full `rust.yml` local matrix (`cargo fmt --check`,
  `cargo clippy --locked --all-targets` across default, `--no-default-features`,
  `server`, `--no-default-features --features server`, `server-auth`, and
  `--no-default-features --features frontmatter` with `-D warnings`,
  `cargo doc --locked --all-features --no-deps` with `-D warnings`, and
  `cargo test --locked --no-fail-fast` across all feature sets).
- `endpoints/umbel`: `cargo fmt --all --check`, `cargo clippy --locked -p umbel`
  (default and `--no-default-features`, `-D warnings`),
  `cargo test --locked -p umbel --lib` (543 passed, 1 ignored), and
  `cargo test --locked -p umbel --test it -- discovery::` (9 passed).
- `pnpm check` (all 32 checks green, including `release-tracks` and `doc-lines`).
