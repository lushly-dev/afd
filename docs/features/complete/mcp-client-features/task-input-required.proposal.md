# Asking a person in an AFD task

> **Goal**: Let a gated command (a confirmation, an approval or a host-verified decision) run as an
> MCP task and ask its person through the task's `input_required` status, so a long job that needs
> sign-off works with Claude Code's task client.

| Field | Value |
| --- | --- |
| Status | Done 2026-12-03 (proposed 2026-11-29). The rule is in [`spec/tasks.md`](../../../../spec/tasks.md#asking-a-person-in-a-task) as the `tasks` profile's 1.1, on by default with a store that keeps a task's input; progress is in [STATUS.md](STATUS.md). |
| Decision | [#2507](https://github.com/lushly-dev/afd/issues/2507), the owner, 2026-11-26: allow it, revisiting the 2026-11-07 rule that no AFD task asks a person |
| Epic | [#2497](https://github.com/lushly-dev/afd/issues/2497) |
| Packages | `spec/`, `packages/server`, `python/`, `packages/rust`, `packages/examples/todo`, `endpoints/umbel` |
| Related | [MCP Tasks](../../complete/mcp-tasks/STATUS.md); [MCP Confirmations](../../complete/mcp-confirmations/STATUS.md); elicitation phase 4 ([#552](https://github.com/lushly-dev/afd/issues/552)) |

## Problem

Registration refuses `task: "optional"` or `"required"` on a command that declares `confirmPrompt`,
an approval policy or `confirmationMode`, so no AFD task ever asks a person. A long job that needs
someone's sign-off must therefore run inline, where the client holds the call open, or skip the
gate. Claude Code now handles a task in `input_required`: it shows the task's `inputRequests` (up
to 16 keys) and answers through `tasks/update` (the 2026-11-24 announcement in the
[epic's proposal](mcp-client-features.proposal.md#sources), and its client requirements there). The owner decided on 2026-11-26 that an
approval-gated command run as a task may ask a person that way.

The issue named what the decision changes in the trust model: who answers, how the answer binds to
the task's owner, and what happens when nobody answers before the task's time runs out.

## What the Tasks extension says

The extension (`io.modelcontextprotocol/tasks`, 2026-07-28, `specification/2026-07-28/tasks.md` in
`modelcontextprotocol/ext-tasks`) separates two cases:

- **Input before the task exists** goes through the ordinary multi round-trip exchange on the
  original `tools/call`, which "**SHOULD**" be resolved before `CreateTaskResult` is returned.
- **Input during the task** goes through `inputRequests` on `tasks/get` and `inputResponses` on
  `tasks/update`. Keys "**MUST** be unique over the lifetime of a single task". The server
  acknowledges an update with an empty result, eventually consistent, and "**SHOULD** ignore" a
  response under a key that is not outstanding. No `requestState` travels; the server holds the
  state. "A task is not a higher-trust channel": the client treats each input request exactly as
  the standalone request it stands for.

## The design

The rule is in [`spec/tasks.md`](../../../../spec/tasks.md#asking-a-person-in-a-task); this
summarizes it and gives the reasons.

1. **The gates ask in the task, not before it.** A gated call that becomes a task is created first,
   `working`, and the runner asks each gate before the handler runs. The server can decide to
   create the task at once and needs the answer only to run the command, so the extension's
   multi round-trip route (input before creation) is not needed. Asking in the task gives the
   person's wait a task the client can poll and cancel, and an answer any of the host's processes
   can take; the multi round-trip route would leave the client retrying the original call until the
   person decides, with nothing recorded.
2. **Refusals stay inline.** Everything that would refuse an inline call before it asks still
   answers the `tools/call` inline, and no task is recorded. The spec lists it gate by gate in a
   table: a confirmation without form elicitation, and a host-verified command without a relay or
   without URL mode (where the pending list answers). The approval is the exception: its step runs
   inside the executor (3), so its refusals end the task. A pending list's `Approved`, which spends the
   person's decision, is not thrown away: it satisfies the gate and the task is created with that
   decision's evidence. The relay's `begin` is the exception that runs later: the runner calls it
   once the task exists, so a task the store refuses leaves no decision open, and a `begin` that
   refuses ends the task with its error.
3. **Each gate asks where it asks inline.** The confirmation and the relay are asked before the
   executor, as the server's own gates are; the approval is asked by the approval step when the run
   reaches it, after the middleware before it, so an authorization middleware that refuses the
   caller does so before any form is shown. The approval's refusals therefore end the task rather
   than answer inline.
4. **Same questions, same evidence.** A question in a task is the inline call's question as an input
   request (the `confirm` form, the `approve` form, or the relay's URL-mode elicitation), with a
   wire example in the spec. An accepted approval form is the approval step's elicitation answer, its
   hold's nonce spent once (`via: "elicitation"`); only a relay decision is relay evidence.
5. **Who answers: the owner, still allowed the call.** A `tasks/update` passes the owner check and
   the checks `tasks/get` makes, so anyone but the task's principal (actor, issuer, subject, client;
   M8) gets the unknown-task answer. While a question is outstanding, a poll that would show it and
   an update that answers it must also pass what the command needs for the stored input with the
   caller's own credentials (its `scopes`, or the resolver's `resolve` on that input), else
   `INSUFFICIENT_SCOPE`. A refreshed token that lost the right to this input therefore can neither
   read the approval form, which holds the input, nor approve it.
6. **What the answer binds to: the record and a random key.** Inline, the `requestState` carries the
   binding because the server keeps nothing between rounds. A task's record already binds its
   command, its validated input and its owner, so the question lives there with its expiry. Its key
   holds 128 random bits and is new for every question, so a response a client sends to the wrong
   task of the same owner, or for an earlier round, answers nothing. The store applies the first
   response under the outstanding key, once, in one atomic change that also checks the task is still
   live and the question unexpired.
7. **How long a question waits.** Every question ends with the run budget and the starting token. A
   form question also ends ten minutes after it is asked, the window an inline form answer counts
   for, and an approval at the approval's expiry; an earlier gate's answer that stopped counting is
   asked again before the handler runs. A relay question waits as long as the run budget allows,
   since the relay's own state expiring shows up as `Invalid` when the person answers. Long waits are
   therefore the relay's: a form question gives a person ten minutes, as inline, and an approval
   form no more than the approval's own lifetime, five minutes by default. The confirmation asks in
   the task too, although the extension's own example of input before creation is a decision to
   proceed: one path for every gate keeps the order of an inline call's questions, and a task whose
   confirmation is answered goes straight on to its approval without a second round trip.
8. **No answer: the gate's failure.** An expired question ends the task with `CONFIRMATION_REQUIRED`
   or `APPROVAL_REQUIRED`, `details.reason: "unanswered"`, not retryable as the error catalog says
   for both (or `TASK_TOKEN_EXPIRED`, retryable, at the token's expiry). Waiting counts against the
   run budget, the `ttlMs` and the limits, so an unanswered task cannot hold a slot longer than a
   working one could.
9. **One question at a time.** A task has at most one question outstanding, well inside Claude
   Code's 16 keys, and gates are asked in the inline order.

### Not chosen

- **Asking before the task is created.** As 1 says, the client would retry the original call until
  the person decides, with no task to poll, cancel or hand to another process.
- **A `requestState` in the task.** It would duplicate what the record holds, and the extension has
  no place for it on `tasks/update`.
- **Counters as keys** (`approval-1`). Two tasks of one owner would share them, so a misdelivered
  response could answer the wrong task.
- **A new error code, or a retryable one, for an unanswered question.** The gate's own code with a
  `reason` tells an agent it needs a person, as the inline refusals do, and keeps the catalog's
  retryability.
- **Handler-asked questions.** A handler asking a person partway through its own run (an API such as
  `context.ask`) is a larger change: the handler must be suspended or polled, its partial effects
  reasoned about, and a retry may repeat them. The spec says only the gates ask; question 1 below.

## Phases

The spec text lands first (this change). Each phase is its own pull request with tests that fail
without it.

| Phase | Scope |
| --- | --- |
| 0 | `spec/tasks.md` (pending 1.1), pointers in `confirmations.md`, `approvals.md`, `error-codes.md` and `command-metadata.md`, this proposal |
| 1 | The shared cases first, written from the spec: `task-cases.json` cases for a confirmation, an approval, a decline, an answer from another principal, an answer from the owner without the command's scope, a narrowed token polling a question (also just after an answer), a resolver that defers, a schema default the creator may not reach, a relay answer carried on the creating call (also on a retry without URL mode), a schema transform that changes the input's type, a store that edits its copy of the input, a poll without the question's elicitation mode, an authorization middleware before the approval step that refuses the caller, a middleware that changes the input before the approval step, an approver client's token flow in a task (a `task: "required"` command included; a reader that lost the approver designation, who gets the refusal with no token in `structuredContent` or `content[].text`; and a reader that lost access to the input, who gets `INSUFFICIENT_SCOPE` for the stored refusal), an approval decline carried on the creating call, a response of the wrong kind, a response sent to the wrong one of two tasks of one owner, `confirm: true` under `require-human`, an unanswered question, a relay `Pending`, a cancel while waiting, a cancel after an answer, and a cancel and a handler start on two processes in both orders, held as pending until a language passes them. Then TypeScript (`packages/server`, and `packages/client`, whose task polling hands `inputRequests` to `onElicitation` and answers through `tasks/update`, once per key even when a poll repeats the question), behind a `TaskOptions` option off by default: registration accepts a gated task command, the runner's question loop, the `input-requested`, `input-answered` and `handler-started` store changes (`InMemoryTaskStore`), `tasks/update` answering, and unit tests for each rule |
| 2 | Python (`python/src/afd/server`: `tasks_runtime.py` and `tasks.py`; and `python/src/afd/client.py`, whose task polling hands `inputRequests` to the elicitation callback and answers through `tasks/update`): the same as phase 1, with the same end-to-end client case |
| 3 | Rust (`packages/rust`): the same. Umbel's `SqliteTasks` keeps no input or content by design (`task-record.v1`), so Umbel turns this on only after question 4 is decided |
| 4 | The shared cases pass on `ts`, `py` and `rs`; `spec/registry.json` moves `tasks` to 1.1 with a capability `mcp.tasks.input`; the three languages turn the option on by default and advertise 1.1 |

Phase 4 settled how "on by default" reaches a host's own store (2026-12-02). Left unset, the option
follows the store: a task store says whether it keeps a task's input, and each language's in-memory
store does, so a default server asks. A store that does not say so, such as Umbel's `SqliteTasks`
today, is a 1.0 store: it never receives the input changes, and gated task commands are refused at
registration as before, so no host's store breaks. A server that does not ask advertises `tasks` at
1.0, which the minor-version rule allows; one that asks advertises 1.1.

Between phases 1 and 4 a host that turns the option on is outside the released profile, so its
server leaves `tasks` out of its contract advertisement rather than claim a 1.0 it does not follow.
The registry moves to 1.1 only in phase 4: a language advertises a profile only when it implements
all of it, so bumping the version before the three implementations land would make every server
stop advertising `tasks` at all. C++ serves no tasks and is unaffected.

## Open questions for the owner

1. **Handler-asked questions.** Should a handler be able to ask a person partway through its own run
   (`context.ask`), as a later minor of the profile? Recommendation: not now. The gates cover the
   sign-off case the issue names, and a handler that needs a decision can split into two commands.
   Revisit when an app needs it.
2. **Ten minutes for a form question.** A task's form question waits ten minutes, the inline
   window, so a person who answers later must start the task again; only the host relay waits
   longer. Should a host be able to widen it for tasks? Recommendation: not now. The ten minutes
   bound how stale an approval can be when the command runs, and a host that needs long sign-offs
   has the relay. Revisit if Claude Code users hit it.
3. **Waiting tasks and the process's run limit.** The spec counts a waiting task as running, which is
   simple and bounded by the run budget. A host with many slow approvals may want waiting tasks to
   hold no run slot. Recommendation: keep it as written, and measure in Umbel before changing it.
4. **Umbel keeping a task's input.** Decided by the owner on 2026-11-29: Umbel keeps a copy of a gated
   task's input and deletes it when the task is deleted (Umbel's D231); only gated tasks keep it.
