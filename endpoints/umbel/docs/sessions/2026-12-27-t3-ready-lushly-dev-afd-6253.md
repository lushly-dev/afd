# Knowledge code chunk limit, stale-index paging and outline root title

- Date: 2026-12-27
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6253`

Fixed the three faults in [#6253](https://github.com/lushly-dev/afd/issues/6253) across
`endpoints/umbel/plugins/knowledge/src/`:

1. `code/symbols.rs`: record `spans.len() > chunk::MAX_CHUNKS` before truncating `spans` to
   `MAX_CHUNKS` (2,000) and assign it to `chunked.limited`, so `knowledge-index` emits
   `CHUNKS_LIMITED` for shortened code files.
2. `search.rs`: page `cx.doc_changes` in 1,000-entry batches until a short page in `pending()`,
   catching document changes past 1,000 record changes while keeping `head` exact under the
   caller's reader filter. Measured on embedded SQLite (debug build, 5 runs): 7.32 ms median at
   1,000 pending changes and 51.10 ms median at 10,000.
3. `outline.rs`: populate `root.title` and `root.description` from `described.get(collection)`
   for readable root `index.md` files, and fall back to a reader-filtered `doc_get` of
   `<collection>/index` when `prefix`, `after`, or listing caps omit it from `metas`, leaving
   both `null` when restricted or absent.

Verified on 2026-12-27: all three regression tests failed on base `1809dbc4d037` before the
fixes (`report-test-changes.mjs --prove-added` proved the two new cases `failed-as-expected`;
the extended outline test failed with `left: Null, right: "Handbook"`), Finding 1's dedicated
prefix/cursor test was proved `failed-as-expected` on reviewed snapshot `a348bbd2ecb9` via
`findings.mjs prove`, and `umbel-plugin-knowledge` tests (with and without default features),
`cargo fmt`, `cargo clippy`, and `pnpm check` passed. Follow-ups recorded in `STATUS.md`:
`context-bundle` (`plugins/context/src/knowledge.rs:175`) shares the single-page `doc_changes`
pattern, and early-stopping `pending()` on very large backlogs requires a host/SDK
readable-head query.
