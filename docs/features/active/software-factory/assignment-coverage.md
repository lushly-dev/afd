# Assignment coverage in the status views

Issue: lushly-dev/afd#5038, under #1549.

A separately assigned batch can cover the first dispatchable issue while its executor works on
another member, so a claim or a closing PR does not show it. `lane_status` and `compact_status`
(the status lane-wait carries) can read a trusted, read-only snapshot of the staffing
coordinator's verified assignments. Both use the same ranking (`intake.rank`), so they always
give the same explanation.

This is an offline consumer. Nothing provisions a source yet: the hosts pass none, and
without a source the views answer as they did before (no `coverage` field). A candidate shown
here gives no authority to start it. Selection, claims, registration and the lane are
unchanged.

## Input

`AssignmentSource` (`botcore_factory.intake`) has two read-only calls:

- `snapshot()`: the repository's complete current snapshot. It has `repository` (the canonical
  name), `authority`, `generation` (a monotonic integer), `sourceRevision`, `observedAt`,
  `validUntil` (ISO-8601 with a zone), `complete: true` and `assignments`. Each assignment has
  `id`, `repository`, `executor` (strings), `scopeRevision` (an immutable integer),
  `scopeGeneration` (an integer), `issues` (its exact membership: distinct positive issue
  numbers) and `state`, which is `active`, `released` or `superseded`. A `released` or
  `superseded` assignment also names `endedGeneration` (an integer), and a `superseded` one
  names `supersededBy` (a listed assignment's `id` whose `scopeGeneration` is at or after
  that `endedGeneration`). An `active` assignment names neither field, and a `released` one
  names no `supersededBy`. Any other type is malformed, and so is
  unknown.
- `head()`: the authority's latest `generation` and `sourceRevision`.

## Semantics

Coverage is verified only when all of these hold:

- `observedAt <= now < validUntil` on the factory clock.
- The head's generation and revision equal the snapshot's.
- The snapshot is for this repository and is complete.
- Every assignment is well formed, for this repository and listed once.
- No issue is in two active assignments.

There is no grace period, no fallback to older evidence, and no use of issue text, claims,
plans or idle status.

- Only an `active` assignment excludes its members. When the first dispatchable issue is
  covered, both views give `canStartCell: false` with no `nextIssue`. The `reason` names the
  covering assignment and executor, and `coverage` lists `covered`, the remaining `order` (in
  dispatch order) and `hypotheticalNext`. If every issue is covered, `hypotheticalNext` is
  `null`.
- Coverage ends only through an explicit `released` or `superseded` state with an
  `endedGeneration` after the assignment's `scopeGeneration`. The released issues then rank
  again if they are still dispatchable, unless a successor covers them. Omission, an expired
  claim, elapsed time and session completion release nothing.
- Each of these gives `coverage.state: "unknown"` with a `reason`: a read that fails, a
  malformed, partial, expired, stale, ahead or mismatched snapshot, and conflicting or
  duplicated assignments. `canStartCell` is then false, with no `order` or `hypotheticalNext`.
  The views never skip ahead and never report a replacement, and a configured source that
  fails is never treated as unconfigured. `compact_status` never raises for it, so lane-wait
  still delivers its events.
- The non-coverage gates (draining, seats, plans, host memory and disk, an empty backlog) are
  checked first. Their reason wins, and `coverage` still explains the ranking.

The tests are in `endpoints/botcore/plugins/botcore-factory/tests/test_assignment_coverage.py`,
and every example in them is synthetic.
