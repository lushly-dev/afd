# AFD Rust

Rust implementation of the Agent-First Development core types.

## Overview

This crate provides the AFD result, error, metadata, batch, streaming and pipeline types, plus a
command registry and a pipeline executor.

Its JSON wire format matches `@lushly-dev/afd-core` (TypeScript) and `afd` (Python): camelCase keys,
unset optional fields omitted, and unknown metadata keys preserved. `tests/wire_fixtures.rs`
round-trips every golden fixture in [`spec/wire/`](../../spec/wire/) to enforce this. The Rust API
itself follows Rust conventions and does not mirror every TypeScript or Python feature.

## Installation

Install the published [afd crate](https://crates.io/crates/afd):

```bash
cargo add afd
```

To pin a release in `Cargo.toml`, use an exact requirement with the version you
tested (the current one is in this package's `Cargo.toml`):

```toml
[dependencies]
afd = "=<version>"
```

For source development, Cargo finds the package in `packages/rust`:

```toml
[dependencies]
afd = { git = "https://github.com/lushly-dev/afd", tag = "rust-v0.3.0" }
# Or use a local checkout: afd = { path = "../afd/packages/rust" }
```

For WebAssembly, see [Features](#features).

## Quick Start

```rust
use afd::{failure, success, CommandError, CommandResult};

// Create a successful result
let result: CommandResult<String> = success("Hello, AFD!".to_string());
assert!(result.success);

// Create a failure result
let error = CommandError::not_found("Todo", "123");
let result: CommandResult<()> = failure(error);
assert!(!result.success);
```

Add trust signals with `success_with`:

```rust
use afd::{success_with, ResultOptions, Source, SourceType, Warning, WarningSeverity};

let result = success_with(
    serde_json::json!({"id": "todo-1", "title": "Buy milk"}),
    ResultOptions {
        confidence: Some(0.92),
        reasoning: Some("Created todo \"Buy milk\"".to_string()),
        sources: Some(vec![Source::new(SourceType::Document).with_title("Team guidelines")]),
        warnings: Some(vec![Warning::new("DUPLICATE_TITLE", "A todo with this title exists")
            .with_severity(WarningSeverity::Caution)]),
        suggestions: Some(vec!["Use todo-list to review existing todos".to_string()]),
        undo_command: Some("todo-delete".to_string()),
        ..Default::default()
    },
);
assert_eq!(result.confidence, Some(0.92));
```

## API Coverage

### Core Types
- `CommandResult<T>` - Standard result type with UX-enabling fields (`confidence`, `reasoning`,
  `sources`, `plan`, `alternatives`, `warnings`, `suggestions`, `metadata`, `undoCommand`, `undoArgs`)
- `CommandError` - Structured error with recovery guidance; implements `Display` and `std::error::Error`
- `Source`, `PlanStep`, `Alternative`, `Warning` - Metadata types
- `ResultMetadata` - Execution metadata; unknown keys are kept in `extra`

### Batch Operations
- `BatchCommand`, `BatchRequest`, `BatchOptions`, `BatchResult` - Multi-command execution
- `BatchCommandResult`, `BatchSummary`, `BatchTiming` - Batch result details

### Streaming
- `ProgressChunk`, `DataChunk`, `CompleteChunk`, `ErrorChunk` - Stream chunks
- `StreamChunk` - Union of all chunk types, discriminated by `type`
- `StreamExecutorOptions`, `StreamCallbacks` - Stream configuration

### Pipelines
- `PipelineRequest`, `PipelineStep`, `PipelineOptions`, `PipelineCondition`
- `PipelineResult`, `PipelineMetadata`, `StepResult`
- `execute_pipeline` - Runs a pipeline through a `CommandExecutor` callback

### Helper Functions
- `success()`, `success_with()`, `failure()`, `failure_with()` - Create results
- `is_success()`, `is_failure()` - Type guards. As in TypeScript they test only `success`, so
  `{"success": true}` without `data` is a success and `{"success": false}` without `error` is a
  failure.
- `execution_failure()` - The `COMMAND_EXECUTION_ERROR` result for a crashed handler, redacted
  unless `dev_mode` is set (TypeScript's `executionFailure`)
- Error factories: `validation_error()`, `not_found_error()`, etc.

Public structs are `#[non_exhaustive]`: build them with their constructors and `with_*` methods
(for example `PlanStep::new("validate", "validate").with_description("...")`). The option structs
`ResultOptions` and `FailureOptions` stay open for `..Default::default()`.

## JSON Serialization

All types serialize to camelCase JSON, matching TypeScript and Python:

```rust
use afd::success;

let result = success("hello".to_string());
let json = serde_json::to_string(&result).unwrap();
assert_eq!(json, r#"{"success":true,"data":"hello"}"#);
```

## Batches

A batch runs every command and collects all results, unless `stopOnError` is set.
`BatchResult.success` is `true` whenever the batch ran, even if some commands failed; the
`summary`, `confidence` and each command's `result` report how they fared. It is `false` only
when the batch itself was invalid, with TypeScript's `INVALID_BATCH_REQUEST` error. A command
`id` or an option set to `null` fails to deserialize.

```rust
use afd::{BatchCommand, BatchOptions, BatchRequest};

let request = BatchRequest::new(vec![
    BatchCommand::new("todo-create", serde_json::json!({"title": "Buy milk"})).with_id("create"),
    BatchCommand::new("todo-list", serde_json::json!({})),
])
.with_options(BatchOptions::new().with_parallelism(2).with_timeout(5_000.0));

let json = serde_json::to_value(&request).unwrap();
assert_eq!(json["options"], serde_json::json!({"timeout": 5000, "parallelism": 2}));
```

A handler that panics yields a `COMMAND_EXECUTION_ERROR` result for its own command (see
[Command registry](#command-registry)); the other results of the batch are kept. The same applies
to pipeline steps, including a panic in the `CommandExecutor` callback itself.

Opt-in `BatchOptions::new().with_atomic(true)` enables undo-based rollback
([`spec/atomic-batch.md`](../../spec/atomic-batch.md)): every entry is validated up front, execution
is sequential (effective concurrency 1 even if `parallelism` > 1), and on failure completed
mutating entries are undone in reverse order as ordinary calls (skipping entries explicitly marked
read-only via `mutation = Some(false)`, stopping at the first undo failure, missing undo or entry the idempotency step replayed, and
reporting `summary.atomic`, `summary.rolledBack`, and `summary.notRolledBack`). When an entry is still
running in another call under the same idempotency key, nothing is undone (A14). Servers advertise
`"atomic-batch": { "version": "1.0" }` in `_meta["dev.afd/contract"].profiles` and `options.properties.atomic` in
`afd-batch`'s `inputSchema`; older hosts that omit both may ignore unknown options and run an
ordinary batch, so callers must check support before relying on `atomic: true`.

## Pipelines

Step inputs can reference earlier results. Resolution follows
[`spec/pipeline-variables.md`](../../spec/pipeline-variables.md):

- `$prev`, `$first`, `$steps[N]`, `$steps.<alias>` and `$input` (the request's `input` field),
  each optionally followed by a path such as `.items[0].id`.
- Other strings starting with `$` (such as `"$9.99"`) are literals; `"$$prev"` is the literal
  `"$prev"`.
- Unresolved references are omitted from objects and become `null` in arrays.
- Paths only reach own keys and in-bounds indices; segments starting with `__` never resolve.
- Inputs nested deeper than 64 levels are rejected with `VALIDATION_ERROR` before any step runs.
- A `PipelineRequest` whose envelope TypeScript would reject with `INVALID_PIPELINE_REQUEST` fails
  to deserialize: a blank command, a step `input` that is not an object, a negative `timeoutMs`,
  `options.onProgress`, or `null` for an optional field other than `input`.

```rust
use afd::{PipelineCondition, PipelineRequest, PipelineStep};

let request = PipelineRequest::new(vec![
    PipelineStep::new("user-get")
        .with_input(serde_json::json!({"id": "$input.userId"}))
        .with_alias("user"),
    PipelineStep::new("order-list")
        .with_input(serde_json::json!({"userId": "$steps.user.id", "note": "$$literal"}))
        .with_when(PipelineCondition::Exists { exists: "$prev.id".to_string() }),
])
.with_input(serde_json::json!({"userId": 7}));

assert_eq!(request.steps[1].alias, None);
```

## Command registry

`CommandRegistry::execute` enforces each command's metadata before its handler runs:

- **Unknown names.** `COMMAND_NOT_FOUND` carries the same suggestion as the TypeScript server: up
  to three close matches, for example `Did you mean 'todo-create'? Other close matches:
  'todo-list'.` It never lists every command. When the `CommandContext` names an `interface`, only
  commands exposed to that interface are matched, so an unexposed name is never suggested. The
  suggestion ends with `Use afd-help to list all commands.` when `afd-help` is registered and
  callable, or `Use afd-discover to list all commands.` for calls from the MCP server, which serves
  `afd-discover`. Otherwise it ends with `Check the command name against the available commands.`
  Matches leave out commands outside the active context. As in TypeScript, the
  name in the message is cut to 128 UTF-16 code units, and `find_similar_tools` and
  `calculate_similarity` count UTF-16 code units, so they suggest the same names (an emoji counts
  as two units).
- **Input validation.** The input is checked against the declared `parameters` (required fields,
  JSON types, `enum` values, and a parameter's full `schema` when it has one). Parameter defaults
  are filled in. Keys that no parameter declares are dropped, as Zod drops them in TypeScript, so
  the handler and middleware never see them. The same applies inside a nested object whose schema
  lists `properties`, unless the schema also has `additionalProperties`. Invalid input returns
  `VALIDATION_ERROR` in the TypeScript engine's shape: the message `Input validation failed`, the
  problems and field lists in `suggestion`, and `details` with `errors` (each with `path`,
  `message`, `code` and, for `invalid_type`, `expected`), `expectedFields`, `unexpectedFields` and
  `missingFields`.
- **Exposure.** When the `CommandContext` names an `interface`, a command not exposed to it returns
  `COMMAND_NOT_EXPOSED`. Each `expose` flag has its own default, as in TypeScript: `palette` and
  `agent` are on, `mcp` and `cli` are off. Leave `interface` unset for trusted in-process calls.
- **Contexts.** With an active context (`CommandContext::with_active_context(name)` for one call,
  or `with_context_stack(stack)` for a session's `ContextStack`), a command whose `contexts` do not
  include it returns `COMMAND_NOT_IN_CONTEXT` before its input is validated; batch items and
  pipeline steps are checked the same way. `register_context_commands(&registry, contexts)` adds
  `afd-context-list`, `afd-context-enter` and `afd-context-exit`, which change a session stack,
  report `persisted: false` for a one-call context, and return `SESSION_REQUIRED` without either.
- **Timeout.** `CommandContext::with_timeout(ms)` returns `TIMEOUT` when the command runs longer
  (`native` feature).
- **Middleware.** `add_middleware` wraps every execution; the first middleware added is the
  outermost. A middleware receives the validated input (an `Arc<Value>` every layer shares) and
  the context, and calls `next(context)`: the layers after it and the handler see the context it
  passes. `afd::middleware` has the stock ones: `default_middleware` (trace ID, logging,
  timing), retry, rate limit, telemetry and `compose_middleware`.
- **Hooks.** `registry.set_on_command(|name, input, result| ..)` runs after each call that reached
  the chain, with the input as sent and the result, a `TIMEOUT` included.
  `registry.set_on_error(|error| ..)` gets a `DispatchError` when a middleware layer or the handler
  panics (then `on_command` is not called) or when `on_command` panics; its `message` is the panic
  payload, for host logs only. A panicking hook never changes the result.
- **Examples and tags.** Registration stores `with_examples` inputs without checking them;
  `CommandRegistry::check_examples(&command, schema)` checks them against the command's
  parameters, or the whole schema when given one. `list_by_tags(&["todo"], TagMatch::All)` (or `TagMatch::Any`) lists
  commands by tag in registration order; no tags match nothing.
- **Actor, clock and random.** Middleware and the handler always see a clock and a random source
  on the context: `context.clock().now()` (epoch milliseconds) and `context.random().next()` (in
  `[0, 1)`), the system ones unless the caller set `with_clock` or `with_random`. Tests and replays
  use `fixed_clock(ms)` (moved with `set` and `advance`) and `seeded_random(seed)`, which gives the
  same sequence as TypeScript's `seededRandom`. `with_actor(Actor::new(ActorKind::Human).with_id(..))`
  says who is calling (`human`, `agent`, `service`, `script` or `test`); the registry reports its
  kind, never its id, as `metadata.actorKind` on the handler's result. The MCP server uses `agent`.
- **Dispatch id.** `context.dispatch_id()` names this one call (`spec/dispatch.md`, "The dispatch
  id"): 22 characters of base64url, 128 bits from the OS random source (never `context.random()`,
  so a journal's tape is unchanged), set by `execute` before any check. Each call, batch item,
  pipeline step and command a handler runs through the registry gets its own; a retry inside the
  chain keeps it. No caller or middleware can set it: a context a middleware passes on gets the
  call's id back, and `extra` values under `dispatch_id` or `dispatchId` are removed (a declared
  context field of either name fails registration). A host that keeps its own record of a call
  keys it by this id; it is not on the result, a journal entry or the context digest. It is `None`
  outside the registry (`CommandDefinition::execute`), and on `wasm32-unknown-unknown` without the
  `wasm` feature, which has no random source.
- **Crashes.** A panic in a middleware layer or the handler returns `COMMAND_EXECUTION_ERROR` with
  the message `An internal error occurred`, as TypeScript does for a thrown exception outside
  `devMode`. The panic payload is never included, and the registry has no dev mode that would show
  it. The panic is caught with `catch_unwind`, so a build with `panic = "abort"` still aborts (and
  so does `wasm32-unknown-unknown`, which cannot unwind). A batch item that panics fails alone, a
  pipeline step that panics fails the pipeline, and the journal records the failure with
  `with_record_failures(true)`. The `server` feature guards each request as well: a panic in its
  own code (a `with_group_by` closure, say) answers a generic `INTERNAL_ERROR` instead of leaving
  the client waiting.
- **Declared context fields.** `registry.set_context_fields([ContextField::new("scope",
  "dev.example/scope", schema).with_journal(true)])` (`afd::context_fields`) declares request
  values (`spec/context-fields.md`). A call carries each in `CommandContext::extra` under its name;
  it is validated against its JSON Schema after the input and before the middleware, and an
  invalid or missing required value returns `VALIDATION_ERROR` naming the field and its `_meta` key.
  `afd-help` returns the declarations as `contextFields`. Over MCP (the `server` feature), the
  values come from each `tools/call`'s `_meta`.
- **Output budgets.** `CommandDefinition::with_output_budget(default_bytes, max_bytes)`
  (`afd::output_budget`, `spec/output-budgets.md`) bounds what a command returns. A caller asks for a
  different budget per call with `CommandContext::with_output_budget_ask(max_bytes)` in process, or
  `_meta["dev.afd/outputBudget"] = { "maxBytes": n }` over MCP (or the meta-tools' `meta`
  argument, per item in `afd-batch` and per step in `afd-pipe`); the effective budget,
  `min(ask, max_bytes)` or the default, is `context.output_budget()`, and the handler fits its
  result to it. Right after the handler the registry measures the UTF-8 length of the result's
  canonical JSON without `metadata`: an over-budget **read** is replaced by an
  `OUTPUT_BUDGET_EXCEEDED` failure (`details.limitBytes`, `actualBytes`, `maxBytes`, and a
  suggestion to narrow the request or ask for up to `maxBytes`); an over-budget **mutation** keeps
  its result with a warning of that code; a result within budget carries
  `metadata["dev.afd/outputBudget"] = { limitBytes, usedBytes }`. Nothing truncates structured
  output, a handler's own failure passes unchanged, and streamed chunks are not checked. The
  declaration is checked when the command is registered, an invalid ask fails the call with
  `VALIDATION_ERROR`, the declaration reaches the tool's `_meta`, grouped `_meta.actions`,
  `afd-detail` and `afd-help` (`full`), and the journal records the effective budget as
  `outputBudget` (replay restores it as the ask).
- **Idempotency keys** (`afd::idempotency`, `spec/idempotency.md`). A command declares what it
  promises about repeats with `with_idempotency(IdempotencySupport::Natural | Keyed)` (`natural`
  adds `idempotentHint: true`). A caller sends a key with `CommandContext::with_idempotency_key`
  or `DirectClient::call_with_idempotency_key`, or over MCP in `_meta["dev.afd/idempotencyKey"]`
  or a meta-tool's `meta` argument. The registry checks its form before middleware
  (`VALIDATION_ERROR` otherwise), the handler reads it as `context.idempotency_key`, batch items
  and pipeline steps run under `<key>:<i>` and `<key>:step:<i>`, a nested call starts without
  it, and the journal records it. `registry.set_idempotency(IdempotencyOptions::new())` adds the
  engine's step, which needs no feature. Between the approval admission check and the handler,
  it answers a repeat of a `keyed` call with the same key, input and declared context fields from
  its store (`metadata.idempotentReplay: true`), or refuses it with `IDEMPOTENCY_KEY_REUSED`,
  `IDEMPOTENCY_IN_PROGRESS` or `OUTCOME_UNKNOWN`. The engine drops a call at its deadline, so a
  reservation whose handler outlived it is live until `lease_ms` past the deadline, then unknown.
  The default `InMemoryIdempotencyStore` is for this process only: several processes behind one
  address share an `IdempotencyStore` of the host's, or leave the step off. The retry middleware
  repeats a `natural` command, a `keyed` one only with a key, and any other unless it is a
  mutation.
- **Journal and replay.** `registry.set_journal(JournalRecorder::new(sink))` appends a
  `JournalEntry` for each accepted call (`spec/journal.md`): the validated input, the actor, trace ID
  and interface, the values of the declared context fields marked `journal: true`, a context hash
  (never other context values), the result and the tape of clock and random values read. It runs after validation and around the middleware chain, records successes
  only unless `with_record_failures(true)`, and skips `auth-*` commands unless `with_filter` allows
  them. A command declared `as_secret()` (it takes or returns a secret) is never recorded without a
  redactor, whatever the filter says: `with_redact_info(|record, info| ...)` is told
  `info.secret` with each record, read from the command the registry runs, and must remove the
  secret; such a call puts nothing on a recording parent's tape: given a parent's recording sources themselves it runs on the sources under them and the parent's tape is marked `truncated`; given them inside a host's own wrapper, the tape is marked only once the call reads through it. Sinks: `MemoryJournalSink`, `FileJournalSink` (JSON Lines; `with_sync_data` waits for the device after each append) and, on an async server, `AsyncFileJournalSink`, which runs the file calls on Tokio's blocking pool. `parse_journal` and
  `serialize_journal` read and write the format TypeScript writes, and
  `replay_journal(&registry, &entries, options)` re-runs entries with their tapes restored and
  reports each as `same`, `different` (with paths) or `error`.

For the complete required subset of [`spec/validation.md`](../../spec/validation.md), use
`registry.register_with_schema(command, schema)` with a `serde_json::Value` schema. It supports
nullable type lists, root and nested boolean/schema `additionalProperties`, local recursive
`$ref` (`#`, `#/definitions/<name>`, `#/$defs/<name>` only), `definitions`/`$defs`, item and code-point length bounds, `pattern` (compiled once per schema node with ECMAScript shorthand classes), numeric and exclusive bounds,
`enum`, `const`, and defaults. `format` is treated as a JSON Schema Draft 2020-12 annotation so
`schemars`-generated schemas register cleanly. Unsupported optional keywords (`anyOf`,
`oneOf`, `allOf`, `not`, `multipleOf`) and unknown keywords fail registration, with their location.
Legacy `parameters` are converted to whole JSON Schemas and compiled through the same validator at
registration (accepting harmless annotations during deserialization, rejecting unknown constraints,
and compiling `pattern` regexes once).

Use `registry.get_tool(name)` to export the authoritative whole schema. The `afd-schema` and
`afd-docs` bootstrap commands use that same schema. `command_to_mcp_tool` converts only a legacy
`CommandDefinition`; a definition obtained with `registry.get(name)` does not contain a separately
registered whole schema. Likewise, `SchemaInfo`/`McpTool` remain legacy typed representations;
consume whole-schema bootstrap output as JSON when its types exceed that representation.
TypeScript export of a whole schema includes its JSON source and a conservative `unknown` alias.

Explicit property `null` is validated and never replaced by a default. Missing properties receive
defaults at every present enclosing object; inserted defaults are used as-is, without validation,
stripping, or nested default expansion. Defaulted parameters are omitted from exported `required`.
A command with no legacy parameters now follows its advertised empty `properties`: it strips
object keys and rejects non-object input. Top-level `null` arguments normalize to `{}`. Applications
needing open payloads can register `{"type":"object","additionalProperties":true}`.

Validation reports every issue and suggestion line. Field lists and sibling issues may differ in
order from TypeScript; array item issues precede their bound issue and unknown-key issues follow
property issues. Legacy parameters and whole schemas share the same Zod-style issue wording. Whole-schema recursion has an
explicit 128-level validation guard, reported as a validation error. The vector loader checks every
required-subset case through registry execution and verifies unsupported optional cases fail
registration; it preserves duplicate issues when comparing across languages.

`execute_batch_with_context` runs every batch entry through the same path, with the caller's
context and the request's `context` entries in `CommandContext::extra`. Commands can also declare
`requires` and `contexts` metadata. Registration takes `&self`, so the bootstrap commands
(`afd-help`, `afd-docs`, `afd-schema`) can be registered into the registry they describe.

```rust
use afd::{
    register_bootstrap_commands, success, CommandContext, CommandDefinition, CommandHandler,
    CommandInterface, CommandParameter, CommandRegistry, CommandResult, ExposeOptions,
};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::sync::Arc;

struct CreateTodo;

#[async_trait]
impl CommandHandler for CreateTodo {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        success(input)
    }
}

#[tokio::main]
async fn main() {
    let registry = Arc::new(CommandRegistry::new());
    registry
        .register(
            CommandDefinition::new(
                "todo-create",
                "Create a todo",
                vec![
                    CommandParameter::required_string("title", "Todo title"),
                    CommandParameter::optional_string("priority", "Priority")
                        .with_enum(vec![json!("low"), json!("high")])
                        .with_default(json!("low")),
                ],
                CreateTodo,
            )
            .with_expose(ExposeOptions::new().with_mcp(true))
            .with_requires(["todo-list"]),
        )
        .unwrap();
    register_bootstrap_commands(&registry).unwrap();

    let invalid = registry.execute("todo-create", json!({"title": 42}), None).await;
    let error = invalid.error.unwrap();
    assert_eq!(error.code, "VALIDATION_ERROR");
    assert_eq!(error.message, "Input validation failed");
    assert_eq!(
        error.suggestion.as_deref(),
        Some("title: Invalid input: expected string, received number. Expected fields: priority, title")
    );

    let mcp = CommandContext::new().with_interface(CommandInterface::Mcp);
    let created = registry
        .execute("todo-create", json!({"title": "Buy milk", "typo": 1}), Some(mcp.clone()))
        .await;
    // The default is filled in and the undeclared key is dropped.
    assert_eq!(created.data.unwrap(), json!({"title": "Buy milk", "priority": "low"}));

    let help = registry.execute("afd-help", json!({}), Some(mcp)).await;
    assert_eq!(help.data.unwrap()["total"], 4); // todo-create and the three bootstrap commands
}
```

## Private in-process approvals

`DirectClient::new(Arc<CommandRegistry>)` provides agent-facing `call`. Configure
`with_on_approval_needed(Arc::new(|request| Box::pin(async move { ... })))` in trusted host
code: only `Ok(true)` permits one retry; errors or panics return the original hold.
`DirectApprovalRequest` contains command, input, summary, expiry, rejection metadata and the
`approval_id` the call's approval summary will carry, never a token. Credentials stay out of result observers and journals. Caller-supplied
approval is ignored, and `CommandContext::with_timeout` covers both attempts and the decision.
Dropping the call cancels the flow. Raw registry execution remains a trusted host token API.
`with_interface(CommandInterface::Cli)` runs every call as another interface than the default
`Agent`: which commands it may run, and which an unknown name's suggestions list, follow
`expose` for that interface. This client does not add a pipeline client or remote transport.

## Features

- `native` (default) - Deadlines through `tokio::time::timeout`: command timeouts
  (`CommandContext::timeout_ms`), batch `timeout` and pipeline `timeoutMs`; with `journal-file`,
  `AsyncFileJournalSink`. It enables Tokio's `time`, `rt` and `sync` features (no runtime of its
  own); the application provides the runtime, with its time driver enabled (for example
  `#[tokio::main]`).
- `wasm` - Browser WebAssembly (`wasm32-unknown-unknown`). Durations are measured with
  [`web-time`](https://crates.io/crates/web-time), because `std::time::Instant::now()` traps on that
  target (chosen by target, without this feature). The feature draws random bytes from
  `crypto.getRandomValues` (`getrandom`'s `wasm_js` backend) for every call's dispatch id and for
  `approval`; without it a call on that target has no dispatch id. Build with
  `--no-default-features --features wasm`; CI runs
  `cargo check --target wasm32-unknown-unknown --no-default-features --features wasm,approval`.
- `frontmatter` - `afd::frontmatter::parse`, the YAML frontmatter reader (`saphyr-parser`) that
  `server` uses for a skill's `SKILL.md`: a first line `---`, one YAML 1.2 core-schema mapping (no
  tags, anchors or aliases; `2026-11-01` stays a string), a line `---`. It tells **no frontmatter**
  (`Ok(None)`) from **malformed** frontmatter (a typed `FrontmatterError`), returns the body's byte
  offset and line, and sets no size cap: cap the input first. It works without the MCP server
  (`default-features = false, features = ["frontmatter"]`).
- `journal-file` (default) - `FileJournalSink`, a command journal in a JSON Lines file, through
  blocking `std::fs` (with `native`, `AsyncFileJournalSink` runs it on Tokio's blocking pool). The rest of the journal (entries, `MemoryJournalSink`, recording, replay) is in
  every build, WebAssembly included.
- `journal-file-shared` - `FileJournalSink::shared`: several sinks and processes append to one
  journal file under an exclusive OS file lock (`lock`, `append_locked`, `JournalFileLock`), reading
  the last `seq` from the end of the file instead of caching it and keeping the open file handle
  between appends (reopening whenever the path is rotated, replaced, or deleted). **It needs Rust
  1.89** (`std::fs::File::lock`); the rest of the crate keeps the 1.85 minimum. Local file systems
  only.
- `approval` (default) - The approval middleware (`create_approval_middleware`): a command whose
  `ApprovalPolicy` holds the call fails with `APPROVAL_REQUIRED` and an HMAC-SHA256 token bound to
  the command, the validated input and the actor, until trusted code retries it with
  `CommandContext::with_approval(token)` (`spec/approvals.md`). By default
  (rule 6), `APPROVAL_REQUIRED` leaves `details.approvalToken` out on MCP calls
  (`CommandInterface::Mcp`) for non-approvers and includes it elsewhere; call
  `with_include_token(true)` to opt in on MCP calls or `with_include_token(false)` to
  omit it everywhere. Tokens verify
  across TypeScript and Rust. Policies themselves (`CommandDefinition::with_approval`,
  `_meta.approval`) need no feature, and hold without it: `CommandRegistry::execute` runs a
  command whose policy is neither unset nor `NotRequired` only when an approval step admitted that
  call (one dispatch, on the input it decided on), and answers `APPROVAL_UNAVAILABLE` before the
  handler otherwise, so add any retrying middleware before the approval middleware. The middleware
  decides from the policy of the command each call runs; its commands list is optional
  (`ApprovalMiddlewareOptions::from_secret`). Add one approval middleware per registry: a second
  one none of whose policies gate a command admits nothing, so the first one's admission decides,
  but two that both gate a command's own policy each ask for it (a `DirectClient` approval is taken
  by the first, and the second holds the call again). With `wasm`, the token nonce comes from
  `crypto.getRandomValues`. Behind the MCP server, the middleware also accepts relay evidence
  from a host's `HumanRelay` (below) once, and `with_relay(ApprovalRelay::McpElicitation)` asks
  the human behind an MCP client with a form elicitation instead of failing a call to one command,
  and once, up front, for every gated step of an `afd-batch` or `afd-pipe`
  (`spec/approvals.md`, "Asking the human over MCP"); neither issues a token. A client the
  server names with `McpServer::with_approver` gets the token instead, and carries it back in
  `_meta["dev.afd/approval"]` on a one-command 2026-07-28 retry, bound to its principal binding
  ("Approval evidence from an approver client"); `afd::approval_display` (no feature) says whether
  a person can be shown a held call's input in full.

  `with_on_approval_accepted(|summary, dispatch_id| ...)` is called, and awaited, each time the
  middleware admits a held call, before the next link (`spec/approvals.md`, "The approval
  summary"): an accepted token (`via: token`, an approver's carried token included), a
  `DirectClient` approval (`direct`), an answer over the form relay (`elicitation`, once per gated
  step of an up-front `afd-batch` or `afd-pipe`) or relay evidence (`relay`). It gets an
  `ApprovalSummary` (`via`, `command`, `input_digest`, `approval_id`, and `issued_at` and
  `expires_at` when the evidence carries them; it serializes as the spec's object and holds no
  token, nonce or decision id) and the call's `context.dispatch_id()`, so a host can file the
  approval beside its own record of the call. An `Err` fails the call with
  `COMMAND_EXECUTION_ERROR` ("An internal error occurred") before the handler, and the evidence
  stays spent. `afd::approval_id(key)` is the id of an approval whose single-use key is `key`: the
  token's nonce, the hold's nonce, or `relay:<decisionId>`; `ApprovalRequest::approval_id` (the
  `with_on_approval_required` request) and `DirectApprovalRequest::approval_id` carry the id a held
  call's token will have, so the surface that asks the person can keep it beside them.
- `server` - An MCP server for a `CommandRegistry` (`afd::server::McpServer`), built on the official
  MCP Rust SDK ([`rmcp`](https://crates.io/crates/rmcp), re-exported at `afd::server::rmcp`). One
  Streamable HTTP endpoint (`streamable_http_service` / `try_streamable_http_service`, returning
  `afd::server::McpHttpService`, a `tower` service to mount at `/mcp`) or one stdio connection
  (`serve_stdio`) serves MCP 2026-07-28 statelessly (per-request `_meta`, `server/discover`, the
  `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers) and 2025 clients that open with
  `initialize`. Only MCP-exposed commands are listed or callable; unknown and unexposed tools return a
  `COMMAND_NOT_FOUND` result. `HttpOptions` sets the accepted `Host` names and browser `Origin`s (any
  other `Origin` is refused) and the body cap. `with_tool_strategy` selects TypeScript's individual
  (default), grouped, lazy or hybrid tool list; every strategy serves the meta-tools `afd-call`,
  `afd-batch`, `afd-pipe`, `afd-discover` and `afd-detail` through the same exposure, context,
  confirmation and middleware path as a command's own tool. `ToolStrategy::Hybrid` with
  `with_first_class_tools(["todo-list", ...])` lists the five meta-tools, the context tools when
  contexts are configured, then at most 8 command tools, in one fixed list that never varies by
  context (`ttlMs` keeps its 300,000 default; a first-class call outside the active context answers
  `COMMAND_NOT_IN_CONTEXT`); the set is checked when the server starts (`McpServer::validate`,
  which `serve_stdio` and `try_streamable_http_service` run, and `streamable_http_service` panics
  on). `afd-help` reports `toolStrategy`, and on a hybrid server `firstClassTools` and each
  command's `firstClass`. `with_contexts` scopes commands by
  context: `_meta["dev.afd/context"]` per MCP 2026-07-28 request, one stack per 2025 stdio
  connection. Every tool result on every route carries the whole result as `structuredContent`
  too, and under the individual strategy a command with `returns` advertises a top-level
  `outputSchema` (`with_advertise_output_schema(false)` turns that off). `with_context_hook` sets
  the per-request context, such as the actor, from the transport (HTTP headers or request
  extensions; nothing on stdio) and may refuse a request; it runs once per call on every route,
  before the active context is applied, and is trust-bearing, so read the
  `afd::server::context_hook` docs. The registry's declared context fields reach every
  `tools/call` from `params._meta[field.meta]` on both eras and both transports (a name the context
  hook set wins; undeclared keys are dropped; `tools/list` never varies by them), and
  `server/discover` lists them under `_meta["dev.afd/context-fields"]`. `with_resources` and
  `with_skills` serve MCP resources and the Skills extension (below), and
  `with_resource_subscriptions(ResourceSubscriptionOptions)` opts into MCP resource subscriptions
  (`spec/resource-subscriptions.md`, `resource-subscriptions` `1.0`) over modern `2026-07-28`
  Streamable HTTP SSE (`subscriptions/listen`) and dual-era stdio (`serve_stdio` / `serve_io`).
  `with_server_card(ServerCard)`
  opts into serving a SEP-2127 MCP Server Card (`spec/server-card.md`) at `<mcp-path>/server-card`
  (`GET`, `HEAD`, `OPTIONS` with `application/mcp-server-card+json`, CORS headers, SHA-256 `ETag`
  and `304`, behind `Host` validation and the body cap; off by default; call
  `McpHttpService::with_nested_mount` when mounted behind a prefix-stripping router; sibling
  public discovery routes can reuse `PublicDocument`, `reject_disallowed_host`,
  `reject_disallowed_host_strict`, `reject_oversized_body`, `compute_etag`, `etag_matches_bytes`,
  `apply_public_cors_headers`, and `plain_text_error` from `afd::server`). `with_instances(ServerInstances::Single | Multiple)`
  makes per-process confirmation keys (`with_confirmations_key` / `with_confirmation_key`) and
  in-memory approval nonce stores (`ApprovalMiddlewareOptions::with_nonce_store`, seen directly or
  inside `compose_middleware`) explicit: `Multiple` fails `validate()` (and every serve helper)
  when an active per-process default is missing, omitted logs one warning per process to stderr
  when starting HTTP (`Single` silences it), and stdio logs nothing. For Rust host embedders
  managing custom transports, multi-instance serving leases, or graceful drain, `for_new_connection`
  clones a server with an isolated context stack and connection id; `with_task_clock` assigns a
  dedicated task-scheduling clock; `with_task_guard`, `with_request_guard` and `with_serve_guard`
  compose (stack) lifecycle guards across `serve_stdio`, `try_streamable_http_service`, connected
  non-HTTP transports, every `ServerHandler` request and every background task runner (propagating
  all active guards via `current_lifecycle_guard` / `scope_lifecycle_guard` and
  `CommandContext::lifecycle_guard`); and `cancel_running_tasks` cancels active tasks on shutdown
  (these are Rust host-embedding APIs rather than wire-contract additions). **The `server` feature
  needs Rust 1.88** (`rmcp`'s minimum); the rest of the crate keeps the 1.85 minimum.
- `server-auth` - MCP authorization over HTTP (`afd::server::auth`, `spec/authorization.md`):
  the server becomes an OAuth 2.1 protected resource. `McpServer::with_authorization` takes the
  RFC 9728 metadata (`ProtectedResource`), a `TokenVerifier` (AFD's `JwtVerifier`, which verifies
  RFC 9068 JWT access tokens by every rule of M3 in its own code and uses `jsonwebtoken`'s
  `aws-lc-rs` backend only for the signature, with each issuer's keys from a `KeySource`:
  `StaticKeys` for a fixed JWKS, or `JwksKeySource`, which caches the JWKS the host's
  `JwksLoader` fetches, as TypeScript's `jwksKeySource` does, since AFD opens no socket; or a
  host verifier for introspection, with `check_introspection`), the required scopes, an optional
  `ScopeResolver` and list filtering; `McpServer::authorized_http_service(HttpOptions)` builds
  the Streamable HTTP service behind its bearer layer, which serves the metadata (and any
  configured `ServerCard` without requiring a token, behind `Host` checks via
  `BearerLayer::with_allowed_hosts`), refuses
  requests with the exact 401 and 403 answers, decides every command a `tools/call` names before
  dispatch, and admits the verified `Credentials` while stripping the token. A host whose own
  layer admits credentials instead (`Authorization::admit`) runs the same decision before
  dispatch with `McpServer::pre_dispatch_check`, optionally with its own challenge scheme
  (`ScopeChallenge`). A server with authorization fails closed on any request whose credentials
  its own layer did not admit, and on any transport but stdio (`serve_stdio`) unless the host
  marks it trusted (`with_trusted_transport`). A resolver is asked again at execution on the
  validated input. Implies `server`; needs Rust 1.88. A command's `scopes`
  (`CommandDefinition::with_scopes`, reported in `_meta` and `afd-detail`) and `Credentials` need
  no feature.

```rust,ignore
use afd::server::auth::{
    Authorization, JwtIssuer, JwtVerifier, ProtectedResource, SigningAlgorithm, StaticKeys,
    TokenRules,
};
let resource = "https://todo.example.com/mcp";
let keys = StaticKeys::from_jwks(&jwks)?; // a fixed JWKS document
// Or cache what the host fetches: `JwksKeySource::new(loader, JwksKeySourceOptions::default())?`,
// where `loader` is a `JwksLoader` (any `Fn(&str) -> impl Future<Output = Result<Value, E>>`).
let issuer = JwtIssuer::new("auth", "https://auth.example.com", [SigningAlgorithm::ES256], keys)?;
let verifier = JwtVerifier::new(TokenRules::new(resource)?, vec![issuer])?;
let metadata = ProtectedResource::new(resource, ["https://auth.example.com"])?
    .with_scopes_supported(["todo:read"])?;
let server = McpServer::new(registry, "todo", "1.0.0").with_authorization(
    Authorization::new(metadata, verifier)?.with_required_scopes(["todo:read"])?,
);
// Mount it where it receives `/mcp` and `/.well-known/oauth-protected-resource/mcp`.
let service = server.authorized_http_service(HttpOptions::default())?;
```

A command that only the host can confirm, because only the host can prove a person decided,
declares `with_confirmation_mode(CommandConfirmationMode::HostVerified)` (`confirmationMode:
"host-verified"`). Over MCP the server then never sends a form for it and never accepts an
acknowledgement or a form answer, whatever `with_confirmations` says, `Off` included: only the
host's `HumanRelay` confirms it, and without one every call is `CONFIRMATION_REQUIRED`
(`spec/confirmations.md`, "Host-verified confirmation"). Only a call to that one command on an
MCP 2026-07-28 request is relayed. The relay gets the digest of the validated input
(`afd::input_digest`), answers with a URL the person opens, and decides on the retry; once it
returns `Approved`, the command runs, and its approval policy is satisfied by the same decision,
once:

```rust,ignore
use afd::server::{HumanRelay, McpServer, RelayCall, RelayOutcome, RelayPrompt};

struct PersonPage; // the host's page, where the person signs in and decides

#[async_trait::async_trait]
impl HumanRelay for PersonPage {
    async fn begin(&self, call: &RelayCall) -> Result<RelayPrompt, afd::CommandError> {
        // Record a pending decision for call.command, call.input_digest and
        // call.principal_binding(), and seal a state that binds them (at most 24 hours).
        Ok(RelayPrompt::new("https://host.example.com/decide/d-1", "Open the link to decide", state))
    }
    async fn resume(&self, state: &str, call: &RelayCall) -> RelayOutcome {
        // Verify the state against this call; `Approved` at most once per decision.
        RelayOutcome::Approved { decision_id: "d-1".into() }
    }
}

let server = McpServer::new(registry, "todo", "1.0.0").with_human_relay(PersonPage);
```

A client without URL-mode elicitation is never sent the link. By default its call is
`CONFIRMATION_REQUIRED`. A relay that keeps a list of the person's pending decisions can implement
`HumanRelay::pending_list` instead. It returns `PendingListOutcome::Pending(RelayPending::new(id, url,
list))`, which the agent is told to pass on to the person, or `Approved` once the person has
decided, after which the same call runs (`spec/confirmations.md`, "The pending list"). No state
travels, so the relay's lookup must bind the command, the input digest and
`RelayCall::principal_binding()`.

A command that outlives a request declares `with_task(TaskSupport::Optional)` (or `Required`;
`task` in `_meta` and `afd-detail`), and the server then serves it as an MCP task under the Tasks
extension, `io.modelcontextprotocol/tasks` (`spec/tasks.md`). Only a call to
that one command on an MCP 2026-07-28 request that declares the extension in its `_meta` becomes
a task; otherwise `Optional` runs inline and `Required` is JSON-RPC `-32021`, and an `afd-batch` or
`afd-pipe` step naming a `Required` command fails the whole request. A task command that also
declares `confirm_prompt`, an approval policy or a `confirmation_mode` asks its person through
`input_required` and `tasks/update` (`tasks` profile 1.1, `spec/tasks.md`, "Asking a person in a
task"). The server asks when `TaskOptions::with_allow_input` says so or, left unset, when its task
store keeps a task's input (`TaskStore::keeps_input`, `true` for the default `InMemoryTaskStore`,
`false` by default for a custom store). A server that asks advertises `tasks` at 1.1 in
`_meta["dev.afd/contract"]`; one that does not follows 1.0, advertises it at 1.0, sends its store no
input changes and refuses to serve a gated task command. A custom `TaskStore` that returns `true`
from `keeps_input`, or is used with `with_allow_input(true)`, must persist the new `TaskRecord`
fields (including `input_snapshot`), apply every `TaskChange` variant as `TaskRecord::apply` does,
and override `apply_update` for atomic answers. `CommandRegistry::set_allow_task_input(false)`
refuses gated task commands at registration.
The task's owner is the call's principal binding; `tasks/get`, `tasks/update` and `tasks/cancel`
answer anyone else, an expired task and an unknown id alike with `-32602` "Task not found". The
handler runs on a fresh context with a `CancellationSignal` (`context.cancellation()`) that fires on
`tasks/cancel`, when the task's `max_run_ms` execution budget ends (default 1 hour; completes with
`TIMEOUT`), at its `ttlMs` and at the token's `expiresAt` (then the task completes with
`TASK_TOKEN_EXPIRED`, not retryable as it is for a mutation that may have run); the server stops
the handler then, at its next `.await`. Finished tasks stay readable for `ttl_ms` (default 1 hour)
after reaching a terminal status, with `ttlMs` starting at `max_run_ms + ttl_ms` and tightening on
completion to `(finished_at - created_at) + ttl_ms` (capped at token expiry plus grace when set).
`context.report_progress("indexing")` sets the task's `statusMessage`. The default store is in
memory, for one process, and bounded (32 tasks per owner, 256 in all, dropping finished tasks to
make room; at most 64 running per process); a host with several processes supplies a shared
`TaskStore`. A server creates tasks only for callers it can tell apart: over stdio always, over
HTTP only with authorization (`server-auth`) or with
`TaskOptions::with_callers_identified_by_hook()` and a context hook that maps every distinct
caller to a distinct actor. Otherwise it does not declare the extension, `Optional` runs inline
and `Required` fails with `UNAUTHORIZED`.

```rust,ignore
use afd::server::{InMemoryTaskStore, McpServer, TaskOptions};
use afd::{CommandDefinition, TaskSupport};

registry.register(
    CommandDefinition::new("sources-sync", "Sync the sources", vec![], SyncSources)
        .with_task(TaskSupport::Optional),
)?;
let server = McpServer::new(registry, "todo", "1.0.0")
    .with_task_store(InMemoryTaskStore::with_limits(8, 64)) // or the host's shared store
    .with_task_options(
        TaskOptions::new()
            .with_ttl_ms(15 * 60 * 1000)
            // Optional: end a task's TTL at its starting token's `exp`. By default a finished
            // result outlives the token, for its owner, until the TTL ends (`spec/tasks.md`).
            .with_ttl_capped_at_token_expiry(0),
    );
```

`with_resources(provider)` and `with_skills(catalog)` serve MCP resources and the Skills extension
(`spec/mcp-resources.md`). A provider lists `ResourceEntry` values, reads their content, and may
declare fixed RFC 6570 `ResourceTemplate` values through `ResourceProvider::templates` (frozen when
attached and checked by `McpServer::validate`); a `SkillCatalog` is a checked, fixed set of Agent
Skills whose files are served as `skill://` resources and through `skills/list` and `skills/get`:

```rust,no_run
# #[cfg(feature = "server")]
# async fn run() -> Result<(), Box<dyn std::error::Error>> {
use std::sync::Arc;
use afd::server::{McpServer, ResourceEntry, Skill, SkillCatalog};
use afd::CommandRegistry;

let catalog = SkillCatalog::new(vec![Skill::new("hello-greeting")
    .with_file(
        "SKILL.md",
        "---\nname: hello-greeting\ndescription: Greet a person by name.\n---\n\nCall hello-greet.\n",
    )])?;
let notes = vec![ResourceEntry::new("file:///notes.txt", "notes")
    .with_mime_type("text/plain")
    .with_text("Remember the milk.")];
McpServer::new(Arc::new(CommandRegistry::new()), "my-app", "1.0.0")
    .with_resources(notes)
    .with_skills(catalog)
    .serve_stdio()
    .await?;
# Ok(())
# }
```

A command may carry extra tool `_meta` (`CommandDefinition::with_tool_meta("dev.umbel/origin", ...)`,
or the MCP Apps key `ui`), and `CommandRegistry::register_with_schemas(command, validation,
advertised)` advertises one input schema while validating with another.

Builds without `native` reject deadline options with `UNSUPPORTED_OPTION` before invoking any
command. Execution without a deadline remains available. Parallel pipelines and pipeline steps with
`stream: true` are currently rejected with `UNSUPPORTED_OPTION` in every build, before any step
runs; batch concurrency is supported through `parallelism`.

## License

MIT
