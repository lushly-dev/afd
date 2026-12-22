# Restore an Ideas archive whose pages need each other

- Date: 2026-12-22
- Area: the ideas plugin and its host records
- Pull request: on `t3/ideas-paged-restore` (Closes [#5555](https://github.com/lushly-dev/afd/issues/5555))

`ideas-import` ordered parents before children only within one call and stopped at the first record
whose parent the store refused, so an archive of reworded ideas exported in several pages could not be
restored, however often its pages were imported. Reproduced on `main` at `29b915388` with two reworded
ideas exported with `limit: 6`: each page stopped with `RECORD_ACCESS_TARGET_INVALID`.

A record whose parent is missing or not readable is now left out and counted in `waiting`, with a
`RECORDS_WAITING` warning, and the import goes on. The store still decides inside each put's own
transaction, so nothing is written without its parents, and one answer covers a missing and an
unreadable parent (#3417). Any other refusal still stops the import. The export, the page size, the
store and the metadata are unchanged. The [specification](../plugins/ideas/spec.md) has the decisions
as P-1 to P-4, and the plugin's README says that pages may need more than one round.

Verified on 2026-12-22 with `cargo test --locked -p umbel-plugin-ideas` (133 integration and 4 unit
tests passed) and `cargo clippy --locked -p umbel-plugin-ideas --all-targets -- -D warnings`. The new
tests in `tests/it/archive.rs` and the changed orphan check in `tests/it/review_stage.rs` fail without
the change, but for the malformed parent among many, which holds a refusal `main` already gave. The
pull request records the full gates.
