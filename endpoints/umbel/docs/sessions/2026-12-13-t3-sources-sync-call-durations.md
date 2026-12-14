# sources-sync's host services timed in the hosted leak tests (#4854, first step)

- Date: 2026-12-13
- Area: phase 5, auth and hosted
- Pull request: [#5115](https://github.com/lushly-dev/afd/pull/5115), on `t3/sources-sync-call-durations`

[#4854](https://github.com/lushly-dev/afd/issues/4854) asks where `sources-sync` spends the 25 s of
`limits.compiled_timeout_ms` when a hosted test's `knowledge-refresh` answers `OUTCOME_UNKNOWN` on a
CI runner. This first step records how long each host service of the call took, and leaves the
deadline as it is.

- The host writes two `debug` events on the new target `umbel::host_call` for each document,
  file, record and checkpoint service that `sources-sync` calls: `host service begin` as it starts
  and `host service call` when it returns, with the plugin, the command, the call's request id and
  the service, and on the second its `duration_ms` and whether it succeeded
  (`src/plugins/host_call.rs`). A begin with no call after it names a service still running at the
  deadline, which an event written only on return would miss (the review's blocker). Without a
  filter that enables the target nothing is timed or written. `ContentServices` and
  `ContentWriteServices` moved from `grants.rs` to `content.rs`, beside the services they call, to
  keep `grants.rs` under 1,500 lines.
- Only the hosted leak tests whose `write_documents` syncs as a direct call, under the deadline,
  start their processes with `--log info,umbel::host_call=debug,umbel::call=debug`
  (`hosted_leaks::timed_deployment`: the five differentials, which share one setup,
  `bo_is_shown_only_that_a_sync_ran_and_when` and `adas_ids_answer_bo_as_absent_ones`). When that
  refresh fails, the failure message prints both processes' timing lines written after it was sent,
  the call's own `umbel::call` total among them.
- The harness gained `Server::spawn_logged` and `leaks::start_logged`; every other test starts its
  processes as before.

Verified 2026-12-13 on shadow-1 at a load average near 37: `cargo test -p umbel-first-party --test
it -- hosted_leaks::` passed 15 of 15; one run with the timing lines printed showed each
`sources-sync` service of the refresh, all under 110 ms (`record_list` the slowest). `cargo clippy
-D warnings` passed for `umbel` (all features, all targets) and `umbel-first-party`.

Left for #4854: the next recurrence's timing lines name the service the sync waited in; that wait
is then fixed, or shown to be runner starvation alone.
