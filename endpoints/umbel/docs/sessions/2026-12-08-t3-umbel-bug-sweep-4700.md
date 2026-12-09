# Umbel bug sweep: a negative memory createdRev, a create racing a purge, fence deadline tests

- Date: 2026-12-08
- Area: phase 6, backends
- Pull request: [#4751](https://github.com/lushly-dev/afd/pull/4751), on `t3/umbel-bug-sweep-4700`

Five issues were claimed: [#4700](https://github.com/lushly-dev/afd/issues/4700),
[#4699](https://github.com/lushly-dev/afd/issues/4699), [#4647](https://github.com/lushly-dev/afd/issues/4647),
[#4696](https://github.com/lushly-dev/afd/issues/4696) and [#1175](https://github.com/lushly-dev/afd/issues/1175).

- **#4700, a negative memory `createdRev` on import.** PostgreSQL refused it as `Corrupt` and embedded
  stored it. Both importers now call `umbel_store::archive::archived_memory_created_rev`, which refuses
  it as `Invalid`, since no store writes a negative revision (D245). The archive-import differential
  gains the fault `memory-created-rev-negative` and checks that both backends refuse it with the same
  words, as it does for #4539 rows 18 to 22.
- **#4699, a task create racing a purge on PostgreSQL.** When `make_room_tx` finds no finished task to
  evict for the owner's limit, it now counts the owner's tasks again and refuses only if the owner is
  still at its limit. Review found the same race on the total limit, which now counts every task again
  in the same way. A testkit hook, `PgTaskStore::with_room_check_hook`, runs after each count, so a
  test can commit a purge between the count and the select. Two tests,
  `state::task_create_succeeds_when_a_concurrent_purge_empties_the_owners_finished_tasks` and
  `..._empties_every_finished_task`, each fail without their recount (`OwnerLimitReached`,
  `TotalLimitReached`) and pass with it.
- **#4647, the `state_authority_fence` deadline tests.** Each test started its clock before the call,
  so the time counted included the test's own hook: peer fence advances, new connections and the
  threads that hold the locks. The 2-second retry deadline starts only after that hook. Both tests now
  measure from the end of the hook and keep their bounds. The threads that hold the locks now start
  their hold times at that point too, so a hold cannot end early just because setup ran late. The
  third test in the file, `move_write_conflict_when_keyring_exceeds_pin_and_pool_busy`, returned
  `Timeout` under load. Its writer waits for a lock while the test does its setup, and that wait had a
  1-second `lock_timeout`; it is now 30 seconds. On 2026-12-08, on Linux x64 with PostgreSQL 16 and 24
  busy-loop processes on 8 cores (load average about 40 to 56), the old file failed the two deadline
  tests 5 times in 5 (3.5 to 6.7 s) and the third test 5 times in 5. The final file passed all three
  5 times in 5 under the same load (load average 39 to 46).
- **#4696, the stdio process test on Windows.** It was not reproduced, since no Windows machine was
  available. The test helper `Process::wait` now gives more information when a process does not exit
  in 30 seconds. It waits 60 seconds more, then says whether the process exited late (and when) or is
  still running, and includes the last lines of its stderr. The panic names the test's line, which
  shows whether `modern` or `legacy` stalled. The issue stays open until a recurrence shows this.
- **#1175, the mounted discover handshake.** No recurrence. All 12 failed `umbel.yml` runs from
  2026-12-07T12:30Z to 2026-12-08T20:00Z were searched with `--log-failed` for `discover response` and
  `handshake failed`, and neither appeared. The issue stays open, as its criteria say.
