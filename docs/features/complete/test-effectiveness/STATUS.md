# Test effectiveness: status

Epic: [#1387](https://github.com/lushly-dev/afd/issues/1387) (closed 2026-12-11). File new work for this area as a sub-issue of Software Factory ([#1549](https://github.com/lushly-dev/afd/issues/1549)).

Read this before the [proposal](test-effectiveness.proposal.md). Active 2026-11-24; archived 2026-12-11 as a partially complete archive (Phase 3 is not finished: its blind re-read is still owed in [#4933](https://github.com/lushly-dev/afd/issues/4933) under [#1549](https://github.com/lushly-dev/afd/issues/1549)).

## How to keep this file

- A pull request edits the line of the piece it builds and no other. Pieces sit under their
  phase, with a blank line between them, so two branches don't conflict on adjacent lines.
- No sentence says which pieces are done or next: read the piece lines.
- Findings get a dated section under [Findings](#findings), newest first. Never delete one; mark it
  superseded and point to what replaced it.

## The owner's decisions

The proposal lists six under "For the owner to decide". Each has its own line here, followed by
the decisions taken since.

- The jobs (1): on 2026-11-24 the owner told the session to go on with the recommended tasks and
  changed nothing in the list, so the twelve jobs are built in the order of the phases. He can
  still cut or reorder the later ones.

- Retiring a test (2): accepted by the owner on 2026-11-29 as recommended (item 1 of that
  answer). A test may be removed, with the owner's approval each time, on either proof: the
  replay shows that every confirmed catch of the test in the record was also failed by another
  check on the same revision, or the test is shown unable to fail.

- Who approves a narrower trigger or a move to daily (3): accepted by the owner on 2026-11-29
  as recommended (item 2). The owner approves each one, on the replay's output.
  For one round the owner approved the moves together, on 2026-12-25, in
  [#5962](https://github.com/lushly-dev/afd/issues/5962): the Loam editor walk, the Botcore factory
  plugin's versions, Umbel's store tests on PostgreSQL and Loam's Chromium suite. That approval
  stands in for the per-move approval of those four and no others. The replay of each still goes in
  its pull request.

- What every session does that it does not do today (4): accepted by the owner on 2026-11-28,
  all three as recommended. Every session records each finding through a script, runs the proof
  for a check it adds (one more build of that check), and ends the commit that lands a fix with a
  `Found-by:` line, which the fold refuses to go without.

- Whether the report may point (5): accepted by the owner on 2026-11-29 as recommended (item
  3). The report stays a listing, costliest first with the quiet checks marked and what it could
  not see, and names no check to move.

- Whether to give reviewers a failing state to test them (6): accepted by the owner on
  2026-11-29 as recommended (item 4): not yet. Asked again after phase 3.

- Whether a `timed-out` proof counts as a catch (from #3665): decided by the owner on 2026-12-02
  that it does not. The collector counts a `check-added` decision only with
  `failed-as-expected`, so a check that hangs on the reviewed state leaves its decision
  `check-unproven`.

## Findings

### 2026-12-11: archived under #1387 close-out

- Moved to `docs/features/complete/test-effectiveness/` as a partially complete archive when closing epic [#1387](https://github.com/lushly-dev/afd/issues/1387); new work for this area (including `scripts/triage-gate-decisions.mjs`) files under Software Factory ([#1549](https://github.com/lushly-dev/afd/issues/1549)).
- **Phase 3 is not finished:** its blind re-read of every fifth failure-to-pass pair on the rebuilt record is still owed and tracked in [#4933](https://github.com/lushly-dev/afd/issues/4933) under [#1549](https://github.com/lushly-dev/afd/issues/1549).
- **Gate-outcome Health measures producer dropped (not planned):** step 14 of #1387 noted that a producer could write `gate-outcome` figures as a Health measures file once step 8's dated history existed. Recorded as dropped on 2026-12-11: `.github/workflows/health-history.yml` runs on GitHub Actions, which cannot read the local/Drive-synced `gate-outcome` record, and Phase 5's `gate-outcome-report --compare-ending-days-ago` already covers period-over-period comparison. Can be reopened if someone later needs a dated gate-outcome trend on the Health dashboard.
- **Open follow-ups under [#1549](https://github.com/lushly-dev/afd/issues/1549)** include [#4933](https://github.com/lushly-dev/afd/issues/4933) (Phase 3 blind re-read) and [#4953](https://github.com/lushly-dev/afd/issues/4953) (the 2026-12-23 cognitive complexity review).
- **Dependency floors.** [#4965](https://github.com/lushly-dev/afd/pull/4965) raised both the `lushly-botcore` and `afd` floors for `botcore-factory` ([#4952](https://github.com/lushly-dev/afd/issues/4952) and [#2607](https://github.com/lushly-dev/afd/issues/2607)).

### 2026-12-11: the collectors on 0.24.0 and the 7-day rebuild counts

- Botcore `0.22.0` (#4676, publish run 48035056203) first shipped the 6 Dec audit's fact fixes
  (#4549 closing #4470, #4471 and #4472; #4579 closing #4527), where `shadow-1` (and the peer
  collectors on `0.22.0`) stopped on a bare `gh: HTTP 404` job log (`ci-ok` in run 48061702503,
  job 147461163529). Botcore `0.24.0` (#4820, tag `botcore-v0.24.0`, publish run 48477917629,
  published 2026-12-10) added #4775 (closing #4769) so that job is recorded `log-gone` and
  failed-log reads continue. All three collecting machines (`hero`, `random` and `shadow-1`) moved
  from `0.22.0` to `0.24.0` on 2026-12-10 (`shadow-1`'s `--rebuild` from `2026-12-04T00:00:00Z`
  began at 07:47:35 UTC; `hero` and `random` upgraded around 07:48 UTC per the Factory Manager).
- Completeness as of 2026-12-11 08:12 UTC: `hero` (`ci: read`, 07:07 UTC) and `random` (`ci: read`,
  07:40 UTC) report complete coverage for the `2026-12-05` window (which confirms every attempt in
  the window has current-rule data, though not that every older passed attempt was re-read).
  `shadow-1` still reports `ci: partly` at 08:10 UTC (stopped on `"GitHub stopped answering as
  expected"`, with `0` failed logs, `0` attempts, `0` summaries, `0` PRs and `0` paths left, and
  `3,505` passed run attempts from `2026-12-05` older than its rebuild start). Across the merged
  record (`load_record` over all three machines), all `26,164` completed non-`NOT_RUN` run attempts
  (`26,109` distinct runs) created from `2026-12-05` onward hold current-rule `steps` lines (`0`
  missing, `0` older rules): `22,659` were re-read after `shadow-1`'s rebuild began and `3,505`
  passed attempts from `2026-12-05` keep current-rule `steps` lines from `2026-12-08`.
  `botcore gate-outcome-report --by check --days 7 --json` reports every source `read`,
  `window_listed: 1.0` (listed until `2026-12-11T07:59:33Z`), `steps_share: 1.0`,
  `steps_unreadable: 0` and `commands_share: 1.0`.
- Facts filled in across the merged record:
  - Failed-job logs (`#4472`): `740` `tests` lines (`581` for run attempts created `>= 2026-12-05`),
    holding `241` jobs `read` with failing test names (`499` failing test entries across `179`
    distinct test names), `569` `none`, `3` `log-gone` and `0` `unreadable` (up from `16` `tests`
    lines on 2026-12-07 and `155` distinct `tests` lines, `50` naming failing tests, before the
    `0.24.0` rebuild began at 2026-12-10 07:47 UTC). In the 7-day report, `named_tests_share` is
    `0.477` for `merge_group`, `0.302` for `pull_request`, `0.75` for `workflow_dispatch` and `0.0`
    for `local`.
  - Tested bases (`#4470`) and PR numbers (`#4471`): `1,903` run attempts carry `tested_base`
    overall (`1,631` of `11,416` `pull_request` run attempts, covering `11,361` distinct runs,
    created `>= 2026-12-05`, where `4` lack a PR number).
- Rebuilt 7-day window (`failed_at >= 2026-12-05`, `602` pairs: `431` CI and `171` local):
  - CI pairs (`431` total: `410` with facts, `21` `superseded`, `0` `unresolved`):
    - Runner `context`: `389` `same`, `19` `differs`, `2` `unknown` (`0.5%` of the `410` CI pairs
      with facts, vs `192` of `194` sampled in the 6 Dec audit).
    - `base`: `209` `moved`, `174` `same`, `27` `unknown` (`6.6%` of the `410` CI pairs with facts,
      all `pull_request` runs).
    - Failing tests: `152` of all `431` CI pairs (`35.3%`) name failing tests (`114` with
      `tests_passed_later: true`), vs `1` of `1,537` pairs in the 6 Dec audit.
    - Labels: `base-moved` `209`, `repeat-passed` `108`, `mixed` `63`, `superseded` `21`,
      `tests-changed` `16`, `tests-weakened` `6`, `likely-catch` `5` and `confirmed-catch` `3`.
  - Local pairs (`171` total, all with facts): `repeat-passed` `95`, `tests-changed` `39`,
    `base-moved` `21`, `mixed` `11` and `likely-catch` `5`; all `171` have `context: same` (`150`
    `base: same`, `21` `base: moved`).
- Full merged record (`2,399` pairs, `failed_at` `2026-11-23` to `2026-12-11`: `1,958` CI and `441`
  local): `1,401` CI pairs carry facts (`344` `unresolved`, `213` `superseded`), `188` name failing
  tests (`138` with `tests_passed_later: true`), and labels across all `1,958` CI pairs are
  `base-moved` `608`, `mixed` `565`, `unresolved` `344`, `superseded` `213`, `repeat-passed` `132`,
  `tests-changed` `49`, `likely-catch` `33`, `tests-weakened` `11` and `confirmed-catch` `3`. Pairs
  predating `2026-12-05` account for `863` of `865` `context: unknown` and `529` of `556`
  `base: unknown` CI pairs.
- These counts do not repeat the 2026-12-06 blind re-read of every fifth pair; phase 3 stays open
  until a fresh session runs that blind re-read on the rebuilt record. The rebuild read-order fix
  (#4799, merged in #4839 after `0.24.0`) shipped in Botcore `0.25.0` (#4905, tag
  `botcore-v0.25.0`, publish run 48737189697, published 2026-12-11 07:51 UTC), which was installed
  on `shadow-1` at 07:52 UTC before its 07:58 UTC hourly pass (so `shadow-1`'s 08:10 UTC reading
  ran on `0.25.0`).

### 2026-12-08: the collectors on 0.21.0 (#4503)

- 0.21.0 (published 2026-12-07, carrying #4435) is on PyPI as publish run 47789262913 attested
  it: the wheel's and sdist's SHA-256 match the run's PyPI attestations, and a fresh install runs
  on Python 3.11 and 3.12.
- The three did not move together this time. shadow-1 was on 0.21.0 from 18:42 UTC on 2026-12-07,
  installed by another session, and its 23:43 UTC run on it succeeded. random moved from 0.19.0
  at 00:07 UTC on 2026-12-08 and Hero at 00:23 UTC, after its 00:00 run finished (exit 0). The
  split made no machine read another's lines again: between 0.19.0 and 0.21.0 only
  `pairs_diff.py` changed in gate-outcome (#4435), and pair lines keep rule version 1
  (`PAIR_RULES`), as every other source keeps its own.
- Hero's checkout had no `microsoft/fast.git` promisor setting at the move. #4435 stops pairing
  from lazy-fetching only by setting `GIT_NO_LAZY_FETCH`, which git honours from 2.44; shadow-1
  runs git 2.43.0 and Hero's version is not recorded, so independence from that setting holds only
  on a git that new (#4643).
- The 00:46 and 00:51 UTC runs: shadow-1's and random's (random's first on 0.21.0) were both
  `ok`, with every source read except `ci`, which stopped `partly` at its own 1,000-request limit
  after adding 1,080 and 1,095 lines. On random's 23:30 run on 0.19.0, `ci` and `reviews` had both
  stopped `partly` because the account's hourly GitHub allowance was down to half. Hero's 01:00
  run, its first on 0.21.0, is not yet confirmed: Hero did not answer at 01:15 UTC.

### 2026-12-07: the audit's three causes found and fixed

- Pair 13's missed join (#4471): in the shared record, its passing queue run (45554384912) has a
  run line and no steps line. Collections read passed attempts' jobs last, oldest last, and it
  left the window unread, so the failure's streak stayed open and the closed pull request made it
  `superseded`. A failure is now held, with no line, while a later run of its workflow on its pull
  request is in the window with its jobs unread.
- #4472's second cause: the three machines' records held 16 `tests` lines in all and none
  `unreadable`. The collector read failed jobs' logs only after every passed attempt's jobs, and
  with about 12,000 steps left in the window no collection reached them. Failed jobs' logs are
  now read before passed attempts' jobs, and an `unreadable` one is asked for again with a
  doubling wait.
- A `pull_request` run's base is now the one its checkout printed (#4470), read from any of its
  job logs the collector reads. Pairs recorded before read `base: unknown` once recomputed, until
  their logs are read again.
- The fixes reach the record only through a Botcore release and a collection after it. The audit
  is read again then.

### 2026-12-06: phase 3 exit audit, every fifth pair read blind (#3943)

- The record: the three collecting machines' shared records as Botcore's loader merges them (0.21.0
  source, rules 3), read on 6 Dec: 1,537 pairs, 1,209 from CI and 328 local, with `failed_at` from
  23 Nov to 6 Dec. Sorted by `failed_at` then `id`, every fifth pair (index 0, 5, …) gives 308:
  240 CI and 68 local, every label included. The loader's own order depends on which machine's
  record it reads first, so time order stands in for record order.
- The readers: twelve fresh agents, each given its pairs' run ids, attempts, heads, check, workflow
  and pull request but no label or fact, the label definitions from the proposal, and read-only
  `gh` and `git`. Each named a label, a cause and whether a reviewer had reported the failure.
- Agreement by recorded label (pairs read, then agreeing):

  | Label | Read | Agree | Disagree |
  | --- | --- | --- | --- |
  | `mixed` | 117 | 40 | 66% |
  | `base-moved` | 106 | 99 | 7% (4 of the 7 are local pairs whose commits no reader could find) |
  | `superseded` | 46 | 37 | 20% |
  | `repeat-passed` | 20 | 20 | 0% (all local) |
  | `tests-changed` | 14 | 11 | 21% |
  | `likely-catch` | 3 | 1 | too few to judge |
  | `tests-weakened` | 2 | 0 | too few to judge |
  | `confirmed-catch`, `skipped`, `unresolved` | 0 | | none in the record |

- Wrong or missing facts, not the rules in `classify_pair`, account for almost every disagreement:
  - A `pull_request` run's `base` is the base branch's tip when the run is fetched, not the base it
    tested (#4470). 44 `pull_request` pairs labelled `mixed` read `base: same` where the readers
    found `main` had moved (one `merge_group` pair also disagreed). The same fact accounts for one
    `tests-changed` disagreement (pair 183).
  - CI `context` is `unknown` on 192 of the 194 sampled CI pairs with facts, and only 1 of the
    1,537 pairs names a failing test (#4472). Failed-job logs refused before #4066 were written
    `unreadable` and are never read again; the 6 sampled CI pairs that failed after 0.19.0 reached
    the collectors also lack both, for a reason not yet found. So `confirmed-catch` cannot be
    given. 20 `mixed` pairs were re-runs of the same run, which the readers called
    `repeat-passed`; 13 of them also read `base: unknown`, so they need #4470 as well.
  - 9 `superseded` pairs had a later pass on the same pull request (#4471). For 8, the passing run
    was listed before 0.19.0 with no PR number. #4186 now finds that number, but only for runs
    listed since then. The ninth (pair 13) is a `merge_group` pair whose number comes from the
    queue branch, so its missed join has another cause, not yet found.
  - Of the other two `tests-changed` disagreements, one is a local pair whose commits no reader
    could find (170). The other is the reader's error (202): its two heads share a parent and differ
    only in one test file, so the recorded `source: 0` is right and the reader read the whole pull
    request's diff.
- `classify_pair` was not narrowed. `mixed` already is what the rules give when a fact is unknown,
  and `superseded` is given instead of the rules when no pass joins, so rewriting a rule would
  only hide a wrong or missing fact. The three issues fix the facts, then this audit is read again.
  Of the labels with enough pairs, `base-moved` and `repeat-passed` hold.
- Whether review reported the failure (the readers' answer, by the cause they found): of 31 code
  defects, 1 had been reported, 24 had not and 6 could not be told. Of 17 test defects, none had
  been reported. For 201 of the 308 the readers answered that there was no defect to report. By
  recorded label, reviewers had reported 1 of 3 `likely-catch` pairs and 1 of the 117 `mixed`
  pairs.
- Local pairs: the readers could not establish a cause for 48 of the 68, because their commits are
  on neither GitHub nor a clone and a local run keeps no log. 60 of the 68 are read with low
  confidence.

### 2026-12-06: the collectors on 0.19.0

- 0.16.0 to 0.18.0 paired local runs by asking git once per pair, about 52,000 times over the
  three machines' records, and the hourly step stopped after 300 silent seconds every hour. All
  three collectors went back to 0.15.0 (no pairing) on 2026-12-05. #4250 answers every pair from
  two git processes, and 0.19.0 (versioned 2026-12-05 in #4281, on PyPI 2026-12-06) carries it
  with #4066's escape-sequence flag. random,
  Hero and shadow-1 moved to 0.19.0 together at 08:12 UTC on 2026-12-06, between hourly runs,
  since a machine on 0.15.0 writes lines the others read again from GitHub.
- The first hourly runs: shadow-1's succeeded (09:17 UTC). random's first stopped at the step's
  40-minute limit (09:48 UTC); its next finished at 11:15 UTC with the step passing and the `ci`
  source `partly`, stopped at its 1,000-request limit after adding 2,379 lines: the one-time pull
  request lookups #4186 brought, which it saves as it goes. Its local
  pairing takes 33 s on a copy of its record.
- Hero's runs stop at the 40-minute limit every hour. Its checkout is a partial clone whose
  promisor remote is `microsoft/fast.git`, so git fetched each commit and blob it lacked from
  there when pairing asked (about 1 s each, sending the commit id out). #4435 (in the merge queue
  on 2026-12-06) stops pairing from lazy-fetching; on a copy of Hero's record a full collection
  then takes 165 s. 0.20.0, versioned in #4391, does not carry it: it reaches Hero with the first
  Botcore release after it merges, or sooner if the promisor setting is removed from the checkout.
- The setting was removed from Hero's checkout at about 20:15 UTC on 2026-12-06 (a missing-commit
  check then took 0.09 s, not 0.96 s). A fetch of `microsoft/fast.git` with `--filter=blob:none`,
  from outside this repository's tooling, wrote it back at 21:28 UTC, and the 21:00 and 22:00 runs
  still stopped at the limit while git fetched from there. Removed again at about 22:50 UTC and not
  re-added in the next two hours, Hero's 23:00 run finished inside the 40-minute limit at 23:36
  UTC: 725 requests, the `ci`
  source `partly` (stopped at half the account's hourly allowance) after adding 768 lines. A later
  filtered fetch of FAST can bring it back; 0.21.0 (#4440, carrying #4435; merged, not yet tagged
  or published) will make the collection independent of it once Hero runs it. (Superseded: see the
  finding of 2026-12-08.)

### 2026-12-04: three collecting machines, the same week read again

- Hero and shadow-1 now collect hourly (both from 2026-12-04 UTC), beside random: each one's
  `disk.toml` names its afd checkout in `gate_outcome_checkouts` and shares through
  `skill_usage_shared` (Google Drive; shadow-1 syncs its folder with rclone before and after
  `disk-run`). All three run Botcore 0.18.0 (superseded: see the finding of 2026-12-06).
- `gate-outcome-report --by class` over the same window as the finding of 2026-12-03 (26 Nov to
  2 Dec), read on 2026-12-04 with all three records: the findings, escapes and dispositions are
  unchanged, and what the checks did is now partly known. The report does not split the gains by
  machine: random also collected again that day, on 0.18.0, and 2 decision files were read (0
  before).
  - Proofs: 618 of 1,175 cited are `recorded` (52.6%; was 26, 2.2%) and 557 `claimed`.
  - Decisions: 569 `check-added` (was 2) and 776 `check-unproven` (was 1,343).
  - Checks on the reviewed state: 38 `passed`, 51 `failed`, 166 `unknown` and 2,271 `not-run`
    (was 5, 21, 3 and 2,497). `findings_passed` is 38.
  - Local verify runs in the window: 348 (was 61).
- `check-added` by class, of valid findings: logic 232 of 628, contract 114 of 425, security 96
  of 330, concurrency 38 of 164, parity 34 of 133, interface 24 of 121, other 16 of 199 and claim
  15 of 526.
- What still keeps it short:
  - The hourly collection reads the last seven days, and Hero and shadow-1 first collected on
    4 Dec, so their verify runs before 28 Nov are not in it.
  - shadow-2, shadow-3 and Ghostwheel do not collect.
  - Hero and shadow-1 stop their `ci` source at the first failed job's log. `gh` 2.104 and later
    refuse to print a log that holds escape sequences unless `--allow-escape-sequences` is passed.
    #4066 makes Botcore pass it, and merged after 0.18.0 was released.
- Collecting machines should run one Botcore version. A collection reads again any line made
  under older rules (`RULES` in `gate_outcome/record.py`: 2 in 0.15.0, 3 from 0.16.0). That costs
  GitHub requests, not correctness. shadow-1's first collection, on 0.18.0, wrote 11,762 run
  lines, 11,760 of them runs random had collected on 0.15.0, and used its whole 1,000-request
  limit. random and Hero were moved to 0.18.0 the same day.

### 2026-12-03: the first full week by class, and what it cannot see

- `gate-outcome-report --by class --ending-days-ago 1` (26 Nov to 2 Dec), from random's hourly
  record (collected 2026-12-03 08:10 UTC, the only machine in `machines`): 645 merged pull
  requests, 208 reviewed with a block, 64 unreviewed and 373 with no block (opened before `ci-ok`
  required the block on 2026-12-01; mostly before #3333 landed on 2026-11-29). 3,105 defect
  findings (2,526 valid, 440 overlap, 10 noise, 129 declined), plus 389 `missing-test` requests.
- Valid findings by class, with the escapes to `main` in the same window: logic 628 (33),
  contract 425 (5), claim 526 (0), security 330 (17), other 199 (14), concurrency 164 (22),
  parity 133 (7), interface 121 (4). By escapes per valid finding, concurrency (13 in 100)
  escapes most, then other (7) and logic, security and parity (5 each); no claim escaped.
- What the checks did on the reviewed state is not known for almost any of them: 2,497 of 2,526
  valid findings read `not-run`, 21 `failed`, 3 `unknown` and 5 `passed` (`findings_passed`).
  Of 1,175 proofs cited in blocks, 26 (2.2%) are `recorded` (2 `failed-as-expected`, 24
  `could-not-replay`) and 1,149 read `claimed`. Between claimed, non-failing and missing proofs,
  1,343 decisions stay `check-unproven` against 2 `check-added`.
- Why: a machine's proofs (`proofs.jsonl`) and verify runs (`runs.jsonl`) reach the report only
  when `gate-outcome-collect` (its `reviews` and `runs` sources) runs on that machine and
  publishes its record to `skill_usage_shared`. The scheduled hourly job (`gate_outcome/hourly.py`,
  run by `disk-run`) does that only where `disk.toml` sets `gate_outcome_checkouts`, and it
  collects every source, GitHub-reading ones included; `runs` alone reads no GitHub API. In the
  shared folder only random has a gate-outcome record; Hero and the MacBook Air share skill usage
  only (Hero's `disk.toml` names no checkout). shadow-1 and shadow-3 got Botcore on 30 Nov and
  shadow-2 on 2 Dec, and none of them shares records; Ghostwheel has no installed Botcore. Proofs
  run on any machine but random read as `claimed`.
- 88 of 169 fix commits have no `Found-by:` line (pull requests opened before 2026-11-30), and
  105 escapes have no class beyond the 102 counted above. Both counts should shrink as the older
  pull requests leave the window.

### 2026-12-02: phase 6 exit walk closed after Python extractor fix (#3866)

- Re-ran `report-test-changes.mjs --base fe586d3bc~1 --head fe586d3bc --prove-added --json`
  (`BOTCORE_PROOF_STATE` pointed at a scratch folder) with lexical Python string/comment blanking
  in `extractPythonTestCases` (#3866): all 37 of 37 added Python test cases in `fe586d3bc` (#3615)
  are now named and classified (6 in `endpoints/botcore/tests/test_gate_outcome_report_pairs.py`
  and all 31 in `endpoints/botcore/tests/test_gate_outcome_report_pairs_regressions.py`, including
  the 8 previously dropped cases after one-line `#` docstrings; all 37 `failed-otherwise` because
  the base tree lacks `report_pairs` and `world_pairs`). `botcore disk-remove-proof --repo .`
  confirmed zero orphaned proof worktrees afterward.
- Combined with the 19 other commits and planted tautology test from the earlier 2026-12-02 walk,
  all 20 commits (243 of 243 added test declarations: 51 `failed-as-expected`, 13
  `passed-without-the-change`, 179 `failed-otherwise`, 0 `could-not-replay`, 0 `timed-out`) are
  accounted for, closing the Phase 6 exit walk.

### 2026-12-02: phase 2 and phase 6 exit walks

- **Phase 2 exit walk** (`gate-outcome-collect --since-days 4 --source reviews --source runs
  --source main` on `shadow-3`, 14 requests, 2026-11-29 to 2026-12-02, reading this machine's
  local `proofs.jsonl` and `runs.jsonl` into a scratch state dir):
  - Across all 187 reviewed pull requests merged from #3333 (`2026-11-29T23:13:16Z`) onward
    (2,294 valid defects plus 278 valid `missing-test`): 0 missing reviewed-state `tree` IDs, 0
    missing defect `decision`s, and 0 `no-check` entries without a `reason`.
  - Walking valid defects in merge order from #3333 stops at 149 valid defects across 19 pull
    requests (#3333 through #3424; 187 valid findings including `missing-test`):
    - First `no-check` with its reason: #3333 finding 5 (`claim`, tree
      `784a28746919507ab1364ed6cf8115369354e9c8`, `no-check` / `judgment`).
    - First proof cited in a block without a local proof line on `shadow-3`: #3333 finding 1
      (`logic`, run `119e2f93-7e4f-43f9-bcc2-c9bb7a174210`), reported `claimed`
      (`check-unproven`).
    - First `check-added` with a `recorded` `failed-as-expected` proof: #3424 finding 4
      (`contract`, tree `5e954abbc1b440694a0c7ff988c92db21c7a5687`, run
      `a9dd8ed1-4e87-48dd-826e-f38cab3d8eac` matched in `shadow-3`'s `proofs.jsonl`), confirmed
      by `gate-outcome-report --days 4 --by class --pull-request 3424` (`check-added: 3`,
      `proof_runs: {recorded: 3, claimed: 0}`).
  - Over the whole 4-day window (`--days 4 --by class`): 388 merged pull requests (192 reviewed,
    53 unreviewed, 143 unreadable pre-rollout `no-block`), 2,404 valid defects (73 `check-added`,
    1,216 `check-unproven`, 1,078 `no-check`, 37 `deferred`, 0 `open`), and 1,119 cited proofs
    (88 `recorded` on `shadow-3`, 1,031 `claimed`). On those 2,404 valid defects,
    `checks_on_state` is 2,378 `not-run`, 25 `unknown` and 1 `passed` (`concurrency`); `not-run`
    here means no verify run or proof on `shadow-3` answered for that tree, and other machines'
    runs were not read.
  - Record hygiene check: the collected `record.jsonl` (655 lines), local `proofs.jsonl` (110
    lines) and local `runs.jsonl` (376 lines) hold zero `stdout`/`stderr`/`output`/`log`/`body`/
    `diff`/`content` fields and zero command output or file contents.
- **Phase 6 exit walk** (`report-test-changes.mjs --prove-added` on `origin/main` @ `c67e53d61`,
  `BOTCORE_PROOF_STATE` pointed at a scratch folder):
  - Ran 20 completed merged changes adding test cases across JS/TS (`node --test` and Vitest),
    Python (`pytest`) and Rust (`cargo`):
    - JS/TS scripts (`node --test`): `4045fc04d` (#3783), `17d1504c2` (#3766), `6be5aaaea`
      (#3757), `b1063e7d0` (#3764), `390ed05aa` (#3728), `bc138ef95` (#3661), `b858069b0`
      (#3658), `6ea70a250` (#3771), `68cb48ddf` (#3807), `c12bd485b` (#3815), `a482dab53` (#3781).
    - TS packages (Vitest) and mixed JS/TS + Python: `897e5a456` (#3769), `6a31bd734` (#3733),
      `9254e1904` (#3800), `519e39160` (#3774), `007284115` (#3794).
    - Python (`pytest`) and Rust (`cargo`): `5d49dcc50` (#3743), `13e9ee1f5` (#3643), `fe586d3bc`
      (#3615), `ae2871bb1` (#3564).
  - Of 243 added test declarations across the 20 commits, 235 were named and classified: 19
    commits matched every added case, while `fe586d3bc` (#3615) added 37 and reported 29. Eight
    `def test_` declarations in `endpoints/botcore/tests/test_gate_outcome_report_pairs_regressions.py`
    were omitted because `extractPythonTestCases` (`scripts/report-test-changes-proof.mjs`)
    strips from `#` before looking for the closing `"""`, so a one-line docstring containing `#`
    hides the following test until the next `"""` (filed as #3866 under #1387). Across the 235
    reported cases: 51 `failed-as-expected` (45 JS/TS, 6 Python), 13 `passed-without-the-change`
    (8 JS/TS, 3 Python, 2 Rust; regression-pin/guard cases such as #3564's two `saphyr-parser
    0.4.1` frontmatter pins), 171 `failed-otherwise` (84 JS/TS, 87 Python: 163 base-tree
    load/setup failures from names or modules the base lacks or a failed setup, plus 2 unrun
    `python/tests/test_tasks_client.py` cases in #3743 and 6 unrun
    `endpoints/botcore/tests/test_gate_outcome_report_pairs.py` cases in #3615), 0
    `could-not-replay` and 0 `timed-out`. The Markdown `### Added test proof` section was
    verified directly on `6a31bd734` (#3733), listing every added case with its file, line and
    result.
  - Planted tautology test (`it('planted tautology asserts nothing', () => {});` appended to
    `scripts/findings.test.mjs`, then restored): `report-test-changes.mjs --base origin/main
    --prove-added` reported `passed-without-the-change` with the reviewer-reason prompt.
  - Heavy-unit wall time (for "Not yet known"): four additional candidate commits hit the walk
    harness's 180–300 s script cap on a fresh proof worktree without prebuilt artifacts
    (`4f283bb9d` and `dd15baba8` C++ fresh CMake builds, `cd6767466` Umbel components Rust crate
    build, and `0622bbeb7` full `botcore-factory.yml` suite); `botcore disk-remove-proof --repo .`
    confirmed zero orphaned proof worktrees afterward.

### 2026-11-29: what the gates missed while phase 2 was built

- Two changes that each passed every gate broke the proof together, and no pull request's or
  merge group's checks turned red.
  #3252 handed Botcore's failing-test reader a log file in the system's temporary folder, and
  #3235 then confined the reader's `--file` to the call's target. From then on every real `prove`
  whose check failed, which is every proof worth recording, stopped with "the failing-test reader
  gave no answer" and recorded nothing (#3260). `ci.yml`'s TypeScript job had no `uv`, so the
  tests that call Botcore were skipped there and not failed. A session's local `pnpm verify` on a
  machine with `uv` found it. #3263 gives the reader the log on standard input, installs `uv` in
  `ci.yml` and sets `AFD_REQUIRE_TOOLS=1`, under which a missing `uv` or `cargo` fails those tests;
  the release workflow still skips them, since adding a tool there would put another action in jobs
  that can mint the npm token.
- The first review of #3263 (GPT-6.2 Astra high) found that on Node 22, the oldest in the daily
  matrix, a failing proof read as `passed-without-the-change`. It was one of three causes of the
  daily run's Node 22 failure that day (run 46283871560), beside tests in `packages/testing` and
  `defect-sweep.test.mjs`. The proof's test step now forces the spec reporter, and its tests pass
  on Node 22 and 26.
- Specimen's `pack-generated` tests timed out at 30 seconds under machine load (#3208, at load
  averages of about 60 and about 216) and failed the pre-push run of branches that do not touch
  Specimen. With timeouts elsewhere under the same load (35 to 228) and then #3260, they held
  back #3270 and #3269. #3257 makes the verdict test reuse the generator's answer (6 to 14
  seconds down to about 0.1) and gives the tests that may generate the corpus 180 seconds, three
  times the slowest run measured, with the measurements beside it.
- Every phase 2 pull request's independent review found defects that its author's tests had
  passed, and on #3211 the two providers' findings did not overlap at all. #3333 is the first
  pull request whose findings' proofs came out `failed-as-expected`, two of its fixes' tests on
  the trees its reviewers read; the findings' proofs before it had all been `could-not-replay`.
- What these show for later phases: a test that skips where a tool is missing reads as passing
  (phase 3's labels need a `skipped` that is not a pass); two changes can each be proven and
  still conflict, which only a run on their merged tree sees; and a check that fails under load
  costs other sessions' time, which a check's row should show beside its catches.

### 2026-11-25: multi-unit area counting and records-vs-source on 17 to 23 Nov (#2551)

- With records excluded from unit attribution and `last_edit`, and each commit counted in every
  unit it touches (no `several` row), 17 to 23 Nov keeps the same totals: 449 merged, 124 fix
  commits (54 touching more than one unit, down from 74; 1 records-only), 0 reverts, 196
  escapes, 25 unconfirmed, 118 with a test path.
- The top areas over 50 rows are `endpoints/loam/packages/web` (22 fix commits, 22 also other
  units, 67 escapes), `endpoints/botcore` (21, 8, 37), `endpoints/botcore/plugins/botcore-factory`
  (19, 3, 29), `foundations/fast-af/packages/violet-elements` (18, 7, 33), and `packages/server`
  (16, 15, 25).
- `last_edit` over non-record lines is read for 119 of 124 fix commits with a median of 0.7
  days (up from 0.2 days over 111 commits when records were blamed).

### 2026-11-25: the record's sizes on a whole day, and the fold on real data (#2484)

- 20 Nov, the quietest day of 16 to 24 Nov (1,063 runs listed; 22 to 24 Nov list 2,500 or
  more, as many as GitHub counts), was read whole by two collections at the default limit:
  1,000 and 186 requests. Every run's steps and every hook group step's summary are on record
  (`steps_share` and `commands_share` 1.0), so the figures below rest on all of that day's
  runs. In the five events, 1,044 finished runs: 952 passed, 34 failed, 42 cancelled, 16
  `action_required`, 75.7 wall hours, and 25 queue groups of which 6 had a failed run.
- The day's record is 1,158,673 bytes in 2,317 lines: 1,068 `run` lines (attempts) of 426
  bytes on average (470 at most), 1,052 `steps` lines of 472 (2,059), 104 `group` lines of 616
  (1,569) and 93 `shape` lines of 1,544 (6,805). Shapes are kept once for each version of a
  workflow, so a later day adds fewer. The finding on the report by check (#2482) put a day at
  2,800 to 9,000 requests for its jobs alone; this one cost 1,186 in all, about one an attempt.
- The fold, run on a copy of that record as if the day were 180 days old, gives the same
  answer to all 27 reports of the day compared (by workflow and by check, every event and each
  of the five, both sorts, and the three checks that failed most, at the largest limit). It
  makes 66 `folded-workflow` lines (1,064 bytes on average, 2,134 at most) and 1,845
  `folded-check` lines (568, 1,062): 1,262,198 bytes with the shapes, more than the day's runs.
  A check line is kept for each check and event that ran, so a folded day costs about the same
  whatever its runs, and the fold saves space only on a day busier than this one: on the 8,955
  runs listed on 23 Nov, about seven times by this day's bytes a run. At these sizes a record of 180 days of runs is
  hundreds of megabytes (about 1.2 MB a day on a quiet day), which every report reads whole.
  How much to fold, and when, is for a later piece; see "Not yet known".
- A day folds only when it is wholly collected, every machine's record was read, the checks
  known could be read and each of its lines can be made; otherwise the collection's
  `folded.not_folded` names it, why, and what mends it where something can. The hourly job
  reads seven days, so a day it left unfinished (a machine off for a week, collections stopped
  at their limit hour after hour) waits for a collection reaching it, and one 365 days old or
  more can never be read again and stays as runs. A span listed while a run was still going
  counts as listed, so such a run folds as still going, which reports warn of. Whether such
  days should fold anyway, marked as partial, is open.
- The widest answers, as the command line prints them with `--json` (and without), and as the
  local server's run tool would return the command's result dumped as JSON: by workflow,
  14,519 (13,194) and 14,725 characters at the default limit of 25, and 33,559 (30,642) and
  33,765 at 200; by check, 28,253 (26,432) and 28,459 at 25, and 200,775 (188,608) and 200,981
  at 200, twice the server's cut of 100,000. By check, 100 rows give 103,058 and 90 give
  93,631. The largest limit is now 75, where the widest answer is 79,201: room for a week's
  longer lists of checks and warnings, which this day cannot show.
- The hourly job, run once by hand (`botcore disk-run`) with scratch settings naming this
  checkout and scratch state folders, and no shared folder: skill usage `ok` (2,618 events, a
  first collection), then the gate outcome step `ok`, having fetched the default branch into
  `refs/botcore/gate-outcome/default` and collected seven days `partly`, stopped at the default
  1,000 requests. `disk-status` showed both lines and called the machine healthy. Whether the
  job collects for a week without a session asking follows the release.

### 2026-11-25: the fix-commit inventory on real data (#2483)

- A collection of 17 to 25 Nov read 148 fix commits in 8 GitHub requests and about a minute.
  For 17 to 23 Nov the inventory holds 124 fix commits of 449 commits merged, and no revert.
- 67 of the 124 carry no closing word of their own, not 68: one writes its issue as
  `lushly-dev/afd#2267`, which GitHub closes too. 8 have no number at the end of their subject,
  so their pull request cannot be read through it; GitHub names the pull request each of the 8
  merged, and through it 2 of them close issues that the subject would have missed. The
  collection reads that pull request for a subject with no number.
- 118 touch a test path, as the proposal counted. The Rust rule adds no commit: the 12 commits
  that change lines inside a Rust test module all touch a named test path too.
- Areas: with the manifests the boundary check discovers, 4 fix commits are `repository`; with
  only the units `architecture.json` lists, 21 would be, most of them Loam's, whose packages
  are units by discovery only. 74 of the 124 are `several`, and 18 of those only because they
  also edit a parent unit's provenance records or changelog (a Botcore factory fix recording
  its provenance in `endpoints/botcore`). The three areas with the most fix commits are
  `several` (74), `endpoints/botcore` (13) and `foundations/fast-af/packages/violet-elements`
  (11).
- 196 escapes and 25 unconfirmed commits; the issues ten commits close, their states and labels
  were checked by hand against GitHub and agree. Every commit's `Found-by:` is `absent`.
- The age of the last edit has a median of 0.2 days over 111 of the 124 (12 replace lines in
  more than 20 files, 1 only adds). The newest replaced line is mostly a status file,
  changelog or provenance record that every change edits: over source lines only (no Markdown,
  JSON, YAML, provenance records or test paths), the median is 1.0 day over 119 commits.
  Whether to blame source lines only is a later piece's to decide.

### 2026-11-25: the report by check on real data (#2482)

- With `ci-ok.yml` named as the verdict in a scratch configuration, the totals for 17 to 23 Nov
  are the proposal's: on pull requests 8,237 runs, 313 failed (5,680 passed, 1,315 cancelled,
  929 `action_required`, 30 passed on a later attempt), and in the queue 23 of 363 groups with
  a failed run. Without it they are 9,542 and 437, as the finding of 2026-11-24 says.
- A failed `Quality gate` step has its failing command named: in run 45393856666, a
  pull request's `ci.yml` run on 24 Nov, attempt 1's summary gives `test` failed after 194
  seconds and 18 commands passed. `process` is absent because it joined the group (#2453) after
  that run, so it counts as not run there. The run passed on attempt 2, and a run counts as its
  latest attempt, so the failure shows in the check's `examples` and not in its row until
  attempt 2's steps are read.
- A collection of 17 to 25 Nov held to 1,000 requests spent about 460 on the lists and earlier
  attempts of 25,915 runs, then read the jobs of 528 attempts that did not pass, newest first,
  and one log. Every run of 25 Nov (listed to 04:45) that did not pass has its steps, but
  `steps_share` for that day is 0.18: a passed run's steps come after every run in the window
  that did not pass. Until passed runs are read, rows by check count mostly failed and cancelled
  runs. At one request an attempt, a day here costs 2,800 to 9,000 requests for its jobs alone,
  which #2484's hourly step has to fit into the allowance.
- A deleted workflow (path `BuildFailed`, no name, created 23 Nov) keeps starting `workflow_run`
  runs, triggered by the release tags app, that fail at startup: 1,406 on 23 Nov, 4,036 on
  24 Nov and 1,388 on 25 Nov to 04:45. #2481's collection refused their nameless lines and
  dropped them; a run with no name now goes by its path and counts among other events, so the
  754 runs of other events in the finding of 2026-11-24 leave out about 1,400 of these. Why
  they start is not this plan's to answer.
- 22 and 23 Nov listed 5,150 and 8,955 runs, three to five times the other days of the week,
  and 23 Nov had 1,130 runs that did not pass, most of them cancelled.
- The generated local suites are not among the checks known yet: a local step maps to a check
  only once the generator names its origin (phase 2), so until then they would be checks of
  their own that no collected run can observe.

### 2026-11-24: the first collection of 17 to 23 Nov (#2481)

- The report by workflow on pull requests gives the nine rows of the proposal's table: runs and
  failures exactly, wall hours to the tenth (Loam 895 runs, 205.9 h, 50 failed). The figures the
  proposal gives over all workflows "but the verdict" come out of the record too (8,237 runs; in
  the queue 25 failed runs in 23 of 363 groups; 30 passes on a later attempt, 26 after failing
  and 4 after being cancelled), but the report's own `totals` count `CI verdict` like any other
  workflow: 9,542 runs on pull requests, and 30 of 363 queue groups with a failed run, since in 7
  groups only the verdict failed. Nothing in a run says that a workflow judges the others. A
  botcore setting could name it, but every section of botcore's configuration refuses a key it
  does not know, so a new key in the repository's `botcore.toml` would stop each machine's older
  botcore from reading the file. Deciding how the verdict is left out is open; until then a
  reader takes its row off. (Superseded: decided and built, see the finding of 2026-11-25.)
- GitHub drops a pull-request run's link to its pull request once the pull request is closed:
  of the 11,529 pull-request runs listed from 17 to 25 Nov, 11,208 (97%) had no pull request
  and so no base revision. A merge-queue run's base comes from its branch name and was there for
  all 9,240. The pieces that need a pull-request run's base (#2482, #2483) must read it another
  way, such as the pull request of the head revision.
- The week had 754 runs of events the report does not give rows for: 346 `workflow_run`, 327
  `issues` and 81 `dynamic`. `coverage` names them.
- The run lines of 17 to 25 Nov (25,113 lines, every run and earlier attempt, no steps) took
  10.8 MB, about 430 bytes a line. #2484 measures the record with steps and decides its folding.

## Phase 1. What ran and what merged

- The record, `gate-outcome-collect` for CI runs, and `gate-outcome-report` by workflow (#2481): merged
  in #2517. On 17 to 23 Nov it gives the nine rows of the
  proposal's table exactly; see the finding of 2026-11-24 for the verdict and the base revision.

- The checks known, the report by check with quiet and not-observed checks, and a group step's
  failing command (#2482): merged in #2535; scenarios 01 and 03 run in Botcore's
  core tests, 03's steps 3, 4 and 6 waiting on #2483. See the finding of 2026-11-25.

- The fix commits and the escapes they close, and the report by area (#2483): merged in
  #2547; scenario 02 and the three held steps of 03 pass. See the finding of 2026-11-25
  on the inventory.

- Counting fix commits in every unit they touch, and telling records from source (#2551): merged
  in #2570; see the finding of 2026-11-25.

- The hourly job's step, the record's folding and measured sizes (#2484): merged in #2568;
  the sizes of a whole day are in the finding of 2026-11-25. Open: the hourly job
  collecting on one machine for a week without a session asking, which follows the release
  and a machine's settings naming a checkout.

- The gate-outcome tests on Windows (#2520): all six files (`tests/test_gate_outcome*.py`) pass
  on the Windows machine, 233 passed and 1 skipped: the test that two shared folders of one
  machine name are not read twice, which skips where the file system does not tell `twin` from
  `TWIN`. A real collection of 27 Nov UTC into a scratch folder (60 requests, `partly`, 1,303 lines) and the
  report by workflow of that record alone (1,024 finished pull-request runs) answer, and the
  record's files hold no `\r\n`. The issue's PowerShell line `$env:BOTCORE_SKILL_USAGE_SHARED =
  ""` removes the variable rather than blanking it, so the machine settings' shared folder stays
  on: the first collection copied its record there (removed since), and the issue's report of 26
  Nov read the other machines' records. An empty value, as Git Bash's
  `BOTCORE_SKILL_USAGE_SHARED= botcore ...` sets, turns it off (`skill_usage/store.py`).

- A docs topic the command line can print (#2479): merged in #2533. `botcore docs <topic>` prints
  what the server's docs tool returns, from the same function; `botcore docs` lists the topics.

- The Botcore release that carries the commands, installed on each machine (the maintainer's):
  `lushly-botcore` 0.10.0 published 2026-11-26 (#2615); on that day one machine's settings named a
  checkout for the hourly collection. As of 2026-11-30, 0.15.0 is installed on Hero, random, the
  MacBook Air, shadow-1 and shadow-3, and on 2026-12-02 on shadow-2. Ghostwheel has no
  installed Botcore; the lane environments in its checkout run the checkout's own (0.17.0). On
  2026-12-04 random, Hero and shadow-1, the three machines that collect hourly, were all on
  0.18.0, shadow-1 first and the other two later that day (see the finding of 2026-12-04). All
  three went back to 0.15.0 on 2026-12-05 and moved together to 0.19.0 at 08:12 UTC on
  2026-12-06 (see the finding of 2026-12-06). All three are on 0.21.0 since 00:23 UTC on
  2026-12-08 (#4503; see the finding of 2026-12-08).

- Naming the verdict in this repository's `botcore.toml`: `[gate_outcome] verdict_workflows =
  ["ci-ok.yml"]` added on 2026-12-02, once no machine ran a Botcore before 0.10.0; those
  versions reject the section.

## Phase 2. Findings to checks

Order: #3180, #3182, #3183 and #3184 have no dependency on each other. #3185 and #3186 take
their lists from #3180. #3181 follows #3180, #3182 and #3183, and calls the checkout's own
Botcore, so it waits on no release. #3187 follows #3180, #3181 and #3186; #3188 follows #3180,
#3181, #3184 and #3186. The failing-test reader is listed under phase 3 in the proposal; it is
built here because the proof needs it, and phase 3 wires CI's runs to it.

- The class in the reviewer's brief, and `scripts/findings.mjs` with its snapshot, findings, block
  and body check (#3180): merged in #3211. The lists are in `scripts/findings-lists.mjs`, the
  block's format (version 1) and the record behind it in
  [findings-block.md](../../../operations/findings-block.md); the proof's slot stays `null` until
  #3181, and `prepare-pr` runs the script once #3187 lands.

- The proof, in a worktree of the reviewed state (#3181): merged in #3252, `node scripts/findings.mjs
  prove`, with its record and results in [findings-proof.md](../../../operations/findings-proof.md).
  Since #3235 confined the reader's `--file` to the call's target, the proof gives it the log on
  standard input, and `ci.yml` installs `uv` so the tests that call Botcore run there (#3260). On a planted
  branch whose two fixes came before their tests, a case added to `scripts/findings.test.mjs` and
  one added to the test module of `packages/rust/src/builtin_names.rs` were both
  `failed-as-expected`, and the working tree's hash was the same before and after; the same check
  on the fix's parent commit, as a class's example, was `failed-as-expected` too.

- Proving checks added in C++ test files (#3249): merged in #3346. `scripts/findings-cpp.mjs` maps a
  C++ test source through `CMakeLists.txt` to its CTest target, diffs added or changed cases
  (doctest, Catch2, GoogleTest), rebuilds only the affected target after the overlay, runs `ctest`
  filtered to that target with `--output-on-failure`, and verifies active cases via
  `ctest --show-only=json-v1` and `--list-test-cases` / `--gtest_list_tests`. On a planted
  `packages/cpp` defect (`version.cpp` fixed before `smoke_test.cpp`), an added failing case
  returned `failed-as-expected` (`afd_tests: planted library version check`), and an added tautology
  returned `passed-without-the-change` even when a pre-existing case in `smoke_test.cpp` failed.

- The failing-test reader in Botcore's core (#3182): merged in #3238. `botcore.failures` holds
  the reader the factory imports, and `botcore failing-tests-read` gives the proof a log's
  failing tests and why else the run failed, through `uv run --project endpoints/botcore`.

- The disk commands removing a proof's worktree (#3183): merged in #3229. The proof marks its
  worktree as it creates it (`git worktree add --lock --reason "botcore-proof pid=<pid>
  started=<seconds>"`) and calls `uv run --project endpoints/botcore botcore disk-remove-proof
  <path> --json` when it ends and `... disk-remove-proof --repo . --json` before it starts;
  `botcore docs disk` has the rules.

- `pnpm verify` recording its plan, results and the hook group's summary, and each local step's
  origin (#3184): merged in #3270. Each run that plans a step is appended to
  `<state>/afd/verify-runs/<owner>/<name>/runs.jsonl` on the machine (`plan`, `step` and `end`
  lines; `scripts/verify-runs.mjs` gives the place and every field, for #3188). Each generated
  local step built from a workflow step names it as `origin: { job, leg, step }`; `leg` is null
  for a matrix job, whose leg a collector reads from the plan's `runtime`.

- `pnpm verify --retry-failed` (#2997, the software-factory lane's `validate`): a failed step's one
  retry is recorded on a `retry` line after its `step` line, with the same fields, and the plan's
  `options` gain `retry_failed`; a step whose `retry` line passed passed, as a flake. For #3188.

- The `Found-by:` line in the fold, then in `ci-ok` (#3185): the fold merged in #3243 (`pnpm
  branch:squash` and the lane's fold refuse a landing fix without a line the inventory reads, by
  git's `%s` and `%B`); `ci-ok` merged in #3254, from the base, in the pull request and the merge
  group, for pull requests opened from 2026-11-30 on, and also asks a line for each issue a fix
  closes. The job's token reads the queue's branches: on 2026-11-30 the group for #3386, with
  #3387 queued ahead, checked both commits with no warning (run 46339704580).

- Decision files for a finding, a `Found-by:` line and a check added for a class (#3186): merged
  in #3269. `scripts/gate-decisions.mjs` writes them, checks the folder in `pnpm check` and reads
  them by area for `prepare-pr`; format 1 is in `scripts/policy/gate-decisions/README.md`. A
  check added cites the run `findings.mjs prove` made on each example, or `null`, which reads
  as unproven.

- The findings script in `prepare-pr`, the lane and `ci-ok` (#3187): step one merged in #3333.
  `prepare-pr` snapshots before each reviewer, adds each report, reads the area's decisions
  before a test is added, proves each check added and checks the body before `gh pr create`; the
  block replaces step 2's hand counts. The lane's `body_check` (`botcore.toml`) runs main's
  `check-body` on the whole body it is about to post, before the push (`body-invalid`), after
  `lane-enqueue`'s check of the cell's body file (`BODY_INVALID`), once the lane restarts.
  `check-body --pull-request` and `--merge-group` read the body from GitHub, for pull requests
  opened from 2026-12-01, from a folder holding only `findings.mjs` and `findings-lists.mjs`.
  A repair's open pull request is given the checked body. Step two: `ci-ok` runs main's
  `check-body --pull-request` and `--merge-group` from its base checkout, which now holds
  `findings.mjs`; `merge-group-contract.test.mjs` follows static imports only and names the one
  `import()` (`findings-prove.mjs`, for `prove`, which no `ci-ok` step may run): merged in #3658.
  Seen on planted #3659 on 2026-12-01: no block
  ([run](https://github.com/lushly-dev/afd/actions/runs/46547882929)) and a block that does not
  parse ([run](https://github.com/lushly-dev/afd/actions/runs/46547991271)) both fail the step,
  and a valid block passes it ([run](https://github.com/lushly-dev/afd/actions/runs/46548073546)).
- A review too long for one body (#4497; F7k's 142,991-character block): `render --parts <dir>`
  writes a header-only block, with `"parts": N` and a SHA-256 `digest` of the findings' lines that
  binds the parts to it, and N `afd-findings-part` parts the author posts as comments.
  `check-body` takes them as `--part-file`s, and `--pull-request` and `--merge-group` read only
  the author's comments; Botcore's `reviews` source joins them the same way, reading each
  pull request's comments whole in one collection, with no cost estimated ahead, and keeping only
  the number, merge time and tried reads of those left, which take turns with the listing to go
  first (`parts-failed` at the third read that records nothing). The
  lane's `body_check` is unchanged and still refuses a parts header: the lane posting the parts
  is #4506.

- The collector reading findings, proofs and decisions, and the report by class (#3188): merged
  in #3349; three points left for #3324. `gate-outcome-collect`'s `reviews` and `runs` sources and `gate-outcome-report --by
  class` and `--by decision`; scenarios 04, 05 and 11 run in Botcore's scenario tests. Two
  readings settled in building it: escapes are null, not 0, where `main` was not collected, so
  scenario 04's `later.escapes` reads null; and a proof that failed as expected leaves the check's
  other cases `unknown`, so only a verify run on the reviewed tree says the check passed.

- Hardening the findings record, `where: local` by check, and resumable PR listing (#3324):
  merged in #3499. Free-text fields in `review`, `proof` and `verify` lines resolve against the
  default branch's known checks and commands (with `covered_by` also accepting path-shaped
  repository paths) and keep `digest:<16hex>` otherwise, failing closed on write and report
  read; `gate-outcome-report --by check --where local` tallies local `pnpm verify` runs and
  adds `local / <name>` checks to `Known.ids()` without polluting CI-only `not_observed`; and
  `reviews` persists a local-only two-phase continuation cursor (`tail` then `head`, repeating
  head sweeps until one from page 1 completes uninterrupted) so a listing cut short by
  `requests` resumes without missing PRs updated in between.

- The Botcore release that carries #3182, #3183 and #3188, installed on each machine, so the
  hourly collection reads findings, proofs and decisions, and raising botcore-factory's Botcore
  floor to it (the maintainer's): released in 0.15.0 (tag `botcore-v0.15.0`; the code first
  shipped in 0.14.0, so that is the lowest floor that carries it) and, as of 2026-11-30, installed
  on Hero, random, the MacBook Air, shadow-1 and shadow-3; Ghostwheel and shadow-2 are not yet
  verified. The later dependency floor changes merged in [#4965](https://github.com/lushly-dev/afd/pull/4965)
  ([#4952](https://github.com/lushly-dev/afd/issues/4952) and [#2607](https://github.com/lushly-dev/afd/issues/2607)).

- Three `prove` results that were wrong (#3539, #3665, #3696): merged.
  - A command whose runner ran no test is `failed-otherwise`, not a catch, whatever its exit
    (#3539, in #3757): vitest, vite, jest, pytest and node:test lines that say so, and test files
    that did not load. A command run from a package's folder may name a file by its path there.
    Three narrower shapes were fixed in #3812 (#3748).
  - A step that hangs is stopped at `--timeout` (default 1800 s), with its whole process tree,
    by `taskkill /T /F` on Windows (#3665, in #3771). The check's step is recorded `timed-out`.
  - A browser or e2e test file goes to the planned step whose script runs it (#3696, in #3766).
    The script is read from its vitest configs, or from a `node --test` command that names the
    file. When no planned step runs that script, prove refuses up front and names the
    `--command`.

- The exit walk: the `valid` findings of pull requests merged after the block lands, walked to the
  end in order, at least ten and until one is `check-added` with a `recorded`
  `failed-as-expected` and one is `no-check` with its reason, each with the tree id of its
  reviewed state, what the checks had done, a disposition and a decision: completed on 2026-12-02
  (see the finding of 2026-12-02: 149 valid defects across 19 PRs, #3333 through #3424, with 0
  missing `tree` IDs or decisions, plus record-hygiene check across `record.jsonl`, `proofs.jsonl`
  and `runs.jsonl`).

## Phase 3. What changed after a failure, and what review did

Order: #3487 has no dependency on #3324 or the other phase 3 pieces. #3488 follows #3324 and
#3487. #3489 follows #3488.

- Recording lane failing test names in `runs.jsonl` (`scripts/verify-runs.mjs` and
  `botcore-factory`, #3487): merged in #3511.

- Reading CI failing test names, computing changed-file diff facts, pairing CI and local
  failure-to-pass streaks, and classifying failure labels in `gate-outcome-collect` (#3488):
  merged in #3566.

- Reporting check failure labels, catches, `findings_passed`, review comparison, and pair examples
  in `gate-outcome-report --by check` (#3489): merged in #3615; implemented in `report_pairs.py`
  and wired into `report_checks.py` and `report.py` (`failures`, `labels`, `catches`,
  `findings_passed`, `review`, `review_by_model`, `review_rates`, `coverage.named_tests_share`,
  bounded pair `examples`); scenarios 06 and 10 run in `test_gate_outcome_scenarios.py` with zero
  `WAITING` entries.

- The exit audit: every fifth pair in a real record read blind from logs and pull requests, with
  per-label agreement reported and any label disagreeing in more than one case in ten narrowed or
  removed: first reading done on 2026-12-06 (#3943; see that day's finding). `mixed` and
  `superseded` disagree because of wrong or missing facts, not because of `classify_pair`; of the
  three `tests-changed` disagreements, one is a wrong base (#4470), one unreadable and one the
  reader's error. The three causes are merged (#4549, #4579; see 2026-12-07's finding), shipped in
  Botcore `0.22.0` (#4676), and unblocked past the bare-404 job-log stop on all three collecting
  machines in `0.24.0` (#4820, carrying #4775; see 2026-12-11's finding for the rebuilt 7-day
  counts). Phase 3 is not finished: the blind re-read of every fifth pair on the rebuilt record is
  still owed and tracked in [#4933](https://github.com/lushly-dev/afd/issues/4933) under
  [#1549](https://github.com/lushly-dev/afd/issues/1549).

## Phase 4. Replay and decisions

The owner's decisions 2 and 3 were made on 2026-11-29. Order: #3490 follows #3324 (Botcore's
`decisions.py` reads format 2 beside `scripts/gate-decisions.mjs`). #3491 follows #3489 and #3490.
#3492 follows #3491.

- Format 2 gate decisions (`trigger-narrowed`, `moved-to-daily`, `kept`, `restored`, `retired`),
  workflow-change guard in `pnpm check`, `prepare-pr` step 9 owner hold, and factory lane
  `gate-change` hold (#3490): merged in #3554; implemented in `scripts/gate-decisions.mjs`,
  `scripts/gate-decisions-workflows.mjs`, Botcore's `gate_outcome/decisions.py`, `prepare-pr`, and
  `botcore-factory`.

- `gate-outcome-replay` and full `--by decision` tracking (`holding`, `kept`, `contradicted`,
  `superseded`, `due`, `since`, `undecided`), with scenarios 07 and 08 (#3491): merged in #3657;
  implemented in `gate_outcome/replay.py`, `gate_outcome/report_decisions.py`,
  `gate_outcome/collect.py` (`paths` lines), `gate_outcome/record.py`, and
  `gate_outcome/report_classes.py`; scenarios 07 and 08 run in `test_gate_outcome_scenarios.py`
  with zero `WAITING` entries.

- `triage-issues` reading contradicted and due decisions and filing sub-issues under #1387
  (#3492): merged in #3661; implemented in `scripts/triage-gate-decisions.mjs`,
  `scripts/triage-gate-decisions.test.mjs`, and `.claude/skills/triage-issues/SKILL.md` (`check`
  proposes read-only, `file` creates sub-issues under `#1387` with GraphQL `addSubIssue` readback
  and exact marker/title deduplication, skipping cleanly when no gate-outcome record exists;
  retargeted to `#1549` when `#1387` closed on 2026-12-11).

## Phase 5. Two periods and the models

- Second-window comparison (`compare_ending_days_ago`), work mix (`compare.mix`: `changes`,
  `by_type`, `by_unit`), authoring-session attribution from skill-usage (`coverage.attributed_share`
  and `coverage.models`, single-session authoring rule with `mixed`/`unknown` kept apart), and
  per-check `changes` and `catches_per_100_changes` (fold-invariant), with scenario 09 (#3493):
  merged in #3643.

## Phase 6. Every added test

- Every added test case proven against base source (`report-test-changes.mjs --prove-added` +
  `scripts/findings-prove-added.mjs`, reviewer guidance in `review-code` / `maintain-gates` /
  `prepare-pr`): merged in #3542 (#3494).

- Phase 6 exit walk (twenty merged changes that add test cases + planted tautology test):
  completed on 2026-12-02 after fixing #3866 (merged in #3879; see both 2026-12-02 findings: all
  20 commits and 243/243 added test declarations named and classified — including all 37/37 Python
  cases in `fe586d3bc` / #3615 — and the planted tautology reported `passed-without-the-change`).
