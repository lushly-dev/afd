# Both store backends check a move record's state step with one rule

- Date: 2026-12-08
- Area: phase 6, backends
- Pull request: [#4701](https://github.com/lushly-dev/afd/pull/4701), on `t3/umbel-move-transitions-4540`

The [store backends review](../review-store-backends-2026-12-06.md) section 4 row 25 found that embedded checks in the
store whether a move's state transition is legal, while PostgreSQL compares only with the states the host passes in and
commits any successor. The owner decided on 2026-12-08 that the rule is written once in `umbel-store` and both backends
call it ([D248](../decisions.md), [#4539](https://github.com/lushly-dev/afd/issues/4539)), as part of
[#4540](https://github.com/lushly-dev/afd/issues/4540).

- `umbel_store::moves` holds `MoveRecordState`, the `state` of a `store-move.v1` record, moved from embedded's
  `move_gate`. Its `check_step` allows `copying` to `verified` or `aborted`, `verified` to `switched` or `aborted`, and
  `switched` to `retired`, and refuses every other step as `Invalid`. `check_move_record_step` takes the stored names
  and answers `Corrupt` for one it does not know.
- Embedded's move-record compare-and-set checks the step before it builds the replacement `move.json`. Its `move.json`
  gate keeps its own table, which also covers the file's retirement states, so the same steps are refused twice there.
- PostgreSQL's move-record compare-and-set checks the step on the locked row before it authenticates and writes the
  successor, for the checked and the test-only path alike.

Only the step between record states is shared. Signing, locking, durability and the retirement states stay with each
backend (D240), as the review advised for the rest of the move state policy.

Every host caller already takes only these steps (prepare to `copying`; `copying` to `verified`; `verified` to
`switched`; `copying` or `verified` to `aborted` in recovery; `switched` to `retired`). PostgreSQL's tests jumped from
`copying` to `switched` in eight places, six through the test-only compare-and-set and two through the checked one; they
now pass through `verified`.

Two answers change on embedded, neither reached by the host. A `copying` record replaced by an identical one was a
committed no-op and is now `Invalid`, since no state follows itself. An illegal step that is also refused for another
reason (an archive import in progress, or a target whose store was never created) now answers `Invalid` before `Busy`.
A race still answers `Busy` on both backends, because the expected-states check runs first. A test on each backend
(`row_25_a_move_record_step_is_checked_by_the_shared_rule`) requires the shared rule's error for that jump and then the
legal steps; with the check taken out of PostgreSQL for one run, its test failed because the jump committed.
