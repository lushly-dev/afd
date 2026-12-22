# Tasks

Profile: `tasks`. This page belongs to the `tasks` profile of the
[contract registry](./registry.md): an implementation that does not claim the profile need not
implement it. A server claims it when it serves the MCP Tasks extension: at 1.1 when it asks a
person in a task ([asking a person in a task](#asking-a-person-in-a-task)), and at 1.0 when it does
not.

A command's `task` says whether an MCP `tools/call` to it may run as a task under the Tasks
extension (`io.modelcontextprotocol/tasks`,
[SEP-2663](https://modelcontextprotocol.io/seps/2663-tasks-extension), revision 2026-07-28):

| `task` | A request that declares the extension in its client capabilities | One that does not |
| --- | --- | --- |
| `never` (default) | Inline | Inline |
| `optional` | A task | Inline |
| `required` | A task | JSON-RPC `-32021` (missing required client capability), naming the extension |

**What may be a task.** A command that declares `confirmPrompt`, an `approval` other than
`not-required`, or `confirmationMode` may be a task on a server that
[asks a person in a task](#asking-a-person-in-a-task) (profile 1.1;
[#2507](https://github.com/lushly-dev/afd/issues/2507), decided 2026-11-26, revisiting the
2026-11-07 rule that a task never asks a person). A server that does not ask refuses
`optional` and `required` on such a command at registration or when it is built, as profile 1.0
does, so none of its tasks is ever `input_required`. Only a `tools/call` that routes to one command
(its own tool, a hybrid first-class tool, a grouped tool or `afd-call`) can become a task.
`afd-batch` and `afd-pipe` never do: an `optional` step runs inline, and a step naming a `required`
command fails the whole request with `INVALID_BATCH_REQUEST` or `INVALID_PIPELINE_REQUEST` before
any step runs. The HTTP routes, `DirectClient`, in-process registries and the CLI always run
inline. The server never answers with a task to a request that did not declare the extension.
A request declares it in its own `_meta` client capabilities on MCP 2026-07-28; a 2025 request
never does, whatever its session declared at `initialize` (the extension is not defined for
2025-11-25), so it is treated as not declaring it, `tasks/*` included (`-32021`).

**Only for callers the server can tell apart.** A task's owner protects it only if the server can
tell its callers apart, so a server creates no task otherwise:
- without an HTTP request (stdio, or another transport with one client per connection), callers
  are told apart by their connection, and tasks work as this section says;
- over HTTP, the call must carry verified credentials ([authorization](./authorization.md)), or
  the host must declare that its per-request hook identifies every caller (Rust:
  `TaskOptions::with_callers_identified_by_hook`, which counts only while a hook is installed).
  The declaration is a promise that every distinct caller maps to a distinct actor.

A server that cannot tell its HTTP callers apart behaves as a server without the extension: it
does not declare it, `tasks/get`, `tasks/update` and `tasks/cancel` answer `-32601`, and an
`optional` command runs inline. A `required` command, which cannot run inline, fails before
anything runs with `UNAUTHORIZED` (`retryable: false`), whose suggestion says to configure
authorization or the hook declaration, whether or not the request declared the extension. This is
decided per request, from the configuration and the request: a `required` command is never
refused at registration, since authorization may be configured later.

**Creating one.** Everything an inline call meets before dispatch happens first: the HTTP layer's
403 ([authorization, M6](./authorization.md#m6-scopes)), the context hook and the scope check.
The input is then validated against the command's schema, as the inline call's is: an input the
schema refuses is answered inline with that call's `VALIDATION_ERROR`, and gets no task. The input
is validated once: the store sees it as validated, with the schema's defaults filled in, and the
runner hands the command that same validated value, so a default computed at validation (a time,
an id) is the one both see.
Then:
- the task id holds at least 128 bits from a cryptographic random source, so it cannot be guessed;
- the record is in the `TaskStore` before the server answers with `CreateTaskResult`; a store that
  cannot record it fails the call, and nothing runs;
- the record's **owner** is the call's [principal binding](./authorization.md#m8-the-principal-binding),
  and it holds no token. Credentials that cannot be bound (M8) get no task: the call fails with
  an internal error that names no one, and nothing runs.

**Running one.** The command runs through the normal executor (validation, middleware, handler)
with a fresh context carrying the call's actor, credentials and trace. A task's **run budget**
(`maxRunMs`, default one hour) is separate from how long its finished result is kept
(**post-completion retention**, `ttlMs` on `TaskOptions`, default one hour):
- **Initial and finished `ttlMs`.** On `CreateTaskResult` and while `working`, the wire `ttlMs`
  (counted from `createdAt`, per SEP-2663) is `maxRunMs + retention` (two hours by default), capped
  by the JSON safe-integer ceiling (`2^53 - 1`) and, on a host that narrows it, by the starting
  token's expiry plus a grace (below). Once the task
  reaches a terminal status (`completed`, `failed` or `cancelled`) at `finishedAt`, its stored and
  reported `ttlMs` is tightened atomically to `min(maxRunMs, max(0, finishedAt - createdAt)) +
  retention` (still capped as above and never wider than the initial `ttlMs`), so
  a task that finishes near its run budget stays readable for the full retention period after
  finishing and expires once `finishedAt + retention` passes without ever widening past its
  advertised TTL.
- **Cancellation and deadlines.** The task's cancellation signal fires on `tasks/cancel`, when its
  run budget (`createdAt + maxRunMs`) ends, when its `ttlMs` ends, and at `credentials.expiresAt`,
  and the server then stops the handler. If the run budget ends while the task is still working
  (before token expiry and before `ttlMs`), it completes with the failure `TIMEOUT` (retryable
  unless the command is a `mutation` whose handler started, whose suggestion then says to check its
  effect), kept for the retention period; a handler that had already returned before the run budget
  stopped it keeps its result if it returned before the token's `expiresAt`, until its `ttlMs`
  ends. When its `ttlMs` ends the task is gone.
- **Its result** is the `CallToolResult` an inline call would return, `structuredContent` included,
  with status `completed`; a failed `CommandResult` is `completed` with `isError: true`, as the
  extension says. `failed` is only for a JSON-RPC error. A task stopped by `tasks/cancel` is
  `cancelled`; a handler that had already returned when the cancel arrived keeps its result.
- **The token bounds the run, not the result** ([#2506](https://github.com/lushly-dev/afd/issues/2506),
  decided 2026-11-26). A task never runs past the token that started it: when
  `credentials.expiresAt` passes while it is working, it is stopped and completes with the failure
  `TASK_TOKEN_EXPIRED` ([error codes](./error-codes.md#tasks-profile-tasks)): start it again with a new token.
  A task whose token expired before it could start completes the same way without running, and
  a result that arrives after `expiresAt` is not delivered. The failure is retryable unless the
  command is a `mutation` whose handler started, since it may have made its change. A finished
  task, its `TASK_TOKEN_EXPIRED` failure included, is kept for its retention whether or not the
  starting token has expired, and its owner reads it with any later token that binds to the same
  principal (the owner check below), a refreshed one included, until its own `ttlMs` ends. A
  host may narrow this, ending the task's `ttlMs` at the starting token's expiry or a grace after
  it, so that no result outlives the authorization that produced it by more than that grace (TypeScript
  `tokenExpiryGraceMs`, Python `token_expiry_grace_ms`, Rust
  `TaskOptions::with_ttl_capped_at_token_expiry`). A client that polls for a result after the
  token it started with has expired then finds the task gone, sooner than the hour after
  finishing that Claude Code expects a result to stay, so a host narrows it only when its trust
  model needs that.
- **Progress** updates `statusMessage` and `lastUpdatedAt`; no progress or log notification is sent
  for a task (the extension delivers none).

**`tasks/get`, `tasks/update` and `tasks/cancel`.** Each request passes the same authorization as a
`tools/call` ([M6, other methods](./authorization.md#other-methods)), and then the **owner check**:
the store returns a task only when the caller's principal binding equals its owner. The owner is a
principal, not a token: the binding holds no token and no expiry
([authorization, M8](./authorization.md#m8-the-principal-binding)), so a caller with a later
token is the owner when its actor and its token's issuer, subject and client are the task's. A
token another client of the same person holds is not. Nor, after a refresh, is a caller whose
host context hook builds its actor from something a new token changes (a token id, an issue
time, a session): a hook that should keep its callers' tasks across a refresh maps every token
of one principal to the same actor, as the default actor (authorization M4) does. A task owned by
anyone else, an expired task and an unknown id get the same answer, the extension's answer for an
unknown task (`-32602`), so an id reveals nothing. The server checks the owner and the TTL again
itself, whatever the store returned. On an authorized server the owner must also still hold what a
call of the task's command needs, as far as it is known without the input, to read or update it: the
command's `scopes`, or under a resolver its `visible` and `known` (else the request is refused with
`INSUFFICIENT_SCOPE`, as a request that names no command is for its required scopes). `tasks/cancel`
does not ask that, since stopping a task only takes authority away. A task whose command no longer
exists for its owner ([hidden commands](./authorization.md#hidden-commands)) gets the unknown-task
answer on all three. `tasks/update` answers a task's
[question](#asking-a-person-in-a-task); for a task with none outstanding it changes nothing and
answers with an empty result, as the extension says. `tasks/cancel` requests cooperative
cancellation; a finished task is unchanged. `Mcp-Name` carries the task id on Streamable HTTP.

**The store.**

```text
TaskStore
    create(record, call)                // durable before it returns; may refuse the call
    get(id, owner) -> record | none     // none when the owner differs
    get_for(id, owner, caller)          // optional; default get
        -> record | none
    update(id, owner, change)
    expire(now) -> count                // removes tasks past their ttl
```

`create` receives the `call` beside the record: the command, its validated input and the context
it will run with. The input is the store's own copy, so a store that edits it changes nothing the
command runs with: in TypeScript the validated value as JSON (`JSON.stringify`'s form, a transform's
output included), in Python a deep copy of the validated value itself (a Pydantic model stays a model), in Rust the
validated JSON. A value that cannot be
copied fails the call as a store that cannot record it does. (Python: an AFD command function that a
host's own decorator wraps validates the value it is handed again, as on every call, so a default
factory or a validator with an effect runs twice there.) A host's store may refuse the call as a task for a reason of its own, such as a
caller who may not read the space the call runs in, with an error of its own (Rust:
`TaskStoreError::Refused`; TypeScript: `TaskStoreError` of kind `'refused'` with its `error`;
Python: `TaskStoreError("refused", ..., error)`). The server then answers the call inline with that
error, as though the command had failed it: nothing is recorded and nothing runs. A store at its
capacity fails the call with `RATE_LIMITED`, below; any other store failure fails it with an
internal error, as before.

For a `tasks/get`, `tasks/update` or `tasks/cancel` request the server calls `get_for` with the
`caller`: the context that request runs with (its actor, verified credentials and whatever the
context hook set). A host's store may apply a check of its own to that caller, such as whether it
may still read the space the task ran in, and returns none to refuse; the server answers that as
an unknown task, as it does for a task whose command is hidden from its owner (M6, "Hidden
commands") ([#3011](https://github.com/lushly-dev/afd/issues/3011)). The checks above still run
whatever the store returns. `tasks/cancel` goes through `get_for` too: its answer differs for a
known task and an unknown one, so a caller the store refuses could otherwise still learn that its
task exists (the store is not told the method; a host that wants cancel exempt can have its context
hook pass the method on). The context carries the credentials the server verified, never ones the
context hook changed, and the actor the owner binding was made from. Without `get_for` the server
calls `get`. (Rust: a `TaskStore` method with that default; TypeScript: an optional `getFor`;
Python: an optional `get_for`.)

The default store is in memory and serves one process, and it is bounded so that one principal
cannot exhaust it: a store may refuse a new task when its owner, or the store, holds as many as it
allows, and the call then fails with `RATE_LIMITED` (retryable) and nothing runs. It may drop a
finished task before its `ttlMs` ends to make room, so finished results cannot keep other callers
out. A server also bounds how many tasks one process runs at once, whatever its store allows. A host
with several processes behind one URL supplies a shared store; a `tasks/cancel` answered by another
process reaches the task through the store.

## Asking a person in a task

Profile 1.1 ([#2507](https://github.com/lushly-dev/afd/issues/2507);
[proposal](../docs/features/complete/mcp-client-features/task-input-required.proposal.md)). A
server takes it up whole or not at all: one that does not refuses a gated task command at
registration or when it is built (above), and one that does follows every rule here. A server that asks advertises
`tasks` at 1.1 in its [contract advertisement](./tool-strategies.md#contract-advertisement)
(`_meta["dev.afd/contract"]`); one that does not ask follows 1.0 exactly and advertises `tasks` at
1.0, since a minor version adds and breaks nothing.

An implementation lets its host choose, with an option. Left unset, the server asks when its task
store keeps a task's input: the store says so itself, and an implementation's own in-memory store
does (not a subclass of it, whose own persistence may keep only 1.0's fields). The server reads that
once, when it is built. A store that does not say so is a 1.0 store: it never receives the changes
below, and its server refuses gated task commands at registration or when it is built, as 1.0
does. A host that sets the option decides either way; one that turns it on with such a store
vouches that the store keeps what this section needs (below).

**Processes sharing a store.** Every process behind one shared `TaskStore` should use the same
setting, since a `tasks` 1.0 process never writes the 1.1 store changes below. While processes
disagree (for example during a rolling change or an explicit override), a `tasks` 1.0 process still
provides compatible, safe reads of a `tasks` 1.1 record: `tasks/get` returns `input_required` and
its `inputRequests` (and `completed` approval refusals) after applying the same owner, TTL,
command-scope, input-specific scope, elicitation-capability (`-32021`) and approver token-stripping
checks as 1.1, and `tasks/cancel` records `cancel-requested` as usual. On `tasks/update`, however, a
`tasks` 1.0 process never silently acknowledges and drops an answer to an outstanding question:
after the owner, TTL, command-scope and input-specific scope checks, if the task has an unanswered,
unexpired question and the update carries a valid answer under that question's key, the process
writes nothing to the store and refuses the request with JSON-RPC `-32600`,
`data.code: "UNSUPPORTED_OPTION"`, `data.retryable: false`, and a `data.suggestion` naming the
server's option (TypeScript `TaskOptions.allowInput`, Python `TaskOptions.allow_input`, Rust
`TaskOptions::with_allow_input`) and saying that the answer was not recorded so the question remains
outstanding. Updates for a task with no outstanding question, for an expired question, for another
key, or with a response that would not count still change nothing and answer with an empty result.

A task whose command is gated asks the gates' questions in the task, through the extension's
`input_required` status, rather than on the call that creates it. The gates are a `confirmPrompt`
the server enforces ([confirmations](./confirmations.md)), an approval policy the server's approval
step relays to the person (`mcp-elicitation`, [approvals](./approvals.md#asking-the-human-over-mcp)),
and `confirmationMode: "host-verified"`, which only the host's `HumanRelay` confirms. A gate the
creating call already satisfies, as it would satisfy an inline call, is not asked: an
acknowledgement under `enforce` (never under `require-human`), an approval token or approver
evidence, or an inline answer the creating call carries (`inputResponses` with a `requestState`
that verifies, as the inline rules say). A creating call that carries a relay answer (`accept` and
the relay's state, from an inline round before) keeps that decision, in the inline call's order and
under this request's own capabilities. On a request without URL-mode elicitation the relay's
[pending list](./confirmations.md#the-pending-list) answers first, as inline; when it does not
answer, or the request declares URL mode, the server calls `resume` with the carried state before
the task is created. `Approved` satisfies the gate with its relay evidence and `approvedContext`;
`Declined` answers inline with `CONFIRMATION_DECLINED`; `Pending`, when the request declares URL
mode, creates the task with that prompt as its question, since the server cannot tell from the
carried state which link the person opened; `Pending` answers inline with `CONFIRMATION_REQUIRED` when the request does not declare URL mode, since the prompt cannot be sent; only `Invalid` leaves the runner to `begin`
again, on a request that declares URL mode.

**Before the task is created.** The checks above come first. Then, before any gate is worked out (an
approval's summary and hold are built from the input), the creating call's credentials pass what a
call of the command with the validated input needs: the command's `scopes`, or under a resolver
`resolve` returning allowed on the store's copy of the validated input (below), a `Defer` counting
as a failure as it does for a question below. A caller who fails it gets `INSUFFICIENT_SCOPE`
inline, and nothing is recorded, so a schema default that selects what the caller may not reach is
never shown to it. Then the server works out each gate the call needs, as the inline call's own
steps would before asking anyone, and either finds it can be asked in the task or answers the
`tools/call` inline with the inline call's answer, recording and running nothing. The refusals the
inline gates make first come first here too, whatever the table says: an input the confirmation
cannot bind (`VALIDATION_ERROR` with `details.reason: "input-not-canonical"`), and an inline
confirmation or relay answer on the call that declines (`CONFIRMATION_DECLINED`). An inline approval
answer the call carries is not decided here: it is carried into the run, and the approval step uses
it when the run reaches the step, as it would inline.

| Gate | Asked in the task when | Otherwise, inline |
| --- | --- | --- |
| `confirmPrompt` under `enforce` or `require-human`, not host-verified | The request declares form elicitation | Under `enforce`, an acknowledgement on the call satisfies it and nothing is asked; else `CONFIRMATION_REQUIRED` |
| `confirmationMode: "host-verified"` | The server has a `HumanRelay` and the request declares URL-mode elicitation | No relay: `CONFIRMATION_REQUIRED`. No URL mode: the relay's [pending list](./confirmations.md#the-pending-list), if it keeps one, answers `Pending`, `Declined` or an error inline; its `Approved`, which spends the person's decision, satisfies the gate, and the task is created and runs with that decision's relay evidence and `approvedContext`. Without a pending list, the inline relay path answers inline: `begin`'s `CommandError` is the answer, and a prompt it returns, which cannot be sent, gives `CONFIRMATION_REQUIRED` |
| An approval policy | Never decided here. The approval step decides when the run reaches it (below), after the middleware before it, as inline; a host-verified command's relay, asked before the run, covers this gate too | Nothing here: an approval token or approver evidence on the call is carried into the run, and the approval step's refusals (`APPROVAL_REQUIRED`, `APPROVAL_UNAVAILABLE`) complete the task, below |

A pending list's `Approved` is spent before the task is recorded: if the store then refuses the task
(`RATE_LIMITED`, a host's refusal), the call fails with that error, and a later call needs a new
decision.

Otherwise the task is created, `working`, and the request's client capabilities are kept with it,
so its run knows which questions can be asked. The relay's `begin` is called by the runner, after the
task exists, so a store that refuses the task leaves no decision open; a `begin` that refuses
completes the task with that error, and nothing runs.

**Asking.** Each gate is asked where an inline call asks it. The confirmation and the relay are asked
before the executor runs, as the server's own gates are inline; one relay decision covers the
approval too, as inline. The approval is asked by the approval step, inside the executor, when the
run reaches it: the middleware before it has run (an authorization middleware that refuses the
caller refuses it before any form is shown), and the step, where an inline call would answer
`input_required`, pauses the run and asks in the task instead, when it relays to the person
(`mcp-elicitation`, and not only to an approver client) and the creating request declared form
elicitation. The step asks only about the input the task's snapshot holds (below): when the input it
holds differs from the snapshot (a middleware before it changed it), it does not ask, and the task
completes with `APPROVAL_UNAVAILABLE`, `details.reason: "input-changed"`, not retryable, since the
answering checks could not cover what the form would show. Its other answers (no approval needed, a
token or approver evidence that admits the call, `APPROVAL_REQUIRED`, `APPROVAL_UNAVAILABLE`) are
what they are inline, and a refusal completes the task with that failure; nothing after the step
runs. An approval token in a task's result reaches only an approver: an `APPROVAL_REQUIRED` that carries
`details.approvalToken` for an [approver client](./approvals.md#approval-evidence-from-an-approver-client)
keeps it in the stored result, and a `tasks/get` returns it only to a reader the server's approver
predicate marks as an approver on that read, the task's owner by the checks above; any other reader
gets the result without it, in its `structuredContent` and its serialized `content` alike. A stored
refusal from the approval step (`APPROVAL_REQUIRED`, whose `details.summary` and suggestion are built
from the input, declined or held) is shown only to a reader who passes the input-specific check below,
as a live question is; any other reader gets `INSUFFICIENT_SCOPE`. (Such a token is evidence only from an approver anyway, rule 2 there.)
The approver then starts the command again with the person's decision in
`_meta["dev.afd/approval"]`, which the creating call carries into the run. For any other caller a
task's result carries no token, as on MCP by default. When the step's question is answered, the
run continues from the step, and the step checks the answer as it checks an inline call's. To ask,
it sets the task to `input_required`, with one entry in `inputRequests`, a short `statusMessage`
that names the gate and the command (never the input), and a new `lastUpdatedAt`; when the run goes on, the task is `working` again with no
`statusMessage` and a new `lastUpdatedAt`. The entry is the inline call's question as an
`elicitation/create` request: for a confirmation, a form with `confirmPrompt` as its message and one
required boolean, `confirm`; for an approval, the approval form (its message is the summary, the
command and its validated input) with one required boolean, `approve`; for the relay, its URL-mode
elicitation, whose `elicitationId` is the unpadded base64url SHA-256 of its URL, as inline. The
relay's state stays in the task's record and never goes on the wire. A task has at most one question outstanding. Its key is the gate's name, a hyphen and at
least 128 bits from a cryptographic random source in unpadded base64url (`approval-3n0q…`). The key
stays the same while that question is outstanding, is new for every question, and is never used
twice in the task's lifetime, so a response meant for one task or one round never answers another.
A `tasks/get` while the task waits for a confirmation answers:

```json
{
  "resultType": "complete",
  "taskId": "k7q2m6x4p3cdv5n3b6zehwj4tu",
  "status": "input_required",
  "statusMessage": "Waiting for confirmation of 'records-delete'",
  "createdAt": "2026-11-29T12:00:00.000Z",
  "lastUpdatedAt": "2026-11-29T12:00:01.000Z",
  "ttlMs": 7200000,
  "pollIntervalMs": 2000,
  "inputRequests": {
    "confirm-Xq3c7Jd9Lm2Pz8Rt5Vw1YQ": {
      "method": "elicitation/create",
      "params": {
        "mode": "form",
        "message": "Delete 42 records?",
        "requestedSchema": {
          "type": "object",
          "properties": { "confirm": { "type": "boolean" } },
          "required": ["confirm"]
        }
      }
    }
  }
}
```

The owner answers with `tasks/update`, `{ "taskId": …, "inputResponses": { "confirm-Xq3c…":
{ "action": "accept", "content": { "confirm": true } } } }`, and the server acknowledges it with
`{ "resultType": "complete" }`.

**Who may answer.** No `requestState` travels with a task's question: the question lives in the
task's record, bound to its command, its validated input, its owner (the principal binding,
[M8](./authorization.md#m8-the-principal-binding)), its key and its expiry. A `tasks/update` passes
the owner check and the checks `tasks/get` makes (above): a caller who is not the owner, or whose
command is hidden from it, gets the unknown-task answer. A `tasks/get` whose own request does not
declare the outstanding question's elicitation mode (form for a confirmation or an approval, URL
mode for the relay) is answered with JSON-RPC `-32021` (missing required client capability), naming
that mode, and the question stays outstanding for a poll that declares it. Any `tasks/get` answer that would
carry `inputRequests` (a stale one just after an answer included) or a stored approval refusal
(above), and any update that carries a
response under the outstanding key must then also pass what a call of the command with the task's
validated input would need, with the caller's own credentials: the command's `scopes`, or under a
resolver `resolve` returning allowed on the store's copy of that input. Every one of these checks,
the one at creation included, reads a snapshot the server takes before it calls `create`, in the form
`create` receives (`JSON.stringify`'s form in TypeScript, a deep copy in Python, JSON in Rust), so
every process decides on the same value. An edit the store makes to its own copy changes nothing
here, and a shared store keeps the snapshot unchanged for its other processes. A host whose resolver
needs something that form does not keep (a `Date`, a class) does not turn this on. A
caller who fails it gets `INSUFFICIENT_SCOPE`,
as `tasks/get` answers for a visible command: it is shown no question, whose approval form holds the
input, and nothing is recorded. A resolver's `Defer` hands the decision to the command, which a poll
or an answer never reaches, so it counts as a failure here: a host whose resolver defers on a gated
task command's input decides that input in `resolve`, or does not turn this on. The run itself keeps the credentials it started with: the token
bounds the run (above).

**Recording an answer.** A response counts only when it is an answer to the question asked: an
elicitation result whose `action` is `accept`, `decline` or `cancel`, and for `accept` whose
`content` holds exactly the form's one boolean and no other field (a relay `accept` carries none). Any other response under the key
(another result kind, a malformed one) changes nothing, and the question stays outstanding. The
store records a response that counts in one atomic change, `input-answered`, that checks the task is
not finished or cancelling, that the key is still outstanding and that the
question has not expired on the server's clock, and then withdraws the key; asking is the change
`input-requested`, with the key, the input request, the question's private state and its expiry. Only
that first response counts. Recording an answer consumes the question and nothing more. The runner
starts the handler only through one more atomic change, `handler-started`, which the store refuses
once a cancel was requested, and which `cancel-requested` is ordered against. A `tasks/cancel`
applied before it, before or after an answer and on whichever process, cancels the task, and the
handler never runs; one applied after it is a cancellation of a running task, cooperative as above.
An answer that arrives after a cancel was requested changes nothing. Every other response (another key, a
key already answered, a late one) changes nothing, as the extension says, and every `tasks/update`
is acknowledged with an empty result (except a `tasks` 1.0 process refusing an answer to an
unanswered, unexpired question, above). The acknowledgement can come before the task leaves
`input_required`: a `tasks/get` just after it may still show the question until the runner takes
the answer. A store keeps what its questions need: the question itself (an approval form holds the validated
input) and the validated input the answering check reads. A shared store keeps them where every
process can read them, so an answer another process receives reaches the task's runner through the
store, as a `tasks/cancel` does; a host whose store may not keep a task's input does not turn this
on.

**The answer.**
- An accepted confirmation (`confirm: true`) satisfies the gate as an accepted elicitation does
  inline. An accepted approval (`approve: true`) is the approval step's elicitation answer: the
  question carries the approval step's hold (its nonce and the approval's expiry), the step spends
  the nonce as it does inline (once, unless the server allows reuse until expiry; the task's key is
  single-use either way), and the approval summary has `via: "elicitation"`. It is never
  relay evidence, which only a relay decision makes.
- For the relay, `accept` means only that the person opened the link: the server calls `resume` with
  the question's state and the task's call. `Approved` lets the run go on with relay evidence and
  `approvedContext`, as inline. `Invalid` (the relay's state expired, or does not verify) begins
  again under a new key.
- The relay's `Pending` means the person has not decided yet. Its prompt's state replaces the
  question's, whatever its URL. When the URL is the same, the task is `working` again, waiting with
  a `statusMessage` that says so, and the runner calls `resume` with the new state at its check
  interval, so the person is not asked to open the link twice. That wait is a question's wait: if
  the run budget or the token ends it, the task completes as for an unanswered question (below). A prompt with
  another URL asks again under a new key.
- A declined or cancelled answer, an accepted one whose boolean is not `true`, and the relay's
  `Declined` complete the task with the inline call's failure (`CONFIRMATION_DECLINED`, or
  `APPROVAL_REQUIRED` with `details.reason: "declined"`), not retryable, and the handler never runs.

When the last gate is satisfied, the handler runs at once.

**How long a question waits.** A question expires at the earliest of:
- the run budget's end and the starting token's `expiresAt`, for every question;
- for a form question (a confirmation or an approval), ten minutes after it was asked, the time an
  inline form answer counts for ([approvals](./approvals.md#asking-the-human-over-mcp)), and for an
  approval also the approval's own expiry.

A relay question has no deadline of its own: the relay's state expiring shows as `Invalid` when the
person answers. An accepted form answer counts for ten minutes from when its question was asked, as
inline; if a later gate is answered after an earlier answer stopped counting, the runner asks the
earlier gate again, under a new key, before the handler runs.

When a question expires, the task completes with the gate's failure: `CONFIRMATION_REQUIRED` or
`APPROVAL_REQUIRED` with `details.reason: "unanswered"`, not retryable as the
[error codes](./error-codes.md) say for both, whose suggestion says no one answered in time and to
start the task again once the person is ready. At the token's expiry it is `TASK_TOKEN_EXPIRED`
instead (above), retryable since the handler never started. The time spent waiting counts against
the run budget and the `ttlMs`, and a waiting task counts toward the store's and the process's
limits as a running one does.

**Cancelling.** A `tasks/cancel` while the task is `input_required` withdraws its question and
cancels the task; the handler never runs.

**Only the gates ask.** A handler cannot ask a person partway through its own run. That would be a
later minor version of this profile, if one is made.
