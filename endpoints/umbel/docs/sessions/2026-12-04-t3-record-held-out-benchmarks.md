# The retrieval benchmark: the held-out runs from `main`

- Date: 2026-12-04
- Area: every other area
- Pull request: [#4031](https://github.com/lushly-dev/afd/pull/4031), on `t3/record-held-out-benchmarks` (part of [#3697](https://github.com/lushly-dev/afd/issues/3697))

By [the owner's decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7393838656),
a held-out run is made from `main` after the change it measures has landed, and recorded in a
pull request of its own. This is that pull request for [#4028](https://github.com/lushly-dev/afd/pull/4028)'s
TaPaCo v2 split and for slice 4's PAWS-Wiki run, which named the branch commit `2976346a3`.

- **The runs.** Both were made from a clean checkout of `main` at `76d67b52d` with a release
  `umbel-first-party` built from it (SHA-256 `51bd875d…12e63d`), so each line of
  `held-out-runs.jsonl` names a commit on `main`. TaPaCo v2 ran first. The harness refuses a
  dirty tree, and committing its line first would have made the second run name a branch commit
  again, so its line was set aside, the tree restored to `main`'s, and PAWS-Wiki run on that
  tree. The two lines were then put back in run order, each with the SHA-256 the run printed
  added to `RECORDED` in `tests/it/held_out_record.rs`. Neither run showed failures, and the
  `2976346a3` line stays where it is: the file is append-only.
- **The figures**, in STATUS's [Retrieval benchmark](../STATUS.md#retrieval-benchmark):
  TaPaCo v2 held-out, at 5: 0.8686 and at 10: 0.8981 over 8,000 pairs, in 13 minutes 51 seconds;
  PAWS-Wiki held-out, every count equal to the `2976346a3` run's, in 29 minutes 20 seconds. The
  `2976346a3` record is marked superseded, and the follow-up row on how held-out is run is
  closed. Nothing in the harness, the mapping, the split or the host changed.

Verified 2026-12-04: `cargo test --locked -p umbel-bench` (118 passed, among them
`earlier_held_out_lines_never_change` over the four lines, and 3 ignored), `cargo clippy --locked -p umbel-bench
--all-targets -- -D warnings` and `cargo fmt --all --check`.

What remains of #3697: slice 5 (`fused` for `ideas-match`, with an `embed-*` feature forwarded
by `umbel-first-party`) and slice 6 (`ideas-ask`).
