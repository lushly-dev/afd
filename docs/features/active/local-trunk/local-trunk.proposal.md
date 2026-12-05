# Local Trunk: the lane lands changes itself

The factory's lane becomes the merge queue. A trunk host on the owner's network holds the
authoritative repositories, and the lane lands a change there with one compare-and-swap on `main`
once every unit the change affects has a passing check for its exact inputs. The full suite runs
on batches after landing and reverts what it rejects, and a `green` ref trails `main`. GitHub
stays the mirror, the issue tracker and the public front door. A change's record takes over what
pull request bodies and comments carry today.

This is the plan for growth. The first step, already planned in Lushly, unblocks Lushly within
days and may carry the present target alone. The trunk is built alongside it and is not held for
a trigger. The owner asked on 2026-11-30 whether there was a reason to wait, and decided the
same day to build it from the start ([Phases](#phases)).

## Status

- **State:** active from 2026-12-02 by the owner's direction, after it was proposed on
  2026-11-30. [STATUS.md](STATUS.md) records progress, and the epic is
  [#3847](https://github.com/lushly-dev/afd/issues/3847). Written against `main` at `40ad07696`
  (AFD) and `b45317b0` (Lushly).
- **Origin:** a conversation with the owner on 2026-11-30 about whether git and GitHub fit the
  volume agents produce. He named a queue that changes wait in for hours, agents blocked on the
  merge process, and the projected cost of hosted runners for a private repository at that
  volume. The answer was to keep git as the storage format and move landing, checking and the
  record onto his own machines.
- **Relation to the [Software Factory](../../active/software-factory/software-factory.proposal.md):**
  this changes what the lane does after a branch is handed over. Cells, the foreman, intake and
  the improvement loop stay as they are, and `lane-enqueue` keeps its input.
- **Relation to the [Factory Gateway](../../active/factory-gateway/factory-gateway.proposal.md):**
  the gateway stays the only writer to GitHub and becomes the only writer of the trunk host's
  queue refs. This proposal removes most of the lane's GitHub writes (`pr-open`, `pr-merge`, the
  checks it polls) and adds three, `mirror-push`, `issue-close` and `pr-close`. It needs every
  factory ref to be written through the gateway first. The hand-off's refs are, since
  [#3608](https://github.com/lushly-dev/afd/issues/3608) landed on 2026-11-30. The host records
  are not: [#3467](https://github.com/lushly-dev/afd/issues/3467) closed without moving them,
  and [#3851](https://github.com/lushly-dev/afd/issues/3851) now tracks that.
- **Relation to Lushly's
  [queue-final-speed plan](https://github.com/lushly-dev/lushly/blob/main/Docs/features/active/queue-final-speed.plan.md):**
  that plan is this proposal's phase T0, unchanged. It makes the new machine Lushly's queue runner
  and shortens the final, which every later phase needs.
- **Published accounts:** GitHub, OpenAI and Anthropic each described source control at agent
  volume in the eight weeks before this proposal. The owner sent the three on 2026-11-30, after
  the design was written, and they were read against it
  ([What others have published](#what-others-have-published)).
- **Verified:** the facts in [What exists today](#what-exists-today) were read on those commits.
  The measurements in [The problem](#the-problem) were read from GitHub's API and from
  `git log` on 2026-11-30. No code was built or run except the scenario checks
  ([Checks](#checks)).
- **Read, not checked:** the three published accounts and the survey cited in
  [Alternatives considered](#alternatives-considered) were read on 2026-11-30. Their figures
  are their authors' own.
- **Not verified:**
  - How long a full final takes on the trunk host, and how many core-minutes the fast checks take
    per change. Nothing has been timed on that hardware.
  - That each unit's check reads only the inputs its unit declares. The design depends on it and
    measures it ([Checks and their results](#checks-and-their-results)).
  - What share of Lushly's changes touch a shared path, and how often its changes collide.
  - How a GitHub ruleset behaves with the factory's App as the only actor allowed to push `main`.
  - How fetch, clone and history tools behave on a `main` that grows several times faster than
    today's.
  - How AFD's release flow works once only the App may push `main`: its version pull request
    merges on GitHub today. T4 reworks it.
  - Which check Lushly's Dependabot pull requests must pass and where it runs. Lushly's plan
    was read for its queue, not for this.
  - Whether the model plans can supply the growth this plans for. That limit belongs to the
    factory's [capacity](../../active/software-factory/software-factory.proposal.md#capacity).
- **Jobs:** twenty-two, written as scenarios, checked ([Checks](#checks)) and walked by three
  readers who did not write them, then read once more after the revision and reviewed by two
  more before publishing ([Walking the paths](#walking-the-paths)). The owner accepted T1's
  fourteen in the proposed order on 2026-12-02, and can still cut or reorder those not yet
  filed. The jobs of T2 to T4 are his to cut, add and rank
  ([For the owner](#for-the-owner)).

## Decisions

The owner's answers of 2026-11-30, and of 2026-12-02 where a row gives that date.

| Question | Decision | What it changes |
|---|---|---|
| A red trunk | `main` on the trunk host may be red for minutes, with a `green` ref trailing it | Fast checks gate a landing; the full suite runs after, on batches ([Two tiers and `green`](#two-tiers-and-green)) |
| First repository | Lushly. AFD's queue works and its hosted checks cost nothing, so AFD may adopt later | T1 to T3 exit on Lushly; AFD is T4 |
| Planning | Epics and sub-issues stay in GitHub Issues, at least to start; AFD needs public issues in any case | No issue tracker here. The gateway closes an issue when the full suite has passed its change, and claims stay with the gateway |
| Target | The capability to land roughly 1,000 changes a week on Lushly, with room to grow through 2027 | [Capacity](#capacity); T2 starts on a measured trigger |
| Outside contributors | They must stay possible on AFD | A GitHub pull request stays the front door and is brought in as a change ([GitHub](#github-mirror-issues-and-front-door)) |
| The new machine | A clean slate, set up for the right design | It becomes the trunk host; T0 uses it as Lushly's queue runner first |
| Where the code lives | Shared between Lushly and AFD wherever possible, so it is maintained once | Everything here is built in `botcore-factory`; Lushly moves onto the plugin, as the factory's Phase 4 plans |
| The first step | Lushly's queue-final-speed plan goes ahead unchanged on the new machine | T0 |
| Telemetry | The plan includes telemetry good enough to monitor and adjust, and an agent will review the process about every 12 hours and make fixes where they help | [Telemetry](#telemetry): the trunk's records and measures join the factory's improvement loop |
| The gateway's machine | It moves to the trunk host, beside the lane | A hand-over depends on one machine ([Standby, restore and the machines](#standby-restore-and-the-machines)) |
| When the trunk is built | Alongside T0, with no trigger to wait for | T1 starts at once. Cutting Lushly over stays a separate step of the owner's, taken with T0's baseline in hand ([Phases](#phases)) |
| The 12-hour review | One review covers Lushly and AFD and improves them together where it can | Three rules keep that sound ([Reading it and acting on it](#reading-it-and-acting-on-it)) |
| The standby | The main agent runner | The App's key and the copies sit on a machine that also runs cells, under users of their own ([Security](#security)) |
| Build order (2026-12-02) | T1's fourteen jobs, in the order of the [Jobs](#jobs) table; he can still cut or reorder those not yet filed | The proposal is active, and the first three jobs are issues under its epic ([STATUS.md](STATUS.md)) |
| Lushly onto the plugin (2026-12-02) | It waits until the new queue runner has a week of baseline | T0's numbers are measured with nothing else changed on Lushly's lane ([Phases](#phases)) |

The rows on when the trunk is built, the 12-hour review and the standby began as this
proposal's recommendations. The first two answered questions he asked on 2026-11-30: whether
there was a reason not to build the trunk from the start, and whether the 12-hour review should
cover both repositories and improve them together. He agreed to all three the same day, after
the proposal had merged. The two rows of 2026-12-02 are his answers to the two recommendations
made that day, when he asked whether the work was worth starting before the trunk host was set
up.

## The problem

A change is ready long before it lands. The figures below were read on 2026-11-30.

**AFD** (public, 792 pull requests merged from 2026-11-23 to 2026-11-30):

- The merge queue builds up to five entries at once, each on top of everything ahead of it, and
  rebases what passes. Its last 100 merge-group `ci-ok` runs spanned 8.7 hours with a median of
  23.7 minutes (p90 29.6); 78 passed, 20 failed and 2 were unfinished. That is 11.5 runs an hour
  against a ceiling near 12.5, and about 9 landings an hour.
- Of the 76 pull requests not from Dependabot that merged between 08:53 and 21:34 UTC, the median
  waited 34 minutes from opening to its first enqueue and 96 minutes from that enqueue to the
  merge (p90 216). A check of the change takes 24 minutes, so most of that is time in line.
- 27 of the 76 were enqueued more than once. The queue removed entries 36 times without merging
  them: 23 for a merge conflict, 11 for failed checks, 2 by hand. The longer a change stands in
  line, the more lands ahead of it.
- A fleet change's suite runs at least four times: in the lane (`pnpm verify`, one to three times
  when `main` moves), on the pull request, on the merge group and on `main`
  ([`lane_merge.py`](../../../../endpoints/botcore/plugins/botcore-factory/src/botcore_factory/lane_merge.py),
  `ci-ok.yml`, `ci.yml`). While one branch is in GitHub's queue the lane pushes and merges nothing
  behind it.
- A result belongs to a commit. A rebase makes a new commit, so every check runs again even when
  no file it reads changed. Pull request #3514 carries two comments that only re-verify the same
  work after a rebase.

**Lushly** (private; coarse figures, as the factory proposals give them):

- One final validation runs at a time, on a 10-core Mac mini. A full final took about 50 minutes
  and was cut to 42 (Lushly's queue-final-speed plan, 2026-11-28). In five merge groups sampled on
  2026-11-30, finals ran 19 to 46 minutes and entries waited from a few seconds to 116 minutes
  for the runner.
- The owner stopped producing changes when more than 40 were queued at about 120 minutes each. He
  had produced them in a third of a day, and noticed the backlog only after it had built.
- Hosted runners are metered for a private repository. AFD used about 470,000 hosted runner
  minutes from 2026-11-25 to 2026-11-30, free because it is public. The owner held Lushly's
  volume down to avoid paying for the same.

**What a pull request carries.** Of 75 merged AFD pull requests sampled, 5 had any comment. The
body holds the record: #3615's `afd-findings` block lists 38 findings over at least seven review
passes, each pass keyed to a tree. The comments seen were a re-verification after a rebase
(#3514), a hold until another issue lands (#3536), a scope hand-off (#3569), CodeQL's threads
(#3588) and Dependabot's. Among the comments read, none was a discussion of a diff.

## Goal

1. A change lands when its own checks pass. It waits only for changes that affect the same units.
2. A conflict is reported as the change is handed over, or within one lane step when `main` moves
   afterwards.
3. A check's result is reused wherever the inputs it read are unchanged, across rebases, repairs
   and moves of `main`.
4. The full suite runs on batches after landing. A change it rejects is reverted and returned to
   its cell, with its issue still open, without a person tracing it. `green` names the last
   commit it passed.
5. A fleet change needs no pull request. Its record holds the findings, the evidence, the notes
   and the holds, and is kept for good.
6. GitHub keeps the issues, the public repository and the way in for outside contributors. Its
   `main` always ends at a commit the full suite passed.
7. Checking a fleet change uses no hosted runner minutes.
8. The owner is told when changes arrive faster than they land, before a backlog builds.
9. Losing the trunk host loses no landed change.
10. Lushly lands 1,000 changes a week on the owner's machines, with a time to land measured in
    minutes and room for several times that volume.

## What exists today

Read on `main` at `40ad07696`.

- **The lane already skips a re-check when it is safe.** When `main` moves under a validated
  branch, [`lane_advance.py`](../../../../endpoints/botcore/plugins/botcore-factory/src/botcore_factory/lane_advance.py)
  advances the branch without validating again if `main`'s changes touch no shared path, the
  branch still merges cleanly (`git merge-tree`) and the two sets of changes affect no common
  unit. Otherwise the whole validation runs again, up to `lane.maxBaseReruns`. This proposal keeps
  the rule and makes it finer: a result per unit, so an overlap reruns the units that overlap.
- **Units exist, and they are coarse.** The adapter's `units` command
  ([`scripts/factory-units.mjs`](../../../../scripts/factory-units.mjs)) maps changed paths to
  `package:<name>` with its dependents, `workflow:<file>`, `dir:<directory>` for every changed
  file, and `*` for a change to the lockfile or any `package.json`.
  [`botcore.toml`](../../../../botcore.toml) lists 27 shared paths. Of the 802 commits on `main`
  from 2026-11-23 to `f7f2c41d8`, 206 touch a shared path (workflows 75, the lockfile 45, a `Cargo.lock` 42)
  and 303 touch `.changeset/`.
- **Validation is serial in practice.** `lane.slots` defaults to 1, more than one has not run
  live, and a host lock allows one validation at a time across AFD's lane and Lushly's script
  lane.
- **The hand-over is in place.** `lane-enqueue` on the lane host, or `lane-handoff` from another
  machine, runs the cheap checks in the cell's worktree, requires a passing review of the exact
  head and checks the body's `afd-findings` block. The head goes to `refs/factory/queue/<branch>`
  and the cell ends its turn. A cell's command line serves seven commands.
- **The lane's GitHub writes go through the gateway.** Since
  [#3645](https://github.com/lushly-dev/afd/pull/3645) the plugin's pushes, pull requests,
  merges, claims and variables are gateway commands on the caller's route, and they fail closed
  (`GATEWAY_UNAVAILABLE`). The lane still opens a pull request, polls `ci-ok`, enters GitHub's
  queue and polls for the merge. The hand-off's inbox and handoff refs and the deletion of
  queue refs joined the gateway on 2026-11-30
  ([#3608](https://github.com/lushly-dev/afd/issues/3608)). The host-record refs still go
  straight to `origin` ([#3851](https://github.com/lushly-dev/afd/issues/3851)). Those two
  facts were read again on 2026-12-02, after the commit this section names. The gateway's
  G0 has landed and G1 is in progress ([STATUS](../../active/factory-gateway/STATUS.md)).
- **Host roles are decided.** The owner's decisions of 2026-11-30
  ([STATUS](../../active/software-factory/STATUS.md)) give one dedicated Linux lane host both
  lanes, put cells on Linux agent runners (a main runner and two smaller ones), keep the
  workstation and the laptop free of fleet load, and take the always-on Mac out of lane and
  coding work. The trunk host here is that lane host.
- **Records are measurements.** The lane appends facts to `records.jsonl` for `lane-report`. The
  gateway's journal is a log of calls, kept 365 days. Neither can be looked up by change.
- **Undo and host moves exist.** `lane-revert` opens a revert pull request per merged pull
  request. `lane-host-set` moves the lane to another machine, with `drain` or `recover`; a
  machine's readiness record counts as reachable for 24 hours.
- **The lane has gates beside validation.** It runs the adapter's `test_changes` report from its
  own checkout of the base, runs `coverage` on `main` every `lane.coverageEvery` merges and
  after a gate-path merge, and for a change to the interface runs `screens` and, with
  `experience.hold`, waits for `experience-accept`.
- **Lushly is not on the plugin.** Its lane is its own scripts, its queue batches entries so one
  final can merge up to five, and its plan for the new machine is T0 below.

## Design

```
cells (any machine)                         trunk host                           GitHub
  worktree ── lane-enqueue / lane-handoff
                 │  (push through the gateway)
                 ▼
           queue ref ─► lane ─► unit checks (results by input digest)            issues, claims
                          │     tree checks on the exact candidate               (through the gateway)
                          ▼
                compare-and-swap main ──► standby
                          │
                full suite on batches ─► green ── mirror-push ──►               main (ends at green)
                          │                 └──── issue-close ──►               issues closed
                culprit ─► revert lands ─► cell told, issue stays open
```

### The trunk host

One machine holds a bare repository for each factory repository and runs that repository's lane.
Cells keep working in worktrees on their own disks; nothing mounts a repository over the network.

- **Reading.** Every machine fetches from the trunk host over the owner's private network. Each
  machine's git configuration names it through one alias, which the plugin writes from the
  recorded lane host: `lane-host-probe` updates it, so a move of the lane moves every machine's
  `origin`.
- **Writing.** Cells and sessions write only `refs/factory/*`, through the gateway. A branch
  goes through `branch-push`, which gains the trunk host as its target for those refs. It keeps
  the checks it makes today: a cell or a session pushes only under `refs/factory/queue/`, under
  a lease on the head it expects, and a commit the owner did not author is refused. Since #3608
  the hand-off's other refs go through the gateway too: its requests and status
  (`refs/factory/inbox/*`, `refs/factory/handoff/status`, `refs/factory/handoff/ejected/*`)
  through `ref-publish`, its branches (`refs/factory/handoff/branches/*`) through
  `branch-push`, and deletions through `ref-delete`. A machine's host record follows with
  #3851. T1 needs both.
- **Who the host is.** The lane host's record (the machine and its epoch) and the machines'
  readiness records live in `refs/factory/*` on the trunk host and, from T3, on the standby. The
  alias lists both, so a machine reads the record from whichever answers. `lane-host-set` also
  writes it to the repository variable on GitHub with the gateway's `variable-set`, as it does
  today, so the host can be found with either the trunk or GitHub up. The record on the trunk
  and the standby is the one that decides; the variable is a copy.
- **`main` and `green`.** `main` is what cells branch from. `green` is the last commit of `main`
  the full suite passed. The lane is their only writer, and the repository's hooks refuse any
  other.

### A change and its record

`lane-enqueue` assigns a change id (`c-123`) that stays with the branch through repairs. The
landed commit is one commit authored by the owner, as the credit rule requires, with trailers for
the change id, the issues it refers to and `Assisted-by`. An imported change is the exception:
its commit keeps the pull request's author, a person or Dependabot, as `main` does for their
pull requests today, and any fix the cell added lands beside it as a second commit by the
owner. The credit rule refuses an agent as an author, and neither of those authors is one.

The landed commit carries no closing keyword, because GitHub would close the issue when the
mirror is pushed, whether or not the change was later reverted
([Two tiers and `green`](#two-tiers-and-green)). The hand-over reads the body's standalone
`Closes #N` lines into the record, as the lane reads them today, and the fold rewrites any
closing keyword in the commit message to a plain reference. The record therefore knows which
issues the change closes and which it only mentions.

The record lives in a store the lane keeps beside its state on the trunk host: one row per
change, indexed by change, branch, issue and commit, never pruned, copied to the standby with
every hand-over and landing and to the storage box nightly. `change-get` reads one record;
`change-list` lists them by state, unit, issue, run or since `green`. A record holds:

- the title and body the cell handed over, with its `afd-findings` block, checked by the base's
  `body_check` as the pull request body is today;
- the review of the exact head (the factory gateway's `review-get`, `review_source = "gateway"`, in AFD since G2);
- the evidence: each affected unit's check, input digest and result, and whether it was reused;
- typed notes (`change-note`: `handoff`, `scope`, `context`) and holds (`change-hold`);
- every ejection with its cause, detail and log, and the landing or the revert.

This covers what the sampled pull requests carried. A re-verification after a rebase has nothing
to say, because results follow inputs. A hold is an edge the lane enforces, where today it is a
sentence an agent must notice. Agents keep talking in their T3 Code threads, and a question for
the owner is still `cell-park`; the record holds what must outlive a thread.

Every event about a change carries its `change` and its `branch`, and the `change-*` commands
accept either. A landing writes its record and raises no event: the lane frees the cell's seat
itself, and `queue-room` already tells the foreman when another cell can start.

Records are not git refs, which at ten times today's volume would add hundreds of thousands a
year.

### Landing

For each change in flight the lane repeats these steps. None of them waits.

1. **Review.** Verify the review of the head, from the lane's own checkout, as now.
2. **Candidate.** Fold the branch to one commit and place it on the tip of `main`, plus any
   changes ahead of it that share a unit ([Order](#order-where-changes-share-a-unit)), with
   `git merge-tree` in the bare repository. An imported change folds to its head and, when the
   cell added fixes, a second commit ([A change and its record](#a-change-and-its-record)). A conflict returns the change to its cell with the
   files. The adapter's `regenerate` rules still resolve generated files.
3. **Affected units.** The units whose input digest at the candidate differs from the digest at
   the tip.
4. **Unit checks.** Look up each affected unit's digest. Run the checks that have no result, in a
   lane slot checked out at the candidate, and store each result under its digest.
5. **Land.** When every affected unit has a passing result and nothing ahead of it shares a unit,
   run the tree checks on the exact candidate and update `main` from the tip the candidate was
   built on to the candidate, as one atomic compare-and-swap (`git update-ref` with the old
   value). If `main` moved, go to step 2; unit results already stored stay valid for their
   digests.
6. **Acknowledge.** Copy the new `main` and the record to the standby. The cell's seat is freed.
   Its thread and worktree stay on record, and its issue stays open and claimed, until the full
   suite has passed the change.

A failing result returns the change with the unit, the failing line and the log
(`check-failed`). A cell on another machine fetches the log with `lane-handoff-sync`, as now. A
change that affects no unit, as a change to prose does, lands on the merge and the tree checks.

The hand-over runs step 2 against the tip before it accepts, so a conflict that already exists
is refused in the cell's own turn (`CONFLICT`). An accepted hand-over is copied to the standby
before the command answers.

The lane's other gates keep their place around these steps:

- **`test_changes`** runs at the hand-over from the lane's checkout of the base, as now, and its
  report goes in the record. It is what sees a change that weakens its own tests.
- **`coverage`** becomes a step of the slow tier, on the schedule it has now: every
  `lane.coverageEvery` landings, and in the first run after a gate-path landing, which `green`
  does not pass until that run has. A failure is `main-broken`, as now. While that event is
  open every run includes `coverage`, and only a passing `coverage` step closes it.
- **Experience review.** `screens` runs when the unit checks pass, before from the tip and after
  from the candidate, and its report goes in the record where the pull request body held it.
  With `experience.hold`, the change waits before step 5 as a `look` item in `owner-queue`
  until `experience-accept`. That command, `experience-reject` and `pr-preview` name a change
  where they named a pull request.

### Checks and their results

The fast tier has two kinds of check, both defined on `main` and run by the lane from a clean
checkout. Only the lane writes a result.

**Unit checks** are the expensive ones: a package's types and tests, a path-filtered suite. The
adapter's `units` command gains a second form: for a commit, each unit with its input paths and
the units it depends on. That declaration is read from the base and is a gate path, so a change
cannot narrow its own inputs. A unit's input digest is a hash of:

- the git object ids of its input paths at that commit (a directory's tree id is already a hash
  of everything under it, read with `git rev-parse <commit>:<path>` and no checkout);
- the digests of the units it depends on;
- the object ids of the shared inputs that unit reads (below);
- the check's name and command.

A result is stored as (check, digest) → passed or failed, with its log.

**Tree checks** read the whole tree and cannot be split by unit: links between documents,
boundaries between packages, file sizes. They run on the exact candidate in step 5 and are held
to a time budget (proposed 15 seconds in total); one that exceeds it moves to the slow tier.
Checks that work a file at a time, as lint and the changeset check do, belong to the unit that
owns the file, or are tree checks when the file has no unit.

**The rule this gives.** Every unit's digest on `main` has a passing result. A landing changes
the digests of the units it affects and no others, and it lands only when each of those has
passed. Two changes that affect different units can land in either order with no re-check. Two
that overlap re-check the overlap.

**Shared inputs, per unit.** Today any change to the lockfile or a `package.json` affects every
unit, and 26% of AFD's recent commits touch a shared path. Treated that way, a quarter of all
changes would each be a barrier the rest wait behind. So the second form of `units` declares
shared inputs unit by unit: a package's own manifest belongs to that package; a workflow file to
its suite; a lockfile enters a unit's digest as the entries that unit resolves; `tsconfig` files
to the TypeScript packages. The `dir:` units go, since tree checks cover what they guarded. What
stays whole-workspace is small: toolchain pins, root configuration that every check reads, and
the declarations themselves.

**What it depends on.** A check must read only its unit's declared inputs. An input left
undeclared lets a stale result pass. Three things bound that:

- The full suite runs on every batch and does not use these results.
- The lane re-runs a sample of stored results on idle slots and compares. A mismatch is a finding
  against the unit's declaration, filed as an issue, and the unit's stored results are dropped.
- Results older than a set age (proposed 90 days) are dropped and run again when next needed.

### Order where changes share a unit

Changes that affect different units never wait on each other. For changes that share a unit, the
lane keeps arrival order:

- A later change is checked on a candidate that includes the earlier ones it shares a unit with.
  Both are checked at the same time, and the later one lands straight after the earlier.
- If an earlier one is returned to its cell, the later ones are rebuilt without it and re-check
  the units they shared with it. Their cells are not ejected and nothing is counted against them.
- `lane-status` lists each change in flight with `units` and `behind`.

When every change touches the same unit this is today's serial queue. The gain comes from how
widely changes spread across units, which `lane-report` measures and the foreman can raise by
not starting two cells in one unit ([Not in this proposal](#not-in-this-proposal)).

### Changes that affect every unit

A change to a toolchain pin, to root configuration or to the checks themselves affects every
unit (`*`). It is ordered behind everything already in flight and checked across all units.
Changes that arrive after it wait for its result before they are checked, because a failure
would throw away every result built on it. It lands once. `lane-report` gives the share of such
changes (`wideShare`), and a share that bounds the rate is a reason to narrow another shared
input. `lane.maxBaseReruns` and the standing-in of GitHub's check are no longer needed.

A change to a gate path still needs `gate-allow`, as now.

### Two tiers and `green`

- **Fast tier**, before landing: the unit checks and the tree checks above.
- **Slow tier**, after landing: the adapter's `validate` (AFD's `pnpm verify`, Lushly's full
  final) at the tip of `main`. When one run ends the next starts at the new tip, so each run
  covers a batch of landings.

**A passing run** moves `green` to the commit it ran on. For each landing in the batch that was
not reverted, the lane then asks the gateway to close the issues its record says it closes
(`issue-close`), to release the claim, and to close an imported pull request (`pr-close`). Each
of those waits for a mirror push that contains the landing's commit, so a closing comment never
links a commit GitHub does not have. An issue therefore closes only when the full suite has
passed its change, an issue the change only mentions stays open, and a reverted change's issue
stays open and claimed by its cell.

**A failing run** is retried once, as `validate` retries a failed suite today. If it fails again
the lane looks for the change that caused it:

1. The failing step names a unit, and the lane re-runs only that step.
2. It runs the step across the batch's landings, halving the range, until a landing's last
   commit fails and the previous landing's last commit passes. Every landing in the batch is in the range, whichever units it
   declared: a change that breaks a unit it did not declare is what this tier exists to catch,
   and a search over the declared ones alone would blame the wrong change.
3. It lands a revert of that change as a change of its own, ahead of everything in flight, and
   returns the original with the failing test and the log (`slow-check-failed`). The foreman
   resumes the cell's thread when a seat is free, as it resumes any ejected cell. The ejection
   counts against the cell, as a failed check does now.

**When that does not repair `main`** (the search names no single change, the revert conflicts or
fails its own checks, or the fault predates the trunk) `green` stays where it is and the lane
raises `main-broken` with the failing step, the unit and the suspects: the batch's landings
that affect the failing unit, or every landing in the batch when none does. While the event is
open the lane keeps running the
full suite at the tip, whether or not the tip has moved, so a fault outside the code clears by
itself when a run passes.

Landing continues while the event is open, until `green` is more than `green.maxLagMinutes`
behind `main` (proposed default 60). Then the lane pauses and holds what arrives. The lane
pauses on that lag only while a `main-broken` is open: a full suite that passes slowly lets
`green` trail further and pauses nothing, and the telemetry reports the lag. Two things still land while it is paused: a revert made with
`lane-revert`, and a change handed over with `fixes` naming the open event. When the full suite
passes at the tip the lane closes the event and resumes itself, so nobody has to notice that it
can. `lane-resume` before that is refused with `MAIN_BROKEN`, and the refusal names `fixes`, and
`lane-revert` when the event has suspects.

**The first start.** A lane started on a repository with no `green` runs the full suite at the
tip. A pass sets `green`. A failure is `main-broken` and a paused lane from the first minute,
since there is no `green` to trail, and it is repaired by fixing forward.

Cells branch from `main`. Releases, deploys and the mirror read `green`.

### When the line grows

The owner found his last backlog after it had built. When the oldest change the lane could be
working on has waited longer than `lane.waitWarnMinutes` (proposed 30), the lane raises one
`landing-slow` event with the wait, the number in flight and what bounds the rate: `checks`
(the slots are full), `order` (changes wait behind shared units) or `main-red` (the lane is
paused). The wait counts changes that are `queued`, `validating`, `ready` or `held`. A change
under a hold or waiting for its import review waits by design and does not count. The event
clears when the wait falls back under the limit. `lane-report` gives the same attribution for
a whole run, where `supply` says the lane had room and nothing was waiting.

Events a person has to hear carry `needsOwner`, which puts them in `owner-queue` whether or not
a foreman is running. As today its value is the kind `owner-queue` shows: `backlog` for
`landing-slow`, `take-over` for `trunk-lost`, `standby` for `standby-missing`, `main-red` for a
`main-broken` once the lane has paused, and `mirror` for a `mirror-behind` that found a commit
the lane did not push. Other `mirror-behind` events and `hold-stale` go to the foreman.

### GitHub: mirror, issues and front door

- **Mirror.** When `green` moves, the lane pushes it to GitHub's `main` with the gateway's new
  `mirror-push`, which accepts only a fast-forward to a commit the lane recorded as `green`.
  The repository's ruleset drops the merge-queue rule and lets only the factory's App push
  `main`, which is the owner's step ([For the owner](#for-the-owner)). GitHub's `main` therefore
  always ends at a commit the full suite passed; commits inside a batch were covered by the run
  at its tip. A push that fails raises one `mirror-behind` event and never pauses the lane; the
  next push catches up. With only the App allowed to push, no other commit can reach GitHub's
  `main`; if one does, `mirror-push` refuses (`NOT_FAST_FORWARD`) and the event names the commit
  and carries `needsOwner`. An `issue-close` that finds the claim gone (`CLAIM_LOST`) leaves the
  issue alone and is written to the change's record. An `issue-close`, a `pr-close` or a claim
  release that fails because GitHub is away is owed, as the push is, and made when GitHub
  returns. None of them pauses the lane, which a failed write after a merge does today.
- **Hosted minutes.** A fleet change triggers no hosted run before it lands. Workflows that
  trigger on a push to `main` run once per mirror push, which is once per full-suite run. Lushly's
  post-merge backstop is replaced by the slow tier and retires; what remains on a push is its
  database rehearsal for the paths that need it.
- **Issues.** Epics, sub-issues, labels and claims stay on GitHub, written by the gateway.
- **Checks GitHub runs.** For AFD, CodeQL and the macOS and Windows jobs keep running on GitHub's
  runners, which cost nothing on a public repository ([T4](#t4-afd-and-outside-contributors)).
- **Pull requests from outside the factory.** Dependabot and, on AFD, other people still open
  pull requests on GitHub. `change-import` brings one in once GitHub's own runners passed the
  required check on its head: the lane fetches the head to `refs/factory/import/<number>` on
  the trunk host and opens a change in state `imported`. A cell then reviews that head and
  hands it over like any other work, so the lane's existing review rule applies and no code
  from outside runs on the trunk host unreviewed.
  - **Finding one and seating a cell.** The foreman lists open Dependabot pull requests at
    intake with the `gh` read it lists issues with, and imports each one. A check still
    running answers `CHECKS_NOT_PASSED`, which says when to come back. It starts a cell on an
    import as on an issue: to GitHub a pull request is an issue, so its number stands in
    `cell-register`'s `issues`.
  - **The hand-over.** The lane matches a hand-over whose branch contains the commit at
    `refs/factory/import/<number>` to the change the import opened. `branch-push` refuses a
    commit the owner did not author, so it gains one exception: a commit the trunk host
    already holds under `refs/factory/import/` is accepted.
  - **The landing.** The imported head lands as one commit with the pull request's author kept
    ([A change and its record](#a-change-and-its-record)). Fixes the cell added on top land
    with it as a second commit, authored by the owner, so neither is credited with the
    other's work. The compare-and-swap moves `main` over both at once.
  - **Closing.** When the full suite has passed it, the gateway's new `pr-close` closes the
    pull request with a comment that links the landed commit. If the pull request's head has
    moved since the import, it comments what landed and leaves the pull request open. The new
    head can be imported once the first change has landed or been withdrawn, and only when the
    pull request's head differs from the imported one; that import replaces the ref. The same
    head keeps answering `ALREADY_EXISTS`.
  - **Lushly's check.** Lushly is private. The required check for its Dependabot pull requests
    is taken to stay the hosted validation they run today, which was not verified
    ([Status](#status)). Whatever it is, it must not run on a runner on the trunk host, because
    it runs before any review.

### Standby, restore and the machines

- **Standby.** A second machine holds a copy of each repository and of the record store. With
  `lane.replicate` on, a hand-over or a landing is acknowledged only after the standby has it,
  and the standby accepts copies only from the host of the current epoch. If the standby stops
  acknowledging for `trunk.lostAfterSeconds`, the lane raises `standby-missing`, stops waiting
  for it and lands unreplicated until `lane-standby-set` names a machine that has caught up.
- **What runs on the standby.** The lane in standby mode, and a gateway that is installed and
  stopped. Standby mode accepts copies, lands nothing, watches the trunk host's heartbeat and
  posts events through the lane's wake webhook. The records are among what it copies, so
  `owner-queue` read on the standby shows the open events.
- **Noticing a loss.** In standby mode the lane raises `trunk-lost` when it has had no landing
  or heartbeat from the trunk host for `trunk.lostAfterSeconds` (proposed 180).
  `lane-host-list` then reads the trunk host as unreachable. The readiness record alone would
  take 24 hours to say so.
- **Taking over.** Two steps on the standby, both the owner's. He starts the gateway there,
  then calls `lane-host-set` with `recover`, which makes the standby the trunk host under a new
  epoch, with `main`, the queue and the records it holds, and reports any landing or hand-over
  it is missing. It writes the host record on the standby, and every machine's alias and
  gateway address follow from that record at its next `lane-host-probe`. It also writes the
  variable on GitHub; with GitHub away that write is owed and the take-over does not wait for
  it. The step is the owner's alone because a wrong take-over is the one mistake that could
  give `main` two writers, and losing a machine is operator work.
- **A returning host.** A machine whose epoch is older than the recorded one refuses to land
  (`NOT_LANE_HOST`) and resets its `main` to the new host's. `lane-standby-set` makes it, or any
  ready machine, the standby again and answers `standby-missing`.
- **Before T3.** The nightly copy to the storage box starts in T1 and takes the repositories
  with their queue refs, the record store and the logs. Until the standby exists, a lost trunk
  host loses the landings since the mirror's last push, which is `green`'s lag and more while
  GitHub is away, and the records and hand-overs since the last copy. Cells' worktrees still
  hold those branches.
- **The machines.** The dedicated Linux lane host of the owner's host-role decisions (16 cores,
  32 threads, 64 GB and a separate build drive) is the trunk host. The main agent runner (10
  cores, 20 threads, 62 GB) is the standby, by the owner's decision of 2026-11-30, and is
  proposed as the first extra machine for check runs. It also carries cells, so T2 measures
  what check runs cost them before the lane sends any there. The workstation and the laptop
  carry no fleet load under those decisions and have no role here, and the always-on Mac has
  left lane work. A network storage box takes the nightly copy; it serves files and runs no
  services, so no repository in use lives on it.
  GitHub holds `green` on someone else's hardware.
- **The gateway.** Every hand-over, `mirror-push`, `issue-close` and `pr-close` goes through it,
  so it moves to the trunk host, beside the lane as the owner decided on 2026-11-15, and a
  hand-over then needs one machine. The owner agreed to the move on 2026-11-30. T3 installs a
  second gateway on the standby with the App's key and leaves it stopped, so GitHub has one
  writer; the take-over starts it.

### Keeping it running

- The record store is kept for good. Check logs are kept 90 days (proposed) on the trunk host
  and in the nightly copy.
- The lane runs git's incremental maintenance on the bare repositories between landings.
- A hold that has blocked a change longer than `hold.warnHours` (proposed 24) raises one
  `hold-stale` event.

### What changes for each repository

**Lushly** moves onto the plugin, which the factory's Phase 4 already plans. Its lane scripts and
its `queue-wait` and `queue-validation` jobs retire, its post-merge backstop and scheduled full
validation are replaced by the slow tier, and its release reads `green`.

**AFD** keeps its queue until T4. From then, the lane's `pr-open`, `pr-merge` and polling go, and
`prepare-pr`'s lane mode hands over as it does now.

## Capacity

The target is 1,000 landings a week: about 143 a day, 6 an hour.

**What the first step carries.** T0's estimate for a full final on the new machine is about 10
minutes. One at a time that is 144 finals a day, which is the target with no margin; Lushly's
queue already batches up to five changes per final, which gives up to 720 a day when batches
fill. On paper T0 carries the target, and with full batches it carries the owner's last burst
too: more than 40 changes in a third of a day is at least 5 an hour, against 6 finals and up to
30 changes an hour. What paper does not show is how often a batch fills, and what a failing
member costs the rest of its batch.

**What it leaves.** AFD shows what that volume is like on a queue keyed to commits: at about 800
merges a week, a median of 96 minutes from enqueue to merge and 36 removals for every 76
landings, two thirds of them conflicts. Lushly's 10-minute local final would shorten the line.
Changes would still wait at least one final each, collide while they wait and be checked again
on every rebase.

**What the trunk has to spare at the target.** The trunk host has 16 cores, 32 threads and 64 GB:
23,040 core-minutes a day. How they are split between the tiers is a dial. As a planning
assumption a third goes to the slow tier, which also carries the culprit search and the audits
of stored results, and the fast tier then has about 107 core-minutes per change at 143 a day.
T0's 10-minute final is an estimate for the whole machine. On a third of it the run is longer
by an amount nobody has measured, and `green` trails by one or two runs of that length. The
figures below that use 10 minutes hold only if the final keeps that pace beside the fast tier,
which T0 measures.

**A planning point for growth.** The owner gave no figure for 2027. As a planning point of this
proposal's own, take seven times the target, 1,000 landings a day:

- The fast tier then has about 15 core-minutes per change. The one figure there is for a fast
  run is Lushly's affected stage for a workflow-only diff: 537 seconds at two workers on a loaded
  host (queue-final-speed plan), about 18 worker-minutes on different hardware. So that volume
  needs results reused across changes and shared inputs declared per unit (T2).
- A 10-minute full suite looping covers about 7 landings a run. A 42-minute run would cover
  about 29 and leave `green` up to 84 minutes behind. That is past `green.maxLagMinutes`, so a
  failed run the culprit search cannot repair would pause the lane at once.
- The main agent runner has 10 cores
  ([STATUS](../../active/software-factory/STATUS.md)). The lane can send unit checks to it once
  results are keyed by digest, which nearly doubles the fast tier while the runner is idle and
  adds less while it carries cells.

**Limits outside this proposal.** The model plans' weekly allowance, the machines the cells
themselves run on, and how often changes collide. `lane-report` says which bounded a run
([job 09](./scenarios/09-see-whether-the-target-is-met.scenario.yaml)) and how often the foreman
was woken; a landing never wakes it.

The measurements to take in T0: a full final's duration on the trunk host, with the whole
machine and again on a third of its cores while the rest is loaded; the core-minutes of the
fast checks for a sample of real changes; and the share of Lushly's changes that touch a shared
path.

## Telemetry

The owner asked on 2026-11-30 for telemetry that lets the system be watched and adjusted, and
plans to have an agent review the process about every 12 hours. The factory already has the
frame for both. The lane writes a record for every fact and agents write none, and the
[improvement loop](../../active/software-factory/software-factory.proposal.md#the-improvement-loop)
reviews the lane's numbers every 12 hours at most, changes one thing and keeps the change only
if the next review shows it helped. That loop is specified and not yet built. This section adds
the trunk's facts and measures to it, in the terms of the factory's
[Measurement](../../active/software-factory/software-factory.proposal.md#measurement) table.

### What is recorded

The lane appends these to its records, beside the kinds it writes today.

| Record | Written when | Carries |
|---|---|---|
| `handed-over` | a hand-over is accepted or refused | change, units, behind, state, refusal code |
| `check-run` | a unit check or a tree check ends | change, unit, check, digest, result, whether it ran or was reused, wall seconds, core seconds, slot, machine |
| `landed` | `main` moves | change, commit, and the time since the hand-over in four parts: waiting for a slot, checking, waiting behind another change, tree checks |
| `reverted` | a revert lands | the change, the revert's change, what named it (the culprit search or `lane-revert`) and the failing step |
| `slow-run` | a full-suite run ends | tip, landings covered, result, minutes, whether it was a retry |
| `culprit-search` | a search ends | runs, and whether it named a change |
| `green-moved`, `mirror-pushed`, `issue-closed` | each happens | commit, minutes behind `main`, result |
| `paused`, `resumed` | the lane pauses or resumes | reason, minutes paused |
| `event-raised`, `event-answered` | an event opens or closes | type, `needsOwner`, minutes open |
| `result-audit` | a stored result is re-run | unit, digest, whether it matched |
| `host-sample` | every minute, per machine | slots busy, load, memory, free disk, changes in flight |
| `standby-copied` | the standby acknowledges | seconds behind |

The host also records every command call with its caller, duration, result size and refusal
code, so the report can say which refusals agents meet most. `standby-copied` starts with T3;
every other record starts with T1.

### What is measured

| Metric | Kind | Better | Unit and source | Paired: must not get worse |
|---|---|---|---|---|
| `timeToLandMinutes`, with its four parts | finding | down | Per landing | `revertsPerLanding`, `auditMismatches` |
| `conflictsInFlightPerLanding` | finding | down | Per landing: conflicts found after the hand-over was accepted | `timeToLandMinutes` |
| `checkCoreMinutesPerLanding` | finding | down | Per landing, unit and tree checks | `revertsPerLanding`, `auditMismatches`, `testsInSuite` |
| `slowRunMinutes`, `greenLagMinutes` | finding | down | Per run; per landing at p50 and p90 | `testsInSuite` |
| `revertsPerLanding`, `mainBrokenPerWeek`, `pausedMinutesPerWeek` | finding | down | From `landed`, `reverted` and `paused` | — |
| `auditMismatches` | finding | down | Stored results that failed when re-run | — |
| `standbyLagSeconds` | finding | down | p90 | — |
| `testsInSuite` | guard | not down | Tests the full suite ran, per run | — |
| `reusedShare`, `wideShare`, `checkFailedPerLanding`, `conflictsAtHandOverPerLanding` | indicator | — | They describe the work and how it spreads across units | — |
| `landingsPerWeek` (also per day and at the peak hour), `slotBusyShare`, `mirrorLagMinutes`, `ownerWaitHours`, `wakesPer100Landings`, refusals by code | report | — | Never judged | — |

`lane-report` returns each of these under the name it has here
([Commands](#commands-draft)). `standbyLagSeconds` starts with T3, and `reusedShare` counts only
a change's own results until T2.

Two of the factory's rules carry over. Throughput is reported and never judged: `limitedBy` says
whether checks, order, a red `main` or supply bounded it. And no change wins by checking less.
The factory's guard for that is `checksRun`, which would count a reused result as a check not
run, so the trunk's guards are `testsInSuite` and `auditMismatches`: reuse is allowed, and a
suite that shrinks or a stored result that no longer holds is a finding.

### Reading it and acting on it

- `lane-status` is the live view. `lane-report` gives a run, a day or a week (`window`), and the
  change from the one before.
- Events tell the foreman, and the owner where marked, when a limit is crossed
  ([When the line grows](#when-the-line-grows)).
- The 12-hour review reads the findings and their pairs. What it may adjust without a code
  change are the dials:

| The numbers say | Adjust |
|---|---|
| Waiting for a slot is the largest part of time to land, and `slotBusyShare` is high | `lane.slots`, then unit checks on a second machine |
| Waiting behind another change is the largest part | How the foreman spreads work across units, then another shared input declared per unit |
| `greenLagMinutes` is near `green.maxLagMinutes`, so a failed run the culprit search cannot repair would pause the lane | The full suite's duration, then `green.maxLagMinutes` |
| `conflictsInFlightPerLanding` is rising | `cells.max`, or which work is started together |
| `auditMismatches` is above zero | The unit's declared inputs, as an ordinary change |
| `limitedBy` is `supply` | Nothing in the lane: it has room |

A change to code, a check or a gate goes through the lane like any other change, and a gate
change still needs `gate-allow`.

**One review for both repositories** (the owner's decision of 2026-11-30, after he asked whether
the review should cover both and improve them together). The lane, the gateway and the tooling
around the checks are one codebase, so one review reads Lushly's and AFD's numbers side by side
in the same measures: the trunk's records where a repository is on the trunk, and the
[baseline](#a-baseline-first) queries where it is still on GitHub's queue, as AFD is until T4.
Three rules keep that sound:

- A fix to shared code lands once, in AFD, and is judged on both repositories at the next
  review. It is kept only if it helped one and made neither worse.
- Dials are set per repository. The review changes one thing at a time in each repository, and
  a fix to shared code counts as that one thing in both, so a move in the numbers has one cause.
- AFD is public and Lushly is private. A finding drawn from Lushly's numbers is written up in
  Lushly. A change it leads to in AFD's shared code cites the measure, and no more of Lushly
  than this proposal already gives.

### A baseline first

T0 records the same measures for Lushly on GitHub's queue, from the queries behind the figures
in [The problem](#the-problem): enqueue to merge, removals by reason, the final's duration and
how busy the runner is. It is stored as a report named `baseline`, which `lane-report` takes
as `compare`. The same queries run on AFD until T4. That baseline sets T1's dials, and every
later phase is compared with it.

### What is kept, and what is not measured

Records are append-only and kept for good, with the nightly copy. Host samples are kept at one
minute for 30 days and hourly after that (proposed). The lane cannot see model tokens or plan
use, which `plan-list` reports, or hosted runner minutes, which are read from GitHub's billing.

## Commands (draft)

Names follow `domain-action`; inputs are snake_case, as in the factory, and typed: `kind`,
`state` and `until` are enumerations and tagged shapes in the schema, since the catalog shows
only 200 characters of a description. Every refusal carries a `suggestion`. A command that
reaches the trunk host from another machine can fail with `TRUNK_UNAVAILABLE`
(`retryable: true`). Lists are bounded: each takes `limit` and `cursor`, and a cursor names the
last change id, since an offset would skip entries in a queue that keeps moving. Lists inside a
result (`units[]`, `behind[]`, `conflicts[]`, `suspects[]`, the files in a `CONFLICT` message) are
capped at 20 with a count of the rest, and a whole-workspace change reports `units: ['*']`.
`TRUNK_UNAVAILABLE` stops being retryable once `trunk-lost` is open; its suggestion then says the
work is safe in the worktree and to end the turn.

Callers: C cell, F foreman, L lane, O owner. The cell's command line gains the commands marked C.
A command or a mode marked O alone is the owner's. It follows the rule the owner-only dials
follow today: it is refused with `CONFIRMATION_REQUIRED` unless a person confirms it, or the
owner calls it locally and names no `session`. That rule rests on what a caller says about
itself, as every plugin command does until the gateway's G4 separates callers by
operating-system user, and it is no stronger than that here. These are plugin commands, served
by the plugin's own hosts; the gateway's routes serve only the gateway's commands.

Changed:

| Command | Callers | Input | Result `data` adds | Refusals added | From |
|---|---|---|---|---|---|
| `lane-enqueue`, `lane-handoff` | C | adds `fixes?` (an open `main-broken` event) | `change`, `units[]`, `behind[]`, `wide`, `fixes?`; `state` is `queued` or `held` | `CONFLICT` (files in the message, the tip in `details`), `NOT_FOUND` (`fixes`) | T1 |
| `lane-status` | C F O | unchanged | `trunk { main, green, greenLag { changes, minutes }, epoch, mirror { remote, ref, at, behind, state }, standby { machine, behind } }`, `wait { oldestMinutes, inFlight }`; each `queue[]` entry gains `change`, `units[]`, `behind[]`, `wide`, `waitingOn?`, and `state` gains `blocked` | — | T1 |
| `lane-report` | F O | `run?`, `window?` (`day`, `week`), and `compare?`, which takes a run or `baseline` | Counts only, under the names in [Telemetry](#telemetry): `landingsPerWeek`, `landingsPerDay`, `landingsPerHourPeak`, `timeToLandMinutes { p50, p90, parts { waitingForSlot, checking, waitingBehind, treeChecks } }`, `conflictsAtHandOverPerLanding`, `conflictsInFlightPerLanding`, `checkFailedPerLanding`, `checkCoreMinutesPerLanding`, `reusedShare`, `wideShare`, `slotBusyShare`, `slowRunMinutes { p50, p90 }`, `greenLagMinutes { p50, p90 }`, `revertsPerLanding`, `mainBrokenPerWeek`, `pausedMinutesPerWeek`, `auditMismatches`, `testsInSuite`, `mirrorLagMinutes`, `ownerWaitHours`, `wakesPer100Landings`, `refusals { <code>: count }`, `standbyLagSeconds` (from T3) and `target { perWeek, met, limitedBy }`. `compare` and `delta` keep their shape: the name compared with, and each number's change from it. The per-change rows move to `change-list` | `NOT_FOUND` (run) | T1 |
| `lane-revert` | F O | `changes[]`, `reason`, `session?` for a repository on the trunk; `prs[]` as now for one still on GitHub's queue | For `changes[]`: `reverts[] { change, by }`, where each revert lands as a change ahead of the queue, also while the lane is paused. With the foreman's `session` it reverts only a suspect of an open `main-broken`; any other landed change is the owner's. For `prs[]`: the result and refusals as now | For `changes[]`: `NOT_LANDED` (where `prs[]` has `NOT_MERGED`), `CONFIRMATION_REQUIRED`, `ALREADY_REVERTED` | T1 |
| `lane-resume` | F O | unchanged | —; a lane that paused itself for a red `main` resumes itself | `MAIN_BROKEN` (suspects in `details`) while the full suite has not passed at the tip | T1 |
| `lane-host-set` | O for `recover` | `id`, `drain?`, `recover?`, and adds `session?` | with `recover`: `trunk { epoch, main, missingLandings }`. From T3 `recover` reads the host record the standby holds and rebuilds from the records copied there, where today it reads the variable on GitHub and rebuilds from GitHub's claims, so it needs no GitHub | `CONFIRMATION_REQUIRED` (`recover`) | T3 |
| `lane-host-list` | C F O | unchanged | each machine gains `standby? { behind }`; the trunk host reads `reachable: false` once `trunk-lost` is open | — | T3 |
| `experience-accept`, `experience-reject`, `pr-preview` | O | `change` for a repository on the trunk; `pr` as now for one still on GitHub's queue | unchanged | as now | T1 |

New, in the plugin:

| Command | Callers | Input | Result `data` | Refusals | From |
|---|---|---|---|---|---|
| `change-get` | C F L O | one of `change`, `branch`, `issue`, `commit`, `pr`; `include?[]` (`body`); `list?` with `cursor?` to page one list; `limit?` | `change`, `branch`, `title`, `issues[] { number, closes, state }`, `claim`, `state`, `origin`, `author?`, `landed? { commit, at }`, `evidence[] { unit, check, result, reused, onTopOf? }`, `reruns`, `rerun? { reason, units[] }`, `findings { total, declined }`, `notes[]`, `holds[]`, `ejections[]`, `reverts?`, `revertedBy?`, `behind[]`, `pullRequest?`, `others[]` (other changes the selector matches), `body?`. Lists are capped at `limit` (default 20) with counts of what was left out | `NOT_FOUND`, `VALIDATION_ERROR` | T1 |
| `change-list` | C F L O | any of `state`, `unit`, `issue`, `run`, `since_green`; `limit?`, `cursor?` | `changes[] { change, branch, state, units[], landedAt? }`, `nextCursor?` | `VALIDATION_ERROR` | T1 |
| `change-note` | C F O | `change` or `branch`, `kind` (`handoff`, `scope`, `context`), `text`, `dedupe_key?` | `change`, `note { id, kind, by, at }`, `deduplicated` | `NOT_FOUND`, `VALIDATION_ERROR`, `SECRET_IN_BODY` | T1 |
| `check-plan` | C F O | `worktree` | `tip`, `mergeable`, `conflicts[]`, `units[] { unit, result }` (`passed`, `failed`, `unknown`), `reused[]`, `toRun[]`; results from other changes count from T2 | `NOT_FOUND`, `DIRTY_WORKTREE` | T1 |
| `change-import` | F O (O alone for a person's pull request) | `pr`, `session?` | `change`, `origin` (`bot`, `outside`), `author { login }`, `state` (`imported`), `ref` | `CHECKS_NOT_PASSED` (retryable with `retryAfterMs` in `details` while the check is pending; not retryable once it failed), `ALREADY_EXISTS` (the same head, or an earlier import of the pull request still in flight), `NOT_FOUND`, `CONFIRMATION_REQUIRED` (a person's pull request) | T1 for Dependabot, T4 for people |
| `change-hold` | C (its own change) F O | `change` or `branch`, `until { change }` or `{ issue }`, `reason` | `change`, `hold { id, until, state }`, `created` (false when the same hold exists) | `NOT_FOUND`, `HOLD_CYCLE`, `NOT_HOLDER` (a cell naming a change that is not its own) | T2 |
| `change-release` | F O | `change` or `branch`, `reason`, `hold?` (all active holds when left out) | `released` | `NOT_FOUND`, `NOT_HELD` | T2 |
| `lane-standby-set` | O | `id`, `session?` | `standby { machine, behind }` | `HOST_NOT_READY`, `VALIDATION_ERROR` (the lane host itself), `CONFIRMATION_REQUIRED` | T3 |

New or changed, in the gateway, called by the lane:

| Command | Route | Input | Result `data` | Refusals | From |
|---|---|---|---|---|---|
| `branch-push` | as now | unchanged | unchanged. `refs/factory/*` go to the trunk host. A commit the owner did not author is accepted when the trunk host holds it under `refs/factory/import/`. From T3 the push answers once the standby has the ref, or once the lane has stopped waiting for a standby that went missing | as now | T1 |
| `mirror-push` | L | `commit` | `ref`, `at`, `changed` | `NOT_GREEN` (the lane did not record the commit as `green`), `NOT_FAST_FORWARD` | T1 |
| `issue-close` | L | `number`, `commit`, `change` | `state`, `changed` | `NOT_FOUND`, `CLAIM_LOST` | T1 |
| `pr-close` | L | `number`, `commit`, `change` | `state`, `changed`, `comment`. It closes the pull request when its head is still the one imported. When the head has moved, it comments what landed and leaves the pull request open (`state: open`) | `NOT_FOUND`, `NOT_IMPORTED` (the lane recorded no import of that pull request) | T1 |

States of a change: `imported`, `queued`, `validating`, `ready` (passed, waiting for a change
ahead), `blocked` (someone placed a hold with `change-hold`), `held` (the lane's doing: the queue
is full or the lane is paused), `landed`, `ejected`, `reverted`.

New ejection causes: `conflict`, `check-failed` (with `unit`), `slow-check-failed`. New events:
`landing-slow`, `mirror-behind`, `trunk-lost`, `standby-missing`, `hold-stale`; `main-broken`
gains `step`, `unit` and `suspects[]`, and is closed by the lane when the full suite passes.
`needsOwner` keeps its form, a kind for `owner-queue`
([When the line grows](#when-the-line-grows)).

New dials: `green.maxLagMinutes` (60), `lane.waitWarnMinutes` (30), `trunk.lostAfterSeconds`
(180), `hold.warnHours` (24) and `lane.replicate` (on when a standby is set); the figures are
proposed. `lane.slots` now bounds check runs.

New adapter keys: the second form of `units`, `checks` (the unit check to run for a unit) and
`tree_checks`.

**Retired with a repository's move:** `MERGE_QUEUED`, `NOT_MERGED`, `lane.maxBaseReruns`,
`lane.checkTimeoutMinutes`, `required_check` and `main_checks` for the lane's own merges, and the
gateway's `pr-open` and `pr-merge` on the lane route. `lane.coverageEvery` stays and counts
landings.

**Not drafted.** No command writes a check result, edits a record's evidence or moves `green` by
hand, and no caller but the lane can push `main`. T4's push of batch tips to a staging branch
is a second target for `mirror-push`, drafted with T4's jobs. The scenarios also call
`lane-run`, `lane-wait` and `lane-start`, which stay as they are.

## Phases

T0 goes ahead now, and T1 is built alongside it. An earlier draft held T1 until T0's numbers
crossed a threshold. The owner asked on 2026-11-30 whether there was a reason not to build the
trunk from the start. There is one, and it is weaker than the reasons to start. He decided the
same day to build the trunk now ([Decisions](#decisions)).

**The reason to wait.** T0 may be enough for the present target. Lushly's measured waits were
for one slow final on a weak runner, which T0 replaces, and with full batches T0's rate is
several times the owner's last burst ([Capacity](#capacity)). If T0 gives a time to land of
minutes, the trunk is built before 1,000 a week needs it.

**The reasons to start.**

- **The plan is for growth, and the build has a lead time.** The trunk cannot land a change
  until it is built and Lushly is on the plugin with the gateway's G1 in place. A trigger that
  fired in a busy week would start that work with a backlog already forming.
- **T0 keeps the queue's model.** Each change still waits at least one final, is checked again
  when it is rebased, and learns of a conflict at the end of the line. AFD shows that model at
  about 800 changes a week: a median of 96 minutes from enqueue to merge and 36 removals for
  76 landings. This is inferred from AFD, whose queue was also near its run ceiling. Lushly's
  own figures do not yet show it.
- **Starting costs risk more than effort.** The build is agents' work. What it risks is a new
  landing path for a private product before a standby exists. T1 carries the nightly copy, the
  mirror and `green` against that, and T3 follows it directly.

**What does not change.** T0 still comes first: it is two issues already written, it unblocks
Lushly within days, and the trunk reuses what it sets up (the machine, its toolchains and
caches, and the shorter final, which becomes the slow tier). Building the trunk does not switch
Lushly to it. The cut-over is the owner's step ([For the owner](#for-the-owner)), taken with
T0's baseline in hand, so if T0 proves enough for now the switch can wait and the build is not
lost.

The published accounts support the design and say nothing about when to build it at this
volume ([What others have published](#what-others-have-published)). T2 keeps its trigger, which
is read from `lane-report`, a report T1 brings.

### T0: the new machine as Lushly's queue runner

Lushly's queue-final-speed plan, phase 2, as written: the new machine as the queue runner, the
three heavy stages at once, the lane and wait runners moved to it. No command here changes.
Added for this proposal: the three measurements in [Capacity](#capacity), and a week's time to
land and conflict removals on Lushly's queue once the runner is in place.

### T1: the trunk, landing and two tiers

**Starts:** at once, alongside T0 (the owner's decision of 2026-11-30). It cuts a repository
over once the four things named below are in place and the owner changes the ruleset
([For the owner](#for-the-owner)).

Bare repositories on the trunk host; hand-overs through the gateway; the lane lands with a
compare-and-swap; the second form of `units` with digests, unit checks and tree checks; the slow
tier on batches with the culprit search, the revert, the forward fix and `green`; `mirror-push`,
`issue-close` and `pr-close`; the record store with `change-get`, `change-list` and
`change-note`; `check-plan`; `landing-slow`; `change-import` for Dependabot; the telemetry; the
nightly copy.

T1 keeps two limits that T2 lifts. Every change keeps arrival order behind all changes in
flight, as if they shared a unit, and a stored result is reused only for the change it was run
for (its repairs, and moves of `main`). Shared paths stay whole-workspace.

It needs four things first: Lushly on the plugin, which is the Software Factory's Phase 4, not
yet started and held by the owner's decision of 2026-12-02 until the new queue runner has a
week of baseline; the gateway's G1, with every factory ref written through it (#3608, done, and
#3851); the gateway on the trunk host, whose install on Linux merged in #3898 and is the
owner's to run there (#3892), and whose move from the always-on Mac is the owner's too; and an
operating-system user for check runs on the trunk host, set up here without waiting for the
gateway's G4. The cut-over of a repository:

1. Stop the fleet and let GitHub's queue drain. A fleet pull request still open is closed and its
   branch handed over again after the cut-over.
2. Copy `main` to the trunk host, write the alias on every machine and point the gateway at the
   trunk host. A machine that is offline gets the alias at its next `lane-host-probe`.
3. Start the lane: it runs the full suite at the tip and sets `green`.
4. The owner changes the ruleset: no merge queue, pushes to `main` by the factory's App only.
5. Start the fleet.

Jobs 01 to 09, 11, 16 and 19 to 21.

### T2: results by unit, many in flight

**Trigger:** `lane-report` names `checks` or `order` as what bounded the rate on three days in a
week.

Shared inputs declared per unit; results reused across changes; order by shared unit;
whole-workspace changes; holds; unit checks on a second machine. Jobs 10 and 12 to 15.

### T3: standby and restore

**Starts:** when T1 exits, with no trigger, since from T1 the trunk host is the only home of
`main` between mirror pushes.

Replicated hand-overs and landings, the lane's standby mode, the host record on both machines
with each machine's alias and gateway address read from it, `trunk-lost`, taking over, the
returning host, `lane-standby-set`, a stopped gateway with the App's key on the standby, the
separate users for that key and for the copies there, and a restore drill. Jobs 17 and 18.

### T4: AFD and outside contributors

**Trigger:** the owner's call, once T1 to T3 have run on Lushly.

AFD moves onto the trunk. Batch tips are pushed to a staging branch on GitHub so the hosted
macOS, Windows and CodeQL jobs run on them, and their results join the slow tier before `green`
moves. `change-import` accepts people's pull requests. AFD's release flow is reworked, since its
version pull request merges on GitHub today and `cut-release` depends on that. How AFD's review
records stay publicly readable is decided then ([For the owner](#for-the-owner)). Job 22.

## Security

- **Outside code.** A pull request from outside runs only on GitHub's runners until a cell has
  reviewed its head and handed it over.
- **Fleet code runs on the trunk host.** Checks execute the change's code on the machine that
  also holds the repositories, the record store, the stored results, the gateway's App key and
  the lane's route token. The plugin's own code warns that code a lane runs can read any token
  the lane holds. Check runs therefore use an operating-system user that can write none of the
  first three and read none of the keys and tokens, with build caches of its own that no other
  digest's run reads. T1 sets that user up on the trunk host; it is the separation the
  gateway's G4 plans for every machine. `validate_in = "machine"` remains available for a
  repository that needs more.
- **Results.** Only the lane writes them, and no command does. Which check runs for a unit and
  what the unit reads are declared on `main`, so a change cannot swap its check or narrow its
  inputs, and a gate-path change still needs `gate-allow`. A change can still weaken its own
  unit, since a package's test script and configuration are that package's inputs. Three
  things stand against that: the `test_changes` report at the hand-over, the review, and the
  `testsInSuite` guard on the full suite.
- **Writes to the trunk.** Cells write only under `refs/factory/queue/` and, from #3608,
  `refs/factory/inbox/`, through the gateway and under a lease on the head they expect. Binding each cell to its own ref is the gateway's G4.
  The repository's hooks refuse every writer of `main` and `green` but the lane.
- **Take-over.** Taking over with `recover`, setting the standby and reverting a change that no
  `main-broken` names each need a person's confirmation. The standby accepts copies only from
  the current epoch's host, so a host that lost the role cannot acknowledge a landing. Until
  the gateway's G4, that confirmation rests on what the caller says about itself
  ([Commands](#commands-draft)).
- **The standby also runs cells.** It is the main agent runner, and it holds the App's key
  and the copies. T3 sets up the trunk host's separation there too: the key is
  readable only by the gateway's service user, and the copies and the records are writable only
  by the user the lane's standby mode runs as. Cells, which run as the owner's user until G4,
  and check runs get neither. A machine that carried no cells would not need this. The owner
  chose the runner with that stated ([Decisions](#decisions)).
- **GitHub credentials.** The gateway keeps them. The lane's GitHub writes are `mirror-push`,
  `issue-close`, `pr-close` and the release of a claim. `lane-host-set` writes the host
  variable with `variable-set`, as now.
- **The network.** The trunk host is reachable only on the owner's private network.

## What others have published

Three accounts of source control at agent volume came out in the eight weeks before this
proposal. The owner sent them on 2026-11-30, after the design was written, and they were read
against it then. Each is its author's own report, and nothing in them was checked here.

| Account | What it reports | What it built |
|---|---|---|
| GitHub, [Building Git infrastructure for agent-scale development](https://github.blog/engineering/architecture-optimization/building-git-infrastructure-for-agent-scale-development/) (2026-10-06) | Across the platform, pushes up 4.9 times in a year and pull request merges nearly 4 times. Trunk-based development and merge queues put "all that work onto a single ref" | A storage redesign under way: object storage apart from compute, and maintenance off the serving path. It describes no queue and no checks |
| Anthropic, [Redesigning source control](https://www.anthropic.com/research/redesigning-source-control) (2026-10-13) | About 2,500 merged changes a day in May 2026 and over 30,000 a day in September, on one monorepo with a history of almost 100 GB and about 25 million CI checkouts a day | A server-side system that replaces git for that repository. A ref moves by compare-and-swap. The weight is on "post-merge and pre-deploy automated testing", with automated bisect and revert. People review "the intent of the change" |
| OpenAI, [Scaling Git at OpenAI](https://openai.com/index/scaling-git-at-openai/) (2026-11-02) | Slow fetches and pushes and failed merges on its monorepo, "with reliability at times falling below 90%" | Its own backend behind the unchanged git protocol and client. A push contends only on the ref it moves: "Clients only conflict when pushing to the same ref simultaneously." Landing, checks and review are not described |

**Where they agree with this design.**

1. **Only the ref update is serialized.** GitHub: "The part of a push that truly needs agreement
   is the reference update itself." The other two move a ref with a compare-and-swap.
   [Landing](#landing) is one compare-and-swap on `main`, with the checks, the record and the
   copies around it.
2. **At the highest volume the full check comes after landing.** Anthropic: "A proper merge
   queue, for example, doesn't make much sense at agent scale." Its answer is testing after the
   merge with automatic bisect and revert, which is the
   [slow tier](#two-tiers-and-green). This design also keeps a fast check before landing,
   because at this volume one machine can afford it and it keeps reverts rare.
3. **Clients keep speaking git.** OpenAI kept the protocol and the client on purpose. Anthropic
   left git and says its system is "by no means a suitable replacement for git for general use".

**What does not carry over.** Their problem is serving: a history near 100 GB, millions of
checkouts a day, a ref list that "can exceed 100 MiB" at millions of branches. Anthropic's
volume is about 200 times this proposal's target. The measurements in
[The problem](#the-problem) show changes waiting in line and for checks, not for git, and the
lane already deletes a queue ref when its change leaves the queue. Nothing here rebuilds
storage.

**What none of them describes.** Results keyed by the inputs a check read, order among changes
that share a unit, a trailing ref the full suite has passed, and where a change's record lives
when there is no pull request. Those stay this proposal's own design, and its exit criteria are
the only evidence for them.

**What reading them changed.** No job and no command. They support the three choices above and
add one alternative below. They do not say when to build at this volume: two describe no queue
at all, and the third drew its conclusion at about 200 times the target here
([Phases](#phases)).

## Alternatives considered

- **Stop at T0, or wait for it to fall short.** The new machine as a runner behind GitHub's
  queue carries the present target on paper and costs nothing new to build. It is the first step
  here for that reason. Results stay keyed to commits, conflicts are still found at the end of
  the line, and its ceiling is 144 finals a day at T0's estimate. [Phases](#phases) gives the
  reasons not to wait, and the owner decided not to.
- **A source-control system of our own, or a rebuilt git backend.** Two of the published accounts
  did one or the other ([What others have published](#what-others-have-published)). Both answer
  the cost of serving a very large repository to millions of checkouts a day, which is not what
  a change waits for here, and the account that left git says its system is not a replacement
  for git in general use.
- **A self-hosted forge.** It would bring pull requests, a web view and CI on the owner's
  machines. It keeps the pull request as the unit and the commit as the key of a result, which
  are the two things the measurements point at, and it adds a service to run.
- **A hosted forge built for agents.** Treude and Baltes, "What Will Replace Pull Requests?"
  (arXiv 2610.34933, October 2026), read on 2026-11-30 and not checked further, surveys several
  that launched in 2026. By its account they rebuilt hosting and kept pull requests, and
  several were in beta. Lushly's cost concern also returns with any
  metered host.
- **A different version-control client for cells.** Jujutsu records conflicts in commits and
  rebases descendants automatically, which suits stacked work. The measurements show the wait and
  the repeated checks on the landing side, so the client stays git, which every agent knows.
  Revisit if stacked changes under one epic become common.
- **Bazel or a full build graph.** It would give exact inputs per action. The repositories
  already have a package graph, an affected-set script and a units command; digests per unit use
  them and need no migration.
- **Records in the gateway's journal, as git notes or as a ref per change.** The journal is a log
  of calls kept for a year, with no lookup by change. Notes and refs would travel with clones and
  grow without bound.

## Jobs

Each job is a scenario in [`scenarios/`](./scenarios/) on invented fixture data
(`scenarios/fixtures/`). The tag is the phase that must pass it.

| Order | File | Job | Tag |
|---|---|---|---|
| 1 | 01 | Hear of a conflict at once | t1 |
| 2 | 02 | Get a failing change back with the failing unit and its log | t1 |
| 3 | 03 | Undo a landed change the full suite rejects | t1 |
| 4 | 21 | Repair a red main by fixing forward | t1 |
| 5 | 04 | Stop landing while main stays red | t1 |
| 6 | 05 | Publish only what the full suite passed | t1 |
| 7 | 06 | Keep landing while GitHub is unreachable | t1 |
| 8 | 20 | Hear when changes arrive faster than they land | t1 |
| 9 | 07 | Leave word on a change for the next agent | t1 |
| 10 | 08 | Read what happened to a change | t1 |
| 11 | 09 | See whether the landing target is met, and what limits it | t1 |
| 12 | 19 | Take a Dependabot update | t1 |
| 13 | 11 | Keep the results main did not touch | t1 |
| 14 | 16 | Know what the lane will run before handing over | t1 |
| 15 | 10 | Land without waiting behind unrelated work | t2 |
| 16 | 12 | Keep my place behind a change in the same unit | t2 |
| 17 | 13 | Stay in the lane when the change ahead of mine fails | t2 |
| 18 | 14 | Land a change that affects every unit | t2 |
| 19 | 15 | Hold a change until another one lands | t2 |
| 20 | 17 | Move landing to the standby when the trunk host is lost | t3 |
| 21 | 18 | Refuse a returning host that lost the role | t3 |
| 22 | 22 | Take a pull request from a person outside the factory | t4 |

### What writing them changed

- **No job could refuse forged evidence**, because no command accepts a result. The job was cut
  and the guarantee moved to [Security](#security) and the plugin's tests.
- **Seeing `green` became part of `lane-status`.** A separate status command had no second
  caller.
- **A change ahead that fails needed its own job** (13). Without it the design ejected every
  change checked on top of the failure.
- **`lane-revert` takes changes.** A landed change has no pull request number.
- **A paused lane still accepts work** (04): the hand-over answers `held`, so a cell can end its
  turn.
- **`check-plan` took over two drafted reads**: what would run, and which results exist.
- **`change-note` gained `dedupe_key`**, since a retried call must not write twice.

### Walking the paths

Three readers who had not written the jobs walked them on 2026-11-30, each in one seat: the
person (the owner, the foreman, the lane and the cells, over a first week, an ordinary day, a
year and things going wrong), the job list (drafting its own list from the owner's words before
reading) and the calling agent (against botcore's host code and the factory plugin). The owner
corrected the target from a day to a week while they read. What changed:

- **An issue closes only when the full suite passed its change.** Landed commits carried closing
  lines and the claim was released at landing, so a reverted change's issue would have closed.
  `issue-close` and the claim's release moved to `green`.
- **A red `main` can always be repaired.** A paused lane held every forward fix. `fixes` lets one
  land, the first start sets `green`, a failed revert has a rule, and the lane resumes itself.
- **Shared files no longer make the lane serial.** 26% of AFD's recent commits touch a shared
  path, and every changed file made a `dir:` unit. Shared inputs are declared per unit, the
  `dir:` units go, and whole-tree checks became tree checks run on the exact candidate.
- **Records have a store.** The gateway's journal is a year's log of calls with no lookup.
  Records moved to an indexed store on the trunk host, kept for good, with `change-list`.
- **Every write has a door.** `mirror-push` and `issue-close` were drafted, since nothing could
  push GitHub's `main`, and cells' hand-overs go through `branch-push` under G1's queue-prefix
  rule and a lease.
- **Imports are reviewed by a cell**, so T1 does not wait for the gateway's G2.
- **Failover is complete.** The alias that moves `origin`, replicated hand-overs, `trunk-lost`
  within minutes, recovery by a person only, the host record on both machines,
  `lane-standby-set`, and the nightly copy from T1.
- **The owner hears what he must.** `landing-slow` (job 20) answers the backlog he found late,
  and the events a person has to act on are marked `needsOwner`.
- **Cost has a goal and an exit.** No hosted run before a landing, and the week's hosted minutes
  read at T1's exit.
- **Commands fit the host.** A callers column, confirmation where only a person may act, bounded
  and paged results, the change id on every event, `suspects[]` on `main-broken`, typed inputs,
  and suggestions that name a command the caller has.
- **Scenarios reach their outcome.** 01 and 02 show the repair landing under the same change, 05
  the issue closing, 06 one event for two failed pushes, 10 a landing that wakes nobody, 15 a
  hold lifted when its issue closes; 19 covers Dependabot in T1.
- **T1 is defined.** Digests and per-unit results from T1, with arrival order and no reuse across
  changes until T2, and the check user on the trunk host set up in T1.
- **Smaller:** the `question` note kind went, since a question for the owner is `cell-park`; the
  machines' roles are stated; the unit declaration is read from the base and is a gate path;
  retention, git maintenance and stale holds have rules; GitHub's `main` is said to end at a
  passed commit, where the draft claimed every commit on it had passed.

Declined, with the reason:

- **A `landed` event for the foreman.** The lane frees the seat itself, and an event per landing
  would wake the foreman a thousand times a week.
- **Hosted minutes in `lane-report`.** The lane cannot read GitHub's billing; the exit criterion
  reads it.
- **Renaming `held`.** It is an existing state; `blocked` is described beside it.
- **Scenarios for the cut-over and the restore.** Both are operator steps with no command.
- **Issues for what is deferred.** They are filed when the proposal is accepted.

A fourth reader, fresh, read the revision in all three seats on 2026-11-30. Its findings are in
the list above: the host record's home, the copy before T3, `needsOwner`, the lane resuming
itself, the gateway's machine, T1's definition and its check user, confirmation and nested
lists. Those fixes added no job and no command, so the paths were not walked a third time. Two of
its points stay open for T4: AFD's release flow, and how AFD's records stay public.

[Telemetry](#telemetry) was added after the walks, on the owner's request of 2026-11-30. It
adds records, measures and three fields to `lane-report`, and no job or command, and no reader
has walked it.

Three more additions came the same day, after the owner sent three published accounts and
answered this proposal's questions: [What others have published](#what-others-have-published),
T1 built from the start, and one review for both repositories. They added no job and no
command, and no reader walked them.

**The review before publishing.** Two reviewers on two providers, neither of whom had written
any of it, then read the whole proposal against the code on 2026-11-30. What changed:

- **An import can land.** The gateway refuses a commit the owner did not author, and nothing
  closed the pull request. `branch-push` gained its one exception, `pr-close` was drafted, and
  the landed commit keeps the pull request's author. The job was split: Dependabot's is 19, in
  T1, and a person's is 22, in T4.
- **The culprit search covers the whole batch.** It had searched only the landings that declared
  the failing unit, which misses the undeclared input the full suite exists to catch.
- **A take-over can start.** The owner's command needed a gateway that had died with the trunk
  host. The standby now holds a stopped gateway, the lane runs there in standby mode and raises
  `trunk-lost` itself, and each machine's gateway address follows the host record.
- **A red `main` cannot stay stuck on a passing tree.** The lane keeps running the full suite
  while `main-broken` is open.
- **Owner-only means what the plugin can enforce.** It is the owner-only dials' rule and its
  `CONFIRMATION_REQUIRED`, not a gateway route, and the proposal says how strong that is.
- **The facts follow `main`.** The lane's GitHub writes already go through the gateway (#3645),
  and the owner's host-role decisions make a Linux agent runner the proposed standby, where the
  draft named the workstation.
- **`lane-report` returns the telemetry's own names**, with the baseline as something to compare
  with, and T1's exit no longer asks for the standby's measures.
- **An issue closes only for the change that closes it.** The record separates the issues a
  change closes from those it mentions, and the fold rewrites closing keywords.
- **The lane's other gates have a place**: `test_changes`, `coverage` and the experience review.
- **The case for starting T1 now is stated with its weakness.** It had counted finals where
  Lushly's queue batches changes, and had leaned on the published accounts for timing.
- **Smaller:** `landing-slow` counts only changes the lane could be working on; the pause on
  `green`'s lag applies only while `main` is red; capacity says the 10-minute final assumes the
  whole machine; `needsOwner` keeps its kinds; jobs 11 and 16 moved to T1, where their
  behaviour is built; scenarios 04, 09, 15 and 18 and two fixtures were corrected.

A reviewer then checked every fix and walked the split job and the new rows as a reader who
had not written them. It found each of the first review's blockers fixed, and it changed the
import's path: how the foreman finds a pull request to import and seats a cell on it, how the
lane ties the hand-over to the import, a cell's fixes landing as a second commit by the owner,
`pr-close` leaving a pull request open when its head has moved, and the check Lushly's
Dependabot pull requests must pass. It also added `session` to the three owner-only commands
that lacked it, kept `prs` and `pr` for a repository still on GitHub's queue, ordered the
closes after the mirror push, and gave the standby the trunk host's separation of users.

### What scenarios cannot show

- The lane's work happens between commands. The scenarios drive it with `lane-run` against
  fixture outcomes, and start from fixture state where time must already have passed: a failed
  full-suite run (03, 04, 21), a long line (20), a lost host (17), a closed issue (15).
- A cell's repair or rebase between two hand-overs is the cell's work; the fixture supplies its
  result (01, 02).
- GitHub returning after an outage (06) and the catch-up push are for the plugin's tests, as are
  `mirror-push`, `issue-close` and `pr-close`, which the lane calls and no scenario caller does.
- `experience-accept`, `experience-reject` and `pr-preview` change only what they name, a
  change where it was a pull request. The factory's own jobs cover what they do.
- Every step runs as one caller on one machine, so 17 and 18 show the two sides of a take-over
  in two files, and starting the gateway on the standby is an operator step. Job 04 shows the
  foreman refused a revert the event does not name (`CONFIRMATION_REQUIRED`). The same refusal
  from `change-import`, `lane-standby-set` and `lane-host-set` with `recover` is for unit
  tests.
- `TRUNK_UNAVAILABLE` comes from the network, and `PREQUEUE_FAILED` is the factory's job 06.
  `NOT_IMPORTED` is a refusal of `pr-close`, which only the lane calls.
- The cut-over of a repository, a machine fetching through the alias and restoring from the
  nightly copy are operator steps and git itself, with no command; T1's and T3's exits cover
  them. That a fleet change uses no hosted minutes is read from GitHub's billing.
- A cell's hold on a change that is not its own (`NOT_HOLDER`) depends on the caller.
- Whether results are reused often enough, whether changes spread across units, and whether the
  fast checks fit the budget are measures in the exit criteria, taken on real runs.

### Checks

Run 2026-11-30 after the revision
([jobs first](../../../../.claude/skills/afd/references/jobs-first.md)):
`scripts/check-doc-scenarios.mjs`, `afd scenario validate` and the dry-run check pass all 22 files
(139 steps) with fixtures resolved. The coverage report uses all 19 commands the scenarios may
call (16 drafted here and 3 used as they are) and 17 of 20 error codes; no scenario calls an
undrafted command. The three refusals without a scenario are explained above, and so are the
commands no scenario calls: the gateway's four and the three that change only what they name.

## Not in this proposal

These have no issue. [STATUS.md](STATUS.md#follow-ups-that-are-not-yet-issues) lists them, and
each is filed under the epic when someone takes it up.

- A replacement for GitHub Issues, or any change to epics and triage.
- Scheduling cells so that two do not work in one unit, and stacking the sub-issues of an epic.
  Both raise the gain from [Order](#order-where-changes-share-a-unit) and belong to the foreman;
  `lane-report`'s collision counts say when they are worth building.
- A web view of changes and records.
- Running cells on the trunk host, and how many cells the plans allow.
- A report of hosted runner minutes. The lane cannot read GitHub's billing; the exit criteria
  read it by hand.
- A third copy of the repositories beyond the standby, the storage box and GitHub.

## Exit criteria

Thresholds marked proposed are for the owner to set.

- **T0:** Lushly's plan meets its own acceptance, and the measurements in
  [Capacity](#capacity) and the baseline in [Telemetry](#telemetry) are recorded.
- **T1:** every `t1` scenario passes. Every record and measure in [Telemetry](#telemetry) that
  starts with T1 is written, and `lane-report` returns a week of them with their change from
  the baseline. On Lushly, over one week: no fleet change opens a pull
  request or starts a hosted run before it lands; the week's hosted runner minutes, read from
  GitHub's billing, are under the figure the owner sets; time to land has a median under 15
  minutes (proposed); every full-suite failure ends in a revert, a forward fix or a pause within
  `green.maxLagMinutes`; GitHub's `main` always ends at a commit the full suite passed; no issue
  closes for a reverted change.
- **T2:** every `t2` scenario passes. `lane-report` shows the share of results reused, the share
  of whole-workspace changes under one in ten (proposed) and the core-minutes per change, and a
  week of 1,000 landings is not bounded by `checks` or `order`, or a week that fell short was
  bounded by `supply` on every day.
- **T3:** every `t3` scenario passes, and a drill takes the trunk host away mid-run with no
  landed change or accepted hand-over missing, landing resumed on the standby, and a repository
  restored from the nightly copy.
- **T4:** the `t4` scenario passes on AFD with a pull request from a second account, and AFD's
  fleet changes land without one.
- **The target:** a week of 1,000 landings on Lushly, or a `lane-report` that names what bounded
  the best week.

## For the owner

1. **The jobs.** You accepted T1's fourteen in the order above on 2026-12-02, and can still
   cut or reorder those not yet filed. Cut, add and rank the jobs of T2 to T4.
2. **A figure for 2027.** [Capacity](#capacity) plans for seven times the target as a figure of
   its own. Replace it with yours.
3. **The ruleset and the cut-over.** T1 needs Lushly's `main` to drop its merge-queue rule and
   accept pushes only from the factory's App. That switch cuts Lushly over to the trunk. It is
   yours to make, with T0's baseline in hand.
4. **What GitHub shows.** `green` as GitHub's `main` (recommended, and what this proposal
   assumes), or the trunk's `main` with `green` as a second branch.
5. **The dials.** `green.maxLagMinutes` 60, `lane.waitWarnMinutes` 30 and
   `trunk.lostAfterSeconds` 180 are proposals; the first is tuned once the final is timed on the
   new machine.
6. **The first extra machine for check runs (T2).** The main agent runner, once T2 has measured
   what check runs cost the cells there (proposed), or another machine.
7. **AFD's public record (T4).** AFD's review findings are public today in pull request bodies.
   Once records live on the trunk host, choose how outside readers see them: the findings block
   in the landed commit's message, or records published with the repository.

Three decisions left this list on 2026-11-30, when you made them ([Decisions](#decisions)): the
trunk is built alongside T0, the main agent runner is the standby, and one 12-hour review
covers both repositories.
