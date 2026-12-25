# Four Umbel sweep defects: scan names, hook metadata type, dotted successor, empty page cursor

- Date: 2026-12-24
- Area: every other area (scan, hook, okf, knowledge)
- Pull request: on `t3/bug-sweep-afd-umbel`

Four defects filed by the sweep, each fixed with the failing test its issue attached, kept in the
crate's single `tests/it` binary (or `scan/tests/scan.rs`, the scan crate's one test file):

- [#5765](https://github.com/lushly-dev/afd/issues/5765): `scan_schema_descriptions` now knows
  when it is in a map of named schemas (`properties`, `patternProperties`, `$defs`,
  `definitions`, `dependentSchemas`, `dependencies`), so a property called `default`,
  `examples`, `enum` or `const` is scanned; the values of those keywords in a schema are still
  not.
- [#5761](https://github.com/lushly-dev/afd/issues/5761): `umbel-hook import` reads `type`
  directly under a top-level `metadata:`, the form Claude Code writes now; a top-level `type`
  wins. The phase 3 specification (10.5 and step 9's details) says so.
- [#5743](https://github.com/lushly-dev/afd/issues/5743): `umbel_okf::links::successor` takes a
  value that starts with a collection as a document id, so `handbook/release-1.2` names its
  document. A `#`, `?` or `%` escape in it is still read as in a link, as on the base. The graph
  now drops a successor no edge can hold (a control character, say) instead of refusing the whole
  index run, which the base already did for an undotted one. A space indexed before this change
  gains the new `supersedes` edges only for documents that change, or with
  `knowledge-index rebuild=true`; `knowledge-stale` reads the successor at once.
- [#5717](https://github.com/lushly-dev/afd/issues/5717): `knowledge-list`, `knowledge-stale`,
  `knowledge-proposal-list` and `knowledge-outline` over a collection keep the caller's cursor when
  the budget leaves room for no entry, with a warning that asks for a larger budget. A first page
  with room for none returns its first entry anyway, so AFD's own check refuses it as
  `OUTPUT_BUDGET_EXCEEDED` with `actualBytes`, `maxBytes` and its recovery. `knowledge-changes`
  already kept its cursor; it now gives the same warning and first page. The phase 2
  specification (8.6) says so.

The sweep's fifth issue, [#5744](https://github.com/lushly-dev/afd/issues/5744) (memory
masking), moved to a later change that reworks masking as a whole; the memory plugin is unchanged
here.

Verified 2026-12-24 on macOS: each regression test failed on the base sources and passed with the
fix, and the controls passed on both;
`cargo test --locked --no-fail-fast -p umbel-scan -p umbel-hook -p umbel-okf -p umbel-plugin-knowledge
-p umbel-plugin-curator` passed; the PR's test plan has the rest.
