# Refuse symlinked per-space streams in workspace migrate (#5159)

- Date: 2026-12-14
- Area: every other area
- Pull request: [#5166](https://github.com/lushly-dev/afd/pull/5166), on `t3/journal-symlink-refusal-tests`

Closes [#5159](https://github.com/lushly-dev/afd/issues/5159), the follow-up raised by the review
of [#5108](https://github.com/lushly-dev/afd/pull/5108).

- `streams::stream` in `endpoints/umbel/src/commands/collapse/streams.rs` now checks both
  `state/spaces/<space>/` and `state/spaces/<space>/events.jsonl` with `fs::symlink_metadata`
  instead of `path.is_file()`, refusing live or dangling symbolic links with `linked()`
  (`WORKSPACE_UNHEALTHY`, matching the journal refusal) before backup and before rewriting, and
  surfacing non-`NotFound` metadata errors through `super::io`.
- `migrate_fixtures::a_linked_space_folder_or_stream_is_refused_and_nothing_changes` in
  `endpoints/umbel/tests/it/migrate_fixtures.rs` reproduces the failure on `main`
  (`--prove-added`: `failed-as-expected`) and verifies refusal with the journal error, untouched
  workspace and target snapshots, preserved links, no backup created, and an ordinary-stream
  passing control.

Verified 2026-12-14 on Node 26.13.1: `pnpm check` (31/31), `cargo fmt --all --check`,
`cargo clippy --locked` (`-p umbel --all-targets`, `--features store-postgres --all-targets`,
`--lib --no-default-features --features store-postgres`), `cargo test --locked -p umbel --lib`
(539 passed, 1 ignored), `migrate_fixtures::` (21 passed, 1 ignored) and
`umbel-first-party` `migrate_preview::` (1 passed). `wasm32-wasip2`, PostgreSQL backend suites,
Loam and Specimen run in CI.
