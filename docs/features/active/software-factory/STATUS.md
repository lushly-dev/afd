# Software Factory: status

Epic: [#1549](https://github.com/lushly-dev/afd/issues/1549). File new work for this area as its sub-issue.

Read this before the [proposal](software-factory.proposal.md). It moved from `proposed/` to
`active/` on 2026-11-14, because Phase 1's implementation had started on `main`. Reconciled that
day against `main` at `ee1b5827`, from merged history; this reconciliation did not rerun the
plugin's tests.

## How to keep this file

- A change adds its own dated section under its area in [Changes](#changes), at the top of that
  area, as a `####` heading. Two pull requests from different areas then insert at different
  places. Two from the same area still insert at the same place: the one that merges second
  keeps both sections.
- A piece of a phase has its own line under that phase's heading at the end of this file, made when
  the phase starts, with a blank line between pieces, because git reports a conflict when two
  branches change adjacent lines. A pull request edits the line of the piece it builds and no other.
- No sentence or cell says which pieces are done, not done, next or latest: read the piece
  lines. Such a summary is one line every pull request rewrites, so every open branch
  conflicts on it though nothing disagrees.
- A line stays within the limit in `scripts/policy/doc-line-limits.json`, which
  `scripts/check-doc-lines.mjs` enforces.
- Never delete a dated section. Mark it superseded and point to what replaced it.

## Changes

### The lane: validating, merging and ejecting

The queue, validation, base moves, merges, ejections and repairs.

#### A stale validation mutex is rewritten in place, 2026-12-25

Issue [#5857](https://github.com/lushly-dev/afd/issues/5857): two processes clearing the same dead
`validation-lock.mutex` could both end up holding it, because the factory renamed the file before
checking whose it was. It now rewrites the file it checked, under a kernel lock the system drops
when a process dies, and never moves or deletes a mutex it does not hold. `stale_break_guard`
takes a dead guard the same way. File names and format are unchanged. Lushly's
`host-validation-lock.mjs` still renames the file aside and needs the same fix: until then it can
move a live mutex, the factory's included.

#### One queue retry for a documented failure, 2026-12-15

Issue [#5298](https://github.com/lushly-dev/afd/issues/5298), merged in [#5299](https://github.com/lushly-dev/afd/pull/5299).
Run 26's `ev-107`
identifies the failed group and PR through the lane's ejection detail. Match the open event
to the cell and its latest attempt in the lane records. The enqueue supplies the original
issues and reviewed head. The passing validation and the cell's pushed head must agree.
Require the sole [PG19 timing failure](https://github.com/lushly-dev/afd/issues/4647#issuecomment-7749777929)
and its matching CI verdict, then recheck the PR, review, closing references and required checks.
Only the lane may ask `pr-merge` to enqueue that exact head. Checkpoint the branch and attempt
with a linked event before sending. Replay and restart can only reconcile that request through
PR status. Leave a refusal ejected. FM and the foreman retain the post-deploy check of #5296.

#### Push lease survives `lane-drop` and re-register with an open gateway PR, 2026-12-12

Issue [#4864](https://github.com/lushly-dev/afd/issues/4864): dropping and re-registering a branch
with an open gateway pull request erased `cell["pushedHead"]`, so the lane's next validated fold
went out with `expected_head=None` and the gateway refused `NOT_FAST_FORWARD` instead of taking
`leased_replace`. `cells.drop` now preserves the branch's last `pushedHead` (from the cell or its
queued/held entry, keeping an earlier saved lease across a double-drop before pushing) as
`{head, at}` in `lane.pushedHeads`, pruning past 50 only closed/abandoned branches oldest-first by
`at` while retaining still-open PRs and active cells across `StateStore`'s `sort_keys=True`
persistence, and clearing on a successful push or landing. `Merging._push_lease` resolves the push lease for both `push_head` and machine-mode
`_verify_machine_before_push`: with no open gateway PR it returns `None` (including on a live cell
whose PR was closed and branch deleted, so it is never refused `HEAD_MOVED`), unless `prUnopened`
marks a live cell whose prior push succeeded before `open_pr` opened a PR; when `set_open_pr_body` confirmed an open gateway PR, it uses the live
cell's `pushedHead`, else the saved `lane.pushedHeads` entry (so an external commit pushed onto
the open PR is refused `HEAD_MOVED` rather than overwritten), falling back to
`merge_progress(edited_pr).head` when no local record remains (after recovery or a pre-fix drop).
Covered by `test_lane_push_lease.py`; takes effect once the foreman fast-forwards the lane
checkout and restarts the lane.

#### Narrow lane-package gate paths out of shared inputs (`unshared_gate_paths`), 2026-12-11

Issue [#4906](https://github.com/lushly-dev/afd/issues/4906) (merged in
[#4951](https://github.com/lushly-dev/afd/pull/4951)):
`endpoints/botcore/plugins/botcore-factory/**`
is in `gate_paths` so repairs cannot edit the lane's own code without `gate-allow`, which caused
`Advancing.shared_inputs` in `lane_advance.py` to treat every lane-package merge as a shared input
and send every validated branch back for a rerun. `FactoryConfig` now accepts
`unshared_gate_paths` (default `[]`): paths matched by both `gate_paths` and `unshared_gate_paths`
(and not by `shared_paths`, which always wins—keeping `**/uv.lock` a shared input) go through the
ordinary `units` comparison in `why_validate_again` and `would_wait_for_merge`, while remaining
repair-protected in `gate_paths`. When `main`'s move touches an `unshared_gate_paths` path,
`why_reached` reads the waiting branch's own diff against `validatedBase` (independent of any
cached `entry["units"]`, including entries saved by older lane code) and still forces a rerun if
the branch itself touches `shared_paths` or `gate_paths`, closing the repository-wide checker/policy
gap without adding reruns on unrelated moves (wider pre-existing gap tracked in
[#4945](https://github.com/lushly-dev/afd/issues/4945)). `botcore.toml` sets
`unshared_gate_paths = ["endpoints/botcore/plugins/botcore-factory/**"]` and adds
`scripts/maturity.mjs` to `gate_paths`. On real merges this lets disjoint branches such as Loam
and Specimen advance past lane-package merges; branches that change a published npm package still
rerun because they share `dir:.changeset` and `workflow:alfred.yml` with the lane's package. Takes
effect once the foreman fast-forwards the lane checkout and restarts the lane so both
`FactoryConfig` and `botcore.toml` load together; no state migration is needed.

#### Validated entries refresh in parallel and merge past a validating front, 2026-12-11

Issue [#4817](https://github.com/lushly-dev/afd/issues/4817): `advance_front` in `lane_merge.py`
previously checked only `queue[0]`, so validated entries behind a validating front waited for it to
finish and then ran their own `main-moved` reruns one at a time. `advance_queue` now checks every
validated entry against `main`: when nothing holds the merge step, `merge_next` pushes the first
validated entry in queue order whose pass holds on the current base, moving it to `queue[0]` as
`merging` (recording `mergedPast` on `merged`), while marking stale passes `mainMoved` without
giving up their pass until a slot opens. While another entry holds the merge step (or `gateOwed` is
set), `note_moved` checks waiting validated entries at most every `WAITING_READ_MINUTES` and skips
refreshes that the merging entry's own changes would invalidate again. `start_validations`
refreshes `mainMoved` entries in free slots (preferring each entry's warm slot/machine), counts
every refresh toward `lane.maxBaseReruns`, puts non-front `mainMoved` entries behind queued first
validations once they spend their reruns (allowing slot borrowing while keeping the pass), and
`would_strand` keeps `revalidate_paths` entries from passing an earlier entry that spent its reruns.
Merging remains serial, with the same base checks before push and before merge. Narrowing the
lane's own package out of shared inputs was split to follow-up
[#4906](https://github.com/lushly-dev/afd/issues/4906). Takes effect once the foreman restarts the
lane on a checkout with this change; no config change or state migration is needed.

#### Verify carry keeps unreached suites when architecture.json changes outside lanes, 2026-12-10

Issue [#4880](https://github.com/lushly-dev/afd/issues/4880): a move on `main` that edited
`architecture.json` outside its `lanes` (such as Umbel's `units[].publicSurfaces` in `#4869`)
voided the entire `pnpm verify --carry-from` carry because `architecture.json` was listed as an
unconditional blocker. `scripts/verify-carry.mjs` now compares the normalized `lanes` entries of
`architecture.json` (omitting only prose `reason`) between the prior pass and the current checkout,
and fails closed when `lanes` changed or either version cannot be read or parsed. When `lanes` are
unchanged, `pnpm check` still runs `check:boundaries` and workflows whose `pull_request.paths` name
`architecture.json` (`alfred.yml`, `loam.yml`, `umbel.yml`) still rerun, while unreached suites are
carried. Because a Loam OS machine bundles only `head` and `base` (with `base`'s ancestry, not an
earlier folded `priorHead`), `botcore-factory` now keeps the anchor's base commit (`anchor.base`)
and passes `BOTCORE_CARRY_BASE` in the `validate` step's `env`; `scripts/affected.mjs` falls back to
comparing `BOTCORE_CARRY_BASE` against the resolved base (verified as a strict ancestor) when
`priorHead` is absent in git, while `main`'s `scripts/verify-record-check.mjs` still reads
`priorHead` and `HEAD` directly from the slot's git. `botcore.toml` was already non-blocking for
carry (not read by `scripts/affected/scope.mjs`).

#### A rerun after main moved runs again only what main's changes reach, 2026-12-09

Issue [#4789](https://github.com/lushly-dev/afd/issues/4789): fleet/4414 passed its machine
validation twice (about 2.5 hours each) and merged neither time, because each pass was followed
by a factory merge on `main` that changed a shared input, and every such move ran the whole
validation again. In a Loam OS machine with the adapter's new `revalidate` command, the lane now
keeps the attempt's last full pass as its `anchor` when it requeues the branch `main-moved`. The
rerun runs `pnpm verify --carry-from <anchor head> --moved <files>`, where the files are every
path the new merged head differs from the anchor's in. Verify runs install, `pnpm check` and
every planned suite whose workflow's own `pull_request.paths` match one of those files. It
carries the passes of the others (`scripts/verify-carry.mjs`). A root lockfile, toolchain pin,
`.gitattributes`, `architecture.json`, scope input or verify script among them runs everything,
and such a rerun becomes the next anchor. The record of a rerun that carried steps is schema 2,
which pre-push never accepts. The push's verify-record check, run from `main`'s checkout,
accepts it only with the anchor's record and the head the host saw its run pass on (`--prior`,
`--prior-head`). That record must be a full pass of that head under a day old in which every
carried step, named for its own workflow, passed. Every file that differs since that head must
be in `moved` (read NUL-separated, so a quoted name cannot hide), and `main`'s own `carryRefusal`
must find each carried suite unreached. A refusal, a check that cannot run, or an anchor whose
run cannot be read requeues `verify-mismatch` for a full validation and never ejects or pauses. Options 2 and 3 of the issue, merging
on less than today's validation, were not taken. The lane on ghostwheel runs this once the
foreman fast-forwards its checkout and restarts it.

#### A failed queue final another PR broke no longer ejects the lane's entry, 2026-12-08

Issue [#4362](https://github.com/lushly-dev/afd/issues/4362), the shared follow-up to
lushly-dev/lushly#3537. A session's pull request queued ahead of the lane's is in the commit GitHub
builds for the lane's entry, so a final it broke ejected the lane's entry as `ci-failed`, which
counts toward `cells.maxEjections`. The adapter now takes `attribution`, an argument list the lane
runs from its review slot at the base when the queue removes its entry with a failed check, with
lushly's flags (`--report`, `--logs`, `--entries`) and verdict (`{action, culprit, matched,
evidence}`); the report is the lane's own (`lane_attribution.py`), since lushly's CLI reads lushly's
final report. The lane hands it the failed runs on the queue's commit with their failed jobs and
steps, those jobs' logs (32 MB together, the cut ones named in `truncatedLogs`; a log it cannot
read asks no one), and the own change of its PR and of the PRs ahead of it in that group (a cut diff
marked `truncated`), as the lane read the queue once per group while its entry waited
(`mergeQueue.ahead`, `aheadFor`, with the entry's own position from the same read), never a read
made after the removal. A culprit among those, still queued at the head it was judged at, is taken
out through the gateway's `pr-dequeue`, now on the lane route and bound to that head (`dequeued`
honoured; `pr-merge` with `cancel` on an older gateway), while this machine is the lane host, and
is told why in a comment whose evidence is one capped line each in a code block. The lane's entry
goes back to `merging` and is queued again once its required check reads green: once per entry, by
the owner's decision of 2026-12-08 (relayed through Focus); a second such final ejects it as
`merge-failed`, which does not count. One dequeue is made until an entry lands. The lane's own PR
named, no one named, a PR it was not given, or a verdict of another shape ejects as before. A
`Co-authored-by:` line in the queue's commit no longer skips the hook: in a repository that accepts
such lines it is not why the final failed, so the hook judges and the line stays in the detail. Each
run of the hook is a `queue-attribution` record (`SCHEMA` 8), not an event, so it wakes no one. AFD's
hook is `scripts/merge-lane-attribution.mjs` (#4661): it reads the failed jobs' logs, since AFD's
finals write no report, and names an entry only when its change explains every failing Vitest or
pytest file, TypeScript error and coverage floor and no other entry changed those units. A path that
names more than one tracked file, an unread change, a log cut or overflowed, a failed job that
names nothing it reads, or a lefthook command other than test or typecheck failing is none.

#### lane-prioritize puts one branch first without dropping anyone, 2026-12-05

Pull request [#4330](https://github.com/lushly-dev/afd/pull/4330).
The owner needed two branches for Loam OS M1's exit (#2925) validated next, and the lane had no
way to reorder short of dropping other sessions' entries. `lane-prioritize {branch, reason,
session?}` moves a queued branch ahead of every branch still waiting its turn and behind every
branch under way (`lane_base.priority_index`: validating, validated, merging, merge-queued, or
queued again with its pull request open), so no validation stops and no merge order changes. A
branch held `queue-full` is admitted there when `lane.queueMax` has room; with the queue full it
goes first among the held, marked `prioritized`, and `queue_held` admits it at the front when
room opens. It never exceeds the cap. A move is recorded as `prioritized` (records `SCHEMA` 7).
Who may call it is as for `lane-drop`: the owner, or the foreman holding the lease; the
`factory-cell` host and no gateway route serve it. Job 25 and `test_lane_priority.py` cover it.

#### A closing keyword in the body's prose is refused before the branch queues, 2026-12-03

Pull request [#4067](https://github.com/lushly-dev/afd/pull/4067), for [#4034](https://github.com/lushly-dev/afd/issues/4034), found in the Phase 1 measured run:
a body opening with `Closes #551. The Pages deploy ...` passed `lane-enqueue` and validation, then
the gateway's `pr-open` refused it (`CLOSING_KEYWORD_IN_BODY`) and the branch was ejected as an
excused `pr-failed`. `body_check.stray_closing_keyword` strips the body as the lane does before
`pr-open` (`strip_closing_lines` with the entry's issues) and applies the gateway's own
`CLOSING_KEYWORD` to what is left. `lane-enqueue` and `lane-handoff` refuse such a body as
`BODY_INVALID` before the adapter's `body_check`, and the lane ejects it as `body-invalid` before
the push, with or without a configured `body_check`. `scripts/findings.mjs check-body` is
unchanged: it also checks bodies outside the factory, which may carry closing keywords.

#### Re-run cancelled sibling workflows when a body edit makes `ci-ok` fail, 2026-11-30

Pull request [#3549](https://github.com/lushly-dev/afd/pull/3549), for
[#3501](https://github.com/lushly-dev/afd/issues/3501) (sub-issue of
[#1549](https://github.com/lushly-dev/afd/issues/1549), resolving the follow-up filed from
[#3505](https://github.com/lushly-dev/afd/pull/3505)):

- `GitHub.rerun_check_if_cancelled_siblings` checks whether a failed required check on a
  body-edited repair head has at least one cancelled sibling `pull_request` workflow and zero
  real failures across all sibling workflows and other check runs on that head (including
  fail-fast jobs inside a cancelled workflow). When confirmed, `GhGitHub` re-runs the cancelled
  sibling workflows before the required check's workflow (skipping a newer live target run), and
  returns `False` without posting any rerun when any real failure is present or no sibling was
  cancelled.
- `Merging.await_check` invokes `rerun_check_if_cancelled_siblings` once per head when
  `status == "failure"` and `bodyEditedHead == head`, records `cancelledRerunPending = "failure"`
  so stale failure reads wait inside `RERUN_GRACE_MINUTES`, and ejects immediately as `ci-failed`
  for genuine failures, fresh PRs, expired grace windows, or failures after leaving `failure`.
  API errors or raced check states raise `LaneTrouble` instead of falsely ejecting. Covered by
  fixture tests in `test_body_check.py` and `GhGitHub` unit tests in `test_real_world.py`.

#### `lane-revert` and `cell-park` complete all Phase 1 `slice` scenarios, 2026-11-30

Pull request [#3526](https://github.com/lushly-dev/afd/pull/3526), for
[#3508](https://github.com/lushly-dev/afd/issues/3508) (sub-issue of
[#1549](https://github.com/lushly-dev/afd/issues/1549)):

- **`lane-revert` (Job 11):** Implemented `botcore_factory.revert.lane_revert` and registered it on
  the `factory` host (never `factory-cell`). Validates all requested PR numbers before opening any
  revert PR, refusing `NOT_FOUND` (pointing to `lane-report`) for PRs the factory never handled,
  `NOT_MERGED` for unmerged factory PRs, and `ALREADY_REVERTED` for PRs already reverted by the
  lane; opens one revert PR per merged PR via `world.github.revert_pr` (idempotent on existing open
  revert PRs, handling merge commits with `-m 1`), records `reverted` facts (`records.SCHEMA`
  raised to 6), and preserves already-opened revert PRs on partial `WRITE_FAILED`. Automated
  lane-queueing of opened revert PRs is deferred: opened revert PRs land through GitHub's merge
  queue once checks pass.
- **`cell-park` (Job 16):** Implemented `cells.park` and registered it on the `factory` host.
  Posts one comment carrying both the question and an extended lease (at least 7 days), assigns
  the owner (`@me`) and adds `needs:decision` on each issue (keeping `issue-check` violation-free),
  frees the cell seat (emitting `queue-room` when freeing a full ceiling), keeps the worktree
  intact, answers open `ejected`, `ejection-limit` and `gate-change-held` events for the branch,
  and refuses `ALREADY_PARKED` and `MERGE_QUEUED`. Dropping a parked cell restores `status:triage`
  instead of `status:planned` whenever a `NOT_PLANNABLE` label (`needs:decision`, `needs:operator`,
  `blocked`) is present.
- **`owner-queue` accuracy:** Deduplicates parked cells whose issues already appear as
  `needs:decision` items (including `branch` on the item), surfaces the parked question and
  post-question reply status for both same-account GitHub replies and quote-replies (and when no
  parked cell remains in local state), and sorts timestamped items oldest-first ahead of items
  with no timestamp.
- **Jobs & runbook:** Added `11-take-back-and-free-work` and `16-see-what-waits-on-me` to `JOBS` in
  `test_scenarios.py` (all 12 Phase 1 `slice` jobs passing), added unit tests in
  `test_revert_and_park.py`, and updated `.claude/skills/run-fleet/references/runbook.md`.

#### Re-run a repair's required check cancelled by a body-edit race, 2026-11-30

Pull request [#3505](https://github.com/lushly-dev/afd/pull/3505), for
[#3292](https://github.com/lushly-dev/afd/issues/3292) (sub-issue of
[#1549](https://github.com/lushly-dev/afd/issues/1549)):

- `push_and_open` records `bodyEditedHead` on the queue entry when `set_open_pr_body` edited an
  open pull request before pushing, and clears it on fresh pull requests.
- `await_check` re-runs a `cancelled` required check once per head via `GitHub.rerun_check` when
  `bodyEditedHead` matches the pushed head, waits through a bounded post-rerun grace window
  (`RERUN_GRACE_MINUTES`, 2 minutes, cleared as soon as the check leaves `cancelled`) so stale
  attempt-1 reads do not falsely pause the lane, and pauses with a message noting the prior
  re-run on a second cancellation or expired grace window (fresh PRs and rerun failures still
  pause immediately).
- `GhGitHub.check_status` and `GhGitHub.rerun_check` prefer queued check runs with
  `started_at: None` over older completed runs; `rerun_check` pages through check runs and
  `pull_request` workflow runs, deduplicates the target workflow (never double-rerunning or
  cancelling a newer live run), and re-runs other cancelled sibling workflows (such as `ci.yml`)
  before the required check's workflow run. Follow-up filed in
  [#3501](https://github.com/lushly-dev/afd/issues/3501) for a cancelled sibling workflow making
  a surviving `ci-ok` fail. Covered by fixture tests in `test_body_check.py` and `GhGitHub` tests
  in `test_real_world.py`.

#### A flake wakes the foreman, is counted per merge and stays in the pass record, 2026-11-29

Pull request [#3427](https://github.com/lushly-dev/afd/pull/3427), for
[#3313](https://github.com/lushly-dev/afd/issues/3313),
which follows #2997 (the section below).

- A `validated` record with `flaky` opens a `flaky` lane event, passed or failed: `steps` names
  the suites, `detail` the head, with `logPath`. `lane-wait` and the webhook wake reach the
  foreman, which finds or files the flake's issue and resolves the event: only `event-resolve`
  answers it (`run-fleet`'s runbook).
- `lane-report`'s `flakyRerunsPerMerge` is the measurement plan's: the suites that passed only
  on their retry, one per suite per validation, over merges; null with none merged, and for a
  run that stopped before this, whose stored summary has no `flakyReruns`. The records
  summary's fold is version 3. It is a measure change (the proposal's `measure_paths`); the
  measure-change hold is not built, so it was asked for by hand, and the owner approved it on
  2026-11-30.
- verify's pass record (`scripts/verify-record.mjs`) keeps `retried: 'passed'` on a step that
  passed only on its retry; pre-push still accepts the record and names the step in its reason.
  The schema is unchanged: the field is additive and the check ignores it.
- `scripts/verify-steps.test.mjs` runs `affected.mjs verify --retry-failed` end to end in a
  fixture repository (this checkout's scripts, one fixture workflow, a stand-in `npx` for
  `pnpm check`): a step that fails once passes, is named in the summary and both records, and a
  step that fails its retry fails verify and writes no pass record.

#### Experience review, before-and-after screens, run digest and `pr-preview`, 2026-11-29

Pull request [#3287](https://github.com/lushly-dev/afd/pull/3287), for
[#3278](https://github.com/lushly-dev/afd/issues/3278) (sub-issue of [#1549](https://github.com/lushly-dev/afd/issues/1549)):

- **Capture and PR body:** After validation passes, if a branch's diff touches `ui_paths` or its
  issue carries `needs:ux`, the lane runs the adapter's `screens` command (before from `main` in
  slot `screens-before`, after from the validated checkout) and lists the captured pairs in the PR
  body under `## Experience screens`. A failing `screens` command is reported in the PR body and
  digest and never ejects the branch.
- **Run digest and retention:** `lane-report` returns `experiences[]` and writes one self-contained
  HTML digest (`runs/<runId>/experiences.html`, following `afd-site-design` tokens with dark-mode
  support). `prune_old_runs` prunes expired `runs/<runId>/` folders and `attempts/*.log` files past
  `logs.keepDays`, protecting the active run and any run with a `held` experience.
- **Holds, actions and previews:** With `experience.hold` enabled, green UI PRs wait in `held`
  (`holdReason: "experience"`) and appear as `look` items in `owner-queue` (counted in
  `waitingOnOwner`). `experience-accept` releases a held PR back to the front of the queue to merge;
  `experience-reject` files a `needs:ux` issue with the note for an open/held PR or opens a revert
  PR for a merged one. `pr-preview` serves both versions locally and stops after `stopAfter`
  (`30m`), refusing `NOT_FOUND` for non-lane PRs and `NO_PREVIEW` when unconfigured.
- **AFD adapter (`site/`):** `botcore.toml` wires `ui_paths = ["site/**"]`,
  `scripts/factory-screens.mjs` (Specimen's Playwright Chromium + Node `node:http`, desktop
  `1440x900` and phone `390x844`), and `scripts/factory-preview.mjs` (detached `localhost` server
  with automatic `--stop-after` shutdown). Smoke-checked on `site/index.html` (4 full-page PNGs
  captured: 1.4 MB desktop, 1.1 MB phone; detached preview served HTTP 200 and auto-stopped after
  3s); not yet run on a live lane UI PR. Job 15 (`15-judge-an-experience`) passes in
  `test_scenarios.py`.

#### A failed suite gets one retry, reported as a flake, 2026-11-28

Branch `lush/load-sensitive-retry`, for [#2997](https://github.com/lushly-dev/afd/issues/2997),
which follows #2866 and #2976. A loaded lane host ejected branches whose own changes did not
fail: tests past wall-clock deadlines, and worker start crashes (Windows 0xC0000142,
`net::ERR_NO_BUFFER_SPACE`) that no deadline can fix.

- AFD's `validate` is `pnpm verify --keep-going --retry-failed`. After every other step has
  run, each failed step (`check (ci.yml)` or one workflow suite) runs once more, serially, when
  at most two failed (`runPlan` in `scripts/verify-runs.mjs`, which records it on a `retry` line
  of the run record). A step that fails its retry still fails, so a
  real failure still ejects; it costs that step's time twice. `--retry-failed` implies
  `--keep-going`, so a retried pass never stands for steps that did not run.
- A retry is never a silent pass. verify's summary names each retried step on a line after its
  rows, which keep the shape `botcore.failures` reads (#3282), and each one that
  passed only on its retry gets a `botcore-factory-flaky: {"step": ...}` line after the summary.
  The lane reads these from the whole log into the `validated` record's `flaky` (and the
  attempt row, replaced on each validation), names them in the pull request's Verification
  section and in a comment on the PR for each head they happened on (a revalidation reuses the
  PR, whose body is written once), and `lane-report` counts `flakyValidations`. The run
  summary's fold is version 2, so a stored one is folded again.
- A `botcore-factory-retries:` line opens the retries; an ejection's failing tests and the
  disk-full pause read only what follows it, so a suite that recovered is not named or taken
  for the host's trouble.
- Worker start failures are left to the retry. No parallelism setting was added: `lane.slots`
  (default 1) already bounds validations per host, and retries run after the main pass, one at a
  time. Per-runner worker caps would have to be set suite by suite and slow every run.
- violet-cli's `vitest.config.ts` sets `hookTimeout: 60_000` for every hook in `cli.test.ts`,
  including the nested ones #2976 left at 10 s.
- Left for [#3313](https://github.com/lushly-dev/afd/issues/3313), and since done there (the
  2026-11-29 section above): a lane event for a flake (the foreman saw it in the record, the PR
  and the report, but was not woken), `flakyRerunsPerMerge` from the measurement plan, the
  steps retried in verify's pre-push record, and an end-to-end test of
  `affected.mjs verify --retry-failed`.

#### Configured in-slot build directories cleaned on recycle and sweep, 2026-11-23

Pull request [#2304](https://github.com/lushly-dev/afd/pull/2304), for
[#1659](https://github.com/lushly-dev/afd/issues/1659) (attached as a sub-issue of
[#1549](https://github.com/lushly-dev/afd/issues/1549)). Supersedes the `#1659` note in the
2026-11-19 build-directory entry below:

- **Adapter key:** `[plugins.factory]` gains `slot_clean_paths`, a list of literal relative paths
  inside a slot checkout (rejecting absolute paths, `..`, `.`, `.git` case-insensitively including
  trailing dots/spaces, NUL bytes, drive letters and glob wildcards). AFD's `botcore.toml` sets
  `slot_clean_paths = ["foundations/specimen/host/target"]`, keeping Specimen's deliberate
  `3ee8c66b` worktree-isolation pin and foundation boundary intact.
- **Safe non-blocking cleanup:** `Git.clean_slot_paths` verifies each path is an ignored directory
  with no tracked files (`git ls-files` and `git check-ignore`), walks it with `O_NOFOLLOW`
  directory fds on POSIX (and `lstat` reparse-point + identity checks on Windows, including Python
  3.11 junctions), skips symlinks/junctions/mount crossings, renames existing directories aside
  into the slots parent directory (never inside the worktree, so git and linters never see
  `.removing-*`), and removes them in a detached background process.
- **Lifecycle:** `sweep_builds` cleans `slot_clean_paths` on free numeric slots with no queued
  owner and on an inactive `coverage` slot (retrying any deferred or interrupted coverage cleanup)
  before `disk_short` reads free disk; `release_slot` cleans `slot_clean_paths` before parking a
  validated checkout to `kept-*`; `slot_build` cleans them on first use, branch change,
  `host.buildDir` move, or coverage start (deduplicated per step); `poll_coverage` cleans the
  coverage slot once finished. Same-branch re-validation keeps both `CARGO_TARGET_DIR` and in-slot
  build output.

#### Test-change reports attached to cell records and Phase 5 `gate-change` hold, 2026-11-22

Step 5 of [#1387](https://github.com/lushly-dev/afd/issues/1387), pull request
[#2161](https://github.com/lushly-dev/afd/pull/2161):

- **Adapter and trusted run:** `[plugins.factory]` gains `test_changes` (`botcore.toml` points it
  at `.claude/skills/maintain-gates/scripts/report-test-changes.mjs --root {worktree} --base
  {base} --head {head} --json`). `lane-enqueue` runs it in the cell's worktree as fast feedback
  (refusing `TEST_CHANGES_FAILED` on a failure, mismatched `base`/`head` or malformed JSON), and
  `Step.start_validation` runs both the script and its commit-to-commit git reads from the base's
  clean `review` slot (`cwd` and `{worktree}` both bound to that slot, requiring `{base}` and
  `{head}` placeholders) so neither a tampered script nor branch `.gitattributes` can silence the
  diff (`LaneTrouble` on failure).
- **Records and cell view:** `botcore_factory.change_report.parse_report` validates and bounds the
  JSON report (`MAX_FINDINGS = 200`, keeping the true `findingCount`). The lane attaches
  `testChanges` to the cell (`lane-status` exposes it in `cells[]`) and to the attempt's records
  (`enqueued`, `held`, `validated`, `ejected`, `merged`; `records.SCHEMA` raised to 5 for `held`),
  folded into `records.attempts` and readable via `records.test_changes_for`.
- **Phase 5 "never improves by checking less" hold:** `check_less_reasons` turns `testChanges`
  findings and `gate_paths` edits into bounded plain-English reasons (adding tests produces no
  findings and holds nothing; `checks_run_delta` is accepted by the helper for Phase 5 once
  validations report `checksRun`, and is not yet wired in production). On an `area:factory` (or
  improvement-experiment) branch without a head-matched approval, both `lane-enqueue` (fetching
  `base_branch`, never `origin/HEAD`, even when `test_changes` is unset) and
  `Step.start_validation` hold the branch (`holdReason: "gate-change"`), write the `held` record
  and emit `gate-change-held` (`needsOwner: "gate-change"`). `Step.queue_held` promotes only
  `queue-full` holds so owner-held branches stay held while later `queue-full` entries advance.
  `measure-approve` (`factory` host only, never `factory-cell`) approves that exact head and
  releases the held entry to the queue (or to a `queue-full` hold when the queue is full).

#### Provenance-only merge covers Health, Violet and `lane-report`, 2026-11-22

Pull request [#2028](https://github.com/lushly-dev/afd/pull/2028), for
[#1472](https://github.com/lushly-dev/afd/issues/1472). Closes the three remaining gaps from
[#1458](https://github.com/lushly-dev/afd/pull/1458):

- **Health:** `scripts/provenance-merge.mjs` and `botcore.toml`'s `regenerate` now cover
  `endpoints/health/provenance/provenance.json` (`files` by `path`, `adapted_functions` by `name`;
  derived/license rows still refuse) and `endpoints/health/tests/test_provenance.py`, updating
  `RECORD_SHA256` only when both sides' pins matched their own records and no conflict lies outside
  that line. `scripts/base-sync.mjs` names Health's provenance test and checks staged pin files for
  conflict markers.
- **Violet and manifest shapes:** `scripts/release/provenance.mjs` exports zero-dependency
  `violetBeforeRelease` (shared with `scripts/violet-provenance.test.mjs`), so
  `scripts/provenance-merge.mjs` merges Violet files edited on both sides (including released
  `package.json` and `CHANGELOG.md`) and recomputes `manifest_shape_sha256` where present.
- **Visible record:** the lane emits a `provenance-rerecorded` measurement record (`SCHEMA` raised
  to 4; `branch`, `attempt`, `base`, `names`, `paths`) whenever `regenerate` resolves a conflict,
  folded per attempt and counted by `lane-report` as `provenanceRerecorded` (including comparison
  `delta`).

#### Native paths in the build-directory tests, 2026-11-20

Five Windows failures in the tests for [#1641](https://github.com/lushly-dev/afd/issues/1641) came
from comparing native paths with Unix path strings. The low-disk fixture also keyed its 5 GB reading
with a Unix path, so Windows got the 200 GB fallback. The tests now use native paths in both the
expectations and fixture data. All five passed on Windows 11 after the change.
The fix is in [#1697](https://github.com/lushly-dev/afd/pull/1697).

#### Slots build Rust off the system disk, and a full disk counts no ejection, 2026-11-19

Branch `fleet/lane-builddir-foreman-1641-1633`, for
[#1641](https://github.com/lushly-dev/afd/issues/1641). On the lane host one slot's Cargo
`target` folders reached 51 GB and took free disk to 135 MiB in run-8.

- Each slot's jobs run with `CARGO_TARGET_DIR` at the slot's own build directory: under the new
  `host.buildDir` dial (an absolute path, such as a data volume) in `<slots folder>-build/`, or
  `.build/` in the slots' directory. A slot that takes another branch, a moved dial, or a free
  slot whose branch left the queue removes it. A missing `host.buildDir` pauses the lane.
- A validation, install or coverage run whose whole log says `ENOSPC` or "No space left on
  device" (a test's own row or name never counts) is the lane's trouble: it pauses, the branch
  is validated again on resuming (`rerun` `disk-full`, once per attempt) and no ejection is
  counted. `host.minFreeDiskGb` also reads `host.buildDir`.
- Not done: a slot above a lowered `lane.slots` keeps its build directory until it is used again,
  and Specimen's `build:host` pins `--target-dir target`, so its output stays in the slot (#1659).

#### An ejection lists every failing test, 2026-11-19

Branch `fleet/lane-full-failures-1607`, for
[#1607](https://github.com/lushly-dev/afd/issues/1607). In fleet run-8, #546 broke three Umbel
tests with one cause and the lane found one per ejection, so the branch used all three and was
dropped.

- The lane validates with `pnpm verify --keep-going` (`--retry-failed` too since #2997); every local `cargo test` step runs with
  `--no-fail-fast` and each multi-package test step with `pnpm --no-bail` (a tooling test keeps
  both), so one run reaches every failure.
- The lane reads failing tests from the job's whole log, not the 200-line tail: cargo, vitest,
  pytest, node:test, TAP, CTest and Playwright. The `ejected` event's `lines` end with a count
  and up to 50; the `ejected` record keeps up to 5,000 as `failures`, the total as `failureCount`.
- Not done: `prepare-pr lane` still runs no suites before enqueue (the issue's second option),
  and `pnpm test:specimen` chains two browser suites with `&&`, so the second waits on the first.

#### The lane works behind a merge queue, 2026-11-19

Pull request #1627, for the merge-conflicts plan's item 5
([#1598](https://github.com/lushly-dev/afd/issues/1598)). The owner will require GitHub's merge
queue on `main`. A required queue answers the lane's `gh pr merge` by queueing the pull request
and exiting 0, and the lane took that for a merge: it recorded the landing, removed the cell and
deleted the queue ref while the pull request was still open.

- The lane reads the pull request before and after asking (`merge_progress`, one GraphQL
  read). Where its base has a queue it asks with `enqueuePullRequest` bound to the validated head,
  never `gh pr merge`, which sets auto-merge there when a check has not finished. Merged: it
  lands, as before. Queued: the entry waits at the front as `merge-queued` and is read again each
  step until GitHub says `MERGED` or it left the queue.
- A pull request out of the queue and still open a minute after it was first read so is ejected:
  `ci-failed` (counted) when GitHub's reason is `failed_checks` or the required check failed on
  the commit the queue built, `merge-failed` (excused) otherwise. A `Co-authored-by:` line in the
  queue's squash is quoted, read from the removal event's `beforeCommit`, which is that squash
  (read on #1621). GitHub logs a merge as a removal too, a second before the pull request reads
  as merged: one whose reason is `merged` is never ejected, and still open five minutes on it
  pauses the lane.
- A read that fails after the request leaves the entry `merge-queued`, never `merging`, so the
  same head is not asked for twice. A pull request found queued at a head the lane did not
  validate pauses the lane. Auto-merge set by someone else changes nothing until the lane asks.
- While queued: GitHub locks the branch, so nothing is pushed and the base is not followed (the
  queue checks what lands); nothing behind it is pushed; the wait is bounded by
  `lane.checkTimeoutMinutes`; `lane-drop` and `lane-enqueue` refuse `MERGE_QUEUED`; a restart
  resumes the wait.
- The lane authors its merges of the base as the branch's own author, the author of its newest
  commit that is not a merge (it still commits them as `botcore-factory <factory@localhost>`),
  with `--author`, so neither `GIT_AUTHOR_*` nor the host's git configuration decides it. A
  branch that already holds a merge an older lane authored is still ejected for it: its cell
  rebuilds the branch. The queue's squash credits every commit author who is
  not the pull request's as a co-author, and `ci-ok` then fails the group: the second trial
  (#1621) saw exactly that. A cell whose own commits are not authored as the account that opens
  the pull request (the lane host's `gh` sign-in) is ejected the same way, as `ci-failed` naming
  the line.
- A pull request that merged at a head other than the one the lane validated lands with
  `headMoved` and `mergedHead`, counted as merged without the check (`merged-without-check`).
- An open pull request whose last removal from a queue says `merged` is in the second before it
  reads as merged, whatever the entry's state: the lane waits for `MERGED` and never asks again.
- Limit, host recovery: `lane-host-set` with `recover` rebuilds every queue ref as `queued`. A
  pull request in GitHub's queue is then validated again and its push refused by the branch lock;
  one the queue already merged is never recorded as landed. Recover only with none queued.
- Limit, a lane killed between its request and the record of it: it asks once more for the same
  head, and only if the queue has let that head go for a reason other than a merge. Queued,
  merged or about to read as merged, the pull request is taken up instead.
- The queue is found in GitHub's answer, never in configuration, so the lane host takes this
  change before the queue is turned on. Not run against a live queue. Not established by any
  trial: what `mergeQueueEntry.headCommit` names (used only when a removal names no commit), and
  what a cell's git identity is on the lane host.

### Cells, plans and the foreman

What a cell may take, which plan it runs on, the foreman's commands and `run-fleet`.

#### Linux foreman calls (#5803), 2026-12-27

The Linux lane host switched its T3 Code default to `session` at 17:30 UTC.
The fleet runbook now shows how a foreman selects its role on each call, including
the first call after a webhook wake. Lane and runner configuration stayed the same.

#### Recovering an attachment after restart (#5089), merged in #5098 on 2026-12-13

The isolated attachment journal binds one existing registration to the trusted launch
environment and the original child thread and run. Local parent receipts supply
`childThreadId` and `childRunId`. Remote receipts supply the pair under `remoteChild`.
A temporary `StateStore` retains the preparation and records intent before any effect.
The current restricted attempt must still match under the store lock. A committed
operation returns its saved outcome on retry. An interrupted effect stays pending.

One environment and child thread belong to only one registration, even after a retry
changes the run. The thread projection's `updatedAt` describes the thread. It cannot
establish observation time, environment or reply order. A real adapter would need to
authenticate the environment, correlate each fresh read, reject delayed replies and
serialize attempt validation with the effect. The store lock alone cannot do this.

The offline tests use synthetic observations and recording effects. This component
assumes trusted local state and cannot detect rollback of the entire store. It has
no production reader, command or launcher integration. Registration (#5059), real
restricted access (#4012) and adoption remain separate.

#### Comparing factory outcomes offline (#5060), 2026-12-13

Script dispatch, native intake and both status views can compare the existing dispatch list
with an independently verified, complete Trillium opening. The injected snapshot supplies
the eligible routes, outcomes, readiness and useful work released. Issue wording and
repository names cannot classify work. Times are UTC Unix milliseconds. The observation
instant is inclusive and expiry is exclusive. The caller must independently establish
the local route, any mandatory head, current assignment coverage and comparison authority.

Read `comparison.order` across routes and `localOrder` for this lane and run. Excluded rows
retain their status. During a fill failure restoration comes first. Other factory ties use
descending work released and then oldest readiness. Stable ties preserve the upstream order,
including product rotation. Nothing advances a cursor. Missing or conflicting evidence
returns unknown. A foreign winner, a mandatory conflict or a different native head cannot
authorize a skip. The #5038 coverage explanation remains separate and hypothetical.

This is an isolated comparison with synthetic inputs. No CLI input, live source, trigger,
registration or change to #5057 or #5059 is enabled. Before adoption, reconcile any
disagreement with the issuer, then recheck the exact winner, authority, coverage, safety
and capacity at admission. A recommendation never supplies a grant.

#### Confirm recovery before publishing capacity (#5090), 2026-12-13

Implementation in [#5097](https://github.com/lushly-dev/afd/pull/5097).

The first isolated restart on 72c05c300 reproduced the gap. With checkpoint
confirmation delayed, both status views offered a seat, registration succeeded
and the hold emitted queue-room. Losing either side of a release record also
allowed premature admission or a duplicate event. After the fixes, all 107
cases passed with `uv run --frozen pytest -q
tests/test_scope_*.py` in the factory plugin. An unrepresented outstanding hold
still occupies the host and a seat and protects the original attachment targets. Recover a committed reply under the lane lock
without asking the suppliers to perform another action.

Keep the committed transition readable for the checkpoint comparison. Charge
the held seat until fresh protection and recovery evidence match the same
private assignment and claim incarnation under lock. Publish the final record
and any full-to-free event together. A lost response must read that record.
The private pin and the finalization ledger are separate from the original
hold so the checkpoint can verify the committed operation before release.
Local recovery must stand on its own. Missing or stale proof keeps the seat
occupied. Keep evidence while any reference or uncertain effect remains.
The trusted state store cannot detect wholesale rollback of all records.
A real supplier must prevent reuse across rollback and keep exclusion through commit.
Production suppliers and activation are outside this work.

#### Completed scopes retain ownership, 2026-12-13 (#5072)

A completed scope can give back execution capacity under the exclusive foreman lease.
The cell still binds the host. Both status views use the same seat count. Only a verified
full-to-available transition emits queue-room. No event or thread status authorizes a resume.

The foreman must reconcile the exact durable receipt, live claim and writer fence after a
lost reply or restart. Keep the branch frozen on any disagreement. Resume needs fresh
same-owner authority and a seat before any writer can reopen. A trusted authority must
cover all writers, pending operations and admission through commit. Only isolated fixtures
provide one. Production binding, adoption and use require separate authorization.

#### Offline selection match evaluator, one reassessment per first match, 2026-12-12

Branch `fleet/5057-offline-selection-match-r26-g1`, for
[#5057](https://github.com/lushly-dev/afd/issues/5057) (sub-issue of
[#1549](https://github.com/lushly-dev/afd/issues/1549)):

- **Evaluator (`selection_match.py`, new and unimported):** while capacity is healthy and older
  signals are delivered, persists one record when the selection first exactly matches the first
  eligible uncovered issue and its head, in either arrival order. It is keyed by selection id and
  immutable scope revision and binds repository, lane, run, issue, action and generation. Inputs
  are persisted before evaluation and every load evaluates again, so a missed change is recovered.
  An older revision never rolls an input back, and one revision with two contents is conflicting.
  A record that loses scope currency closes at once, and is rechecked at delivery, receipt (with
  the store unlocked in flight) and simulated admission, so a key never revives; unhealthy
  capacity only holds it back. An acknowledgment
  never consumes; an ambiguous registration is held, blocking the selection until reconciled; a
  key the registry holds for another trigger is refused, at admission and at reconciliation.
- **Limits:** offline only. No live inputs, runtime wiring, notices, ranking (#5038), capacity
  recovery (#5010) or registration. Nothing in the factory imports it yet. The lock file is not
  broken when its holder dies, delivery is at least once to a receiver that applies each record
  once, and a different selection id always replaces the stored one; stale-lock recovery and
  ordering across ids belong to whoever wires it in.
- **Checks:** `tests/test_selection_match.py` (red first in a test-only commit, then 43 synthetic
  cases: both orders, races, restarts at each persistence and receipt boundary, a lost reply,
  coalescing, each fail-closed reason, expiry at equality, non-revival after coverage ends,
  out-of-order revisions, closures an incomplete coverage report cannot hide, and serialized
  registration racing another trigger).

#### Emit `plan-capacity-restored` once when allowed plan capacity returns, 2026-12-12

Pull request [#5036](https://github.com/lushly-dev/afd/pull/5036), for
[#5010](https://github.com/lushly-dev/afd/issues/5010) (sub-issue of
[#1549](https://github.com/lushly-dev/afd/issues/1549)):

- **Lane loop and persisted episode (`lane.py`, `events.py`, `cells.py`):** `check_plan_capacity`
  (invoked from `step()` after releasing `state.lock`) tracks a confirmed plan-ceiling block in
  `state["lane"]["planCapacity"]` when the lane is not paused, draining, stopping, or holding
  branches (`state["held"]`, alongside issue holds excluded by `dispatchable`, even though
  `canStartCell` itself does not gate on `state["held"]`), has a free seat, passes host
  memory/disk checks, has dispatchable work, and every allowed plan (`cells.providers`) is fresh
  and at or above `plans.ceiling`. Backlog reads happen outside `state.lock` and throttle
  non-transitioning probes to at most once per 60 s. On the first subsequent fresh, eligible
  reading below ceiling, it re-verifies local gates under `state.lock`, disarms, and atomically
  persists one `plan-capacity-restored` event (`reason: "plan-below-ceiling"`, answered by
  `cell-register`), unless an equivalent undelivered eligibility event (`queue-room`, `merged`,
  `queue-empty`, or `plan-capacity-restored`) is already open. First healthy samples stay silent;
  unknown, stale, or partly-stale readings neither arm, clear nor trigger the transition;
  delivered-but-unresolved events do not suppress a new recovery; `cell-register` clears any armed
  episode.
- **Limits:** A notification requests a fresh admission check only; the existing foreman lease,
  live issue/plan checks, and `cell-register` remain authoritative. No staffing, scheduling,
  provider, ceiling, gateway, host, or deployment changes.
- **Checks:** Extended `tests/test_wake.py` (offline red proof on original code, then green across
  ceiling -> stale -> recovery, reload idempotency, second episode, retry retaining `eventId`,
  suppression by undelivered `queue-room`, ineligible conditions, and `cell-register` / foreman
  lease authority).

#### Remote-machine hand-off commands and git-ref transport, 2026-11-30

Pull request [#3528](https://github.com/lushly-dev/afd/pull/3528), for
[#3515](https://github.com/lushly-dev/afd/issues/3515) (sub-issue of
[#1549](https://github.com/lushly-dev/afd/issues/1549)):

- **Commands on both hosts (`handoff.py`):** Added `lane-handoff`, `lane-handoff-status`,
  `lane-handoff-watch` and `lane-handoff-sync` to both `factory` and `factory-cell`
  (`CELL_COMMANDS`). `lane-enqueue`'s `NOT_LANE_HOST` refusal now points callers to `lane-handoff`.
- **Zero-SSH git-ref transport (`handoff_git.py`, `CliGit` and `FixtureGit`):** Remote cells run
  local pre-flight checks (`DIRTY_WORKTREE`, `REVIEW_MISSING`, `BODY_INVALID`,
  `GATE_EDIT_IN_REPAIR`, `PREQUEUE_FAILED`, `TEST_CHANGES_FAILED`, `HEAD_MOVED`) and publish
  commits to `refs/factory/queue/<branch>` plus request payloads (including bounded PR body text
  up to 256 KiB and `afd-review-record.json` up to 64 KiB) to `refs/factory/inbox/<id>` on
  `origin`. `Step.run()` ingests pending inbox entries (`handoff.ingest_inbox`, sorted by
  `requestedAt`, idempotent on delete retry, polled every 6 ticks in the daemon), verifies remote
  reviews through `handoff-review` + `REVIEW_SLOT`, preserves `bodyText` for `Merging.pr_body`,
  and publishes a digest-gated public-safe status snapshot (`refs/factory/handoff/status`,
  omitting `thread`, `foreman`, `plan` and local `worktree` paths, publishing only remote cells'
  open events with host paths and tokens redacted). Remote ejections publish redacted metadata,
  bounded attempt logs and the lane commit to `refs/factory/handoff/ejected/<branch>` and
  `refs/factory/handoff/branches/<branch>` (cleaned on merge and `lane-drop`) so
  `lane-handoff-sync` fetches them into `refs/factory/lane/<branch>` and writes sanitized
  `attempts/` logs locally. `lane-handoff-watch` polls snapshot mode at 5 s with backoff to 15 s
  and avoids taking `state.lock` for already-delivered events.
- **Checks:** Job 13 (`13-hand-off-from-another-machine`) added to `test_scenarios.py`, plus unit
  and real bare-origin `CliGit` round-trip tests in `test_handoff.py`; not yet run across two live
  machines.

#### Cells start on a Claude or Antigravity plan, never Codex, 2026-11-28

Model routing of 2026-11-23 admits Neon on Antigravity plans beside Opus on Claude plans for
unattended cells, and keeps Codex plans for review, but `cells.claudeOnly` could only hold cells
to Claude or admit every provider ([#2371](https://github.com/lushly-dev/afd/issues/2371)). The
`cells.providers` dial (default `claude,antigravity`, from `claude`, `antigravity` and `codex`)
replaces it: `cell-register`, `lane-status` and `plan-list`'s `next` choose among the admitted
providers' plans, and with none `cell-register` refuses `NO_CELL_PLAN`. The cell record and
`cell-register`'s result carry `planProvider`, the provider the foreman starts the cell on. T3 Code's Antigravity
cache lists no weekly window yet (checked on the Windows machine, 2026-11-28), so until it does no Antigravity
plan exists and cells stay on Claude. The unused `fable.ceiling` dial is retired. Checked with
botcore-factory's tests; not yet seen in a fleet run.

#### Who may let a repair edit its gate, 2026-11-24

Merged 2026-11-24 as [#2485](https://github.com/lushly-dev/afd/pull/2485). Recording a gate
exemption or an excused ejection is the live foreman's alone, and the lane now decides a repair's
gate edits with its own code.

- `gate-allow` and `ejection-excuse` need the session that holds the lane's lease now. Any other
  call is refused `FOREMAN_REQUIRED`, which names neither the holder nor a way to take the lane,
  and neither takes the lane. `lane-drop` and `dial-set` keep the owner's call without a session.
- `gate-allow` takes the `head` it covers, which `GATE_EDIT_IN_REPAIR` names: a later commit needs
  a new one. Since [#2611](https://github.com/lushly-dev/afd/issues/2611) it must be a commit the
  branch holds, in the lane's checkout or on origin, and the base does not. A missing, ambiguous,
  unrelated or unreadable one is refused and an earlier allowance stays.
- The cell keeps its latest failing-check ejection (`checkFailed`), so a later conflict or
  unverified review does not end the repair's gate check. A cell ejected before this landed has
  no `checkFailed` and is still read from its last ejection.
- A cell's `lane-status` (`factory-cell`) shows whether a foreman holds the lane and until when,
  not its session.
- `GATE_EDIT_IN_REPAIR` sends the cell to its foreman rather than naming `gate-allow`, and no
  label exempts a repair: the `area:ci` exemption is gone.
- Before validating, the lane checks a repair's gate edits again with its own code and
  `gate_paths`, at the queued head before `main` is merged in, against its own fetch of `main`.
  An ejected head the checkout no longer has counts every gate edit. It holds what it finds
  as `gate-change` for the owner (`measure-approve`), or until the foreman's `gate-allow` and a
  new `lane-enqueue`. Edits it cannot read hold the repair too.
- `gate_paths` now includes the factory plugin's own source.

#### Competing issue claims, 2026-11-24

Merged 2026-11-24 as [#2422](https://github.com/lushly-dev/afd/pull/2422), for the
[formal verification pilot](../formal-verification/STATUS.md). The factory named the latest claim
on an issue where the issue-claim CLI named the earliest live one, and a release took the label
off an issue another branch's live claim still held.

- `cell-register` names the earliest still-standing live claimant and directs the foreman to
  available work. A renewal shows the holder's current lease.
- `issue-check` no longer lists a live claim as stale because a later claim lapsed.
- `lane-drop`, and a `cell-register` whose writes failed, leave `status:in-progress` on an issue
  another branch's live claim holds, so it is not dispatched a second time; a lapsed claim whose
  branch has an open PR counts, as the CLI reads it. The cell's own claim is still released, and
  `lane-drop` posts that release before it changes the label.
- The issue-claim CLI and the
  [triage scenario](scenarios/14b-identify-the-standing-claimant.scenario.yaml) read the same
  [fixture](scenarios/fixtures/claim-histories.json) of fifteen histories, including release by
  either contender and three of the four known differences between the two, in four rows.
- Not changed: the factory does not read back after it claims, so a cell that raced a session
  keeps running after both name the session. The gateway's single writer ends that.

#### The foreman's session is checked where it acts, 2026-11-19

Branch `fleet/lane-builddir-foreman-1641-1633`, for
[#1633](https://github.com/lushly-dev/afd/issues/1633). A wait left open by a session that had
handed over could take its successor's events.

- `lane-wait` checks the foreman's session again in the transaction that marks events delivered,
  and `cell-register`, `dial-set`, `ejection-excuse`, `gate-allow` and `lane-drop` check it in
  their own transaction: a session that lost the lane meanwhile changes nothing.
- `gate-allow` and `lane-drop` take an optional `session`, guarded as `ejection-excuse` is; the
  owner's call names none.
- The check inside the change never takes the lane: a session whose lease was handed over or ran
  out since is refused `FOREMAN_LOST`.

#### Answered events no longer wake a new foreman, 2026-11-19

Run 8 woke the foreman for two events an earlier session had resolved (#1608).
PR #1632 checks that each event is open when `lane-wait` records delivery. The runbook shows
how to record a decision with `event-resolve` and its `note` argument.

### Hosts and toolchains

The lane host, its slots, Node and the other toolchains.

#### Isolated recovery of retained work (#5080), 2026-12-13

A temporary Git repository loses its only unpublished child. The offline test restores the
exact commit from an independent bundle and checks its tree, branch and assignment against
an independently pinned digest and the latest synthetic hold journal. A base clone, a
short-lived upload or another commit with the same tree cannot establish recovery.

Disposable build output can be regenerated. An existing durable copy qualifies only if it
retains the exact reachable history and matching assignment through the hold. Uncommitted
work requiring preservation still blocks adoption. Adoption also needs independently
retained storage and evidence, integration with the committed transition, and exclusion
of conflicting execution and publication. A restore grants no seat or permission to resume.

#### Machine overhead check (#4748) still waits on clean post-#4814 solo drops, 2026-12-12

Checked ghostwheel (`host-0a77e34c`) live on 2026-12-12 for
[#4748](https://github.com/lushly-dev/afd/issues/4748) (whose earlier deferral comments pointed to
[#3457](https://github.com/lushly-dev/afd/issues/3457), closed 2026-12-10; also recorded on #4748):

- **Records (`run-16`–`run-24`):** 35 passed machine-mode `validated` records carry
  `memoryLimitGb: 16.0` (`oomKills: 0`, `peakAnonGb` 0.90–6.60 GB, `peakMemoryGb` 2.29–17.18 GB).
  Only 6 carry `hostMemoryDropGb`, all from 2026-12-09 in `run-16`, `run-18` and `run-19` before
  [#4814](https://github.com/lushly-dev/afd/pull/4814) deployed in `run-21` (`11.19`, `17.38`,
  `6.48`, `1.62`, `18.56` and `24.54` GB; two readings — `6.48` on `#4414` and lightweight `1.62`
  on `#4575` — were confirmed uncontended solo runs, while `17.38` predated the `Runner.Worker`
  filter and `run-17`/`run-20` had 3 more pre-#4814 runs with no drop).
- **Post-#4814 (`run-21`–`run-24`):** 0 of 26 passed machine validations recorded
  `hostMemoryDropGb`, because every run overlapped a second slot (`lane.slots = 2`) or a GitHub
  Actions `Runner.Worker` job on ghostwheel (or had no solo baseline). Ghostwheel's
  `lane.hostMeasurement` (updated `2026-12-11T15:05:58Z`, `validations: 35`) has no
  `hostMemoryDropGb` or `hostMemoryDrops`, so the slot budget remains on the `16.0 + 2.0 = 18.0` GB
  fallback (`availableMemoryGb: 53.2`, `suggestedSlots: 2`).
- **Waiting on:** clean, uncontended post-#4814 full (non-carried) solo machine-mode `validated`
  records carrying `hostMemoryDropGb` (no concurrent slot, base coverage or `Runner.Worker` job)
  to evaluate `MACHINE_OVERHEAD_GB = 2.0` (`capacity.py`), which now acts as both the fallback
  ceiling and `_usable_drop`'s over-limit cutoff.

#### A host drop beside other work no longer pins the machine slot budget, 2026-12-09

Pull request [#4814](https://github.com/lushly-dev/afd/pull/4814), for [#4804](https://github.com/lushly-dev/afd/issues/4804), after #4777:

- **Problem:** #4359's run read an 18.56 GB host drop on a 16 GB machine while Lushly's
  merge-queue finals ran on ghostwheel, and the all-time-high drop pinned the slot at 18 GB:
  `suggestedSlots` 3 → 2, and 1 at about 42 GB free.
- **Contention:** a machine run reads no drop when a GitHub Actions runner job (a
  `Runner.Worker` process, seen in `/proc` on Linux) ran on the host at any sample during it, as
  with the lane's own overlapping validations and coverage; a slot-mode run measures nothing then.
  A drop above the limit plus the 2 GB overhead is not used, nor a carried rerun's.
- **Decay:** the budget is 1.25 × the highest of the latest 10 usable drops
  (`hostMeasurement.hostMemoryDrops`), so a higher solo drop raises it at once and an inflated
  one that passed both tests ages out after 10 usable readings. ghostwheel's stored 18.56 fails
  the over-limit test and drops out on the next passed machine run, but the slot stays at
  limit + 2 GB (`suggestedSlots` 2) until a run with no runner job beside it reads a drop.
- **Live:** merged as f1482854f; takes effect after the foreman fast-forwards ghostwheel's lane
  checkout (`/dev-work/repos/afd`). Checked with `test_capacity.py`, `test_lane_machine.py` and
  `test_real_world.py`; not yet seen live.

#### Machine slots budgeted from the measured host drop, 2026-12-09

Pull request [#4777](https://github.com/lushly-dev/afd/pull/4777), for [#4761](https://github.com/lushly-dev/afd/issues/4761), after #4716 (sub-issue of
[#1549](https://github.com/lushly-dev/afd/issues/1549), for
[#3457](https://github.com/lushly-dev/afd/issues/3457)'s run at 2 slots):

- **Budget:** a machine-mode slot is `min(memory limit + 2 GB, 1.25 × the highest
  hostMemoryDropGb a solo machine run has shown)`, floored at 12 GB as before; until a run has
  read a drop it stays limit + 2 GB. The highest drop is kept in `hostMeasurement` and only
  ratchets up; a raised limit starts it over, and a drop below the machine's own `peakAnonGb` is
  not used. On ghostwheel's 2026-12-09 numbers (drop 11.19, 42.15 GB free, `host.minFreeGb` 12)
  that is 13.99 GB per slot and 2 slots, against 1 at 18 GB.
- **Live:** ghostwheel's stored measurement predates the drop field, so `suggestedSlots` moves
  on the first solo machine run that passes after the lane runs this code, not on the restart
  alone. Checked with `test_capacity.py` and `test_lane_machine.py`; not yet seen live.

#### Windows-only work may run on the workstation, 2026-12-04

The workstation still carries no fleet load ([Host roles](#host-roles-a-dedicated-linux-lane-host-cells-on-linux-agent-runners-2026-11-30)),
but it is the owner's only Windows machine, so by the owner's decision of 2026-12-04 work that
only Windows can run may run there: a reproduction of a failure seen only on a loaded Windows
host ([#3109](https://github.com/lushly-dev/afd/issues/3109)), a Windows `pnpm verify`, or a
Windows-only suite. Cells, lanes and the gateway never run there.

#### Live slot-capacity cap and available-memory slot budgeting, 2026-12-01

Pull request [#3734](https://github.com/lushly-dev/afd/pull/3734), for
[#3595](https://github.com/lushly-dev/afd/issues/3595) and
[#3596](https://github.com/lushly-dev/afd/issues/3596) (sub-issues of
[#1549](https://github.com/lushly-dev/afd/issues/1549), addressing the two follow-ups from
[#3509](https://github.com/lushly-dev/afd/pull/3509)):

- **Live `suggestedSlots` cap (`#3595`):** Added `capacity.effective_slots`,
  `capacity.local_host_ceiling`, `capacity.slots_ceiling` and `StepBase.effective_slots`, capping
  admissions in `Step.start_validations` at `min(lane.slots, suggestedSlots)` (respecting both the
  published host record and any lower dynamically recomputed local `hostMeasurement` on the lane
  host, falling back to local measurement instead of pausing on transient `host_records()` errors,
  and restricting `reserved` slot stealing to slots within the effective cap). Running jobs finish
  cleanly while new admissions wait until active validations drop below the effective cap;
  `start_validations` and `start_coverage` continue sweeping unoccupied slots up to `lane.slots`
  so retired slots' build directories do not leak disk; `lane-status` reports the effective count
  in `slots.total` and includes `slots.configured` when capped below `lane.slots`.
- **Available-memory slot budgeting (`#3596`):** `Step._finish_memory_tracking` now returns both
  `peakMemoryGb` and starting `availableMemoryGb`, attached to `validated` records and stored in
  `lane.hostMeasurement` (keeping the running maximum `peakMemoryGb` and the latest solo start's
  `availableMemoryGb` so capacity recovers naturally when resident load drops).
  `capacity.suggest_slots` and `capacity.local_measurement` budget memory slots from
  `min(memory_gb, available_memory_gb) - host.minFreeGb` rather than total physical RAM, and
  `Step.start_validations` waits before opening an additional concurrent local slot when live free
  memory is below `host.minFreeGb + max(12 GiB, peakMemoryGb)` (without blocking slot 1 or
  remote `validate_in = "machine"` slots). Covered by unit and fixture-world tests in
  `test_capacity.py`.

#### Host roles: a dedicated Linux lane host, cells on Linux agent runners, 2026-11-30

The owner's decisions of 2026-11-30, made while the always-on Mac's lane drained its last
branches (#1597, #1745, #1747). The lane had moved from the workstation to the always-on Mac on 2026-11-28, after
console events and load kept ending it on Windows; these decisions move it again:

- **One dedicated Linux lane host takes both lanes**, AFD's and Lushly's script lane, arriving
  2026-12-01 (16 cores / 32 threads, 64 GB, a separate 4 TB build drive). The two lanes share
  the host validation lock there as they did on the always-on Mac. If `waitingOnHostLock`
  becomes the bottleneck, the first answer is a lock per lane (a separate
  `LUSHLY_FACTORY_HOST_LOCK_DIR` for each lane's process), each capped by its own systemd
  slice; a second lane host is bought only on a week of measured contention.
- **Cells run on Linux agent runners**, not on the lane host: a main runner (10 cores / 20
  threads, 62 GB) and two smaller ones for overflow. The foreman stays on the lane host, where
  the lane's state lives, starts cells on the runners with `t3_thread_launch` worktrees, and
  the cells enqueue with `lane-handoff`. The first such cell is Phase 3's
  [live cross-machine proof](#phase-3-cells-on-other-machines); `run-fleet` changes once it lands.
- **The workstation and the laptop carry no fleet load.** The workstation is the owner's
  main machine and the laptop travels (Windows-only work is the
  [exception](#windows-only-work-may-run-on-the-workstation-2026-12-04)). The always-on Mac's lane drains to the workstation's
  host record (`lane-host-set` with `drain`), which only records the host: nobody starts the
  lane there. One more `lane-host-set` moves it on to the Linux lane host once that host
  has its runbook notes and readiness record. Lushly's lane moves from the always-on Mac
  straight to the Linux lane host.
- **The always-on Mac leaves lane and coding work** for administrative agents and the
  owner's local Umbel. Its CPU is far weaker than the new hosts', so run times and the rates
  of load-sensitive failures measured on it overstate what the Linux lane host will show;
  that host's first week of `lane-report` numbers is the new baseline.

What the drain found on the always-on Mac, for the Linux lane host's setup:

- **#3478:** corepack's user-wide default `pnpm` there was 10.32.1, which ignores the
  offline consumer test's registry setting. The lane ran with its own `COREPACK_HOME`
  defaulting to the repository's `pnpm` 12.22.0, and the test then passed.
- **#3605:** since #3557 the plugin imports `httpx`, which only its extras install, so a
  plain `uv sync` leaves `factory` unable to load, in the primary checkout and in every cell
  worktree. Each plugin environment is synced with `--extra gateway` until #3605 is fixed.
- **#3645:** the factory's GitHub writes and branch pushes now go through the factory gateway
  and fail closed with `GATEWAY_UNAVAILABLE`, and a host's readiness needs the gateway. Each
  host needs its route's token before it can serve: `lane` and `foreman` on the lane host,
  `cell` on each agent runner. A foreman shell with no gateway route cannot even read
  `lane-status`.
- **#3521:** the Loam host's oversized-body test failed about one run in two under load,
  excused on every branch it ejected; #3547 fixed it on 2026-11-30.
- **#3608:** `lane-handoff` pushes `refs/factory/inbox/*` from the agent runner, and the lane
  host pushes `refs/factory/handoff/*` and deletes queue and inbox refs, straight to `origin`.
  A cell runs on a read-only GitHub token, so its inbox push fails: the first live hand-off
  waits on #3608. Each runner also needs the cells' `read-only.token`
  ([factory gateway runbook](../../../operations/factory-gateway.md#cells-read-only-token-and-hooks)).

#### Host validation capacity measurement and `suggestedSlots`, 2026-11-30

Pull request [#3509](https://github.com/lushly-dev/afd/pull/3509), for
[#3485](https://github.com/lushly-dev/afd/issues/3485) (sub-issue of
[#1549](https://github.com/lushly-dev/afd/issues/1549), unblocking
[#3457](https://github.com/lushly-dev/afd/issues/3457)):

- **Solo validation memory tracking:** `Step.start_validation` and `Step.poll_validations` sample
  host free memory (`baselineFreeMemoryGb` and `minFreeMemoryGb`) before spawning the validation
  job and while polling, flagging overlapping validations and active base coverage runs
  (`lane.coverage`) as `validationConcurrent` so multi-slot or coverage runs never skew solo
  readings, popping the internal tracking keys when validation finishes, and attaching optional
  `peakMemoryGb` to `validated` records.
- **Slot sizing and publishing (`capacity.py`):** On each passed solo validation, the lane folds
  the peak into `lane.hostMeasurement` and computes `suggestedSlots` from logical cores
  (fixed `4`-cores-per-slot floor; CPU usage is not measured directly yet), total memory minus
  `host.minFreeGb` (baseline non-validation host usage is not subtracted yet; deferred to Phase 2
  measurement), and `max(12 GiB, peakMemoryGb)` (capped at `8`). It republishes
  `refs/factory/hosts/<id>` (`measured: true`) whenever the published record is unmeasured or
  carries a different `suggestedSlots`, logs when `lane.slots` exceeds a lowered `suggestedSlots`,
  and logs publish failures or missing host records without pausing the lane. `lane-host-probe`
  applies saved local `hostMeasurement` on the next probe. Checked with `test_capacity.py`
  against the fixture world; not yet seen on a live workstation run.

#### Shared host validation lock checked across both lanes (Phase C), 2026-11-26

Pull request [#2697](https://github.com/lushly-dev/afd/pull/2697), for
[#1309](https://github.com/lushly-dev/afd/issues/1309), after Phase B landed in Lushly
(lushly-dev/lushly#2956). Covers the `#1309` remainder in the Phase A entry below, short of a full AFD lane run on the always-on Mac:

- **Both directions, one machine:** on the laptop, AFD's `ValidationLock` and Lushly's
  `createHostValidationLock` ran as separate processes over one `LUSHLY_FACTORY_HOST_LOCK_DIR`.
  Lushly's `acquire` waited behind AFD's hold (blocker `botcore-factory`) and took the lock
  4.1 s later, as AFD released; AFD's `try_acquire` waited behind Lushly's (blocker
  `lushly-merge-lane`) and took it 4.3 s later. The file ended with no owner and no waiters.
- **On the always-on Mac, against the live lane:** with Lushly's lane holding the real lock for
  `pnpm validate:coverage`, AFD's code (Python 3.12, `check_available` with no waiter
  registered) named that hold, its PID and `acquiredAt` as its blocker, so the two languages
  agree on process identity there.
- **On the always-on Mac, the other way (later that day, after #2697 merged):** while Lushly's lane was between validations,
  AFD's code took the real lock for a probe hold, and Lushly's `tryAcquire`, from a separate
  process, named that hold (`botcore-factory`, `lushly-dev/afd`, its PID) as its blocker. The
  probe then withdrew Lushly's waiter and released AFD's hold, and the file ended with no owner
  and no waiters. A full AFD lane run beside Lushly's on the always-on Mac has not been
  made.
- Replaced `run-fleet`'s manual always-on Mac host note (start AFD's lane only while Lushly's is
  idle) with how the shared lock shows: the lanes now wait for each other (`waitingOnHostLock`).

#### Shared host validation lock (Phase A: AFD), 2026-11-22

Branch `t3/host-validation-lock-1309`, for
[#1309](https://github.com/lushly-dev/afd/issues/1309) (after the owner approved both open
decisions on 2026-11-22: auto-clearing dead holds once both lane PID and job PIDs exit, and
keeping Lushly's non-lane `pnpm validate:final` runs on `final-validation-lock.mjs` alone):

- Added `botcore_factory.validation_lock.ValidationLock` over `~/.cache/lushly-factory/`
  (`validation-lock.json` schema `version: 1` + short-lived `validation-lock.mutex` with nonce
  release and rename-aside stale breaking; override `LUSHLY_FACTORY_HOST_LOCK_DIR`), plus an
  in-memory `FixtureValidationLock` (`hostLock` fixture key) so tests never touch the home cache.
- Updated `real_system._darwin_start_time` to run `ps` under `TZ=UTC LC_ALL=C` and parse with
  `calendar.timegm` so Python and Node agree on integer UTC Unix epoch seconds (`startedAtEpoch`).
- Wired the host validation lock into `Step.start_validations()` (pre-checking before
  `review_verified` and `release_slot`), `Step.start_validation()`, `Coverage.start_coverage()`
  (with rollback on pre-`start_job` ejections/`LaneTrouble` and `set_job` for child PIDs),
  `poll_validations()`, `poll_coverage()`, `requeue()`, `eject()`, `cells.drop()` (using the lane
  daemon's PID, never the CLI PID), `lane_pause()`, and end-of-step `reconcile`/`withdraw_waiter`.
- Extended `lane_stop`, `_end_run(kill=True)`, `resume()`, `run_loop` `busy`, and `stopRequested`
  gating to include `lane.coverage`; exposed deterministic `waitingOnHostLock` and `hostLock` in
  `lane_status`.
- Remaining for `#1309`: Phase B in `lushly-dev/lushly` (`scripts/host-validation-lock.mjs` wired
  into `merge-lane-worker.mjs:final()` and `merge-lane-operations.mjs:coverage()`), then Phase C
  live two-lane check on the always-on Mac and removal of the manual host note in `runbook.md`.

#### Shared host validation lock approach proposed for #1309, 2026-11-22

Posted and independently reviewed the cross-repository approach on
[#1309](https://github.com/lushly-dev/afd/issues/1309): keep each lane's own daemon `lane.lock`,
coordinate heavy validations and coverage runs through one shared `~/.cache/lushly-factory/`
validation lock (`validation-lock.json` + short-lived `validation-lock.mutex`, override
`LUSHLY_FACTORY_HOST_LOCK_DIR`) using UTC epoch seconds (`startedAtEpoch`) for cross-language
liveness and a FIFO `waiters` queue to prevent starvation. Implementation spans `lushly-dev/afd`
and `lushly-dev/lushly` and awaits owner decisions on stale-hold recovery and non-lane local runs.

### Reviews and commit credit

Review evidence, `prepare-pr`'s lane mode and who a merge credits.

### Fleet runs

What a run of the fleet found, with its numbers.

#### Phase 2's measured run at two slots on the Linux lane host, 2026-12-10

[#3457](https://github.com/lushly-dev/afd/issues/3457) (sub-issue of
[#1549](https://github.com/lushly-dev/afd/issues/1549)), on the Linux lane host (`host-0a77e34c`),
validating in a Loam OS machine (`validate_in = "machine"`, machine memory limit 16 GB), measured
against [Phase 1's run](#phase-1s-measured-run-on-the-linux-lane-host-the-baseline-for-phase-2-2026-12-04).
Four cells, #4414, #4359, #4575 and #2881, ran with Opus 5.5 `medium`. The plan assigned
`antigravity:gemini-weekly`; they started on Claude Code, per
[#4012](https://github.com/lushly-dev/afd/issues/4012).

- **Setup:** the lane restarted onto [#4777](https://github.com/lushly-dev/afd/pull/4777), the fix
  for [#4761](https://github.com/lushly-dev/afd/issues/4761) (`57f30f4bc`, machine slots budgeted
  from the measured host drop), at 2026-12-09T14:48:16Z. The
  first validation on that code ran alone at one slot: #4414, 130.1 minutes, host drop 6.48 GB,
  peakAnon 6.25 GB, no OOM kills, giving `suggestedSlots` 3. `lane.slots` was set to 2 at about
  17:02Z, the hub's instruction, not 3. `cells.max` went from 3 to 4 at 17:04Z for this run only,
  approved by the Orchestrator. `host.minFreeGb` stayed 12.
- **Window:** 2026-12-09T14:48:16Z (run-18 starts) to 2026-12-10T22:04:17Z (the last merge), at two
  slots from about 17:02Z on 12-09. Later restarts moved the lane onto
  [#4794](https://github.com/lushly-dev/afd/pull/4794), the fix for #4789 (run-19),
  [#4793](https://github.com/lushly-dev/afd/pull/4793) (run-20) and
  [#4814](https://github.com/lushly-dev/afd/pull/4814) (`f1482854f`, run-21 and run-22). The gaps
  were the planned restarts onto those fixes (about 18:04Z–18:22Z, 20:52Z and 21:56Z on 12-09), a
  pause from 22:18Z to 22:21Z on 12-09 for the gateway deploy (finding 3), and the host's reboot on
  12-10 (finding 8).
- **Merged, none dropped:**

  | Issue | PR | Run | First passing validation | Merged | Validated → merged | Merge queue |
  | --- | --- | --- | --- | --- | --- | --- |
  | #4359 | [#4821](https://github.com/lushly-dev/afd/pull/4821) | run-21 | 12-09 18:03Z | 12-10 00:03Z | 5.99 h | 12.1 min |
  | #4575 | [#4831](https://github.com/lushly-dev/afd/pull/4831) | run-21 | 12-09 17:00Z | 12-10 01:13Z | 8.22 h | 63.4 min |
  | #2881 | [#4835](https://github.com/lushly-dev/afd/pull/4835) | run-21 | 12-09 21:02Z | 12-10 01:42Z | 4.66 h | 18.7 min |
  | #4414 | [#4881](https://github.com/lushly-dev/afd/pull/4881) | run-22 | 12-09 16:58Z | 12-10 22:04Z | 29.10 h | 63.7 min |

- **`lane-report`, run-18 to run-22 combined:**

  | Measure | Value |
  | --- | --- |
  | hours | 30.80 |
  | merged | 4 |
  | mergedPerHour | 0.13 |
  | validationsPerMerge | 5.0 (20 validations, all passed) |
  | productiveShare | 0.26 (422.1 of 1625.7 validated minutes) |
  | staleRuns | 0 |
  | reruns (main moved) | 12 |
  | baseAdvances | 5, 3 at the rerun limit |
  | flakyValidations | 1 (loam-web `test:production`, passed on retry) |
  | flakyRerunsPerMerge | 0.25 |
  | ejections | 5 |
  | excusedEjections | 4 |
  | foreman.wakes | 11 |
  | foreman.wakesPerMerge | 2.75 |
  | byRoute | Opus 5.5 `medium` 4 |

  productiveShare is `report.py`'s: the validated minutes of the attempt that merged. The one
  counted ejection is #4414's MSVC error (finding 6). Run-21's own report gives #4575 and #2881 a
  null plan and route, because their cells were registered in earlier runs.
- **Per run:** run-18 3.26 hours and 0 merges, run-19 2.49 and 0, run-20 1.05 and 0, run-21 21.20
  and 3 (0.14 per hour, 4.33 validations per merge, productiveShare 0.07), run-22 2.80 and 1.
  Run-21's hours run to its `run-stopped` record at 19:07:57Z on 12-10, about 20 minutes after the
  power cut (finding 8), so they include time with no lane running.
- **Compared with Phase 1** ([#3279](https://github.com/lushly-dev/afd/issues/3279), one slot,
  run-6 to run-8):

  | Measure | Phase 1 | Phase 2 |
  | --- | --- | --- |
  | hours | 19.66 | 30.80 |
  | merged | 3 | 4 |
  | mergedPerHour | 0.15 | 0.13 |
  | validationsPerMerge | 7.33 | 5.0 |
  | productiveShare | 0.36 | 0.26 |
  | reruns | 10 | 12 |
  | baseAdvances | 5 | 5 |
  | ejections / excused | 12 / 9 | 5 / 4 |
  | foreman.wakesPerMerge | 4.67 | 2.75 |

  Two slots did not raise throughput. No lane validation failed: all 20 passed. The findings say
  why.
- **Requests per merge:** not measured. As in Phase 1, reads are not attributed per actor.
- **`lane.slots`:** stays 2. `suggestedSlots` went from 3 to 2 on #4359's 18.56 GB drop, before
  #4814, and stayed 2 under it (finding 7).

Findings:

1. **Head-of-line blocking.** `advance_front` (`lane_merge.py`) merges only the front of the queue,
   and the revalidation after `main` moves (`follow_base`) also happens only at the front. A branch
   validated in the second slot waits behind a front that is still validating, then pays its own
   rerun serially. Validated → merged took 8.22 hours for #4575, 5.99 for #4359 and 4.66 for
   #2881. Validations overlapped for about 89 minutes across the whole run. At about 20:54Z on
   12-09 the hub moved #4414 to the back (`lane-drop`, then register and enqueue again), because
   `lane-prioritize` refuses an entry that is under way. Tracked in
   [#4817](https://github.com/lushly-dev/afd/issues/4817).
2. **Main's churn forces reruns.** 12 reruns came from `main` moving. #4414 was validated 11 times
   (1404.9 minutes) for one merge, with 7 reruns, among them changes to `botcore.toml` (#4793, a
   shared path), the lane's own fixes to its plugin (#4814),
   `.github/workflows/loam-plugins.yml` (`35e5f3a5f`, the fix for #4870, and
   [#4837](https://github.com/lushly-dev/afd/pull/4837)) and
   `architecture.json` (#4869). A change to `architecture.json` voided the verify carry entirely
   ("nothing carried from …: architecture.json moved"); one cost #4414 a second full pass of 138.1
   minutes. Carried reruns that survived took 3 to 46 minutes. Tracked in
   [#4789](https://github.com/lushly-dev/afd/issues/4789) (merged as
   [#4794](https://github.com/lushly-dev/afd/pull/4794)) and
   [#4880](https://github.com/lushly-dev/afd/issues/4880), whose scope-aware carry merged as
   [#4887](https://github.com/lushly-dev/afd/pull/4887) at 2026-12-10T22:04:11Z
   ([its section](#verify-carry-keeps-unreached-suites-when-architecturejson-changes-outside-lanes-2026-12-10)).
3. **Lane and gateway skew.** Lane `f1482854f` reads `foreignCloses` and `closesTruncated` from the
   gateway's `pr-status` ([#4771](https://github.com/lushly-dev/afd/pull/4771)). The deployed
   gateway lacked them, so the lane failed closed and ejected #4359 as body-invalid ("more than 20
   linked closing references") with one real reference. The lane paused at 22:18Z, Hardware IT
   deployed the gateway at `339db7173` (22:19:54Z), and the lane resumed at 22:21Z.
4. **A stale pull request blocks the push.** #4414's first pull request,
   [#4795](https://github.com/lushly-dev/afd/pull/4795), stayed open at the old head, and the
   lane's later push was refused `NOT_FAST_FORWARD` (`ev-71`). The hub closed #4795 (and later
   [#4867](https://github.com/lushly-dev/afd/pull/4867)); the gateway's abandoned-pull-request path
   then let the lane replace the tip. Filed as [#4864](https://github.com/lushly-dev/afd/issues/4864)
   under #1549. #4414 merged as #4881, but its commit on `main` (`d87cab838`) keeps the subject
   ending "(#4795)".
5. **A CI flake: the Mail engine timeout.** Loam plugins' "Mail engine (fmt, clippy, test)" job ran
   34 to 39.5 minutes against `timeout-minutes: 40`, and timed out on #4867 (run 48545650162) and
   other branches. Filed as [#4870](https://github.com/lushly-dev/afd/issues/4870); the ejection was
   excused, and the limit was raised to 60 minutes in `35e5f3a5f`.
6. **An MSVC-only compile error.** #4414's first pull request failed the `windows-msvc-dev` C++ job
   with C2666, an ambiguous nlohmann json `operator==` in `packages/cpp/tests/vector_harness.hpp`.
   Validation in the Linux machine cannot see MSVC. This is the run's only counted ejection.
7. **Memory and slots.** Host drops recorded: 6.48 GB (#4414 alone), 1.62 (#4575), 18.56 (#4359)
   and 24.54 (#4414, host-wide, with other machines active). #4804, landed as #4814 (`f1482854f`),
   records no drop while a GitHub runner job runs on the host, discards drops more than 2 GB above
   the limit, and budgets 1.25 × the largest of the latest 10 usable drops ([its
   section](#a-host-drop-beside-other-work-no-longer-pins-the-machine-slot-budget-2026-12-09)).
8. **The host rebooted.** The host lost power at about 18:47Z on 2026-12-10 (reboot at 18:47:39Z).
   `afd-lane` started before the network was up and stayed failed (`Restart=no`) until it was
   started again at 19:17Z as run-22. At about 19:31Z Hardware IT added the drop-in
   `/etc/systemd/system/afd-lane.service.d/restart.conf` (`Restart=on-failure`, `RestartSec=30`,
   `RestartPreventExitStatus=SIGKILL`, at most 5 starts in 15 minutes).
9. **Foreman tooling.** Background watchers die after 2 hours and when the T3 server restarts, and
   the reboot wiped the session's scratchpad. The foreman's lease lapsed once (`FOREMAN_REQUIRED`
   on an `ejection-excuse`).

#### Phase 1's measured run on the Linux lane host, the baseline for Phase 2, 2026-12-04

[#3279](https://github.com/lushly-dev/afd/issues/3279) (sub-issue of
[#1549](https://github.com/lushly-dev/afd/issues/1549)), on the Linux lane host
(`host-0a77e34c`), at `lane.slots` 1. Three cells, #551, #921 and #1085, ran on
`claudeAgent:seven_day` with Opus 5.5 `medium`. Phase 2's run at two slots
([#3457](https://github.com/lushly-dev/afd/issues/3457)) is measured against these numbers. The
[results comment](https://github.com/lushly-dev/afd/issues/3279#issuecomment-7415640076) on #3279
holds the full record. The same run was the factory gateway's G1 exit run for AFD
([Factory Gateway status](../factory-gateway/STATUS.md), 2026-12-04).

- **Window:** 2026-12-03T19:28:41Z (run-6 starts) to 2026-12-04T15:08:42Z (the last measured
  merge). The runId is `run-6`, followed by `run-7` and `run-8` after two lane restarts. The
  restart gaps were 08:46:10Z–09:08:00Z (run-6 to run-7) and 11:29:15Z–11:29:27Z (run-7 to run-8).
- **Merged, none dropped:** #551 as PR [#4036](https://github.com/lushly-dev/afd/pull/4036)
  (run-6), #1085 as PR [#4056](https://github.com/lushly-dev/afd/pull/4056) (run-7) and #921 as PR
  [#4026](https://github.com/lushly-dev/afd/pull/4026) (run-8).
- **`lane-report`, run-6 to run-8 combined:**

  | Measure | Value |
  | --- | --- |
  | hours | 19.66 |
  | merged | 3 |
  | mergedPerHour | 0.15 |
  | validationsPerMerge | 7.33 (22 validations) |
  | productiveShare | 0.36 (297.9 of 823.8 validated minutes) |
  | staleRuns | 1 |
  | reruns | 10 |
  | baseAdvances | 5, all at the rerun limit |
  | flakyValidations | 2 |
  | flakyRerunsPerMerge | 0.67 |
  | ejections | 12 |
  | excusedEjections | 9 |
  | foreman.wakes | 14 |
  | foreman.wakesPerMerge | 4.67 |
  | byPlan | `claudeAgent:seven_day` 3 |
  | byRoute | Opus 5.5 `medium` 3 |

  The counts are the sums of the three runs' reports. The per-merge figures are recomputed from
  the sums, and productiveShare from `records.jsonl` over the three runs. Run-7's own report gives
  #4056 a null plan and route, because its cell was registered in run-6.
- **Per run:** run-6 13.63 hours and 1 merge, run-7 2.35 hours and 1 merge, run-8 3.68 hours and 1
  merge. Hours are each run's lane-hours. Run-6's run to its lane end at 09:06:45Z, after the
  08:46:10Z stop, and run-8's to the report, a minute or two past the last merge. Together they
  cover the whole window, less about 1.5 minutes between runs (09:06:45Z–09:08:00Z and
  11:29:15Z–11:29:27Z). They include the non-measured session branches the lane also carried, and
  the waits below.
- **Requests per merge:** not given. Direct reads were not attributed per actor: every session on
  the host draws on the owner's token, and the owner's REST quota ran out from about 09:40Z to
  10:11:56Z, from a source not identified.
- **Experience review ([#3278](https://github.com/lushly-dev/afd/issues/3278)):** run-6's digest,
  `runs/run-6/experiences.html`, showed PR #4036 (`fleet/551-site-live-versions`, a `site/` pull
  request) with 4 before-and-after pairs (the design and index pages at desktop and phone widths)
  and 0 held. No accept or reject was recorded, because the pull request had already merged. Run-7's
  digest had no UI pull request, and run-8 wrote none.

Host conditions. The waits inflate the hours:

- **CPU:** uncapped, boosting to 5.7 GHz, from 19:28Z to 19:43Z. It reached 94 °C with the fans
  flat out. From 19:43Z, the host's quiet-mode service capped it at 5.0 GHz with EPP
  `balance_performance`, about 5% more multi-core throughput than the earlier 4.5 GHz cap.
  Validation timings from the first window are not comparable with the rest.
- **Lushly:** its merge-queue finals share the host in `lushly-ci.slice` and take the same host
  validation lock. AFD's lane waited on it (`waitingOnHostLock`) behind Lushly's coverage job,
  which had held the lock since 18:07:43Z, until about 21:19Z, and again from 23:44:55Z and
  05:51:21Z. Exact totals were not recorded.
- **Reboot:** the onboard network card dropped off the PCIe bus at about 05:40 PST on 2026-12-03.
  After a BIOS fix that turned PCIe ASPM off, the host rebooted at 10:06 PST (18:06Z). The card has
  been stable since.
- **Waits:** #551 waited about 2 hours 16 minutes to queue, from about 19:45Z to 22:01:01Z. The
  cell token was missing on the host at first. Then the cells' read-only token lacked the Variables
  permission ([#4006](https://github.com/lushly-dev/afd/issues/4006)), which also held #1085 from
  about 21:25Z. #1085's first attempt was ejected at 21:10:21Z because the host lacked Loam's
  desktop libraries and Playwright's Firefox
  ([#4015](https://github.com/lushly-dev/afd/issues/4015)). That ejection was excused, and the
  host was provisioned at about 21:20Z.
- **Foreman:** it ran from an interactive session, with the lane event wake task rebound to that
  session ([#4004](https://github.com/lushly-dev/afd/issues/4004)). Two other sessions took the
  lane, each leaving the foreman `FOREMAN_STALE`. The first, at 04:34:16Z, left no foreman able to
  act until 04:42:20Z. The second, at 08:05:44Z, was a quota burn-down session that started a
  non-measured cell (#3995). No foreman could act from 08:05:44Z to 11:23:48Z.
- **Restarts:** the Loam OS session made both lane restarts. It was moving validation onto Loam OS
  machines ([#4063](https://github.com/lushly-dev/afd/pull/4063)). It also moved the primary
  checkout: forward to `9d7ae8e27` at 09:07Z, and back to `a53ae9238` at 11:29Z. It stopped touching
  the lane until the run ended.
- **Checkout moves by other sessions:** the primary checkout also moved to `c84af1775` at 04:34:14Z
  and to `a53ae9238` at 08:05:16Z, both while another session took the lane. At 14:49:40Z a session
  not identified pulled it to `0dbd4bb61`, whose `botcore.toml` sets `validate_in = "machine"`.
  Run-8 kept the config it started with on `a53ae9238` and validated on the host to the end, but
  any lane restart now loads machine validation.

Defects filed during the run, under #1549: #4006, #4009, #4015, #4021, #4027, #4034, #4035, #4104,
#4115 and #4121. The results comment on #3279 lists all but #4009 and #4021, the lane's
two `PATH` findings.

### Every other area

Anything the areas above do not cover.

#### Test Effectiveness follow-ups, 2026-12-13

The [archived plan](../../complete/test-effectiveness/STATUS.md) handed its remaining work to
[#1549](https://github.com/lushly-dev/afd/issues/1549). The blind re-read of the rebuilt record ([#4933](https://github.com/lushly-dev/afd/issues/4933))
is still deferred. The complexity review ([#4953](https://github.com/lushly-dev/afd/issues/4953)) is due 2026-12-23.
[#4961](https://github.com/lushly-dev/afd/issues/4961) tracks the decision on obsolete workflow paths after archival.

## Changes to 2026-11-18, every area

Newest first, as they were written. No new section goes here.

### Cells start only on a Claude plan, 2026-11-18

AFD's model routing of 2026-11-17 puts every cell on Opus 5.5 `medium` and spends the ChatGPT
allowance on review, but the lane chose among every plan, so a roomier ChatGPT plan won and the
fleet could not start cells ([#1498](https://github.com/lushly-dev/afd/issues/1498)). The
`cells.claudeOnly` dial, on by default, limits `cell-register`, `lane-status` and `plan-list`'s
`next` to Claude's plans. With none signed in, `cell-register` refuses `NO_CLAUDE_PLAN`,
`lane-status` gives `canStartCell: false` with that reason, and `plan-list` lists the plans with
`next: null`. An empty plan list is `PLANS_UNREADABLE` from every reader. Claude's
`seven_day_fable` window is no longer read as a plan, since only Fable draws on it. The scenario
fixtures' two plans are now both Claude's, one per Mac. Not yet seen in a fleet run.
(Superseded 2026-11-28 by [cells on Claude or Antigravity plans](#cells-start-on-a-claude-or-antigravity-plan-never-codex-2026-11-28).)

### Squash merges credit no co-author, 2026-11-18

[#1515](https://github.com/lushly-dev/afd/issues/1515): about half of the recent squashes on `main`
carried a `Co-authored-by:` line, many for `botcore-factory`, the identity a cell's base merges are
committed under. GitHub's default squash message adds one for every commit author whose address
isn't the merging account's. Every squash the plugin makes now passes the branch's own messages as
the body: the lane's `gh pr merge`, and the gateway's merge and pinned auto-merge. Merge commits and
`Co-authored-by:` lines are left out, and each commit keeps its `Assisted-by:` trailer
(`botcore_factory/squash.py`). Fixed by hand, since it changes how the lane merges. It hasn't been
seen in a fleet run yet. A session's own merges follow `prepare-pr` step 9 (#1517).

### A cell can take a package of related issues, 2026-11-18

`cell-register` takes more than one issue when the foreman names the package: up to
`cells.issuesMax` dispatchable issues, with `related_because` saying what they share. The cell and
its `cell-registered` record keep that reason as `relatedBecause`, and `lane-status` shows it. A
claim write that fails partway now puts back the claims it wrote. Before this, any second issue
was refused as unrelated whatever the dial said, because `issue-check` never computes `related`;
it still does not, and suggesting packages from it is later work (lushly-dev/afd#1431).

### The `.nvmrc` Node at `lane-start`, nvm-windows, and `node-missing` ejections, 2026-11-17

The three gaps [#1351](https://github.com/lushly-dev/afd/pull/1351) left on purpose, closed by
[#1352](https://github.com/lushly-dev/afd/issues/1352)'s owner decisions, in
[#1502](https://github.com/lushly-dev/afd/pull/1502). Not yet seen in a fleet run.

- **`lane-start` checks the Node validation uses.** `TOOLCHAIN_MISMATCH` read `engines.node` and
  `pnpm` from the host's default `PATH`. It now resolves the `.nvmrc` Node as validation does and
  reads both with that Node's bin directory first on `PATH`, so `pnpm` is the one beside that Node
  when there is one, else the host's. `lane-host-probe` names a missing `.nvmrc` Node in `missing`.
- **nvm-windows is searched** (`NVM_HOME`, the directory `NVM_SYMLINK` points into, and
  `%APPDATA%\nvm`, each version in `v<version>\`), after the fnm and nvm roots.
- **A branch's own `.nvmrc` bump ejects only that branch.** When the merged slot's `.nvmrc` names a
  Node the host lacks (or an alias) and the branch changed `.nvmrc` against the base, it is ejected
  as `node-missing` (counted; its detail starts `NODE_MISSING`: keep the base's `.nvmrc`, or have the
  owner install that Node on the lane host). The base's own `.nvmrc` missing its Node still pauses
  the lane, as do coverage runs. The run-fleet runbook says how the foreman answers it.
- **A branch that deletes `.nvmrc` is ejected too** ([#1505](https://github.com/lushly-dev/afd/issues/1505),
  on `lush/fleet-1505-nvmrc-deleted-node-missing`). Without `.nvmrc` its slot validated on the
  host's default Node; when `.nvmrc` is among its changes against the base and the slot has none,
  it is ejected as `node-missing`, its detail saying the repository pins its Node there. A
  branch that leaves `.nvmrc` blank is ejected the same way and told to pin a version number.

### Ejections that count, gate files past the rerun limit, plan pacing and kept validations, 2026-11-17

Four owner-approved fixes from the second fleet (run-4), fixed by hand since they change the lane
that would merge them, in [#1470](https://github.com/lushly-dev/afd/pull/1470). None is yet seen
in a fleet run.

- **Only a branch's own failures count toward `cells.maxEjections`.** #499 and #503 were released at
  the limit after ejections their own changes did not cause (#503: three `conflict`s, two in
  provenance records alone; #499: `final-failed`, `conflict`, `ci-failed`). A `conflict` and the
  push, PR and merge plumbing (`push-failed`, `pr-failed`, `merge-failed`) now eject without
  counting (the record's `counted` is false, with its `excuse`). The foreman's new `ejection-excuse
  {branch, reason}` stops the latest ejection counting when a diagnosis finds a known flake (such as
  #1408), records `ejection-excused`, and answers an open `ejection-limit` once under it.
  `lane-status` shows `excused` and `countedEjections`; `lane-report` counts `ejections` and
  `excusedEjections`. Records `SCHEMA` is 3.
- **Gate files past the rerun limit.** #1391's guard refused to let the PR's `ci-ok` stand in when
  main's move touched any `gate_paths`. Past `lane.maxBaseReruns`, it now refuses only main's
  changes to the adapter's new `revalidate_paths` (AFD: `pnpm-lock.yaml`, `pnpm-workspace.yaml`,
  `package.json`, `.npmrc`, `.nvmrc`, `Cargo.lock`, `uv.lock`, `rust-toolchain.toml`, `.cargo/`),
  since `ci-ok` runs on the merge ref with main's own workflows and gates. A lockfile change on
  main, which the guard let through before as a `shared_paths` entry that is no gate path, now
  validates again too. The watch on `main_checks` after the merge is unchanged.
- **Plan pacing (the owner's rule).** The lane assigned the plan with the most room (elapsed minus
  used). It now assigns the highest pace: room below `plans.ceiling` over the days to the plan's
  reset (a plan without `resetsAt` reads it from its share elapsed of a seven-day window), so every
  plan tracks to its ceiling around its own reset. `plan-list` shows `left` (room below the
  ceiling), `pace`, `daysToReset` and `next`; `lane-status`'s `plan` carries its `pace`. The ceiling
  and its refusals stand.
- **[#1452](https://github.com/lushly-dev/afd/issues/1452): a finished validation is kept when its
  slot goes to the front.** #503's passed validation was discarded (`rerun`, `slot-needed`) so #506
  could validate. The validated branch now keeps state `validated` and its base; its checkout moves
  aside (`git worktree move` to `<checkout>.factory-slots/kept-<branch>-<hash>`), keeping the git
  directory where `pnpm verify`'s record lives, so the real pre-push decision still accepts its push
  (tested against `scripts/pre-push.mjs`). The base checks at the front decide whether it runs
  again. A `slot-released` record names it; the kept checkout is removed once no validated entry
  needs it: renamed aside at once and removed by `git worktree remove --force` in a detached
  process, which unregisters only that checkout (never `git worktree prune`). The slot checks out
  afresh, so the front branch's validation installs from nothing. A checkout that cannot move falls
  back to the old `slot-needed` rerun.

### Provenance conflicts, one foreman, and the lane's own review check, 2026-11-17

[#1410](https://github.com/lushly-dev/afd/issues/1410): three of round 2's ejections were merge
conflicts in provenance records alone. When a merge of `main` conflicts only in files the
adapter's new `regenerate` entries name, the lane now runs the entry's command in the slot while
the merge is open and commits it. AFD's runs `scripts/provenance-merge.mjs`, which merges each
unit's records three ways and recomputes the manifest hashes; a value both sides changed
differently still ejects as `conflict`.
[#1432](https://github.com/lushly-dev/afd/issues/1432): a second foreman took a seat on the same
lane. The foreman now names its session on `cell-register`, `lane-wait` and `dial-set`, which
takes a lease (`foreman.leaseMinutes`, 30); another session is refused `FOREMAN_BUSY`, and
`foreman-handoff` frees the lane. Since [#2609](https://github.com/lushly-dev/afd/issues/2609),
a live lease is handed over only with the `foremanToken` its taking call returned (or a person's
confirmation through MCP), not by naming the holder's session.
[#1308](https://github.com/lushly-dev/afd/issues/1308) (#1444): the lane checks each review
itself with `main`'s verifier before validating, ejecting as `review-unverified`. Fixed by hand,
not by a cell, since the changes are to the lane that would merge them. Not yet seen in a fleet
run.

### Repairs, ejection details and the units checkout, 2026-11-17

Three faults the second fleet (run-3) found. [#1374](https://github.com/lushly-dev/afd/issues/1374):
a repair that rebased onto `main` was refused with `GATE_EDIT_IN_REPAIR` for gate files `main` had
changed, because the guard diffed from the ejected head; it now counts a gate path only when the
branch's own change to it differs from its own change at the ejected head (`git patch-id
--verbatim`), or the repair takes back a gate change it had made. Both are measured from a base
the lane fetches, not the worktree's `origin/HEAD`, which a branch could repoint; renames count
by both paths; and edits it cannot read refuse with `GATE_CHECK_FAILED`.
[#1373](https://github.com/lushly-dev/afd/issues/1373): an ejection's detail quoted a passing test
whose name said "failed"; `first_lines` now leads with the first test a runner marked failed and
`pnpm verify`'s `FAIL` summary rows, and never takes a line marked passed.
[#1354](https://github.com/lushly-dev/afd/issues/1354): the `units` command ran in the lane host's
own checkout; it now runs in a clean `units` slot (`<checkout>.factory-slots/units`) at the new
base. Fixed by hand, not by a cell, since the change is to the lane that would merge it.

### A branch that affects every unit is no longer validated again for ever, 2026-11-17 (#1391)

[#1369](https://github.com/lushly-dev/afd/issues/1369): in the second fleet (run-3), the #424
branch adds a workspace package, so it changes `pnpm-lock.yaml` and maps to `*`, and every move
of `main` overlapped it. Its validations passed five times in two attempts (35 to 40 minutes
each) and each was discarded by an unrelated merge outside the lane: two `a change affects every
unit`, three `main changed a shared input` (workflow files among them). The lane now counts an
attempt's main-moved reruns (`baseReruns` on its queue entry). Once they reach the new dial
`lane.maxBaseReruns` (default 2), the next move is not validated again locally when the validated
head merges onto the new `main` without a conflict and `main`'s changes touch none of the
adapter's `gate_paths`: the branch advances (`base-advanced` with `reason` `rerun-limit`, `detail`
saying why it would have rerun), is pushed at its validated head, and the PR's `ci-ok`, which
runs on the pull request's merge ref, stands in. It merges on green bound to that head and is
watched on `main` like any advance, so a red `main` afterwards pauses the lane and names it. A
conflict or a gate path still validates again (a `gate_paths` change on `main` keeps the
coverage rules as they were). `lane-report` counts `rerunLimitAdvances` (part of
`baseAdvances`), and the merged record carries `checkStoodIn`. The PR body says the check stood
in when the lane opens the PR; an already open PR keeps its body. The check runs on a `main` no
older than the one at the push (`checkBase`): past the limit, a move of `main` after the push (while `ci-ok` runs
or after it passed) that merges cleanly and touches no gate path does not trigger it again, so
the branch merges on that check of the older `main`, as any pull request here does (`main`'s
protection does not require an up-to-date branch). Only the watch on `main` covers that move, and
the `base-advanced` and `merged` records name `checkBase`; a fresh check on such a move is
[#1390](https://github.com/lushly-dev/afd/issues/1390). Not yet seen in a fleet run.

### A moved `main` no longer always means validating again, 2026-11-16

[#1350](https://github.com/lushly-dev/afd/issues/1350): in the first fleet, every move of `main`
before a merge sent the validated branch back to be validated again (`requeue(entry,
"main-moved")` in `lane_merge.py`), which tripled the validations per merge. The lane now reads
what `main` changed since the branch's validated base and advances the branch to the new base,
with no new validation, when `main`'s changes touch none of the adapter's `shared_paths` or
`gate_paths`, the validated head merges onto the new base without a conflict (`git merge-tree`),
and the units `main`'s changes affect share none with the branch's. The adapter's `units` command
names them; AFD's is `scripts/factory-units.mjs` (packages with their dependents, workflows a path
triggers, directories, or `*` for a global input, a manifest or the lockfile). Otherwise it validates again as before; the
`rerun` record's `detail` says why. An advance is a `base-advanced` record, and `lane-report`
counts `baseAdvances`. A merge after one is watched on `main`: a check run `main_checks` selects
failing on its merge commit raises `main-broken` (`reason` `unchecked-merge`, `suspects` the PRs
merged without a re-check) and pauses the lane; checks still unfinished after
`lane.checkTimeoutMinutes` are one `lane-error`, and that merge is no longer watched. `ci-ok` runs on pull requests only, so AFD's
`main_checks` takes every check run on the merge commit except publishing and deploying. Not yet
seen in a fleet run.

### The first fleet, 2026-11-16

The first fleet runs on the laptop: one slot, one cell (`cells.max` 1; `host.minFreeGb`
lowered to 4 while `fseventsd` holds 5 GB), on the Claude week the lane chose. Its cell for #386
(Opus 5.5 `high`) implemented, reviewed and recorded the review, then was held at enqueue: the
push of the queue ref ran AFD's full pre-push checks, which outlast the plugin's 60-second
subprocess limit (#1331). `pre-push.mjs` now accepts a push that only updates the lane's refs
(`refs/factory/queue/*`, and `refs/factory/hosts/*`, which holds host records): a queue ref is a
hand-off, and the lane validates the head and pushes the branch under its own record, through the
same hook. Also found: a cell that ends its turn to wait
for a background reviewer reads to the foreman as finished, so the brief now has the cell wait in
its turn and the runbook checks for a run in progress before dropping one; and `delegate_task`'s
worktree isolation worked.

Queued, the branch was ejected at the lane's final validation: Loam's kernel failed its typecheck
(TS2883 on zod's types) and Loam's CLI and apps failed their tests, in code the branch never
touched.
The cause was the slot's place, `.git/factory/slots/1`: TypeScript refuses those declarations in a
project whose path has a `.git` segment (the same checkout, copied elsewhere, passed). The lane's
slots are now `<checkout>.factory-slots/<n>`, beside the repository; a slot left at the old place
is removed with `git worktree remove --force .git/factory/slots/<n>` while the lane is stopped.

The second attempt passed `pnpm verify`, then `main` moved (#1338) and the lane validated again,
as it should; that run failed the Better Auth hosted harness's second sign-in with no message. A
diagnosis on Fable `medium` found a harness flake under load, not the branch. The cell hardened
the harness on its branch (a redacted reason line on failure, a stable signed-out read before each
sign-in, 8-second local operations) and fixed #1334 on the way. The third attempt merged:
[#1343](https://github.com/lushly-dev/afd/pull/1343), closing #386 and #1334. `lane-report` for
`run-2`: 1 merged in 2.0 hours, 3 validations per merge, a productive share of 0.32, 2 foreman
wakes. Its `byPlan` was empty, because a merge recorded the cell's route but not its plan; it now
records both. The cell brief now says a new or rebased worktree needs an install and a build before
its checks pass. Open from the run: #1341 (the lane validates on the host's default Node, 24.21,
not `.nvmrc`'s 26) and #1330. The run was stopped after the one cell, as the owner asked.

### The fleet's command lines and `run-fleet`, 2026-11-15

`factory` and `factory-cell`, the plugin's command lines (`botcore_factory.cli`), serve the two
hosts over the real world for the checkout they run in, so a cell can call `lane-enqueue` and the
foreman can leave a background `lane-wait`. Before this, only the fixture harness and the detached
lane process could call the real host. `run-fleet`, the foreman's procedure, is the verb-noun skill
in Botcore's format that replaces Lushly's `do-run-fleet` when Lushly moves onto the plugin
(Phase 4); its rules are `do-run-fleet`'s, over the plugin's commands. It says what to do where a
command is still missing (`cell-park`, `lane-revert`, `lane-handoff`), and that cells run on the
lane host until `lane-handoff` exists. The skill listing budget rose to 6,600 under the owner's
standing rule. The command line reads JSON from `--args-file` for Windows PowerShell and makes a
relative `worktree` absolute, so the lane later reads the cell's PR body (`.factory/pr-body.md`,
git-ignored) from the cell's worktree; `prepare-pr lane` now passes a title and body. PR: [#1310](https://github.com/lushly-dev/afd/pull/1310).

Review (Opus 5.5; it reported low effort though high was asked) found four blockers, fixed: the
foreman could hang at the finish (an open `queue-empty` is not repeated and the wait had no
timeout), a fresh foreman ignored events its predecessor had read (`openEvents`), enqueue stored
`.` as the worktree and passed no title or body, and JSON arguments break under Windows
PowerShell. Recorded, not fixed here: a cell runs its own branch's copy of the plugin and
adapter, and the lane does not re-verify the review, so a branch that edits them could skip the
review check (Lushly's lane has the same shape); and the plugin's host lock cannot see Lushly's
script lane on a shared host. A focused re-check closed all four and found one more, fixed: a
handled `main-broken` was never resolved, so the next foreman would file it again. Follow-ups:
[#1308](https://github.com/lushly-dev/afd/issues/1308) and
[#1309](https://github.com/lushly-dev/afd/issues/1309).

Known before the first run: on the always-on Mac, Lushly's script lane and this lane share the cores
and the plugin's host lock cannot see Lushly's, so AFD's lane runs only while Lushly's is idle
([#1309](https://github.com/lushly-dev/afd/issues/1309); superseded: both lanes now take one host
validation lock, see the 2026-11-26 Phase C entry under Hosts and toolchains). A read-only probe of the real host on the laptop (2026-11-15) found no
lane host set, no machine probed, and `canStartCell` false there (7.1 GB free against
`host.minFreeGb` 8).

### Review evidence and `prepare-pr`'s lane mode, 2026-11-15

Superseded for AFD on 2026-12-05: AFD's adapter reads each head's review from the factory
gateway (`review_source = "gateway"`), and `prepare-pr`'s lane mode records it with
`factory-cell call review-record` instead of the worktree record below
([factory gateway STATUS](../factory-gateway/STATUS.md), G2).

AFD's adapter now names `review_evidence`, so `lane-enqueue` no longer refuses AFD branches with
`NOT_CONFIGURED`. `prepare-pr lane` runs full mode's base sync, review, docs and commit, then
records the review with `scripts/review-record.mjs write` and calls `lane-enqueue`; it never runs
the full `pnpm verify`, pushes or opens the PR. The record keeps one entry per review lane in the
factory gateway's `review-record` shape (lane, model, effort, verdict, fixed, deferred) and lives
in the worktree's git directory, bound to the commit and tree reviewed. `verify --head <sha>`, the
adapter's command, accepts only a passing review of that exact, checked-out, clean commit with an
independent lane; any later commit needs the review recorded again. As with the gateway, the
verdicts are the cell's report of its reviewers, typed and bound to the head but not proven.
`REVIEW_MISSING` now carries the verifier's first line (for example, which commit the recorded
review covers), and a verifier that cannot run or runs past 120 seconds is `REVIEW_MISSING` with
its reason rather than `READ_FAILED`. The verifier, `verify-record.mjs` and `pre-push.mjs` joined
`gate_paths`, so a repair cannot change the rule it is judged by without `gate-allow`.

Review: one independent pass (Opus 5.5; the reviewer reported low effort though high was asked)
found one blocker, fixed: started through a symlink or Windows junction, the script's entry check
failed and `verify` exited 0 without checking. It now compares real paths and refuses when it
cannot confirm itself, with a symlinked-invocation test that fails on the earlier code. Also
fixed from that pass: crashes print one `review-record:` line, lane names `Self`/`self-review`
count as self-review, `--lanes-file` for Windows shells, and the proposal's lane-mode order.
Deferred: the script repeats about 35 lines of `verify-record.mjs`'s identity and file helpers
so it stands alone in the plugin's fixture (a test pins the shared base list).
A focused re-check by the same reviewer approved the fixes with no blocker open; its two nits
(the command-line test now strips `GIT_*`, and a doubled blank line) are fixed.

Evidence: `scripts/review-record.test.mjs` (37 tests, including a real repository, a linked
worktree and a symlinked start) and the plugin's `test_lane_git.py`, which runs AFD's adapter command through the
plugin's real process runner against the real script. PR: [#1305](https://github.com/lushly-dev/afd/pull/1305).

Phase 1 still needs, as the proposal lists it: the webhook wake, experience review (`pr-preview`
and the before-and-after screens), `run-fleet`, and one measured AFD fleet run on the
workstation. (Superseded: `run-fleet` merged in #1310, and each piece now has its own line under
[Phase 1](#phase-1-the-plugin-one-slot).)

### Lane-loop repair on the laptop, 2026-11-15

**Merged:** [PR #1295](https://github.com/lushly-dev/afd/pull/1295) merged on 2026-11-15
(Pacific) as `a8a1f0f9`, with all ten checks green including `ci-ok`. The account below was written
before the merge; its "no lane-loop PR has merged" and "the final receipt belongs to the PR" are
superseded by it.

The initial draft [PR #1294](https://github.com/lushly-dev/afd/pull/1294) exposed a historical
agent co-author trailer in checkpoint commit `1ba67bb3`, which the current commit-credit gate
refuses. The checkpoint and original delivery history remain preserved. The same reviewed
changes are carried by the owner-authored `lush/factory-lane-delivery-1280` branch over
`origin/main` at `c3884d85` (the intervening main change concerns Specimen's Windows host).
The replacement is draft [PR #1295](https://github.com/lushly-dev/afd/pull/1295); #1294 is
closed as superseded. No lane-loop PR has merged.

The recovery bundle was verified and imported at `94ad8bb7` into
`lush/factory-lane-air-handoff`. This branch now includes `origin/main` at
`7cdd534e`. The four regressions tracked by [AFD #1280](https://github.com/lushly-dev/afd/issues/1280)
have regression fixtures and repairs:

- Push from the validated checkout with an explicit commit refspec and lease. Reserve its
  slot until pushed; release a later reservation if an earlier entry needs revalidation.
- Read the job's timeout boolean separately from install diagnostics.
- After a GitHub merge refusal, fetch the base again; a policy refusal on the same base
  ejects with its diagnostics rather than repeatedly requeuing.
- Retain bounded opening and closing diagnostics from both git streams.

A local git integration fixture exercises the real AFD pre-push decision with synthetic
verify-record data, proving the correct checkout is used and a reused slot is refused. It is
test data, not a validation receipt. macOS testing also found and repaired zombie liveness
after killing a detached process; start-time identity checks remain in place.

The independent review (GPT-6.1 Sol, high) also found three blockers: POSIX job steps in
separate sessions surviving cancellation, PR creation/reuse ignoring `base_branch`, and
terminal queue refs surviving to interfere with host moves and recovery. The repairs kill
the captured descendant tree, bind PR lookup and creation to the configured base, and retire
queue refs with a lease on the enqueued head at merge, ejection and drop. A failed cleanup
pauses the lane; a newer queue ref is preserved. `lane-stop` and `lane-drop` declare their
subprocess effects and git capabilities.

Validation: frozen installs, Ruff lint/format and all 500 plugin tests passed on both Python
3.11 and 3.12 on the laptop. All 24 scenario files parse and validate with fixtures; coverage is
35 of 36 drafted commands across 110 steps (`lane-run` is retained for debugging). The
plugin suite executes the implemented factory and gateway scenarios, not every later-phase job.
The focused independent re-check (GPT-6.1 Sol, high) approved the fixes with no remaining
blockers. Its optional improvement is deferred: a failed queue-ref cleanup conservatively
revalidates on resume rather than persisting the completed failure; ownership is retained and
the extra run is recorded. The final `pnpm verify` receipt and remote checks belong to the PR.
Phase 1 remains in progress: this branch is not a measured live factory run, and the adapter's
review-evidence integration and the other remaining work in the phase table are still open.

### Preserved Windows checkpoint, 2026-11-15

`feat/factory-lane-loop` in `AFD-worktrees/factory-loop` now includes `origin/main`
at `6d7c505a` (merge `a5c6dbcd`). Its previously uncommitted review fixes are
preserved in `4ec35e7e`. The merge kept the lane adapter settings and followed
the proposal's move to this active folder. Nothing from this branch has been
pushed during this refresh, and it has no pull request.

Validation after the update: frozen pnpm install and Python 3.12 uv sync passed;
Ruff lint and format checks passed; all 441 plugin tests passed on Python 3.12;
the merge's pre-commit and commit-message hooks passed after building the
workspace dependencies. Python 3.11 and the full `pnpm verify` gate were not run
in this refresh.

The last independent review still has four open regressions, to fix before
opening the lane-loop pull request:

- Push the validated commit from the checkout whose `pnpm verify` record the
  pre-push hook accepts, while retaining the binding to that exact commit.
- Do not classify a normal install failure as a timeout merely because its job
  status marker contains `timedOut`.
- Distinguish a merge refused by GitHub policy from a base that moved; a policy
  refusal must not requeue forever.
- Retain enough git error output to recognize a refused push after its first
  error line, with fixtures matching real git and gh output.

The passing suite does not close these review findings. Add regression coverage
for the real output and re-check the fixes before shipping the branch.

## Phases

| Phase | State | Evidence / next gate |
| --- | --- | --- |
| 0. Prerequisites | Done 2026-11-13 | The proposal's [Phases](software-factory.proposal.md#phases): intake (#1100), `ci-ok` (#1123, #1136), the pre-push `pnpm verify` record (#1127), the Windows workstation (#1115, #1121, #1130, #1134) |
| 1. The plugin, one slot | Done 2026-12-04 | One line per piece under [Phase 1](#phase-1-the-plugin-one-slot); the measured run, [#3279](https://github.com/lushly-dev/afd/issues/3279), is the baseline for Phase 2 |
| 2. Concurrency | In progress | One line per piece under [Phase 2](#phase-2-concurrency); the measured run at two slots, [#3457](https://github.com/lushly-dev/afd/issues/3457), is under [Fleet runs](#phase-2s-measured-run-at-two-slots-on-the-linux-lane-host-2026-12-10) |
| 3. Cells on other machines | In progress | One line per piece under [Phase 3](#phase-3-cells-on-other-machines) |
| 4. Lushly moves on | Not started | A Lushly adapter at parity with Lushly's `scripts/merge-lane.mjs`. Held by the owner's decision of 2026-12-02 until Lushly's new queue runner has a week of baseline, so that its numbers are measured with nothing else changed ([Local Trunk](../local-trunk/STATUS.md#owner-decisions)) |
| 5. The improvement loop | In progress (guardrail prerequisite) | One line per piece under [Phase 5](#phase-5-the-improvement-loop); loop itself starts after Phase 2 |

The plugin lives in `endpoints/botcore/plugins/botcore-factory/`, and its jobs run from this
folder's [`scenarios/`](scenarios/) through AFD's scenario runner, in the `botcore-factory`
workflow.

## Phase 1. The plugin, one slot

One line per piece, as the [proposal](software-factory.proposal.md#phases) lists them. A pull
request edits the line of the piece it builds. A blank line parts them, because git reports a
conflict when two branches change adjacent lines.

- Botcore's host changes, plugin policies, input schemas in the catalog and named refusals: merged in #1181.

- `botcore-factory`'s foundation and intake: the world, the state store, the intake rules, `issue-check`, `cell-register`, `lane-status`, `dial-get`/`dial-set` and job 14: merged in #1183.

- The queue, events and records: `lane-enqueue`, `lane-wait`, `event-resolve`, `lane-pause`/`lane-resume`, the record log, `cell-attach`, `lane-drop`, `plan-list`, `gate-allow`, and jobs 03 to 09: merged in #1185.

- The lane loop: validation, exact-head push, serial merge, Windows and macOS process control, host probing and selection (`lane-host-probe`, `lane-host-list`, `lane-host-set`) and `lane-report`: merged in #1295.

- Review evidence and `prepare-pr`'s lane mode: merged in #1305.

- The `factory` and `factory-cell` command lines and `run-fleet`: merged in #1310.

- The webhook wake (#3277): proven live on 2026-12-03. With the `foreman.webhook` dial on, the lane posts each open event after every step to the T3 Code webhook in `webhook.json`, in the lane's state directory and never in the repository. The post is signed with HMAC-SHA256 in `X-Factory-Signature` and carries a compact body (no details or log paths). It is retried with backoff while the event is open, and `lane-status` reports it as `webhook`. `run-fleet` states the switch: with the dial off (the default), the `lane-wait` fallback stays. A woken session reads `lane-status`, takes the lane with a zero-timeout `lane-wait` before acting (stopping on `FOREMAN_BUSY` or `FOREMAN_STALE`) and ends with `foreman-handoff`. Evidence: the plugin's `test_wake.py` against the fixture world, including the lane loop. No scenario job runs the lane loop with a webhook, so none gained a step. Live proof on the new lane host: its first step posted `ev-1` (`queue-empty`) at 2026-12-03T03:05:14Z, and the webhook task started a fresh session in its foreman thread `6f8e040a-5c10-4aff-ae5d-95ceb94be754` the same second, which loaded the gateway settings by hand (#3893), took the lane, left the event open (plans at `plans.ceiling`) and ran `foreman-handoff`. Follow-up, if wanted: re-posting an event that was posted but never answered; the next event's wake reads it today.

- Experience review (`pr-preview`, `experience-accept`, `experience-reject`, `owner-queue`, before-and-after screens and HTML run digest, with AFD `site/` adapter and job 15): merged in #3287 for #3278. First run on a live lane UI PR in #3279's run-6: PR #4036 (`fleet/551-site-live-versions`, a `site/` PR), whose digest showed 4 before-and-after pairs and 0 held.

- Revert and park (`lane-revert`, `cell-park`, `owner-queue` parked-question tracking, jobs 11 and 16): pull request #3526 for #3508 (completes all Phase 1 `slice` jobs).

- One measured AFD fleet run on the lane host, with its numbers reported, after the webhook wake and experience review: done 2026-12-04 in [#3279](https://github.com/lushly-dev/afd/issues/3279). Run-6 to run-8 on the Linux lane host merged 3 in 19.66 lane-hours (mergedPerHour 0.15), the baseline Phase 2 is measured against ([Fleet runs](#phase-1s-measured-run-on-the-linux-lane-host-the-baseline-for-phase-2-2026-12-04)).

## Phase 2. Concurrency

One line per piece, as the [proposal](software-factory.proposal.md#phases) lists them; the
same rules as Phase 1's lines. Phase 2 starts after Phase 1's measured run (#3279).

- `lane.slots` above 1, up to the lane host's `suggestedSlots`: on `main`, with a validated branch behind the front giving its slot to a front branch that needs one (`slot-released`); evidence `test_lane_slots.py` against the fixture world. Not yet run live above one slot.

- The shared host lock: on `main` in 7f2d861a4 for #1309 (`validation_lock.py`, one validation at a time across AFD's lane and Lushly's script lane; `lane-status` shows `waitingOnHostLock`). Not yet run live with two AFD slots.

- The re-validate-on-moved-main rule: on `main`, a branch is validated again only when main moved under files it touches (#1353), and after the rerun limit its pull request's required check stands in (#1369). Not yet run live above one slot.

- One measured AFD fleet run at `lane.slots` 2, its numbers reported beside Phase 1's, and `lane.slots` set to what the result supports (#3457): done 2026-12-10 in [#3457](https://github.com/lushly-dev/afd/issues/3457). Run-18 to run-22 on the Linux lane host merged 4 in 30.80 lane-hours (mergedPerHour 0.13, against Phase 1's 0.15), with all 20 validations passing; head-of-line blocking (#4817) and main's churn kept two slots from raising throughput. `lane.slots` stays 2, the host's `suggestedSlots` ([Fleet runs](#phase-2s-measured-run-at-two-slots-on-the-linux-lane-host-2026-12-10)).

## Phase 3. Cells on other machines

One line per piece, as the [proposal](software-factory.proposal.md#phases) lists them; the
same rules as Phase 1's lines.

- Remote hand-off commands (`lane-handoff`, `lane-handoff-status`, `lane-handoff-watch`, `lane-handoff-sync`), `refs/factory/inbox/*` and `refs/factory/handoff/*` git-ref transport, lane inbox ingestion and job 13 (#3515): pull request [#3528](https://github.com/lushly-dev/afd/pull/3528), checked with `test_handoff.py` and `test_scenarios.py`; not yet run across two live machines.

- One live cross-machine fleet hand-off (a cell on a Linux agent runner handing off to the Linux lane host's lane, per the [host roles of 2026-11-30](#host-roles-a-dedicated-linux-lane-host-cells-on-linux-agent-runners-2026-11-30)): not done.

## Phase 5. The improvement loop

- Test-change reports attached to cell/attempt records and the `gate-change` hold with `measure-approve` (`#1387` step 5; `checksRun` comparison waits on check-count reporting): merged in #2161.

- Scheduled health reviews, anomalies, `factory-health`, `health-explain`, `improvement-propose`, `improvement-list`, `measure-change` holds and `checksRun` comparison: not done. Naming (#2830): Health, the repository audit endpoint, keeps the `health` domain, its reports' **measures** and the Health dashboard. The factory's commands stay in the `factory` domain, so `factory-health` keeps its name, and it computes **metrics** from lane records. When built, `health-explain` becomes `factory-anomaly-explain` and the wake reason `health-review` becomes `factory-review`; the proposal and scenarios still use the old names.
