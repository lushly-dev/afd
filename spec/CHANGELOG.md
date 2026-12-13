# AFD contract changelog

The AFD contract is what every implementation must agree on so that an agent sees the same results
from TypeScript, Python, Rust and C++. Its version is in [`VERSION`](./VERSION). The contract
version is separate from each implementation's own package version.

## Scope

The contract is a core and optional, versioned profiles. The [registry](./registry.md) lists what
each owns (pages, vectors, fixtures, conformance cases, error codes and capabilities), and
[`registry.json`](./registry.json) is its machine-readable copy. [`VERSION`](./VERSION) is the
core's version; each profile's version is in the registry. Core 1.0 is declared by
[#1926](https://github.com/lushly-dev/afd/issues/1926), on the owner's decision of 2026-11-21
([AR2](../docs/features/complete/architecture-review/decisions.md)). It covers the core below, not
the profiles, each of which is at its own 1.0.

- **The core:** result and errors, dispatch, validation, batch and pipeline, exposure and the
  meta-tools, with the core's golden wire fixtures in [`wire/`](./wire/README.md), JSON Schemas in
  [`schema/`](./schema/README.md), behavior vectors in [`vectors/`](./vectors/README.md) and todo
  conformance cases (`packages/examples/todo/spec`, run by `conformance.yml`). The registry lists
  each profile's own fixtures, schemas, vectors and cases (the stream schema and chunks, the journal
  fixture, the approval, confirmation and task cases among them).
- **The profiles:** `authorization`, `tasks`, `output-budgets`, `approvals`, `app-calls`,
  `resources-and-skills`, `plugin-manifest`, `contexts`, `streaming`, `confirmations`, `journal`,
  `idempotency`, `http`, `server-card` and `resource-subscriptions`.

The bounded TypeScript/Python protocol acceptance inventory is recorded in
[`protocol-conformance.md`](./protocol-conformance.md); it does not claim full MCP certification.

## Version format

`MAJOR.MINOR`.

- **Minor:** an additive change that breaks nothing. Examples: a new optional field, a new error
  code, or a new vector for existing behavior.
- **Major:** an existing fixture or vector changes, or a wire field is removed or renamed.

A value that states the contract version itself, such as `coreVersion` in
[`vectors/contract-advertisement.json`](./vectors/contract-advertisement.json), changes with
`VERSION`; that change alone is neither minor nor major.

## Where the version appears

| Implementation | Constant |
|---|---|
| TypeScript | `AFD_CONTRACT_VERSION` from `@lushly-dev/afd-core` |
| Python | `afd.CONTRACT_VERSION` |
| Rust | `afd::CONTRACT_VERSION` |
| C++ | `afd::contract_version` (`afd/version.hpp`) |

