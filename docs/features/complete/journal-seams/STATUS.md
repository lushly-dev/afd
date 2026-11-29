# Journal seams: status

Epic: [#2677](https://github.com/lushly-dev/afd/issues/2677), closed 2026-11-29 as a partially complete archive (approved J2 scope merged; held entry members and adjacent journal follow-up bugs detached as standalone issues).

| Field | Value |
| --- | --- |
| Proposal | [journal-seams.proposal.md](./journal-seams.proposal.md) |
| Decisions | J1 to J6, accepted by the owner as recommended on 2026-11-26 ([Decisions](./journal-seams.proposal.md#decisions)). J2 builds the dispatch id and the approval hook now and holds every member of the journal entry and the result ([Approved and held](./journal-seams.proposal.md#approved-and-held)). On 2026-11-29 the owner kept J2's hold and closed the epic with the remaining issues detached |
| Last verified | 2026-11-29, against `main` at `32b615207`: every language sets the dispatch id (`packages/core/src/dispatch-id.ts`, `python/src/afd/core/dispatch_id.py`, `packages/rust/src/commands/execute.rs`, `packages/cpp/src/registry.cpp`) and builds the approval summary; Umbel's D208/D221 write-ahead middleware is built (`endpoints/umbel/src/journal_policy.rs`, D224); `spec/vectors/journal-seams.json`'s `gaps` is empty; and `git grep` finds no `recordAbandoned` or `record_abandoned` in code, as the held items require |

## Steps

Each step has its own line. A session edits only its own step's line, and marks it merged with
the pull request's number.

- **0. What each language records at a deadline today** ([#2678](https://github.com/lushly-dev/afd/issues/2678)): merged in #3040. [`spec/journal.md`](../../../../spec/journal.md#calls-that-end-at-a-deadline) ("Calls that end at a deadline") states it per language for `TIMEOUT`, `BATCH_TIMEOUT` and `PIPELINE_TIMEOUT`, and Python's `COMMAND_CANCELLED`; a test in each language pins it with a handler the test releases (`journal-deadline.test.ts`, `test_journal_deadline.py`, `journal_deadline.rs`, `journal_deadline_test.cpp`). No behaviour changed.

- **1. Spec and vectors, the dispatch id and the approval hook** ([#2679](https://github.com/lushly-dev/afd/issues/2679)): merged in #2796. `spec/dispatch.md` ("The dispatch id", I1 to I4), `spec/command-metadata.md` ("The approval summary"), `spec/vectors/journal-seams.json` (12 and 12 cases, every language a documented gap) and `approvalId` on each binding of `approval-tokens.json`. Each language has a loader that skips every case.

- **2. TypeScript** ([#2680](https://github.com/lushly-dev/afd/issues/2680)): merged in #2846. `context.dispatchId` from both engines (`packages/core/src/dispatch-id.ts`), `onApprovalAccepted` and `ApprovalSummary` on `createApprovalMiddleware`, `approvalId` on `ApprovalRequest` and DirectClient's `DirectApprovalRequest`. Every `journal-seams.json` case runs; `wire/journal.jsonl` is unchanged.

- **3. Rust** ([#2681](https://github.com/lushly-dev/afd/issues/2681)): merged in #2865. `CommandContext::dispatch_id`, `ApprovalMiddlewareOptions::with_on_approval_accepted` with `ApprovalSummary`, `ApprovalRequest::approval_id`, `DirectApprovalRequest::approval_id` and `afd::approval_id`; every case of `journal-seams.json` runs and Rust has left its `gaps`. Umbel's decision log meets the step's second exit: D221 (2026-11-27) keys D208's intents by the id, for Loam OS M1, its first consumer, to build.

- **4. Python and C++** ([#2682](https://github.com/lushly-dev/afd/issues/2682)): Python merged in #2989 (`context.dispatch_id`, `create_approval_middleware(on_approval_accepted=...)`, `ApprovalSummary`; every case runs) and C++ merged in #2937 (`CommandContext::dispatch_id`, `ApprovalMiddlewareOptions::on_approval_accepted`, `ApprovalSummary`; the relay case skipped, as C++ has no `HumanRelay`).

- **Rust seams test follow-up** ([#2899](https://github.com/lushly-dev/afd/issues/2899)): merged in #3012. Pins the Rust seams' approver token, panicking `on_approval_accepted` hook, and `wasm32` dispatch id cases.

## Held

Not to be started until the owner decides to build the layered product the entry members are
for (J2). Kept on hold and detached from [#2677](https://github.com/lushly-dev/afd/issues/2677) as standalone unparented issues on 2026-11-29 so the epic could close:

- **The entry members** ([#2725](https://github.com/lushly-dev/afd/issues/2725)): `ext` and `annotate` (S2), `recordAbandoned` (S4), and the `dispatchIds` stamp on results and entries (S1).

  Differences step 0 found, for S4 to close (none fixed there):

  - One timed-out call leaves an entry in TypeScript (once the handler settles) and C++ (when it
    returns), none in Rust, and in Python one only if the handler catches the cancellation.
  - Where there is an entry, the caller was given the deadline failure but the entry holds
    something else: the handler's result (C++ whenever the handler ran; TypeScript, and Python for
    a handler that catches the cancellation, when it finishes late); `COMMAND_EXECUTION_ERROR` in
    Python for a handler that raises on the cancellation (with `record_failures`); and
    `COMMAND_CANCELLED` in TypeScript and C++ (with `recordFailures`) when the deadline passes
    before the handler starts, at any of the three deadlines.
  - Python: a chain task that ends cancelled before an armed deadline gives `COMMAND_CANCELLED` and
    no entry.
  - The recorder's `append` counts against the deadline in TypeScript, Python and C++, and against
    Rust's batch, pipeline and `DirectClient` deadlines but not its command deadline:
    a finished call with a slow sink gives the caller the deadline failure, TypeScript and C++
    still write the entry, and in Python, and at Rust's other deadlines, the `append` is cancelled or dropped.

  Observations outside S4, which excludes a client's own deadline: Python's and Rust's
  `DirectClient` read the clock after the registry returns, so a handler that blocks the thread past
  the client's `timeout` is recorded with its result while the caller is given `TIMEOUT` (pinned
  in both). Rust's D208 record (no entry for a timed-out call) matches the Rust row.

- **The worked example** ([#2683](https://github.com/lushly-dev/afd/issues/2683)): the `pond` example chained by hash. Needs the entry members.

## Standalone follow-ups

Detached from [#2677](https://github.com/lushly-dev/afd/issues/2677) as standalone unparented issues on 2026-11-29 (adjacent journal and secret-call parity bugs found in later sweeps, outside the journal seams scope):

- Which names the journal context digest's `keys` holds for explicit `null` declared fields, timeout, and approval ([#3169](https://github.com/lushly-dev/afd/issues/3169)).
- Python: a secret call a bare thread hands back to its parent's loop via `run_coroutine_threadsafe` loses the parent's ancestry ([#3171](https://github.com/lushly-dev/afd/issues/3171)).
- C++: run a declared-secret dispatch off tape in `CommandRegistry::execute` ([#3233](https://github.com/lushly-dev/afd/issues/3233), blocked on [#1597](https://github.com/lushly-dev/afd/issues/1597)).

## Cost

Measured with `node scripts/epic-cost.mjs` when the epic closed. Step 0 (#3040) is left out, because it only pinned existing deadline behavior, and so is #3205, which fixed the fractional approval TTL (#3054) alongside #3140's UTF-16 digest-sort fix.

| | Files | Lines added | Of which tests | Of which vector harnesses |
| --- | --- | --- | --- | --- |
| Spec and vectors | 14 | 950 | n/a | n/a |
| TypeScript | 19 | 1,327 | 1,029 | 977 |
| Rust | 18 | 1,954 | 1,531 | 1,488 |
| Python | 16 | 1,822 | 1,157 | 1,157 |
| C++ | 22 | 1,852 | 1,364 | 789 |
| Docs | 9 | 76 | n/a | n/a |
| Other | 5 | 9 | 3 | 0 |
| **Total** | **103** | **7,990** (391 deleted) | | **4,411** |

- Pull requests: #2796 (`bdc08b4b3`), #2846 (`7f994c7e4`), #2865 (`ece9110ca`), #2937 (`be59ec412`), #2989 (`9ab343305`), #3012 (`d027a31e3`).
- Vector harnesses (files outside `spec/` with `vectors` in the name, most of them also counted as tests): 4,411 lines, 55% of the total.
- Elapsed: the first pull request opened at 2026-11-27T02:25:48Z and the last merged at 2026-11-28T08:13:15Z, which is 1 day 5 hours 47 minutes.
- Parity gaps at `d027a31e3` (`docs/language-parity.md`): 46 (Planned 18, Partial 24, No 4).

## What future sessions must know

- Umbel's D66 (the journal is fail-open) and D208 (the Loam OS write-ahead record is Umbel's, not
  a change to `spec/journal.md`) stand. Nothing built now adds a member to the entry or the
  result.
- The dispatch id is set by the engine, never taken from the caller and never drawn from
  `context.random`, and its name stays out of the context digest's `keys`. `wire/journal.jsonl`
  must stay byte-identical.
- `onApprovalAccepted` is given the approval summary and the call's `dispatchId`, never a token,
  a nonce or a decision id. The `dispatchId` argument was added while recording J2.
- While the entry members are held, the journal entry carries no `dispatchId`. A host that keys
  its own record by it, as Umbel's D208 middleware does (D221, 2026-11-27; built in #2947, D224,
  [#2913](https://github.com/lushly-dev/afd/issues/2913)), settles each intent in that record after
  the call returns.
- Approval summary `issuedAt` and `expiresAt` originally diverged across languages for fractional
  `exp` or `iat` ([#3054](https://github.com/lushly-dev/afd/issues/3054)); fixed in #3205 by
  requiring whole-millisecond integer times in all four languages ([`spec/approvals.md`](../../../../spec/approvals.md)).

## How to keep this file

- Edit your own step's line and leave the others alone. Never write which steps are done, next
  or latest in a sentence that every step would rewrite.
- A held item moves to "Steps" only on the owner's decision, recorded in the proposal.
- Update "Last verified" only after checking the claims against `main`.
