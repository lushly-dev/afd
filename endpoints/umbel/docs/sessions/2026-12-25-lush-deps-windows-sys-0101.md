# windows-sys 0.101

- Date: 2026-12-25
- Area: every other area (dependencies)
- Pull request: on `lush/deps-windows-sys-0101`, superseding Dependabot's [#4404](https://github.com/lushly-dev/afd/pull/4404)

`umbel-windows` moved from `windows-sys` 0.61.2 to 0.101.0, with `endpoints/umbel/Cargo.lock` and
`endpoints/loam-os/Cargo.lock` together: the Loam OS host builds the crate by path, from its own
lockfile. Other dependencies still hold older `windows-sys` versions in both lockfiles.

`FILE_DISPOSITION_INFO.DeleteFile` is now a `u8` where it was a `bool`, so `delete_by_handle`
(`windows/src/delete.rs`) passes 1. The struct is still one byte, so Windows receives the same
value. Every other call, struct and constant the crate imports is unchanged, and no behaviour
changes.

Verified 2026-12-25 on Windows: `cargo clippy --locked` on both workspaces, the Loam OS tests, and
Umbel's workspace tests without the PostgreSQL crates. Thirteen `umbel-first-party` tests failed
while the machine stalled and passed in a rerun; the pull request has the counts. Left to CI: Linux,
the PostgreSQL backends and the Rust 1.97 check.