The `afd-help` bootstrap command returns it as `contractVersion` in all four languages, and every
MCP server advertises it as `version` in `_meta["dev.afd/contract"]`
([`tool-strategies.md`](./tool-strategies.md#contract-advertisement)). The Contract column of the
root `README.md` and the Contract row of `docs/language-parity.md` show it as well.

## Changing the version

In the same pull request:

1. Fold any entries still pending for the version in force (`pnpm version-track spec`), so they
   stay under its heading. Then change `VERSION` and record the change as a fragment (see
   "Recording a change").
2. Update the four constants.
3. Update the Contract column in `README.md` and the Contract row in `docs/language-parity.md`
   (`node scripts/check-versions.mjs --write` rewrites both).
4. Regenerate what reads `VERSION`: the core's row in the registry table of
   `docs/language-parity.md` (`node scripts/check-spec-registry.mjs --write`) and Loam's
   `facts.ts` (`pnpm -F @lushly-dev/loam-manifest schema:build`).
5. Update the values that carry the version by hand: `coreVersion` and the cases of
   [`vectors/contract-advertisement.json`](./vectors/contract-advertisement.json), the two
   handshake cases in [`protocol-conformance.json`](./protocol-conformance.json), the example
   in [`tool-strategies.md`](./tool-strategies.md#contract-advertisement), the example in the
   `afd_contract` refusal's suggestion in [`plugin-manifest.json`](./vectors/plugin-manifest.json),
   `site/llms.txt`, the version named in `.claude/skills/cut-release/SKILL.md` and in
   `docs/operations/platform-releases.md`.

`node scripts/check-versions.mjs`, which `pnpm check` runs, fails until steps 2 and 3 agree.
`alfred parity` reports a constant that differs from `VERSION`.

## Recording a change

A change to the contract is recorded as one file in [`.changeset/`](../.changeset/README.md): a
fragment that names `afd-spec` with `patch` and holds the entry as prose paragraphs. Nothing is
added to this file by hand. `pnpm version-track spec` folds the pending fragments in, above the
earlier entries, under the heading of the contract version in force, and adds that heading when
`VERSION` has changed. The `patch` only counts folds in the private `package.json` beside this file: it is
not the contract version, which changes only as "Changing the version" says.

`pnpm check:tracks` compares this file with a digest that `package.json` pins, so a hand edit
fails. To correct an entry already folded, edit it and run `node scripts/release-track.mjs pin spec`
in the same pull request.

## 1.0-rc

[`tool-strategies.md`](./tool-strategies.md), "Options and defaults": the default strategy is now `individual` in every language ([#2632](https://github.com/lushly-dev/afd/issues/2632), decided 2026-11-29), with a new "Choosing a strategy" section: `grouped` is an explicit opt-in whose list is unchanged, and `lazy` is the bounded list for clients without tool search. "Routing" step 2: a grouped tool name now routes under every strategy when no exposed command has the name (under `grouped` it is still checked first), so a call written for a grouped server works whichever list is served. Hidden commands count for neither the name nor the group. No call that worked before fails, except one to a name that is both an exposed command's and a group's, on a server that relied on the grouped default, which now runs that command; and no list, vector or fixture changes; the todo conformance case `tool_list_grouped` now runs against backends that opt into `grouped`. The version stays `1.0-rc`.

[`tool-strategies.md`](./tool-strategies.md), "Routing": `AMBIGUOUS_ACTION` is returned in every language when a grouped action matches more than one command; the page said only TypeScript and Rust, but Python and C++ already return it. Wording only.

Align Python, Rust and C++ with TypeScript's tri-state `mutation` metadata (`true`, `false`, or unset) so `mutation: false` advertises `readOnlyHint: true` on MCP tools across all four languages, update `spec/command-metadata.md` and `spec/capabilities/{python,rust,cpp}.json`, and verify both `readOnlyHint` and the typed `error` member in every tool's `outputSchema` in the shared MCP conformance suite (#1741).

`spec/scenarios.md` now specifies a step's `meta`, the `_meta` values its call carries, and `expect.metadata`, assertions on the result's `metadata`, so a job can send a keyed call twice and check the replay (#3198). An MCP executor sends `meta` as the request's `_meta`. An in-process executor gives it to the handler and delivers `dev.afd/idempotencyKey` as the context's key. A follow-up that repeats the refused call unchanged sends it again. A transport that cannot send `_meta` refuses the step. TypeScript implements these rules; Python follows in #3398.

Servers advertise the core contract version and their active profiles in `_meta["dev.afd/contract"]` on both `server/discover` (MCP 2026-07-28) and `initialize` (MCP 2025), pinned by `spec/tool-strategies.md`, `spec/vectors/contract-advertisement.json`, and two handshake cases in `spec/protocol-conformance.json` (#1927).

The `http` and `streaming` profiles are now specified in full with shared vectors in `spec/http.md`, `spec/http.json`, `spec/streaming.md`, and `spec/vectors/streaming.json` (#2905).

`spec/recovery.md` and the shared vectors (`dispatch.json`, `validation.json`, `output-budgets.json`, and `idempotency.json`) specify structured `error.recovery` on the remaining engine errors (`VALIDATION_ERROR`, `OUTPUT_BUDGET_EXCEEDED`, `TIMEOUT`, `BATCH_TIMEOUT`, `PIPELINE_TIMEOUT`, `STREAM_TIMEOUT`, `STREAM_ERROR`, `STREAM_ENDED_UNEXPECTEDLY`, `INSUFFICIENT_SCOPE`, `UNAUTHORIZED`, and `TASK_TOKEN_EXPIRED`) and explicitly mark `INVALID_BATCH_REQUEST` as carrying none (#2612). Python's `on_command` / `on_error` hook gap has been cleared from `spec/vectors/dispatch.json` (#2788).

`spec/scenarios.md` and `spec/scenarios.json` specify the scenario evaluator's partial list matchers (`containsMatch`, `containsAll`, `notContainsMatch`, `every`, `minLength`, `maxLength`), Unicode code-point string lengths, unified array path lookup, and step-level `actor` and `scope` overrides (#2096).

Host-verified confirmation (`spec/command-metadata.md`, "The pending list"): a `HumanRelay` may answer an optional `pendingList(call)` for a client that does not declare URL-mode elicitation. The relay names a pending decision and the person's list of pending decisions, and the call fails with `CONFIRMATION_REQUIRED`, `retryable: true` and `details.reason: "pending-list"`. Once the person approves, the same call sent again runs once, with the same relay evidence as a resumed approval. A relay that does not answer keeps today's refusal. The catalog (`spec/error-codes.md` and `vectors/error-codes.json`) now lists `CONFIRMATION_REQUIRED` as retryable "varies", and `vectors/human-relay.json` pins the refusal and the addresses that are an internal error instead. Additive, so the version stays.

`APPROVAL_UNAVAILABLE` gains the TypeScript-only reason `no-webcrypto`: the approval step needs WebCrypto to sign or check a token and the platform has none, as on a browser page on an insecure origin. The operator serves the app over HTTPS or from `localhost`.

MCP authorization (`spec/authorization.md`, M6, "Hidden commands"): a server may decide `visible` and `known` for every command when a request first needs them instead of as it arrives, still once per request and at the latest before the request is answered or a task it creates starts; a request that needs neither, such as `/health`, may never ask the resolver. Eager servers still conform, so the version stays.

Declared context fields (`spec/context-fields.md`): a schema callback that throws, or a validator that raises an exception other than a validation error, fails the call with `VALIDATION_ERROR` like any invalid value. The exception's text reaches the caller only in dev mode, and the exception goes to the server's error hook either way.

The engine gives every dispatch a `dispatchId` on the command context ([`spec/dispatch.md`](https://github.com/lushly-dev/afd/blob/main/spec/dispatch.md), "The dispatch id", I1 to I4): 128 random bits as 22 base64url characters, made by the engine and never taken from the caller, one for each call, batch item, pipeline step and command a handler runs, and unchanged when a middleware runs the inner links again (a retry). It is not stamped on the result, not written to a journal entry and not named in the context digest's `keys`, so results, journals and digests are unchanged. `dispatchId` is a reserved context name ([`spec/context-fields.md`](https://github.com/lushly-dev/afd/blob/main/spec/context-fields.md)): once a language implements the id, a host that declared a context field of that name must rename it, and a context value a host set under it is replaced.

The approval step builds an approval summary when it admits a held call ([`spec/command-metadata.md`](https://github.com/lushly-dev/afd/blob/main/spec/command-metadata.md), "The approval summary"): `via`, the command, the input digest, an `approvalId` derived from the evidence's single-use key, and the issue time and expiry the evidence carries. The middleware's `onApprovalAccepted` option is given the summary and the call's `dispatchId` before the handler runs, and a hook that refuses (a throw, a rejection, an `Err`, an error return) stops the handler. A held call's request carries the `approvalId` its token will have. The summary holds no token, nonce, decision id or credential.

No implementation has either yet. A new vector file, [`spec/vectors/journal-seams.json`](https://github.com/lushly-dev/afd/blob/main/spec/vectors/journal-seams.json), pins both and lists all four languages in its `gaps`; each language loads it and skips every case under its tracking issue.

Behaviour change: none for any implementation. `spec/vectors/approval-tokens.json` is regenerated with two added members on each binding (`inputDigest`, `approvalId`) and a new `approvalIds` section; no existing value changes, and no language checks the new members until it implements the summary.

The errors AFD's engines emit carry a `recovery` ([`spec/recovery.md`](https://github.com/lushly-dev/afd/blob/main/spec/recovery.md), "Engine errors"). An unknown command calls `afd-discover` or `afd-help`, and a command outside the active context calls `afd-context-list`, each only when the caller can call it; the suggestion names the same command under the same test. A command not exposed or not granted, a confirmation, an approval a person must give and a missing approval step are `external`. A declined confirmation or approval is `stop`. A rate limit is `retry`, with `afterMs` when the window's end is known. `CONTEXT_NOT_FOUND` calls `afd-context-list`, and `CONTEXT_DEPTH_EXCEEDED` calls `afd-context-exit` and retries. A call the caller must reshape (an up-front approval split, a gated step to call on its own, input that is not canonical JSON) carries none. The default server instructions now read "follow error.suggestion to recover. When error.recovery is present, it is the same step in a form a program can follow." `vectors/dispatch.json`, `tool-strategies.json` and `app-calls.json` pin the recoveries; `dispatch.json`'s registry surface registers the context commands as plain commands.

Each entry in `spec/vectors/error-codes.json` now also carries `group`, the heading it is listed under, and `summary`, a short description of the code. `code`, `retryable` and `profile` are unchanged, and a reader that ignores unknown fields reads the file as before. `scripts/generate-error-codes.mjs` writes the four implementations' error-code constants and catalogs from the file, so a new code's constant and catalog entry are written in one place; its table row in `spec/error-codes.md` and its owner in `spec/registry.json` are still added by hand.

TypeScript (#2722) and Python (#2723) now implement `HumanRelay`'s pending-list fallback, enforce the stricter ASCII DNS / bracketed IPv6 host, 1–65535 port, and `[A-Za-z0-9_-]{1,128}` decision-id guarantees in URL mode too, and execute `spec/vectors/human-relay.json` directly (`typescript` and `python` removed from `gaps`).

Idempotency keys: Python implements `spec/idempotency.md` ([#2955](https://github.com/lushly-dev/afd/issues/2955)), the last of the four languages, so `vectors/idempotency.json` lists no `gaps`. The pages that named a language's gap (`idempotency.md`, `dispatch.md`, `error-codes.md`, `recovery.md`, `journal.md`, `command-metadata.md`, `context-fields.md` and `vectors/README.md`) now state the behaviour for every language, and the `meta` argument's description in `meta-tools.json` names `dev.afd/idempotencyKey`.

Idempotency keys: TypeScript implements `spec/idempotency.md` and leaves the `gaps` of `vectors/idempotency.json`. `IDEMPOTENCY_KEY_REUSED`, `IDEMPOTENCY_IN_PROGRESS` and `OUTCOME_UNKNOWN` join the shared catalog in a new `idempotency` profile (53 codes), the engine table of `recovery.md` gains their rows and `TIMEOUT`'s `retry`, and `dispatch.md` places the key between stages 4 and 5, so a malformed key comes ahead of `CONFIRMATION_REQUIRED`. S8 now says a reservation still live is also new after `ttlMs`. The `meta` argument's description in `meta-tools.json` gains `dev.afd/idempotencyKey` once every language accepts it.

The idempotency store's contract (`spec/idempotency.md`, S12) names the answer to a store that cannot reserve a key: the call fails before its handler with `INTERNAL_ERROR`, `retryable: true`, `recovery: { "kind": "retry", "afterMs": 1000 }` and `details.meta`, and the suggestion says that nothing ran and the key is not held, so the call may be repeated with the same key. A store that reports the key held without its record gets `OUTCOME_UNKNOWN`. `spec/error-codes.md`'s `INTERNAL_ERROR` row names it, and `vectors/idempotency.json` pins it with a new `reserveFails` call flag. No new code, so the version stays.

`spec/journal.md` explicitly records as an accepted Python exception that a secret call handed back from a bare thread with no context variables to its parent's own loop (`loop.run_in_executor` followed by `asyncio.run_coroutine_threadsafe`) cannot be told apart from a concurrent sibling on that loop ([#3171](https://github.com/lushly-dev/afd/issues/3171)); callers that hop to a thread and hand a nested call back must carry context variables with `asyncio.to_thread` or `contextvars.copy_context().run` to keep the parent's ancestry.

Journal: `journal.md` states that a secret call started where an implementation cannot tell whose dispatch it runs in (Python, on a thread without context variables) counts as nested in every call running on the context ([#3096](https://github.com/lushly-dev/afd/issues/3096)), and that a recorder in another engine that serves a call by running it again in its own chain keeps its tape whole when that engine says it continues the call ([#3095](https://github.com/lushly-dev/afd/issues/3095)).

[`spec/journal.md`](https://github.com/lushly-dev/afd/blob/main/spec/journal.md) now states, per language, what the journal holds for a call whose caller was given a deadline failure (`TIMEOUT`, `BATCH_TIMEOUT` or `PIPELINE_TIMEOUT`), in a new section, "Calls that end at a deadline": TypeScript writes an entry when the handler later settles, holding the handler's result; Python writes none unless the handler catches the cancellation and returns; Rust writes none, since the call's future is dropped; C++ keeps waiting and writes an entry with the handler's result before the caller gets the deadline failure. A batch item or pipeline step that never started has no entry in any language. It also states the cases that are not a plain deadline: TypeScript's and C++'s `COMMAND_CANCELLED` for a deadline that passed before the handler started (recorded only with `recordFailures`), Python's `COMMAND_EXECUTION_ERROR` for a handler that raises on the cancellation, Python's `COMMAND_CANCELLED` when its inner task ended cancelled (no entry), Python's and Rust's `DirectClient` recording a handler that blocked past the client's deadline, where the entry's `timestamp` and `durationMs` are measured from, and that the recorder's own `append` counts against the deadline in TypeScript, Python and C++, and in Rust against every deadline but a command's own. Streams are not covered. [`spec/execution-controls.md`](https://github.com/lushly-dev/afd/blob/main/spec/execution-controls.md) links to it.

Behaviour change: none. Each language has a test that pins the stated behaviour with a barrier the test controls. The differences between languages are listed for the held abandoned-call work (journal seams S4, #2725), not closed here.

The journal (`spec/journal.md`): the clock and random source a call reads are its own. Recording a call, or keeping a secret call off tape, never changes what a concurrent call on the same context object reads, so a secret call's values reach no sibling's tape. Where an implementation cannot tell whose read a value is, the read takes neither call's sources and every recording running on the context is marked `truncated`.

Journal: `journal.md` states that the engine keeps every call to a `secret` command off its recording parents' tapes itself, with or without a recorder in its own chain ([#2891](https://github.com/lushly-dev/afd/issues/2891)), and that a parent's tape refuses a read from a secret call nested below it through any source, except a read the runtime cannot attribute (a Python thread without context variables, or TypeScript where `AsyncLocalStorage` is missing or a callback loses its store); that a recorder of the same secret call keeps its tape whole when another recorder in its chain keeps the call off tape; and that a read in a recorded parent's dispatch while a secret call runs inside it reaches no tape and marks that recording `truncated`.

A journal recorder that a handler runs itself, on its own context, cannot read the running command's `secret` declaration and records no call without `redact`. A secret call left unrecorded inside a recorded call marks the tape of every recording layer around it `truncated`.

The journal's context digest states its canonical JSON exactly (`spec/journal.md`, "Context digest", [#3140](https://github.com/lushly-dev/afd/issues/3140)): object keys at every depth and the names in `keys` are sorted as JavaScript sorts strings, by UTF-16 code units, so a name with a character beyond U+FFFF sorts before one with a character from U+E000 to U+FFFF, and numbers are written as `JSON.stringify` writes them. `vectors/journal-seams.json` gains a `contextDigest` section that pins both with spec-computed hashes. Approval tokens carry whole epoch milliseconds (`spec/approvals.md`, [#3054](https://github.com/lushly-dev/afd/issues/3054)): the middleware issues `iat` as its clock reading rounded down, refuses a TTL that is not a positive whole number when it is created, and treats a token whose `iat` or `exp` is not a whole number within ±(2^53 − 1) as `malformed`, so the approval summary's `issuedAt` and `expiresAt` are the same in every language. `vectors/approval-tokens.json` gains four `verify` cases.

Behaviour change: in all four languages an approval token whose `iat` or `exp` is not a whole number within ±(2^53 − 1) is now `malformed` (`approval-tokens.json` gains `verify` cases for a fractional expiry, a fractional issue time, expiries beyond the safe range and times spelled with a zero fraction), and the journal's context digest is the same text everywhere (`journal-seams.json`'s `contextDigest`).

MCP authorization M9: Python implements the CLI OAuth 2.1 client (`spec/authorization.md`, M9, [#2491](https://github.com/lushly-dev/afd/issues/2491)) and loads all seven sections of `spec/authorization-client.json`, completing the `authorization` 1.0 profile across TypeScript, Python, and Rust.

`INVALID_COMMAND_RESULT` ([`spec/error-codes.md`](https://github.com/lushly-dev/afd/blob/main/spec/error-codes.md), "Other codes a result can carry") now covers every path in Python: a handler or middleware that returns something other than a `CommandResult` gets it on a single call, a batch item, a pipeline step and a stream, in the MCP server, the command registry and `DirectClient` alike, and a dict with a boolean `success` is parsed as a result instead. It stays Python-only; TypeScript does not check this at runtime.

`CommandError` gains an optional `recovery` ([`spec/recovery.md`](https://github.com/lushly-dev/afd/blob/main/spec/recovery.md)): the step a failed command's `suggestion` describes, in a form a program can follow and a test can check. Its `kind` is `call` (a `command` to call next, with optional `input`, `needs` and `thenRetry`), `fix-input` (the failed call's input with `input`'s members replaced and `needs` chosen; at least one of the two set), `retry` (with optional `afterMs`; the error must set `retryable: true`), `external` or `stop` (never `retryable: true`). Producers name only a command the caller can see and call, never put an acknowledgement, approval or credential in `input` (the schema refuses `confirm` there), and never copy untrusted text into a recovery. Consumers read a recovery that does not match `$defs/recovery` as none and keep the rest of the error; a follower passes the same checks as for any call, follows only the error's own recovery, and bounds waits and chains. `spec/schema/error.json` enforces the field rules; `spec/vectors/recovery.json` holds valid, normalized and invalid errors, each invalid one with the error a reader must produce; `spec/wire/result-failure.json` and `batch-result.json` carry a recovery.

The retry middleware does not repeat a command that declares `mutation: true` unless the host passes the explicit option (`retryMutations: true` or the language's spelling), since a `TIMEOUT` or `TRANSIENT_ERROR` a handler returned does not prove the change was not applied. It reads the declaration from the command the engine runs, never from its name, and counts a call whose declaration it cannot read as a mutation (`spec/execution-controls.md`, "The retry middleware and mutations"). `vectors/execution-controls.json` gains three `retryMutation` cases: a read, a mutation, and a mutation with the option.

Command metadata gains `secret` (boolean, default `false`): the command takes or returns a secret, such as a password argument or an issued token. A journal recorder never records a call to such a command unless the host also gives the recorder `redact`, which must remove the secret; a `filter` alone never admits it. The recorder reads the declaration from the command the engine runs, not from its name, and tells `redact` the answer; a recorder that cannot read it records no call without `redact`. A secret call left unrecorded inside a recorded call stays off the parent's tape, which is marked `truncated`. The default filter still skips `auth-*` names as well.

The Skills section of `spec/mcp-resources.md` notes that a host may load less than the extension's limits: Claude Code shows up to 100 skills a server and, for the skills it scans, loads up to 100 KB a text file and 400 KB a skill. `afd validate --surface` warns about a catalog past those limits without refusing it.

The contract is now a core and 13 optional, versioned profiles, listed in [`registry.md`](./registry.md) and its machine-readable copy [`registry.json`](./registry.json) (#1925; decisions AR1 and AR4 of the architecture review). The core is result and errors, dispatch, validation, batch and pipeline, exposure and the meta-tools. The profiles are `authorization`, `tasks`, `output-budgets`, `approvals`, `app-calls`, `resources-and-skills`, `plugin-manifest`, `contexts`, `streaming`, `confirmations`, `journal`, `idempotency` and `http`, each at version `1.0`. Every file under `spec/` that states the contract, every shared error code and every capability ID has one owner (the files that describe the contract, such as the READMEs, `VERSION` and this changelog, are listed outside it), and `scripts/check-spec-registry.mjs` checks it in `pnpm check`. Owning a rule is kept apart from requiring it: every implementation still defines all 53 error-code constants and still refuses a command with a declared approval policy that no approval step admitted (`APPROVAL_UNAVAILABLE`, dispatch rule 9), with or without the `approvals` profile. The error codes keep the `profile` values `vectors/error-codes.json` already carried.

Pages split so each has one owner: confirmations, approvals, tasks and app-to-app calls move out of [`command-metadata.md`](./command-metadata.md) into [`confirmations.md`](./confirmations.md), [`approvals.md`](./approvals.md), [`tasks.md`](./tasks.md) and [`app-calls.md`](./app-calls.md), and the command's `scopes` field into [`authorization.md`](./authorization.md). Extra tool `_meta` (T1 to T3) and advertised schemas (V1, V2) move out of [`mcp-resources.md`](./mcp-resources.md) into the core page [`mcp-tools.md`](./mcp-tools.md). Contexts in the tool strategies, with hybrid rule H4, move into [`contexts.md`](./contexts.md). New pages [`streaming.md`](./streaming.md) and [`http.md`](./http.md) gather what the contract already said about those profiles. Every rule keeps its text and its number; no vector, fixture, wire field or error code changes, so the version stays.

Specified M9 (the OAuth 2.1 CLI client) in `spec/authorization.md` and added language-neutral client conformance cases in `spec/authorization-client.json`, covering RFC 9728 and RFC 8414/OIDC discovery, Client ID Metadata Documents and pre-registration, PKCE S256 with a loopback redirect and RFC 9207 issuer checks, separate owner-only token storage with expiry refresh, and URL/header credential redaction (#912).

`spec/error-codes.md` lists Python (`call()`, `afd batch`) alongside TypeScript for `OUTCOME_UNKNOWN`, lists Python on `HTTP_<status>` and `MISSING_CLIENT_CAPABILITY`, and documents `TRANSPORT_ERROR`'s varying retryability now that Python's `McpClient.call()` fails closed on unknown write outcomes ([#2319](https://github.com/lushly-dev/afd/issues/2319)).

`spec/error-codes.md`'s `OUTCOME_UNKNOWN` row notes that a server may send the code for a command it stopped waiting for that may still run, as Umbel does for a compiled-plugin call past its deadline, and lists Umbel among its sources.

Idempotency keys: S3 in `idempotency.md` states when a stdio call is scoped to its connection ([#3062](https://github.com/lushly-dev/afd/issues/3062)): the step decides it after middleware, and a call has no identity of its own when it carries no credentials and its actor is absent, the server's default, or an `agent` with no `id` or `onBehalfOf`. It also states the case of an MCP request on such a lane that saw no connection start (Python's SDK in-process client), which is refused with `UNAUTHORIZED` before confirmation, and that a direct in-process caller binds M8 as usual.

Tasks (`spec/tasks.md`, new section "Asking a person in a task"): a pending 1.1 of the `tasks` profile lets a gated command run as an MCP task and ask its person in the task ([#2507](https://github.com/lushly-dev/afd/issues/2507), decided 2026-11-26, revisiting the 2026-11-07 rule that no task asks a person). A command with `confirmPrompt`, an approval policy or `confirmationMode` may be a task on a server that implements it; one that does not still refuses it at registration, as 1.0 does (`command-metadata.md` says so). Each gate asks where it asks inline: the confirmation and the host relay before the executor, and the approval from the approval step when the run reaches it, after the middleware before it (so an authorization middleware's refusal comes first, and the step's refusals end the task). Each question (the `confirm` form, the `approve` form or the relay's URL-mode elicitation) is `input_required`, one at a time, under a key of 128 random bits used once; every refusal an inline call meets before asking still answers the call inline, and a pending list's `Approved` creates the task with its evidence. Which gates ask in the task, and which refuse inline, is set out gate by gate. Only the task's owner answers through `tasks/update`, and while a question is outstanding a poll that would show it and an update that answers it must also pass the command's scopes or the resolver's `resolve` on the stored input with the caller's credentials (`INSUFFICIENT_SCOPE` otherwise), so a narrowed token is shown no approval form; a poll whose request lacks the question's elicitation mode gets `-32021`, and the question waits for one that has it. A resolver's `Defer` counts as a failure there, and a stale poll just after an answer is checked the same way. The handler starts only through an atomic `handler-started` store change that a requested cancel blocks, so a cancel before it, on any process, wins over any answer. The creating call's credentials pass the command's scopes or `resolve` on the validated input before any gate is worked out, and every such check reads the store's copy of the input, so each process decides on the same value. The inline gates' first refusals (an input the confirmation cannot bind, an inline decline) still come first, a relay answer carried on the creating call is resumed rather than begun again, in the inline order and under that request's capabilities, and without URL mode the relay's own refusal still answers inline. A response that is not an answer to the question asked leaves it outstanding. The approval step asks only about the task's snapshot of the input: when a middleware before it changed the input, the task ends with `APPROVAL_UNAVAILABLE`, `details.reason: "input-changed"`, which `error-codes.md` lists. An approval token in a task's result reaches only a reader the approver predicate marks as an approver on that read, a stored approval refusal (its summary is built from the input) is shown only to a reader who passes the input-specific check, and an inline approval answer on the creating call is carried into the run for the step. `tool-strategies.md`'s advertisement table says a server with the option on before 1.1 does not advertise `tasks`. The store records the first response under the outstanding key atomically, once. An accepted approval is the approval step's elicitation answer (`via: "elicitation"`, its hold's nonce spent once), never relay evidence. A form question waits ten minutes, the inline window, and every question ends with the run budget and the starting token; no answer ends the task with `CONFIRMATION_REQUIRED` or `APPROVAL_REQUIRED`, `details.reason: "unanswered"`, not retryable (`error-codes.md` lists the reason), or `TASK_TOKEN_EXPIRED`. `confirmations.md` and `approvals.md` point to it. The relay's `begin` runs once the task exists, and a relay `Pending` with the same URL waits without asking again. Until the registry moves to 1.1, an implementation offers this only behind a host option, off by default, and a server with it on leaves `tasks` out of its contract advertisement. No implementation changes yet: the registry keeps `tasks` at 1.0 until TypeScript, Python and Rust implement it.

Clarify MCP task TTL semantics in `spec/command-metadata.md`: separate the execution run budget (default 1 hour, completing with `TIMEOUT` if still working when it elapses) from post-completion retention (default 1 hour after reaching a terminal state), advertising `runBudget + retention` at creation and tightening `ttlMs` to `(finishedAt - createdAt) + retention` on completion while preserving token-expiry grace caps.

Tasks (`spec/tasks.md`, the `tasks` profile): the token that starts a task bounds its run, not its result (#2506). A finished task, its `TASK_TOKEN_EXPIRED` failure included, is kept for its retention after the starting token expires, and its owner reads it with any later token that binds to the same principal until the task's own `ttlMs` ends. The owner check says the owner is a principal, not a token: the principal binding (authorization M8) holds no token and no expiry, so a refreshed token for the same actor, issuer, subject and client is the owner, and another client of the same person is not. Ending a task's `ttlMs` at the starting token's expiry, which a host could already choose (TypeScript `tokenExpiryGraceMs`, Python `token_expiry_grace_ms`, Rust `TaskOptions::with_ttl_capped_at_token_expiry`), is now described as a narrowing of that rule, with what it costs a client that polls after its token expired. No implementation changes: without the option each already behaves this way. Clarifying, so the `tasks` profile stays at 1.0 and the core `VERSION` stays.

Tasks (`spec/tasks.md`, the `tasks` profile): a `TaskStore` may define `get_for(id, owner, caller)`, which the server calls for `tasks/get`, `tasks/update` and `tasks/cancel` with the context of the caller's request, so a host's store can refuse a caller by a check of its own (such as whether it may still read the task's space), answered as an unknown task (#3011). Optional, with `get` as its default, and every check the server already ran still runs, so the `tasks` profile stays at 1.0 and the core `VERSION` stays.

`spec/tasks.md`: a task's input is validated before the task is recorded, and an input the schema refuses is answered inline; the store sees the validated input and may refuse a call as a task with an error of its own, answered inline (#3011).

A step of an `afd-batch` or `afd-pipe` approved up front is validated, when it runs, on the input it is about to run as well as on the input as sent, and the schema must read that input back to the same canonical JSON (`command-metadata.md`, "One approval up front for `afd-batch` and `afd-pipe`"). A retry whose gated step had no kept input, whose input no longer has the binding of any approval it carries, and that is too long to keep with a new question is refused with `APPROVAL_REQUIRED` and `details.reason: "input-not-kept"` instead of being asked about again without end; an approval that only expired is still asked about again.

[`command-metadata.md`](./command-metadata.md), "Implementation status": record the Python MCP
Tasks implementation (`TaskSupport`, `TaskStore`, `InMemoryTaskStore`, `TaskOptions`, `tasks/*`,
`McpClient` task polling, and the shared todo `--suite tasks --mode modern` acceptance suite
passing across TypeScript, Rust and Python; #1972). Additive status update, so the version stays.

[`command-metadata.md`](./command-metadata.md), "Implementation status", and
[`error-codes.md`](./error-codes.md), "MCP client": record the TypeScript MCP Tasks implementation
(`TaskSupport`, `TaskStore`, `tasks/*`, client polling, and the shared todo `--suite tasks`
acceptance suite across TypeScript and Rust) and add `MISSING_CLIENT_CAPABILITY` (`-32021`,
non-retryable) for servers requiring an undeclared client capability such as
`io.modelcontextprotocol/tasks`. Additive, so the version stays.

[`mcp-resources.md`](./mcp-resources.md), "Implementation status", and
[`vectors/mcp-resources.json`](./vectors/mcp-resources.json), `catalogFailures`: record that TypeScript's
`SkillCatalog` enforces the S2 RFC 3986 §6.2.2 manifest boundary alongside Rust (`rmcp`), and add
the `%2e%2e/x.md`, `refs/%2E`, and `%41.md` beside `A.md` cases to `catalogFailures` (#1984).

[`journal.md`](./journal.md), "Replay", and [`error-codes.md`](./error-codes.md), "Middleware and
telemetry": document `JOURNAL_RESULT_UNSERIALIZABLE` for TypeScript journal entries whose live
result could not be serialized to JSON and how `replayJournal` reports them (#865). Additive, so
the version stays.

[`command-metadata.md`](./command-metadata.md), "Approvals": the support table marks Rust's
`CommandRegistry::execute` as holding a declared approval policy without the approval middleware,
so all four languages now enforce `APPROVAL_UNAVAILABLE`
([#1886](https://github.com/lushly-dev/afd/issues/1886)). Additive, so the version stays.

[`validation.md`](./validation.md) states that a boolean schema may appear wherever a schema may ([#2047](https://github.com/lushly-dev/afd/issues/2047)):

- **`true`** is `{}`: it accepts any value, and an absent required property under it is reported as `nonoptional`.
- **`false`** is `not: {}`: it accepts no value, with an `invalid_type` issue and `expected: "never"`.
- **What stays as it was:** `additionalProperties: false` keeps its `unrecognized_keys` rule, and the root of an input schema stays an object.
- **New vector case:** `vectors/validation.json` adds `boolean-schemas`. TypeScript generates it from `z.unknown()` and `z.never()` and rewrites their schemas to `true` and `false`.

[`pipeline-variables.md`](./pipeline-variables.md) now states that a reference to a successful step with no `data` is absent, while a step whose `data` is `null` resolves to `null`.

[`vectors/pipeline-variables.json`](./vectors/pipeline-variables.json) also adds two steps that succeeded, one with `null` data and one with none ([#1961](https://github.com/lushly-dev/afd/issues/1961)). The out-of-bounds index case moves to `$steps[5]`.

Behaviour change: in all four languages, a boolean schema is now validated wherever a schema may appear, and a step that succeeded with `null` data resolves to `null`. Before, Python and Rust refused `true` and `false` except as `additionalProperties`, C++ reported `false` as `invalid_value`, and Python read a `null`-data step as absent. The two vector files gain cases for these: `boolean-schemas`, and the null-data and no-data steps.

Move TypeScript (#2128), Python (#2129), Rust (#2130), and C++ batch limits and validation issue cap (#2131) from `gaps` to executed in `spec/vectors/execution-controls.json` and `spec/execution-controls.md`, leaving only C++ single-command deadlines and cancellation tracked in #1766.

Regenerate `spec/vectors/validation.json` to replace `issue-count-uncapped` with `issue-count-capped`, pinning the default `maxValidationIssues = 100` cap, `details.truncated`, `details.limit`, `details.totalErrors`, and truncation suggestion notice across all four languages.

Promote `spec/output-budgets.json` to `spec/vectors/output-budgets.json` now that all four languages (TypeScript, Python, Rust and C++) implement B1–B8 and load the shared vectors (#1993). Add `dev.afd/outputBudget` to the `meta` argument description of all five meta-tools in `spec/meta-tools.json`, update `spec/context-fields.md`, `spec/output-budgets.md`, `spec/protocol-conformance.md` and `spec/vectors/README.md`, and move the feature documentation to `docs/features/complete/output-budgets/`.

The CommandResult envelope and local `$ref` follow one rule for schema resources ([#1910](https://github.com/lushly-dev/afd/issues/1910)):

- **[`command-metadata.md`](./command-metadata.md#structured-results):** an output schema keeps its definitions inside `data` only when it starts a schema resource, meaning a string `$id` that is not a bare fragment. This is the validators' test; before, any `$id` counted. In any other output schema, a `"$ref": "#"` that named its root becomes `"#/properties/data"` (in every schema position, draft-07 `dependencies` included), since `#` names the envelope once `data` is nested in it.
- **New vector:** [`vectors/output-schema.json`](./vectors/output-schema.json) holds the envelope each language builds.
- **[`validation.md`](./validation.md):** a `$ref` of `#/$defs/<name>` or `#/definitions/<name>` takes exactly one JSON Pointer token. A deeper pointer fails at registration, such as one that reaches into a nested `$id` subschema and would resolve its references in the wrong resource.

[`pipeline-variables.md`](./pipeline-variables.md), "Limits", says exactly how the expansion budget is counted, so all four implementations reach the same verdict at its boundaries ([#1722](https://github.com/lushly-dev/afd/issues/1722)):

- **Template values:** each one costs a value, and literal strings and object keys also cost their characters.
- **References:** a resolved reference costs a value, and an unresolved one costs a value only in an array.
- **Repeats:** a referenced value is charged in full only when the step input has already expanded it. An object or array counts as the same by its location, so `$prev` and `$steps[N]` naming one step reach the same values. TypeScript compares objects by identity, so in-process data sharing one object counts once there. A non-empty string counts as the same when it is equal.
- **Cycles:** a reference may pass through circular in-process step data, but copying a cycle into a step input fails as nested too deep.
- **Characters:** counted in UTF-16 code units.
- **Error details:** the failure is `{ stepIndex, limit }`, where `limit` is `"depth"`, `"nodes"` or `"chars"`.

The conformance minimum adds three cases: a referenced value nested 65 levels deep, repeated fan-out over the value budget, and one large reference under it.

[`pipeline-variables.md`](./pipeline-variables.md) now names the exact whitespace set forbidden in
pipeline reference keys and step aliases ([#1962](https://github.com/lushly-dev/afd/issues/1962)):
JavaScript's `\s` (ECMAScript `WhiteSpace` and `LineTerminator`, 25 code points: `U+0009`–`U+000D`,
`U+0020`, `U+00A0`, `U+1680`, `U+2000`–`U+200A`, `U+2028`, `U+2029`, `U+202F`, `U+205F`, `U+3000`
and `U+FEFF`). Characters outside this set (such as `U+001C`–`U+001F` and `U+0085`) are allowed in
keys and aliases; `U+00A0` and `U+FEFF` are whitespace.

[`vectors/pipeline-variables.json`](./vectors/pipeline-variables.json) adds keys and vectors for
`U+0085`, `U+001C`, `U+00A0` and `U+FEFF` (both reference resolution and `$exists` conditions).

Behaviour change: Python and Rust now use the explicit 25-code-point ECMAScript `\s` class for
pipeline reference keys and aliases, matching TypeScript and C++. Before, Python's `re` `\s` treated
`U+001C`–`U+001F` and `U+0085` as whitespace and omitted `U+FEFF`, while Rust's `regex` `\s` treated
`U+0085` as whitespace and omitted `U+FEFF`. `spec/vectors/pipeline-variables.json` adds cases for
these characters.

[`vectors/approval-tokens.json`](./vectors/approval-tokens.json) adds `tokenDelivery` vectors pinning Approvals rule 6 ([`command-metadata.md`](./command-metadata.md#approvals), [#1665](https://github.com/lushly-dev/afd/issues/1665)): MCP calls omit `details.approvalToken` by default unless the server opts in, while non-MCP calls include it unless opted out. All four implementations load and pass them. [`vectors/dispatch.json`](./vectors/dispatch.json) removes Rust's `approvalUnavailable` gap now that all four implementations refuse unadmitted gated commands with `APPROVAL_UNAVAILABLE` ([#1886](https://github.com/lushly-dev/afd/issues/1886)). Additive, so the version stays.

Behaviour change: Rust and Python approval middleware now omit `details.approvalToken` on MCP calls by default unless the server opts in (`with_include_token(true)` / `include_token=True`), matching TypeScript and C++, and Rust aligns MCP relay fallback opt-in with the other implementations.

Align `spec/mcp-resources.md` R3 and R4 with MCP authorization's per-caller resource providers (`list_for`/`read_for`, #1880): modern-era `resources/list` and provider-backed `resources/read` results carry `cacheScope: "private"` whenever a `ResourceProvider` is attached on a server that supports per-caller providers and authorization is configured or the request carries verified credentials, while static `SkillCatalog` reads, `resources/templates/list`, `skills/*`, `resources/directory/read`, and unauthenticated or skills-only servers keep `cacheScope: "public"` (#1905).

Promote `spec/mcp-resources.json` to `spec/vectors/mcp-resources.json` now that TypeScript, Python, Rust and C++ all load and pass every case (`#1986`, closing `#1554`).

`spec/error-codes.md` updates the TypeScript MCP client `OUTCOME_UNKNOWN` entry to cover single `call()` requests not positively declared read-only (`_meta.mutation: false`), in addition to `batch` and `pipeline` (#1750).

Define the specification-authored vs. mechanically generated vector provenance rule in `spec/vectors/README.md`, establish AFD's nine-code validation issue catalog in `spec/validation.md` with advisory issue wording, and add the CI drift and behaviour-change changeset guard (`scripts/check-vector-drift.mjs`) (#1734).

Define server default deadlines (`30000` ms), cooperative cancellation propagation, batch ceilings (`maxBatchSize = 500`, `maxBatchParallelism = 16`) and the non-silent validation issue cap (`maxValidationIssues = 100`) in `spec/execution-controls.md`, with specification-authored vectors in `spec/vectors/execution-controls.json` loaded by all four languages (#1737).

Add the shared protocol conformance case file (`spec/protocol-conformance.json`) covering discovery, exposure and D4 hiding, batch, pipe, contexts in both MCP eras, and JSON Schema validation against `spec/schema/{result,batch,pipeline,stream}.json`, plus packed-artifact verification in `.github/workflows/release.yml` (#1739).

[`wire/README.md`](./wire/README.md), "Contract": state that `data` on a `CommandResult`, a
pipeline step and a pipeline result is the exception to "unset fields are omitted, never `null`":
`data` set to `null` is sent as `"data": null`, and only `data` never set is omitted, as
TypeScript already sends it. Python now does too (#2073). Clarifies the existing TypeScript
behaviour, so the version stays.

[`plugin-manifest.md`](./plugin-manifest.md) and both core schemas
([`plugin-manifest.core.v1.json`](./plugin-manifest.core.v1.json),
[`plugin-manifest.core.v2.json`](./plugin-manifest.core.v2.json)) add `"non-human"` to `approval`
on commands and mounted tools (K3, C7, [#1329](https://github.com/lushly-dev/afd/issues/1329)).
`"non-human"` maps to a conditional AFD approval policy that lets a direct `Human` caller run
without holding and holds every other caller (agents, services, scripts, tests, agents acting
`on_behalf_of` a human, and absent actors). Additive, so the contract version stays: existing
manifests and profiles that restrict `approval` (such as Loam's `["none"]`) are unchanged.

[`command-metadata.md`](./command-metadata.md)'s reporting rules name `afd-help`: like `_meta` and `afd-detail`, it omits empty command-metadata arrays: `requires`, and in its `full` format `tags` and `examples` ([#1480](https://github.com/lushly-dev/afd/issues/1480)).

[`authorization.md`](./authorization.md), "TypeScript", and [`error-codes.md`](./error-codes.md):
an HTTP session can be displaced only by the same subject's `initialize`. One issuer and subject,
across its clients, holds at most `maxSessionsPerOwner` sessions (default 100); at that quota or the
session cap its least recently used session is evicted, and a subject with none is refused while the
store is full, with HTTP 503, `Retry-After` and JSON-RPC `-32000` carrying the request's `id` and
`data.code: "SESSION_LIMIT_REACHED"`. The MCP client reports that as the retryable
`SESSION_LIMIT_REACHED`, from that status and `data.code` only. Additive, so the version stays.

`spec/pipeline-variables.md` and `spec/error-codes.md` bound referenced-value nesting depth (64 levels, at most 128 levels combined) and repeated reference expansion (100,000 values and 16 MiB of string/key characters) during pipeline variable resolution, failing the step with `VALIDATION_ERROR` without invoking the command (#1704).

[`command-metadata.md`](./command-metadata.md), "Approvals", and [`error-codes.md`](./error-codes.md):
`APPROVAL_UNAVAILABLE` gains a third `details.reason`, `input-not-canonical`: the approval step's
answer when a call needs approval and its validated input has no canonical JSON form, so no approval
can be bound to it and the person is not asked. A call its policy lets through still runs on such an
input. The admission rule also covers a policy given only to the approval middleware, an input
changed while the approval step decides, and a second approval middleware, which admits only what it
may gate. Additive, so the version stays.

[`command-metadata.md`](./command-metadata.md), "Approvals": a declared approval policy now holds
without the approval middleware. A server engine never runs a command whose policy is not
`not-required` unless its approval step admitted that call; each batch item, pipeline step and
command run from inside another command's handler is admitted on its own. Without such a step the
engine answers `APPROVAL_UNAVAILABLE` before the handler runs, not retryable, reading the
declaration alone (a policy function is not evaluated). `APPROVAL_UNAVAILABLE` joins
[`error-codes.md`](./error-codes.md)'s catalog and `vectors/error-codes.json` (50 codes), with its
constant in all four languages. TypeScript enforces it; Python, Rust and C++ define the constant
and their enforcement follows in [#1886](https://github.com/lushly-dev/afd/issues/1886). Additive, so the version stays.

[`command-metadata.md`](./command-metadata.md) adds app-to-app calls (Loam phase 5 step 0b, D30,
[#884](https://github.com/lushly-dev/afd/issues/884)): `expose.apps`, default `false`, is a
command's declaration that another app may call it; `apps` is an interface a host's trusted code
names for an app's call; and the registry takes a host predicate, `callGrant(command, context)`,
over the caller's grants. A call with the `apps` interface runs only when the command exists, sets
`expose.apps` and the predicate returns `true`; every other one, invalid input included, gets one
fixed `CALL_NOT_GRANTED` refusal before lookup and validation. `CALL_NOT_GRANTED` joins
[`error-codes.md`](./error-codes.md)'s catalog and `vectors/error-codes.json` (49 codes), with its
constant in all four languages, and D4 gains an `apps` row. [`plugin-manifest.md`](./plugin-manifest.md)
adds core version 2, [`plugin-manifest.core.v2.json`](./plugin-manifest.core.v2.json): version 1 with
`expose.apps` defined, defaulting to `false` in every profile; both profiles stay on version 1. New
vector file [`vectors/app-calls.json`](./vectors/app-calls.json), with a documented gap for Python
and C++ ([#1513](https://github.com/lushly-dev/afd/issues/1513)). Additive, so the version stays:
nothing changes for a call that does not name the `apps` interface.

[`spec/schema/`](./schema/README.md) adds JSON Schema 2020-12 definitions for `CommandError`
(`error.json`), `CommandResult` (`result.json`), the standalone MCP `outputSchema` envelope
(`output-envelope.json`), `BatchResult` (`batch.json`), `PipelineResult` (`pipeline.json`), and
`StreamChunk` (`stream.json`), with every `spec/wire/*.json` fixture and the todo conformance runner
validated against them (#1733). [`command-metadata.md`](./command-metadata.md) and every language's
`commandResultOutputSchema` now type `error` (`code`, `message`, `suggestion`, `retryable`).

[`vectors/error-codes.json`](./vectors/error-codes.json) now carries `{ code, retryable, profile }`
for every code and the reserved `hostPrefix` (`"HOST_"`), and [`error-codes.md`](./error-codes.md)
separates the 33-code core catalog from the 17-code profile catalogs and reserves `HOST_` for
host-defined codes (#1740).

[`dispatch.md`](./dispatch.md) and [`vectors/dispatch.json`](./vectors/dispatch.json) specify
single-command dispatch order and pin it with 19 shared registry and MCP vectors run across
TypeScript, Python, Rust, and C++ (#1736). Additive, so `spec/VERSION` stays.

[`tool-strategies.md`](./tool-strategies.md) records Python's bootstrap tools as opt-in (parity decision D5, [#542](https://github.com/lushly-dev/afd/issues/542)): `create_server(..., bootstrap=True)` registers `afd-help`, `afd-docs` and `afd-schema`, as TypeScript's `bootstrap: true`, and Python's default `server/discover` instructions now add the bootstrap sentence only then. The implementation table and the vector notes no longer say Python always registers them. The contract itself is unchanged.

`spec/tool-strategies.md`, "Reserved names": Python now refuses the bootstrap names with `bootstrap=True` and the context names with `contexts`, as TypeScript does (#1731).

[`validation.md`](./validation.md): a string `$id` starts a schema resource, as in Draft 2020-12, and a local `$ref` resolves against the nearest one around it, or else the root ([#1700](https://github.com/lushly-dev/afd/issues/1700)). Before, the subset said `$id` did not change how `$ref` resolves. A bare fragment such as `"#node"`, a draft-07 anchor, starts no resource, and the `$id` value is never resolved as a URI. `$id` leaves the list of annotations with no effect. The new `ref-embedded-resource` case in `vectors/validation.json`, the CommandResult envelope advertised for a `data` schema with its own `$id` and `$defs`, runs in all four languages, and TypeScript also checks it with Ajv.

An output schema with its own `$id` keeps its definitions inside `data` so local references resolve within that schema (#1474).

[`tool-strategies.json`](./vectors/tool-strategies.json), the hybrid strategy's cases, moves into
`vectors/` now that C++ serves the strategy and all four languages load it
([#1202](https://github.com/lushly-dev/afd/issues/1202)). Its content does not change, so the
version stays.

[`tool-strategies.md`](./tool-strategies.md) makes the individual, grouped and lazy lists normative
([#533](https://github.com/lushly-dev/afd/issues/533), decided by the owner on 2026-11-17): every
strategy lists the five meta-tools first, in the hybrid order (`afd-discover`, `afd-detail`,
`afd-call`, `afd-batch`, `afd-pipe`); `lazy` is the hybrid list with no first-class tools (the
meta-tools and the context tools); grouped tools take TypeScript's shape, with `_meta.actions` and
groups in order of their first command; and `grouped` is every language's default. TypeScript
serves the lists; Python, Rust and C++ follow in their own steps, and the "Alignment" table records
which. Clients that read `tools/list` see `afd-discover` and `afd-detail` in every strategy, so the
version stays.

[`command-metadata.md`](./command-metadata.md) adds approval evidence from an approver client and
the approval display rules (Loam phase 5 step 0c, D146 and D150): a server may name approvers,
which get `details.approvalToken` on every held MCP result, are never asked with a form, and carry
the token back in `_meta["dev.afd/approval"]` on a one-command MCP 2026-07-28 call; any other
caller's key is ignored, and the key in tool arguments is refused with `VALIDATION_ERROR`. A token
issued on an approver's call binds `principal\0` and the call's principal binding in `a`, verified
with `credentials-mismatch`. The display rules bound what a person is shown before approving (8000
UTF-16 code units of canonical JSON, 400 values, depth 6, strings of 2000 and keys of 200, no
hidden code points or stacked marks). New vector file
[`vectors/approver-client.json`](./vectors/approver-client.json), with a documented gap for Python
and C++ ([#1466](https://github.com/lushly-dev/afd/issues/1466)); additive, so the version stays.

[`authorization.md`](./authorization.md) specifies MCP authorization for AFD servers on HTTP (Umbel
phase 5 step 0a, decision D106): one bearer token in one `Authorization` header, verified by explicit
rules (RFC 9068 JWT access tokens with exactly one audience, the resource; `typ`, the algorithm
list, `kid`, key fit and no `crit` or key references; required claims, skew and a lifetime cap; the
scope claim; certificate binding, with DPoP refused), or by one introspection issuer;
`CommandContext.credentials` (`issuer`, `subject`, `clientId`, `scopes`, `resource`, `expiresAt`,
`issuedAt`, `authTime`, `acr`, `cnf`), never the raw token and redacted in debug output; exact 401
and 403 `WWW-Authenticate` forms and bodies, with rule codes that are logged, never sent; RFC 9728
protected-resource metadata at both well-known URLs; static scopes, a host `ScopeResolver` that
answers `Allowed`, `Missing` or `Defer` per call, a 403 before dispatch that names every missing
scope of a whole batch, and list filtering with `cacheScope: "private"`; and the principal binding.
stdio, the CLI and in-process calls are unchanged. `command-metadata.md` gains `scopes`, `task` and
`confirmationMode: "host-verified"`; binds confirmation and approval-relay `requestState` to the actor
and the credentials' issuer, subject and client ([#532](https://github.com/lushly-dev/afd/issues/532));
specifies the host-verified mode, under which the server gate never sends a form or accepts an
acknowledgement and defers to a `HumanRelay` through URL-mode elicitation; relay evidence, which the
approval middleware accepts once in place of a token (new `details.reason` `credentials-mismatch`);
and MCP Tasks (`io.modelcontextprotocol/tasks`) with a `TaskStore`, an owner check on every
`tasks/*` request and a task that never outlives its token. `error-codes.md` lists
`INSUFFICIENT_SCOPE` and `TASK_TOKEN_EXPIRED` as specified, each joining the catalog with its four
constants in the first pull request that emits it (Rust steps 0b and 0e), so
`vectors/error-codes.json` is unchanged. `tool-strategies.md` notes the private `cacheScope` under
scope filtering. The MCP Authorization and MCP Tasks proposals move to `docs/features/active/`. It is
additive and `VERSION` does not change: no existing fixture, vector or wire field changes, and
nothing changes for a server that does not opt in, except that #532 refuses a confirmation state
presented by another principal, which was a defect. Its cases are in `authorization.json`, which stays beside
`vectors/` because only Rust loads it and C++ has no HTTP server. Rust implements M1 to M7 (Umbel
phase 5 step 0b, the `server-auth` feature) and loads every case, and that pull request adds
`INSUFFICIENT_SCOPE` to the shared catalog, `vectors/error-codes.json` (now 47 codes) and the
constants in all four languages, a minor contract change; TypeScript and Python implement nothing
else yet. Step 0b also settles six readings in `authorization.md`, each the stricter one and none
changing a case: the HTTP layer strips the `Authorization` header; a JOSE header or claims set with
a repeated member name is refused; the key's own `kid` must match and unusable key material is
`key`; a `cnf` other than `x5t#S256` or `jkt` is `binding`; `requiredScopes` apply under a resolver
and an unresolvable grouped call is decided under the group's name rather than deferred, with
unexposed commands naming no scope; and `afd-docs` and `afd-schema` are filtered too. A security
review of the step added more, also stricter and changing no case: credentials count only when the
server's own HTTP layer admitted them, and a transport other than HTTP or stdio must be marked
trusted (M1); `exp` before `iat` is `lifetime`; any `Missing` refuses, and a 403 with no valid
scope to name leaves `scope=` out; a resolver is asked again at execution on the validated input;
suggestions never name a hidden command; a JSON-RPC batch is 400; and a resource provider sees the
caller's credentials. Umbel phase 5 step 0c then implements #532 in TypeScript, Python and Rust: each
binds confirmation state (and TypeScript's approval-relay state, which shares it) to the principal
binding as integrity-protected input, never as readable identity, refuses a mismatch as it refuses a
tampered state, and loads the `principalBindings` cases. No case, fixture or wire field changes.
Umbel phase 5 step 0e implements Tasks in Rust and adds `TASK_TOKEN_EXPIRED` to the shared catalog,
`vectors/error-codes.json` (now 48 codes) and the constants in all four languages, a minor contract
change. It writes back into the Tasks section of `command-metadata.md` the readings it settled, each
the stricter one: a 2025 request never declares the extension, whatever it declared at
`initialize`; credentials that cannot be bound get no task; the server stops the handler when the
signal fires, and a task is gone when its `ttlMs` ends; a task whose token expired before it started
completes with `TASK_TOKEN_EXPIRED` without running, and a result that arrives after `expiresAt` is
not delivered; `TASK_TOKEN_EXPIRED`'s retryable value is "Varies", `false` for a mutation whose
handler started; a handler that returned before a `tasks/cancel` took effect keeps its result; the
unknown-task answer is `-32602`, and the server checks the owner and the TTL again whatever the store
returned; on an authorized server the owner must still hold what the task's command needs to read or
update it, but not to cancel it; a server that cannot tell its callers apart (HTTP without credentials
or a host's declaration that its hook identifies callers) creates no task, declares no extension, runs
an `optional` command inline and refuses a `required` one with `UNAUTHORIZED`;
and the default store is bounded, dropping finished tasks to make room before a full store fails the
call with `RATE_LIMITED`, with a limit on the tasks one process runs.
Umbel phase 5's follow-up of 2026-11-08 adds [hidden commands](./authorization.md#hidden-commands) to
M6: with filtered listings and a resolver, a command for which the resolver's new
`known(command, credentials)` (default `visible`) is false does not exist for that caller, and every
route (a command's own tool, a hybrid first-class tool, a grouped action, `afd-call`, `afd-batch`
and `afd-pipe` steps, `afd-detail` and the listings) answers it byte for byte as a name that does not
exist, before validation and before any middleware, confirmation, relay or task. `visible` and
`known` must be pure functions of the command and the credentials, and the server decides them once
per request (a task runs with that answer); a command name that does not exist for the caller
(unknown, unexposed or hidden) is decided on `requiredScopes` alone, the resolver never asked about
it; `resolve` still decides calls to commands that exist; `requires` names only commands that exist
for the caller; a `tasks/*` request on a task whose command no longer exists for its owner gets the
unknown-task answer; and `afd-help`'s `firstClassTools` names only first-class tools the caller's
list shows. Because `known` defaults to `visible`, it is a behaviour change for a server with
filtered listings and a resolver: a command the caller cannot list, which it could still call (or
be refused with a 403 naming a scope), is now unknown to it unless the resolver overrides `known`.
`error-codes.md` (D4), `command-metadata.md` (`requires`, Tasks) and `tool-strategies.md` point to
it. Rust implements it; it changes no case, fixture or wire field, and nothing for a server without
filtered listings, a resolver or credentials.

[`plugin-manifest.md`](./plugin-manifest.md) specifies the shared plugin manifest (Loam D58): core
version 1, JSON Schema `$defs` with every object left open and reserved keys refused, and the contract
for one closed profile per host. It also holds the rules beyond the schema, the shared grant names,
the instance rules, the collisions and the mapping onto command metadata. Umbel's manifest versions 1
and 2 conform unchanged, and Loam's phase 1 writes the second profile. It is additive and `VERSION`
does not change: no AFD package reads a manifest, and no existing fixture, vector, wire field or error
code changes. The core's version is its own. Its cases are in `plugin-manifest.json`, which stays
beside `vectors/` because Python and C++ have no reader.

[`output-budgets.md`](./output-budgets.md) specifies per-command output budgets (Umbel decision D64):
a command declares `outputBudget: { defaultBytes, maxBytes }`, shown on its tool as
`_meta["dev.afd/outputBudget"]` and by `afd-detail`; a caller asks for `{ maxBytes }` per call in the
same `_meta` key, the meta-tools' `meta` argument or an in-process call option, through the
declared-context-field plumbing and per item in batches and pipelines; the handler reads the
effective budget from its context; and the engine checks the result after the handler, measuring the
canonical JSON without `metadata`. An over-budget read is replaced by the new failure
`OUTPUT_BUDGET_EXCEEDED`, an over-budget mutation keeps its result with a warning of that code, and
nothing truncates structured output. `command-metadata.md` gains the field, `context-fields.md`
reserves `outputBudget` and lets `meta` carry the key, `journal.md` gains the optional entry field
`outputBudget` (an entry without it hashes as before), and `error-codes.md` lists the code as
specified, joining the catalog with its four constants in the first implementation. It is additive:
no existing fixture, vector, tool list or result changes. Rust implements it (Umbel phase 2 step
0b), and that pull request adds `OUTPUT_BUDGET_EXCEEDED` to the shared catalog,
`vectors/error-codes.json` (now 46 codes) and the constants in all four languages, a minor contract
change; TypeScript, Python and C++ implement nothing else yet. Its cases are in
`output-budgets.json`, which joins `vectors/` once all four languages load it.

[`mcp-resources.md`](./mcp-resources.md) specifies four opt-in additions to AFD MCP servers (Umbel
decision D47, shared with Loam): MCP resources from a provider, listed in one stable page with the
`tools/list` TTL and `cacheScope: "public"` on the result, read with `-32602` for an unknown URI on
both eras, and digested under `_meta["dev.afd/digest"]`; the Skills over MCP extension
(`io.modelcontextprotocol/skills`, SEP-2640) from a skill catalog fixed at construction, with
`skills/list`, `skills/get`, every skill file as a resource and optional directory reads; a command's
`toolMeta`, extra tool `_meta` entries under reverse-DNS keys or MCP Apps' `ui`; and an advertised
input schema kept apart from the one the registry validates with. `command-metadata.md` gains the
`toolMeta` field and the advertised schema. It is additive: no existing fixture, vector, error code or
result changes, and Rust (Umbel phase 1 step 0b) and TypeScript implement it so far. Its cases are in `mcp-resources.json`, which joins
`vectors/` once all four languages load it. Two amendments followed the Rust SDK `rmcp` 3.9.0,
which routes the Skills extension itself. S4 now lets a `skills/get` error for a URI that is not a
`SKILL.md` URI omit `data`, because `rmcp` refuses that URI before the server's handler runs and
SEP-2640 specifies only the code; that case in `mcp-resources.json` gains `dataOptional`. S2 gains
the manifest boundary: every file's URI identifies a distinct file inside the skill's directory under
RFC 3986 normalization, as SEP-2640 requires. Rust enforces it, and TypeScript does not yet.

[`vectors/journal-context-cap.json`](./vectors/journal-context-cap.json) pins the journal's 4096-byte
cap on a declared context field's value for existing behavior (#578): 19 values just at, under and
over the cap, where JavaScript's number spelling, multibyte UTF-8 or escaped characters decide whether
a value is kept or omitted. All four languages load it. Rust measured with serde's number spelling and
C++ measured an integer beyond 2^53 as written; both now measure as JavaScript writes the value. No
fixture, wire field or error code changes.

In-process context scoping (#527, part 3): TypeScript's `createDirectRegistry` takes the active
context of each call as a call option, refusing an unknown name with `CONTEXT_NOT_FOUND`
([`error-codes.md`](./error-codes.md#contexts)), and with `createDirectToolSurface` lists and routes
the same tools as an MCP server ([`tool-strategies.md`](./tool-strategies.md), H8). Its suggestions
name `afd-discover` and the context tools only where that surface serves them. No fixture, vector or
wire field changes.

[`context-fields.md`](./context-fields.md) specifies declared context fields (#528): a host declares
a field's context name, `_meta` key, schema, `journal` and `required` flags, and AFD validates the
value before middleware runs, failing an invalid or missing required one with `VALIDATION_ERROR`.
Journal entries gain the optional `context` and `contextOmitted` ([`journal.md`](./journal.md#declared-context-fields)):
the values of fields declared `journal: true`, capped at 4096 bytes each, which replay restores.
The hash of an entry without them is unchanged, so `wire/journal.jsonl` keeps its first four lines
and gains two, with a kept and an omitted field. TypeScript, Python, Rust and C++ implement the
declaration and the journal; `_meta` delivery over MCP and discovery follow.

[`vectors/approval-tokens.json`](./vectors/approval-tokens.json) pins the approval token format
for existing behavior (#458): canonical JSON, the keyed digests and payload layout of 11 calls, and
31 verification cases covering single use, expiry, each mismatch and the order they are checked in,
key rotation, changed and respelled MACs, and malformed tokens. `command-metadata.md` now states the
token layout. All four languages load the file; no token, result or error code changes.

[`tool-strategies.md`](./tool-strategies.md) specifies the MCP tool strategies. It records the
individual, grouped and lazy strategies as TypeScript, Python and Rust serve them, with the
TypeScript/Python differences in their lists as current behavior until #533 decides them, and adds
the `hybrid` strategy: the five meta-tools, the context tools when contexts are configured, then at
most 8 first-class command tools named by a server option, in a list that does not vary by context
and keeps the default `ttlMs` under contexts. `afd-help` gains `toolStrategy` on every strategy and
`firstClassTools` and `firstClass` on hybrid servers. The change is additive: no existing fixture,
vector, error code or result changes, and no language serves the hybrid strategy yet. Its cases are
in `tool-strategies.json`, which joins `vectors/` once all four languages load it.

Stabilization resolves validation ordering and issue caps (#332), pins the UTF-16 pipeline reference
boundary (#283), accepts fractional timeouts (#329), lets in-flight work finish after `stopOnError`
(#330), and stops scheduling queued work after caller cancellation (#363). The existing
`COMMAND_CANCELLED` code describes unstarted cancelled work; no wire shape or public JSON type changes.
The contract remains a release candidate while all languages are being aligned.

`ResultMetadata` gains the optional `actorKind` (`human`, `agent`, `service`, `script` or `test`):
the kind of principal that called the command (#271). It is additive. The fixtures now carry
`"actorKind": "agent"`, which the TypeScript server stamps on MCP calls; the other languages
round-trip it as extra metadata until they stamp it themselves.

The shared catalog gains `CONFIRMATION_REQUIRED` and `CONFIRMATION_DECLINED`, for servers that
enforce `confirmPrompt` (`command-metadata.md`, "Confirmations"). Enforcement is opt-in and off by
default, so no existing result changes. Python and Rust gain the `destructive`, `confirm_prompt`
and `undoable` command fields.

Commands gain the `approval` field (`required`, `not-required` or a function; `not-required` by
default), reported as `_meta.approval`, and the shared catalog gains `APPROVAL_REQUIRED` (45
codes), returned by the approval middleware before the handler runs (`command-metadata.md`,
"Approvals"; #272). The middleware is opt-in, so no existing result changes. TypeScript implements
it; the other languages define the code.

The command journal (#273, TypeScript only for now): a JSON Lines record of executed commands,
with a context digest that keeps no secrets and a tape of clock and random values for replay
(`journal.md`, fixture `wire/journal.jsonl`). It is additive; no existing shape changes.

The first versioned contract. It covers:

- the six fixtures in `wire/`: minimal, full and failed `CommandResult`, `BatchResult`,
  `PipelineResult` and the four `StreamChunk` kinds;
- the pipeline variables in `pipeline-variables.md`, with 51 references and 27 conditions in
  `vectors/pipeline-variables.json`;
- the batch and pipeline execution controls, with 24 batch and 25 pipeline cases in
  `vectors/batch-controls.json`;
- the 34 cases of the todo conformance suite;
- command input validation in `validation.md`, with 34 cases and 130 tests in
  `vectors/validation.json`. Its former open questions are settled in `validation.md`;
- the 45 codes of the shared error-code catalog in `error-codes.md` and
  `vectors/error-codes.json`, and its rules for unknown and unexposed commands (D4).

Every language round-trips the wire fixtures, loads `vectors/pipeline-variables.json`,
`vectors/batch-controls.json` and `vectors/error-codes.json`, and passes the conformance suite.
Only TypeScript loads `vectors/validation.json` so far. The contract stays at `1.0-rc` until every
language loads the validation vectors (#310, #311, #312).
