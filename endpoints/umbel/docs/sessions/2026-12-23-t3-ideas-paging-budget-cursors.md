# Fix Umbel Ideas two-item budget fallback and export cursor validation

- Date: 2026-12-23
- Area: the ideas plugin and its host records
- Pull request: on `t3/ideas-paging-budget-cursors` (Closes [#5554](https://github.com/lushly-dev/afd/issues/5554))

Fixed two Ideas paging defects and updated the `ideas-import` manifest description per
[#5554](https://github.com/lushly-dev/afd/issues/5554#issuecomment-7979290671):

1. **Two-item page budget fallback (`ideas-find`, `ideas-export`)**: When a full page missed the
   256-byte metadata headroom (`#546`) and shortening reached one item without fitting, the
   shortened page could be larger than the full page because of its `RESULTS_LIMITED` warning and
   continuation cursor. Reproduced on `main` at `e12ec74892cb`: `ideas-find` on `"Mulch."` and
   `"Prune."` measured `575` B full vs `577` B shortened (`OUTPUT_BUDGET_EXCEEDED` at budget `575`);
   `ideas-export` on two review records (`after: "2:"`, `limit: 2`) measured `479` B full vs `484` B
   shortened (`OUTPUT_BUDGET_EXCEEDED` at budget `479`). Exposed `budget::size` as `pub(crate)` and
   updated both handlers to return the full page when the one-item shortened page does not fit with
   headroom and is at least as large as the full page, preserving the accurate item count and
   last-page flag in `ideas-export`'s log.
2. **Export cursor validation (`ideas-export`)**: Extracted `find::refused_cursor` so `ideas-export`
   shares `ideas-find`'s `RECORD_QUERY_INVALID` cursor mapping to `VALIDATION_ERROR` on `after` when
   the caller passed an inner cursor (`"1:zzz"` and wrong-order cursors alongside `"9:"` and `"x"`),
   while leaving all other host/service errors (`RECORD_LANE_STALE`, non-cursor
   `RECORD_QUERY_INVALID`, `STORE_BUSY`, `NOT_GRANTED`) intact.
3. **`ideas-import` manifest description**: Updated `endpoints/umbel/plugins/ideas/umbel-plugin.toml`
   to explain that records whose parents have not arrived are left out and listed in `waiting`, and
   are picked up when the pages are imported again, without changing import behavior (`#5555`,
   `#3417`).

Verified on 2026-12-23 with `umbel-plugin-ideas` tests, clippy, fmt, `pnpm check`, and
`report-test-changes.mjs --prove-added`. The pull request records the full gate results.
