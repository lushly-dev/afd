# Authorize knowledge-index contributions by supplied version (#3391)

- Date: 2026-11-29
- Area: phase 5, auth and hosted
- Pull request: [#3476](https://github.com/lushly-dev/afd/pull/3476), on `t3/umbel-bug-sweep`

Fixed [#3391](https://github.com/lushly-dev/afd/issues/3391): `knowledge-index` previously authorized
a sealed caller's totals and listed ids using `doc_changes` over `(from, to]`, accepting an earlier
readable `Delete` at an id as sufficient to include a later private version's derived chunks, graph
nodes/edges/links, code/degraded counts, and `"indexed"` change label.

`endpoints/umbel/plugins/knowledge/src/index.rs` now records on each `Contribution` what supplied it
in step 4 (`Supplied::Document(AccessSet)` or `Supplied::Removed`), fetches the caller's reader
tokens once via `cx.reader_tokens(space)`, and classifies each touched document in a single
`readable_view` pass. A derived document contribution is included (`Visible::Indexed { rev }`) only
when the supplied version's `AccessSet` admits the caller, and each store's sealed totals and
warning details are gated against that store's pre-run applied revision (`AppliedBefore`) using the
caller's latest readable change revision `rev`. When the supplied version is private or absent and
the caller's latest readable change in `(from, to]` is a deletion, only that readable removal
(`Visible::Removed { rev }`) is counted and reported as `"removed"`, with zero content counts.
Unsealed warning details (`CODE_PARSE_DEGRADED`, `CHUNKS_LIMITED`) authorize the supplied version
directly against the caller's tokens under the existing 20-entry cap.

Regressions added:
- `endpoints/umbel/first-party/tests/it/exact_filtering.rs`: differential tests for a readable
  deletion followed by a private recreation (markdown with chunks/links, degraded code, symbol code,
  both incremental and `rebuild: true`), and for crash-recovery retry after a graph commit with an
  intervening private rewrite.
- `endpoints/umbel/plugins/knowledge/tests/it/index.rs`: unsealed `ids` check for readable deletion
  followed by private recreation, and bounded unsealed `CODE_PARSE_DEGRADED` warning details when
  the window ends on a private put and derives a later public version.
- `endpoints/umbel/plugins/knowledge/src/index.rs`: unit tests for `classify` and `readable_ids`.

Also stress-tested [#1175](https://github.com/lushly-dev/afd/issues/1175) on Linux x64 (`30/30` runs,
`1,110` `plugin_mounted::` executions at `2bbb2d264` with `--test-threads=16`, zero handshake
failures), recorded the result on `#1175`, and released its claim per the issue's criteria.
