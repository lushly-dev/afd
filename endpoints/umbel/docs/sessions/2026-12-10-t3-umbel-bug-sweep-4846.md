# Umbel bug sweep: the hosted oracle's refreshes run as tasks (#4846)

- Date: 2026-12-10
- Area: phase 5, auth and hosted
- Pull request: [#4849](https://github.com/lushly-dev/afd/pull/4849), on `t3/umbel-bug-sweep-4846`

#4846: `hosted_leaks::oracle::the_space_oracle_both_ways` failed in the merge queue (run
48460447064) when its setup `knowledge-refresh` answered `OUTCOME_UNKNOWN` from `sources-sync`
passing the 25 s `limits.compiled_timeout_ms`. On shadow-3 (12 threads) the same refresh takes
0.4 s alone and at most 1.0 s with all 26 tests of the `Umbel hosted exit` job running at once
(two runs, a temporary timer around each call). So 25 s on the 4-core runner is far more than CPU
alone would give. The CI log does not say what the sync waited on, and the cause is not found.

The fix takes the setup off the deadline, as the issue's "Done when" allows. `hosted_leaks/mod.rs`
now runs the two refreshes of `before_reading` (alpha as ada, beta as bo), the setup every
`hosted_leaks` test does before bo's first reading, as MCP tasks through the balancer. A task has
no compiled-plugin deadline. The new `refreshed` helper polls `tasks/get` every 500 ms for up to
120 s, so it stays far under the default 600 calls a minute, and asserts that the refresh
completed and succeeded. It prints the time of a refresh over 10 s, which libtest shows when the
test fails or runs with `--nocapture`. The refresh in `write_documents` stays a direct call:
in `bo_is_shown_only_that_a_sync_ran_and_when` and the hidden-documents differential it is the
write the test measures, so the direct `tools/call` path is still what they cover. A slow
runner can still fail those at the deadline.

Verified on 2026-12-10: `cargo test --locked -p umbel-first-party --test it -- hosted_leaks::`
passed, 15 of 15, after the review's changes. With a temporary `compiled_timeout_ms = 1` in the
oracle's `[limits]`, both of its refreshes completed, and the test then failed at the next direct call (`memory-remember`,
`OUTCOME_UNKNOWN`). That shows the refreshes no longer depend on the deadline. `cargo fmt` and
`cargo clippy --tests` are clean for `umbel-first-party`.

The rest of the sweep changed nothing in the code:

- #1175 and #4696: no recurrence. 13 `umbel.yml` runs were created from 2026-12-10T02:30Z to
  04:15Z, and the only failure was #4846's own run, which has no `discover response`,
  `handshake failed`, `did not exit`, `exited late` or `still running`.
- #4251: still held by the owner (design in #4726). Not started.
