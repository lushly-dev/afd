# Loam status

Epic: [#1541](https://github.com/lushly-dev/afd/issues/1541). File new work for a phase under that phase's epic, and work outside a phase under [#3396](https://github.com/lushly-dev/afd/issues/3396): #1541 holds GitHub's limit of 100 sub-issues less a few ([#3382](https://github.com/lushly-dev/afd/issues/3382)).

Read this before anything else in the area, and update it before you end a
session that changed Loam. It is the source of truth for progress: an agent
should never have to scan the codebase to learn what is current.

This file is the index: the phases, the steps not merged yet, the open follow-ups and the rules of the session log, whose entries are files in [sessions/](sessions/). What it held to 2026-11-23, finished phases' detail, merged step lines, closed follow-ups and the session log, moved verbatim to the archive files [listed at the end](#archive).

## Overview

Where Loam stands, on one screen, as of 2026-12-05. It sums up the sections below; the [Phases](#phases) table, the step lines and the [decision log](decisions.md) win where they differ.

| Phase | State | Waits for |
| --- | --- | --- |
| Design review, 0, 1 and 2 | Done or exited, the last on 2026-11-09 | Nothing |
| [3. Identity](#3-identity) | Exited 2026-11-26, both parts of its exit (10.1): the hosted criterion beside the local one | Nothing |
| [4. Settings, experiments, notifications, overlays](STATUS.archive-2026-11-phases-3-6-1.md#4-settings-experiments-notifications-overlays) | Exited 2026-11-23; the exit is local (D126) | Nothing |
| [5. Bus, copilot and mounted servers](#5-bus-copilot-and-mounted-servers) | Exited 2026-11-30 (Milestones A 2026-11-26, B 2026-11-29, C 2026-11-30); `--phase 5` exits 0 | Nothing |
| [6. Hosts and distribution](#6-hosts-and-distribution) | Exited 2026-12-02 (M1 2026-11-23; M2, M3, M4 and full exit 2026-12-02); `--phase 6` exits 0 on attempt 1 | Nothing |
| [7. Builder](#7-builder) | **Specification approved 2026-12-05** ([#4298](https://github.com/lushly-dev/afd/pull/4298)), D190 to D199 decided and Q1 to Q6 answered as recommended; its 13 jobs are checked scenarios; D189's measurements complete; epic [#4314](https://github.com/lushly-dev/afd/issues/4314) | Nothing |
| 8 and the collaboration service | Not started | Phase 8: phase 7's exit. The service: its own specification (D46; phases 2 and 6 exited) |

- **Open now:** no open phase steps remain in phases 0 to 6 (phase 5 exited 2026-11-30, optional step 15 off exit per D149; phase 6 exited 2026-12-02); the [AFD prerequisites](#afd-prerequisites), where phase 5's records for the Agent Engine remain; the [open follow-ups](#follow-ups-not-yet-issues); and the lane boundary in [the frozen hosted lane](#the-frozen-hosted-lane) (D173's hold lifted 2026-11-29 when phase 5's milestone B was reached).
- **Owner decisions waiting:** none on the hosted lane: D173's hold lifted on 2026-11-29 when phase 5's milestone B was reached, unblocking phase 6's steps 8 to 10. Phase 2's questions [open with the owner and not depended on](#2-scope-projects-and-documents): D65's reach and whether an agent may ever cause a person's unsaved edits to be lost. Phase 6's Q7 and Q8 on 10.5's store file ([#1928](https://github.com/lushly-dev/afd/issues/1928)) were answered 2026-11-29 (D182, D183): the desktop backs its store up at each start, from step 11d, and keeps no IndexedDB copy after the move. The decision log's [open decisions](decisions.md#open-decisions) are all closed.
- **Where a session writes:** its step's line under [Phase detail](#phase-detail), its own file in [sessions/](sessions/) ([Session log](#session-log)), and a row at the end of its area's follow-ups table for each follow-up it raises. Follow-ups: [phase 3](#follow-ups-phase-3-identity), [4](#follow-ups-phase-4-settings-experiments-notifications-overlays), [5](#follow-ups-phase-5-bus-copilot-and-mounted-servers), [6](#follow-ups-phase-6-hosts-and-distribution), [every other area](#follow-ups-every-other-area). The rules: [How to keep this file](#how-to-keep-this-file). History: [Archive](#archive).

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
  those blocks; the phase folder holds the detail (decisions D16 and D17).
- **Dates are absolute.** Never "last week".
- **A step edits its own lines and no others.** Every planned step of a phase
  that has started has one line under its phase's **Steps**, made before the
  step starts. Its state is `not started`, `in progress` with the branch or
  pull request, or `merged in #N` with the date; its record follows on that
  line or is linked from it. A step changes that line, adds its own file to the
  session log and, if it raises any, rows to its area's table in the
  follow-ups. It edits no other line.
  A blank line parts the step lines not merged yet, because
  git reports a conflict when two branches change adjacent lines.
  A step that reaches a milestone or the exit also updates its phase's row in
  the Phases table, which says what the phase waits for and names no step as
  done or next.
- **No sentence or cell says which steps are done, not done, next or latest.**
  Read the step lines: a step can start when it is not started and the steps
  its plan's Order names for it are merged or done. Such a summary is one line
  every step rewrites, so every open branch conflicts on it though nothing
  disagrees.
- **A new row goes at the end of its area's table,** never into the table
  that ends 2026-11-18. Two pull requests from different areas then insert at
  different places. Two from the same area still insert at the same place:
  the one that merges second keeps both rows. A session's record is not a row
  but a file of its own, so two sessions never insert at one place ([#2665](https://github.com/lushly-dev/afd/issues/2665)).
- **A line stays within the limit** in `scripts/policy/doc-line-limits.json`,
  which `scripts/check-doc-lines.mjs` enforces. A longer line that was already
  here is listed there and frozen: it may get shorter, never longer. A record
  that needs more room goes in the phase specification, linked from its line.
  Git history keeps the wording of what was moved or shortened.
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

## The frozen hosted lane

The owner froze the hosted lane on 2026-11-21 (D162, D164; [#1930](https://github.com/lushly-dev/afd/issues/1930)), and on 2026-11-26 held it until phase 5's milestone B was reached (D173). **D173's hold lifted on 2026-11-29 when phase 5's milestone B was reached** ([its exit run](phases/5-copilot/spec.md#milestone-b-2026-11-29)): phase 6's steps 8 to 10 (M2 production profile, OCI image, M4 documents) are now unblocked. The D162 lane boundary, CI split and local identity rules below remain in effect:

- **Phase 6's steps 8 (M2, the production profile), 9 (the OCI image) and 10 (M4's documents) are unblocked** as of 2026-11-29 under D173, beside M1 (reached 2026-11-23), phase 3's step 10 (exited 2026-11-26) and phase 5's milestone C.
- **Fixes that keep the hosted job green are allowed**, whatever caused the break.
- **The lane is `@lushly-dev/loam-host` and the hosted criterion** (`web/test/hosted/`, `web/vitest.hosted.config.ts`, `web/tsconfig.hosted.json`), listed once in `architecture.json`'s `lanes`. `pnpm check:boundaries` refuses an import of the lane from anywhere else, tests included, and any manifest but the web host's devDependency. Phase 3's identity package is not in it: the local Chromium suite's provider-mode tests use its test auth host.
- **For a change, one job builds and tests it:** `loam.yml`'s "Hosted development profile", whose `hosted` gate opens when a lane path changes, one of the lane's `inputs` does (the files outside it that it reads, such as the browser suite's harness and `web/test/mounted/`, which `check:boundaries` holds complete), or something the server imports does (the kernel, `loam-deployment`, identity, an AFD package), or the CLI or anything it imports, which the gate names since the criterion's harness packs apps with it ([#1780](https://github.com/lushly-dev/afd/issues/1780)). A local-path change, such as the chrome, the console, an app or the web host's source, runs only the local jobs. A break that only the built shell causes shows in `loam.yml`'s daily scheduled run (09:17 UTC), which opens every gate as a manual run (`workflow_dispatch`) does, or when the gate next opens; no pull request waits on it. A change's `pnpm check` (`ci.yml`) leaves the lane out, and `pnpm verify --list` plans the same split; a whole-workspace check (a global file such as the root `tsconfig.json`, `check:all`, `ci.yml`'s daily run) and a root `pnpm build` still build it, since no lane job's paths name those files.
- **`local` mode's identity is `LocalAuthAdapter`** (`@lushly-dev/loam-kernel/local-auth`, a subpath, so the kernel-alone bundle stays without the Mock), the Mock's behaviour under its own name: sign-in, the person's id (`mock-user-<email>`), sessions, passkeys and what the session commands answer are unchanged. `MockAuthAdapter` stays in `@lushly-dev/afd-auth` as the test double. Changing local sign-in needs a decision of its own.

## Documents

| Document | State | Evidence | Verified |
| --- | --- | --- | --- |
| [Architecture](architecture.md) | The through line; drafted 2026-10-30 and 2026-10-31, revised after review; the owner read the whole set and approved the direction on 2026-11-01 | [#524](https://github.com/lushly-dev/afd/pull/524), the set and the review fixes | 2026-10-31: three independent reviews (AFD and repository accuracy, cross-document coherence, external facts); every relative link and anchor resolved; portability gate passed |
| [Proposal](proposal.md) | Rationale; the architecture wins where they differ | Same | Same |
| [Decision log](decisions.md) | Every decision, each with its date, who made it and what it amends; any open decision is listed after the log. This cell names none of them, so a new decision edits the log and not this line | Same | Same |
| [Landscape](landscape.md) | Opportunities OP1 to OP12 with dispositions; OP1 to OP8 closed as D39 to D46, OP12 as D47 to D49 | Same | 2026-10-31: primary pages read for the platform, product and standards claims; secondary claims marked |
| [Trajectory watch](trajectory.md) | Current as of 2026-10-31, with rows refreshed by each phase's specification, as each phase's detail records; movements 1 to 8, R1 to R18, W1 to W39 | Same | External claims fact-checked against primary sources on 2026-10-31 |
| [Research](research.md), [Sources](sources.md) | Current as of 2026-10-31; S01 to S79, and S80 to S87 retrieved 2026-11-09 for phase 3, S88 to S97 the same day for phase 6, S98 to S100 on 2026-11-13 for phase 4, S101 to S106 on 2026-11-16 for phase 5 (proposed) | Same | Same |

## Phases

| Phase | State | Owner | Evidence | Next gate |
| --- | --- | --- | --- | --- |
| Design review | Done 2026-11-01 | Owner | This document set; the owner's approval in the session of 2026-11-01 | None |
| AFD prerequisites | Phase 0, 1 and 2 rows done: the shared plugin manifest's step 1 ([`spec/plugin-manifest.md`](../../../spec/plugin-manifest.md), [#677](https://github.com/lushly-dev/afd/pull/677)) and step 2, Loam's profile, with phase 1's exit on 2026-11-02 ([its status](../../../docs/features/complete/plugin-manifest/STATUS.md)). Phase 3's row done ([#934](https://github.com/lushly-dev/afd/pull/934), [#1050](https://github.com/lushly-dev/afd/pull/1050)); phase 5's records for the Agent Engine open; phase 6's handler optional and unused. Rechecked 2026-11-23 ([detail](#afd-prerequisites)) | AFD sessions | [#576](https://github.com/lushly-dev/afd/pull/576) (#527), [#569](https://github.com/lushly-dev/afd/pull/569) (#528), [#581](https://github.com/lushly-dev/afd/pull/581); MCP resources specified in [#588](https://github.com/lushly-dev/afd/pull/588), Rust in [#608](https://github.com/lushly-dev/afd/pull/608), TypeScript in [#615](https://github.com/lushly-dev/afd/pull/615) | Phase 5's row; see the phase detail |
| 0. Kernel, chrome and design foundation | Exited 2026-11-01: E1 to E10 pass in `loam.yml` on `main` ([run 41367284963](https://github.com/lushly-dev/afd/actions/runs/41367284963) at `1405e3c0`) | Phase 0 agent | [Phase 0 specification](phases/0-kernel-chrome/spec.md); follow-ups filed as #655 to #664 | None; phase 1 may start |
| 1. App contract | Exited 2026-11-02: E1 to E13 pass in `loam.yml` on `main` ([run 41452945001](https://github.com/lushly-dev/afd/actions/runs/41452945001) at `d7b8f9fc`), E3 and E4 through a test-only relay | Phase 1 agent | [Phase 1 specification](phases/1-app-contract/spec.md); the [shared plugin manifest proposal](../../../docs/features/complete/plugin-manifest/plugin-manifest.proposal.md), approved 2026-11-01 | None; phases 2 and 3 may start |
| 2. Scope, projects and documents | Exited 2026-11-09: E1 to E14 and D1 to D10 pass in `loam.yml` and `ci.yml` on `main` ([run 42699728786](https://github.com/lushly-dev/afd/actions/runs/42699728786) and [run 42699734639](https://github.com/lushly-dev/afd/actions/runs/42699734639) at `9815022f`; [exit run](STATUS.archive-2026-11-phase-2-2.md#exit-run-2026-11-09)). E5 through a test-only handler, which does not prove identity over MCP or a hosted server; E6 through a test-only relay, which does not prove a hosted server or more than one person | Phase 2 agent | [Scope and projects](phases/2-scope-projects/spec.md) and [documents](phases/2-documents/spec.md) (D35); follow-ups filed as #851 to #889 | None; phase 4 may start, and phase 2's part of phase 5's and the collaboration service's gates is met |
| 3. Identity | **Exited 2026-11-26**: both parts of 10.1 pass in `loam.yml` and `ci.yml` on `main` (runs 45917448362 and 45917451121 at `19db954e`; [exit run](#exit-run-2026-11-26)): the hosted criterion, P3-H1 to P3-H5, on phase 6's development profile with the server's own provider, kernel and relay, beside the local criterion met 2026-11-22 through a test-only auth host and handler. Specification approved by the coordinator 2026-11-09 ([phase 3 specification](phases/3-identity/spec.md)); the owner's questions answered (D95 to D98, D110, D111). Each step's state is its line under [phase detail](#3-identity) | The phase 3 owning agent | [Phase 3 specification](phases/3-identity/spec.md) | Nothing; #852 and #853 close with the exit's record, [#2770](https://github.com/lushly-dev/afd/pull/2770) |
| 4. Settings, experiments, notifications, overlays | **Exited 2026-11-23**: P4-E1 to E17 (E11 withdrawn) pass in `loam.yml` and `ci.yml` on `main` at `b1f08138` ([local exit run](STATUS.archive-2026-11-phases-3-6-1.md#local-exit-run-2026-11-23)); the exit is local (D126). Specification approved 2026-11-13 ([#1139](https://github.com/lushly-dev/afd/pull/1139)); the owner's Q1 to Q5 answered 2026-11-18 (D154 to D158). Each step's state is its line under [phase detail](STATUS.archive-2026-11-phases-3-6-1.md#4-settings-experiments-notifications-overlays) | The phase 4 owning agent | [Phase 4 specification](phases/4-settings/spec.md) | None: phase 4 has exited (D125, D126) |
| 5. Bus, copilot and mounted servers | **Exited 2026-11-30**: Milestones A (2026-11-26), B (2026-11-29), and C (2026-11-30) reached; `P5-A1`–`P5-A9`, `P5-B1`–`P5-B10`, `P5-C1`–`P5-C6`, and `P6-X1` pass on `main` at `8d30b54a` ([exit run](phases/5-copilot/spec.md#phase-5-exit-milestone-c-2026-11-30); D141 to D153, D169 to D171, D176 to D181; `P5-B-opt` off exit per D149). Each step's state is its line under [phase detail](#5-bus-copilot-and-mounted-servers) | The phase 5 owning agent | [Phase 5 specification](phases/5-copilot/spec.md); open follow-ups filed as #3571–#3586, #3592 | None: phase 5 has exited, unblocking phase 6's step 13 and phase 7 |
| 6. Hosts and distribution | **Exited 2026-12-02**: M1 (2026-11-23), M2, M3, M4 and all 31 Phase 6 rows (`P6-E1`–`E9`, `P6-H1`–`H11`, `P6-M1`, `P6-I1`, `P6-D1`–`D8`, `P6-X1`) plus reused Phases 0–3 pass on `main` at `6da6dc4a`, attempt 1 ([exit run](phases/6-hosts/spec.md#phase-6-exit-2026-12-02)). Each step's state is under [phase detail](#6-hosts-and-distribution) | The phase 6 owning agent | [Phase 6 specification](phases/6-hosts/spec.md); open follow-ups filed as #3825–#3842, #3859, #3860, #3862–#3864 (plus existing #3580) | None: phase 6 has exited, unblocking phase 7 and the collaboration service |
| 7. Builder | **Specification approved 2026-12-05** on [#4298](https://github.com/lushly-dev/afd/pull/4298) by the coordinator, relaying the owner through Focus, after two reviews, seven re-checks and the pull request's two-model review ([review record](phases/7-builder/spec.md#review-2026-12-05)); its 13 jobs are checked scenarios ([phase 7 specification](phases/7-builder/spec.md)). D189's three measurements are its [section 0](phases/7-builder/spec.md#0-measurements-before-approval-d189): no engine or webview gives a dedicated worker `RTCPeerConnection`, while in the three local engines a view's frame and the copilot frame sent packets to a host of the code's choosing; a prototype renderer is 1.7 KB gzip beside a 33 KB kit; all 11 Violet kit elements ran end to end from a worker in three engines. D190 to D199 decided; Q1 to Q6 answered as recommended. Epic [#4314](https://github.com/lushly-dev/afd/issues/4314); amendments D201 to D222 decided 2026-12-05 ([#4332](https://github.com/lushly-dev/afd/pull/4332)); step 1, the jobs, merged in [#4392](https://github.com/lushly-dev/afd/pull/4392); steps 2 to 8 built, each on its line under [phase detail](#7-builder) | The phase 7 owning agent | [Phase 7 specification](phases/7-builder/spec.md) | Nothing: steps 9 (the builder profile) and 10 (export and import) are next |
| 8. Guides and the first consumer | Not started | None | None | Phase 7 exit criterion met |
| Collaboration service (unnumbered) | Not started | None | None | Phases 2 and 6 exited; its own specification (D46) |

## Phase detail

The design review and phases 0, 1, 2 and 4 are done or exited: their detail is archived, with each open phase's detail and merged steps (see [Archive](#archive)). The AFD prerequisites stay here whole, since some are open; an open phase below keeps the lines a step still edits, and phase 2 the questions still open with the owner.

### AFD prerequisites

- **State:** phase 0 rows done; phase 2 rows done; phase 1, 3 and 5 rows
  partly open. Last verified 2026-11-01 against `main` at `b0782de7`, from
  the AFD status files of the three features.
- **Done:**
  - The browser-safe `@lushly-dev/afd-server/direct` entry with
    `createDirectRegistry`, the journal, replay and the WebCrypto approval
    middleware, under bundle budgets checked in
    `packages/server/src/entry-points.test.ts`
    ([#527](https://github.com/lushly-dev/afd/issues/527), closed by
    [#576](https://github.com/lushly-dev/afd/pull/576)).
  - AFD contexts and the lazy strategy in the direct registry (#527 part 3),
    and `DirectClient` `allow` enforced per routed command
    ([#581](https://github.com/lushly-dev/afd/pull/581)).
  - Declared context fields: the MCP server forwards a declared `_meta`
    key into the command context, and the journal keeps fields declared
    `journal: true` ([#528](https://github.com/lushly-dev/afd/issues/528),
    closed by [#569](https://github.com/lushly-dev/afd/pull/569)); clients
    that cannot set `_meta` can send the meta-tools' `meta` argument
    ([#589](https://github.com/lushly-dev/afd/pull/589)).
  - Loam's kernel refusing badly named commands needs no AFD change: the
    kernel does it (architecture, prerequisites table).
  - Serving MCP resources, the Skills extension, `ui://` resources with
    `_meta.ui` and extra tool `_meta` from the TypeScript server, on `/mcp`
    and stdio in both eras (step 2 of
    [MCP resources and skills](../../../docs/features/complete/mcp-resources-skills/STATUS.md),
    [#615](https://github.com/lushly-dev/afd/pull/615), merged 2026-11-01
    as `c80a9b4d`).
- **Not done:**
  - Phase 1: the shared plugin manifest is approved
    ([proposal](../../../docs/features/complete/plugin-manifest/plugin-manifest.proposal.md),
    [status](../../../docs/features/complete/plugin-manifest/STATUS.md)), and its step 1, the core
    schema and cases in `spec/` ([`spec/plugin-manifest.md`](../../../spec/plugin-manifest.md)),
    landed in [#677](https://github.com/lushly-dev/afd/pull/677). Its step 2, Loam's profile, reader, `app check` and the mounted
    loader's instances, is phase 1 work, proven against a real Umbel instance (D57). It also
    covers Umbel instances as headless apps (step 8, after Umbel's phase 2 and Loam's phase 5).
    The owner decided its questions on 2026-11-01 (D54 to D58).
  - Phase 3: the TypeScript token-verification layer, `scopes` and
    `credentials` (MCP Authorization proposal).
  - Phase 5: agent, delegation, run and session records proposed to the
    Agent Engine. The `apps` exposure flag (D30) is done: phase 5's step 0b,
    [#1591](https://github.com/lushly-dev/afd/pull/1591), in TypeScript and Rust, with Python and C++ parity
    [#1513](https://github.com/lushly-dev/afd/issues/1513).
  - Phase 6, optional: a fetch-style `createMcpHandler`.
  Nothing waits on Rust parity since D25, and the FAST-AF and Violet units
  are consumable from the workspace.
- **Rechecked 2026-11-23** ([#1803](https://github.com/lushly-dev/afd/issues/1803)): phase 1's item is done but its step 8: the shared plugin manifest's step 2 was done with phase 1's exit on 2026-11-02, and step 8 is deferred to [#1208](https://github.com/lushly-dev/afd/issues/1208) ([its status](../../../docs/features/complete/plugin-manifest/STATUS.md)). Phase 3's item is done: the TypeScript resource-server layer, token verification ([#934](https://github.com/lushly-dev/afd/pull/934)), scopes ([#1050](https://github.com/lushly-dev/afd/pull/1050)) and credentials (M1 to M7, [MCP Authorization's status](../../../docs/features/complete/mcp-authorization/STATUS.md)). Phase 5's records for the Agent Engine stay open; phase 6 does not need the handler (its specification, D36), which stays optional.
- **Note:** the shared plugin manifest, the `apps` exposure flag, `_meta`
  forwarding, declared journal fields, and serving MCP Apps resources from
  AFD servers are AFD-wide changes; each that crosses languages needs a
  `docs/features` proposal, spec first, before Loam implements against it
  (D15). Scope itself stays a field Loam adds to the command context (D31).

### 2. Scope, projects and documents

- **Detail and merged steps:** [archived 2026-11-23](STATUS.archive-2026-11-phase-2-1.md#2-scope-projects-and-documents).
- **Open with the owner, and not depended on:** D65's reach. Phase 2's views are first-party. WebRTC from a view (#711) was decided on 2026-11-26 as D185: accepted while views are first-party, with `webrtc 'block'` added to both sandbox policies once an engine honours it (none does, and Chromium logs it as a console error); its revisit, [#3323](https://github.com/lushly-dev/afd/issues/3323), was answered on 2026-12-05 as D189: a view whose author is not the deployer runs its code in a worker. Whether an agent may ever cause a person's unsaved edits to be lost; as built it may not.

### 3. Identity

- **Detail and merged steps:** [archived 2026-11-23](STATUS.archive-2026-11-phases-3-6-1.md#3-identity).
- **Steps** ([plan](phases/3-identity/spec.md#19-implementation-plan); one line each, made before the step starts, so parallel pull requests touch different lines):
  - 10, the hosted criterion and the exit: merged in [#2744](https://github.com/lushly-dev/afd/pull/2744) (the tests, 2026-11-26) and [#2770](https://github.com/lushly-dev/afd/pull/2770) (the record); **phase 3 exited 2026-11-26**, its open follow-ups filed as #2771 to #2786 ([exit run](#exit-run-2026-11-26), [its record](phases/3-identity/spec.md#status)).
- **Follow-ups:** in the [specification](phases/3-identity/spec.md#follow-ups).

#### Exit run, 2026-11-26

`node scripts/loam-exit-check.mjs 45917448362 45917451121 --phase 3`, against [`loam.yml` run 45917448362](https://github.com/lushly-dev/afd/actions/runs/45917448362) and [`ci.yml` run 45917451121](https://github.com/lushly-dev/afd/actions/runs/45917451121), both `workflow_dispatch` on `main` at `19db954e` (2026-11-26 in Pacific time, as this file's dates are; 2026-11-27 00:33 UTC on GitHub; after [#2744](https://github.com/lushly-dev/afd/pull/2744), step 10's tests), attempt 1, every job a success but `ci.yml`'s `Pull request title`, which a manual dispatch skips by design: the check passes. Each row counts the passing tests with its title in the places section 18 names, at or above `scripts/loam-exit-check.p3.minimums.json`, which this run set (`--print-minimums`). The local rows and E12's phase 2 rows are as the [local exit run](STATUS.archive-2026-11-phases-3-6-1.md#local-exit-run-2026-11-22) recorded them, at counts at or above its minimums (E8's Units 31, E9's Identity path 372 now); the hosted part, in the `Hosted development profile` job's `Hosted criterion against the development profile` step:

| Row | Passing titles |
| --- | --- |
| P3-E8, Hosted | 2: a listed slug's `project-create` over MCP on a team instance is `HUMAN_REQUIRED` (P3-H5(b)); the gated server kernel runs no instance refresh (the gated refresh is the kernel's unit) |
| P3-H1 | 3 |
| P3-H2 | 6 |
| P3-H3 | 4 |
| P3-H4 | 3 |
| P3-H5 | 5 |
| P3-E16 | This check, both parts |

- **Budgets under D115:** first paint 348,354 of 348,800 bytes and 103,882 of 104,050 gzip; the kernel alone 159,786 of 161,600; `late` 149,751 of 150,050; `late-identity` 66,707 of 67,000; `auth` 73,082 of 73,200; `sign-in` 11,903 of 12,300; `account-menu` 5,667 of 6,000; `account` 40,241 of 40,400; the kernel's `apps` chunks 473,988 of 474,500; the chrome's `surfaces` 102,402 of 102,600.
- **Phase 4 unchanged:** on the same runs `--phase 4` passes; its P4-E14 reads phase 3's local rows alone.
- **Before recording it,** both reviewers, Claude Opus 5.5 and GPT-6.2 Astra at `high`, mapped every clause of P3-H1 to P3-H5 to an assertion that can fail, each with `file:line` and why it fails if the clause broke, and both confirmed "approvable as is": Opus on `d59aed4f8`, Astra on `a07648c1d`; #2744's head `9c3b8b08c` is that tree, merged with `main` and folded, with the status line's number.
- **What it does not prove,** and why: the production profile and the image (phase 6's M2, held by D164); three of E17's direct-request clauses and its clauses outside the passkey path, which stay in the local suites (step 10's deviation 5); the hosted server's instance refresh, which it never runs (deviation 2). The rows through the test-only auth host and handler still prove no hosted lane on their own; the hosted rows do.

### 5. Bus, copilot and mounted servers

- **Detail and merged steps:** [archived 2026-11-23](STATUS.archive-2026-11-phases-3-6-2.md#5-bus-copilot-and-mounted-servers).
- **Not done, beyond the steps below:** the amendment that gives the plugin install, its approver token and the model key a path with no terminal, before step 9; the macOS and Linux keychain paths, which no suite exercises.
- **Rechecked 2026-11-23** ([#1803](https://github.com/lushly-dev/afd/issues/1803)): the amendment is written and approved, [no-terminal-install.amendment.md](phases/5-copilot/no-terminal-install.amendment.md) (D165 to D168, 2026-11-22, [#2217](https://github.com/lushly-dev/afd/pull/2217)), and step 9 builds it; the keychain paths stay open.
- **Steps** ([plan](phases/5-copilot/spec.md#19-implementation-plan); one line each, made before the step starts, so parallel pull requests touch different lines):
  - 7, mail on the desktop: merged as [#2495](https://github.com/lushly-dev/afd/pull/2495).

  - 8, milestone A: reached 2026-11-26, the desktop copilot ([its exit run](phases/5-copilot/spec.md#step-8-milestone-a-2026-11-26)); built in [#2619](https://github.com/lushly-dev/afd/pull/2619), [#2621](https://github.com/lushly-dev/afd/pull/2621) and [#2657](https://github.com/lushly-dev/afd/pull/2657).

  - 9, plugin engines, in the parts of [the amendment's 13.3](phases/5-copilot/no-terminal-install.amendment.md#133-implementation-breakdown-for-step-9):
    - 9a, the plugin manifest (`loam-plugin.v1.json`, `readPluginManifest`), `loam plugin check` and `loam plugin pack` for a directory bundle, and the golden projection fixture's CLI half: merged as [#2735](https://github.com/lushly-dev/afd/pull/2735) ([its record](phases/5-copilot/spec.md#step-9a-2026-11-26)).
    - 9a2, `.loam-plugin` archives in `plugin pack` and `plugin check` (4.4's archive rules): merged as [#2754](https://github.com/lushly-dev/afd/pull/2754).
    - 9b, the Rust keychain, the headless materializer and `bearer_keychain` with the pre-bearer proof, in three parts (split 2026-11-26, one reviewable pull request each):
      - 9b1, the headless materializer's core and the golden fixture's Rust half: `desktop-state.json`'s shape and owner-only read, `deployment.json`, `models.json`, `mounts.json` (`bearer_keychain`, `proof_key`) and `frame-src` from it in pure Rust, byte for byte as `loam deployment write`, and the staged write with `desktop-state.json` last: merged as [#2814](https://github.com/lushly-dev/afd/pull/2814) ([its record](phases/5-copilot/spec.md#step-9b1-2026-11-26)).
      - 9b2, `keychain.rs` `write` and `delete` on the three systems with profile-scoped services, and `mounts.rs` resolving `bearer_keychain` with the pre-bearer `/health` proof: merged as [#2860](https://github.com/lushly-dev/afd/pull/2860) ([its record](phases/5-copilot/spec.md#step-9b2-2026-11-27)).
      - 9b3, managed mode wired into startup: mode detection (`managed` vs `cli`, fail-closed `DESKTOP_STATE_PERMISSIONS` / `DESKTOP_STATE_INVALID`), `desktop-state.lock`, orphan sweep and `shell_build_id`/`.loam-bundles` reconciliation, signed shell from `EmbeddedAssets` (`Assets::get`) with in-memory `frame-src` rewriting, and singleton `Mounts`/`Models` behind `RwLock`: merged as [#2875](https://github.com/lushly-dev/afd/pull/2875) ([its record](phases/5-copilot/spec.md#step-9b3-2026-11-27)).
    - 9c, the engine's service lifecycle and pairing core, `loam-desktop plugin`: merged as [#2934](https://github.com/lushly-dev/afd/pull/2934) (canonical `.loam-plugin` & staged-only bundle inspect across all shared `loam-plugin-cases.json` cases, fixed non-shell `--version`/`pair`/`unpair`, transactional install/upgrade/uninstall/rotate-token/retry-revocation with rollback & live `SiteState`/`Mounts` refresh, OS login service lifecycle + windowless `engine-run`, and `loam-desktop plugin` CLI; [its record](phases/5-copilot/spec.md#step-9c-2026-11-27)).
    - 9d, the `host-setup` window, `setup_*`, the Models and Plugins screens, P5-S9-1 to P5-S9-7, and the amendment's deferred changes to phases 1 and 6 and D56, D63, D106 and D108: in [#2949](https://github.com/lushly-dev/afd/pull/2949) ([its record](phases/5-copilot/spec.md#step-9d-2026-11-27)).
    - Mail's `loam-plugin.toml`, `pair`, `unpair` and `/health` (in Mail's folder): merged as [#2912](https://github.com/lushly-dev/afd/pull/2912) (2026-11-27; `loam-plugin.toml`, persistent `proofKey` in migration 25, unauthenticated `GET /health?nonce=` `X-Loam-Proof`, and non-interactive `loam-mail pair` / `unpair` stopped and over `/health`-verified `/cli`).

  - 10, the bus (native `calls`, `event-list`, `shell-open`): merged as [#2714](https://github.com/lushly-dev/afd/pull/2714), [#2748](https://github.com/lushly-dev/afd/pull/2748) and [#2768](https://github.com/lushly-dev/afd/pull/2768) ([its record](phases/5-copilot/spec.md#step-10-the-bus-2026-11-26)); `shell-open`'s mounted view renders in main's slot, with P5-B3's Chromium half, merged as [#2897](https://github.com/lushly-dev/afd/pull/2897); the desktop's half, the managed desktop's `views` and `frame-src` and P5-B3's desktop test, merged as [#2938](https://github.com/lushly-dev/afd/pull/2938) ([#2894](https://github.com/lushly-dev/afd/issues/2894)); P5-B2's Chromium half (`web/test/browser/apps/bus.test.ts`), merged as [#3015](https://github.com/lushly-dev/afd/pull/3015).

  - B0b, milestone B's remaining amendment (sections 9.5 to 9.10, jobs 14 to 17, T39 to T44, P5-B5 to P5-B10, D179 to D181): approved 2026-11-28 in [#2852](https://github.com/lushly-dev/afd/pull/2852).

  - 11, specialists, delegations, groups, provider swap, in two parts (split 2026-11-29 for clean trust review):
    - 11a, manifest v4 `agents[]`, `copilot.turn.*` owner settings, confirmation groups (`confirmation-group-act`, T40, D180), panel group controls and job 15 (`confirmation-group-answer`): merged as [#3148](https://github.com/lushly-dev/afd/pull/3148) ([its record](phases/5-copilot/spec.md#step-11a-2026-11-29)).
    - 11b, specialist delegation, agent members and provider swap: merged as [#3234](https://github.com/lushly-dev/afd/pull/3234) ([its record](phases/5-copilot/spec.md#step-11b-2026-11-29)).

  - 12, agent packs (D44, T42, P5-B7, job 16): merged as [#3258](https://github.com/lushly-dev/afd/pull/3258) ([its record](phases/5-copilot/spec.md#step-12--agent-packs-2026-11-29)).

  - 13, the console complete, Violet through the console, Health native (split 2026-11-29 into independent deliverables):
    - 13a, the console complete and Violet through the console (P5-B8, T43): merged as [#3241](https://github.com/lushly-dev/afd/pull/3241) ([its record](phases/5-copilot/spec.md#step-13a--console-complete-and-violet-through-the-console-2026-11-29)).
    - 13b, Health as a native Loam app (`@lushly-dev/loam-app-health`, P5-B9): merged as [#3213](https://github.com/lushly-dev/afd/pull/3213) ([its record](phases/5-copilot/spec.md#step-13b--health-native-app-2026-11-29)).

  - 14, runs: merged as [#3259](https://github.com/lushly-dev/afd/pull/3259) ([its record](phases/5-copilot/spec.md#step-14--runs-2026-11-29)).

  - Milestone B: reached 2026-11-29 ([its exit run](phases/5-copilot/spec.md#milestone-b-2026-11-29)); exit check wired in [#3268](https://github.com/lushly-dev/afd/pull/3268), minimums recorded from `62bda26e` runs `46335217639`, `46335220972`, `46335223999`, `46335227157`; lifts D173's hosted lane hold.

  - 15, the WebMCP projection (optional): not started.

  - C0, milestone C's amendment (section 10 steps 16 and 17, T33 to T38, P5-C1 to P5-C6, P6-X1, D176 to D178): approved 2026-11-27 in [#2851](https://github.com/lushly-dev/afd/pull/2851).

  - 16, shell commands over MCP (section 10.1, T33, T34, T38, P5-C1 to P5-C3, D98): merged in [#3372](https://github.com/lushly-dev/afd/pull/3372) ([its record](phases/5-copilot/spec.md#step-16--shell-commands-over-mcp-2026-11-29)).

  - 17, the copilot as a `HostModule` (section 10.2, T35 to T37, P5-C4 to P5-C6, P6-X1), in three parts (split 2026-11-30, one reviewable pull request each):
    - 17a, the `HostModule` seam (branded `ModulePrincipal` with host-private `WeakMap` provenance and its session re-read, `HOST_MODULE_RESERVED`, raw-path `api/<module>/*` dispatch, held headers, shutdown order), `api/copilot` reserved, hosted `[copilot]` and `[copilot.<id>]` with their secrets and cross-check, and `[sandbox] origin` for `[copilot]` (10.2.1, 10.2.2, P5-C4): merged in [#3426](https://github.com/lushly-dev/afd/pull/3426) ([its record](phases/5-copilot/spec.md#step-17a--the-hostmodule-seam-hosted-copilot-configuration-and-the-sandbox-check-2026-11-30)).
    - 17b, `POST <base>api/copilot/model` and the built-in copilot module, the hosted model transport, and the hosted `copilotCall` port's first-paint wiring that 17c's routing uses (10.2.3, 10.2.5, T35, P5-C5): merged in [#3450](https://github.com/lushly-dev/afd/pull/3450) ([its record](phases/5-copilot/spec.md#step-17b--apicopilotmodel-and-the-hosted-model-transport-2026-11-30)).
    - 17c, the copilot's server calls, in two parts:
      - 17c1, `POST <base>api/copilot/call`, the reserved `copilot` principal, `callAsCopilot`, server autonomy and taint for the copilot, its `sntf_*` confirmations in `copilot:<person>` bound to the session, and A6 on the server (10.2.4, T11, T19, T36, P5-C6's server rows): merged in [#3477](https://github.com/lushly-dev/afd/pull/3477) ([its record](phases/5-copilot/spec.md#step-17c1--apicopilotcall-and-the-copilot-principal-on-the-server-2026-11-30)).
      - 17c2, the kernel's hosted copilot routing in the browser, the single-confirmation handoff and the `RAISED` wake, and P6-X1 in Chromium (10.2.5, P5-C6's browser rows, P6-X1): merged in [#3546](https://github.com/lushly-dev/afd/pull/3546) ([its record](phases/5-copilot/spec.md#step-17c2--browser-copilot-routing-single-confirmation-handoff-and-p6-x1-2026-11-30)).

  - 18, the exit: **Phase 5 exited 2026-11-30** ([exit run](phases/5-copilot/spec.md#phase-5-exit-milestone-c-2026-11-30)); exit check wired in [#3562](https://github.com/lushly-dev/afd/pull/3562), real Milestone C minimums recorded from `main` at `8d30b54a` (`loam.yml` `46486463628`, `ci.yml` `46486469290`, `loam-desktop.yml` `46486475903`, `loam-plugins.yml` `46486482132`), open follow-ups filed as #3571–#3586 and #3592; unblocks phase 6's step 13 and phase 7.
- **Follow-ups:** in the [specification](phases/5-copilot/spec.md#follow-ups).

### 6. Hosts and distribution

- **Detail and merged steps:** [archived 2026-11-23](STATUS.archive-2026-11-phases-3-6-2.md#6-hosts-and-distribution).
- **Steps** ([plan](phases/6-hosts/spec.md#20-implementation-plan); one line each, made before the step starts, so parallel pull requests touch different lines):
  - 8, M2, the production profile: merged in [#3514](https://github.com/lushly-dev/afd/pull/3514), 2026-11-30 (SMTP mail, `SIGHUP` TLS reload, 10 s drain, structured stdout logs + relay refusal metrics, complete read-only `doctor`, `loam-host health`, P6-H9, P6-H10, P6-M1; [its record](phases/6-hosts/spec.md#status), [session](sessions/2026-11-29-lush-loam-p6-step-8-production-profile.md)).

  - 9, the OCI image ([#3721](https://github.com/lushly-dev/afd/issues/3721)): merged in [#3736](https://github.com/lushly-dev/afd/pull/3736), 2026-12-01 (`Containerfile`, `OCI image` job, `WORKFLOWS.loam.jobs`, `suites.generated.mjs` optional `docker`, Dependabot Docker entry, `P6-I1`; [its record](phases/6-hosts/spec.md#status), [session](sessions/2026-12-01-t3-loam-phase-six.md)).

  - 10, M4's documents ([#3722](https://github.com/lushly-dev/afd/issues/3722)): merged in [#3805](https://github.com/lushly-dev/afd/pull/3805), 2026-12-02 (`server.json` + vendored `2025-12-11` and SEP-2127 schemas, `<base>mcp/server-card`, `/.well-known/ai-catalog.json`, `<base>mcp/agents.md`, [deploy guide](guides/deploy.md), `P6-E6`, `P6-H11`; [its record](phases/6-hosts/spec.md#status), [session](sessions/2026-12-01-t3-loam-p6-step10-m4-docs.md)).

  - 11c, AFD's read-only `SqliteAdapter` ([10.5](phases/6-hosts/spec.md#105-the-store-and-d52s-measurement), [#1928](https://github.com/lushly-dev/afd/issues/1928)): merged in [#3210](https://github.com/lushly-dev/afd/pull/3210), 2026-11-29: `SqliteAdapter`'s `readOnly` and `@lushly-dev/local-db/support` ([its record](phases/6-hosts/spec.md#status)).

  - 11d, the desktop's store file ([10.5](phases/6-hosts/spec.md#105-the-store-and-d52s-measurement), [#1928](https://github.com/lushly-dev/afd/issues/1928)): merged in [#3518](https://github.com/lushly-dev/afd/pull/3518), 2026-11-30: the Rust store, its lock, lease and four commands, `store backup` and `store path`, the automatic backup at each start (D182), `DesktopStoreAdapter` and `DesktopJournalSink`, and a new profile on the file; a profile whose IndexedDB holds records stays there until 11e ([its record](phases/6-hosts/spec.md#status)).

  - 11e, the move from IndexedDB ([10.5](phases/6-hosts/spec.md#105-the-store-and-d52s-measurement), [#1928](https://github.com/lushly-dev/afd/issues/1928)): merged in [#3548](https://github.com/lushly-dev/afd/pull/3548), 2026-11-30: a profile on IndexedDB moves to the store file at its next start, checked before IndexedDB is dropped; D52 on the file; [the guide](guides/desktop-store.md) ([its record](phases/6-hosts/spec.md#status)).

  - 13, the exit ([#3843](https://github.com/lushly-dev/afd/issues/3843)): **Phase 6 exited 2026-12-02** ([exit run](phases/6-hosts/spec.md#phase-6-exit-2026-12-02)); exit check wired in [#3853](https://github.com/lushly-dev/afd/pull/3853), real exit minimums recorded from `main` at `6da6dc4a` (`loam.yml` `46966910664`, `ci.yml` `46966917226`, `loam-desktop.yml` `46966924344`, attempt 1), open follow-ups filed as #3825–#3842, #3859, #3860, #3862–#3864 (plus existing #3580); unblocks phase 7 and the collaboration service ([session](sessions/2026-12-02-t3-loam-p6-step13-exit-record.md)).
- **Follow-ups:** in the [specification](phases/6-hosts/spec.md#follow-ups).

### 7. Builder

- **Epic:** [#4314](https://github.com/lushly-dev/afd/issues/4314).
- **State:** specification approved 2026-12-05 ([phase 7 specification](phases/7-builder/spec.md), [#4298](https://github.com/lushly-dev/afd/pull/4298)) after the [review of 2026-12-05](phases/7-builder/spec.md#review-2026-12-05), with D190 to D199 decided and the owner's six questions answered as recommended: drafts run in a worker, JavaScript with JSDoc, team publication on the hosted lane only, owners may approve their own versions, milestone C gates the exit, and the kit starts with the 11 Violet elements and plain text tags. D189's measurements are in its [section 0](phases/7-builder/spec.md#0-measurements-before-approval-d189) with their scripts in [measurements/](phases/7-builder/measurements/).
- **Owner decisions of 2026-12-06** ([#4501](https://github.com/lushly-dev/afd/issues/4501)): six follow-ups of steps 3 and 5 decided as recommended and written into the specification (3.3, 3.7, 4.4, 4.5, 4.7, sections 9 and 16, D203 and D205). Built with them: `app-check` refuses an app command whose name without its domain is a shell command's (`APP_COMMAND_CONFLICT`; the broker's side is step 6's), the worker store writes by `put` alone, the SDK's resync answers the method calls still waiting `null` instead of sending them, and `loam.yml` runs P7-A5's timing test uninstrumented (`kernel/scripts/p7-a5-timing.mjs`, closing [#4489](https://github.com/lushly-dev/afd/issues/4489)).
- **Steps** ([plan](phases/7-builder/spec.md#20-implementation-plan)):
  - **Step 1, the jobs**, merged in [#4392](https://github.com/lushly-dev/afd/pull/4392): the seeds' content in `kernel/scenarios/p7-drafts.ts` (`p7-base`'s Groceries, with D212's full version 5 manifest, and its overlays `p7-team`, `p7-team-approved`, `p7-team-installed`, `p7-doctype`, `p7-events` and `p7-affordance`), the scripts `build-pantry` and `grade-groceries`, and the runner holding each of the 13 files to the step that builds its commands (`kernel/src/scenarios.test.ts`); D214 and D222 applied to the files. Each seed is registered in `seeds.ts` by the step that builds what it needs: `p7-base` by step 4's artifact store. Checked: 13 files, 78 steps, 0 errors, all 25 drafted commands used.
  - **Step 2, the renderer** ([#4411](https://github.com/lushly-dev/afd/issues/4411)): `packages/renderer` (protocol, allow-list generated from Violet's manifest with D202's closed types, the renderer with D203's ordered batches and resync, classic `bootstrap.js` and `kit.js`); `rendererFramePolicy` and `renderer_policy`; `budget` rows `rendererBootstrapMinified` (17,000 by the coordinator's amendment, measured 16,942) and `rendererKitGzip` (36,000, measured 33,526). P7-A2 in three engines; P7-A3 in three engines over HTTPS and in `site.rs`; its desktop suites run only in `loam-desktop.yml`. P7-A2 holds step 4's `app-kit-list` equal to `RENDERER_ALLOW_LIST` from `@lushly-dev/loam-renderer`. Eleven follow-ups in the specification, for steps 3 and later and for its text.
  - **Step 3, the remote SDK entry and manifest version 5** ([#4441](https://github.com/lushly-dev/afd/issues/4441)): `@lushly-dev/loam-sdk/remote`, whose view runtime sends ordered batches from `seq` 1 with no gap, paced to 64 a second, with a chunked resync after a refusal or a backlog over 1,000 operations, and whose handler worker keeps phase 1's 6.3 protocol with D205's results; `WORKER_KIT_ELEMENT_NAMES_V1`; the renderer refusing a `seq` gap (owner, 2026-12-06) and the handler frame `handlers.html`; `app-manifest.v5.json` (`[view] runtime = "worker"`, `.js` entries); `checkApp` and `loam app pack` accepting a worker app; the kernel refusing one with `APP_WORKER_UNAVAILABLE` until step 6. P7-A3's units and P7-A8's pack half.
  - **Step 4, artifacts** ([#4412](https://github.com/lushly-dev/afd/issues/4412)), merged in [#4425](https://github.com/lushly-dev/afd/pull/4425): `kernel/src/builder/` store tables (`app_artifact`, `app_artifact_version`, `app_artifact_store`), records, 5.3 + D215 limits (`APP_INPUT_TOO_LARGE`, `app-draft-read` SHA-256 journal redaction), D219 optional `artifact` input shapes, D220 `purgePersonStore`, D221 `isWorkerAppManifest`, 3.7 `artifact:<id>` taint, the seven `app-*` commands, `p7-base` artifact seed, and P7-A1 unit tests ([session](sessions/2026-12-06-t3-loam-p7-step4-artifacts.md)).
  - **Step 5, `app-check` in the shell** ([#4458](https://github.com/lushly-dev/afd/issues/4458)): section 9's rules and D204's Acorn linker (`kernel/src/builder/check.ts`, `link.ts`) in a chunk loaded on the command's first run; `app-check`, storing the report and, on a pass, both bundles; the check injected by the host (D213, `web/src/app-check.ts`, `APP_CHECK_UNAVAILABLE` without one); the remote entry's text from `@lushly-dev/loam-sdk/remote-bundle`; `validateCommandSurface` in `@lushly-dev/afd-testing/browser`. P7-A5's units. First paint is 25 bytes and `late-settings` 11 bytes under their ceilings, no ceiling raised. Eight follow-ups in the specification.
  - **Step 6, worker apps and preview** ([#4502](https://github.com/lushly-dev/afd/issues/4502)), merged in [#4537](https://github.com/lushly-dev/afd/pull/4537): the kernel loads worker apps (handlers in a handler worker through the host's `openHandlerWorker`, short names, the owner's routing rule of 2026-12-06, the broker's log limits, the record's `source`); `app-preview` and `app-draft-log-list` with a separate preview registry (`copy: 'preview'`), the preview store namespace, 3.7's unconfirmed allow-list, D214's `APP_PREVIEW_GRANT_REFUSED`, the per-person baseline an agent's preview asks against, and taint; the SDK's worker store writes with `put` alone; deployment check, the hosted relay and the desktop's packed check read version 5, and `frame-src` names the sandbox origin whenever one is set; the shell's handler worker (`chrome/src/view/handler-worker.ts`). Three phase 7 scenario files run. P7-A4's kernel and browser halves.
  - **Step 7, the builder section** ([#4563](https://github.com/lushly-dev/afd/issues/4563)), merged in [#4582](https://github.com/lushly-dev/afd/pull/4582): `section-open` takes `builder`; the chrome's `builder` chunk shows the person's artifacts and the stage in main; New's App opens it on a new app's title and Create runs `app-create`; the stage checks the draft and shows each finding with its suggestion, runs a checked revision on the person's own "Run with my confirmation", and shows the preview's console, its worker view and its files, read only; a write or leaving the builder ends the preview (the kernel's new `previewView` and `previewEnd`). Browser test with axe, Specimen captures with axe; `builderMinified` set and two ceilings raised ([14.7](phases/7-builder/spec.md#147-amended-2026-12-07-step-7s-ceilings)). Deviations and what waits for step 9 are the specification's follow-ups.
  - **Step 8, versions, publish to self and usage** ([#4564](https://github.com/lushly-dev/afd/issues/4564)), merged in [#4585](https://github.com/lushly-dev/afd/pull/4585): `app-publish`, `app-version-list`, `app-version-restore` and `app-usage-get` (`kernel/src/builder/versions.ts`, in the builder's chunk); a version's digest covers its files, both bundles and the remote entry's `REMOTE_ENTRY_VERSION`; `app-publish` installs the version for its owner (`app_artifact_install`), loaded as a worker app of source `artifact` at once and at each boot, beside a preview of the same artifact; the journal's `surface` field (`console`, `view`) for usage per surface, the caller's own calls in the same scope (D218). `publish-to-self` and `usage-by-surface` run; P7-A7 and P7-A9. Three ceilings raised under the coordinator's standing approval ([14.7](phases/7-builder/spec.md#148-amended-2026-12-07-step-8s-ceilings)); six follow-ups in the specification.

  - **Step 10, export and import** ([#4583](https://github.com/lushly-dev/afd/issues/4583)), merged in [#4591](https://github.com/lushly-dev/afd/pull/4591): `app-export`, `app-import` (renamed when its id is taken, `ui://` prefixes included), D215's `app-import-chunk` and `app-import-finish`; P7-A8's units and its round trip through `vite build`, `loam app check` and `loam app pack`, with D204's comparison of the shell's bundles and Vite's. `export-and-import` runs. No ceiling raised: folded onto steps 7 and 8, `late` measures 200,285 of 200,330 ([session](sessions/2026-12-07-t3-loam-p7-step10-export-import.md)).
- **Follow-ups:** in the [specification](phases/7-builder/spec.md#follow-ups).

Phase 8 has no detail yet; add a heading in this shape when it
starts.

## Follow-ups not yet issues

A new row goes at the end of its area's table. The last table holds every
area's rows raised to 2026-11-18; a row there is still edited in place when its
status changes.

### Follow-ups: phase 3, identity

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-21 | Phase 3 step 7 | Seven rows dated 2026-11-21 in the [specification's follow-ups](phases/3-identity/spec.md#follow-ups), from the step and its review: three open, four closed in the specification. Rechecked 2026-11-23 ([the row as it stood](STATUS.archive-2026-11-follow-ups.md#follow-up-rows-as-they-stood-on-2026-11-23)) | Open |
| 2026-11-22 | Phase 3 step 9 | A journaled single sign-on result keeps the authorize URL with its `state`, in the [specification's follow-ups](phases/3-identity/spec.md#follow-ups) | Open |
| 2026-11-26 | Phase 3 step 10, the exit | The rows of 2026-11-21 "Seven rows dated 2026-11-21" and 2026-11-22 "A journaled single sign-on result": every open row of the [specification's follow-ups](phases/3-identity/spec.md#follow-ups) filed at the exit as #2771 to #2786, sub-issues of #1541; the agent-member table's row closed by phase 6's step 5 | Filed |
| 2026-11-28 | #2784 | The row of 2026-11-21 "A connected agent's person narrowing its access", filed as #2784: closed in the specification by `account-agent-update` and the agents tab's Change access ([its session](sessions/2026-11-28-t3-loam-connected-agent-access.md)) | Closed |
| 2026-11-28 | #2784's review | In a browser, an owner sees another person's narrowed connected agent's projects only as a count, in the [specification's follow-ups](phases/3-identity/spec.md#follow-ups) | Open |
| 2026-11-27 | [#2783](https://github.com/lushly-dev/afd/issues/2783) | The personas tab has no form for a persona's avatar, defaults or emphasis, in the [specification's follow-ups](phases/3-identity/spec.md#follow-ups) | Closed in [#3121](https://github.com/lushly-dev/afd/pull/3121) ([#3017](https://github.com/lushly-dev/afd/issues/3017)) |
| 2026-11-28 | #3017 | The personas form names an avatar in words with no picture, and cannot reorder what a persona shows first, in the [specification's follow-ups](phases/3-identity/spec.md#follow-ups), for the owner's UX review | Closed, not planned ([#3105](https://github.com/lushly-dev/afd/issues/3105)): the owner decided on 2026-11-29 that neither is wanted until someone asks for it |
| 2026-11-29 | [#2776](https://github.com/lushly-dev/afd/issues/2776) | The row of 2026-11-09 "Share one Better Auth test host between `packages/auth/hosted` and `loam-identity`", filed as #2776: closed in the specification by `@lushly-dev/afd-auth/testing` ([its session](sessions/2026-11-29-t3-loam-shared-better-auth-test-host-2776.md)) | Closed in [#3355](https://github.com/lushly-dev/afd/pull/3355) |
| 2026-11-29 | [#2771](https://github.com/lushly-dev/afd/issues/2771), [#2782](https://github.com/lushly-dev/afd/issues/2782) | Account deletion and export retention rule decided as D184 (implementation tracked in #2771; D173 lifted 2026-11-29); `workspace: false` agent member project-read bug fixed in `lineFour` ([its session](sessions/2026-11-29-t3-loam-phase3-2771-2782.md)) | D184 recorded; #2782 closed in [#3435](https://github.com/lushly-dev/afd/pull/3435) |
| 2026-12-01 | [#2771](https://github.com/lushly-dev/afd/issues/2771) | Account deletion (`account-delete`, `/loam/account/delete`) and data export (`account-export`, `/loam/account/export`) implemented per D184 with human `actor.label` stripped from the append-only journal, hosted/local cleanup, `"Deleted user"` rendering, Profile tab actions, and zero bundle ceiling raises ([its session](sessions/2026-12-01-t3-account-deletion-data-export.md)) | Closed in [#3808](https://github.com/lushly-dev/afd/pull/3808) |
| 2026-12-02 | [#3844](https://github.com/lushly-dev/afd/issues/3844) | The row of 2026-11-13 "Four nits: the shell clears the persona title on a same-person settle": all four phase 3 step 5 persona and rail nits fixed (`personChanged`, `RailBands.setEmphasis`, local `persona-sweep` project/landing variation, and `persona-set` undo appearance restoration; [session](sessions/2026-12-02-t3-loam-bug-sweep-1.md)) | Closed in [#3881](https://github.com/lushly-dev/afd/pull/3881) |
| 2026-12-02 | [#3845](https://github.com/lushly-dev/afd/issues/3845) | The row of 2026-11-28 "#2784's review": `loamServerPlugin`'s optional read-only `onConnectedAgentProjects` hook lets `loam-host` evaluate project visibility and `sponsorProjectLost` via the server kernel's `decideAccess` for owners calling `GET /loam/connected-agents`, matching server-side `agent-member-list` while failing closed for non-owners and unhooked providers; zero bundle ceiling raises ([its session](sessions/2026-12-02-t3-loam-batch-agent-projects-desktop.md)) | Closed in [#3874](https://github.com/lushly-dev/afd/pull/3874) |

### Follow-ups: phase 4, settings, experiments, notifications, overlays

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-23 | #1673's review (Opus) | A journal written from step 7 to #1673 carries `replaced` only when true, so a server's own bare `{ type: 'object' }` from that window loses its shortcut on replay, and a journaled `keybinding-list` that lists a binding of it diverges; no field tells it from step 6's ([R11](phases/4-settings/spec.md#follow-ups)) | Accepted: fails closed |

### Follow-ups: phase 5, bus, copilot and mounted servers

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-21 | Phase 5 step 3 | A shell command whose own handler refuses (a document of another scope) is asked before its handler runs; run the shell's resource checks before the mode ([phase 5's follow-ups](phases/5-copilot/spec.md#follow-ups)) | Open |
| 2026-11-21 | Phase 5 step 3 | P5-A8's cards and axe in the desktop suite (WebView2, WebKitGTK); step 3 ran them in Chromium only | Done 2026-11-26 by step 8's prep 1 ([its record](phases/5-copilot/spec.md#step-8s-prep-1-2026-11-25)), WebKitGTK and WebView2 |
| 2026-11-22 | Phase 5 step 4 | Attachments stay refused until they are read as the person and given as content that taints (#1508's third item) ([phase 5's follow-ups](phases/5-copilot/spec.md#follow-ups)) | Done 2026-11-24 ([#1508](https://github.com/lushly-dev/afd/issues/1508)) |
| 2026-11-22 | Phase 5 step 4's trust review | An app's activation-client reads are untraced; a replay rebuilds no taint, and a copilot session does not replay yet (after #2056); a tainted session's prompts and toasts are phase 4's paths alone; sources named by title ([phase 5's follow-ups](phases/5-copilot/spec.md#follow-ups)) | Replay and source titles closed in [#3581](https://github.com/lushly-dev/afd/issues/3581) and [#3579](https://github.com/lushly-dev/afd/issues/3579) on 2026-12-02. Open for the builds: decided 2026-12-04 by the owner ([#3580](https://github.com/lushly-dev/afd/issues/3580)), sticky taint per app instance for its untraced reads (activation client or cache) ([#4179](https://github.com/lushly-dev/afd/issues/4179)) and a tainted session's prompts, modals and toasts lowered ([#4180](https://github.com/lushly-dev/afd/issues/4180)); both built 2026-12-04 (the row of that date) |
| 2026-11-22 | Phase 5 step 5 | The desktop's `http` mount lane on MCP 2026-07-28 before step 7 (the Rust host sends no 2026-07-28 headers, so an `http` instance releases nothing); `deployment check` cannot see held commands; a replay carries no preview ([phase 5's follow-ups](phases/5-copilot/spec.md#follow-ups)) | The `http` lane done 2026-11-22 ([#2137](https://github.com/lushly-dev/afd/issues/2137)); the other two open |
| 2026-11-22 | #2137 | The Rust host sends no `Mcp-Param-*` header for a tool's `x-mcp-header` arguments; TRACE spans must stay off in the desktop's subscriber, since Tauri records IPC bodies on them; the inbox and card collapse a preview's spaces, and default-ignorable characters show as themselves; a transport made after discovery's deadline is never closed ([phase 5's follow-ups](phases/5-copilot/spec.md#follow-ups)) | Open |
| 2026-11-22 | Phase 5 step 6's trust review | `copilot.turn.units` and the other turn limits as settings; a failed unit's reason on the turn's call; a stored outcome answered again opened as a unit ([phase 5's follow-ups](phases/5-copilot/spec.md#follow-ups)) | Open |
| 2026-11-24 | #1508 (attachments) | Resolving routed app link payload bodies (`kind: 'app'`) without a tool call needs a manifest-declared route-reader hook so the kernel stays app-agnostic (E5) ([phase 5's follow-ups](phases/5-copilot/spec.md#follow-ups)) | Open |
| 2026-11-26 | Phase 5 step 8 | P6-D1's D52 S1 ceiling (p95 50 ms, enforced on Windows) measured 51.4 ms on the milestone A run's first Windows attempt and passed on its re-run; a hosted runner's noise sits at the ceiling, so it can fail a manual exit run with no change | Open |
| 2026-11-26 | #2410 (D175) | A person's `notification-list` keeps a confirmation's preview without `body`, so one past about 32 KiB is refused on the page it starts (`OUTPUT_BUDGET_EXCEEDED`, whose "list without body" suggestion is wrong here), the bell's unread read with it (likely 0), and it stays so after the confirmation ends until it is archived; by id it reads whole. Predates D175, which makes it routine for large reply sets | Fixed for [#2801](https://github.com/lushly-dev/afd/issues/2801) in [#3099](https://github.com/lushly-dev/afd/pull/3099) ([its record](sessions/2026-11-27-fleet-2801-inbox-preview-budget.md)) |
| 2026-11-30 | Phase 5 step 18, the exit (#3390) | Every remaining open Phase 5 follow-up above and in [phase 5's follow-ups](phases/5-copilot/spec.md#follow-ups) filed at exit as #3571–#3586 and #3592 under [#3396](https://github.com/lushly-dev/afd/issues/3396) (and #3575 under [#3473](https://github.com/lushly-dev/afd/issues/3473)); Tauri TRACE-off stays a standing rule pinned by unit test | Filed |
| 2026-12-01 | [#3586](https://github.com/lushly-dev/afd/issues/3586) | The row of 2026-11-24 "Resolving routed app link payload bodies (`kind: 'app'`) without a tool call needs a manifest-declared route-reader hook": closed by `ui.route_reader` in `app-manifest.v4.json`, `RouteReaderResultV1` in `loam-sdk`, and `readAttachment` in `loam-kernel` ([its session](sessions/2026-12-01-t3-loam-route-reader-3586.md)) | Done 2026-12-01 ([#3774](https://github.com/lushly-dev/afd/pull/3774)) |
| 2026-12-01 | [#3583](https://github.com/lushly-dev/afd/issues/3583) | Late mounted transport close past discovery deadline, Rust `Mcp-Param-*` headers on 2026-07-28 HTTP lanes, and `deployment check --discover` held-command check ([session](sessions/2026-12-01-issue-3583-late-mount-param-headers.md)) | Done 2026-12-01 ([#3770](https://github.com/lushly-dev/afd/pull/3770)) |
| 2026-12-01 | [#3577](https://github.com/lushly-dev/afd/issues/3577) | The row of 2026-11-21 "A shell command whose own handler refuses (a document of another scope) is asked before its handler runs", filed as #3577: lazy `late/shell-preflight.ts` validates shell resource targets before autonomy enforcement across local, provider, hosted (`deferredToServer` and principal-gated server), MCP, `nestedGate` and replay, within all bundle ceilings ([phase 5's follow-ups](phases/5-copilot/spec.md#follow-ups), [session](sessions/2026-12-01-t3-shell-resource-checks.md)) | Done 2026-12-01 ([#3800](https://github.com/lushly-dev/afd/pull/3800)) |
| 2026-12-02 | [#3578](https://github.com/lushly-dev/afd/issues/3578) | The row of 2026-11-21 "6.3's last paragraph, the autonomy section showing approval health beside each row with the flag": lazy `settings/autonomy-health.ts` (3,589 B minified, loaded on demand and unbudgeted outside static `settings`) renders counters, labeled call/ask rates, and `adoptedStyleSheets` warning-styled policy flags beside general, app, and command autonomy rows and in the scope summary, keeping static `settings` under budget (`54,534 / 54,700`) with zero CSP violations, `lint:tokens` clean, and axe passing across light, dark, and high contrast ([phase 5's follow-ups](phases/5-copilot/spec.md#follow-ups), [session](sessions/2026-12-02-t3-loam-approval-health-3578.md)) | Done 2026-12-02 ([#3822](https://github.com/lushly-dev/afd/pull/3822)) |
| 2026-12-02 | Loam bug sweep ([#3786](https://github.com/lushly-dev/afd/pull/3786)) | Closed three phase 5 follow-ups: the 2026-11-22 `#2137` preview-whitespace and default-ignorable item ([#3582](https://github.com/lushly-dev/afd/issues/3582)), the 2026-11-22 step 6 review items for failed unit reasons, stored-outcome taint, and changed-preview reshow ID persistence ([#3584](https://github.com/lushly-dev/afd/issues/3584)), and the 2026-11-26 row "P6-D1's D52 S1 ceiling" ([#3592](https://github.com/lushly-dev/afd/issues/3592), section 14.2 amended and approved 2026-12-02); also closed phase 1 handler-frame isolation ([#860](https://github.com/lushly-dev/afd/issues/860)) ([session](sessions/2026-12-01-t3-loam-bug-sweep.md)) | Done 2026-12-02 ([#3786](https://github.com/lushly-dev/afd/pull/3786)) |
| 2026-12-03 | [#3574](https://github.com/lushly-dev/afd/issues/3574) | Phase 5's row of 2026-11-16 "An actor per client of the desktop's inbound endpoint", filed as #3574: closed by `loam-inbound-<name>` from the client's own name, with its own pending confirmations and decline windows (D186; [session](sessions/2026-12-03-loam-inbound-client-actor-3574.md)) | Done 2026-12-03 ([#3985](https://github.com/lushly-dev/afd/pull/3985)) |
| 2026-12-04 | [#3575](https://github.com/lushly-dev/afd/issues/3575) | Phase 5's rows "Taint per mail account" (2026-11-16) and "P5-A9 runs on Linux alone" (2026-11-24), filed as #3575: the first was settled by mail's M36 and is now in phase 5's 5.3; for the second, the mail engine's private files are owner-only on Windows and `Desktop on Windows` runs P5-A9 ([session](sessions/2026-12-04-lush-loam-mail-windows.md)) | Done 2026-12-04 ([#4116](https://github.com/lushly-dev/afd/pull/4116)) |
| 2026-12-04 | [#3571](https://github.com/lushly-dev/afd/issues/3571) | A deployer closes a native or view app's command to other apps, `commands."<name>".expose.apps = false` ([phase 5's 9.1](phases/5-copilot/spec.md#a-deployer-closes-a-native-command-to-other-apps-3571-amended-2026-12-04); [its session](sessions/2026-12-04-lush-loam-relay-followups.md)) | In [#4126](https://github.com/lushly-dev/afd/pull/4126). Open on the issue: mounted approvals and `resources/*` through the hosted relay |
| 2026-12-04 | [#3571](https://github.com/lushly-dev/afd/issues/3571), its last part | A hosted deployment's relay carries a person's approval to a mounted server that asks for one, and an instance's `ui://` views ([phase 6's 8.1](phases/6-hosts/spec.md#a-persons-approval-and-an-instances-views-3571-amended-2026-12-04); [its session](sessions/2026-12-04-lush-loam-relay-approvals.md)) | Done 2026-12-04 ([#4132](https://github.com/lushly-dev/afd/pull/4132)) |
| 2026-12-04 | [#4179](https://github.com/lushly-dev/afd/issues/4179), [#4180](https://github.com/lushly-dev/afd/issues/4180) | The row of 2026-11-22 "An app's activation-client reads are untraced", its two parts left open: an app holds the taint of each mount it received content from, and a tainted copilot's toast is asked about first, as its modals and prompts are refused ([phase 5's 5.3](phases/5-copilot/spec.md#53-taint); [session](sessions/2026-12-04-t3-loam-area-followups.md)) | Built. [#4192](https://github.com/lushly-dev/afd/issues/4192), what else an app's taint follows and a tainted copilot's other notices: decided by the owner 2026-12-05 as [D200](decisions.md) (5.3); built 2026-12-05 by [#4326](https://github.com/lushly-dev/afd/issues/4326), and its titles read through links, the palette and attachments by [#4363](https://github.com/lushly-dev/afd/issues/4363) |
| 2026-12-04 | [#4218](https://github.com/lushly-dev/afd/issues/4218), Mail's need N6 | A named entry's `preview` takes `optional`, keys of its `input` a held call may leave out, for Mail's F7j ([phase 5's 7.2](phases/5-copilot/spec.md), the [no-terminal amendment's 4.4](phases/5-copilot/no-terminal-install.amendment.md)): the kernel reads the preview without them and sends the call as given; every reader refuses a key not in `input`, a repeated one or a list of every key, and the kernel names no preview for such a declaration; the schemas gain the key in place ([its session](sessions/2026-12-04-t3-loam-n6-optional-preview-key.md)) | In [#4247](https://github.com/lushly-dev/afd/pull/4247) |

### Follow-ups: phase 6, hosts and distribution

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-21 | Phase 6 step 4 | `startDevHost`'s `resources` and `accessTokenTtlSeconds` need `createLoamAuthOptions` to take a second resource and a test-only token lifetime (P3-H1, P3-H4) | Open, for phase 3's step 10 |
| 2026-11-21 | Phase 6 step 4 | Set section 14's `tools/list` ceiling from the `Hosted development profile` job's logged samples, plus 25%, with the coordinator | Open |
| 2026-11-21 | Phase 6 step 4 | E8's listed-slug `project-create` over MCP on the hosted server, with a team instance's `projects`: possible from step 4, not yet a case | Open, for phase 3's step 10 or phase 6's step 6 |
| 2026-11-22 | Phase 6 step 4 | The `loam-host` bin loads Better Auth through `bootstrap.ts` even for a `local` deployment's `dev`; load it lazily (P6-H1 measures the child, which does not) | Open |
| 2026-11-22 | Phase 6 step 5 | Three rows dated 2026-11-22 in the [specification's follow-ups](phases/6-hosts/spec.md#follow-ups), from the step and its trust review: `agent-member-settle` atomic, a static `provider` boot that is not told its host, and the hook's remover across processes | `agent-member-settle` and the boot's host closed in [#3832](https://github.com/lushly-dev/afd/issues/3832) and [#3833](https://github.com/lushly-dev/afd/issues/3833) on 2026-12-03. Decided 2026-12-04 by the owner ([#3826](https://github.com/lushly-dev/afd/issues/3826)): the hook's remover across processes stays deferred until a ceiling is breached or a named consumer asks |
| 2026-11-22 | Phase 6 step 6 | Seven rows dated 2026-11-22 in the [specification's follow-ups](phases/6-hosts/spec.md#follow-ups), from the step, its trust review and its merge with phase 5's step 4: four open, a sign-in in the shell does not discover its mounted instances again, the relay's pre-session counts in memory only, one id's cancellation entry shared and apps-only mounted commands refused on the hosted lane; one half done, a forged relay mark on a static lane (`MOUNT_UNAUTHORIZED` joined `KERNEL_ANSWERS` in [#2137](https://github.com/lushly-dev/afd/issues/2137)); and two closed by step 7's prep 2, a cut stream read as a timeout by the page and P6-H6's rows proved by unit only. Rechecked 2026-11-23 ([the row as it stood](STATUS.archive-2026-11-follow-ups.md#follow-up-rows-as-they-stood-on-2026-11-23)) | Open |
| 2026-11-22 | Phase 6 step 11b | Run P6-D4, P6-D6 and P6-D7 on Windows: `inbound.json`'s DACL from `CreateFileW`, the bridge's console in a release build ("visible in a Windows terminal"), and the rename over a stale `inbound.json` a bridge holds open, all type-checked only | Open, for step 12's Windows job |
| 2026-11-22 | Phase 6 step 11b | A mount's notification (`notify::script`) and a model's event (`models::event_script`) are object literals, so a `"__proto__"` key a server sends sets the detail's prototype; deliver them as `JSON.parse` of a string, as `loam:inbound` now is | Open |
| 2026-11-22 | Phase 6 step 11b | `test/macos/inbound.test.ts`'s `[host] inbound = false` case waits five seconds for the host's setup; give it a signal to wait on | Open |
| 2026-11-22 | Phase 6 step 11b | Whether the desktop's inbound results should carry phase 5's 5.1 labels, so an outside agent can tell content from Loam's own claims; taint marks only a copilot session, whose model Loam holds (step 11b's deviation 10) | Decided 2026-12-04 by the owner ([#3580](https://github.com/lushly-dev/afd/issues/3580)): yes, desktop inbound results carry the 5.1 content labels for external agents; built 2026-12-05 by [#4181](https://github.com/lushly-dev/afd/issues/4181): each `tools/call` result carries `dev.loam/labels` (`{ mode, sources }`), told by the copilot's gate through `CallOptions.onLabels` (phase 6's 10.8, phase 5's 5.1) |
| 2026-11-26 | Phase 3 step 10 | The rows of 2026-11-21 "`startDevHost`'s `resources` and `accessTokenTtlSeconds`" and "E8's listed-slug `project-create` over MCP": `createLoamAuthOptions` takes `otherResources` and `accessTokenSeconds` (tests only), `startDevHost` passes them, and P3-H5(b) is the case ([phase 3's step 10](phases/3-identity/spec.md#status)) | Done in phase 3's step 10 |
| 2026-11-27 | [#2808](https://github.com/lushly-dev/afd/issues/2808) | Three rows dated 2026-11-27 in the [specification's follow-ups](phases/6-hosts/spec.md#follow-ups): the installers' third-party notices, done; reading them from inside the app, and the system libraries the AppImage bundles, open | Open |
| 2026-11-29 | Phase 6 step 8 | The row of 2026-11-22 "Seven rows dated 2026-11-22": the relay's pre-session refusal counts item is closed by step 8 (`relay-refusal` structured logs in `mcp.ts` / `relay/route.ts`; [spec follow-ups](phases/6-hosts/spec.md#follow-ups)) | Closed 2026-11-29 by step 8 |
| 2026-12-02 | Phase 6 step 13, the exit (#3843) | Every remaining open Phase 6 follow-up above, in [phase 6's follow-ups](phases/6-hosts/spec.md#follow-ups), and in the 2026-11-16 step 11 rows below tracked under [#3396](https://github.com/lushly-dev/afd/issues/3396): spec rows filed as #3825–#3839; step 11b rows above filed as #3840 (`JSON.parse` notifications/model events), #3841 (macOS 5 s wait), #3842 (Windows DACL/console/rename), and already tracked by #3580 (desktop inbound content labels); step 11 rows below filed as #3859, #3860, #3862, #3863, and #3864 (deferred to operator GPU measurement) | Filed |
| 2026-12-02 | [#3832](https://github.com/lushly-dev/afd/issues/3832), [#3834](https://github.com/lushly-dev/afd/issues/3834), [#3835](https://github.com/lushly-dev/afd/issues/3835), [#3861](https://github.com/lushly-dev/afd/issues/3861) | The rows of 2026-11-22 "Three rows dated 2026-11-22" (`agent-member-settle` atomic) and "Seven rows dated 2026-11-22" (rediscovery after sign-in and per-request relay cancellation), plus #3861 (person-aware in-flight discovery): fixed with zero bundle ceiling raises ([spec follow-ups](phases/6-hosts/spec.md#follow-ups), [session](sessions/2026-12-02-t3-loam-bug-sweep-1.md)) | Closed in [#3881](https://github.com/lushly-dev/afd/pull/3881) |
| 2026-12-02 | [#3840](https://github.com/lushly-dev/afd/issues/3840), [#3841](https://github.com/lushly-dev/afd/issues/3841), [#3842](https://github.com/lushly-dev/afd/issues/3842), [#3838](https://github.com/lushly-dev/afd/issues/3838) | The three 2026-11-22 step 11b rows (`notify::script`/`models::event_script` `JSON.parse` delivery, macOS `inbound = false` stderr readiness signal, Windows `inbound.json` DACL / ConPTY release console / held-file atomic rename) and the two open 2026-11-27 `#2808` rows (zero-IPC `loam-notices` in-app notices window and Linux AppImage `APPIMAGE_SYSTEM_NOTICES.txt` with LGPL/GPL source offer; [its session](sessions/2026-12-02-t3-loam-batch-agent-projects-desktop.md)) | Closed in [#3874](https://github.com/lushly-dev/afd/pull/3874) |
| 2026-12-03 | [#3833](https://github.com/lushly-dev/afd/issues/3833) | The 2026-11-22 step 5 trust-review row: a boot whose deployment lists no app gave the kernel no host kind, so a `provider` shell routed by the port alone. `readBoot` now records whether the projection's `host` is `hosted`, and the kernel routes only then; `kernelMinified` raised to 177,600 with the owner's approval ([phase 6's 14.3](phases/6-hosts/spec.md#143-amended-2026-12-03-the-boots-host-kind-3833)) | Closed in [#3954](https://github.com/lushly-dev/afd/pull/3954) |
| 2026-12-03 | [#3827](https://github.com/lushly-dev/afd/issues/3827), [#3831](https://github.com/lushly-dev/afd/issues/3831) | Automated backups of `loam.sqlite` and `auth.sqlite`, made by `start` ([phase 6's 4.1](phases/6-hosts/spec.md#41-the-servers-own-backups-3827-amended-2026-12-03)), and the 2026-11-22 step 4 row: the `loam-host` bin loads Better Auth only for `bootstrap` | Closed in [#4077](https://github.com/lushly-dev/afd/pull/4077) |
| 2026-12-03 | [#3975](https://github.com/lushly-dev/afd/issues/3975), [#3918](https://github.com/lushly-dev/afd/issues/3918), [#3960](https://github.com/lushly-dev/afd/issues/3960) | Loam bug sweep. #3975: a boot's host kind starts from `readBoot`'s `hosted`, so a static `provider` shell that lists no app writes its shared records locally and a hosted one without server routing still refuses them ([phase 4's host note](phases/4-settings/spec.md), amended). #3918: when a person's choice leaves an app for the projects section, focus moves once, to the section's heading, never main's landing heading on the way; browser cases cover "All projects", and the status bar's project item and a project choice share its path (`focusMainHeading`). #3960: a duplicate of #3947, fixed in #3970 | Closed in [#4059](https://github.com/lushly-dev/afd/pull/4059) |
| 2026-12-04 | [#3828](https://github.com/lushly-dev/afd/issues/3828), [#3837](https://github.com/lushly-dev/afd/issues/3837) | The owner's D187 and D188: `loam-host dev` refuses a shell port another process holds on `[::1]` rather than binding it, and the web shell reads `Loam-Relay-Refusal` on the hosted lane only, so a static lane behind a deployer's proxy reads every answer as phase 1 does ([session](sessions/2026-12-04-lush-loam-dev-ipv6-relay-mark.md)) | Closed in [#4214](https://github.com/lushly-dev/afd/pull/4214) |
| 2026-12-04 | [#4182](https://github.com/lushly-dev/afd/issues/4182) | Phase 6's row of 2026-11-09 "A browser MCP client on another origin cannot use `<base>mcp`": closed by `[mcp] client_origins` (3.6). New row in [phase 6's follow-ups](phases/6-hosts/spec.md#follow-ups): Better Auth's token endpoint and client registration serve no CORS to those origins | Closed 2026-12-05 by [#4357](https://github.com/lushly-dev/afd/issues/4357): both answer the listed origins with CORS and no credentials (3.6) |
| 2026-12-04 | [#3830](https://github.com/lushly-dev/afd/issues/3830) | The 2026-11-21 step 4 row: section 14's `tools/list` ceiling, 7 ms from the job's samples ([phase 6's 14.4](phases/6-hosts/spec.md#144-amended-2026-12-04-the-toolslist-ceiling-3830)) | Approved by the owner 2026-12-05, [#4088](https://github.com/lushly-dev/afd/pull/4088) |

### Follow-ups: every other area

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-28 | The seed-77 session ([#3074](https://github.com/lushly-dev/afd/issues/3074)), from GPT-6.2 Astra's review | A view editor reports unsaved work across `postMessage`, so just after a keystroke the chrome still holds it clean. A move, a group's removal or its reorder in that moment, where the browser has no `moveBefore`, can still reload the view and lose that keystroke (`savesToMove`, `holdGroup`, `group-order.ts`). It predates #3074's fix, which narrowed it | Open |
| 2026-11-28 | [#867](https://github.com/lushly-dev/afd/issues/867)'s measurement | **`appsMinified` has 163 bytes left** (481,337 of 481,500 on `main` at `cf2c66201`), and more than half of it is `loam-manifest`'s generated Ajv validator (260,250, measured in a chunk of its own). Splitting the manifest reader's rules into a chunk of their own saves nothing, since every app's read runs every rule that decides acceptance (only the refusal mapping, about 11,000 to 18,000, runs on a refusal alone: [#3143](https://github.com/lushly-dev/afd/issues/3143)), so #867 closed with no split ([phase 2's Follow-ups](phases/2-scope-projects/spec.md#follow-ups)). After D115 ends on 2026-11-30, the next change that grows `apps` needs an amendment (D161) or a cut | Filed as [#3141](https://github.com/lushly-dev/afd/issues/3141) on 2026-11-28 |
| 2026-11-29 | [#3141](https://github.com/lushly-dev/afd/issues/3141), [#3143](https://github.com/lushly-dev/afd/issues/3143) | The row of 2026-11-28 "`appsMinified` has 163 bytes left": `apps` is 467,952 of 523,000 (520,755 before), the page's validator without Ajv's messages and the refusal mapping in a `refusals` chunk loaded only on a refusal ([phase 2's Follow-ups](phases/2-scope-projects/spec.md#follow-ups)) | Done in [#3343](https://github.com/lushly-dev/afd/pull/3343) |
| 2026-11-30 | [#3399](https://github.com/lushly-dev/afd/issues/3399)'s review (Opus) | `NotesEditor.pendingSave()` stages `notes-content-set` alone, so a note recovered via `pagehide` staging preserves text and embeds while link reconciliation (`document-link-add`/`-remove`) waits until the next save | Open |
| 2026-12-02 | [#882](https://github.com/lushly-dev/afd/issues/882) | Cross-app document lifecycle mutations under `[[calls]].documents` and `ui.documents[].expose.apps` (D82 amended; [its session](sessions/2026-12-02-t3-loam-app-doc-calls-882.md)) | In [#3795](https://github.com/lushly-dev/afd/pull/3795) |
| 2026-12-02 | Patterns step D2 ([#2827](https://github.com/lushly-dev/afd/issues/2827)) | Test the events `packages/chrome/specimens/custom-elements.json` declares, and measure the close button of a side part (24 px or more, and not cut off), which no Specimen gate can reach inside a shadow root | Open |

### Follow-ups: raised to 2026-11-18, every area

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-10-30 | Design session | Refresh the trajectory watchlist rows before each phase specification, in particular W1, W2 and W6 ahead of phase 1 | Open, recurring; done for phase 1 on 2026-11-01, phase 2 on 2026-11-02 and phase 3 on 2026-11-09 (W12, R10, R14; W31 to W33 added) in their specifications. Kept here as a standing rule, not filed |
| 2026-10-30 | Design session | The Lushly support application is specified in Lushly's repository; record here only the generic shell needs it surfaces, as they appear | Open, recurring. Kept here as a standing rule, not filed |
| 2026-11-10 | Discussion with the owner | The owner plans further first-party apps: deck and video apps for AI-made presentations and videos, and a mail app (the [Mail proposal](../../../docs/features/active/mail/mail.proposal.md)). He also wants Violet's visualization surface, which is separate today, in Loam; the proposal's first-party list already has a `violet` app (mounted, then native views), so confirm whether that app carries it. Each Loam instance chooses which apps it includes. Each new app gets its own specification and joins the first-party list when it has one; confirm in the phase 6 and 7 specifications that a deployment's app list covers apps kept outside `apps/` Corrected 2026-11-10: only mail as one of several proving apps is the owner's decision; the deck and video apps, Violet's surface in Loam and each instance choosing its apps are what he said he plans. | Open  |
| 2026-11-10 | Discussion with the owner | A shell surface for long-running commands (state, cancel, resume) over AFD's [MCP Tasks](../../../docs/features/complete/mcp-tasks/mcp-tasks.proposal.md): mail import, video rendering and deck generation all need it. Progress notifications are not delivered for tasks, so the surface reads a task's state; the proposed [MCP Progress](../../../docs/features/proposed/mcp-progress/mcp-progress.proposal.md) covers commands that are not tasks. No shell service for it is in the proposal, architecture or decision log ([Mail proposal](../../../docs/features/active/mail/mail.proposal.md), L3) Added 2026-11-10: it needs tasks in the TypeScript client, which the MCP Tasks proposal has not reached ([Mail proposal](../../../docs/features/active/mail/mail.proposal.md), A2). | Filed as [#3572](https://github.com/lushly-dev/afd/issues/3572). Owner decision 2026-12-04: assigned to the Mail feature, once the TypeScript client supports MCP Tasks; tracked by [#4075](https://github.com/lushly-dev/afd/issues/4075) under Mail's epic. The row's "has not reached" is superseded: tasks reached the TypeScript client on 2026-11-22 in [#2034](https://github.com/lushly-dev/afd/pull/2034) (the Mail proposal's A2) |
| 2026-11-10 | Discussion with the owner | A kit component for reviewing a batch of proposed changes: the shared content once, what differs per item, one approval for the batch, on D41's approval of a plan. Mail's reply sets and deck slide review are the first two users ([Mail proposal](../../../docs/features/active/mail/mail.proposal.md), L4) | Filed as [#3572](https://github.com/lushly-dev/afd/issues/3572). Owner decision 2026-12-04: assigned to the Mail feature, with Mail's reply sets; tracked by [#4076](https://github.com/lushly-dev/afd/issues/4076) under Mail's epic |
| 2026-11-13 | Phase 3 step 5, final check of #1182 | Four nits: the shell clears the persona title on a same-person settle (`shell.ts:705-713`); the rail renders twice per persona read (`rail-bands.ts:63-66`); the sweep's local halves could keep different project and landing to narrow deviation 10's gap; re-choosing the active persona drops an undo's `appearance` (`persona.ts:519`) | Closed ([#3844](https://github.com/lushly-dev/afd/issues/3844)) |
| 2026-11-16 | The owner's decisions (D131) | **Linking a local Loam to a hosted one.** The local Loam's copilot connects out to the hosted Loam as the person's connected agent (D98), never the hosted one into a laptop (D64, W30). The hosted Loam may send the person a pointer to a hosted resource, never its content, with access checked on opening. Receiving needs a receiver in the local Loam that pulls from the person's hosted inbox (D120) and/or `event-list`, resumes by cursor, writes into the local inbox, labels arrivals as untrusted content (D41), and works with any AFD server that has an inbox. Real push waits on MCP Events (W11); the hosted MCP surface (D104) does not serve the inbox or events yet | Open; a need for the hosted plan, not current work |
| 2026-11-16 | Phase 6 step 11 (the coordinator) | Give `hello-mcp` `afd-help` and `afd-detail` through Umbel's SDK (`serve_mounted`), so P6-D2's `stdio` rows can mount it, as the specification names, instead of the AFD fixture | Done in [#3883](https://github.com/lushly-dev/afd/pull/3883) for [#3859](https://github.com/lushly-dev/afd/issues/3859) ([session](sessions/2026-12-02-t3-loam-planned-batch-1.md)) |
| 2026-11-16 | Phase 6 step 11's trust review | On Windows, put each `stdio` mount's child in a job object with kill-on-close, so what it starts dies with it, as the POSIX process group does | Done in [#3883](https://github.com/lushly-dev/afd/pull/3883) for [#3860](https://github.com/lushly-dev/afd/issues/3860) ([session](sessions/2026-12-02-t3-loam-planned-batch-1.md)) |
| 2026-11-16 | Phase 6 step 11's trust review | Refuse a bearer sent over plain `http` to a host other than loopback, in `deployment write`, for every host kind | Done in [#3883](https://github.com/lushly-dev/afd/pull/3883) for [#3862](https://github.com/lushly-dev/afd/issues/3862) ([session](sessions/2026-12-02-t3-loam-planned-batch-1.md)) |
| 2026-11-16 | Phase 6 step 11's narrow check | On a `loam:` document (the desktop on macOS and Linux), carry the shell's route in the fragment, which every scheme may rewrite, so the shell's own links (the start page, "All projects", the breadcrumb, an embed) stay in the page instead of reloading it, and the address names the state again. A change to the router in first paint, so it waits for first paint's room | Done in [#3883](https://github.com/lushly-dev/afd/pull/3883) for [#3863](https://github.com/lushly-dev/afd/issues/3863) ([session](sessions/2026-12-02-t3-loam-planned-batch-1.md)) |
| 2026-11-16 | Phase 6 step 11 (the coordinator, with the owner's go-ahead; widened 2026-11-17) | Measure D52's S1 and the desktop cold start on a real Linux desktop with a GPU (WebKitGTK), before any store change: CI enforces both on Windows alone, because the GPU-less runner straddles both ceilings (S1 p95 34 to 67 ms against 50 over eight runs; cold start 2,180 to 3,173 ms against 2,500), while WebView2 passes with room. Either Linux figure can block the SQLite amendment, which stays open until then | Filed as [#3864](https://github.com/lushly-dev/afd/issues/3864) (deferred, needs operator GPU measurement) |

## Session log

Each session records itself in its own file in [sessions/](sessions/), added by the pull
request that does the work. Two branches add two different paths, so neither git's merge nor the
merge queue's rebase can conflict on the log, as two rows at the end of one table did
([#2665](https://github.com/lushly-dev/afd/issues/2665)). [sessions/README.md](sessions/README.md) gives the file's shape.

- **Name:** `<date>-<branch>.md`, the date absolute and the branch with each `/` as `-`, so the
  folder lists in date order. A branch that records again edits its own file, which keeps its
  first date.
- **Area:** one line, `- Area:` and one of:
  - `phase 3, identity`
  - `phase 4, settings, experiments, notifications, overlays`
  - `phase 5, bus, copilot and mounted servers`
  - `phase 6, hosts and distribution`
  - `phase 7, builder`
  - `every other area`
- **Lines:** each within the limit, as every line here is: `scripts/check-doc-lines.mjs` checks
  every `.md` file in the folder. A record is prose and takes as many lines as it needs.

An area's sessions: `grep -l "^- Area: phase 5" endpoints/loam/docs/sessions/2*.md`. The tables
the log kept to 2026-11-27 are in the [session archives](#archive), in the tables they were
written in.

## Archive

Moved verbatim on 2026-11-23 ([#1803](https://github.com/lushly-dev/afd/issues/1803)), and the last session tables on 2026-11-27 ([#2665](https://github.com/lushly-dev/afd/issues/2665)); nothing in them is current.

| File | Holds |
| --- | --- |
| [STATUS.archive-2026-11-phases-0-1.md](STATUS.archive-2026-11-phases-0-1.md) | The design review, phases 0 and 1, and the Phases and session-log rows the split changed |
| [STATUS.archive-2026-11-phase-2-1.md](STATUS.archive-2026-11-phase-2-1.md) | Phase 2, scope, projects and documents, with its exit run and the 2026-11-02 handoff (part 1 of 2) |
| [STATUS.archive-2026-11-phase-2-2.md](STATUS.archive-2026-11-phase-2-2.md) | Phase 2, scope, projects and documents, with its exit run and the 2026-11-02 handoff (part 2 of 2) |
| [STATUS.archive-2026-11-phases-3-6-1.md](STATUS.archive-2026-11-phases-3-6-1.md) | Phase 4, and phases 3, 5 and 6's detail and merged steps, with the local exit runs (part 1 of 2) |
| [STATUS.archive-2026-11-phases-3-6-2.md](STATUS.archive-2026-11-phases-3-6-2.md) | Phase 4, and phases 3, 5 and 6's detail and merged steps, with the local exit runs (part 2 of 2) |
| [STATUS.archive-2026-11-follow-ups.md](STATUS.archive-2026-11-follow-ups.md) | Follow-up rows closed, done, filed, settled or superseded |
| [STATUS.archive-2026-11-sessions-1.md](STATUS.archive-2026-11-sessions-1.md) | The session log to 2026-11-23 (part 1 of 4) |
| [STATUS.archive-2026-11-sessions-2.md](STATUS.archive-2026-11-sessions-2.md) | The session log to 2026-11-23 (part 2 of 4) |
| [STATUS.archive-2026-11-sessions-3.md](STATUS.archive-2026-11-sessions-3.md) | The session log to 2026-11-23 (part 3 of 4) |
| [STATUS.archive-2026-11-sessions-4.md](STATUS.archive-2026-11-sessions-4.md) | The session log to 2026-11-23 (part 4 of 4) |
| [STATUS.archive-2026-11-sessions-5.md](STATUS.archive-2026-11-sessions-5.md) | The session log from 2026-11-23 to 2026-11-27, its last tables; moved on 2026-11-27 ([#2665](https://github.com/lushly-dev/afd/issues/2665)) |
