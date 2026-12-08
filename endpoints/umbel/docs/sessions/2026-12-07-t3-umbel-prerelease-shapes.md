# The migrator's fixtures, phase 7 step 1's first pull request

- Date: 2026-12-07
- Area: phase 7, distribution and guides
- Pull request: the fixtures pull request for [#1931](https://github.com/lushly-dev/afd/issues/1931), on `t3/umbel-prerelease-shapes`

The owner approved the phase 7 specification ([#4519](https://github.com/lushly-dev/afd/pull/4519))
on 2026-12-07 and answered its question 10 (D259): each collapsed shape takes the number after its
highest, not 1. Step 1 is two pull requests; this is the first, the fixtures, with no change to
the host.

`endpoints/umbel/tests/fixtures/migrate/` holds one frozen input per old version of each shape the
collapse retires, and `index.json` names which fixture holds each version and how it was made:
configurations 1 to 9 and manifests 1 to 8 from their fullest schema examples; a workspace
(`shapes`) whose journal holds events of versions 0 to 4, projected by this host with envelopes
0 to 4, with D233's version 3 plugin event at access `["space"]` (read by its writer, bob, and not
by `local`), a version 3 plugin event with no principal, which nobody reads, proposals 1 to 4 and
memory records 1 and 2 (envelope 4 from a declared login) written through the store, and a cursor
file; cursor strings 0 and 1 (`shapes/cursors.json`, version 1 sealed under that workspace's key);
and principals and locators, which only cross the wire, as their schema examples. The preview
fixture is the workspace the released `umbel-first-party 0.1.0-preview.0` wrote (downloaded,
checked against `SHA256SUMS` and its attestation), with that binary's own reads of it;
`make-preview.sh` records the commands.

`tests/it/migrate_fixtures.rs` fails when a version `SCHEMA_SURFACES` lists for a collapsing shape
has no fixture, or when a shape gains a second version without being listed as collapsing, and
holds each fixture to `reads.json`, what this host, the last before the collapse, reads of it.
`first-party/tests/it/migrate_preview.rs` does the same for the preview, which enables the
compiled `ideas` and `knowledge` plugins: the host crate may not depend on plugins
(`pnpm check:boundaries`), so that test lives in the first-party crate. Its reads equal the
released binary's own, but for `workspace-show`'s host fields, which the oracle leaves out.
Configurations 2 to 6 enable plugins this test host cannot load, so their reads come from a copy
without the `[plugins]` tables. The fixtures' README says how the migrator's tests compare.

Checked on 2026-12-07 with `cargo test --locked -p umbel --test it migrate_fixtures` (5 passed,
the generator ignored) and `cargo test --locked -p umbel-first-party --test it migrate_preview`
(1 passed); deleting an `index.json` entry or editing a `reads.json` fails them.

Left: the collapse and the migrator, step 1's second pull request. STATUS.md's phase 7 rows are
#4519's to change, so this pull request leaves them.
