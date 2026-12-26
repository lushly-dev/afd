"""The ``factory`` docs topic: inputs, results, refusals and the order of calls."""

DOCS = """\
# Software factory

Cells implement, one lane validates and merges, a stateless foreman starts cells and reacts to
events. The foreman's memory is `lane_status`. Two hosts serve the commands: `factory` (every
command; the foreman and the owner) and `factory-cell` (what a cell calls). Names are AFD's
kebab-case as snake_case functions; inputs are snake_case. Every list takes `limit` (1-500,
default 100) and `cursor` (the `nextCursor` of the previous page); `total` counts each list.
From a shell, `factory` and `factory-cell` are the two hosts' command lines for the checkout
they run in: `factory call lane-status`, `factory-cell call lane-enqueue '{"worktree": "."}'`,
and `catalog` for the inputs. They have no time limit, and exit 1 on a refusal.

## Order of calls (foreman)

One foreman per lane. Pass your own `session` (your T3 Code thread id) to `cell_register`,
`lane_wait(consumer="foreman")`, `dial_set`, `ejection_excuse`, `gate_allow`, `cell_park`,
`lane_drop`, `lane_prioritize` and `lane_revert`:
the first takes the lane's lease and each renews it for `foreman.leaseMinutes` (waiting renews
it too). The call that takes the lease returns `foremanToken`: keep it, since handing a live
lease over needs it (no renewal returns it again, and no refusal carries it), and take the lane
first with `lane_wait(consumer="foreman", timeout_ms=0, session)`, which refuses nothing once it
has taken the lease but a failure to read or write the lane's state, so a refused first command
never loses the token. Never read another session's thread for its token. Each checks the
session again inside the change it makes, and a wait checks it again before it is given events,
so a session that lost the lane meanwhile changes nothing and its open wait leaves the events to
its successor. Another session is refused
`FOREMAN_BUSY` (naming the holder and when its lease runs out): stop, and leave the lane to it.
A session another one took the lane from (after its lease ran out, or a `foreman_handoff`) is
superseded: its foreman commands are refused `FOREMAN_STALE` (naming the newer session and
when), since its brief may be out of date. Stop and report; a foreman that should run again
starts in a new session, or, for the webhook wake's bound thread, the session handing over
names it in `foreman_handoff(session, to=..., token=...)`. A session whose lease was handed over
or ran out between the check and the change (a wait without `timeout_ms` keeps no lease) is
refused `FOREMAN_LOST` and changes nothing: read `lane_status`, then call again if no other
session holds the lane.
`gate_allow` and `ejection_excuse` are the live foreman's alone: they never take the lane, and a
call that names no session, another session's, or comes while no session holds the lane, is
refused `FOREMAN_REQUIRED`, which names neither the holder nor a way to take the lane. A cell's
`lane_status` shows whether a foreman holds the lane (`foreman.held`) and until when, not its
session. The session is not a secret from `factory call`: this keeps these records from a cell
that follows the factory's answers, not from one set on taking them, and `measure_approve`
checks no session at all. An owner who takes the lane (`lane_wait` with their own session) while
no lease is live supersedes the last foreman, whose next call is `FOREMAN_STALE`; while that
foreman still runs, pass its session (from the factory host's `lane_status`) instead.

1. `lane_status()`: when `canStartCell`, it names the `plan` and `nextIssue`; otherwise `reason`
   (and `nextReset` when every plan is at its ceiling). Pass any `diskWarnings` (too many idle
   worktrees, Cargo output nothing removes) on to the owner before starting cells; they never
   stop one.
2. `cell_register(issues=[nextIssue], branch, route, session)`: claims the issue on GitHub through
   the factory gateway's `issue-claim` (`status:in-progress` plus a bot-authored claim comment with
   the lease; `lane_drop` releases via `issue-release`) and assigns the plan. Call it before
   starting the cell, so a refusal costs nothing; start the cell on the returned `planProvider`
   (Opus on `claude`, Neon on `antigravity`); then `cell_attach(branch, thread)`.
3. `lane_wait(consumer="foreman", session)`: open events not yet given to you, each with a
   compact `status`. Answer each one; reading resolves nothing.
4. `issue_check()` when triage has run or a claim may have expired.

A cell, done and reviewed, calls `review_record(worktree, lanes)` and `lane_enqueue(worktree)`
once each and ends its turn.

## The webhook wake

With the `foreman.webhook` dial on (off by default), the lane posts each open event, at least
once (deduplicated by `eventId`), to a T3 Code scheduled task's webhook, which starts a fresh
foreman session for it, so no foreman waits. The URL and secret are in `webhook.json` (`{"url",
"secret"}`, readable by its owner only) in the lane's state directory, never in the repository.
The body is `{kind: "factory-lane-event", eventId, repository, host, event {id, type, branch?,
reason?, needsOwner?, at?}, openEvents, status {queueLength, held, canStartCell?, nextIssue?,
waitingOnOwner?, unavailable?}}`, signed `X-Factory-Signature: sha256=<hex>` (HMAC-SHA256 of the
body), with the type in `X-Factory-Event`; details stay in `lane_status`. Set the task's
`dedupe.replayKey` to the template `{{body.eventId}}` (a bare path is literal text, which would
drop every later event) and no `coalesceKey`, which could fold an event into a session that has
already read `lane_status`. A failed post is tried again (30 s, doubling, up to 30 min) while
the event is open; posting answers nothing, so `lane_wait` still gets every event, and a failing
webhook stops nothing (`lane_status.webhook.failing`). A woken session reads `lane_status`, then
takes the lane with `lane_wait(consumer="foreman", timeout_ms=0, session)` before any other call
(a wake is recorded when it hands over events), stops without acting on `FOREMAN_BUSY` or
`FOREMAN_STALE`, acts only on open events, and ends its turn with
`foreman_handoff(session, token=...)`, passing the `foremanToken` that `lane_wait` returned, unless
it left a `lane_wait`. A `lane_wait` that returns no `foremanToken` renewed a lease an earlier
wake of the same thread left behind: end the turn without a hand-over and let the lease run out
(each later wake of that thread renews it, so an interactive foreman is refused `FOREMAN_BUSY`
until wakes pause for `foreman.leaseMinutes`).

## Events

`ejected` (`reason`: `conflict`, `check-failed` (Local Trunk: a unit check or tree check failed;
carries `unit`, the failing line in `detail` and `logPath`), `slow-check-failed` (Local Trunk:
the slow tier's full suite failed twice, binary-searched every landing in the batch, landed an
automatic revert ahead of changes in flight, kept the culprit's issue open and claimed, and
returned the original with `unit`, `detail` and `logPath` under `slow/`; counted against the
cell), `entry-invalid`, `final-failed`,
`push-failed`, `pr-failed`,
`pr-closed`, `ci-failed` (the required check failed on the pull request's head or, behind a
merge queue, on the commit the queue built for it: `detail` names that commit, and a
`Co-authored-by:` line that commit carries when there is one: the branch's own under a queue
that rebases, or one a squashing queue adds for every commit author who is not the pull
request's), `merge-failed` (GitHub
refused the merge, or the pull request left the merge queue unmerged for another reason, which
`detail` gives when GitHub does, or the adapter's `attribution` hook traced a failed final to
another queued pull request a second time: the first time the lane takes that one out of the
queue, comments why and queues its own entry again), `review-unverified`, `body-invalid` (the base's
`body_check` refused the body the lane was about to post, or it held a closing keyword the
gateway's `pr-open` would refuse; nothing was pushed: correct the body file and enqueue
again), `node-missing` (the branch's own
`.nvmrc` names a Node the lane host lacks, or an alias, or the branch deletes or blanks
`.nvmrc`; `detail` starts `NODE_MISSING`: keep the base's `.nvmrc`, or the owner installs that
Node on the lane host); with `detail`, `lines`,
`logPath`, `machineRun` (when validated in a Loam OS machine, so the cell can inspect or repeat
the failed run with `loam-os call run-get`), and `excused` when it does not count; answered by a
re-enqueue, `cell_park` or
`lane_drop`), `ejection-limit` (the branch's own failures reached `cells.maxEjections`, so the
cell waits on the owner and frees its seat, with a `queue-room` when that opens one:
`conflict`, `push-failed`, `pr-failed` and `merge-failed` never count, nor one
`ejection_excuse` excused; answered as `ejected` is, or by the excuse that brings it under the
limit), `lane-error`
(the lane's own trouble: the network, a timeout, a cancelled check, a required check still
running after `lane.checkTimeoutMinutes` with its PR left open, a pull request still in the
merge queue after as long, left there; free disk at the lane's slots below
`host.minFreeDiskGb` before a validation starts (the paused lane merges nothing either, and
pauses again on resuming while the disk is still short), or a validation or coverage run that
failed on a full disk (`ENOSPC`, "No space left on device", read from the whole log, never
from a test's own row or name): the validation runs again on resuming (`rerun` `disk-full`)
and counts no ejection, once per attempt, and coverage stays owed; it paused and ejected nothing;
in `validate_in = "machine"` mode, also host-side `host-disk-full`, the first `fault: network` on
an attempt (the next on that attempt ejects), a run stopped at the machine's memory limit
(`rerun` `memory`, naming the limit and `peakAnonGb`; raise the size or resume, and a second
memory stop at the same head ejects, whatever the base), repeated `HEAD_NOT_FOUND` or
host-fault / checkout failures for the same `(branch, queuedHead, base)` (pausing on the 2nd
failure, after 1 retry), `HOST_FULL` / `POLICY_CONFLICT` / `RUNTIME_UNAVAILABLE` /
`JOURNAL_UNAVAILABLE` past the 30-minute hold limit, or missing host configuration
(`IMAGE_UNKNOWN`, `SIZE_UNKNOWN`, `POLICY_UNKNOWN`,
`REPOSITORY_NOT_ALLOWED`);
`lane_resume`), `queue-room` (`cell_register`), `plan-capacity-restored` (`reason`
`plan-below-ceiling`: emitted once when an allowed plan drops below `plans.ceiling` after a
confirmed plan-ceiling block with other admission conditions satisfied, suppressed when an
undelivered eligibility signal already covers the recovery; requests a fresh admission check
only, keeping the foreman lease and live `cell_register` checks authoritative; answered by
`cell_register`),
`handoff-waiting` (`reason` `issue-read-failed`: the lane host has left a hand-off from another
machine in its inbox for 12 ticks because reading an issue it closes keeps failing in a way that
may pass, or `base-read-failed`: it cannot fetch origin's default branch to read the
trusted-author list, or the list there cannot be used; one event per request, with `machine`
the sender's, closed when the request is taken in or leaves the inbox), `handoff-dropped` (`reason`
`issue-not-found`: an issue the hand-off closes does not exist or was deleted, so the lane dropped
the request; `detail` names the request and the issue; or `not-dispatchable`: an issue it closes is
outside work the owner has not accepted, and `detail` gives the refusal and what to do; answered by
a new hand-off of the branch, `lane_drop` or `cell_park`),
`merged` (`detail` ends `through the merge queue` when it went through one),
`merged-without-check`, `main-broken` (coverage on main failed, `suspects` the PRs
since the last green run; or, with `reason` `unchecked-merge`, a check on main's merge commit
failed after a merge that advanced past a moved base without a new validation, `suspects` the
PRs merged so; the lane paused), `queue-empty` (a drained move happens here),
`lane-stopped` (the lane process is gone; `logPath` is the log the lane recorded, none when
its launcher named none; `lane_start`), `gate-change-held` (an
`area:factory` or improvement branch stopped checking something, or a repair after a failing
check edits `gate_paths` by the lane's own check, held for the owner with `holdReason`
`gate-change`; answered by `measure_approve`, `lane_enqueue` once clean,
`lane_drop`, or `event_resolve`), `flaky` (a validation's `validate` named suites that passed
only on their single retry, passed or not: `steps` names them, `detail` the head, with
`logPath`; answered only by `event_resolve`, once the flake is tracked) and `machine-held` (a
`validate_in = "machine"` run passed but Loam OS did not confirm its final stop, so it copied
no verify record, and the lane's destroy of the held machine, named by `machineId` and
`machineRun`, could not confirm the container gone, or failed: one machine per branch, so the lane
requeues the branch (`rerun` `stop-unconfirmed`, not counted as a host fault) and pauses until the
operator's `machine-destroy` and `lane_resume`; answered only by `event_resolve`).
Any open event can be answered with `event_resolve(id, note)`.
`openEvents` in `lane_status` lists what is open.

## The lane

`lane_host_probe()` on each machine publishes its readiness; `lane_host_list()` reads them;
`lane_host_set(id)` chooses the host. On the host, `lane_start()` starts the lane detached
(`python -m botcore_factory.lane_main --target <checkout> --log <state>/lane.log`; a launcher
such as a scheduled task runs the same line, and `--log` makes the lane write and record its own
log; on Windows the lane ignores console Ctrl+C and Ctrl+Break, which a step may send to its
whole console, and logs each Ctrl+Break). It
queues held branches when there is room, validates in `lane.slots` slots (reserved until pushed;
`slots.busy` includes those waiting to push, except that a validated branch behind the front
gives its slot to a front branch that needs one and keeps its validation, its checkout moved
aside to `kept-<branch>-<hash>` with its record, a `slot-released` record; each merges the
base branch's origin head in, folds the result into one commit on that head with the same tree,
authored (with the newest one's author date) and committed as the branch's own commits were,
their messages folded with no `Co-authored-by:` line and with a `Factory-session:` trailer for
each thread `cell_register` or `cell_attach` recorded (none for a cell registered before they
were kept), which botcore's `skill_usage_triggers` judges the change by where a queue that
rebases lands the commit as written (lushly-dev/afd#1887) (a rebase merge lands each of a branch's
own commits and drops its merges, lushly-dev/afd#1809; a branch with no commit of its own, whose
own commits have more than one author address, whose message folds to nothing, or whose folded
message is a `fix` without a `Found-by: <channel> <class> [#issue]` line that botcore's fix-commit
inventory reads, or with one it cannot, is ejected as `entry-invalid` with a `detail` starting
`FOLD_REFUSED`), and validates that commit: it runs the
adapter's `install`, bounded by a timeout, and `validate` in the background (a `validate` that
retries a failed suite once prints `botcore-factory-retries: ...` before its retries, after which
alone failing tests and a full disk are read, and `botcore-factory-flaky: {"step": ...}` for each
suite that passed only on its retry; the `validated` record's `flaky`, the pull request's
Verification section and a comment on it name them, and a `flaky` event wakes the foreman, so a
retry is never a silent pass), with
`CARGO_TARGET_DIR` at the slot's own build directory,
`<host.buildDir>/<slots directory's name>-build/<slot>` or `.build/<slot>` in the slots'
directory, over any `CARGO_TARGET_DIR` the lane host sets, removed along with any configured
`slot_clean_paths` inside the slot checkout when the slot takes another
branch, is parked, the dial moves, the slot is free and its branch has left the queue, or a
coverage run starts or finishes), and merges serially, one pull request in the merge step at a
time (when nothing is in the merge step, the first validated entry in queue order whose pass holds
on the current base pushes and moves to the head of the queue, merging past entries ahead of it
that are still queued, validating or waiting to refresh and recording `mergedPast` on `merged`;
once an entry ahead has reached `lane.maxBaseReruns`, an entry touching `revalidate_paths` waits
behind it so the front cannot be starved. The base is read again before the push and just before
the merge; when it moved, the branch advances to it without a new validation, a `base-advanced`
record, only if main's changes touch no `shared_paths` or `gate_paths` (except paths listed in
`unshared_gate_paths` that are not also in `shared_paths`, where a waiting branch whose own diff
touches `shared_paths` or `gate_paths` still validates again, lushly-dev/afd#4906), merge cleanly
with the
validated head, and share no unit with the branch's, as the adapter's `units` command names them,
run in a clean `units` slot checked out at the new base; otherwise it is validated again, `rerun`
`main-moved`; waiting validated entries behind the front whose base moved past them are marked
`mainMoved` and refreshed in free slots—reusing their warm slot or machine and skipping refreshes
that an active merging entry's own changes would invalidate again—so reruns overlap, counting
toward `lane.maxBaseReruns` and yielding to queued first validations past that limit;
after `lane.maxBaseReruns` of those, a move that merges cleanly and touches no
`revalidate_paths` (`gate_paths` when unset) advances it anyway, a `base-advanced` record with
`reason` `rerun-limit`, and the PR's
`required_check`, run on the pull request's merge ref, stands in; a move after the push merges
on that check of the older main, `checkBase` in the record; in a Loam OS machine with the
adapter's `revalidate`, a `main-moved` rerun carries from the attempt's last full pass, its
`anchor`: it runs `revalidate` with `{carry_from}` that pass's head and `{moved}` every file the
new head differs from it in, for at most 16 hours after the rerun, 400 files and a Loam OS
step's 256 arguments, and the push's verify-record check gets that pass's record and head as
`--prior` and `--prior-head`; a rerun whose own record carried nothing is the next anchor; a
refusal, a check that cannot run, or an anchor whose run cannot be read drops the anchor and
requeues `verify-mismatch` for a full validation, never an ejection or a pause,
lushly-dev/afd#4789), pushes the validated commit through
the factory gateway's `branch-push` (with a lease on its own last push), posts
`verification-record`, opens the PR via `pr-open`, checks its required check and merge state via
`pr-status` and merges or enqueues it via `pr-merge` bound to that exact head. Where the base takes
merges only through a merge queue (GitHub says so on the pull request; the lane reads that, never
a setting), the lane adds the pull request to the queue via `pr-merge(enqueue_only=True)`
(`enqueuePullRequest`) bound to the same head and reads what GitHub did: the entry
waits at the front in state `merge-queued` (its `mergeQueue` holds GitHub's `state`, `position`
and the commit the queue built, `groupHead`), nothing behind it is pushed or merged, and the
base is not followed: GitHub locks a queued pull request's branch, and its queue runs the
required check on exactly what lands. It lands when GitHub says `MERGED`. Out of the queue
and still open, it is read again and ejected a minute after the first such read (three when
GitHub never showed it queued); while GitHub's reason for the removal is `merged`, which it logs
a second before the pull request reads as merged, it is never ejected, and still open five
minutes on it is a `lane-error`. Past `lane.checkTimeoutMinutes` in the queue the lane pauses
with a `lane-error` and leaves it there. A stopped lane picks the wait up where it was; one
that finds its pull request queued at a head it did not validate pauses, and a pull request
that merged at another head lands with `headMoved` and a `merged-without-check` event. Two
limits: a lane killed between its request and the record of it asks once more for the same
head if the queue has let that head go meanwhile (queued, merged or about to read as merged,
it is taken up instead), and `lane_host_set(recover)` rebuilds every queue ref as `queued`, so
a pull request in GitHub's queue is validated again and its push refused by the branch lock,
and one the queue already merged is never recorded as landed: recover a host only once
GitHub's queue holds none of the lane's pull requests. The queue merges by its own method:
AFD's rebases (lushly-dev/afd#1809), landing each of the pull request's own commits as it is,
and a squashing queue kept a single commit's message in the trials. The lane's fold makes every
branch it pushes one commit, so the folded message lands either way, authored as the branch's
own author (its newest own commit's), whatever the host's git identity is; the lane's merges of
the base before it are authored so too, since a squashing queue adds `Co-authored-by:` for
every commit author who is not the pull request's.
Coverage runs on the base every `lane.coverageEvery` merges and at
once after a merge touching `gate_paths`, which the front of the queue waits for. With no
`coverage` command configured, no coverage is owed and nothing waits. After a merge
that advanced without a new validation (either way) the lane watches the check runs and
workflow runs (`workflow: <name>`) `main_checks` selects on its merge commit; one failing is
`main-broken`, and checks still unfinished after `lane.checkTimeoutMinutes` are one `lane-error`,
the watch dropped.
The lane never edits code, and nothing is killed unless its pid and start time both match.

### Machine validation (`validate_in = "machine"`)

When `[plugins.factory]` sets `validate_in = "machine"`, both validation and coverage run inside
credential-free Linux containers on the Loam OS host over loopback MCP (`HttpLoamOsHost`). Before
sending `state/keys/http.token`, the client verifies `state/loamos/host.lock`, loopback
`state/loamos/server.json`, and Umbel's pre-token HMAC-SHA256 loopback challenge on the same TCP
socket. Steps drop host `path` and `CARGO_TARGET_DIR`, take timeouts up to 6 hours (`21600` s),
and carry explicit per-step network policies (`install`: `registries`, `validate` and `coverage`:
`none`, configurable via `machine_step_policies` and `machine_step_timeouts`). The lane polls
`run-get` on a 15-second beat (recording `log.location.path` and `machine-get`'s
`machine.usage` `peakMemoryGb`, `peakAnonGb` and `oomKills`), holds and retries on `HOST_FULL`,
`POLICY_CONFLICT`, `RUNTIME_UNAVAILABLE`, and `JOURNAL_UNAVAILABLE`, reuses a slot's machine
across reruns only when `machine-get` confirms every run on it was started by the lane
(replacing it if any foreign run
ran), destroys the machine whenever the slot frees (`push_and_open`, `eject`, `land`,
`release_slot`, non-`main-moved` requeues, `lane-drop`, holds, and `lane-stop --force` including
queued entries and `coveragePending`), and adopts active runs via `machine-get` after a lane
restart. Before pushing with `--no-verify`, the lane checks both (1) the host-observed passing
run's `state`, `head`, `tree`, `base`, and external verify-record output SHA-256 against the slot
checkout, and (2) `verify_record_check` (default `node scripts/verify-record-check.mjs`), run
from the clean `review` slot at `base` to apply `main`'s `acceptRecord` to the intended ref
update; lane-side refusals requeue without counting an ejection and branch-side refusals eject
without pushing.

The machine lane starts cold by default. Set `machine_checkpoints = true` in the factory
adapter to request current checkpoints on Docker. With repository `checkpointSteps`,
the opted-in lane builds a checkpoint on a fresh base
machine (360 minutes) when main moves. Coverage and checkpoint builds share the machine
and run one at a time. Branches request the current checkpoint and start cold if it is stale
or missing. Until a completed build leaves room for all lane slots, the cell and
`host.minFreeGb`, the lane builds only when no branch holds a machine.

A cell repairing an ejected branch whose failure does not reproduce on the host may repeat the
failed run itself through the `loam-os` CLI (`run-get` on the ejection's `machineRun`,
`machine-create`, `run-start` with `install` before the failing test/suite, looping `run-wait` at
20 s per call until `waitExpired` is `false`, pausing a `WAITS_BUSY` warning's `retryAfterMs`
first, `run-log`, `machine-destroy`).
The lane reserves a machine for a cell in addition to its validation slots and any parallel
checkpoint build. A cell may run one short, focused check for its own branch while the lane
is idle and the branch holds no lane seat. Destroy the machine before `lane_enqueue` and
leave other machines and runs alone.

## Commands

- `issue_check(numbers?, limit?, cursor?)` -> `untriaged[]`, `accepted[]` (deferred issues the
  owner has since given `intake:accepted`, for triage to classify again), `violations[] {number,
  rule}`,
  `dispatchable[]` (priority:0, priority:1, then the rest, oldest first), `related[]` (empty
  until related issues are computed), `staleClaims[] {number, branch, machine, leaseUntil}`
  (expired leases, or a claim label with no claim comment), `held[] {number, reasons}`,
  `undatedReads[] {number, reason}` when the gateway's dated read of an accepted outside issue
  failed (it is held, but not for the owner to accept again), and `trustedAuthors {problem}`
  when the adapter's `trusted_authors` list cannot be used, so every author reads as outside.
  With that key set, an issue from an account off the list, or whose
  author cannot be read, is a violation while planned or in progress without `intake:accepted`,
  which only the owner adds. An author is trusted only when its kind, login and numeric account
  id match one entry, so a login freed by a rename, a listed account renamed since and a
  mannequin are outside; the issue list reads authors' ids and types through GraphQL. Read by
  number through the gateway, an accepted outside issue whose title or body was edited after the
  label, or whose label the gateway cannot date, is held the same way. Refuses `READ_FAILED`: a
  failed GitHub read is never an empty answer.
- `cell_register(issues, branch, route, thread?, session?, related_because?)` -> `cell {branch,
  issues, route, thread, plan, planProvider, state, ejections, registeredAt, leaseUntil, machine,
  relatedBecause?}`. More than one issue is a package the foreman names: up to
  `cells.issuesMax` dispatchable issues that share files, with `related_because` saying what
  they share; one PR then replaces cells that would conflict in the queue. Refusals, checked in this
  order: `VALIDATION_ERROR` for an empty `session`, `FOREMAN_STALE` (a newer session took the
  lane from this one), `FOREMAN_BUSY` (another session holds the
  lane; the lease is taken before the checks below), `VALIDATION_ERROR`,
  `TOO_MANY_ISSUES` (over `cells.issuesMax`, or a package without `related_because`),
  `ALREADY_EXISTS` (the branch has a cell), `CELLS_FULL`
  (`cells.max`; a cell holds a seat from registration until it merges, is dropped or parks,
  and an ejected cell keeps it while its foreman repairs it, but not once its own failures
  reach `cells.maxEjections` and it waits on the owner: an excuse that brings it under the
  limit seats it again, even past `cells.max`, which then refuses until enough seats free),
  `PLAN_ABOVE_CEILING` (every plan a cell may take at or above
  `plans.ceiling`; names the next reset), `PLANS_STALE` (every plan a cell may take comes from
  a usage cache T3 Code no longer refreshes), `NO_CELL_PLAN` (no plan, with a weekly window,
  from a provider `cells.providers` admits),
  `PLANS_UNREADABLE`, `HOST_LOADED` (free memory below `host.minFreeGb`), `DISK_LOW` (free
  disk where the lane's slots or, with `host.buildDir`, their build output are below
  `host.minFreeDiskGb`; names that directory),
  `DISK_UNREADABLE` (that free disk could not be read; 0 turns the check off),
  `ALREADY_CLAIMED` (names the holding branch), `NOT_DISPATCHABLE` (triage has not planned it,
  or a rule holds it; when the rule is the author rule, the suggestion leaves the issue to the
  owner, who alone adds `intake:accepted`, and the message and `trustedAuthors {source,
  problem?}` say which copy of the list it read: the adapter key and the list are read from the
  base branch's head, never this checkout),
  `WRITE_FAILED` (a claim write failed; the claims it wrote are put back, and it names any it
  could not). A refusal writes nothing. A stranded branch is taken back rather than refused:
  when exactly one open PR would close an issue and it is one the lane updates for `branch`
  (that branch in this repository, into the lane's base, opened by the gateway's bot) and the
  issue's claim is missing or lapsed, the cell claims it and the lane updates that PR.
- `lane_status(limit?, cursor?)` -> `runId`, `host {id, isLaneHost, laneHost}`, `running`,
  `paused`, `pauseReason`, `waitingOnHostLock` (deterministic holder or head waiter summary when
  another lane owns or leads the shared host validation lock), `hostLock {version, owner,
  waiters[]}`, `foreman {session, since, until}` (on `factory-cell`, `{held, until}` only),
  `foremanHeld` (whether that lease is live), `webhook {enabled, configured, pending, failing[],
  problem?, lastPostedAt?, lastError?, lastErrorAt?}` (the webhook wake; never its URL or
  secret), `draining`, `handoffsWaiting[] {id, branch, machine, issue, reason, since, lastAt,
  ticks, event?}` (hand-offs left in the inbox while reading an issue they close fails, oldest
  first; `issue` is null while the base's trusted-author list is the read that fails),
  `slots {total, busy, configured?}` (`total` is `min(lane.slots,
  suggestedSlots)`; `configured` appears when capped below `lane.slots`), `queue[]`,
  `held[]`,
  `cells[] {branch, issue, issues, relatedBecause?, state, plan, route, ejections, excused,
  countedEjections, lastEjection, testChanges?}`, `openEvents[]`,
  (a `queue[]` entry's `state` is `queued`, `validating`, `validated`, `merging`, its pull
  request open and its check awaited, or `merge-queued`, in GitHub's merge queue, with
  `mergeQueue {since, queuedAt, state, position, groupHead}` and the lane's own notes:
  `queue` and `seen` (GitHub showed a queue, and this entry in it), `removedBefore` (the
  last removal before the request) and `leftAt` (when it was first read out of the queue)),
  `waitingOnOwner` (owner-decision issues, parked cells and ejected cells at the limit, and
  events that need the owner), `dials`, `diskWarnings[]` (botcore `disk-status` warnings on
  this machine; empty without disk hygiene), `stalePlans[] {id, reason}` (plans whose usage
  cache is out of date, or whose instance T3 Code's settings no longer list or turn off: never
  assigned), `canStartCell` with `plan` (with its `pace`) and
  `nextIssue`, or `reason`. `slots.busy` leaves out a validated branch that gave its slot up.
- `review_record(worktree, lanes, session?)` -> `branch`, `head`, `verdict`, `lanes`: the
  worktree's clean, committed head and its review lanes' verdicts (`{lane, model, effort,
  verdict, fixed?, deferred?}`) recorded through the factory gateway's `review-record`, where the
  lane reads it with `review_source = "gateway"` and each push of the head publishes it as the
  `factory/review` check. `session=True` keeps an interactive session on its own `/session`
  route. Refusals: `NOT_FOUND` (no worktree), `DIRTY_WORKTREE`, the gateway's own
  (`REVIEW_NOT_INDEPENDENT` for a passing self-review alone, `LANE_REPEATED`) and
  `GATEWAY_UNAVAILABLE`.
- `lane_enqueue(worktree, title?, body_file?, session?, issues?, part_files?)` -> `state`
  (`queued` or `held`),
  `position`, `head`, `attempt`, `prequeue {stages[]}`, `answered[]`, `holdReason` when held
  (`queue-full`, or `gate-change` with `holdReasons` and `holdDetail` when an `area:factory` branch
  edits `gate_paths` or reports test-change findings, or when any branch adds a narrowing gate
  decision entry (`trigger-narrowed`, `moved-to-daily`, `retired`) in
  `scripts/policy/gate-decisions/`), `testChanges` when the adapter configures
  `test_changes`. Pass `session=True` from an interactive `/session` without a registered fleet
  cell (optional `issues` list; otherwise standalone `Closes #N` lines in `body_file` are inferred,
  and an explicit `issues=[]` clears prior issues on repair); the entry is unseated and always
  enqueued behind GitHub's merge queue. A repaired
  (ejected) branch goes to the front; a full queue (`lane.queueMax`) holds the branch, and a
  `gate-change` hold stays held for the owner even when queue space opens. The head
  is pushed to `refs/factory/queue/<branch>` on origin. Refusals, in this order: `NOT_FOUND` (no
  worktree), `IGNORED_BRANCH` (`ignore_branches`), `BODY_FILE_OUTSIDE` (`body_file` must be a
  relative path inside the worktree), `FORBIDDEN` (when `session=True` is called from a `/cell`
  route), `VALIDATION_ERROR` / `ALREADY_EXISTS` (when a session targets the base branch or a fleet
  cell's branch, or `issues` is invalid), `NOT_FOUND` (no cell for its branch when `session=False`),
  `NOT_LANE_HOST`,
  `DIRTY_WORKTREE` (names the files), `NOT_CONFIGURED` (no `review_evidence`, unless
  `review_source = "gateway"`), `GATEWAY_UNAVAILABLE` (that mode, when the gateway cannot answer),
  `READ_FAILED` (that mode, when the lookup could not be made, such as no repository for the
  worktree),
  `REVIEW_MISSING`
  (no review recorded for the exact head; advisory, since it runs the branch's own verifier: the
  lane checks again with the base's before each validation and ejects as `review-unverified`; with
  `review_source = "gateway"`, no passing `review-record` of the head in the factory gateway, which
  the lane reads again before each validation),
  `BODY_INVALID` (the body file the PR would be opened with holds a closing keyword outside the
  lane's own `Closes #<n>` lines for the cell's issues, which the gateway's `pr-open` refuses as
  `CLOSING_KEYWORD_IN_BODY`; or the adapter's `body_check` refused it, with its first lines;
  advisory, since it runs the branch's own check: the lane checks the whole
  body again with the base's before it posts it and ejects as `body-invalid`),
  `BODY_CHECK_FAILED` (that check could not run, or exited with neither 0 nor 3),
  `GATE_EDIT_IN_REPAIR` (a repair after a failing check edits `gate_paths`; names them; only the
  branch's own changes count, against a base the lane fetches, so main's gate changes a rebase or
  merge brings in do not; no label exempts it, only the live foreman's `gate_allow` for that
  head, which its details name; the check holds from the cell's latest failing-check ejection
  (`checkFailed`), so a later ejection for another cause does not end it; advisory, since it
  runs the cell's copy: the lane checks again with its own before each validation, before main
  is merged in, and holds such a repair as `gate-change`; a repair enqueued again after that hold
  goes to the back of the queue),
  `GATE_CHECK_FAILED` (those edits could not be read; the repair waits), `PREQUEUE_FAILED`
  (names the stage, with its first lines, and the adapter's `install` command for a new or
  rebased worktree not installed since), `NOT_DISPATCHABLE` (with `trusted_authors` set, an issue
  the branch closes, whatever its status, is from an account off the list without an
  `intake:accepted` that stands, or could not be read; names each in `reasons`, and gives
  `trustedAuthors {source, problem?}`, the copy of the list read from the base branch's head
  (never this checkout) and why it cannot be used; a session's hand-off meets the author rule
  here, having had no `cell_register`), `TEST_CHANGES_FAILED`
  (the adapter's `test_changes` command failed or printed invalid JSON), `CONFLICT` (in trunk mode,
  the worktree conflicts with the base tip, naming the files and tip), `UNITS_FAILED` (in trunk
  mode, the base's `units` declaration could not be read or is invalid), `MERGE_QUEUED` (the
  branch's pull request is in GitHub's merge queue, which locks the branch), `HEAD_MOVED` (the
  worktree changed while the checks ran; they run outside the state lock), `WRITE_FAILED`,
  `VALIDATION_STOP_UNCONFIRMED` (the branch was already validating and its old job or Loam OS
  run/machine could not be confirmed stopped; the old entry and its slot hold stay intact so no
  other job shares the slot, though the new head's queue ref may already be pushed and in machine
  mode `run-stop` may have been sent). Every earlier refusal writes nothing.
- `lane_handoff(worktree, title?, body_file?, session?, issues?, part_files?)` -> as
  `lane_enqueue`, from a machine that is not the lane host (on the lane host it delegates to
  `lane_enqueue`). Runs the same local checks, pushes the head to `refs/factory/queue/<branch>`
  (via gateway `branch-push`) and the
  request (with bounded PR body text) to `refs/factory/inbox/<id>` (via gateway `ref-publish`) so
  the lane host ingests it without SSH. When the lane has published no status, a `session=True`
  hand-off leaves the request for the lane host and answers `state: "sent"`, `position: null`,
  `statusPublished: false`, never admitting the branch into this machine's store, and a fleet cell's
  refuses `STATUS_NOT_PUBLISHED`, since its cell is on the lane host. Pass `session=True` from an
  interactive `/session` without a registered fleet cell (optional `issues` list; otherwise
  standalone `Closes #N` lines in `body_file` are inferred); the lane ingests it as an unseated
  session entry (not counted toward `cells.max`), validates it, folds the commit with the owner as
  author, opens the PR through the gateway App, and enqueues it via `pr-merge(enqueue_only=True)`
  behind GitHub's merge queue (never direct-merging a session branch). Refuses `HOST_NOT_SET` when
  no lane host is configured, `FORBIDDEN` when `session=True` is called from a `/cell` route
  (ordinary fleet hand-offs still use `/cell`), `VALIDATION_ERROR` / `ALREADY_EXISTS` when a session
  targets the base branch or a fleet cell's branch, plus the `lane_enqueue` refusals (`NOT_FOUND`,
  `IGNORED_BRANCH`, `BODY_FILE_OUTSIDE`, `DIRTY_WORKTREE`, `REVIEW_MISSING`, `BODY_INVALID`,
  `BODY_CHECK_FAILED`, `GATE_EDIT_IN_REPAIR`, `GATE_CHECK_FAILED`, `PREQUEUE_FAILED`,
  `NOT_DISPATCHABLE`, `TEST_CHANGES_FAILED`, `MERGE_QUEUED`, `HEAD_MOVED`, `WRITE_FAILED`,
  `VALIDATION_STOP_UNCONFIRMED` when delegated on the lane host). The
  lane host judges a request's issues by the author rule again when it ingests it, with the base's
  list, and drops one that fails. A failed issue read that may pass, or a base it cannot fetch,
  leaves the request in the
  inbox, listed in `handoffsWaiting`, for the next tick (a `handoff-waiting` event after 12); an
  issue that does not exist or was deleted, or outside work, drops it with a `handoff-dropped`
  event.
- Lane heartbeat reporting: `run_loop` and `lane_stop` report `lane-heartbeat` on the gateway's
  `/heartbeat` route using `FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE` (or
  `~/.config/factory-gateway/heartbeat.token`) alongside `FACTORY_GATEWAY_URL` (optional
  `FACTORY_GATEWAY_HEARTBEAT_HOST` override when the token actor's host differs from the machine
  alias). Unconfigured or failing heartbeats never pause or stop the lane.
- `lane_handoff_status(limit?, cursor?)` -> `host {id, isLaneHost, laneHost}`, `running`, `paused`,
  `pauseReason`, `draining`, `cellsActive`, `queue[]`, this machine's `cells[]` and
  `handoffsWaiting[] {id, branch, issue, since}` (its requests the lane host has not taken in
  while an issue read, or the base's list, fails; `issue` null for the base), read from
  `refs/factory/handoff/status` on origin (from the lane's own store on the lane host), and
  `statusPublished`. Off the lane host with no status published, `statusPublished` is false, the
  lane fields are null and the lists empty: this machine's store is not the lane's.
  Refuses `READ_FAILED`.
- `lane_handoff_watch(consumer, timeout_ms?)` -> as `lane_wait`, filtered to open events for this
  machine's cells (and marked delivered per consumer); off the lane host it waits until the lane
  publishes a status. Refuses `VALIDATION_ERROR` and `READ_FAILED`.
- `lane_handoff_sync(worktree)` -> `branch`, `head`, `logPath`, optional `laneRef`, `cause`,
  `detail`: fetches the lane's copy of an ejected branch (`refs/factory/lane/<branch>`) and writes
  its bounded attempt log into `attempts/`. Refuses `NOT_FOUND` and `READ_FAILED`.
- `lane_wait(consumer, timeout_ms?, session?)` -> `events[] {id, type, branch?, reason?,
  detail?, logPath?, status}` or `{events: [], timedOut: true}`. No limit without `timeout_ms`;
  over MCP pass at most 300000. As `foreman`, refuses `FOREMAN_STALE` for a superseded session
  and `FOREMAN_BUSY` while another session holds the lane, and `FOREMAN_LOST` when its session
  lost the lease before events were given to it; with `session` it takes the lease (adding
  `foremanToken` when this call took it), and keeps it while waiting when `timeout_ms` is given.
- `foreman_handoff(session, to?, token?, owner?)` -> `released` (the lease, or null when none was
  held): frees the lane for another foreman. A live lease needs the holder's session and the
  `foremanToken` its taking call returned; the session alone, even learned from `FOREMAN_BUSY`,
  is refused `NOT_FOREMAN` and changes nothing (#2609). With `owner` and no token, a person must
  confirm through an MCP client with elicitation (`CONFIRMATION_REQUIRED` otherwise, and always
  from `factory call`, which every foreman uses); no MCP server serves the factory host yet, so
  until one does the owner waits for the lease to run out. A lease that ran out frees for any
  session, with no token. With `to`, that session is no
  longer superseded (`restored`: it, or null when it was not), so the webhook wake's bound thread
  can take the lane again after an interactive foreman hands it back; only the session that
  holds the lane, or held it last, may name `to` (`NOT_FOREMAN`).
- `event_resolve(id, note)` -> `resolved`. Refuses `NOT_FOUND`.
- `lane_pause(reason?)`, `lane_resume(reason?)` -> `paused`; resuming answers `lane-error`.
- `cell_attach(branch, thread)` -> `cell`, whose `threads` lists every thread attached to it.
  Refuses `NOT_FOUND`.
- `cell_scope_hold(branch, proof, session)` and `cell_scope_resume(branch, proof, session)`
  require the live exclusive foreman and a trusted writer authority. Both refuse by default.
  The result identifies the proof, branch, repository, run, scope, head, gateway claim expiry,
  transition time, state and preceding hold. SCOPE_PROTECTED means work must stay protected.
  CELLS_FULL means there is no seat to reacquire. Normal foreman and capacity refusals apply.
  A proof is an opaque non-secret reference. A completed scope keeps the claim, worktree and
  host occupied. The seat remains occupied until finalization confirms both independent
  recovery and write protection for the same hold. Resume names a fresh proof for the same
  owner and hold. It reacquires capacity without starting work. On uncertain results the
  foreman keeps writes fenced and reconciles the durable receipt through
  `cell_scope_receipt(proof, session)` before any further effect.
- `cell_park(branch, question, session?)` -> `parked`, `branch`, `issues[]`, `leaseUntil`,
  `answered[]`: parks a cell waiting on an owner decision. Posts one comment with the question
  and an extended lease (at least 7 days), assigns the owner (`@me`) and adds `needs:decision` on
  each issue, frees the cell's seat (emitting `queue-room` when freeing a full ceiling), keeps
  its worktree, answers open `ejected`, `ejection-limit` and `gate-change-held` events for the
  branch, and lists the question (with `branch`) in `owner_queue` until triage plans it again. A
  foreman names its `session`; the owner names none. Refuses `VALIDATION_ERROR`, `FOREMAN_STALE`,
  `FOREMAN_BUSY`, `FOREMAN_LOST`, `NOT_FOUND`, `ALREADY_PARKED`, `MERGE_QUEUED` and
  `WRITE_FAILED`.
- `gate_allow(branch, reason, head, session)` -> `allowed`, `branch`, `head`: a diagnosis found
  the gate edit to be the right repair, for that head only (`GATE_EDIT_IN_REPAIR` names it). A
  later commit needs a new `gate_allow`. `head` must be one commit that the branch holds, here or
  on origin, and the base does not; it may be behind the branch's tip. A refusal keeps any earlier
  allowance.
  `session` must hold the lane's live lease. Refuses `VALIDATION_ERROR`, `FOREMAN_REQUIRED`,
  `FOREMAN_STALE`, `FOREMAN_LOST`, `NOT_FOUND` and `GATE_CHECK_FAILED` (git or origin could not
  say whether the branch holds `head`).
- `measure_approve(branch, reason)` -> `approved`, `branch`, `head`, `state` (`queued`, or `held`
  with `holdReason` `queue-full` when the queue is full), `answered[]`: releases a branch held for
  `gate-change` or `measure-change` to the queue and approves that exact head (a later commit
  re-triggers the hold). Served on `factory` only, never `factory-cell`. Refuses
  `VALIDATION_ERROR` and `NOT_FOUND`.
- `lane_drop(branch, reason, session?)` -> `dropped`, `released[]`: dequeues the branch, releases
  each issue with one comment and forgets the cell. A released issue goes back to
  `status:planned` unless another branch's live claim still holds it. A foreman names its
  `session`; the owner names none. For a `merging` entry, reads the pull request's merge progress
  on GitHub first so a queued, auto-merge or already-merged pull request is never dropped. Refuses
  `VALIDATION_ERROR`, `FOREMAN_STALE`, `FOREMAN_BUSY`, `FOREMAN_LOST`, `NOT_FOUND`, `READ_FAILED`
  and `MERGE_QUEUED` (the branch is in GitHub's merge queue, has auto-merge enabled or has already
  merged, where dropping it would lose its landing record: wait, or remove it from the queue /
  disable auto-merge on GitHub, `lane_resume` a paused lane and wait for its `ejected` event
  first).
- `lane_prioritize(branch, reason, session?)` -> `prioritized`, `branch`, `by` (the session, or
  `owner`), `from`, `to` (1-based positions), `fromList`, `toList` (`queue` or `held`): moves a
  branch to the front so it is the next one validated, without dropping anyone. It goes ahead of
  every branch still waiting its turn and behind every branch under way (validating, validated,
  `merging`, `merge-queued`, or queued again with its pull request open), so no validation is
  stopped and no merge order changes. A branch held `queue-full` is admitted at the front when
  `lane.queueMax` leaves room; with the queue full it goes first among the held branches, marked
  `prioritized`, and the lane admits it first, at the front, when room opens: never past
  `lane.queueMax`. Records `prioritized`. Who may call it is as for `lane_drop`: the foreman
  names its `session`, the owner names none; served on `factory` only, never `factory-cell`, and
  no gateway route serves it. Refuses `VALIDATION_ERROR`, `FOREMAN_STALE`, `FOREMAN_BUSY`,
  `FOREMAN_LOST`, `NOT_FOUND`, `ALREADY_AT_FRONT`, `ENTRY_MERGING`, `ENTRY_UNDER_WAY` and
  `HELD_FOR_OWNER` (held for `gate-change`, `measure-change` or an experience review: the owner's
  decision releases it).
- `plan_list()` -> `plans[] {id, provider, used, elapsed, room, left, pace, daysToReset,
  aboveCeiling, resetsAt, stale?}`, every weekly window but Claude's Fable window, which only
  Fable draws on (a cache's provider is its `driver`, so every Claude instance counts as Claude;
  `stale` says why a window whose cache has not been refreshed since it reset, or for longer
  than the window lasts, is never assigned); `ceiling`; `next` (the plan `cell_register`
  assigns: among the plans whose provider `cells.providers` admits (Claude's and Antigravity's
  by default, never Codex's, since cells implement on Opus or Neon), the highest `pace`,
  `left`, the room below `plans.ceiling`, over the days to its reset, so each plan is spent by
  its own reset; null when no plan can take a cell). Refuses `PLANS_UNREADABLE`.
- `ejection_excuse(branch, reason, session)` -> `branch`, `attempt`, `cause`, `ejections`,
  `excused`, `counted`, `limit`, `answered[]`: the cell's latest ejection was not its branch's
  fault (a known flake), so it stops counting toward `cells.maxEjections`; under the limit again,
  it answers the open `ejection-limit`. `session` must hold the lane's live lease. Refuses
  `VALIDATION_ERROR`, `FOREMAN_REQUIRED`, `FOREMAN_STALE`, `FOREMAN_LOST`, `NOT_FOUND`
  (no cell, or no ejection) and `ALREADY_EXCUSED`.
- `lane_start()` -> `running`, `runId`, `pid`. Refuses `HOST_NOT_SET`, `NOT_LANE_HOST`,
  `LANE_LOCKED` (one lane per machine), `REQUIRED_CHECK_MISSING`, `NODE_MISSING` (the Node
  `.nvmrc` names is not installed under fnm, nvm or nvm-windows; validation and coverage run
  on it), `NODE_UNPINNED` (`.nvmrc` holds an alias such as `lts/*`, not a version number),
  `TOOLCHAIN_MISMATCH` (`packageManager` exactly, `engines.node` at least, read on the
  `.nvmrc` Node with its bin directory first on `PATH`, or in `validate_in = "machine"` mode
  compared against the image's toolchain in `host-status`), and in machine mode also
  `HOST_UNAVAILABLE` (the Loam OS service is unreachable or refused `host-status`) and
  `HOST_CAPACITY_TOO_LOW` (`capacity.machines.max` is below `lane.slots + 1`, or below
  `lane.slots + 2` after measured headroom permits a parallel checkpoint build). Once
  running, a branch whose own `.nvmrc` names a Node the host (or image) lacks, or that deletes or
  blanks `.nvmrc`, is ejected as `node-missing`; main's own pauses the lane.
- `lane_stop(force?)` -> `running`; a running validation finishes first unless `force` (then it
  goes back to the front of the queue): `{running: true, stopping: true, finishing[]}`. Stops
  only this repository's lane, and refuses `LANE_LOCKED` when the lock's process cannot be
  confirmed by its start time.
- `lane_run(steps?, readmit_event?)` runs the loop in the foreground. It has the host, lock,
  required check and toolchain prerequisites of `lane_start`. With `readmit_event` it does
  one isolated step for that open ejection and returns `readmission`. Only the AFD lane on
  its lane route can send the request. Deployment and ordinary restarts select no ejections.
  Use the event id from `lane-status` during a gap between runs. Leave an active lane alone.
  The operation never edits a branch or PR, pushes or enables auto-merge.

  The documented list has one entry, lushly-dev/afd#4647 (comment 7749777929). The Linux
  PostgreSQL 19 Test step must show only the elapsed-time assertion in
  `state_authority::fence_retry_bounds_lock_wait_to_verify_deadline` at 3.3 seconds or
  more, short of the four-second lock release. PG16 and PG18 must pass. The only other
  failure must be ci-ok reporting that same Umbel run. Missing, mixed or ambiguous evidence
  leaves the ejection open. The original review, passing validation and pushed head,
  PR branch, main base, removal commit, off-queue state, original closing references and
  green required checks must still agree. A move of main that requires revalidation
  leaves the ejection in place. The normal gateway verification, review and
  claim checks apply to `pr-merge(enqueue_only=True)`.

  Read `readmission.outcome` and `detail`. A `queue-readmission` event links the source event,
  original run, branch and attempt to the PR, pushed head, group and flake. A refusal leaves
  the ejection in place. The lane checkpoints the attempt and a `merge-queued` entry before
  sending once. Even a lost reply consumes that attempt. While `uncertain`, the loop reads
  PR status before other queue work. An unchanged off-queue read cannot prove non-delivery.
  Read `sendError` for the original send error. Wait for a matching queue or merge receipt,
  closure, a new removal or a confirmed head change with nothing pending. Never resend.
  A confirmed entry follows the usual queue monitoring and landing path.
- `lane_host_probe()` -> `record {id, name, cores, memoryGb, freeDiskGb, missing[], measured,
  suggestedSlots, probedAt}`, published to `refs/factory/hosts/<id>` on origin through the
  gateway's `ref-publish` (GATEWAY_UNAVAILABLE without one; no `git push`); `id` is the
  machine's alias (FACTORY_MACHINE_ALIAS, else ~/.config/factory/machine-alias), never its host
  name. `measured` and `suggestedSlots` are computed from local solo validation memory
  measurements (`hostMeasurement`, with a 4-cores-per-slot floor; in machine mode a slot is the
  machine's memory limit plus a 2 GB overhead allowance, or 1.25 times the highest of the last
  10 usable host free-memory drops solo machine runs have shown if that is lower; a run beside a
  GitHub Actions runner job, or a drop above the limit plus 2 GB, gives none) when present,
  falling back to
  the previous published record otherwise. `moved {records[], laneHost {from, to}}` when the
  probe moved a record or FACTORY_LANE_HOST off this machine's host name.
- `lane_host_list()` -> `machines[]` (the records, with `reachable`: probed in the last 24
  hours, and `ready`: reachable and missing nothing).
- `lane_host_set(id, drain?, recover?)` -> `host`, `previous`; with `drain`, `draining` and
  `moveTo`; with `recover`, `rebuilt {queue, claims}` from origin's queue refs and GitHub's
  claims (a person confirms recovery), and `refused[] {branch, reasons}` for each queue entry
  left out because it closes outside work the owner no longer accepts. Its issues are those of
  its claims, its local and published cells, its entries already queued here, its pending
  hand-off for the head the ref holds and its open pull request (not a fork's) closes; a queued
  entry keeps them all. A refused entry's pull request is taken out of GitHub's merge queue and
  off auto-merge, then its queue ref deleted, then its hand-off requests dropped. A pull request
  or ref step that fails, or a pull request GitHub still holds, keeps the ref and the requests
  for a person to clear and adds why to its `reasons`; a request that cannot be deleted once the
  ref has gone is named there too, and ingest judges the issues it names. Once the owner
  accepts the work, the branch's author hands it off again with `lane_handoff`. Refuses
  `NOT_FOUND`, `HOST_NOT_READY`, `LANE_BUSY`, `READ_FAILED` (an issue, hand-off or pull request
  could not be read, or, with refs queued, the list of trusted authors could not; nothing is
  changed), and `NOT_LANE_HOST` for a drain run on another machine than the lane host.
- `lane_report(run?, compare?)` -> `run`, `mergedPerHour`, `validationsPerMerge`,
  `productiveShare`, `staleRuns`, `reruns`, `baseAdvances`, `rerunLimitAdvances` (those whose
  required check stood in), `provenanceRerecorded` (generated-file merges resolved by
  `regenerate`), `flakyValidations` (validations whose `flaky` names a suite that passed
  only on its single retry), `flakyRerunsPerMerge` (the suites those retries saved, one per
  suite per validation, over merges; null with none merged or for a run summarized before it was
  counted), `ejections`, `excusedEjections`
  (by cause or `ejection_excuse`),
  `foreman {wakes, wakesPerMerge}`, `byPlan[]`,
  `byRoute[]`, `prs[]`, `experiences[]`, `digest`; with `compare`, `delta`. Refuses `NOT_FOUND`.
- `lane_revert(prs, reason, session?)` -> `revertPrs[]`, `reverts[] {pr, revertPr}`, `reason`:
  opens one revert pull request for each factory-merged PR in `prs`, validating every PR before
  opening any, and records a `reverted` record for each. A foreman names its `session`; the owner
  names none. Refuses `VALIDATION_ERROR`, `FOREMAN_STALE`, `FOREMAN_BUSY`, `FOREMAN_LOST`,
  `ALREADY_REVERTED`, `NOT_FOUND` (suggesting `lane_report`), `NOT_MERGED` and `WRITE_FAILED`.
- `dial_get(key?)` -> `key`, `value`, `default`, or `dials[]`. Refuses `NOT_FOUND`.
- `dial_set(key, value, session?)` -> `key`, `value`, `previous`, `default`. A foreman names
  its `session` (the owner, setting a dial by hand, names none). Refuses `FOREMAN_STALE`,
  `FOREMAN_BUSY`,
  `NOT_FOUND`,
  `DIAL_OUT_OF_RANGE` (`lane.slots` up to the lane host's `suggestedSlots`; `host.buildDir`
  an absolute directory, or empty; `cells.providers` a comma-separated list from `claude`,
  `antigravity` and `codex`) and
  `CONFIRMATION_REQUIRED` for the owner's `review.*` dials.

## Dials

`lane.slots` 1, `cells.max` 3, `cells.issuesMax` 1, `host.minFreeGb` 8, `host.minFreeDiskGb` 20
(at the lane's slots and their build output), `host.buildDir` empty (where the slots' Rust
build output goes, such as a data volume, which must exist: a missing one, an unmounted
volume, pauses the lane; empty keeps it in the slots' directory),
`lane.queueTarget` 2,
`lane.queueMax` 10, `plans.ceiling` 85, `cells.providers` `claude,antigravity` (the
providers whose plans a cell may start on, from `claude`, `antigravity` and `codex`; an
Antigravity plan counts once T3 Code's cache lists its weekly window),
`lane.coverageEvery` 5, `lane.checkTimeoutMinutes` 90 (the required check on a pull request,
and then the wait in a merge queue), `lane.maxBaseReruns` 2 (100 all but
turns the guard off), `claims.leaseHours` 24, `foreman.leaseMinutes` 30, `cells.maxEjections` 3,
`experience.hold` false, `lane.autostart` true, `logs.keepDays` 30, and the owner's
`review.*` dials.

## State and claims

Claims live on GitHub. The lane's own state (cells, queue, events, dials) is in the per-user
data directory, keyed by repository (`BOTCORE_FACTORY_DATA_DIR` overrides the base), behind
one lock and written atomically (temp file and directory fsynced before and after rename; closed
events and finished runs trimmed to bounded history while open events and active runs stay);
every change is appended to `log.jsonl`. An append to it or to `records.jsonl` first cuts a last
line that a full disk or a crash left partial, holding the lock on `append.lock`, a file that
stays. The measurement records (`records.jsonl`, append-only)
hold the facts the report and the improvement loop compute from: cell registered, enqueued
(queued or held), and, from the lane loop, validated, ejected and merged, each with its attempt,
plan, route and execution profile, with incremental branch and run summaries cached in
`records-summary.json`.

## Adapter

`[plugins.factory]` in `botcore.toml` (`[tool.botcore.plugins.factory]` in `pyproject.toml`):
`labels` (the label definitions intake reads), `prequeue` (named stages:
`{ name, run }`), `review_evidence` (`{head}` stands for the head being enqueued, `{worktree}`
for the cell's worktree, which the lane's own run needs: it runs from a clean `review` slot at the
base, so a change to the verifier binds only once it is on the base and the lane restarts; it
exits 0 to accept and 3 to refuse, and any other exit is the lane's trouble), `review_source`
(`evidence`, the default, runs `review_evidence`; `gateway` reads the factory gateway's
`review-get` for the exact head instead, at `lane-enqueue` and before each validation: only a
passing record with a lane besides a self-review is accepted, and a gateway that cannot answer
pauses the lane), `review_writer` (with `review_source = "gateway"`: `any`, the default, takes
any passing record; `bound` takes only one of the queued branch made by its own writer token, a
`session` writer for a session's entry and a `cell` writer otherwise, #4365), `body_check`
(`{body_file}` names a file holding a pull request body; `lane-enqueue` runs it from the cell's
worktree on the body file, and the lane runs it from the clean `review` slot at the base on the
whole body it is about to post, before the push; it exits 0 to accept and 3 to refuse, and any
other exit is the lane's trouble; a repair's open PR is given that body before the push, so the
run the edit starts is on the older head, and a push that then fails leaves that body, naming a
head not pushed, until a later attempt reaches the push and writes it again), `test_changes`
(`{base}`, `{head}` and `{worktree}` substituted; prints `report-test-changes.mjs --json`; the
lane runs it from the clean `review` slot at the base on the folded commit before validation,
attaches the report to the cell and attempt records, and holds `area:factory` branches with
`holdReason` `gate-change` when it reports findings),
`gate_paths`, `regenerate` (`[[plugins.factory.regenerate]]`: `name`, `paths` globs and
`run`; when a merge of the base conflicts only in those paths, the lane runs `run` in the slot
while the merge is open, and it writes and stages them, then the lane commits the merge; a `run`
that exits non-zero ejects as `conflict`, one that cannot run is the lane's trouble), and the
lane's later keys: `validate`, `revalidate` (Loam OS machines only: the rerun after main moved,
with `{carry_from}` as one argument and `{moved}` as the last), `coverage`, `install`,
`required_check`, `base_branch` (default `main`), `units` (an argument list the lane runs with
changed paths appended; it prints a JSON list of unit names, `"*"` for all), `shared_paths` (globs
every unit reads), `unshared_gate_paths` (globs of `gate_paths` that remain repair-protected but go
through `units` rather than invalidating every branch when main moves; `shared_paths` still wins,
and a waiting branch whose own diff touches `shared_paths` or `gate_paths` still validates again;
in AFD this lets disjoint branches such as Loam and Specimen advance past lane-package merges while
branches touching a published npm package still rerun because they share `dir:.changeset` and
`workflow:alfred.yml`, lushly-dev/afd#4906), `revalidate_paths` (lockfiles, dependency manifests
and toolchain pins main
may not change for the required check to stand in past `lane.maxBaseReruns`; unset,
`gate_paths`), `main_checks` (check-run names on main, globs, `!` excludes; empty: all),
`receipt`, `ui_paths`, `screens`, `preview`,
`ignore_branches`, `slot_clean_paths` (literal relative paths inside a slot checkout whose ignored
build output is moved aside into the slots parent directory and deleted when a slot is recycled or
swept), `measure_paths`, `trend_issue`, and the Loam OS machine keys: `validate_in` (`"slot"` or
`"machine"`), `machine_repository`, `machine_workspace` (path holding `state/loamos/server.json`
and `state/keys/http.token`), `machine_url` (optional explicit loopback `http://` URL with port),
`machine_checkpoints` (default false), `machine_image`, `machine_size`,
`machine_step_policies`, `machine_step_timeouts` (seconds, 1 to
21600), `machine_verify_record` (relative output path, default `.git/afd-verify-record.json`,
required non-empty when `validate_in = "machine"`), `verify_record_check` (argument list run
from the clean `review` slot at `base` with `{record_file}`, `{worktree}` and `{updates}`; a
rerun that carried steps appends `--prior <earlier record> --prior-head <its head>`),
and the local trunk keys: `landing` (`"github"` by default, or `"trunk"`), `trunk_repo`
(path to the bare trunk repository, required when `landing = "trunk"`), the second form of
`units` (invoked with `--commit <base>` in a clean checkout of the base, never the change,
printing `[{unit, paths, dependsOn}]`), `checks` (`[{name, run, timeout_seconds?}]` fast-tier
unit checks with `{unit}` substitution, stored by `(check, digest)` in `results.sqlite3`, reused
only within the same change in T1), `tree_checks` (`[{name, run}]` run on the exact candidate
just before landing), `tree_check_budget_seconds` (default 15s total wall-clock budget) and
optional `slow_step` (argument list with `{unit}` used to re-run only the failing unit's step
during slow-tier culprit search, falling back to `validate`).
Local Trunk commands: `lane_status` adds `trunk: {main, green, greenLag: {changes, minutes?}}`;
`lane_enqueue` returns `change` and affected `units[]` (capped at 20 with
`unitsTotal`), and refuses `CONFLICT` or `UNITS_FAILED`; `check_plan(worktree)` returns `{tip,
mergeable, conflicts, units: [{unit, result: passed|failed|unknown}], reused, toRun}` (each list
capped at 20 with `conflictsTotal`, `unitsTotal`, `reusedTotal`, `toRunTotal`) and refuses
`NOT_CONFIGURED`, `NOT_FOUND`, `DIRTY_WORKTREE` or `UNITS_FAILED`; `change_get(change|branch|issue|
commit|pr, include?, limit?)` reads one permanent change record (including `evidence[]`,
`ejections[]`, `claim`, live issue `state`, `reverts` and `revertedBy`) from `changes.sqlite3`.
Commands are argument lists, never shell strings.
"""
