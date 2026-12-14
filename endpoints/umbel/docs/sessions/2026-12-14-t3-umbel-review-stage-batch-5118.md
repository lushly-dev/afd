# Batch `ideas-review-stage` writes and reads (#5118)

- Date: 2026-12-14
- Area: the Ideas plugin
- Pull request: [#5138](https://github.com/lushly-dev/afd/pull/5138), on `t3/umbel-review-apply-5118`

Fixes [#5118](https://github.com/lushly-dev/afd/issues/5118). Comparing the failing Windows
plugins merge group job (`151320424072`) with the passing job (`151296815880`) showed the
500-proposal `ideas-review-stage` call in
`review_apply::hundreds_of_proposals_are_staged_in_one_call_and_confirmed_in_groups_at_a_terminal`
missing the 25,000 ms `limits.compiled_timeout_ms` deadline by 66 ms under slower Windows runner
load (and by 5 ms in PR #5043 job `150945268084`).

Profiling the 500-proposal stage on Linux debug under full `umbel-plugin-ideas` suite load
isolated 3,500+ sequential host calls and 501 separate `synchronous = FULL` write transactions
(`5.26 s` total: `1.84 s` writes, `1.70 s` validation/staged-on checks, `1.15 s` redundant
digest reads, `0.49 s` idempotency reads).

- **Batched writes (`src/review/stage.rs`):** Sends the new review and staged proposals through
  `Cx::record_put_many` in chunks of `HOST_PUTS_MAX` (256), turning 501 transactions into 2.
  Replaced proposals are unstaged in `record_put_many` chunks for every draft whose put succeeded,
  preserving consistency on partial-batch refusals before returning the first refusal.
- **Batched reads (`src/review/mod.rs`, `src/review/stage.rs`, `src/review/parts.rs`):**
  Batches `staged_on` in `MAX_KEY_VALUES` (64) chunks with an empty-staged shortcut, prefetches
  existing proposals (for keyed batches), live ideas, and held wordings in bounded scans, and
  seeds `parts::Ideas` from the ideas and held wordings already read so digest computation makes
  no redundant reads.
- **Tests (`tests/it/review_stage.rs`):** Covers `record_put_many` batching and 256-put chunking,
  keyed replay and key-reuse conflict above the prefetch threshold, multi-chunk `staged_on_many`
  conflict past 64 ideas, prefetch-path affirmed refusal, and partial-batch refusal unstaging.
  The 500-proposal single call, confirmation groups of 25, and 25,000 ms deadline are unchanged.

Local profile on Linux debug dropped 500-proposal `ideas-review-stage` from `4.41 s` standalone
(`5.26 s` under parallel suite load) to `0.76 s`. Repeated Windows CI verification runs are
recorded in the pull request.
