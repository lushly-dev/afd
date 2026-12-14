# Local Trunk: status

Epic: [#3847](https://github.com/lushly-dev/afd/issues/3847). File new work for this area as its sub-issue.

Read this before the [proposal](local-trunk.proposal.md). It records what the owner has decided,
what each piece of work is and where it stands, so an agent does not have to scan the code or
the issue list to learn what is current.

## How to keep this file

- A piece of work has its own line under its phase's heading, made before the piece starts, with
  a blank line between pieces, because git reports a conflict when two branches change adjacent
  lines. A pull request edits the line of the piece it builds and no other.
- No sentence says which pieces are done, not done, next or latest: read the piece lines. Such a
  summary is one line every pull request rewrites.
- "Done" means merged to `main`. The line then names the pull request and how it was checked.
- An owner decision gets its own dated line under [Owner decisions](#owner-decisions). Never
  rewrite one: mark it superseded and point to what replaced it.
- A job that is not yet an issue says so. File it under the epic when the job before it is close
  to done, and put its number on its line.
- A line stays within the limit in `scripts/policy/doc-line-limits.json`, which
  `scripts/check-doc-lines.mjs` enforces for this file.
- Dates are Pacific time.
- This repository is public. Machines are named by role, and no figure from a private repository
  is written here.

## State

- **Stage:** active from 2026-12-02 by the owner's direction. The folder moved from `proposed/`
  that day.
- **The proposal** merged on 2026-11-30 as [#3660](https://github.com/lushly-dev/afd/pull/3660),
  and the owner's three decisions of that day as
  [#3678](https://github.com/lushly-dev/afd/pull/3678).
- **Where the code goes:** `endpoints/botcore/plugins/botcore-factory`, shared by both
  repositories. The jobs are the scenario files in [`scenarios/`](scenarios/), and a built job
  runs its scenario in the plugin's tests, as the Software Factory's and the Factory Gateway's
  jobs do.

## Owner decisions

The proposal's [Decisions](local-trunk.proposal.md#decisions) table holds every decision. One
made on 2026-12-02 or later also gets a line here:

- **2026-12-02. Build order.** T1's fourteen jobs are built in the order of the proposal's
  [Jobs](local-trunk.proposal.md#jobs) table, and the first three are filed. He can still cut
  or reorder those not yet filed. The jobs of T2 to T4 are his to cut, add and rank.

- **2026-12-02. Lushly onto the plugin waits.** The Software Factory's Phase 4 is held until
  Lushly's new queue runner has a week of baseline, so that T0's numbers are measured with
  nothing else changed on Lushly's lane.

## What waits for the trunk host

The machine was installed on 2026-12-02
([T0](#t0-the-new-machine-as-lushlys-queue-runner)). Each of these still needs work on it, or a
measurement T0 takes on it, and none is filed. Moving the gateway beside the lane has its own
line under [T1: what it needs first](#t1-what-it-needs-first). The jobs under
[T1: the jobs](#t1-the-jobs) need neither that machine nor Lushly's lane: they are built in
`botcore-factory` and tested against throwaway repositories.

- Setting up the host: the bare repositories and the operating-system user for check runs.

- The dials and the split of the machine between the two tiers, which depend on how long the
  full suite takes there.

- Cutting a repository over. That step is the owner's
  ([For the owner](local-trunk.proposal.md#for-the-owner)).

## T0: the new machine as Lushly's queue runner

Lushly's own plan, tracked in Lushly. This proposal adds the measurements in its
[Capacity](local-trunk.proposal.md#capacity) section and a week's baseline of Lushly's queue
once the runner is in place. A figure measured in Lushly stays in Lushly: its line here says
only whether it was taken.

- **The machine.** Installed on 2026-12-02. AFD's repository variable `FACTORY_LANE_HOST` was
  set to its host record at 19:04 that day, which makes it AFD's lane host.

- **Lushly's queue runner on it.** Lushly's work. Under way on 2026-12-02, and not finished
  that day.

- **The three capacity measurements.** Not taken. Filed in Lushly's tracker on 2026-12-02,
  under its queue-final-speed epic, to be taken once the runner there is in use.

- **The week of baseline.** Not started as of 2026-12-02. It starts when Lushly's queue runs
  its finals on the new machine, and this line then gets that date.

## T1: what it needs first

The four things the proposal's [T1](local-trunk.proposal.md#t1-the-trunk-landing-and-two-tiers)
names. None of them blocks building the jobs below; all of them block a cut-over.

- **Lushly on the plugin** (the Software Factory's Phase 4). Not started, and held
  ([Owner decisions](#owner-decisions)).

- **Every factory ref written through the gateway.** The hand-off's refs: done,
  [#3608](https://github.com/lushly-dev/afd/issues/3608), merged in
  [#3676](https://github.com/lushly-dev/afd/pull/3676). The host records: open,
  [#3851](https://github.com/lushly-dev/afd/issues/3851), under the Factory Gateway's epic.
  Read in the code on 2026-12-02: `publish_host_record` and `delete_host_record` in the
  plugin's `real_world.py` still push to `origin`.

- **The gateway on the trunk host.** Its install on Linux merged in
  [#3898](https://github.com/lushly-dev/afd/pull/3898) on 2026-12-02.
  [#3892](https://github.com/lushly-dev/afd/issues/3892) stays open for the owner's install as
  root on the trunk host; the cut-over from the always-on Mac, also the owner's, is tracked in
  the Factory Gateway's [STATUS](../factory-gateway/STATUS.md).

- **An operating-system user for check runs on the trunk host.** Not started, and not filed.

## T1: the jobs

One line for each job, in build order. The number is the scenario file's.

- **Job 01, hear of a conflict at once.** Also the landing core: the change id, the record,
  the candidate and the compare-and-swap.
  [#3848](https://github.com/lushly-dev/afd/issues/3848). Done in
  [#3870](https://github.com/lushly-dev/afd/pull/3870): scenario 01 via `scenarios/run.mjs`,
  bare-repo git/CAS race tests and `botcore-factory` unit tests.

- **Job 02, get a failing change back with the failing unit and its log.** Unit checks stored
  by input digest. [#3849](https://github.com/lushly-dev/afd/issues/3849). Done in
  [#5021](https://github.com/lushly-dev/afd/pull/5021): scenario 02 via `scenarios/run.mjs`,
  real-git digest, base-declaration, tree-check and `botcore-factory` unit tests.

- **Job 03, undo a landed change the full suite rejects.** The slow tier, the culprit search
  and the revert. [#3850](https://github.com/lushly-dev/afd/issues/3850). Done in
  [#5152](https://github.com/lushly-dev/afd/pull/5152): scenario 03 via `scenarios/run.mjs`,
  real-git slow-tier bisect, priority-revert, retry-pass and fake-gateway settlement tests.

- **Job 21, repair a red main by fixing forward.** Not filed.

- **Job 04, stop landing while main stays red.** Not filed.

- **Job 05, publish only what the full suite passed.** Not filed.

- **Job 06, keep landing while GitHub is unreachable.** Not filed.

- **Job 20, hear when changes arrive faster than they land.** Not filed.

- **Job 07, leave word on a change for the next agent.** Not filed.

- **Job 08, read what happened to a change.** Not filed.

- **Job 09, see whether the landing target is met, and what limits it.** Not filed.

- **Job 19, take a Dependabot update.** Not filed.

- **Job 11, keep the results main did not touch.** Not filed.

- **Job 16, know what the lane will run before handing over.** Not filed.

## T2 to T4

Their jobs are the owner's to cut, add and rank
([For the owner](local-trunk.proposal.md#for-the-owner)), and none is filed.

- **T2, results by unit and many in flight.** Starts on the trigger the proposal gives.

- **T3, standby and restore.** Follows T1.

- **T4, AFD and outside contributors.** The owner's call.

## Follow-ups that are not yet issues

The six items the proposal leaves out
([Not in this proposal](local-trunk.proposal.md#not-in-this-proposal)), raised with it on
2026-11-30. Each is filed under the epic when someone takes it up, and its line then names the
issue.

- A replacement for GitHub Issues, or any change to epics and triage.

- Scheduling cells so that two do not work in one unit, and stacking the sub-issues of an epic.

- A web view of changes and records.

- Running cells on the trunk host, and how many cells the plans allow.

- A report of hosted runner minutes.

- A third copy of the repositories beyond the standby, the storage box and GitHub.
