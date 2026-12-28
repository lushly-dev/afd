# Number search, impossible dates and the bundle's stale-index check

- Date: 2026-12-28
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6264`

Fixed the three faults in [#6264](https://github.com/lushly-dev/afd/issues/6264):

1. `meta.<key>:value` in `store-lexical/src/query.rs` now also reads the value as a `u64` and as
   a finite decimal. tantivy keeps every number in one form (`2.0` as the integer `2`), so the
   query puts the value in that form too: `meta.scale:2.0` and `meta.scale:2` find the same.
2. `is_datetime_with_offset` in `okf/src/frontmatter.rs` keeps its format check and also requires
   a date, time and offset that exist; `:60` seconds are refused. An impossible `stale_after` or `generated.at` is listed in
   `unusable`; a `verified` entry with one is dropped, as any other bad entry is.
3. `context-bundle` reads pages of changes until one is short. The walk
   [#6253](https://github.com/lushly-dev/afd/issues/6253) gave `knowledge-search` moved to
   `umbel_okf::pending`, and both plugins call it. An index that holds nothing asks for one
   change instead, since its answer is `index-empty` whatever the head is.
