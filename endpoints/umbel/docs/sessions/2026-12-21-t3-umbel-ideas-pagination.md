# Fix Umbel Ideas export explicit-limit pagination boundary

- Date: 2026-12-21
- Area: the ideas plugin and its host records
- Pull request: on `t3/umbel-ideas-pagination` (Closes [#5489](https://github.com/lushly-dev/afd/issues/5489); PR number omitted under single-push delivery without post-PR fold or extra commit)

`ideas-export` previously stopped its `fill()` loop as soon as `items.len() == limit`. When the
final record of a kind filled the page (`page.next` was `None`), `fill()` incremented `kind` and
returned a trailing continuation cursor (for example `"2:"`) without checking whether later kinds
held any records. Following that cursor yielded an empty final page carrying the manifest, which
`ideas-import` rejects because `items` requires at least one entry.

`fill()` in `endpoints/umbel/plugins/ideas/src/archive.rs` now probes remaining kinds with
`page_of(..., None, 1)` whenever the loop exits on a kind boundary (`after.is_none()`), stopping
at the first nonempty kind or advancing to `KINDS.len()` so `next` is `None` and the final
nonempty page carries the manifest once. Combined with #5548's byte-budget fitting in `export()`,
a shortened refill that ends at the last record gains the manifest once (or steps down when the
manifest exceeds budget + headroom), budgets one byte too small for a single record fail with
`OUTPUT_BUDGET_EXCEEDED`, and genuinely empty archives still return `items: []` with the
zero-count manifest and no `next`.

Verified on 2026-12-21 against `origin/main` (including #5548) with
`cargo test --locked -p umbel-plugin-ideas --no-fail-fast` (126 integration tests and 4 unit tests
passed, including the red-reproduced explicit-limit, later-kinds, tight-budget, and
shortened-refill-gains-manifest tests plus the empty-archive test pinning existing zero-record
export behavior in `tests/it/archive.rs`), `cargo fmt --all --check`,
`cargo clippy --locked -p umbel-plugin-ideas --all-targets -- -D warnings`, and
`node scripts/report-test-changes.mjs --prove-added`.
