# Umbel status

Epic: [#1546](https://github.com/lushly-dev/afd/issues/1546). File new work for a phase under that phase's epic (phase 7 [#4914](https://github.com/lushly-dev/afd/issues/4914)), and work outside a phase under [#4913](https://github.com/lushly-dev/afd/issues/4913): #1546 holds GitHub's limit of 100 sub-issues less a few ([#4908](https://github.com/lushly-dev/afd/issues/4908)). Phase 6's closed step sub-issues live under [#4912](https://github.com/lushly-dev/afd/issues/4912).

Read this before anything else in the area, and update it before you end a
session that changed Umbel. It is the source of truth for progress: an agent
should never have to scan the codebase to learn what is current.

This file is the index: the phases, the steps not merged yet, the open follow-ups and the rules of the session log, whose entries are files in [sessions/](sessions/). What it held to 2026-11-23, the documents table, finished phases' detail, merged step lines, closed follow-ups and the session log, moved verbatim to the archive files [listed at the end](#archive).

## Overview

Where Umbel stands, on one screen, as of 2026-12-11. It sums up the sections below; the [Phases](#phases) table, the step lines and the [decision log](decisions.md) win where they differ.

| Phase | State | Waits for |
| --- | --- | --- |
| 0 to 4 | Done, the last on 2026-11-03 | Nothing |
| [AFD prerequisites](#afd-prerequisites) | Done but MCP prompts, as rechecked 2026-11-23 in its detail | MCP prompts, an open follow-up |
| [5. Auth and hosted](#phase-5-auth-and-hosted) | Done 2026-11-30: exit criterion met, confirmed by the owner | Nothing |
| [6. Backends](#phase-6-backends) | Done 2026-12-06: exit criterion met, confirmed by the owner | Nothing; its open follow-ups are under [phase 6](#follow-ups-phase-6-backends) |
| [7. Distribution and guides](#phase-7-distribution-and-guides) | In progress: [specification](phases/7-distribution-guides/spec.md) approved 2026-12-10; epic [#4914](https://github.com/lushly-dev/afd/issues/4914) | Its steps ([Phase detail](#phase-7-distribution-and-guides), [plan](phases/7-distribution-guides/spec.md#11-implementation-plan)); the preview binary and image [D234](decisions.md) brought forward published 2026-12-04 as `umbel-v0.1.0-preview.0`, their state in the [plan](first-hosted-install-plan.md)'s R3 line |
| [Further first-class plugins](#further-first-class-plugins) | `components` and `ideas` specified and built in plans of their own | Each plugin's own status |

- **Open now:** [phase 7's steps](phases/7-distribution-guides/spec.md#11-implementation-plan); phase 6's [open follow-ups](#follow-ups-phase-6-backends); the [other open follow-ups](#follow-ups-not-yet-issues).
- **Owner decisions open:** phase 5's [waiting on the owner](#phase-5-auth-and-hosted) is empty since D203 (2026-11-23). The [decision log](decisions.md#open-decisions) has two open: [O4, the default embedding model for knowledge search](decisions.md#open-decisions) (answered for record lanes by D166 and D167; it gates the optional lanes after phase 2), and [O1, the first external integration](decisions.md#open-decisions) (it gates the federation specification). The [first hosted install plan](first-hosted-install-plan.md#decisions-for-the-owner)'s five, F1 to F5, were decided on 2026-11-30 ([D234](decisions.md)).
- **Where a session writes:** its step's line under [Phase detail](#phase-detail), its own file in [sessions/](sessions/) ([Session log](#session-log)), and a row at the end of its area's follow-ups table for each follow-up it raises. Follow-ups: [phase 5](#follow-ups-phase-5-auth-and-hosted), [6](#follow-ups-phase-6-backends), [plugin contract](#follow-ups-the-plugin-contract-worlds-and-the-component-journal), [`components`](#follow-ups-the-components-plugin), [`ideas`](#follow-ups-the-ideas-plugin-and-its-host-records), [every other area](#follow-ups-every-other-area). The rules: [How to keep this file](#how-to-keep-this-file). History: [Archive](#archive).

## How to keep this file

- **Say exactly what is done and exactly what is not.** "Done" means merged
  to `main` with evidence linked: a pull request, a commit, a passing check.
  Anything else is "in progress" or "open" with what remains spelled out.
- **Record how you verified it**: the command or check, and the date.
- **Write down follow-ups that are not yet issues.** If a future agent must
  know it but nobody owns it yet, it goes in the follow-ups table with a date
  and who raised it. Promote it to an issue when it gets an owner, and link
  the issue here.
- **Never delete history.** Mark an entry superseded and point to what
  replaced it.
- **Every phase specification carries the same block**: state, last verified
  with date and evidence, done, not done, follow-ups. This file aggregates
  those blocks; the phase folder holds the detail (decisions D20 and D24).
- **Dates are absolute.** Never "last week".
- **A step edits its own lines and no others.** Every planned step of a phase
  in progress has one line under its phase's **Steps**, made before the step
  starts: `not started`, `in progress` with the branch or pull request, or
  done or merged with the date and the pull request. A step changes that line,
  adds its own file to the session log and, if it raises any, rows to its
  area's table in the follow-ups. It edits no other line. A
  first-class plugin's steps are in its own status file or specification.
  A blank line parts the step lines not done yet, because
  git reports a conflict when two branches change adjacent lines.
  A step that reaches the exit also updates its phase's row in the Phases
  table, which names no step as done or next. A specification outside the
  numbered phases (auth profiles, a world, the component journal) keeps its
  steps in its own status block.
- **No sentence or cell says which steps are done, not done, next or latest.**
  Read the step lines: a step can start when it is not started and the steps
  its plan's Order names for it are done. Such a summary is one line every
  step rewrites, so every open branch conflicts on it though nothing
  disagrees. The rows of the Documents and Phases tables are not added to: a
  decision goes in [decisions.md](decisions.md), a step on its own line.
- **A new row goes at the end of its area's table,** never into the table
  that ends 2026-11-18. Two pull requests from different areas then insert at
  different places. Two from the same area still insert at the same place:
  the one that merges second keeps both rows. A session's record is not a row
  but a file of its own, so two sessions never insert at one place ([#2665](https://github.com/lushly-dev/afd/issues/2665)).
- **A line stays within the limit** in `scripts/policy/doc-line-limits.json`,
  which `scripts/check-doc-lines.mjs` enforces. A longer line that was already
  here is listed there and frozen: it may get shorter, never longer. A record
  that needs more room goes in the specification, linked from its line. Git
  history keeps the wording of what was moved or shortened.
- **A frozen line is not edited.** When a frozen follow-up's status changes, add a row to its area's
  table that names the old row by its date and first words and gives the new status. A frozen
  line that has gone stale may lose the stale clause (record its new length and `sha256` in the
  policy); nothing is added to it.
- **Archive, never delete.** When finished phases' detail, merged step lines and closed follow-up
  rows outgrow a few screens, move them, verbatim, to a new
  `STATUS.archive-<year>-<month>-<part>.md` beside this file, each at most about 45 KB so one read
  holds it; list it under Archive, add it to `scripts/policy/doc-line-limits.json` and move any
  policy entry of a moved line with it; a row this file keeps rewritten keeps its cap, and its
  archived original gets the same cap. Check the move: every line this file had, counted with
  repeats, is in the index or an archive. An archived line is not edited. A session file is
  not archived: it stays in `sessions/`, and is not edited once its pull request merges.
- **The overview stays one screen and true.** It sums up the Phases table, the open work and the
  owner's open decisions, and names no step as done or next. A change to a phase's row, or to a
  decision the owner has open, changes its line in the overview in the same pull request; where
  they differ, the Phases table, the step lines and the decision log win.

## Documents

What each document's row said, to 2026-11-18, is [archived](STATUS.archive-2026-11-documents.md) with the decision ranges the table listed to D198.

- [Architecture](architecture.md), [Proposal](proposal.md) (the architecture wins where they differ), [Decision log](decisions.md), [Trajectory watch](trajectory.md), [Research](research.md), [Sources](sources.md)
- Phase specifications: [0](phases/0-host-skeleton/spec.md), [1](phases/1-plugin-contract/spec.md) with [world 1.1.0](phases/1-plugin-contract/world-1.1.spec.md) and the [component journal](phases/1-plugin-contract/component-journal.spec.md), [2](phases/2-knowledge/spec.md), [3](phases/3-memory-context/spec.md), [4](phases/4-curator/spec.md), [5](phases/5-auth-hosted/spec.md) with [auth profiles](phases/5-auth-hosted/auth-profiles.spec.md), [6](phases/6-backends/spec.md), [7](phases/7-distribution-guides/spec.md)
- Plans across phases: the [first hosted install](first-hosted-install-plan.md) (epic [#3622](https://github.com/lushly-dev/afd/issues/3622)), which keeps its own step lines and its decisions for the owner
- Plugins: [components](plugins/components/spec.md); [records host](plugins/ideas/host-records.spec.md), [ideas](plugins/ideas/spec.md) and its [review host](plugins/ideas/host-review.spec.md)

## Phases

| Phase | State | Owner | Evidence | Next gate |
| --- | --- | --- | --- | --- |
| AFD prerequisites | Done for phase 0, including step 0 of the phase 0 plan (2026-10-31), and for phases 1 to 5 but MCP prompts (rechecked 2026-11-23 in [the detail](#afd-prerequisites)) | Owner's sessions; step 0 by the phase 0 owning agent | [#523](https://github.com/lushly-dev/afd/pull/523), [#526](https://github.com/lushly-dev/afd/pull/526), [#539](https://github.com/lushly-dev/afd/pull/539), [#538](https://github.com/lushly-dev/afd/pull/538), [#555](https://github.com/lushly-dev/afd/pull/555), [#556](https://github.com/lushly-dev/afd/pull/556) and [#560](https://github.com/lushly-dev/afd/pull/560) and step 0, [#567](https://github.com/lushly-dev/afd/pull/567), merged | Later phases' rows of the prerequisites table, each before the phase that needs it |
| 0. Host skeleton | Done 2026-11-01: exit criterion met | Phase 0 owning agent | [Specification](phases/0-host-skeleton/spec.md) ([#564](https://github.com/lushly-dev/afd/pull/564)); steps [#567](https://github.com/lushly-dev/afd/pull/567), [#570](https://github.com/lushly-dev/afd/pull/570), [#572](https://github.com/lushly-dev/afd/pull/572), [#573](https://github.com/lushly-dev/afd/pull/573), [#574](https://github.com/lushly-dev/afd/pull/574), [#575](https://github.com/lushly-dev/afd/pull/575); exit run [run 41263228249](https://github.com/lushly-dev/afd/actions/runs/41263228249) | None |
| 1. Plugin contract | Done 2026-11-01: exit criterion met; `umbel.yml` [run 41298630706](https://github.com/lushly-dev/afd/actions/runs/41298630706) green on `main` at `886c3b4d` | Phase 1 owning agent | [Specification](phases/1-plugin-contract/spec.md) ([#583](https://github.com/lushly-dev/afd/pull/583), `880779ff`); step 0a: the [AFD proposal](../../../docs/features/complete/mcp-resources-skills/mcp-resources-skills.proposal.md) and [`spec/mcp-resources.md`](../../../spec/mcp-resources.md); step 0b: [#608](https://github.com/lushly-dev/afd/pull/608); step 1: [#606](https://github.com/lushly-dev/afd/pull/606); step 2a: [#610](https://github.com/lushly-dev/afd/pull/610); step 2b: [#612](https://github.com/lushly-dev/afd/pull/612); step 3: [#611](https://github.com/lushly-dev/afd/pull/611); step 5: [#613](https://github.com/lushly-dev/afd/pull/613); step 4: [#620](https://github.com/lushly-dev/afd/pull/620); step 6: [#622](https://github.com/lushly-dev/afd/pull/622); step 7: [#623](https://github.com/lushly-dev/afd/pull/623); step 8: [#624](https://github.com/lushly-dev/afd/pull/624) | None |
| 2. Knowledge | **Done 2026-11-01: exit criterion met**. Each step's pull request is in [the row as it stood](STATUS.archive-2026-11-phases-0-1.md#phases-rows-as-they-stood-on-2026-11-23) | Phase 2 owning agent | [Specification](phases/2-knowledge/spec.md) ([#625](https://github.com/lushly-dev/afd/pull/625)) | None for phase 2. Phases 3, 5 and 6 are unblocked |
| 3. Memory and context | **Done 2026-11-03: exit criterion met** ([phase detail](STATUS.archive-2026-11-phase-3-1.md#phase-3-memory-and-context)). Each step's pull request is in [the row as it stood](STATUS.archive-2026-11-phases-0-1.md#phases-rows-as-they-stood-on-2026-11-23) | Phase 3 owning agent | [Specification](phases/3-memory-context/spec.md) ([#685](https://github.com/lushly-dev/afd/pull/685)) | None for phase 3. Phase 4 is unblocked |
| 4. Curator | **Done 2026-11-03: exit criterion met** ([phase detail](STATUS.archive-2026-11-phase-4-1.md#phase-4-curator)). Each step's pull request is in [the row as it stood](STATUS.archive-2026-11-phases-0-1.md#phases-rows-as-they-stood-on-2026-11-23) | Phase 4 owning agent | [Specification](phases/4-curator/spec.md) ([#749](https://github.com/lushly-dev/afd/pull/749)) | None for phase 4 |
| 5. Auth and hosted | **Done 2026-11-30: exit criterion met**, confirmed by the owner once the leaks step 12's tests found were fixed or accepted: `umbel.yml` [run 46518194724](https://github.com/lushly-dev/afd/actions/runs/46518194724) green on `main` at `7273973a8` with its hosted exit job, and a last run (25 passed, none ignored). Each step's state is its line under [phase detail](#phase-5-auth-and-hosted) | Phase 5 owning agent | [Specification](phases/5-auth-hosted/spec.md) (approved 2026-11-04); exit tests [#3304](https://github.com/lushly-dev/afd/pull/3304) | None for phase 5 |
| 6. Backends | **Done 2026-12-06: exit criterion met**, confirmed by the owner: all eleven steps merged, and the exit suite passed in `umbel.yml`'s `backends` job on `main` on PostgreSQL 16, 18 and 19 ([run 47625645626](https://github.com/lushly-dev/afd/actions/runs/47625645626)). Step 11's line under [phase detail](#phase-6-backends) carries the evidence | Phase 6 owning agent | [Specification](phases/6-backends/spec.md) (approved 2026-11-09) | None for phase 6. Phase 7 is unblocked |
| 7. Distribution and guides | **In progress.** Step 1 ([#1931](https://github.com/lushly-dev/afd/issues/1931)): its collapse is complete with pull request 3 of 3 ([#4885](https://github.com/lushly-dev/afd/pull/4885), [follow-up row](#follow-ups-every-other-area)) | Phase 7 sessions | [Specification](phases/7-distribution-guides/spec.md) (approved 2026-12-10) | Its steps 2 to 9, after step 1; step 10, leaving preview, is the owner's release. Phase 6's exit criterion was met 2026-12-06 (phase 4's 2026-11-03, phase 5's 2026-11-30). One preview binary and image came earlier ([D234](decisions.md), 2026-11-30): `umbel-v0.1.0-preview.0`, published 2026-12-04, its state in the [first hosted install plan](first-hosted-install-plan.md)'s R3 line |
| Further first-class plugins | Unblocked 2026-11-01 (phase 2 exit criterion met). `components` and `ideas` are specified and built in steps of their own plans; each one's state is in its own status, linked from [phase detail](#further-first-class-plugins) | `components`: its owning agent. `ideas`: the Ideas plan's owning agent | [Components specification](plugins/components/spec.md); [Ideas plugin specification](plugins/ideas/spec.md) | Each plugin's own, in its status. Others: each gets its own specification (D18, D150) |

## Phase detail

Phases 0 to 4 are done: their detail is archived, with phase 5's detail and merged steps and what the Phases table said of each plugin to 2026-11-18 (see [Archive](#archive)). The AFD prerequisites stay here whole, as their row says some remain; an open phase below keeps the lines a step still edits.

### AFD prerequisites

- **State:** done for phase 0, including the two additions the phase 0
  specification puts in its step 0 (added 2026-10-31); the rows for phases 1
  to 5 remain. Last verified 2026-10-31 against `main` at `57c731d2`; the
  step 0 rows on 2026-10-31 at `045b6feb`.
- **Done:** Rust `structuredContent` and top-level `outputSchema` (the Rust
  part of #465, which stays open for Python and C++) and the per-request
  context hook (`McpServer::with_context_hook`), both merged in
  [#523](https://github.com/lushly-dev/afd/pull/523) as `77f176d3` with all
  nine checks green.
- **Done:** the Rust grouped, individual and lazy strategies, the five
  meta-tools and AFD contexts (language parity D1), merged in
  [#526](https://github.com/lushly-dev/afd/pull/526) as `03815e26` with all
  eleven checks green and the todo conformance suite at 34/34 in both MCP eras
  and with confirmations. Every route carries `structuredContent` and runs the
  context hook once per call; `grouped` is now the Rust default, which the
  owner accepted on 2026-10-31.
- **Done:** [#531](https://github.com/lushly-dev/afd/issues/531), a panic in
  the server's own request handling hanging the MCP request, fixed in
  [#539](https://github.com/lushly-dev/afd/pull/539) as `2552748c`; a
  handler's panic was already a `COMMAND_EXECUTION_ERROR` result. The hybrid
  strategy's spec step, [`spec/tool-strategies.md`](../../../spec/tool-strategies.md),
  merged in [#538](https://github.com/lushly-dev/afd/pull/538) as `977a0a35`.
- **Done:** the hybrid tool strategy (D27) in Rust,
  `ToolStrategy::Hybrid` with `McpServer::with_first_class_tools`, merged in
  [#560](https://github.com/lushly-dev/afd/pull/560) as `57c731d2` with all 25
  checks green; `tests/tool_strategies_vectors.rs` runs every case of
  `spec/tool-strategies.json` over stdio and Streamable HTTP in both MCP eras.
  Python ([#555](https://github.com/lushly-dev/afd/pull/555), `51f8d9d8`) and
  TypeScript ([#556](https://github.com/lushly-dev/afd/pull/556), `0d9720a1`)
  landed first. C++ (step 4) waits on its MCP target (parity D2, #341) and
  does not block Umbel. The [hybrid status](../../../docs/features/complete/hybrid-tool-strategy/STATUS.md)
  tracks it.
- **Done:** step 0 of the
  [phase 0 plan](phases/0-host-skeleton/spec.md#step-0-the-afd-pull-request),
  a process-shared mode for the Rust `FileJournalSink` behind the new
  `journal-file-shared` feature (D29) and `DirectClient::with_interface`
  (D34), merged in [#567](https://github.com/lushly-dev/afd/pull/567) as
  `045b6feb` on 2026-10-31 with all nine checks green (Rust fmt, clippy and
  test; Rust docs.rs build; todo conformance for TypeScript and Python, Rust
  and C++; TypeScript on Node 22 and 24; Python 3.11 and 3.12). Run locally
  first: everything `rust.yml` runs, the Rust todo backend's checks with
  `--locked`, and `pnpm check`. The spec needed no amendment.
- **Not done:** the later rows of the
  [prerequisites table](architecture.md#afd-prerequisites): resources,
  prompts and Skills over MCP (phases 1 and 2, shared with Loam), output
  budgets (phase 2; specified in step 0a, implemented in Rust in step 0b),
  the MCP approval relay in Rust (phase 4; done in phase 5 step 0d,
  2026-11-07, with the host-verified mode and `HumanRelay`), token
  verification, `scopes` and `credentials` (phase 5; done in Rust in its step
  0b, 2026-11-07) and the Rust MCP Tasks runtime (phase 5; done in its step
  0e, 2026-11-07).
  [#532](https://github.com/lushly-dev/afd/issues/532) is done (phase 5 step 0c,
  2026-11-07, in TypeScript, Python and Rust).
- **Rechecked 2026-11-23** ([#1803](https://github.com/lushly-dev/afd/issues/1803)): of the rows above only MCP prompts remain, the follow-up of 2026-11-01. Resources and Skills over MCP are done (phase 1's steps 0a and 0b: [`spec/mcp-resources.md`](../../../spec/mcp-resources.md), [#608](https://github.com/lushly-dev/afd/pull/608)), and output budgets are done in every language (2026-11-22, [its status](../../../docs/features/complete/output-budgets/STATUS.md)).
- **Note:** the hybrid strategy, resources, prompts, the Skills over MCP
  extension and output budgets are AFD-wide features; each needs a
  `docs/features` proposal, spec first, before Rust implements it (D25).

### Phase 5. Auth and hosted

- **Detail and merged steps:** [archived 2026-11-23](STATUS.archive-2026-11-phase-5-1.md#phase-5-auth-and-hosted).
- **Steps** ([plan](phases/5-auth-hosted/spec.md#16-implementation-plan); one line each, so parallel pull requests touch different lines):
  - 11, the erasure sweep: merged 2026-11-29 in [#3226](https://github.com/lushly-dev/afd/pull/3226) ([#3195](https://github.com/lushly-dev/afd/issues/3195)); the choices it made are in the [specification's amendments](phases/5-auth-hosted/spec.md#amendments-from-step-11).

  - 12, the exit: tests merged 2026-11-29 in [#3304](https://github.com/lushly-dev/afd/pull/3304) ([#3196](https://github.com/lushly-dev/afd/issues/3196)): `exit_hosted/` passes all ten points of section 14 as step 12 amended them (points 6 and 9) and the `hosted` job runs it; the leak probes found four leaks, ignored cases naming [#3295](https://github.com/lushly-dev/afd/issues/3295), [#3296](https://github.com/lushly-dev/afd/issues/3296) and [#3297](https://github.com/lushly-dev/afd/issues/3297). The owner decided on 2026-11-29 to accept the `knowledge-refresh` task notice for the exit (follow-up [#3401](https://github.com/lushly-dev/afd/issues/3401)) and to keep forget off MCP (point 9). #3296 is fixed (item 11), #3297 is fixed and #3295 accepted by the owner ([session](sessions/2026-11-29-t3-umbel-hosted-exit-leaks.md)). [#3416](https://github.com/lushly-dev/afd/issues/3416) (the gate's call record keyed by a repeatable trace id), an exit blocker by the owner's 2026-11-30 decision, is fixed. #3415 ([session](sessions/2026-11-30-t3-umbel-legacy-lane-events.md)) and #3406 are fixed; the owner confirmed the exit 2026-11-30 ([session](sessions/2026-11-30-t3-umbel-phase-5-exit.md)). The choices are in the specification's [amendments from step 12](phases/5-auth-hosted/spec.md#amendments-from-step-12) and [from #3295 and #3297](phases/5-auth-hosted/spec.md#amendments-from-3295-and-3297-what-a-sealed-caller-is-shown-of-others-events).
    - [#3406](https://github.com/lushly-dev/afd/issues/3406) was fixed by [#3550](https://github.com/lushly-dev/afd/pull/3550) (sealed callers see no other principal's trace id on record provenance). [#3430](https://github.com/lushly-dev/afd/pull/3430) removes its batch index at the source: AFD's trace ids are opaque and independent per batch item and pipeline step ([amendment](phases/5-auth-hosted/spec.md#amendment-from-3430-afds-trace-ids-are-opaque-and-independent)).

  - After the exit, asking a person in a task (AFD `tasks` 1.1, D231, [#2507](https://github.com/lushly-dev/afd/issues/2507)): done in [#3990](https://github.com/lushly-dev/afd/pull/3990); `SqliteTasks` keeps a gated task's input, store version 4, `task-record.v2` ([amendments](phases/5-auth-hosted/spec.md#amendments-from-d231-asking-a-person-in-a-task), [session](sessions/2026-12-03-lush-umbel-tasks-keeps-input.md)).

  - After the exit, a plugin's gated task (manifest version 8, D241, [#3978](https://github.com/lushly-dev/afd/issues/3978)): done in [#4102](https://github.com/lushly-dev/afd/pull/4102); a plugin's `confirm_prompt` or approval command may be `task = "optional"` and asks in its task, inline on a store that keeps no input ([amendments](phases/5-auth-hosted/spec.md#amendments-from-d231-asking-a-person-in-a-task), [session](sessions/2026-12-03-lush-umbel-plugin-gated-tasks.md)).

  - After the exit, a plugin's gated task on a task store supplied after seal ([#4050](https://github.com/lushly-dev/afd/issues/4050)): merged in [#4484](https://github.com/lushly-dev/afd/pull/4484); the host names its gated plugin tasks to its server with AFD's `McpServer::with_inline_gated_tasks`, so the testkit's stdio store and an embedder's store on `mcp_server` that keep no input serve them inline instead of failing closed ([amendments](phases/5-auth-hosted/spec.md#amendments-from-d231-asking-a-person-in-a-task), [session](sessions/2026-12-06-t3-server-gated-tasks-idempotency-cap.md)).

  - After the exit, the todo cases of a gated task on Umbel ([#3978](https://github.com/lushly-dev/afd/issues/3978)): done in [#4114](https://github.com/lushly-dev/afd/pull/4114); the todo plugin (manifest version 8) declares `todo-confirm-task` and `todo-slow-task` and makes `todo-create-batch` a task, and the todo example's `--suite tasks --mode modern` runs on `umbel-todo` over stdio in CI, `tasks-accept` and `tasks-decline` included ([session](sessions/2026-12-04-lush-umbel-todo-gated-tasks.md)).
- **Build notes:** heavy steps follow the plan's build note. Steps 5 to 12 take `umbel-testkit-idp` from
  `[dev-dependencies]`.
- **Waiting on the owner:** nothing (#3295 was accepted 2026-11-29; the review of D158 to D188 finished 2026-11-23 in [#2270](https://github.com/lushly-dev/afd/pull/2270), D203). The gateway question was decided 2026-11-09 (a separate direct address), and
  step 5b built it; step 6's rejection reason was settled by the coordinator (the person reads and confirms it).
  A library (embedder) person's `memory-confirm` was settled 2026-11-09 as a technical choice (an assurance method of
  its own, allowed only for the operator), and step 10 built it.
- **Follow-ups:** the [specification's list](phases/5-auth-hosted/spec.md#follow-ups).

### Phase 6. Backends

- **State:** done 2026-12-06, exit criterion met and confirmed by the owner; its row in the
  [Phases](#phases) table and the [specification](phases/6-backends/spec.md) carry the rest.
  Follow-ups are tracked under [phase 6's follow-ups](#follow-ups-phase-6-backends).
- **Steps** ([plan](phases/6-backends/spec.md#11-implementation-plan); one line each, made before the step starts, so parallel pull requests touch different lines):
  - 1, shapes: merged 2026-11-29 in [#3219](https://github.com/lushly-dev/afd/pull/3219) ([#3197](https://github.com/lushly-dev/afd/issues/3197)).

  - 2, traits version 4 and the embedded backend certified: done 2026-11-29 in five pull requests ([#3284](https://github.com/lushly-dev/afd/issues/3284); [session](sessions/2026-11-29-t3-umbel-store-traits-v4.md)): PR 1 [#3328](https://github.com/lushly-dev/afd/pull/3328) (traits version 4, `umbel-store-lexical`), PR 2 [#3376](https://github.com/lushly-dev/afd/pull/3376) (the embedded backend on version 4), PR 3 [#3400](https://github.com/lushly-dev/afd/pull/3400) (the task, cursor and key stores), PR 4 [#3432](https://github.com/lushly-dev/afd/pull/3432) (the event log, its trait amended) and PR 5 [#3513](https://github.com/lushly-dev/afd/pull/3513) ([session](sessions/2026-11-29-t3-umbel-conformance-suite-v4.md): suite version 4, 38 groups; the embedded backend certified with 244 cases, no failure and no skip, `cargo test -p umbel-store-embedded --test it conformance::`, 2026-11-29); see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-2).

  - 3, test clusters: merged 2026-11-29 in [#3344](https://github.com/lushly-dev/afd/pull/3344) ([#3305](https://github.com/lushly-dev/afd/issues/3305)); see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-3).

  - 4a, PostgreSQL: connections, roles, migration: merged 2026-11-30 in [#3588](https://github.com/lushly-dev/afd/pull/3588) ([#3306](https://github.com/lushly-dev/afd/issues/3306); [session](sessions/2026-11-30-t3-umbel-postgres-connections-migration.md)): `umbel-store-postgres` implements sections 4.1 to 4.5 and 4.10 with `verify-full` TLS, SCRAM channel binding, Unix-socket wire-level auth guard (`ScramOnly`/`PeerOnly`), runtime/admin separation (`backends.roles`), async-safe blocking guard wrapper, `backends.pooling`, four per-command forced RLS policies per table and idempotent schema v1 migration (`cargo test -p umbel-store-postgres`, 26 tests passing on PostgreSQL 17.11); see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-4a).

  - 4b, PostgreSQL: encryption and the keyring: merged 2026-11-30 in [#3638](https://github.com/lushly-dev/afd/pull/3638) ([#3307](https://github.com/lushly-dev/afd/issues/3307); [session](sessions/2026-11-30-t3-umbel-postgres-encryption-keyring.md)): `umbel-store-postgres` implements sections 4.6 and 4.7 with XChaCha20-Poly1305 sealing, 64/256-byte padding, HKDF/HMAC lookups, canonical JSON row mirrors for all 15 mirrored tables, `Pkcs11KeyService` (`cryptoki` 0.12.1 + SoftHSM) and `testkit`-gated `TestKeyService`, `PostgresKeyring` (`umbel_keyring` v1, forced RLS, `pg_control_system()` separation, 30s generation cache, root rotation, period destruction) + `FilesKeyring`, and 4-step crash-safe `PgKeyAdmin` + `RotationLease` passing `#3513`'s conformance `rotation` group (5 cases, `Hooks::sealed_under`, `SIGKILL` child) against PostgreSQL + SoftHSM; see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-4b).

  - 4c, PostgreSQL: documents and graph: in PR [#3653](https://github.com/lushly-dev/afd/pull/3653) ([#3308](https://github.com/lushly-dev/afd/issues/3308); [session](sessions/2026-11-30-t3-umbel-postgres-documents-graph-admin.md)): `umbel-store-postgres` implements `PgDocumentStore`, `PgGraphStore`, `PgSpaceAdmin` and `PgSpaceSnapshot` (`space.rs`, `documents_codec.rs`, `documents.rs`, `records.rs`, `graph.rs`, `archive.rs`, `admin.rs`), adds `SpaceShow.id_cache_size`, passes all 9 step-4c conformance groups (`documents`, `records`, `changes`, `envelope`, `access` with the one expected `index` skip, `graph`, `admin`, `archive`, `rotation`) against separate PostgreSQL clusters and SoftHSM (`Pkcs11KeyService`), and passes `canary.rs` (raw `PGDATA` heap, `pg_wal` and `pg_dump` scan with 3-offset base64/base64url checks and positive controls against separate PostgreSQL clusters with `TestKeyService`); see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-4c).

  - 4d, PostgreSQL: index: in PR [#3668](https://github.com/lushly-dev/afd/pull/3668) ([#3309](https://github.com/lushly-dev/afd/issues/3309); [session](sessions/2026-11-30-t3-umbel-pg-lexical-index.md)): `umbel-store-postgres` implements `PgDirectory` and `PgIndex` (`index/{mod,directory,storage,storage_gc,codec,locks,cache}.rs`) with 1 MiB portal-streamed sealed chunks, CAS on `index_meta.generation`, dedicated-connection `INDEX_WRITER_LOCK` with orphan reconciliation, mode-`0700` anchored local plaintext cache with file-backed `CachedFileHandle` + retirement gate + startup cleanup, PostgreSQL-clock 10-minute deferred deletion + idle purge maintenance, `PgSpaceAdmin` `show`/`check`/`retire` wiring, `canary.rs` index canaries, `tests/it/{cache,cache_hardening}.rs` (18 tests), and all 11 step-4c/4d conformance groups (`index`, `exactness`, and `access::the_index_honours_the_reader_filter`, zero skips) against PostgreSQL + SoftHSM; prefix-timing measured on real `eval::fixture` and hosted-exit corpora (D232 keeps both backends invariant at 0 hidden terms visited; no extra per-filter term lists needed); see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-4d).

  - 4e, PostgreSQL: memory: **done** on 2026-11-30 ([#3310](https://github.com/lushly-dev/afd/issues/3310), [#3677](https://github.com/lushly-dev/afd/pull/3677), `ae4c84c`; [session](sessions/2026-11-30-t3-umbel-postgres-memory.md)): `umbel-store-postgres` implements `PgMemoryStore` (`src/memory/`), per-record keys with D82 AD v1/v2 compatibility, partition-keyed lookups and padded terms/prefixes, bounded 512-partition chunked recall/list, forget, keyless blind `memory-erase` with atomic `memory_erasure_outbox` commit, atomic per-record memory rotation (`rewrap_memory_units`, including pending rows) and memory archive export/import, passing all 11 memory conformance groups (55 cases, 0 skips) plus memory-enabled `admin`/`archive`/`rotation` (17 cases, 0 skips; cross-schema restore conformance binds pending rows through `testkit`'s `carry_memory_keys_after_import`, with production pending-row binding deferred to step 6 `store-restore`) against separate PostgreSQL clusters and SoftHSM (`Pkcs11KeyService`), `memory_lookup.rs` and memory `canary.rs`; exit-scale recall measured cache-free at 72–177 ms median on 5,000 records (no host recall cache added); see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-4e).

  - Record lane on PostgreSQL ([#3655](https://github.com/lushly-dev/afd/issues/3655)): merged 2026-12-01 in [#3685](https://github.com/lushly-dev/afd/pull/3685) (`eb120fa`; [session](sessions/2026-12-01-t3-postgres-record-lane-methods.md)): upgrades PostgreSQL space schema to v2 (30 tables: 9 shared, 17 access-checked, 4 privileged; 25 epoch-bearing), implements all 12 `DocumentStore` record-lane methods (`src/lane/`), atomic 6-table lane-unit rotation, archive export/import, `check()` verification, v1→v2 migration, 30-table RLS, 12 record-lane canaries, and conformance groups `lane`, `standing`, `matching` and `quota` (60 cases, 0 skips) against PostgreSQL + SoftHSM; see the [specification's amendments](phases/6-backends/spec.md#amendments-from-3655-postgresql-record-lane-schema-v2).

  - 4f, PostgreSQL: certified: merged 2026-12-01 in [#3688](https://github.com/lushly-dev/afd/pull/3688) ([#3311](https://github.com/lushly-dev/afd/issues/3311), [D235](decisions.md), [session](sessions/2026-12-01-t3-umbel-pg-certify-step-4f.md)): splits certification into `CertificationScope::{Space, Full}` (`scope` in `certification.v1.json`), keeping embedded at `Full` (38 groups, 245 cases) and certifying PostgreSQL at `Space` scope (all 30 space groups, 211 cases, 0 failures, 0 skips, including `concurrency`, `durability`, `instances` and `crash`) as the runtime role against PostgreSQL + SoftHSM, with step 9 ([#3317](https://github.com/lushly-dev/afd/issues/3317)) raising PostgreSQL to `Full`; adds `store-postgres/tests/it/differential.rs` (2,000 docs, 5,000 memories, 5,000 knowledge queries on all four passes plus memory recalls across five readers — clean & split-memory: 100 seeded + 3 targeted by default or 5,000 seeded + 3 targeted on scheduled/manual `--release` runs; split-docs: 7 seeded + 3 targeted; cold split-index: 3 targeted — plus equal 220-query `knowledge-eval` reports cleanly, mid-rotation, and after a mid-rotation `knowledge-index` rebuild passing `eval::gate::check`), ports FTS5 `snippet()` windowing and phrase boundaries to `PgMemoryStore`, and adds the scheduled `--release` 5,000-recall step to `umbel.yml`'s `backends` job (PG 16, 18, 19); see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-4f).

  - 5, the host: backends per space: in PR [#3693](https://github.com/lushly-dev/afd/pull/3693) ([#3312](https://github.com/lushly-dev/afd/issues/3312); [session](sessions/2026-12-01-t3-umbel-host-backends-step-5.md)): feature-gates `store-postgres` off default builds, wires per-space PostgreSQL hosting (`src/backends/{mod,postgres,cert,doctor}.rs`) with per-instance private index cache roots, `open_pkcs11_serialized`, `STORE_BACKEND_UNCERTIFIED`, `KEYRING_UNAVAILABLE`, `mac` + plain-column tamper checks (`STORE_CORRUPT`), runtime-role keyring separation for all declared backends at start (`check_backends_at_start`, `http_router`, `http_server`, `loam-os`, middleware), D235 `Space` vs `Full` scope enforcement, CLI-only/operator-only `store-init` and `store-certify` (`umbel store certify --child`, 30 groups / 211 cases, 0 skips, fallible scratch cleanup), all 14 `backends.*`/`keyring.*`/`store.epochs` doctor checks (read-only naming-key load, backup age, SoftHSM refusal outside `testkit`), operator-only `workspace-show`/`store-show` backend & erasure-horizon fields, physical backup/restore PG guards, `tests/it/{doctor_backends,certify}.rs`, and `umbel.yml` `backends` CI parity; see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-5).

  - 6, archives: in PR [#3706](https://github.com/lushly-dev/afd/pull/3706) ([#3315](https://github.com/lushly-dev/afd/issues/3315); [session](sessions/2026-12-01-t3-umbel-space-archives-step-6.md)): switches `store-backup` to portable `space-archive.v1` directories (`src/archive/`, `0700`/`0600`, `O_NOFOLLOW`, `NOREPLACE`, 32 MiB / 512 MiB `graph.jsonl` line caps, `keys: "excluded"`, plaintext disclosure) across embedded and PostgreSQL spaces, implements streaming cross-backend `store-restore` across all four directions (`embedded↔embedded`, `embedded↔postgres`, `postgres↔postgres`) with in-process memory key rewrapping, AD v2→v1 re-sealing, D83 destroyed-key handling, production PG pending-row binding (`_pendingArchiveDigest` guard, marker-only keyfile erasure), `KEYRING_EPOCH_MISSING`, atomic digest verification, `knowledge-index` rebuild, and D214 embedded compatibility; closes step 6's two 2026-11-29 follow-ups (streaming embedded digests/import and crash-safe `meta.import_in_progress`; follow-up [#3701](https://github.com/lushly-dev/afd/issues/3701) embedded schema v3 completed, follow-up [#3702](https://github.com/lushly-dev/afd/issues/3702) remaining under `#1546`); adds `tests/it/archive/` wired into `umbel.yml`'s `backends` job; see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-6).

  - 7, moves: in stacked PRs [#3971](https://github.com/lushly-dev/afd/pull/3971), [#3981](https://github.com/lushly-dev/afd/pull/3981), [#3984](https://github.com/lushly-dev/afd/pull/3984), [#3991](https://github.com/lushly-dev/afd/pull/3991), [#3998](https://github.com/lushly-dev/afd/pull/3998), [#4001](https://github.com/lushly-dev/afd/pull/4001), and `t3/umbel-step7-p7-move-tests-docs` ([#3319](https://github.com/lushly-dev/afd/issues/3319), [D240](decisions.md), [session](sessions/2026-12-03-t3-umbel-space-moves-step-7.md)): implements online crash-safe space moves across embedded and PostgreSQL (`store-move`, `store-move-abort`, `store-move --state`), D240 single-file embedded `move.json` with unified `move_gate` and post-rename durability barriers, PostgreSQL `umbel_meta.moves` HMAC-authenticated records and streaming move channel, open-time reconciliation and `spaces.moves` doctor checks, and the full `tests/it/moves/` regression suite (56 tests across `lifecycle`, `crash`, `edges`, `auth_and_recovery`, `pass2`, `pass2b`, `pass3`–`pass13`); see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-7).

  - 8, operations: complete in 5 stacked PRs ([#3316](https://github.com/lushly-dev/afd/issues/3316)): PR 1 ([#3742](https://github.com/lushly-dev/afd/pull/3742), merged as `ae5fd61`) adds `PgClock`, delayed `TestKeyService` destruction, admin root/host rotation, and `rekey_on_demand` / `maintenance_cycle`; PR 2 ([#3994](https://github.com/lushly-dev/afd/pull/3994)) adds read-only `pg_dump` / pool / `files` keyring backup verification and conditional `record_backup_verified_if_current`; PR 3 ([#4000](https://github.com/lushly-dev/afd/pull/4000)) adds the `umbel serve` background rotation/destruction scheduler; PR 4 ([#4013](https://github.com/lushly-dev/afd/pull/4013)) adds CLI-only/operator-only `store-rekey` (spaces, `@state`, `destroyBefore` preview/confirm, shared `host-keys:sealed` anchor transition, live `http.token` reload); PR 5 adds `store-root-rotate` (including `#3756` `@state` `state_lookup` rotation/retirement), `store-keyring-verify`, `erasure_horizon*.rs`, and `umbel.yml` CI wiring; see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-8).

  - 9, shared deployments: done across three PRs ([#3317](https://github.com/lushly-dev/afd/issues/3317), [D235](decisions.md); [session](sessions/2026-12-01-t3-umbel-shared-deployments-step-9.md)): PR 1 ([#3756](https://github.com/lushly-dev/afd/pull/3756)) adds all eight PostgreSQL `umbel_store::state` stores (`store-postgres/src/state/`, 14 `@state` tables with forced RLS, canonical mirrors, 4-step rotation, `state_lookup_prev` fallback, `StateClockMode::Database`) and raises PostgreSQL certification from `Space` to `Full` (38 groups, 249 cases, 0 failures, 0 skips against PostgreSQL + SoftHSM with `umbel_meta.certify_scratch` crash recovery); PR 2 ([#3986](https://github.com/lushly-dev/afd/pull/3986)) adds `deployment.instances = "shared"`, in-memory keyring host keys, multi-instance startup/doctor guards, serving leases with per-connection authority fences, and `store-rebind --state`; PR 3 adds `KEYRING_SCHEMA_VERSION = 3` (`umbel_keyring.move_reservations` behind `SECURITY DEFINER` state-machine functions with zero direct runtime table grants), authority-verified `inspect_state_move_ownership`, and CLI-only/operator-only `store-move --state --to <backend>` + `store-move-abort --state` (verified by counts and canonical SHA-256 digests with atomic staged-unlink recovery and handle-bound Windows deletion); see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-9).

  - 10, store-held collections: done in [#3763](https://github.com/lushly-dev/afd/pull/3763) ([#3318](https://github.com/lushly-dev/afd/issues/3318); [session](sessions/2026-12-02-t3-umbel-store-held-step-10.md)): `source = "store"` acts; see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-10). Revision-based compare-and-set (`Expect::Rev`) closed [#3776](https://github.com/lushly-dev/afd/issues/3776) ([session](sessions/2026-12-02-t3-umbel-bug-sweep-store-certify.md)).

  - 11, the exit: in four stacked PRs ([#3320](https://github.com/lushly-dev/afd/issues/3320), [D242](decisions.md), [D243](decisions.md); [session](sessions/2026-12-04-t3-umbel-phase6-backends-exit.md)): PR (a) [#4172](https://github.com/lushly-dev/afd/pull/4172) (startup preflight and keyring RTTs), PR (b) [#4190](https://github.com/lushly-dev/afd/pull/4190) (PG rate-limit window digest cache), PR (c) [#4207](https://github.com/lushly-dev/afd/pull/4207) (D242 journal group commit + `FOR KEY SHARE` non-journal writes), and PR (d) [#4209](https://github.com/lushly-dev/afd/pull/4209), merged 2026-12-05 as `4649467` (`first-party/tests/it/exit_backends/` 8/8 passing in `--release` on macOS PostgreSQL 17.11 — 64-caller `plugin-list` throughput **782.5–817.4 cmd/s** (`--test-threads=1`, best case for D242 group commit) — wired into `umbel.yml`'s `backends` job with `--test-threads=1` + unchanged `exit_hosted::` in `--release`, plus `UMBEL_CERTIFICATION_OUT` on `knowledge`); green on `main` (PostgreSQL 16, 18, 19) once [#4370](https://github.com/lushly-dev/afd/pull/4370) fixed the per-call limit-window digest the exit test exposed ([#4341](https://github.com/lushly-dev/afd/issues/4341)); see the [specification's amendments](phases/6-backends/spec.md#amendments-from-step-11). On Linux CI runners the test fails below 200 cmd/s and warns below the 300 target (D243; [#4390](https://github.com/lushly-dev/afd/issues/4390), [#4476](https://github.com/lushly-dev/afd/issues/4476)).

  - 11, rate-limit commits (follow-up, [D244](decisions.md); [session](sessions/2026-12-06-t3-umbel-limit-async-commit.md)): in [#4475](https://github.com/lushly-dev/afd/pull/4475). Profiling exit point 5 on PostgreSQL 16 showed rate-limit admissions, not the journal, bounded throughput; `limit_hits` and `limit_bytes` now commit with `synchronous_commit = off` for their own transaction, and the verified window caches are scoped to a server start marker so crash recovery cannot leave them trusting reused transaction ids. Verified 2026-12-06: `store-postgres` `limits_async_commit::`, `limits_window::`, `state_hardening::`, `event_batching::` (22 passed, PostgreSQL 16.15).

### Phase 7. Distribution and guides

- **Epic:** [#4914](https://github.com/lushly-dev/afd/issues/4914) (specification approved 2026-12-10 in [#4519](https://github.com/lushly-dev/afd/pull/4519), [spec](phases/7-distribution-guides/spec.md), decisions [D254 to D269](decisions.md)).
- **Steps** ([plan](phases/7-distribution-guides/spec.md#11-implementation-plan); one line each, made before the step starts, so parallel pull requests touch different lines):
  - 1, collapse and migrator ([#1931](https://github.com/lushly-dev/afd/issues/1931), under [#1732](https://github.com/lushly-dev/afd/issues/1732)): merged 2026-12-11 — fixtures ([#4650](https://github.com/lushly-dev/afd/pull/4650)) and PRs 1–3 ([#4836](https://github.com/lushly-dev/afd/pull/4836), [#4869](https://github.com/lushly-dev/afd/pull/4869), [#4885](https://github.com/lushly-dev/afd/pull/4885) as `9613704fc`).

  - 2, release binary loaders, `umbel-hook --version`, `serve --init-if-empty`, crate inventory ([#4916](https://github.com/lushly-dev/afd/issues/4916)): merged 2026-12-12 in [#5000](https://github.com/lushly-dev/afd/pull/5000) ([session](sessions/2026-12-12-t3-umbel-p7-step2-4916.md)): `umbel-first-party` turns on `component` and `mounted` and sets `with_server_identity`, stdio mounts are refused in `oauth`/`gateway` with `PLUGIN_MOUNT_UNSANDBOXED` (D262), `umbel-hook` aligns version with `umbel-first-party` and adds `--version`/`-V` (D261), `serve --stdio --init-if-empty` initializes empty/missing explicit dirs and refuses non-empty dirs with `WORKSPACE_NOT_EMPTY`, `umbel-release-build.yml` enables `store-postgres` (D263), and the six unlisted crates get quarantined inventory and architecture units.

  - 3, release matrix, archives, two-platform image and attestations ([#4917](https://github.com/lushly-dev/afd/issues/4917)): implemented 2026-12-12 in [#5006](https://github.com/lushly-dev/afd/pull/5006) ([session](sessions/2026-12-12-t3-umbel-p7-step3-4917.md)): adds `scripts/release/umbel-targets.json` (single source of truth for Linux x86_64/AArch64, universal macOS, and Windows x86_64 gated on step 4), updates `pack-umbel-release.py` and `release-native.py` for `umbel-<version>-<target>` archives with both binaries, per-target binary format checks (ELF x86_64/AArch64, Mach-O universal, PE32+ x86_64), combined `SHA256SUMS`, and two-platform OCI index (`linux/amd64` + `linux/arm64`) verification, adds MCP server-name label and `EXPOSE 7410` to `Containerfile`, updates `umbel-release-build.yml` (native + container smoke including both macOS slices, hello wasm32-wasip2 load, size/timing summary) and `publish-umbel.yml` (`skopeo` multi-arch push + `actions/attest` with `push-to-registry: true`); Linux x86_64 measurements: `umbel-first-party` 171.20 MiB, `umbel-hook` 1,052.1 KiB, archive 51.10 MiB, hello component compile+call median 113.8 ms (< 1 s threshold).

  - 4, Windows readiness ([#4918](https://github.com/lushly-dev/afd/issues/4918), [D265](decisions.md)): merged 2026-12-12 in [#5005](https://github.com/lushly-dev/afd/pull/5005) ([session](sessions/2026-12-12-t3-umbel-p7-step4-4918.md)): narrows Windows ACLs (protected owner-only DACLs for `SYSTEM`, `Administrators` and current user) on key files, `http.token`, embedded stores, backups/restores, collapse rewrites and space archives; checks `keys.present` and `stores.memory_modes` on Windows; handles `Ctrl+C` and `Ctrl+Break` in `serve` with a Windows `serve --http` console-interrupt test; enables `umbel.yml`'s `windows` workspace suite (minus PostgreSQL) on pull requests and merge groups; documents D225's Windows `state/` real-time scanning exclusion in `README.md`.

  - 5a, SDK packaging and `umbel_sdk::testing` ([#4919](https://github.com/lushly-dev/afd/issues/4919)): merged in [#4999](https://github.com/lushly-dev/afd/pull/4999) (WIT worlds moved to `sdk/wit/`, `version` added beside `path` for `umbel-store`/`umbel-sdk`/`afd`, `umbel_sdk::testing` behind `testing`, `plugin-isolation` covers `sdk/wit`, and `cargo package` checks wired in `umbel.yml`; [session](sessions/2026-12-12-t3-umbel-p7-step5a-4919.md)).

  - 5b, scaffold dependencies, compiled host binary, `plugin new`/`check` fixes and `hello` ([#4920](https://github.com/lushly-dev/afd/issues/4920)): host/template half in [#5004](https://github.com/lushly-dev/afd/pull/5004) ([session](sessions/2026-12-12-t3-umbel-p7-step5b-4920.md)): pinned release-tag scaffold dependencies, compiled `host/` binary (`umbel-<id>`), single-manifest component scaffold via `umbel_sdk::testing`, runnable mounted starter server, workspace-free `plugin new`/`check`, kind-aware `grants` check, and README/spec fixes (`hello` README + manifest in separate plugin-only PR).

  - 5c, `crates-tag` dry-run route and inventory units ([#4921](https://github.com/lushly-dev/afd/issues/4921)): merged 2026-12-12 in [#5003](https://github.com/lushly-dev/afd/pull/5003) (`umbel-store` `0.1.0` and `umbel-sdk` `0.2.0` admitted on `crates-tag` with `publish = ["crates-io"]`, `release-native.py` tracks and `publish-rust.yml` generalized to `rust-v*`/`umbel-store-v*`/`umbel-sdk-v*` with read-only `package` isolation and expiring `PENDING_FIRST_PUBLISH` maturity guard, dry-run verified with real `cargo package` receipts; [session](sessions/2026-12-12-t3-umbel-p7-step5c-4921.md)).

  - 6, host skills, reserved names and `skill-profiles` export ([#4922](https://github.com/lushly-dev/afd/issues/4922)): implemented 2026-12-12 in [#5032](https://github.com/lushly-dev/afd/pull/5032) ([session](sessions/2026-12-12-t3-umbel-p7-step6-4922.md)): embeds `setup-umbel` (renamed/moved from `skills/setup-local/`) and `build-umbel-plugins` inside `endpoints/umbel/src/skills/` served across MCP Skills/resources, `skill-list` (with new `origin` field), and `skill-export` (`.umbel-origin.json` with binary version) in every space and `auth.mode`, pins `build-umbel-plugins` guide URLs to `release_tag`, adds `[skills] host = false` to `workspace-config.v10`, reserves `setup-umbel`/`build-umbel-plugins` (`SKILL_NAME_RESERVED` at load, `plugin check`, and `doctor`) and the `umbel` host domain, and extends `skills/exports.json`, `scripts/skill-profiles.mjs`, `alfred/src/alfred/skill_profiles.py`, and `scripts/ci/workflow-graph.mjs` for `umbel` as a second canonical skill owner projecting `build-umbel-plugins` into `.claude/skills/` within the 7,300-char listing budget.

  - 7, newcomer guide, generated references and guide-walk CI job ([#4923](https://github.com/lushly-dev/afd/issues/4923), [D255](decisions.md), [D257](decisions.md)): in progress on branch `t3/umbel-p7-step7-4923` ([session](sessions/2026-12-13-t3-umbel-p7-step7-4923.md)): authors the 9 prose pages under `docs/guides/` (`README`, `install`, `quickstart`, `component-plugins`, `compiled-plugins`, `mounted-servers`, `packs-and-skills`, `connectors`, `deploy` without step 8 discovery/bundle parts), adds `umbel guide reference dir=<path>` (behind `testkit`) generating `docs/guides/reference/{manifest,grants,errors}.md` with `UMBEL_UPDATE_GUIDES=1` parity and README `rust-toolchain.toml` check (`tests/it/guide_references.rs`), replaces `README.md`'s stale plugin/deployer/grants sections with pointers to `docs/guides/`, adds `first-party/tests/it/guide_walk.rs` (marker, `not-run` allowance with `quickstart.md = 0`, §6.3 `build-umbel-plugins` link/command cross-check, offline & networked `UMBEL_GUIDE_WALK_RELEASE` execution), and wires the `guides` job and `endpoints/umbel/docs/guides/**` path filter in `umbel.yml`, `workflow-graph.mjs`, and `sync-ci.mjs`.

  - 8a, AFD first — `spec/server-card.md` and Rust `ServerCard` ([#4924](https://github.com/lushly-dev/afd/issues/4924)): merged 2026-12-11 in [#4936](https://github.com/lushly-dev/afd/pull/4936) as `5f54ae694` (`spec/server-card.md`, vendored SEP-2127 schema, `spec/vectors/server-card.json`, and Rust `McpServer::with_server_card` across `server` and `server-auth`).

  - 8b, Umbel server card, `ai-catalog.json`, `server.json`, bundle build and non-preview publish path ([#4925](https://github.com/lushly-dev/afd/issues/4925), [D256](decisions.md), [D266](decisions.md), [D267](decisions.md), [D268](decisions.md)): merged 2026-12-13 in [#5100](https://github.com/lushly-dev/afd/pull/5100) ([session](sessions/2026-12-13-t3-umbel-p7-step8b-4925.md)): adds `[discovery]` (`server_card`, `catalog`) to config v10, AFD `McpServer::with_server_card` and `/.well-known/ai-catalog.json` in `oauth` mode (`tests/it/discovery.rs`), `first-party/server.json` with vendored `2025-12-11` schema and `mcp-publisher` workflow guard, `.mcpb` bundle build/inspect (`manifest 0.3`, `mcpb validate` + `mcpb info`) and `registry-dry-run` in `umbel-release-build.yml`, non-preview `:latest` and cosign-verified `registry` job in `publish-umbel.yml`, and docs in `deploy.md` and `docs/operations/platform-releases.md`.

  - [Preview preparation](sessions/2026-12-13-fm-umbel-preview1-1213.md) for `0.1.0-preview.1` includes Windows in [PR #5137](https://github.com/lushly-dev/afd/pull/5137). Publishing still requires the owner.

  - 9, phase 7 exit ([#4926](https://github.com/lushly-dev/afd/issues/4926)): not started (blocked on steps 2–3, 5a–7, 8b, plus step 4 or Windows exclusion; owner tags preview).

  - 10, leave preview as `0.1.0` beta ([#4927](https://github.com/lushly-dev/afd/issues/4927)): not started (blocked on step 9; owner decision and tag).
- **Follow-ups:** the [specification's list](phases/7-distribution-guides/spec.md#13-follow-ups).

### Further first-class plugins

- **What the Phases table gave each plugin to 2026-11-18:** [archived 2026-11-23](STATUS.archive-2026-11-phase-5-2.md#further-first-class-plugins).
- **Where each plugin's steps are:** `components` in the
  [Component Briefs status](../../../docs/features/complete/component-briefs/STATUS.md) and the
  [components specification](plugins/components/spec.md)'s amendments; `ideas` in the
  [Ideas status](../../../docs/features/complete/ideas/STATUS.md). A plugin's step edits those and adds
  its file to the session log, not a row to the Phases table.

## Retrieval benchmark

Figures from [`umbel-bench`](../bench/README.md) ([#3697](https://github.com/lushly-dev/afd/issues/3697)):
retrieval recall at k through the served commands, never answer accuracy, and not set beside anyone's.
A record is a line of its own here, added by the pull request that ran it.

- **To reproduce:** download each dataset as the README's Datasets section says, then from
  `endpoints/umbel/` run `cargo build --release --locked -p umbel-first-party` and
  `cargo run --release -p umbel-bench -- run --dataset <id> --umbel target/release/umbel-first-party`,
  adding `--split held-out` for held-out (the README's Commands). Each run prints its counts and
  writes its report, with per-question or per-pair ranks on dev, to the cache directory.

- **What every run below shares, unless its record says otherwise:** split version 1, lane `words` (every match answered `meaning`
  `off` and `bandsOn` `words`), no model, and one release `umbel-first-party` built from
  `8446911c5`, SHA-256 `580c9a4ee1a93586908b55bfb5170b527ff3810738d1443f0e8ece6524c5e654`, on
  Linux x86-64 with 20 cores. Counts are hits over n. Each held-out run is a line of
  [`held-out-runs.jsonl`](../bench/held-out-runs.jsonl), none showed failures, and nothing was
  tuned after one. Slice 4 ran the harness at four commits: `8446911c5` on `main`, and
  `f7a0f2d84`, `2976346a3` and `07ed829d0` on its branch, which share `8446911c5`'s host sources
  and which [#4011](https://github.com/lushly-dev/afd/pull/4011) folds into the commit it lands with
  the same harness sources; that commit also carries `main`'s later host changes, which no run
  here measured. Recorded 2026-12-03.

- **`memory-recall`, `longmemeval-s`, dev** (dataset `d6f21ea9…c3a442`, harness `f7a0f2d84`):
  95 questions scored, 5 abstentions counted. At 1: 77 (0.8105); at 5: 90 (0.9474); at 10: 93
  (0.9789). 4,488 sessions captured, 25 flagged, 23 redactions; 7 minutes.

- **`memory-recall`, `longmemeval-s`, held-out** (harness `8446911c5`, whose `memory-recall`
  code slice 4 does not change): 375 questions scored, 25 abstentions counted. At 1: 335
  (0.8933); at 5: 366 (0.9760); at 10: 372 (0.9920). At 10 by type: knowledge-update 58 of 58,
  multi-session 95 of 96, single-session-assistant 45 of 45, single-session-preference 22 of 24,
  single-session-user 51 of 51, temporal-reasoning 101 of 101. 17,931 sessions captured, 132
  flagged, 105 redactions; 25 minutes.

- **`ideas-match`, `paws-wiki`, dev** (dataset `9d3a9468…b6ba3d`, harness `f7a0f2d84`): a
  haystack of 4,961 ideas; 8 identical pairs counted, not scored; 3,034 sightings scored.
  Paraphrase, 3,531 pairs: at 1: 956 (0.2707); at 5: 3,529 (0.9994); at 10: 3,531 (1.0).
  Distinct, 4,461 pairs, where the partner appears: at 1: 1,304 (0.2923); at 5: 4,455 (0.9987);
  at 10: 4,461 (1.0), 3,535 of them `likely-same` and 926 `related`. 35 minutes.

- **`ideas-match`, `paws-wiki`, held-out, superseded by the run from `main` below** (harness
  `2976346a3`, a branch commit `main` never holds; its line in `held-out-runs.jsonl` stays): a haystack of 4,947 ideas; 14
  identical pairs counted, not scored; 3,045 sightings scored. Paraphrase, 3,526 pairs: at 1:
  969 (0.2748); at 5: 3,526 (1.0); at 10: 3,526 (1.0). Distinct, 4,460 pairs, where the partner
  appears: at 1: 1,293 (0.2899); at 5 and at 10: 4,460 (1.0), 3,639 of them `likely-same` and
  821 `related`. 32 minutes. Words alone find a PAWS partner almost always, but rank a distinct
  partner first as often as a paraphrase's and put most distinct partners in `likely-same`:
  this is the false nearness the `fused` run (slice 5) is to be compared on.

- **`ideas-match`, `tapaco-en`, dev, the first 8,000 of 31,022 pairs, superseded by v2's
  record below** (dataset
  `fa76f105…ff7e9f`, harness `07ed829d0`, `--max-pairs 8000`, so a haystack of 8,000 ideas, not
  the side's): paraphrase, 8,000 pairs: at 1: 5,174 (0.6468); at 5: 6,586 (0.8233); at 10: 6,913
  (0.8641); 490 partners `likely-same`, 6,423 `related` and 1,087 not among the candidates. 11
  minutes. A figure on this subset is not one on the whole side.

- **`ideas-match`, `tapaco-en`, the whole v1 side: not run to the end, superseded by v2.** The
  full dev run stopped
  after capturing 23,680 of 31,022 side A statements, in 45 minutes: the next `ideas-capture` of
  64 passed the host's 25-second compiled-call deadline and was answered `OUTCOME_UNKNOWN`
  (the follow-up of 2026-12-03 below). Held-out was not run, since it takes no subset.

- **`ideas-match`, `tapaco-en`, dev, split version 2** (8,000 sets a side, cut inside v1 by
  [the owner's decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7393838656);
  the README's Splits section gives the margin). Dataset
  `fa76f1059964d5ff9206fb7657656753214b8a2fda236bfe7c4efffd23ff7e9f`; split
  [`tapaco-en.v2.json`](../bench/splits/tapaco-en.v2.json), SHA-256
  `a89fbe5df2377267f4edda2c933b3fedd1cce8559b8a7f9aa38834cc861de7bf`; harness `3294433bd` on
  [#4028](https://github.com/lushly-dev/afd/pull/4028)'s branch, which it folds into the commit it lands with the same harness sources; a
  release `umbel-first-party` built from `2ae69e78e` on `main`, SHA-256
  `f6a4c8cd8016a69ef1c9335b973ea7498b77d6ee4b083482205e73e3479d6d65`. To reproduce:
  `cargo run --release -p umbel-bench -- run --dataset tapaco-en --umbel target/release/umbel-first-party`.
  It ran to the end: a haystack of 8,000 ideas, captured in 125 calls of 64 with none past the
  deadline; nothing excluded and no sightings. Paraphrase, 8,000 pairs: at 1: 5,805 (0.7256);
  at 5: 6,972 (0.8715); at 10: 7,220 (0.9025); 887 partners `likely-same`, 6,333 `related` and
  780 not among the candidates; 32 `CONTENT_FLAGGED` warnings. 12 minutes 23 seconds of wall
  time, a little under half of it capture, with no other run beside it. These are a different
  8,000 sets from v1's first 8,000, so the two records are not a comparison. Held-out on v2 is
  run from `main` in a pull request of its own.

- **What the two held-out runs from `main` below share:** both were made, by
  [the owner's decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7393838656),
  from a clean checkout of `main` at `76d67b52d` (after [#4028](https://github.com/lushly-dev/afd/pull/4028)),
  which each line of `held-out-runs.jsonl` names; a release `umbel-first-party` built from that
  commit, SHA-256 `51bd875dcbb1346f91870301b1fa78c116d1842ad8340dae9bab35a56612e63d`; lane
  `words`; no model; neither showed failures, and nothing was tuned after either. TaPaCo ran
  first, then PAWS-Wiki, one after the other on Linux x86-64 with 20 cores beside other work.
  The second run was made on the same clean tree with the first line set aside, so it also names
  `main`, and both lines go in with [#4031](https://github.com/lushly-dev/afd/pull/4031). Recorded 2026-12-04.

- **`ideas-match`, `tapaco-en`, held-out, split version 2, from `main`:** dataset
  `fa76f1059964d5ff9206fb7657656753214b8a2fda236bfe7c4efffd23ff7e9f`; its line's SHA-256
  `e229104a97ff12e2b690ced4dcf234ceb6cc0c1dc59724300a404ba9704d90f1`. To reproduce:
  `cargo run --release -p umbel-bench -- run --dataset tapaco-en --umbel target/release/umbel-first-party --split held-out`.
  A haystack of 8,000 ideas, captured in 125 calls of 64 with none past the deadline; nothing
  excluded and no sightings. Paraphrase, 8,000 pairs: at 1: 5,879 (0.7349); at 5: 6,949
  (0.8686); at 10: 7,185 (0.8981); 859 partners `likely-same`, 6,326 `related` and 815 not
  among the candidates; 20 `CONTENT_FLAGGED` warnings. 13 minutes 51 seconds.

- **`ideas-match`, `paws-wiki`, held-out, split version 1, from `main`, replacing the `2976346a3` record above:**
  dataset `9d3a946898f707ed2a023c92319a448a7aed3794b01fa2bb4b2ce59474b6ba3d`; its line's
  SHA-256 `5caaaf9b3e851d0375add18514756d89903e937dad0a57d945f670d4a10c403d`. To reproduce:
  `cargo run --release -p umbel-bench -- run --dataset paws-wiki --umbel target/release/umbel-first-party --split held-out`.
  A haystack of 4,947 ideas; 14 identical pairs counted, not scored; 3,045 sightings scored.
  Paraphrase, 3,526 pairs: at 1: 969 (0.2748); at 5 and at 10: 3,526 (1.0). Distinct, 4,460
  pairs, where the partner appears: at 1: 1,293 (0.2899); at 5 and at 10: 4,460 (1.0), 3,639
  of them `likely-same` and 821 `related`. 29 minutes 20 seconds. Every count equals the
  `2976346a3` run's, whose binary was built from `8446911c5`, so nothing that changed on `main`
  between the two binaries moved a count on this side, and the superseded record's reading
  (words rank a distinct partner first as often as a paraphrase's, the false nearness slice 5's
  `fused` run is to be compared on) holds for this one.

- **What the `ideas-match` runs with a model below share** ([#4038](https://github.com/lushly-dev/afd/issues/4038)):
  a clean checkout of `main` at `d920709d7` and one release `umbel-first-party` built from it with
  `--features embed-static`, SHA-256 `7c1a9769ea3ba860f16c9562a31f5a6c8a3085565eaa5fa3f800bb5fb13370df`,
  on Linux x86-64 with 12 cores beside other work. The gate is the host's own, at its default weight
  (0.5) and k (5), on 1,000 probes made from dev pairs. The host names the models
  `potion-base-8m@edc50cdc14ae741a` and `potion-base-32m@7547c91e61a395fb`. Datasets: `tapaco-en`
  `fa76f1059964d5ff9206fb7657656753214b8a2fda236bfe7c4efffd23ff7e9f`, its haystack 8,000 ideas on each
  side, and `paws-wiki` `9d3a946898f707ed2a023c92319a448a7aed3794b01fa2bb4b2ce59474b6ba3d`. The bands stay on words (`bandsOn`). To reproduce, with the
  model downloaded as the README's Models section says: `cargo build --release --locked -p umbel-first-party --features embed-static`, then
  `cargo run --release -p umbel-bench -- run --dataset <id> --umbel target/release/umbel-first-party --model <model>`.
  Recorded 2026-12-04.

- **`ideas-match`, `tapaco-en`, dev, split version 2, with `potion-base-8m`:** lane `fused`. The
  gate passed: of 1,000 probes, words found 873 at 5 and `fused` 911, with no leak. Paraphrase,
  8,000 pairs: at 1: 6,311 (0.7889); at 5: 7,298 (0.9123); at 10: 7,475 (0.9344); 887 partners
  `likely-same`, 6,574 `related`, 14 `distant` and 525 not among the candidates. 47 minutes. Words alone, recorded
  above on the same pairs with an earlier build: 5,805, 6,972 and 7,220.

- **`ideas-match`, `tapaco-en`, dev, split version 2, with `potion-base-32m`:** lane `fused`. The
  gate passed: words 873 at 5 and `fused` 914, with no leak. Paraphrase, 8,000 pairs: at 1: 6,351
  (0.7939); at 5: 7,345 (0.9181); at 10: 7,522 (0.9403); 887 partners `likely-same`, 6,616
  `related`, 19 `distant` and 478 not among the candidates. 55 minutes. It found slightly more than
  the 8M model at each k, so it is the model held-out was run with, chosen on dev alone.

- **`ideas-match`, `tapaco-en`, held-out, split version 2, with `potion-base-32m`, from `main`:** lane
  `fused`, under the report dev's gate gave. Add `--split held-out` to the command above, after the dev run. Its line's SHA-256
  `29f5d4dac02f52997dae29dd4c0b14845de3597c85ab107a89a8e1187958c462`. A haystack of 8,000 ideas; nothing excluded and no
  sightings. Paraphrase, 8,000 pairs: at 1: 6,351 (0.7939); at 5: 7,313 (0.9141); at 10: 7,492
  (0.9365); 859 partners `likely-same`, 6,620 `related`, 13 `distant` and 508 not among the
  candidates; 21 `CONTENT_FLAGGED` warnings. 27 minutes. No failures were shown, and nothing was
  tuned after it. Words alone on the same pairs, recorded
  above, found 5,879, 6,949 and 7,185, with a binary built from `76d67b52d`.

- **`ideas-match`, `paws-wiki`, dev, split version 1, with each model: `fused` was not served.** The
  gate passed with neither. Of 1,000 probes, words found 966 at 5; `fused` found 965 with
  `potion-base-8m` and 969 with `potion-base-32m`, where passing needs 20 more than words, and no
  probe leaked. So the host served words (lane `words`, `meaning` `off`), and the two runs' counts are the
  same. Paraphrase, 3,531 pairs: at 1: 956 (0.2707); at 5: 3,529 (0.9994); at 10: 3,531 (1.0).
  Distinct, 4,461 pairs, where the partner appears: at 1: 1,304 (0.2923); at 5: 4,455 (0.9987); at
  10: 4,461 (1.0), 3,535 of them `likely-same` and 926 `related`. A haystack of 4,961 ideas; 8
  identical pairs not scored. 70 and 67 minutes. Words missed only 34 probes at 5, and neither model
  did much better; a likely reason is that a pair's two sentences share nearly all their words.
  No held-out run was made, since the harness refuses one that words alone would serve
  (`MEANING_NOT_SERVED`), so the false nearness of distinct pairs is not measured under `fused`. The
  `potion-base-32m` run is a second one: the first was stopped by its job's two-hour limit after 7,536 of
  8,000 statements were matched, and left no report.

- **`ideas-ask`, `perspectrum`, split version 1, what both runs share**
  ([#4039](https://github.com/lushly-dev/afd/issues/4039)): a clean checkout of `main` at `03741674c`, and a
  release `umbel-first-party` built from it, SHA-256
  `7e0cf838aad78849ca524980420adf33ca23b556a041b2896d743ec964bc85e2`; dataset
  `3ddb5e0f2e579a547d8aed0d6a10f1f97ed6d3f7ff9654abefe209cd54930d65`; lane `words`, the only one
  `ideas-ask` has; the same machine. A hit is any perspective the claim is labelled with, for or against. To reproduce:
  `cargo run --release -p umbel-bench -- run --dataset perspectrum --umbel target/release/umbel-first-party`,
  adding `--split held-out` for held-out. Recorded 2026-12-04.

- **`ideas-ask`, `perspectrum`, dev:** 453 claims, all scored, over a haystack of 4,251 ideas. At 1: 297
  (0.6556); at 5: 360 (0.7947); at 10: 380 (0.8389). A claim has 1 to 127 labelled perspectives,
  9 at the median; 2 claims are one of their own perspectives. 5 minutes.

- **`ideas-ask`, `perspectrum`, held-out, from `main`:** its line's SHA-256
  `3e24333089f1bc7e5d999ea22bb05b92646d607817f1b9ce021932dd6f6d33c3`. 454 claims, all scored, over a haystack of 4,115
  ideas. At 1: 296 (0.6520); at 5: 348 (0.7665); at 10: 370 (0.8150). A claim has 1 to 74 labelled
  perspectives, 9 at the median; 3 claims are one of their own perspectives; 4 `CONTENT_FLAGGED`
  warnings. 6 minutes. No failures were shown, and nothing was tuned after it.

## Follow-ups not yet issues

A new row goes at the end of its area's table. The last table holds every area's rows raised
to 2026-11-18; a row there is still edited in place when its status changes, unless it is frozen.

### Follow-ups: phase 5, auth and hosted

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-12-03 | `lush/umbel-tasks-keeps-input` | The host-state conformance group `state_tasks` (5 cases, pinned in suite version 4) has no case for what asking keeps: the input fields across two handles, one of two answers, the barrier against a cancel, an answer refused once the store's clock under the lock passes its deadline. Add them with the next suite version, run for a backend whose `TaskStore::keeps_input` is `true`, so a backend other than the embedded store can opt in and certify it; until then such a backend keeps the trait's default `false`, and Umbel advertises `tasks` 1.0 and refuses gated task commands on it | Open in [#4543](https://github.com/lushly-dev/afd/issues/4543) (suite version 5); PostgreSQL's own input is [#4544](https://github.com/lushly-dev/afd/issues/4544). By the owner's decisions, neither removing the default bodies (D249) nor D231's type changes (D250) raises `STORE_TRAITS_VERSION` with that suite version |
| 2026-12-03 | `lush/umbel-tasks-keeps-input` | Only an embedder's command asks in a task: manifest version 5 refuses `task` beside a confirmation, an approval or `authority_prompt` on a plugin's command, and a hosted mode holds `mcp.approvals` at `enforce`, so an approval's task is refused at once. Whether a plugin's gated command may be a task (a manifest version) is the owner's | Decided 2026-12-03 (D241): manifest version 8, [#4102](https://github.com/lushly-dev/afd/pull/4102) |
| 2026-12-03 | `lush/umbel-tasks-keeps-input` | A stored approval refusal is kept in the host's words, as every task failure is (#3010), whose suggestion says the command "may have made part of its change", though an approval refusal never ran the handler | Closed on the same branch: a failure before the handler started says the command did not run and keeps only a fixed gate reason (`unanswered`, `declined` and AFD's other fixed `details.reason` values) |
| 2026-12-04 | `lush/umbel-todo-gated-tasks` | The loader sets every plugin command's `task` from its manifest, `never` included, so `afd-detail` reports `task: "never"` where AFD's own servers omit it; the todo example's `afd-detail` task case is `notOn` Umbel for it. Set `task` only when it is not `never` (a host change) and drop the `notOn` | Open |
| 2026-12-04 | `lush/umbel-todo-gated-tasks` | A known exception in the todo plugin: `todo-slow-task` and `todo-confirm-task` declare `plugin-state` and are marked mutations though they write nothing, since the manifest admits no honest alternative for a task (`inspect` alone is refused), and `todo-confirm-task` echoes its `note` into the task result, which a hosted `SqliteTasks` would keep on disk. Open question: may a command that writes nothing and returns no content be a task, or should these fixtures do real plugin-state work | Open |
| 2026-12-04 | `lush/umbel-todo-gated-tasks` | Run the gated todo cases (`tasks-accept`, `tasks-decline`) over HTTP in `oauth` mode against the testkit IdP, so the shared cases cover Umbel's own `SqliteTasks` input path end to end. Today they run over stdio on AFD's in-memory task store; `tests/it/tasks/input.rs` covers `SqliteTasks` | Open |
| 2026-12-08 | `t3/umbel-live-backup-design` | [#4251](https://github.com/lushly-dev/afd/issues/4251): `workspace backup` succeeds while a server writes. Design in [live-backup.spec.md](live-backup.spec.md): copy records made before an effect after the stores, count copied changes whose journal entry the copy lacks, a presence probe that never touches `single-serve.lock`, and opt-in `requireQuiet` | Open: approved 2026-12-12 ([D270](decisions.md), with `workspace migrate` passing `requireQuiet: true`) and scheduled (`status:planned`); not yet implemented |

### Follow-ups: phase 6, backends

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-30 | Phase 6 step 4c ([#3308](https://github.com/lushly-dev/afd/issues/3308)) | PostgreSQL schema v1 has no B1 records-lane tables (`lane`, `standing`, `matching`, `quota`), so `PgDocumentStore`'s lane/standing/own methods return `Unsupported` in step 4c; add the PostgreSQL records-lane schema/implementation and certify the four groups ahead of step 4f certification | Done 2026-12-01 in [#3685](https://github.com/lushly-dev/afd/pull/3685) (`eb120fa`, [#3655](https://github.com/lushly-dev/afd/issues/3655)): schema v2, all 12 methods, 60/60 `lane`/`standing`/`matching`/`quota` conformance cases passing on PostgreSQL + SoftHSM |
| 2026-12-01 | Phase 6 step 6 ([#3702](https://github.com/lushly-dev/afd/issues/3702)) | Stream PostgreSQL archive snapshot export, digests and import without buffering `Vec<ArchiveItem>` | Done 2026-12-02 in [#3780](https://github.com/lushly-dev/afd/pull/3780). Was in progress on `t3/umbel-pg-streaming-archive-3702`: pinned MVCC `NO SCROLL` cursor streaming (`archive_stream.rs`, `memory/archive_stream.rs`) and bounded-batch streaming import (`archive.rs`, `memory/archive_import.rs`), keeping payloads bounded per batch and O(N) to lightweight sorted keys/metadata; see [spec](phases/6-backends/spec.md#amendments-from-step-6) |
| 2026-12-05 | Phase 6 exit ([#4341](https://github.com/lushly-dev/afd/issues/4341)) | Database-clock `bytes_admit` tests are flaky on CI ([#4269](https://github.com/lushly-dev/afd/issues/4269)) | Open |
| 2026-12-05 | Phase 6 exit ([#4209](https://github.com/lushly-dev/afd/pull/4209)) | The lost-commit retirement test sometimes gets `Busy` instead of `commit_unknown` ([#4284](https://github.com/lushly-dev/afd/issues/4284)) | Open |
| 2026-12-06 | Limit-window fix ([#4370](https://github.com/lushly-dev/afd/pull/4370)) | `rotate_step` returned `Busy` once on PostgreSQL 19, possibly from the new limit-row UPDATE triggers taking `limit_delete_gen` row locks during rewrap ([#4393](https://github.com/lushly-dev/afd/issues/4393)) | Open |
| 2026-12-06 | Limit-window fix ([#4370](https://github.com/lushly-dev/afd/pull/4370)) | Exit throughput still falls about 13-15% from the first burst to the third on Linux CI ([#4422](https://github.com/lushly-dev/afd/issues/4422)) | Done 2026-12-11 (owner decision): [#4577](https://github.com/lushly-dev/afd/pull/4577) fixed the late collapse and [#4754](https://github.com/lushly-dev/afd/pull/4754) (`028eeda414`, merged 2026-12-10) keeps verified window caches across no-op 30 s keyring reloads; quiet-host run waived and closed on [#4754](https://github.com/lushly-dev/afd/pull/4754)'s statement-log proof (max 95 ids/fetch vs 6,100-15,300 ids at each reload; 33,000 vs 160,000 total rows) and the 2026-12-09 loaded A/B medians (bursts 6-7 flat vs -4% from bursts 3-5; bursts 8-10 a further -3% vs -14% from bursts 6-7; both ~140 cmd/s at bursts 11-15 under host load) ([fix session](sessions/2026-12-09-t3-umbel-window-cache-keyset-epoch.md), [closeout](sessions/2026-12-11-t3-umbel-cache-podman-exit-codes.md)) |
| 2026-12-06 | `t3/umbel-store-backends-review` | The [store backends review](review-store-backends-2026-12-06.md) finds the two backends answer differently in 26 reported places (10 read again: 9 hold, 1 restated) and recommends ten steps in its section 6: record the rule and a change checklist, add a capability register, settle and pin the differences, move the pure rules into `umbel-store`, fold PostgreSQL's own copies, widen the differential test, suite version 5, PostgreSQL's task input, a shared-rule report, and a repeat of the read. None is an issue yet; filing them and recording the rule are the owner's to decide | Decided 2026-12-07 ([D245](decisions.md)): the rule and the checklist are recorded, and the other nine steps are open in [#4547](https://github.com/lushly-dev/afd/issues/4547), [#4539](https://github.com/lushly-dev/afd/issues/4539), [#4540](https://github.com/lushly-dev/afd/issues/4540), [#4541](https://github.com/lushly-dev/afd/issues/4541), [#4542](https://github.com/lushly-dev/afd/issues/4542), [#4543](https://github.com/lushly-dev/afd/issues/4543), [#4544](https://github.com/lushly-dev/afd/issues/4544), [#4545](https://github.com/lushly-dev/afd/issues/4545) and [#4546](https://github.com/lushly-dev/afd/issues/4546). Step 9's shared-rule report runs as `node scripts/umbel-shared-rules.mjs` ([#4545](https://github.com/lushly-dev/afd/issues/4545), 2026-12-07): rust-analyzer's SCIP index resolves each caller by type; its first run is on the issue |
| 2026-12-06 | `t3/umbel-store-backends-review` | The PostgreSQL backend leaves `StoreAdmin::memory_change_traces` at the trait's default `Unsupported`, and `store-check`'s `store.memory_journal` check does not run there at all: `store_check.rs` runs it only after a `store.memory_rows` finding, which only the embedded backend emits (read, not run). Closing it takes the method and a trigger that does not depend on that finding; until then it is an entry for the review's capability register, tied to an issue once one is filed | Closed in [#4594](https://github.com/lushly-dev/afd/pull/4594) (2026-12-07): PostgreSQL reads the traces from `memory_changes` in admin mode, and `store-check` runs the comparison on any backend (no line before the first memory write, `skip` where a backend cannot list traces), held by `tests/it/store_memory_journal.rs` on both backends ([#4548](https://github.com/lushly-dev/afd/issues/4548)). The trait's default body stays until suite version 5 (D245) |
| 2026-12-07 | Windows connection lease (`t3/umbel-windows-pool-4520`, [#4520](https://github.com/lushly-dev/afd/issues/4520)) | On Windows a process keeps idle store connections under a shared `handle.lock` lease that lapses after 500 ms; a retire, roll-forward or move `prepare` whose `lock_timeout_ms` is shorter than another process's idle time answers `Busy` ([#4578](https://github.com/lushly-dev/afd/issues/4578)) | Decided 2026-12-07 ([D246](decisions.md)): the limit is documented and the code unchanged |
| 2026-12-07 | Windows connection lease (`t3/umbel-windows-pool-4520`, [#4520](https://github.com/lushly-dev/afd/issues/4520)) | The Windows checks for a file replaced at its path (move inventory, the state freeze, PostgreSQL's file cleanup) compare `GetFileInformationByHandle`'s 64-bit file index, which ReFS (a Dev Drive) does not keep unique; the idle connections' identity uses the 128-bit `file_id_128` (traced, not reproduced) | Done in [#4614](https://github.com/lushly-dev/afd/pull/4614) ([#4588](https://github.com/lushly-dev/afd/issues/4588)): every check compares `umbel_windows::file_id::file_identity`, the 128-bit id; no ReFS run. The inventory and cleanup Windows tests run in the daily Windows job since [#4641](https://github.com/lushly-dev/afd/pull/4641) ([#4612](https://github.com/lushly-dev/afd/issues/4612)), and the host's `store-postgres` code is linted on Windows on every pull request that reaches the host |
| 2026-12-07 | Store differentials (`t3/umbel-store-freeze-tests`, [#4542](https://github.com/lushly-dev/afd/issues/4542)) | The archive-import differential found [review](review-store-backends-2026-12-06.md) section 4 rows 18, 20, 21 and 22, and the host-state one rows 7 and 10; each is a `KNOWN` entry that must go when its row is settled, and removing the entry for row 7 or 10 also turns on the operations the sequence holds back while it stands. No planted fault reaches row 19 (standing flags and evidence units) | Rows 18 to 22 settled 2026-12-07 ([D247](decisions.md)): their entries are gone, and two standing faults now reach row 19. Rows 7 and 10 settled 2026-12-08: no `KNOWN` entry is left in either differential |
| 2026-12-08 | Restore keys (`t3/umbel-restore-keys-4539`, [#4539](https://github.com/lushly-dev/afd/issues/4539)) | [Review](review-store-backends-2026-12-06.md) section 4 row 26 now fails closed ([D251](decisions.md)): both importers and `store-restore` refuse live memory without a key descriptor or without its key material, a refused restore writes nothing, and the bind-afterwards flow is gone. Nothing in production makes a pending memory row any more: remove the code that only the `testkit` import `PgSpaceAdmin::import_allowing_pending` still reaches (PostgreSQL's pending-row staging, binding and counting, `_pendingArchiveDigest`, the embedded `pending_wrapped_*` tables and their recording, and the host's pass-through of unresolved descriptors) with the tests that seed pending rows ([#4734](https://github.com/lushly-dev/afd/issues/4734)) | Open |
| 2026-12-08 | Restore keys (`t3/umbel-restore-keys-4539`, [#4539](https://github.com/lushly-dev/afd/issues/4539)) | With each import now given its keys, the archive-import differential (`store-postgres/tests/it/differential_archive.rs`) meets a difference the review does not list: PostgreSQL authenticates a live memory record's sealed bytes as it binds the key and refuses damage (`SealInvalid`), while the embedded importer copies the sealed bytes as given and finds the damage only on read. It is the differential's one `KNOWN` entry (`memory-sealed-damaged`, [#4735](https://github.com/lushly-dev/afd/issues/4735)). Settling it, likely by embedded authenticating at import (the stricter answer, as D247 chose), is the owner's | Open |
| 2026-12-06 | Rate-limit async commit, D244 ([#4475](https://github.com/lushly-dev/afd/pull/4475)) | `SUPPORTED_MAJORS` lists PostgreSQL 17, but no CI leg ran D244's crash-marker canary (`store-postgres/tests/it/limits_async_commit.rs`) on it ([#4493](https://github.com/lushly-dev/afd/issues/4493)) | Done 2026-12-07 in [#4636](https://github.com/lushly-dev/afd/pull/4636): both canary tests passed on PostgreSQL 17.11 locally on Linux, and `umbel.yml`'s `backends` job runs 17 on Linux daily and on demand ([session](sessions/2026-12-07-t3-a7f56185.md)) |
| 2026-12-09 | Bug sweep (`t3/umbel-bug-sweep-2`, [#4808](https://github.com/lushly-dev/afd/issues/4808)) | With every import in canonical order ([D253](decisions.md)), PostgreSQL's memory importer keeps paths that only an out-of-order archive reached: `out_of_order_mem_revs` and its deferred flush in `store-postgres/src/memory/archive_import.rs`, and the later-version handling for a non-canonical archive in `store-postgres/src/memory/archive.rs`. Remove them with a PostgreSQL run | Open |

### Follow-ups: the plugin contract, worlds and the component journal

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-25 | Compiled-call bound, deadline and SQLite cap ([D204](decisions.md)) | Tasks take compiled-call turns like any call and have no deadline, so one owner's tasks can hold every turn (32 tasks against the default 16) and leave inline calls `HOST_UMBEL_PLUGIN_BUSY`. Decide whether tasks get a share of `limits.compiled_calls` of their own, or a cap per owner | Open (owner confirmed 2026-11-25 to keep documented as a follow-up) |
| 2026-11-25 | Plugin trust stance and mount isolation ([D205](decisions.md)) | Updates the 2026-11-01 row, "Operating-system sandboxing for stdio mounts": placed by the owner as a planned phase, Linux first (Landlock; macOS and Windows designed separately). Hosted deployments should not allow stdio mounts until then | Open, planned phase (Linux first) |
| 2026-11-25 | Secret command flag ([D205](decisions.md), [#2589](https://github.com/lushly-dev/afd/pull/2589)) | A compiled plugin's `secret` command writes no journal entry (the host redactor drops it, tapes included), so event streams do not see its mutations. No command declares `secret` today | Open: decide between no entry and a cut-down change-only entry when a plugin first needs a secret mutation |
| 2026-11-26 | The SDK split, D218 ([#1775](https://github.com/lushly-dev/afd/issues/1775)) | Remove the frozen `HostServices` from the SDK. First, a plugin-only pull request moves `plugins/ideas/tests/support/stub.rs` to the family traits. Then an SDK-only pull request deletes the trait and its blanket impls, as SDK 0.3.0 with a changelog entry. | Open |
| 2026-11-27 | Pack overrides on each call, D222 ([#2900](https://github.com/lushly-dev/afd/issues/2900)) | `plugin-show` reports each space's pack as `seal` saw it, and the doctor's `plugins.pack_checks` (D172) checks the overrides `seal` saw, so after a new, changed or removed override either can name a copy the calls no longer read. Resolving them there too needs the instance's `PackSet`, not the load report | Done: [#3192](https://github.com/lushly-dev/afd/issues/3192), D222 amended. Both resolve each space's pack through the instance's packs when they run; a broken override is `invalid` in `plugin-show` (the host's message only to a caller who sees every space), and the doctor's `plugins.pack_checks` counts it while `plugins.packs` names it |

### Follow-ups: the `components` plugin

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-27 | Pack overrides on each call, D222 ([#2900](https://github.com/lushly-dev/afd/issues/2900)) | An override that breaks a rule after `seal` reaches the plugin as `Invalid` carrying `PACK_INVALID`'s message, which it answers as `PACK_UNREADABLE`, "a file the pack listed could not be read", with a retry. That fits a half-written copy, not a stray file or a pack past the limits: the answer could carry the host's message and say to fix the override. A plugin change, so a pull request of its own | Done: [#3191](https://github.com/lushly-dev/afd/issues/3191), amendment A33 of the components specification. The answer is `PACK_INVALID`, not retryable, with `details.source` `host`; it quotes none of the host's message, which can carry the override's own names (D153), and the host's log names the rule |

### Follow-ups: the `ideas` plugin and its host records

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-23 | The audit of 2026-11-23 ([#1803](https://github.com/lushly-dev/afd/issues/1803)) | Corrects the frozen row of 2026-11-11, "What an `ideas` plugin asks of the host", which leaves P15 to P18 for step A2: P15's host part shipped in steps A3 and H0 to H3 ([#1080](https://github.com/lushly-dev/afd/pull/1080), [#1137](https://github.com/lushly-dev/afd/pull/1137)), P16 and P17 were closed as not planned on 2026-11-22 ([#2012](https://github.com/lushly-dev/afd/issues/2012)) and P18 moved to [#2011](https://github.com/lushly-dev/afd/issues/2011), as the [Ideas status](../../../docs/features/complete/ideas/STATUS.md), now complete, records | Open: P18, as #2011 |
| 2026-11-23 | The audit of 2026-11-23 ([#1803](https://github.com/lushly-dev/afd/issues/1803)) | The local person page (D180) records assurance `local`, which cannot tell a person's click from an agent driving a browser ([the review host specification, 6.5](plugins/ideas/host-review.spec.md#65-what-the-local-page-proves-and-what-turning-it-on-relaxes)); a space admits it to verified content only when its `verified_levels` lists `local`. Carried from the row of 2026-11-12, "The local person page (D180) records assurance `local`", archived since the setting it asked for is built | Open: a limit of the local page, which has no login |
| 2026-11-26 | #2011's pull request ([#2011](https://github.com/lushly-dev/afd/issues/2011)) | Closes P18 of the row of 2026-11-23, "Corrects the frozen row of 2026-11-11…" (open: P18, as #2011): manifest version 7's `instructions` is built ([phase 1 specification, section 8.7](phases/1-plugin-contract/spec.md#87-instructions-manifest-version-7-d211), D211). That specification's follow-ups hold the per-instance opt-out, the doctor's size warning and whether other kinds may contribute | Done: P18 |
| 2026-11-26 | Records write quota ([#2342](https://github.com/lushly-dev/afd/issues/2342), D212) | The frozen row of 2026-11-12, "Since the match bound counts a kind's postings…", is closed: declared puts are held to each principal's `limits.kind_records` and `limits.kind_postings` (configuration version 8), and the doctor's `records.quota` warns at either. N colluding principals still reach the bound together; the [records host specification](plugins/ideas/host-records.spec.md), section 14 and Q1 to Q7, says what that leaves | Closed by [#2653](https://github.com/lushly-dev/afd/pull/2653) |
| 2026-12-05 | #4022's session ([#4022](https://github.com/lushly-dev/afd/issues/4022), branch `t3/umbel-4022-capture-scale`) | Step 4 of a match now reads by term when that is cheaper, and capture's 64-text match takes 2.0 s at 25 000 ideas and 3.4 s at 100 000, words alone (2.7 s and 6.4 s with vectors), on an idle Apple M4 ([host records specification, #4022](plugins/ideas/host-records.spec.md#amendments-from-4022-capture-at-scale)). The TaPaCo dev run that stopped at 23 680 ideas has not been run again. If a capture on a loaded host still passes the 25-second deadline, what is left is the gather (0.6 to 0.8 s), the counts (0.2 to 0.7 s) and, with a model, the vector scan (0.7 to 2.8 s). The plan choice leans to by lane for narrow readers (a reader of 1% kept 567 ms where by term took 367 ms at 100 000) | Open: the next benchmark session reruns TaPaCo's full dev run; tuning the choice for narrow readers; timing a whole capture call, and sizes past 100 000 ([#4369](https://github.com/lushly-dev/afd/issues/4369)) |

### Follow-ups: every other area

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-23 | The audit of 2026-11-23 ([#1803](https://github.com/lushly-dev/afd/issues/1803)) | A `cursor` adapter profile: read its transcript format and decide whether to push at all, as the [phase 3 specification's follow-ups](phases/3-memory-context/spec.md#follow-ups) say. Carried from the row of 2026-11-02, "`memory-erase` is deferred to phase 5", archived since its other parts are done | Open, when asked |
| 2026-11-24 | Umbel bug sweep ([#2238](https://github.com/lushly-dev/afd/issues/2238)) | Updates the 2026-11-12 row, "The `hybrid_surface` test binary died once with SIGBUS": `Recorder::drop` now closes its channel and joins the `umbel-usage` writer thread before returning | Closed in [#2425](https://github.com/lushly-dev/afd/pull/2425) (#2238) |
| 2026-11-24 | The suggested-command spellings fix ([#2448](https://github.com/lushly-dev/afd/pull/2448), [#2459](https://github.com/lushly-dev/afd/pull/2459)) | The specifications under `docs/` still quote the old spellings the code no longer uses, in their error tables and prose: `umbel store-records-reindex`, `umbel workspace-doctor`, `umbel plugin-show <plugin>` and `umbel store-documents-hold` in [host-records.spec.md](plugins/ideas/host-records.spec.md), `umbel ideas-review-apply --review …`, `umbel ideas-export`, `umbel store-records-reindex` (lines 571 and 1043) and `umbel person-page-serve` (line 1057) in the [Ideas specification](plugins/ideas/spec.md), `umbel plugin-show components` in the [components specification](plugins/components/spec.md), `umbel curator-run --space` and `umbel curator-run` (line 457) in [phase 4's](phases/4-curator/spec.md), and `umbel doctor` in [auth profiles](phases/5-auth-hosted/auth-profiles.spec.md). Left as written, since the code wins; correct them in an amendment row of each specification | Open |
| 2026-11-24 | The suggested-command spellings fix ([#2448](https://github.com/lushly-dev/afd/pull/2448), [#2459](https://github.com/lushly-dev/afd/pull/2459)) | On macOS (Rust 1.100.0, load 70 to 110), `cargo test -p umbel --test it` aborts with SIGABRT and no message while the `plugin_mounted` tests run beside the rest; it did so in all four runs, one of them on `main`'s sources. With `--skip plugin_mounted::` the other 1,076 pass, and `plugin_mounted::` alone passes its 34. It aborted again in full `pnpm verify` runs the same day, and twice when run alone at load 6 to 9; split as above, it passes. Not yet seen on CI's Linux. Tracked in [#2458](https://github.com/lushly-dev/afd/issues/2458). Cause found on 2026-11-26: Wasmtime 48's Mach exception thread aborts when a signal (the `SIGCHLD` of a mounted child) lands on it; the engine uses signal handlers on macOS in [#2701](https://github.com/lushly-dev/afd/pull/2701) (session row of 2026-11-26, "Umbel mounted-test sweep"); drop `macos_use_mach_ports(false)` on the move to Wasmtime's 60 long-term line (D39), or a 48.x release with the upstream fix | In progress |
| 2026-11-26 | Generated Umbel surfaces, D213 ([#1931](https://github.com/lushly-dev/afd/issues/1931)) | D200's collapse to one version 1 of each shape and its migrator, as [D213](decisions.md) plans them: phase 7's first step, after phases 5 and 6 exit, with a fixture workspace per old version, a copy first ([#1772](https://github.com/lushly-dev/afd/issues/1772)), identical reads through the version-1-only host, a no-op second run and a refusal of an unknown version. Also: `umbel-store`'s `store-traits-1` surface in `architecture.json` is stale (the traits are at version 3) and is not generated. And: `umbel.yml` now runs its full host jobs on every `architecture.json` change (17 of the 32 commits that touched it since 2026-10-27 touched nothing in Umbel); a lighter job running only `cargo test -p umbel --lib versions::` for such changes would cut that | Open in [#1931](https://github.com/lushly-dev/afd/issues/1931), for phase 7's first step; its fixtures are in `tests/fixtures/migrate/` ([session log](sessions/2026-12-07-t3-umbel-prerelease-shapes.md)) |
| 2026-11-26 | Metrics per command, D217 ([#1773](https://github.com/lushly-dev/afd/issues/1773)) | A call the registry refuses before its middleware (an unknown name, invalid input, a CLI person-page refusal) is not counted, and each process keeps its own counters, so a workspace several processes serve is scraped once per process. Decide whether refusals before the middleware get a bounded series of their own, and add OTLP export once the afd crate stamps `executionTimeMs` and `traceId` ([#546](https://github.com/lushly-dev/afd/issues/546)) | Open |
| 2026-11-26 | Limit and readable-graph throughput ([#1776](https://github.com/lushly-dev/afd/issues/1776), D216) | On the Windows machine, `/mcp` `tools/call` in mode `oauth` serves about 75 to 155 requests a second at any concurrency from 1 to 64 clients (a median of 6 to 11 ms a call at one client), before and after D216, while `GET /health` through the same per-IP limit serves 3,000 to 16,000 since D216: what bounds it is in the MCP path behind layer 3, not the limits. Not located; the first suspect is the per-call journal append under `state/lock` (`src/events/projector.rs`). Measure with `tests/it/limits_throughput.rs` | Located 2026-11-28 ([D225](decisions.md)): opening `journal.jsonl` to write for each append, about 5.7 ms on Windows with real-time scanning; kept, with a handle kept across appends left to `afd`'s journal sink ([#2741](https://github.com/lushly-dev/afd/issues/2741), [#3097](https://github.com/lushly-dev/afd/issues/3097)) |
| 2026-11-27 | The required journal, D224 ([#2913](https://github.com/lushly-dev/afd/issues/2913)) | The write-ahead file `state/journal.ahead.jsonl` grows with every required call and is never compacted; settled intents could be dropped by a rewrite under the workspace lock. `workspace-backup`, `store-check` and the doctor do not read it yet | Open |
| 2026-11-27 | The required journal, D224 ([#2913](https://github.com/lushly-dev/afd/issues/2913)) | A command whose required intent was written in one process can be retried in another (the CLI opens the workspace itself until Loam OS step 10), and the two processes number `seq` on their own; the dispatch id still keeps their records apart. Recheck once step 10 forwards the command line to the server. Rechecked at Loam OS step 10 ([#2922](https://github.com/lushly-dev/afd/issues/2922), D227): the `loam-os` command line sends every call to its server, so only the server writes the write-ahead file; no other embedder sets journal policies | Closed |
| 2026-11-27 | The required journal, D224, reviewed ([#2913](https://github.com/lushly-dev/afd/issues/2913)) | An unsettled intent is reported on every open until the file is compacted: there is no record an embedder writes to say it reconciled one, so each embedder keeps its own list of what it handled | Open |
| 2026-11-27 | The required journal, D224, reviewed ([#2913](https://github.com/lushly-dev/afd/issues/2913)) | Before D224: a plugin holding `memory_write` whose call wrote no memory revision gets `dev.umbel/no-change` from the gate even when it wrote an ordinary store revision, so that revision projects no event; and the call ledger is keyed by trace id, so two concurrent calls sharing one can take each other's record. Keying it by the dispatch id would fix the second | Open |
| 2026-11-30 | jsonschema 0.63.2 ([session](sessions/2026-11-30-jsonschema-0-63.md), superseding [#3037](https://github.com/lushly-dev/afd/pull/3037)) | Kept as the crate now answers: a plugin config table closed with `additionalProperties: false` and neither `properties` nor `patternProperties` refuses with `config` and every unexpected key instead of `config/<first key>`, and a schema whose pattern holds a named backreference compiles where it was refused. Revisit only if a plugin relies on the old key | Open, when asked |
| 2026-12-01 | The `umbel-hook` README section ([#3699](https://github.com/lushly-dev/afd/issues/3699)) | `ideas_first_use.rs`'s check that every README command parses runs each on a home with no workspace and takes `WORKSPACE_NOT_FOUND` as proof the words parse, but the binary looks for the workspace before it reads the verb, so a misspelt verb (`workspace doctr`) passes too. `hook_readme.rs` closes this for its own section by running every command on its instance; the Ideas README's `serve --stdio` and `person-page-serve` lines are still checked only up to the workspace | Open |
| 2026-12-02 | The retrieval benchmark, slice 1 ([#3697](https://github.com/lushly-dev/afd/issues/3697)) | Two facts of the pinned `longmemeval_s` that slice 2's capture mapping must handle: 13 haystacks repeat a session id, so the idempotency key `bench:<question>:<session>:p<n>` needs the session's position too; and each of the 30 abstention (`_abs`) questions names one evidence session, where the approach assumed none. Decide whether abstention questions are scored on that session or left out and counted | Done in slice 2 ([session](sessions/2026-12-02-t3-umbel-retrieval-benchmark-1.md)): the key is `bench:<question>:<position>:<session>:c<call>`, and abstention questions are counted, never run or scored, as LongMemEval's own retrieval evaluation does. Corrected: an abstention question names one to four evidence sessions, not one |
| 2026-12-02 | The retrieval benchmark, slice 3 ([session](sessions/2026-12-02-t3-ideas-match-datasets.md), [#3697](https://github.com/lushly-dev/afd/issues/3697)) | PAWS-Wiki reuses source sentences, so in each file about 3,000 of the 8,000 pairs have a side A already captured; the approach counts such sightings and does not score them, which leaves out a subset that is not random. Their partner idea is unambiguous (the sighted one), so they could be scored instead. Decide before slice 4 records a figure on `paws-wiki.v1` | Done in slice 4 ([#4011](https://github.com/lushly-dev/afd/pull/4011)), by [the owner's decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7371835224): sightings are scored, side B matched against the idea captured at that sentence's first sighting, and the report counts them (`sightingsScored`) |
| 2026-12-02 | The retrieval benchmark, slice 3 ([session](sessions/2026-12-02-t3-ideas-match-datasets.md), [#3697](https://github.com/lushly-dev/afd/issues/3697)) | Choices the approach left open, made in slice 3, to confirm before slice 4 records a figure: the partner's rank counts `ideas-match`'s `nearest` candidates and sets aside an `identical` one that is not the partner (about 5,300 of each PAWS file's side B are another pair's side A); TaPaCo is split in halves by set, 31,022 and 31,023, and each set gives one pair, its two lowest sentence ids; PAWS-Wiki's files are made from Hugging Face's Parquet conversion of the authors' files, since the authors' own download refuses anonymous readers | Confirmed by [the owner's decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7371835224), all three as made; closed in slice 4 ([#4011](https://github.com/lushly-dev/afd/pull/4011)) |
| 2026-12-03 | The retrieval benchmark, slice 4 ([session](sessions/2026-12-03-t3-umbel-bench-heldout-figures.md), [#3697](https://github.com/lushly-dev/afd/issues/3697)) | TaPaCo's whole sides do not run as mapped: a capture's candidate search grows with the store, and on dev an `ideas-capture` of 64 passed the host's 25-second compiled-call deadline (`OUTCOME_UNKNOWN`) after 23,680 side A statements were captured. Dev is recorded on its first 8,000 pairs and held-out was not run. Decide: capture fewer a call (a mapping change, run on dev first; a whole side would then take several hours), cut a smaller TaPaCo split (v2), or wait for capture to scale | Done in [#4028](https://github.com/lushly-dev/afd/pull/4028), by [the owner's decision](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7393838656): a v2 split of 8,000 sets a side, cut inside v1, whose dev side ran to the end; the mapping stays at 64 a call, and the slowdown is [#4022](https://github.com/lushly-dev/afd/issues/4022) |
| 2026-12-03 | The retrieval benchmark, slice 4 ([session](sessions/2026-12-03-t3-umbel-bench-heldout-figures.md), [#3697](https://github.com/lushly-dev/afd/issues/3697)) | A held-out run stamps the harness's commit, but the merge queue lands one folded commit, so a run made on a branch names a commit `main` never holds (slice 4's PAWS-Wiki run names `2976346a3`). Decide: run held-out from `main` once the change has landed and record its line in a pull request of its own, or accept a branch commit with the pull request that folds it | Decided by [the owner](https://github.com/lushly-dev/afd/issues/3697#issuecomment-7393838656): held-out is run from `main` and recorded in a pull request of its own. Done in [#4031](https://github.com/lushly-dev/afd/pull/4031) ([session](sessions/2026-12-04-t3-record-held-out-benchmarks.md)), by that decision: TaPaCo v2's held-out side and PAWS-Wiki's were run from `main` at `76d67b52d`, and the `2976346a3` record is marked superseded |
| 2026-12-04 | General `init` options ([session](sessions/2026-12-04-t3-umbel-init-options.md), [#4023](https://github.com/lushly-dev/afd/issues/4023)) | The [Ideas README](../plugins/ideas/README.md)'s "A local instance" still says the setup skill appends the lines `init` does not write; the skill now runs one `init` with `--grant-access`, `--person`, `--person-page`, `--decision-ttl-s` and `--first-class-tools`. Correct it in a plugin-only pull request, which the plugin isolation gate keeps apart from this host change | Done in `t3/umbel-ideas-readme-init` ([#4092](https://github.com/lushly-dev/afd/issues/4092)), a plugin-only pull request |
| 2026-12-07 | The `umbel-embed` onnx job ([session](sessions/2026-12-07-lush-umbel-embed-onnx-ci-4097.md), [#4097](https://github.com/lushly-dev/afd/issues/4097)) | `umbel.yml` now builds and tests `umbel-embed` with `onnx`, but no job enables its `static` or `http` feature, or the host's `embed-static` and `embed-http`, so their code and the `static` and `http` cases in `embed/tests/providers.rs` still run only by hand. Neither downloads anything at build time, so the `embed-onnx` job could take both | Open |
| 2026-12-09 | Phase 7 step 1, owner decisions through Focus ([#1931](https://github.com/lushly-dev/afd/issues/1931)) | Updates the row of 2026-11-26, "D200's collapse to one version 1 of each shape…": section 1 of the [phase 7 specification](phases/7-distribution-guides/spec.md) is approved, and its question 10 answered as [D259](decisions.md): each collapsed shape takes the number after its highest version. The step lands in three pull requests, as that section's item 10 records: (1) configuration 10, manifest 9, `plugin manifest-upgrade` and `workspace migrate`'s copy-first, no-op and refusal paths; (2) events, envelopes, proposals and memory with D233's rewrite; (3) cursors, locators and principals. A workspace with a PostgreSQL space is refused and left untouched | (1) in [#4836](https://github.com/lushly-dev/afd/pull/4836) ([session log](sessions/2026-12-09-t3-35724f1d.md)); (2) and (3) open in [#1931](https://github.com/lushly-dev/afd/issues/1931) |
| 2026-12-09 | Phase 7 step 1, pull request 2 of 3 ([#1931](https://github.com/lushly-dev/afd/issues/1931)) | Updates the row above, "Phase 7 step 1, owner decisions through Focus": events (0 to 4), provenance envelopes (0 to 4) and proposals (1 to 4) collapse to version 5, memory records (1 and 2) to 3, store traits to 5, each the union of its old versions; `umbel workspace migrate` moves the journal, the event streams (D233 made explicit) and each declared embedded space's stores after its backup, and a pre-collapse backup restores and is then migrated. Owner decisions (Focus, 2026-12-09): each collapsed version accepts every old value as written (open authority, optional assurance, bare principal, empty access meaning no reader), and today's stricter rules apply only to what the host writes from now on, checked at write time; and the migrator may rewrite every `dev.umbel/` envelope key of a journal line (`provenance`, `authority`, `delegation`), plus the one new host-only key for version 0's bare principal (`dev.umbel/bare-principal`). The second widens item 10's "provenance stamps"; item 10 was amended to match on 2026-12-10. | (2) in [#4869](https://github.com/lushly-dev/afd/pull/4869) ([session log](sessions/2026-12-09-t3-umbel-collapse-events-envelopes.md)); (3), cursors, locators and principals, open in [#4885](https://github.com/lushly-dev/afd/pull/4885) |
| 2026-12-10 | Phase 7 step 1, pull request 3 of 3 ([#1931](https://github.com/lushly-dev/afd/issues/1931)) | Updates the row above, "Phase 7 step 1, pull request 2 of 3": principals (0 and 1) collapse to version 2 (version 1's shape), cursors (0 and 1) to version 2 (`v2:` plain, `v2.` sealed), cursor files (0) to version 1 (D234, owner 2026-12-10: version 0 shipped in the preview and stays frozen) and locators (1 and 2) to version 3 (number or sealed `r1.` revision), each with one schema file. Owner decisions (Focus, 2026-12-09): a client's old cursor is refused with `INVALID_CURSOR` ("predates the upgrade"), not translated; host cursor files migrate to version 1; principals and locators are wire-only. `umbel workspace migrate` moves each space's cursor files and event-line cursors. Step 1's collapse is complete: `migrate_fixtures.rs` fails if a shape gains a second version | Merged in [#4885](https://github.com/lushly-dev/afd/pull/4885) ([session log](sessions/2026-12-10-t3-umbel-collapse-cursors-locators.md)) |
| 2026-12-12 | Phase 7 step 4 ([#4918](https://github.com/lushly-dev/afd/issues/4918), [D265](decisions.md)) | Updates the 2026-10-31 row, "Windows in the `umbel.yml` matrix (key permissions, file locks, signals)": closes all remaining open items on Windows — `umbel.yml`'s `windows` job runs clippy and the workspace tests minus PostgreSQL on pull requests and merge groups (`host` and `plugins` slices); `umbel workspace doctor` checks `keys.present` and `stores.memory_modes` on Windows; key files, `http.token` and the embedded stores get protected owner-only DACLs; `serve --http` handles `Ctrl+C` and `Ctrl+Break` and has a Windows console-interrupt test | Merged in [#5005](https://github.com/lushly-dev/afd/pull/5005) ([session](sessions/2026-12-12-t3-umbel-p7-step4-4918.md)) |

### Follow-ups: to 2026-11-18, every area

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-10-30 | Design session | Decide the first external integration, open decision O1; it sets the connector contract | Open, owner's decision |
| 2026-10-30 | Design session | Harness channels must negotiate MCP 2025-11-25 or earlier; keep the SDK's compatibility on push paths and re-check watchlist row W15 | Open |
| 2026-10-30 | Design session | Refresh the trajectory watchlist rows before each phase specification, in particular W2 and W3 ahead of 2027-03-30 | Open, recurring; refreshed 2026-10-31 for phase 0 |
| 2026-10-30 | End-to-end review | Reconcile vocabulary and the proposal record with the Agent Engine proposal, whose modules are Umbel's plugins and whose loop overlaps the curator | Open |
| 2026-10-31 | Phase 0 review | AFD: an accessor for `McpServer`'s default instructions, so a host can add a line without replacing them | Open, AFD, if wanted |
| 2026-10-31 | Phase 0 specification | Windows in the `umbel.yml` matrix (key permissions, file locks, signals) | Partial Windows support, merged in [#1296](https://github.com/lushly-dev/afd/pull/1296) (2026-11-15): hosted trust files are judged by owner and ACL; Windows test and conformance portability is implemented. Independent index opens are coordinated since [#1283](https://github.com/lushly-dev/afd/issues/1283) (2026-11-16 row), and `.managed.json` since [#1463](https://github.com/lushly-dev/afd/issues/1463) (2026-11-17 row). Since [#2967](https://github.com/lushly-dev/afd/pull/2967) (2026-11-27, which the owner agreed to that day) `umbel.yml`'s daily and manual `windows` job runs the workspace clippy steps and the stores' and person store's tests on Windows. Open: the rest of the suite on Windows, a leg on every pull request included; the doctor's `state.keys` and `stores.memory_modes`, still unchecked on Windows; the keys, token and stores the host creates owner-only on Unix get no narrowed ACL on Windows (they inherit their directory's); no Windows test of a console interrupt stopping `serve --http` (the SIGINT and SIGTERM test is Unix-only) |
| 2026-11-01 | Phase 0 step 4 | AFD's Rust schema validation has no `pattern` keyword, so a schema using it is refused at registration and the handler checks the `consumer` pattern itself (spec "Amendments from step 4"); decide whether AFD adds `pattern` across languages (see `spec/validation.md`) | Open |
| 2026-11-01 | Phase 1 review | Operating-system sandboxing for stdio mounts: a stdio child runs as the host's user and can read `state/keys/` and every space (owner decision 2) | Open, a later phase; owner to place |
| 2026-11-01 | Phase 1 specification | A precompiled component cache; wasmtime's `Component::deserialize` is `unsafe`, which the crate forbids | Open, phase 7 or when startup cost is measured |
| 2026-11-01 | Phase 1 specification | A mount's tool snapshot under `state/`, so one-shot CLI calls do not spawn every mounted server | Open, a later phase |
| 2026-11-01 | Phase 1 specification | WIT world 2.0.0 on WASI 0.3 when a wasmtime long-term line supports the async component model (about 60), or the owner decides to leave the long-term line (W17, restated after review) | Open |
| 2026-11-01 | Phase 1 specification | MCP prompts in AFD servers, after the resources and Skills proposal of step 0a | Open, AFD; recorded as the next step of the [proposal](../../../docs/features/complete/mcp-resources-skills/mcp-resources-skills.proposal.md#implementation-plan) on 2026-11-01 |
| 2026-11-01 | Phase 1 specification | The `http` and `secrets` grants, each with a required per-instance `allow` list, and moving an HTTP mount's `bearer_env` under `secrets` | Open, the first plugin that needs outbound calls; `secrets` by phase 5 |
| 2026-11-01 | Phase 1 step 6 | Remove the three `--suppress` rules from `tests/scripts/external-clients.sh`: Umbel's built-in command descriptions need an action verb and 20 characters, `event-list`'s schema is complex, and the todo example's overlap and complexity warnings need a decision | Open, a later phase: step 8 changes nothing under `src/`, where the descriptions and `event-list` live |
| 2026-11-01 | Phase 2 specification | Store grants for components: WIT world `umbel:plugin/plugin@1.1.0` with store imports | Open, the first phase that needs a component reading stores. 2026-11-16: world 1.1.0 carries no store import (D189); store grants for components wait for a later minor version of world 1 and the owner's decision, asked on [#1364](https://github.com/lushly-dev/afd/issues/1364). Answered 2026-11-16 (D192, D193): read-only `documents` and `index` in world 1.2.0 when a component first needs them, tracked in [#1381](https://github.com/lushly-dev/afd/issues/1381); no write grant in protocol 1 |
| 2026-11-01 | Phase 2 specification | Documents as MCP resources (`kb://`) once a permission-filtered listing exists | Open, after phase 5 |
| 2026-11-01 | Phase 2 specification | Restore from `store-backup` | Done 2026-11-26 for the embedded backend ([D214](decisions.md), [#1772](https://github.com/lushly-dev/afd/issues/1772), in [#2740](https://github.com/lushly-dev/afd/pull/2740)): `store-restore`, `workspace-backup` and `workspace-restore`, and a copy before each migration. The archive half stays phase 6 step 6's |
| 2026-11-01 | Phase 2 specification revision | Measure chunk sizes against S57 (about 250-token chunks with overlap) with the eval harness once its baseline exists | Open, after phase 2 step 9 |
| 2026-11-01 | Phase 2 specification | A per-collection option to block, not only flag, content the write scan matches | Open, when a deployer asks |
| 2026-11-01 | Phase 2 specification | Watching collection roots instead of an explicit `knowledge-refresh` | Open, later |
| 2026-11-01 | Phase 2 step 3 | A snippet is 240 characters; section 8.2's 480 for the detailed form needs a length on `IndexQuery` (C11) | Open, when a deployer asks: step 6 kept 240 characters for both formats ([F5](phases/2-knowledge/spec.md#amendments-from-step-6)) |
| 2026-11-01 | Phase 2 step 4 | `store-check` cannot exclude a trace that is "open" (started, not finished) because the journal appends only finished entries; its 60-second rule is the only exclusion, so a handler that runs longer than a minute and whose store changes are older than that can be reported once as a missing journal entry (a warning, never a failure) | Open, accepted ([amendment D10](phases/2-knowledge/spec.md#amendments-from-step-4)) |
| 2026-11-01 | Phase 2 step 5 | `scripts/affected/suites.mjs` mirrors `umbel.yml` for `pnpm verify` and was not updated for the `knowledge` job's three new crates or the `check` job's matching `--exclude`s, because changing that file scopes every package for `ci.yml` (a full TypeScript run); verify still tests the crates (through `--workspace`) and lints them. Mirror the workflow the next time a pull request touches `suites.mjs` anyway | Open, phase 2 owning agent |
| 2026-11-01 | Phase 2 step 5 | A plugin id cannot hold a hyphen (`^[a-z][a-z0-9]{0,31}$`), so `sources-filesystem` is the plugin `sources` and owns the `sources-` domain; a connector plugin for another system (O1) will need its own domain, or phase 1's grammar will need to separate a plugin's id from its domain | Open, O1 |
| 2026-11-01 | Phase 2 step 4 | The `umbel.yml` `check` and `msrv` jobs now build SQLite and tantivy through the host's default feature; measure their time on the first hosted run and raise or split their timeouts if needed | Open, phase 2 owning agent, after the first hosted run |
| 2026-11-01 | Phase 2 step 6 | `scripts/affected/suites.mjs` mirrors `umbel.yml` for `pnpm verify` and was not updated for the `knowledge` job's new crate or the `check` job's matching `--exclude` (the same reason as step 5); verify still tests and lints the crate through `--workspace`. Mirror the workflow the next time a pull request may rescope `ci.yml` | Open, phase 2 owning agent |
| 2026-11-01 | Phase 2 step 9 | Graph expansion scores a neighbour at 0.3 x its parent's whole score, so link neighbours of a strong match outrank weaker direct matches: nDCG@10 of the exact queries is 0.9368 with expansion and 1.0 without (cross-space 0.8181 against 0.8842), while multi-hop recall goes from 0 to 1 ([Amendments](phases/2-knowledge/spec.md#follow-ups)). A normalised or capped share is a ranking change to try against the baseline in its own pull request | Open, when a deployer asks |
| 2026-11-01 | Phase 2 step 9 | A byte-identical eval report across Linux and macOS is not asserted (tantivy's IDF uses the platform's `ln`); the baseline's 0.02 tolerance absorbs it. Compare the two hosted legs' uploaded reports on the first scheduled macOS run | Open, phase 2 owning agent, after the first scheduled run |
| 2026-11-01 | Shared plugin manifest proposal | The [shared plugin manifest proposal](../../../docs/features/complete/plugin-manifest/plugin-manifest.proposal.md), written for Loam's phase 1, keeps every Umbel manifest key and meaning and needs no Umbel change. Umbel's manifest versions 1 and 2 conform to its core version 1 as they are. It replaces the "Room for Loam" plan (phase 1 specification section 2; D37's consequence) of Loam referencing this schema's `$defs`: `plugin.kind`, `domain`, `command` and `expose` are closed and Umbel-specific. Optional for Umbel: its step 3 (the core vectors in `tests/schemas.rs`; a later manifest version that `$ref`s the core). If Umbel agrees, it annotates D37 and "Room for Loam" to point there. The proposal also covers Umbel instances joining Loam as headless mounted apps, over loopback HTTP with the bearer token or stdio, and needs nothing from Umbel for that. It asks Umbel's owner U1 to U4: CORS for a browser-hosted Loam (recommended no for now; it would amend D32 for preflights), reach beyond loopback before phase 5 (recommended no), a host description or server card, and unifying space with Loam's scope. Owner questions 2 and 5 ask whether Umbel should carry and project `ui`, and accept a multi-member Loam over one principal per transport (D32) | Decided 2026-11-26 as recommended, recorded in [D220](decisions.md) with step 3's test ([#1205](https://github.com/lushly-dev/afd/issues/1205)) |
| 2026-11-01 | Phase 2 step 7b | A bare nested name in inline code (`apply_step` for `Type::apply_step`) is not a `mentions` edge, only a qualified name or a top-level symbol's name is ([I1](phases/2-knowledge/spec.md#amendments-from-step-7b)); a symbol table that follows the code documents would be needed for the rest | Open, when a deployer asks |
| 2026-11-01 | Phase 2 step 7b | The `knowledge` job gained the `code` feature's tree-sitter build (about 16 CPU seconds) and two legs for the crate without it (clippy and the tests); measure the job on its first hosted run against the 15-minute timeout. `scripts/affected/suites.mjs` does not mirror the two new legs either (see the step 6 row) | Open, phase 2 exit |
| 2026-11-01 | Phase 2 step 7b | Symbols are Rust, Python, TypeScript and JavaScript definitions only (no fields, enum variants, Python module constants, or other languages); each language is a grammar crate and a query file | Open, when a deployer asks |
| 2026-11-11 | Ideas proposal | What an `ideas` plugin asks of the host, each as a general change with a fallback inside the plugin: durable, agent-writable records that carry their standing, which amends principles 8 and 9 and D9 and is read with D98 (P1); indexed plugin records (P2); matching by words and by meaning on the index trait, which builds the embedding lane and answers O4 for spaces of short records (P3); a graph with more than one writer, declared edge kinds and record origins (P4); content identity for documents (P5); shared run and proposal shapes in the SDK (P6); demand signals a plugin can read (P13). It also proposes one hierarchy semantics with vectors, and a Rust engine for it in `foundations/`, shared with Violet (P7), and asks phase 6 to certify a managed PostgreSQL over direct connections (P10). An instance is to run hosted over stateless MCP, on one machine once phase 5 exits. The [Ideas plan](../../../docs/features/complete/ideas/ideas.proposal.md), section 6, has each change with what happens if it is declined. Since the 2026-11-11 revision the list also holds a review on the person page (P15), erasure for a plugin's records (P16), uploads that pass through no model (P17) and guidance from a plugin (P18) | Open. On 2026-11-11 the owner directed that the Ideas plan carry on through its phases and that each change be host work, on the proposal's recommendation (its section 11). P1 is decided as D157 (2026-11-11, step A1), under the owner's direction and not yet read by him, a documents-only change that amends principles 8 and 9 and D9 and is read with D98. Nothing else in Umbel changes until each change is specified here and approved: P2, P3 and P15 to P18 in step A2, the rest in its phase E. P2 and P3 were specified 2026-11-11 in the [records host specification](plugins/ideas/host-records.spec.md) (D158 to D171), under the owner's direction and not yet read by him; P15 to P18 remain for step A2. Progress is in the [status](../../../docs/features/complete/ideas/STATUS.md) |
| 2026-11-11 | Records host specification | The PostgreSQL backend must implement `DocumentStore`'s eleven record-lane methods and pass the suite's `lane`, `standing` and `matching` groups, with terms and key values found by lookup value and text sealed, as phase 6 plans for memory. Phase 6's specification was written before them and is not edited by the records specification. The two also name the same numbers, store traits version 3 (D133, D170) and workspace configuration version 6 (D142, D170): whichever lands second takes the next number and renames its schema file | In progress in [#3655](https://github.com/lushly-dev/afd/issues/3655) (2026-12-01): PostgreSQL schema v2 implements all 12 record-lane methods (`lane`, `standing`, `matching`, `quota` passing on PostgreSQL + SoftHSM; amendments in [phase 6 spec](phases/6-backends/spec.md#amendments-from-3655-postgresql-record-lane-schema-v2)). Renumbering already settled in phase 6 steps 1–2 (traits v4, config v9) |
| 2026-11-12 | Records host specification, step B4's review | The `hybrid_surface` test binary died once with SIGBUS (signal 10) during `cargo test --locked --workspace`, after nine of its thirteen tests had passed and with no test failed; it passed three times alone and in the next full run. The crash report shows the `umbel-usage` recorder thread in `usage::recorder::Writer::run` reading the WAL shared-memory mapping of `usage.sqlite3` ("FS pagein error"): most likely the recorder outliving a test's temporary directory, so its mapping's file is gone under it. Raised by step B4's review; not fixed there | Open: whoever next owns the usage recorder or that test, to join the recorder thread before a test's directory is dropped |
| 2026-11-12 | Records host specification, step B4's review | Since the match bound counts a kind's postings whoever wrote them, a principal who may write to a declared kind can push it past 4 000 000 postings and stop matching for every reader of it. Declared kinds have no write quota, and the doctor's `records.size` counts records, not postings | Partially closed 2026-11-23 in step B6 ([#2320](https://github.com/lushly-dev/afd/pull/2320), [#2003](https://github.com/lushly-dev/afd/issues/2003)): `records.size` now warns past both 100 000 records and 4 000 000 postings (`LaneStatus.postings`, A62). Still open: a write quota on declared puts (step A3 or a host step). The same writer can also watch the size and timing of others' writes by padding the kind to the bound (the specification's section 14, after the focused review) |
| 2026-11-12 | Ideas plan, step A3 | The [Ideas plugin specification](plugins/ideas/spec.md) and its [review host specification](plugins/ideas/host-review.spec.md) had one independent review on 2026-11-12, all findings taken | Open: a focused pass on the revision, before steps H0 and C1 |
| 2026-11-12 | Ideas plan, step A3 | `ideas-ask` and `ideas-find` rank by words only even after a meaning lane is served, since the host's ranked find has none | Open: a host change after step B6 |
| 2026-11-12 | Ideas plan, step A3 | Workspace configuration version 7 is taken by D180's `[person]` keys; phase 6's specification also names configuration numbers (D170's renumbering rule) | Open: whichever lands second renumbers |
| 2026-11-17 | Component journal specification | A deployer-chosen journal mode for a mounted tool, the same `[plugins.<id>.journal]` key on a mounted instance | Open, the first deployer who needs it |

## Session log

Each session records itself in its own file in [sessions/](sessions/), added by the pull
request that does the work. Two branches add two different paths, so neither git's merge nor the
merge queue's rebase can conflict on the log, as two rows at the end of one table did
([#2665](https://github.com/lushly-dev/afd/issues/2665)). [sessions/README.md](sessions/README.md) gives the file's shape.

- **Name:** `<date>-<branch>.md`, the date absolute and the branch with each `/` as `-`, so the
  folder lists in date order. A branch that records again edits its own file, which keeps its
  first date.
- **Area:** one line, `- Area:` and one of:
  - `phase 5, auth and hosted`
  - `phase 6, backends`
  - `the plugin contract, worlds and the component journal`
  - `the components plugin`
  - `the ideas plugin and its host records`
  - `every other area`
- **Lines:** each within the limit, as every line here is: `scripts/check-doc-lines.mjs` checks
  every `.md` file in the folder. A record is prose and takes as many lines as it needs.

An area's sessions: `grep -l "^- Area: phase 5" endpoints/umbel/docs/sessions/2*.md`. The tables
the log kept to 2026-11-27 are in the [session archives](#archive), in the tables they were
written in.

## Archive

Moved verbatim on 2026-11-23 ([#1803](https://github.com/lushly-dev/afd/issues/1803)), and the last session tables on 2026-11-27 ([#2665](https://github.com/lushly-dev/afd/issues/2665)); nothing in them is current.

| File | Holds |
| --- | --- |
| [STATUS.archive-2026-11-phases-0-1.md](STATUS.archive-2026-11-phases-0-1.md) | Phases 0 and 1, and the Phases rows the split shortened |
| [STATUS.archive-2026-11-documents.md](STATUS.archive-2026-11-documents.md) | The Documents table as it stood, and the decision ranges it listed to D198 |
| [STATUS.archive-2026-11-phase-2.md](STATUS.archive-2026-11-phase-2.md) | Phase 2, knowledge |
| [STATUS.archive-2026-11-phase-3-1.md](STATUS.archive-2026-11-phase-3-1.md) | Phase 3, memory and context, with the 2026-11-02 handoff (part 1 of 2) |
| [STATUS.archive-2026-11-phase-3-2.md](STATUS.archive-2026-11-phase-3-2.md) | Phase 3, memory and context, with the 2026-11-02 handoff (part 2 of 2) |
| [STATUS.archive-2026-11-phase-4-1.md](STATUS.archive-2026-11-phase-4-1.md) | Phase 4, the curator (part 1 of 2) |
| [STATUS.archive-2026-11-phase-4-2.md](STATUS.archive-2026-11-phase-4-2.md) | Phase 4, the curator (part 2 of 2) |
| [STATUS.archive-2026-11-phase-5-1.md](STATUS.archive-2026-11-phase-5-1.md) | Phase 5's detail and merged steps, and what the Phases table gave each further plugin to 2026-11-18 (part 1 of 2) |
| [STATUS.archive-2026-11-phase-5-2.md](STATUS.archive-2026-11-phase-5-2.md) | Phase 5's detail and merged steps, and what the Phases table gave each further plugin to 2026-11-18 (part 2 of 2) |
| [STATUS.archive-2026-11-follow-ups.md](STATUS.archive-2026-11-follow-ups.md) | Follow-up rows closed, done, filed, settled or superseded |
| [STATUS.archive-2026-11-sessions-1.md](STATUS.archive-2026-11-sessions-1.md) | The session log to 2026-11-23 (part 1 of 6) |
| [STATUS.archive-2026-11-sessions-2.md](STATUS.archive-2026-11-sessions-2.md) | The session log to 2026-11-23 (part 2 of 6) |
| [STATUS.archive-2026-11-sessions-3.md](STATUS.archive-2026-11-sessions-3.md) | The session log to 2026-11-23 (part 3 of 6) |
| [STATUS.archive-2026-11-sessions-4.md](STATUS.archive-2026-11-sessions-4.md) | The session log to 2026-11-23 (part 4 of 6) |
| [STATUS.archive-2026-11-sessions-5.md](STATUS.archive-2026-11-sessions-5.md) | The session log to 2026-11-23 (part 5 of 6) |
| [STATUS.archive-2026-11-sessions-6.md](STATUS.archive-2026-11-sessions-6.md) | The session log to 2026-11-23 (part 6 of 6) |
| [STATUS.archive-2026-11-sessions-7.md](STATUS.archive-2026-11-sessions-7.md) | The session log from 2026-11-23 to 2026-11-27, its last tables; moved on 2026-11-27 ([#2665](https://github.com/lushly-dev/afd/issues/2665)) |
