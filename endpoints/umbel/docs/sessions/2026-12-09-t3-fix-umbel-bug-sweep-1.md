# Umbel bug sweep: space lock unlock, load-proof timing tests, Windows instance cache (#4826, #4838, #4828)

- Date: 2026-12-09
- Area: every other area
- Pull request: [#4845](https://github.com/lushly-dev/afd/pull/4845), on `t3/fix-umbel-bug-sweep-1`

- #4826: `SpaceMoveLock` and `SpaceHandleLock` (`store-embedded/src/move_state.rs`) unlock in
  `Drop` before their file closes, as the state guards have since #4767.
  `move_state_lock_tests.rs` checks immediate release on every platform and, on Unix, release
  while another thread spawns children; that test failed on Linux without the change (33 drops
  still held of 10,000) and passes with it.
- #4838: `per_space_projection_lock_isolation_holds_with_journal_policies` no longer bounds
  `second`'s elapsed time. `main` now waits up to 60 s on its held lock, and the test asserts
  that `second` finished while `main` was still waiting. The idle test
  `a_leased_set_holds_handle_lock_shared_until_it_lapses` unlocks its stand-in lock before
  dropping it, the same window as #4826, and waits up to 60 s rather than 4 s for the lease to
  lapse.
- #4828: on Windows, an instance index cache's owner lock is the sibling file
  `inst-<pid>-<rand>.lock`, created and locked under a `.tmp-inst-` name and renamed into place
  before the directory is made, because Windows will not rename a directory with a file open
  inside it. The Windows sweep takes a directory whose sibling lock is free or missing, and a lock
  with no directory. The daily Windows job runs `index::instance_cache::`. Unix is unchanged.
- #4696 and #1175: no recurrence. The only failed `umbel.yml` run since the 2026-12-09 sweep
  (48424207587, daily) failed in `exit_backends::shared_machines::point5_…` on macOS. Both stay
  open for a recurrence that carries their diagnostics.
