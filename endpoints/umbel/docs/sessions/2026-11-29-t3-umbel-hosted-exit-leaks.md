# Phase 5's hosted exit: the trace-id leaks fixed and the sync's signals accepted

- Date: 2026-11-29
- Area: phase 5, auth and hosted
- Issues: [#3297](https://github.com/lushly-dev/afd/issues/3297) fixed; [#3295](https://github.com/lushly-dev/afd/issues/3295)
  accepted by the owner, on `t3/umbel-hosted-exit-leaks` ([#3449](https://github.com/lushly-dev/afd/pull/3449))

Of the four ignored cases step 12's hosted leak probes left, #3297's two now run unignored, and #3295's became
a case that holds the accepted signal to its exact form. #3296 was fixed in parallel by
[#3446](https://github.com/lushly-dev/afd/pull/3446) (item 11 of the step 12 amendments). This branch had its own
#3296 fix; once #3446 merged first, the branch was rebuilt on `main` without it. Phase 5 still waits on
[#3415](https://github.com/lushly-dev/afd/issues/3415) and [#3406](https://github.com/lushly-dev/afd/issues/3406).
The choices are in the phase 5 specification's
[Amendments from #3295 and #3297](../phases/5-auth-hosted/spec.md#amendments-from-3295-and-3297-what-a-sealed-caller-is-shown-of-others-events).

- **#3297.** In Umbel, `event-list` shows a sealed caller no trace id of an event another principal wrote. That
  covers the batch item's `-<index>`. In AFD core, kept small at the owner's direction: the Rust MCP server's
  `trace_id` is `<prefix>-<32 hex>` from `getrandom`, with no clock or counter. When no random source can be
  read, the call is refused. Three unit tests in `server/router.rs` cover it. Batch item ids keep
  `<batch>-<index>`: the batch vectors of every language read it. TypeScript's and Python's server trace ids
  carry a clock and a random part, with no counter, so no parity follow-up is filed.
- **#3295** was accepted by the owner. The sync's time and the run's own `sources-sync` and `knowledge-index`
  events describe the operator's source tree, not another principal's document. The events name their actor,
  which the owner accepted too. Its ignored case became `bo_is_shown_only_that_a_sync_ran_and_when`, which holds
  the signal to exactly that form. It also checks that `beta`'s `lastSync.at` stays put.

Review: GPT-6.2 Astra high and Opus 5.5 high, then focused Opus 5.5 high passes. The record is in #3449.
Trace ids on stored records' provenance (`memory-show` and the knowledge reads) went to #3406.

Checked 2026-11-29 (see #3449's test plan): `cargo test --test it -- hosted_leaks` in `first-party`, all cases with
none ignored, and `cargo test --features server --lib trace_id_tests` in `packages/rust`.
