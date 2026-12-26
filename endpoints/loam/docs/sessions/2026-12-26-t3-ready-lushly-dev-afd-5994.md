# Single-pass desktop store list queries

- Date: 2026-12-26
- Area: phase 6, hosts and distribution
- Pull request: on `t3/ready-lushly-dev-afd-5994`, for [#5994](https://github.com/lushly-dev/afd/issues/5994)

`endpoints/loam/packages/desktop/src-tauri/src/store_query.rs` ran three separate scans over
`records` for each filtered list (`EXISTS` for candidates, `count(*)`, and `SELECT value ... LIMIT OFFSET`),
and SQLite's query flattener duplicated nested `json_valid` and key-verdict subqueries inside each
scan.

- **Single-pass filtered queries:** Replaced the nested subqueries and three-query sequence with one
  direct `SELECT <bitmask>, value FROM records WHERE tbl = ?1 ORDER BY id` pass. Each key maps to
  `0` (match), `2` (candidate), or `4` (no match) and combines by bitwise OR so no-match (`>= 4`)
  always dominates candidate (`2`), keeping one `json_valid`, one `json_type(value)`, and one
  evaluation per key. Rust counts matches and collects only the requested page on the fly; if a
  candidate appears after a match was already dropped for paging, it re-runs the same cached
  statement unpaged with `complete: false`.
- **Direct unfiltered queries:** Empty-filter queries bypass JSON1 and `EXISTS` completely, using a
  single direct `SELECT value` when unpaged, a single `SELECT count(*)` when `limit == Some(0)` or
  `offset >= total`, and direct `count(*)` plus `LIMIT/OFFSET` when paged.

Verified on 2026-12-26 on Linux by paired 2,000-row benchmarks (3.20x–4.26x faster on filtered paged
lists in `store_harness`, 2.32x–3.06x in `-O2` `node:sqlite`), `cargo test --locked`,
`cargo clippy --locked --all-targets -- -D warnings`, and `pnpm -F @lushly-dev/loam-desktop test:store`
(72/72 including the `queryRows` differential suite).
