# Atomic batches

Profile: `atomic-batch`. This page belongs to the `atomic-batch` profile of the
[contract registry](./registry.md): an implementation that does not claim the profile need not
implement it. An implementation claims it when `BatchRequest.options.atomic: true` is supported
with up-front validation, sequential execution, and reverse-order undo-based rollback, and the
support signal is advertised.

Ordinary batches use partial-success semantics (`stopOnError`, `parallelism`, `timeout`). When a
group of commands only makes sense together — applying a multi-field edit or submitting a saga —
a caller may opt into `options.atomic: true`. AFD has no storage layer or distributed transaction
manager; undo-based compensation via `CommandResult.undoCommand` and `undoArgs` is the honest
command-level form of atomicity.

Every rule here is normative. **MUST**, **MUST NOT**, **SHOULD** and **MAY** are used as in
RFC 2119.

## Request and result shape

### A1. Request option and backward-compatible option parsing

- `BatchRequest.options` adds an optional boolean field `atomic` (default `false`).
- When present, `atomic` **MUST** be a JSON boolean (`true` or `false`); `null` or any non-boolean
  value **MUST** be rejected with `INVALID_BATCH_REQUEST` before any command runs.
- Ordinary batches (`options.atomic` omitted or `false`) **MUST** keep their exact existing
  behaviour, unknown-option handling (TypeScript, Rust and C++ continue to ignore unknown option
  keys such as Rust's `maxFailures`, while Python keeps `extra="forbid"`), and result shape.

### A2. Result summary fields (additive)

`BatchSummary` ([`schema/batch.json`](./schema/batch.json)) adds three optional fields:

| Field | Type | Present when |
| --- | --- | --- |
| `atomic` | `boolean` | Only when `options.atomic === true` (`true`) |
| `rolledBack` | `integer >= 0` | Only when `options.atomic === true` |
| `notRolledBack` | `string[]` | Only when `options.atomic === true` |

- On an ordinary batch (`atomic` omitted or `false`), all three fields **MUST** be omitted on the
  wire, leaving ordinary batch results unchanged.
- On an atomic batch (`options.atomic === true`):
  - When all commands succeed: `BatchResult.success` is `true`, `summary.atomic` is `true`,
    `summary.rolledBack` is `0`, and `summary.notRolledBack` is `[]`.
  - When the batch is rejected before execution (envelope error, limit error, up-front validation
    failure, a key another batch holds or has spent (A13), pre-cancellation, or immediate deadline
    expiry): `BatchResult.success` is `false`,
    `results` is `[]`, `error` carries the refusal, `summary.atomic` is `true`,
    `summary.rolledBack` is `0`, and `summary.notRolledBack` is `[]`.
  - When a command fails during execution (triggering rollback, except under A14): `BatchResult.success` is `false`,
    `confidence` is `0`, `results` holds all `N` entries (completed entries, the failing entry,
    and unstarted entries), `summary` carries `atomic: true`, `rolledBack`, and `notRolledBack`,
    and `error` describes the failure and rollback outcome (with `details` naming the failing entry
    and rollback state).

## Support signal and unsupported hosts

### A3. Host support discovery

Callers **MUST** be able to tell whether a host supports `atomic` before relying on it:

1. **Contract advertisement:** A server claiming `atomic-batch` **MUST** advertise
   `"atomic-batch": { "version": "1.0" }` in `_meta["dev.afd/contract"].profiles` on both
   `server/discover` (MCP 2026-07-28) and `initialize` (MCP 2025/2024)
   ([contract advertisement](./tool-strategies.md#contract-advertisement)).
2. **Meta-tool schema:** The `afd-batch` tool's `inputSchema.properties.options.properties`
   **MUST** declare `atomic` (`type: "boolean"`, [`meta-tools.json`](./meta-tools.json)).

### A4. Behaviour with older or unsupported hosts

- **Clients and CLIs:** Before sending `afd-batch` with `options.atomic: true`, an AFD MCP client
  or CLI **MUST** check whether the connected host advertises support (either
  `profiles["atomic-batch"]` in `_meta["dev.afd/contract"]` or `options.properties.atomic` on the
  `afd-batch` tool in `tools/list`). If neither signal is present, the client or CLI **MUST NOT**
  send `afd-batch` and **MUST** fail closed with `UNSUPPORTED_OPTION` (`retryable: false`).
- **Bare in-process executors and hosts without atomic support:** A standalone batch executor
  invoked with `options.atomic: true` that has no command validator (and therefore cannot perform
  up-front validation) **MUST** fail closed with `UNSUPPORTED_OPTION` without executing any
  command. TypeScript `@lushly-dev/afd-server/direct` registries (and bare `DirectTransport`
  registries) do not support atomic batches in this profile version: they omit `atomic` from
  `afd-batch`'s schema and refuse `options.atomic: true` with `INVALID_BATCH_REQUEST` before any
  command runs. Node TypeScript servers (`createMcpServer`, `createMcpHandler`) and Python, Rust,
  and C++ hosts support `options.atomic: true` by default.
- **Older hosts:** Older TypeScript, Rust and C++ AFD servers (before `atomic-batch` 1.0) ignored
  unknown keys in `BatchRequest.options`; sending a raw `afd-batch` request with
  `options.atomic: true` to such a host without checking A3 would run the batch as an ordinary
  non-atomic batch with no up-front validation and no rollback. Older Python servers rejected
  unknown option keys with `INVALID_BATCH_REQUEST`. Raw JSON-RPC callers **MUST** check A3 before
  sending `options.atomic: true` to a host whose version is unknown.

## Up-front validation and sequential execution

### A5. Up-front validation before execution

When `options.atomic === true`, the host **MUST** validate every entry `0..N-1` in request order
before executing any command handler:

- Caller access and visibility checks (`allow`, `apps` grant, exposure, hidden commands, active
  context, M6 authorization scopes).
- Idempotency key form (K2) and caller identification for `keyed` commands (S3).
- Input schema validation against each command's validation schema.
- Declared context fields and output budget asks.

If any entry fails up-front validation, **no command handler runs**; the batch returns
`success: false`, `results: []`, and `error` carrying the first failing entry's error (with
`details.commandId`, `details.commandIndex` and `details.command` added).

### A6. Strictly sequential execution

- With `options.atomic === true`, effective concurrency **MUST** be `1` even when
  `options.parallelism > 1` (the requested `parallelism` is still checked against envelope rules
  and `maxBatchParallelism`).
- Execution **MUST** stop immediately at the first entry `k` whose result has `success: false`,
  regardless of `options.stopOnError` (and regardless of host extensions such as `maxFailures`).
- Unstarted entries `k+1..N-1` **MUST** receive `COMMAND_SKIPPED` with `durationMs: 0` (or
  `BATCH_TIMEOUT` / `COMMAND_CANCELLED` when a deadline or cancellation stopped forward execution).

## Rollback rules

### A7. Reverse-order unwinding and stop at first failure

When forward execution stops at failing entry `k` (`k > 0`), the host unwinds completed entries
`k-1, k-2, ..., 0` in strict reverse order, unless A14 applies:

- For each completed entry `j`:
  - If the step replayed entry `j`, rollback stops there, whether or not it has an undo, unless A8
    skips it as read-only.
  - Otherwise, if `results[j].result.undoCommand` is a non-blank string, invoke that command with
    `results[j].result.undoArgs ?? {}` as an ordinary command call (A9).
  - If the undo call returns `success: true`, increment `summary.rolledBack` and continue to
    `j - 1`.
  - If the undo call fails (`success: false`), refuses, throws/panics, times out, or is cancelled,
    rollback **MUST STOP immediately**. Add `results[j].id` and the ID of every earlier completed
    entry `m < j` that is not skipped by A8 (in reverse execution order `j, j-1, ..., 0`) to
    `summary.notRolledBack`. Later undos may depend on the failed undo and **MUST NOT** run.
- An undo call is **started** once the host begins to make it, whatever its result. The host's own
  checks on the undo (approval, confirmation, scope, access) are part of making it, so an undo they
  refuse was started, and so was one that fails, times out or is cancelled at any point after they
  begin. No undo is started when rollback stops before that: at an entry with no undo or one that
  was replayed (A8), or because the deadline had passed (A10) or the caller had cancelled (A11). None
  is started under A14 either.

### A8. Entries with no undo, and replayed entries

When a completed entry `j` has no `undoCommand` (absent, empty, or blank):

- If the registry explicitly marks entry `j`'s command read-only (`mutation === false`), **skip**
  entry `j` (do not increment `rolledBack`, do not add it to `notRolledBack`) and continue
  unwinding `j - 1`.
- For any other command (`mutation: true`, `mutation` unset, or unknown to the registry), rollback
  **MUST STOP immediately**, and list `results[j].id` and every earlier completed entry not yet
  undone (excluding read-only entries with no `undoCommand`) in `summary.notRolledBack`.

When a request carries an idempotency key and the host's idempotency step replayed a completed entry
`j` (its result carries `idempotentReplay: true`,
[`idempotency.md`, S9](./idempotency.md#the-engines-step)), an earlier call applied that entry and
this batch did not. This holds whether or not the host still holds the batch's key (A13). Unless `j`
is skipped as read-only above, rollback **MUST STOP immediately** there, whether or not the entry has
an undo, and list it and every earlier completed entry not yet undone as for an entry with no undo.
The `message` of a batch whose rollback stops there **MUST** name each replayed entry it lists as in effect from an
earlier call, and **MUST NOT** ask the caller to reconcile it: another call may count on it. Removing
an effect the batch did not make is worse than leaving a listed entry in place, so an entry that the
caller's own earlier attempt applied stays too.

### A9. An undo is an ordinary call

Every undo invocation **MUST** run through the ordinary single-command execution engine with the
caller's context (`interface`, `actor`, `credentials`, `allow`, `activeContext`, `contextFields`,
middleware, approval middleware, journal, and observer hooks). An undo **MUST NEVER** bypass
approval, confirmation, OAuth scope, exposure, `allow`, or `apps` grant checks:

- Forward-step approval admissions, up-front batch approval answers, and caller `approval` tokens
  **MUST NOT** be carried onto an undo call. A gated undo command fails with `APPROVAL_REQUIRED`
  (or `APPROVAL_UNAVAILABLE`), stopping rollback per A7.
- OAuth `scopes` (both static `command.scopes` and any `ScopeResolver`) **MUST** be enforced on
  each undo call.
- On MCP surfaces with `confirmations` enabled or `confirmationMode: "host-verified"`, an undo
  command that requires confirmation (`host-verified`, any `confirmPrompt` under `require-human`,
  or an unacknowledged `confirmPrompt` under `enforce`) **MUST** be refused with
  `CONFIRMATION_REQUIRED`, stopping rollback per A7.
- A journal records forward entries and undo calls in chronological order as ordinary calls.

## Deadlines, cancellation, and idempotency keys

### A10. Deadlines (`options.timeout`)

`options.timeout` bounds the **entire** atomic batch — up-front validation, forward execution, and
rollback:

- **Expired before execution:** zero handlers run; returns `success: false`, `results: []`,
  `error.code: "BATCH_TIMEOUT"`, `summary: { total: 0, ..., atomic: true, rolledBack: 0,
  notRolledBack: [] }`.
- **Expires during forward execution:** the running entry and unstarted entries receive
  `BATCH_TIMEOUT`. The timed-out entry keeps its own `BATCH_TIMEOUT` error in `results`, and
  **may still have taken effect** (handlers are interrupted cooperatively); rollback does not undo
  it, and the batch's `reasoning` and `error` **MUST NOT** suggest that it was undone or never ran.
  Because no time remains, rollback does not start any undo handler and lists all prior completed
  entries that are not read-only-without-undo in `summary.notRolledBack` (in reverse order).
- **Expires during rollback:** each undo call runs under the remaining batch deadline with a
  deadline-linked cancellation signal. If the deadline expires before or during an undo, rollback
  stops immediately per A7 and lists that entry and every earlier non-read-only completed entry in
  `summary.notRolledBack`. A timed-out undo may still have taken effect.

### A11. Caller cancellation (`signal` / `cancellation`)

- **Pre-cancelled:** zero handlers run; returns `success: false`, `results: []`,
  `error.code: "COMMAND_CANCELLED"`, `summary: { total: 0, ..., atomic: true, rolledBack: 0,
  notRolledBack: [] }`.
- **Cancelled mid-batch:** no further forward commands and no unstarted undo commands start.
  Unstarted forward entries receive `COMMAND_CANCELLED` with `durationMs: 0`. If an in-flight
  forward entry fails with `COMMAND_CANCELLED`, it keeps its own error in `results`, **may still
  have taken effect**, is not undone by rollback, and the batch's `reasoning` and `error` **MUST
  NOT** suggest that it was undone or never ran. If cancellation arrives while an undo is in
  flight, it propagates cooperatively; if the undo completes successfully it is counted in
  `rolledBack`, otherwise rollback stops and lists it and every earlier non-read-only completed
  entry in `summary.notRolledBack`.

### A12. Idempotency keys (`dev.afd/idempotencyKey`)

- An invalid caller idempotency key fails up-front validation (K2) before any handler runs.
- Forward entry at 0-based index `i` runs under `<key>:<i>` ([`idempotency.md`, K4](./idempotency.md#the-key)).
- The undo call for completed entry at 0-based index `j` runs under engine-derived key
  `<key>:undo:<j>`, marked as engine-derived (so K2 accepts `:`, K3 delivers it to the undo
  handler, K5 scopes it to `(principal, undoCommand, "<key>:undo:<j>")`, K6 prevents nested
  inheritance, and the journal records it).
- The batch's own record (A13) is kept under `<key>:atomic`, for the command name `afd-batch`. No
  handler receives that key.
- When a request carries no key (or inherited one from an outer handler, K6), neither forward
  entries nor undo calls receive an idempotency key.

### A13. A rolled-back key is spent

When a request carries an idempotency key and any undo call was started (A7):

- The batch's `error` **MUST** set `retryable: false`, even when the entry that failed was
  retryable, and its `suggestion` **MUST** say to use a new key.
- When the entry that failed may still have taken effect (its error is `BATCH_TIMEOUT`,
  `COMMAND_CANCELLED`, `TIMEOUT`, `COMMAND_EXECUTION_ERROR`, `OUTCOME_UNKNOWN` or
  `IDEMPOTENCY_IN_PROGRESS`), the suggestion **MUST** first say to check whether it did. Under a new
  key nothing stops it from being applied twice.
- When `summary.notRolledBack` is not empty and names no replayed entry (A8), the error's `message`
  **MUST** name those entries as the ones to reconcile first.

A14 gives its own advice for the batches it stops. For any other request that carries an idempotency
key, when `summary.notRolledBack` is not empty and either no undo was started or a replayed entry is
listed (A8), the listed entries stay in place. An entry the caller undoes by hand would then be
replayed as a success under the same key, so the error **MUST** set `retryable: false`, and its
`suggestion` **MUST** say to check which entries are in effect and send only the missing ones with a
new key. When the entry that failed may still have taken effect, by the list above, the suggestion
**MUST** first say to wait for it to end.

An undo does not change the stored result of the call it undoes
([`idempotency.md`, S6](./idempotency.md#the-engines-step)), so a repeat that ran could replay an
undone entry's success without applying it. A host with the idempotency step that can identify the
caller (S3) **MUST** therefore guard the key:

- **Reserve.** After up-front validation (A5) and before any handler, it **MUST** reserve
  `<key>:atomic` for that caller under `afd-batch`, in the step's store. The reservation's lease ends
  the step's `leaseMs` after the batch's `options.timeout`, or after the reservation where the batch
  has none (S7).
- **Refuse.** While the key is held, that caller's repeat **MUST** be refused before any handler,
  an undo's included, with `results: []` (A2) and one of these errors. The same key refuses every
  atomic batch the caller sends under it, whatever its entries.

  | The earlier batch | A repeat gets |
  | --- | --- |
  | Is still running, within its lease | `IDEMPOTENCY_IN_PROGRESS` |
  | Started an undo | `IDEMPOTENCY_KEY_REUSED` with `details.reason: "rolled-back"` |
  | Has not settled its reservation, and its lease is over: the host crashed, the batch was dropped, the store failed, or the batch still runs | `OUTCOME_UNKNOWN` |

  A batch without `options.timeout` can outlive its lease. A host that allows such batches sets
  `leaseMs` to cover them, or a caller told `OUTCOME_UNKNOWN` can apply an entry again under a new
  key while the first batch still runs.

  A store that cannot reserve the key fails the batch as it fails a call (S12): nothing ran.
- **Settle.** It **MUST** release the key when every entry succeeds, so a repeat replays them, and
  when the batch failed with no undo started, a cancelled batch (A11) included, so a repeat resumes
  it (S10). When any undo was started, whatever its result, it **MUST** keep the refusal. Settling
  counts against `options.timeout` (A10): a batch whose store has not answered by then returns the
  result it reached, and its key stays unsettled until the store does. An engine whose store calls
  block (C++) waits for them. A key the store reserves only after the deadline is released too.
- **Keep.** The record **MUST** outlive every record the batch made. Twice the step's `ttlMs` from
  the reservation does, for a batch that runs for less than `ttlMs`. A host whose batches can run
  longer sets `ttlMs` to cover them.

**Whose key it is.** The key is reserved for the caller the batch's context names before any
middleware runs, with the host's defaults applied (K5). One caller's batch **MUST NOT** refuse
another's, and middleware may still name another caller, so the host checks once more. The first
time a call of the batch gets past middleware, and before its handler runs, it compares the caller
that middleware left with the one it used the key for:

- **The same caller:** the batch is that caller's. If the key was held, the batch is refused there. A
  later entry or undo that middleware runs as someone else, such as a service, changes nothing.
- **Another caller:** the key's record says nothing about this batch. The host **MUST NOT** refuse it
  for that record, and **MUST** release the key at once if this batch reserved it. The batch runs
  without a guard.

A command that middleware or a handler runs by itself is not a call of the batch. When no call of the
batch got past middleware, no handler ran and nothing says whose batch it was, so the host releases
the key at the end.

This has two limits:

- Where middleware changes the caller that the context named (its actor or its credentials), a spent
  key is not refused. The caller **MUST NOT** repeat the batch under it.
- Callers that the context names alike and that middleware leaves so are one caller here, as they are
  for each entry's own key (K5). Until a batch's first call has got past middleware, its key is held
  for the caller the context named, and stays so if the batch is dropped or the store fails before
  the key is released. A batch that does run as that caller then gets `IDEMPOTENCY_IN_PROGRESS`, or
  `OUTCOME_UNKNOWN` after the lease.

**What the guard does not cover.** The caller **MUST NOT** repeat a spent key in these cases either:

- A host without the idempotency step has no guard, so a handler that keeps its own keys can still
  replay a success that was undone.
- The entries sent as an ordinary batch under the same key run under the same derived keys (A12), so
  they still replay.

A batch that never returned a result (the host crashed, or the batch was dropped) can no longer be
resumed under its key. Its caller checks what was applied, then uses a new key.

This rule changes nothing for a request without a key, or for one that left nothing in place and
started no undo.

### A14. An entry that another call is still running

An entry's own key (A12) may be held by a call that is still running: the same entries sent as an
ordinary batch, for example, or an earlier batch that no longer holds the batch's key. The entry then
fails with `IDEMPOTENCY_IN_PROGRESS`, and the other call may count on the entries before it. So when
the request carries an idempotency key, and entry `k` fails with `IDEMPOTENCY_IN_PROGRESS` and its
command declares `idempotency: 'keyed'`:

- The host **MUST NOT** start an undo. `summary.rolledBack` is `0`, and `summary.notRolledBack` lists
  the completed entries in reverse order, without those A8 skips as read-only. Later entries receive
  the error A6 gives them. The host releases the batch's key, as for any batch that started no undo
  (A13).
- `error.code` is `IDEMPOTENCY_IN_PROGRESS`, `error.details` also carries `meta`, naming the `_meta`
  key, and the `message` **MUST** say that nothing was rolled back and name the entries still in
  effect.
- The batch is **resumable** when all of these hold:
  - the host held the batch's key, and a call of the batch showed that the key is its caller's (A13);
  - entry `k`'s own error is `retryable: true`;
  - every entry's command, also of an entry that did not start, declares `keyed`, or is marked
    read-only (`mutation === false`) and the entry has no undo. The other call may still apply a later
    entry. A `natural` entry does not qualify: run again, it could overwrite the effect of an entry
    that is only replayed.

  The error of a resumable batch **MUST** set `retryable: true` and
  `recovery: { "kind": "retry", "afterMs": 1000 }`, and its `suggestion` **MUST** say to send the same
  batch again with the same key and to leave the listed entries in place until then. The repeat
  replays them, and a rollback of it undoes none that it did not apply (A8).
- Any other batch **MUST** set `retryable: false` and `recovery: { "kind": "external" }`, and its
  `suggestion` **MUST** say to wait for the call that is running entry `k` to end, not only for the
  entry, since that call may still apply later ones, then to check which entries are in effect and
  send only the missing ones with a new key.

A command that does not declare `keyed` and returns the code itself, such as one that relays another
service's error, fails as with any other error, and the batch rolls back.

**What A8 and A14 do not cover.** An undo can still remove an effect that another call counts on:

- An entry this batch applied, which another call replayed before the batch rolled back, is undone.
- A replay that carries no `idempotentReplay` looks like an effect of the batch. That is so for a
  handler that keeps its own keys, for middleware that removes the member, and for a `natural`
  command, which runs again.
- The reverse holds too: a result to which middleware adds `idempotentReplay: true`, or that it forwards
  from another call, counts as replayed, so the rollback stops there. The step removes the member from
  a handler's own result (S9), so no handler or caller can set it.

## Conformance

[`vectors/atomic-batch.json`](./vectors/atomic-batch.json) is specification-authored and pins
option type validation, ordinary-batch compatibility, up-front validation, sequential execution,
full and partial rollback, read-only skipping vs non-read-only stopping, approval/access
enforcement on undo, idempotency key derivation, and what a repeat under the same key gets after a
full or partial rollback, a success and a failure with no undo (A13), a rollback that reaches a
replayed entry (A8) and an entry that another call is still running (A14) across TypeScript, Python,
Rust and C++. Each of its `sequences` runs its calls in order on one host that has the idempotency
step.
The rest of A13 (running and unsettled batches, a failing store, the record's lifetime and which
caller is refused), and the cases of A14 that depend on the caller, a `natural` entry or how the other
call ends, are covered by each language's own tests.
Deadlines (`A10`), caller cancellation (`A11`), and host-support pre-flight checks (`A3`, `A4`)
are covered by each language's dedicated timing, cancellation, and transport test suites.

## Implementation status

<!-- generated:capabilities:spec.atomic-batch.status:start -->
| Capability | TypeScript | Python | Rust | C++ |
| --- | --- | --- | --- | --- |
| Atomic batches (A1 to A14) and [`vectors/atomic-batch.json`](./vectors/atomic-batch.json) | Yes: `options.atomic: true`, up-front validation, reverse-order rollback, `atomic-batch` 1.0 advertisement, client/CLI `--atomic` support check on Node servers (`createMcpServer`/`createMcpHandler`); `/direct` hosts omit `atomic` and refuse `options.atomic: true` with `INVALID_BATCH_REQUEST` (#276) | Yes: `options.atomic: true`, up-front validation, reverse-order rollback, `atomic-batch` 1.0 advertisement, client/CLI `--atomic` support check (#276) | Yes: `BatchOptions::with_atomic(true)`, up-front validation, reverse-order rollback, `atomic-batch` 1.0 advertisement (#276) | Yes: `BatchOptions::atomic`, up-front validation, reverse-order rollback, `atomic-batch` 1.0 advertisement (#276) |
<!-- generated:capabilities:spec.atomic-batch.status:end -->
