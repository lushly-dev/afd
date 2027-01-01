# afd-cpp

The C++20 implementation of [AFD (Agent-First Development)](../../README.md). The [proposal](../../docs/features/complete/cpp-support/proposal.md) records the design decisions, and the [work plan](../../docs/features/complete/cpp-support/work-plan.md) records how each phase was built.

> **Status: v0.3.0 released.** The library is feature-complete for v0.3: the wire types, the validating `CommandRegistry`, middleware, `DirectClient`, batch, pipeline and stream execution, and the opt-in `afd::mcp_stdio` server. The [C++ todo backend](../examples/todo/backends/cpp/README.md) passes the conformance suite, `alfred parity` tracks the API, and the package installs with a CMake config. The current release is [cpp-v0.3.0](https://github.com/lushly-dev/afd/releases/tag/cpp-v0.3.0), implementing AFD contract `1.0-rc`; earlier releases were [cpp-v0.2.0](https://github.com/lushly-dev/afd/releases/tag/cpp-v0.2.0) and [cpp-v0.1.0](https://github.com/lushly-dev/afd/releases/tag/cpp-v0.1.0).

## Design in brief

- **Host-agnostic:** no dependency on any engine, framework or async runtime. Hosts build their own integration on the public API.
- **One runtime dependency:** [nlohmann/json](https://github.com/nlohmann/json), 3.11 or later. A host's own copy is used when `find_package(nlohmann_json)` finds one; otherwise 3.12.0 is downloaded and hash-verified.
- **Embeddable:** builds and passes its tests with exceptions and RTTI off, as a unity build, and with the common `min`/`max`, `interface` and `check`/`verify`/`require` macros defined.
- **WebAssembly:** builds with Emscripten, and the tests run under Node.

## Commands

```cpp
#include <afd/afd.hpp>

auto registry = std::make_shared<afd::CommandRegistry>(
    afd::CommandRegistryOptions{.middleware = afd::default_middleware()});

auto error = registry->register_command(afd::CommandDefinition{
    .name = "todo-create",
    .description = "Create a todo",
    .input_schema = afd::Json::parse(R"({"type": "object",
        "properties": {"title": {"type": "string", "minLength": 1}}, "required": ["title"]})"),
    .handler = [](const afd::Json& input, afd::CommandContext&) {
        return afd::success({{"title", input["title"]}}, {.reasoning = "Created"});
    },
    .mutation = true,
});

afd::CommandResult result = registry->execute("todo-create", {{"title", "Buy milk"}});

afd::DirectClient agent(registry);          // an in-process agent: sees only commands exposed to it
afd::CommandResult typo = agent.call("todo-crate");  // UNKNOWN_TOOL with "Did you mean 'todo-create'?"
```

- **Dispatch order.** `execute` follows the TypeScript engine: lookup, exposure, context, validation, middleware, handler, metadata, `on_command`. Errors carry the TypeScript codes and text. `list_by_tags(tags, TagMatchMode::all | any)` filters registered commands by tags, and `afd/middleware.hpp` provides `default_middleware`, `compose_middleware`, `create_retry_middleware`, `create_rate_limit_middleware` and `create_telemetry_middleware` (`afd/telemetry.hpp`).
- **Input schemas.** These are JSON Schema; `afd/schema.hpp` lists the supported subset. An unsupported keyword fails registration, so a schema is never silently under-enforced. The shared validation vectors cover every supported case and verify explicit registration rejection for optional keywords outside the subset. Error field lists and sibling issues compare as duplicate-preserving multisets, following `spec/validation.md`; `afd::Json` retains structural equality independent of object key order.
- **Handlers are synchronous.** A timeout is a deadline on `context.cancellation` for the handler to poll, plus a TIMEOUT result for a late finish. Nothing is interrupted.
- **Names that differ from TypeScript:** `requires` is `prerequisites` (a C++20 keyword), and the context's `interface` is `surface` (a `<windows.h>` macro).

## Batches, pipelines and streams

```cpp
auto batch = registry->execute_batch(afd::Json::parse(R"({"commands": [
    {"command": "todo-create", "input": {"title": "a"}},
    {"command": "todo-create", "input": {"title": "b"}}], "options": {"stopOnError": true}})"));

auto pipeline = registry->execute_pipeline(afd::Json::parse(R"({"steps": [
    {"command": "todo-create", "input": {"title": "Buy milk"}, "as": "created"},
    {"command": "todo-get", "input": {"id": "$steps.created.id"}}]})"));

std::vector<afd::StreamChunk> chunks = registry->execute_stream("todo-list");
```

- **Semantics** follow `packages/core/src/command-execution.ts` and `pipeline-executor.ts`. Pipeline references follow [`spec/pipeline-variables.md`](../../spec/pipeline-variables.md), and results match the TypeScript-generated vectors in `spec/vectors`.
- **Concurrency.** Pass `CommandRegistryOptions{.runner = std::make_shared<afd::ThreadTaskRunner>()}` for real batch parallelism; handlers must then be thread-safe. The default `InlineTaskRunner` runs commands one at a time. `ThreadTaskRunner` joins all started workers on every exit path. With exceptions enabled, task exceptions are rethrown on the caller after all tasks finish; thread-start exceptions propagate after joining the workers already started.
- **Deadlines are cooperative.** A handler sees the deadline on `context.cancellation`, and a late finish is reported as BATCH_TIMEOUT or PIPELINE_TIMEOUT. Nothing is interrupted. Observed caller cancellation prevents queued batch commands and pipeline steps from starting; their errors are COMMAND_CANCELLED, and pipeline steps are skipped. Inflight handlers keep their actual outcomes and can poll the inherited cancellation token.
- **Opt-in atomic batches** ([`spec/atomic-batch.md`](../../spec/atomic-batch.md)). Setting `BatchOptions::atomic = true` validates every entry up front, runs entries sequentially (effective concurrency 1 even if `parallelism` > 1), and rolls completed mutating entries back in reverse order via `undoCommand`/`undoArgs` as ordinary calls (skipping only entries explicitly marked `mutation = false`, stopping at the first undo failure, missing undo or entry the idempotency step replayed, and reporting `summary.atomic`, `summary.rolledBack`, and `summary.notRolledBack`). When an entry is still running in another call under the same idempotency key, nothing is undone (A14). `afd::mcp::StdioServer` advertises `"atomic-batch": { "version": "1.0" }` in `_meta["dev.afd/contract"].profiles` and `options.properties.atomic` on `afd-batch`; older hosts without either signal may ignore unknown options, so clients must check support before sending `atomic: true`.

## Journal and replay

```cpp
auto journal = std::make_shared<afd::MemoryJournalSink>(); // or afd::FileJournalSink("s.jsonl")
afd::CommandRegistry registry({.middleware = {afd::create_journal_middleware(journal)}});
// ... calls ...
std::string jsonl = afd::serialize_journal(*journal->read());

auto entries = afd::parse_journal(jsonl);
afd::ReplayReport report = afd::replay_journal(fresh_registry, *entries);
```

- **Format and rules** are [`spec/journal.md`](../../spec/journal.md); `tests/journal_wire_test.cpp` records the session in `spec/wire/journal.jsonl`, compares it entry for entry, and replays the file to `same`.
- **No secrets from the context.** An entry keeps the actor, the surface, the trace ID and the declared context fields marked `journal` (below); `contextDigest.hash` covers those and the names of the other members, never their values. Inputs and results are kept as they are. A command that takes or returns a secret sets `CommandDefinition::secret`, and the journal never records a call to it unless it was also given `redact`, whatever `filter` says; `redact` gets `JournalRedactInfo::secret` with each record (unset in a `DirectClient`'s own middleware, where the declaration cannot be read and nothing is recorded without `redact`). An unrecorded secret call inside a recorded one reads off the parent's tape, which is marked truncated. The default `filter` also skips commands named `auth-*`.
- **The tape** holds every `steady_ms`, `wall_ms` and `random->next()` value the handler and the registry's timing read, so add the middleware last. Replay feeds it back and reports each entry as `same`, `different` (with paths) or `error`.

## The dispatch id

Every call `CommandRegistry::execute` runs gets its own id in `context.dispatch_id` before any check ([`spec/dispatch.md`](../../spec/dispatch.md#the-dispatch-id), I1 to I4): each call, batch item, pipeline step and command a handler runs through the registry, the outer call keeping its own. A host that keeps its own record of a call (an intent written before the handler, the approval that admitted it, the outcome) keys it by `context.dispatch_id.value()`.

- **128 bits from `std::random_device`**, as 22 characters of unpadded base64url, never from `context.random`, so a journal's tape is unchanged. `CommandRegistryOptions::random_bytes` supplies another secure generator where the platform's cannot be trusted (MinGW's libstdc++ before GCC 9.2); it returns false when it cannot, and the call then fails with `COMMAND_EXECUTION_ERROR` before any check, as it does when the source throws. It returns a `bool` while `ApprovalMiddlewareOptions::random_bytes` returns nothing, so one generator serving both needs a small adapter, such as `[&fill](std::uint8_t* out, std::size_t size) { fill(out, size); return true; }`. The default constructs a `std::random_device` for each call, which costs a few system calls per dispatch; a host that dispatches at a high rate can supply a cheaper secure generator.
- **No code outside the engine can change it.** `DispatchId` has no setter, assigning to it (or to the context holding it) leaves it as it was, and a copy has none: a copy of a context is not the dispatch, so a handler that runs another command's handler itself, with a copy of its context, passes on no id. Every middleware, `compose_middleware`'s parts included, and the handler read the same value, a retry included.
- **Nowhere else.** It is not on the result, not in a journal entry and not among the context digest's `keys`. `dispatchId` and `dispatch_id` are reserved context field names, and a caller's `extra` value under either is removed before the call runs.

## Declared context fields

```cpp
auto registry = afd::CommandRegistry::create({
    .middleware = {afd::create_journal_middleware(journal)},
    .context_fields = {
        {.name = "scope", .meta = "dev.example/scope", .schema = scope_schema, .journal = true},
        {.name = "locale", .meta = "dev.example/locale", .schema = {{"type", "string"}}},
    }});
if (!registry) { /* registry.error() names the field */ }

afd::CommandContext context;
context.extra["scope"] = {{"project", "p-1"}};   // a host's MCP loop reads it from _meta["dev.example/scope"]
(*registry)->execute("todo-list", {}, context);
```

- **Rules** are [`spec/context-fields.md`](../../spec/context-fields.md). `create` refuses an empty, reserved or repeated name, a `meta` key without a reverse-DNS prefix (or with `dev.afd/`, `mcp` or `modelcontextprotocol`), a repeated `meta` key and an unsupported schema. A registry constructed directly with such a declaration fails every call with INTERNAL_ERROR.
- **Validated on every call**, after the input and before middleware: the handler sees the schema's output in `context.extra[name]`, and an invalid value or a missing required one fails with VALIDATION_ERROR (`details.field`, `details.meta`, `details.errors`). A JSON `null` counts as no value, and `required` is not enforced for `afd-*` commands.
- **The journal** keeps the values of fields declared `journal` in the entry's `context` (a value over 4096 bytes of canonical JSON, or one holding a non-finite number, which has no canonical form, is named in `contextOmitted` instead); the registry tells the journal middleware which fields those are. `replay_journal` restores them, and notes a field the registry no longer declares and each omitted one.

## Approvals

For agents, use `DirectClient` with `DirectClientOptions::on_approval_needed`. Its
`DirectApprovalRequest` contains command, input, summary, expiry, rejection reason and
cancellation, never the credential. Only a true answer enables one private retry. Public
call/pipe contexts cannot approve, and held results, observers and journals contain no token.
The synchronous hook must cooperate with `request.cancellation`; a late answer never retries.
The raw registry example below is a trusted host API for out-of-band approval handling.

```cpp
afd::CommandDefinition remove{.name = "todo-delete", /* ... */ .approval = afd::ApprovalDecision::required};
auto approval = afd::create_approval_middleware(
    {.secrets = {secret_from_environment}}); // at least 32 bytes, no default
if (!approval) { /* approval.error() says why */ }
afd::CommandRegistry registry({.middleware = {*approval}});

auto held = registry.execute("todo-delete", {{"id", 42}}); // APPROVAL_REQUIRED, details.approvalToken
// ... trusted surface code shows the summary; once a human approves, it (never the gated caller) retries:
afd::CommandContext context;
context.approval = held.error->details->at("approvalToken").get<std::string>();
registry.execute("todo-delete", {{"id", 42}}, context); // runs once
```

- **Rules** are [`spec/approvals.md`](../../spec/approvals.md) ("Approvals"). A policy is an `ApprovalDecision` or a function of the validated input and the context; anything but `not_required` holds the call.
- **A declared policy holds without the middleware.** The registry runs a command whose policy is not `not_required`, or that the middleware's `commands` list gates, only when the approval middleware admitted that call, once, for that command and validated input; otherwise it answers `APPROVAL_UNAVAILABLE` (`details.reason` `no-approval-step` or `admission-mismatch`) before the handler. Each batch item, pipeline step and nested call is checked on its own. Install middleware that retries or changes input before the approval middleware. A gate given only in the `commands` list holds even when middleware before the approval middleware calls it under another name; middleware is host code, and one that replaces `context.approval_admission` is not something the gate defends against, any more than other code in the process.
- **One approval middleware per registry** is the supported setup. A second admits only calls its own policies may gate, and every admission must match; two that both gate a command's own policy each ask for it. A call the middleware would hold whose input `canonical_json` cannot encode is answered `APPROVAL_UNAVAILABLE` with `details.reason` `input-not-canonical`, since no token can bind it. The middleware reads the policy of the command it runs; its `commands` option is optional, and a policy given there also holds.
- **Evidence comes from trusted code.** Only the surface sets `CommandContext::approval`, after a human approved; never copy it from tool arguments.
- **Tokens are TypeScript's**, byte for byte: HMAC-SHA256 over the command, keyed digests of `canonical_json(input)` and of the actor's kind, id and `on_behalf_of`, issue and expiry times and a random nonce. A token issued by a TypeScript server with the same secret verifies here, and the reverse. Single-use by default (`ApprovalReplay::within_ttl` allows reuse until expiry); share an `ApprovalNonceStore` between instances. Expiry uses the middleware's `clock`, never the context's.
- **HMAC-SHA256** is self-contained (on the SHA-256 the journal uses) and checked against the RFC 4231 vectors, so there is no crypto dependency. Nonces come from `std::random_device` unless `random_bytes` is set.
- **The approval summary** ([spec](../../spec/approvals.md#the-approval-summary)). `on_approval_accepted` is called when the middleware admits a held call (an accepted token, a `DirectClient` approval, an answer over the MCP relay, each gated step of an `afd-batch` or `afd-pipe` approved up front), before the next link runs, with an `ApprovalSummary` (`via`, `command`, `input_digest`, `approval_id`, and `issued_at` and `expires_at` when the evidence carries them) and the call's dispatch id. It holds no token, nonce or key. Return a message to refuse: the refusal is a middleware error (thrown as `std::runtime_error` with exceptions, otherwise reported as one), so the handler does not run, the call fails with `COMMAND_EXECUTION_ERROR`, `on_error` is told and `on_command` is not, whatever a middleware outside it returns (a retry that the hook admits is decided afresh); the token is already spent. `ApprovalRequest::approval_id` and `DirectApprovalRequest::approval_id` give the asking side the `approval_id` the summary will carry, and `afd::approval_id(nonce)` derives it from a token's `n`. C++ has no `HumanRelay`, so no summary says `relay`.

## MCP over stdio

`afd/mcp.hpp`, in `afd::afd`, turns a command into the MCP tool a client reads:
- `command_to_mcp_tool` gives `name`, `title`, `description`, `inputSchema`, `annotations` and the per-command `_meta` of [`spec/command-metadata.md`](../../spec/command-metadata.md#surfaces).
- `commands_to_mcp_tools` does the same for the commands exposed to MCP.
- `to_json` describes a command as afd-detail does.

The opt-in `afd::mcp_stdio` target (CMake option `AFD_BUILD_MCP_STDIO`, which needs `AFD_ENABLE_THREADS`) serves a registry over stdio. `afd::afd` itself stays transport-free.

```cpp
#include <afd/mcp_stdio.hpp>   // link afd::mcp_stdio

auto server = afd::mcp::StdioServer::create(
    registry, {.name = "notes",
               .version = "1.0.0",
               .confirmations = afd::mcp::ConfirmationMode::enforce});
if (!server) { /* server.error() says why */ }
(*server)->serve(std::cin, std::cout);
```

- **Both MCP eras on one connection.**
  - MCP 2026-07-28 requests are served from their own `_meta`, with `server/discover`, `resultType` and cache hints.
  - 2025 clients use `initialize` and `ping`.
- **Tool strategies** ([spec](../../spec/tool-strategies.md)): `StdioServerOptions::tool_strategy` is `individual` (the default, as in every language: one tool per command), `grouped` (opt-in: one tool per group taking `{ action, params }`), `lazy` (the context tools only) or `hybrid` (the context tools, then up to 8 `first_class_tools` in that order; see below). Every strategy lists the five meta-tools first: `afd-discover`, `afd-detail`, `afd-call`, `afd-batch`, `afd-pipe` (#533). `group_by` names a command's group; the default is its `category`, else its name's first segment. Only commands whose `expose.mcp` is true are listed or callable, and any of them can be called by its own name in every strategy. There is no HTTP transport.
- **Hybrid** ([spec](../../spec/tool-strategies.md#hybrid)). `ToolStrategy::hybrid` with `first_class_tools = std::vector<std::string>{"todo-list", "todo-create"}` lists the meta-tools, the context tools when contexts are configured, then those commands' own tools, exactly as `individual` lists them. The list is the same in every context (a first-class command outside the active context answers `COMMAND_NOT_IN_CONTEXT`), `ttlMs` defaults to 300000, and `listChanged` is false. `create` fails, naming the entry, when the set is missing, empty or given with another strategy, or when an entry is unregistered, not exposed to MCP, a meta-tool or context tool, repeated, or beyond `max_first_class_tools` (8); a bootstrap command may be first-class. `afd-help` reports `firstClassTools` and marks each with `firstClass: true`.
- **[Host filtering](../../spec/tool-strategies.md#host-filtering-of-command-lists).** Set `StdioServerOptions::is_command_listed` to a function taking `const CommandDefinition&` and `const CommandContext&`. The server runs `context_hook` on filtered `tools/list` requests as well as calls. Returning false or throwing omits that command from this listing, including discovery, detail and bootstrap descriptions. Modern `tools/list` then overrides every strategy’s TTL with zero and marks the result private. A caller who knows a name can still use it. Enforce access separately.
- **Meta-tools** ([`spec/meta-tools.json`](../../spec/meta-tools.json)): `afd-call`, `afd-batch`, `afd-pipe`, `afd-discover` and `afd-detail`, on every strategy, with TypeScript's definitions. Every route runs the same exposure, context, confirmation and validation checks as a command's own tool. Over MCP a command not exposed to it is answered exactly as an unknown one (`COMMAND_NOT_FOUND`, D4), and the suggestion points to `afd-discover`. A meta-tool's `meta` argument can carry `dev.afd/context` for clients that cannot set `_meta`.
- **Bootstrap commands.** `afd::register_bootstrap_commands(registry)` (`afd/bootstrap.hpp`) registers `afd-help`, `afd-docs` and `afd-schema`, which describe the commands exposed to MCP in the call's active context, themselves among them; served over MCP, `afd-help` reports the `toolStrategy`. With all three registered, `server/discover` says they describe the server. In process, an unknown command's suggestion points to `afd-help`.
- **Contexts** ([spec](../../spec/contexts.md#the-tool-strategies)).
  - Register `afd-context-list`, `afd-context-enter` and `afd-context-exit` with `afd::register_context_commands(registry, contexts)` (`afd/contexts.hpp`), then pass the same `contexts` in `StdioServerOptions::contexts`; `create` fails when the commands are missing or the two lists differ.
  - A 2025 connection keeps one context stack, which enter and exit change. A 2026-07-28 request names its context in `_meta["dev.afd/context"]`; the tools validate it and answer `persisted: false`, and an unknown name is invalid params (`-32602`).
  - Under `individual` and `grouped`, `tools/list` lists only the commands available in the active context. Under every strategy a call outside it fails with `COMMAND_NOT_IN_CONTEXT` before anyone is asked to confirm it. `ttlMs` is 0 with contexts under `individual` and `grouped` unless `tools_list_ttl_ms` says otherwise (`lazy` and `hybrid` do not vary by context and keep 300000), and `server/discover` says how to send a context.
- **Errors.** A command failure is a `CommandResult` with `isError: true`, never a JSON-RPC error.
- **Context.** Each call's context has `surface` MCP and an `agent` actor. `context_hook` adds what the host knows, such as the actor's id. Approval evidence never comes from the request.
- **Cancellation.** `notifications/cancelled` cancels the named call through `CommandContext::cancellation`, including a call still in the queue.
- **Confirmations** ([spec](../../spec/confirmations.md)).
  - With `confirmations` set to `enforce` or `require_human`, a command with `confirm_prompt` runs only after the person accepts a form elicitation, or, under `enforce` only, after an acknowledgement (`confirm: true` or `_meta["dev.afd/confirm"]`).
  - A 2025 connection is asked in band. A 2026-07-28 request gets `input_required` with a signed `requestState`, bound to the command, its input and the actor.
  - `afd-call` and grouped tools take a `confirm` boolean. A confirmation is bound to the command and its validated input, not the tool, so one the person gave for a call covers the same call through another route while it counts. `afd-batch` and `afd-pipe` take a `confirm` array of command names, and ask once, before any step runs, listing every gated step (every exposed command with a `confirm_prompt`, whatever the active context, since an earlier step can change it); that question's state is bound to the whole request and the caller.
- **Approvals over MCP** ([spec](../../spec/approvals.md#asking-the-human-over-mcp)).
  - Create the approval middleware with `.relay = afd::ApprovalRelay::mcp_elicitation`, and a held call is asked of the person in the same way. No token reaches the agent.
  - A call that needs both questions asks them in turn, and one state carries both answers.
  - Opt in only when the client application shows the question to a person.
  - `afd-batch` and `afd-pipe` are approved up front, as a whole or not at all ([spec](../../spec/approvals.md#one-approval-up-front-for-afd-batch-and-afd-pipe)): before any step runs, the person is asked once for every gated step, each shown with its validated input (a pipeline's `$input` resolved), and each runs once on its own approval. A gated pipeline step whose input reads an earlier step runs nothing (`input-not-known`), and so do more than 20 gated steps (`too-many-approvals`) and a decline. A command a step runs falls back, telling the agent to call it on its own.
- **State key.** The `requestState` key is `state_secret`, at least 32 bytes. When it is unset, the key is random for each server.
- `examples/mcp_stdio_server.cpp` is a complete server, and the [C++ todo backend](../examples/todo/backends/cpp/README.md) runs on this target.

## Wire types

```cpp
#include <afd/afd.hpp>

afd::CommandResult created = afd::success({{"id", "todo-1"}}, {.confidence = 0.9, .reasoning = "Created"});
afd::Json wire = created;                                    // camelCase, unset fields omitted
auto parsed = afd::CommandResult::from_json(wire);           // never throws
if (!parsed) { /* parsed.error() == "error.code: expected a string", etc. */ }

auto untrusted = afd::parse_bounded(text);                   // depth- and size-limited parse
```

- **Reading.** `T::from_json` returns `afd::Expected<T>`, never throws, and reports the path of the first problem. `null` members read as absent, except `data` and `result`, where `null` is a value. `Expected` provides `value_or` and `and_then`, and wrong-side `value()` / `operator*()` / `error()` prints a diagnostic to `stderr` and calls `std::abort()` in every build (Debug and Release alike) instead of relying on `assert`.
- **Writing.** Converting to `afd::Json` omits unset fields. Integral numbers are written as integers, as JavaScript does.
- **Designated initializers.** Option structs are meant for partial designated initializers, such as `{.suggestion = "…"}`. Clang, clang-cl and GCC warn about the omitted fields under their higher warning levels. afd-cpp turns the applicable warnings off for its own targets. In your own code you may want `-Wno-missing-field-initializers` and, with Clang 21 or newer, `-Wno-missing-designated-field-initializers`.

## ABI and build configuration

- **Static-only library with PIC.** `afd::afd` and `afd::mcp_stdio` are always built as `STATIC` libraries, ignoring a parent project's `BUILD_SHARED_LIBS`, with `POSITION_INDEPENDENT_CODE ON` so consumers can link them into their own shared libraries. Because the public API passes `std::string`, `std::vector`, `std::function`, `std::optional`, `std::shared_ptr` and `nlohmann::json` by value, a shared-library ABI across compilers or C++ runtimes is not supported.
- **Inline ABI namespace.** Every symbol in `afd` lives in `inline namespace v0_3` (`AFD_ABI_NAMESPACE`, `v<major>_<minor>`). Callers still write `afd::CommandRegistry`, `afd::mcp::StdioServer` and so on, while linking headers from one minor version against a library compiled from another fails at link time instead of causing silent ODR corruption.
- **Exception and RTTI interface definitions.** Configure exception and RTTI modes through `AFD_ENABLE_EXCEPTIONS` and `AFD_ENABLE_RTTI` rather than hand-passing `CMAKE_CXX_FLAGS`. Both propagate `PUBLIC` compile definitions (`AFD_ENABLE_EXCEPTIONS`, `AFD_ENABLE_RTTI`, `JSON_NOEXCEPTION`, and `_HAS_EXCEPTIONS=0` on MSVC when exceptions are off) and compiler flags (`-fno-exceptions` / `/EHs-c-`, `-fno-rtti` / `/GR-`) to consumers, and `afd/expected.hpp` refuses mismatched consumer translation units with `#error`.

## Using the package

afd-cpp is not on a central package registry. Get it in one of four ways, and link `afd::afd`. Use the immutable `cpp-v0.3.0` tag for the published 0.3.0 release.

- **Standalone source tarball (`FetchContent`):** Starting with `cpp-v0.4.0`, each `cpp-v<version>` GitHub release publishes a standalone `afd-cpp-<version>.tar.gz` (and `.sha256`, produced by `scripts/pack_source.py`) containing only `packages/cpp`, so CMake does not need to clone the whole monorepo:

```cmake
include(FetchContent)
FetchContent_Declare(afd
    URL https://github.com/lushly-dev/afd/releases/download/cpp-v0.4.0/afd-cpp-0.4.0.tar.gz
    URL_HASH SHA256=<sha256-from-release-asset>)
FetchContent_MakeAvailable(afd)
target_link_libraries(my_app PRIVATE afd::afd)
```

**FetchContent from git:**

```cmake
include(FetchContent)
FetchContent_Declare(afd
    GIT_REPOSITORY https://github.com/lushly-dev/afd.git
    GIT_TAG cpp-v0.3.0
    SOURCE_SUBDIR packages/cpp)
FetchContent_MakeAvailable(afd)
target_link_libraries(my_app PRIVATE afd::afd)
```

**vcpkg overlay port:**

`packages/cpp/packaging/vcpkg/ports/afd-cpp` provides a ready-to-use vcpkg overlay port (with an optional `mcp-stdio` feature):

```bash
vcpkg install afd-cpp --overlay-ports=path/to/packages/cpp/packaging/vcpkg/ports
# or with the stdio MCP server:
vcpkg install "afd-cpp[mcp-stdio]" --overlay-ports=path/to/packages/cpp/packaging/vcpkg/ports
```

**An installed package:**

```bash
cmake -S packages/cpp -B build -DCMAKE_BUILD_TYPE=Release -DAFD_BUILD_TESTS=OFF
cmake --build build --config Release
cmake --install build --config Release --prefix /opt/afd
```

```cmake
find_package(afd 0.3 CONFIG REQUIRED)  # with CMAKE_PREFIX_PATH=/opt/afd
target_link_libraries(my_app PRIVATE afd::afd)
```

The install includes the nlohmann/json that afd downloaded, unless `AFD_USE_SYSTEM_JSON` is on, in which case the consumer must find the same one. Minor versions may break the API before 1.0, so the version file accepts only the same major and minor version.

**A vendored copy:** `add_subdirectory(path/to/packages/cpp)`.

As a subproject, afd builds only the library: tests, examples and install rules are off unless you turn them on. [`examples/quickstart.cpp`](examples/quickstart.cpp) is a complete program that defines a command, executes it and calls it through `DirectClient`; CI builds it both ways against [`tests/consumer`](tests/consumer/CMakeLists.txt).

## Building

This needs CMake 3.25 or later and a C++20 compiler: GCC 12+, Clang 16+, Apple Clang 15+ or MSVC 2022 (19.30+). clang-cl is also supported. CMake rejects older cl.exe versions before the build; the check does not reject clang-cl using an older Visual Studio SDK. Emscripten is optional.

```bash
cd packages/cpp
cmake --preset dev
cmake --build --preset dev
ctest --preset dev
```

| Preset | Configuration |
|---|---|
| `dev` | Debug build with tests |
| `release` | Release build with tests (Linux, macOS and Windows CI) |
| `asan` | AddressSanitizer and UndefinedBehaviorSanitizer (Linux with Clang; unsupported on macOS, see below) |
| `tsan` | ThreadSanitizer with `AFD_ENABLE_THREADS` (Clang) |
| `noexcept-nortti` | `-fno-exceptions -fno-rtti`, unity build, macro-hygiene check (GCC or Clang) |
| `emscripten` | WebAssembly; configure with `emcmake cmake --preset emscripten`. Tests run under Node. |

Build trees go to `packages/cpp/build/<preset>/`, which git ignores. Set `CMAKE_GENERATOR=Ninja` for faster local builds.

**The `asan` preset is not supported on macOS.** It hangs at startup there: Apple Clang 17's
sanitizer runtime stalls while finding the dynamic shadow region, before afd-cpp enters `main`, so no
test runs, even when only listing test cases. `ASAN_OPTIONS=detect_leaks=0` does not help
([#331](https://github.com/lushly-dev/afd/issues/331)). Do not use it as local evidence on a Mac; rely
on CI's `linux-clang-sanitize` job, or run the preset on Linux (for example in a container).

## Options

| Option | Default | Effect |
|---|---|---|
| `AFD_BUILD_TESTS` | ON when top-level | Build the doctest suite |
| `AFD_BUILD_EXAMPLES` | ON when top-level | Build `examples/` (and test them when `AFD_BUILD_TESTS` is on) |
| `AFD_INSTALL` | ON when top-level | Generate install rules and the `afd` CMake package |
| `AFD_WARNINGS_AS_ERRORS` | OFF (ON in presets) | `-Werror` or `/WX` |
| `AFD_USE_SYSTEM_JSON` | OFF | Require `nlohmann_json` from `find_package` instead of downloading it |
| `AFD_DEPENDENCY_CACHE` | `$AFD_DEPENDENCY_CACHE` | A directory of pre-downloaded dependency files under their upstream names (`json.tar.xz`, `doctest.h`), used instead of downloading and checked against the same hashes; CI fills it from its cache |
| `AFD_ENABLE_THREADS` | ON (OFF for Emscripten) | Build `ThreadTaskRunner` and link `Threads::Threads` |
| `AFD_ENABLE_EXCEPTIONS` | ON (OFF for Emscripten) | Build with C++ exceptions; OFF propagates `JSON_NOEXCEPTION` and `-fno-exceptions`/`/EHs-c-` as `PUBLIC` |
| `AFD_ENABLE_RTTI` | ON | Build with C++ RTTI; OFF propagates `-fno-rtti`/`/GR-` as `PUBLIC` |
| `AFD_BUILD_MCP_STDIO` | OFF (ON in presets except `emscripten`) | Build the `afd::mcp_stdio` target, an MCP server over stdio ([MCP over stdio](#mcp-over-stdio)); needs `AFD_ENABLE_THREADS` |
| `AFD_JOURNAL_FILE` | ON | Build `FileJournalSink` (`afd/journal_file.hpp`, not in `afd/afd.hpp`), which uses `std::filesystem` |
| `AFD_BUILD_BENCHMARKS` | OFF | Build `benchmarks/` (`afd_benchmarks`); see [Benchmarks](#benchmarks) |
| `AFD_BUILD_FUZZERS` | OFF | Build the `fuzz/` targets: libFuzzer with Clang, corpus replay elsewhere |
| `AFD_MACRO_HYGIENE_CHECK` | OFF (ON in `noexcept-nortti`) | Compile afd-cpp's own code with `cmake/macro_hygiene_prelude.hpp` force-included |

## Formatting

The formatting source is `.clang-format`. CI pins clang-format through PyPI, and this runs the same version locally:

```bash
cd packages/cpp
find include src tests cmake fuzz benchmarks \( -name '*.cpp' -o -name '*.hpp' \) -print0 | xargs -0 uvx --from clang-format==22.1.8 clang-format -i
```

## Contributing

Library code must be exception-free and RTTI-free:
- Never call a throwing accessor on unchecked data (`at`, `get<T>`).
- Parse JSON with `allow_exceptions = false`.
- Write `(std::min)(…)`.
- Never name anything `check`, `verify`, `require` or `interface`.

CI (`.github/workflows/cpp.yml`) runs the `release` preset on Linux (GCC), macOS and Windows (MSVC and checksum-verified LLVM 22.1.8 clang-cl). The clang-cl configure step asserts that CMake selected that exact Clang version with the MSVC frontend; the regression gate also rejects Clang older than 21. The `asan`, `tsan`, `noexcept-nortti` and `emscripten` presets run on Linux only. Daily and manual runs also build the Linux compiler floor (GCC 12 and Clang 16), collect a source-based `llvm-cov` report, check formatting, run the [benchmarks](#benchmarks) on the `release` preset, verify [`tests/consumer`](tests/consumer/CMakeLists.txt) (installed, `FetchContent` and standalone source tarball) on Linux and Windows, and fuzz every target including `mcp_stdio` for 60 seconds with a cached minimized corpus.

## Benchmarks

`benchmarks/` holds a dependency-free harness (`benchmarks/harness.hpp`) and one executable,
`afd_benchmarks`, behind `AFD_BUILD_BENCHMARKS` (OFF by default). Each case doubles its batch until
one batch lasts 50 ms, then times five batches and prints the median and fastest nanoseconds per
operation. There are no pass or fail thresholds: timing is evidence to compare across commits and
machines, not a unit-test gate (see [#336](https://github.com/lushly-dev/afd/issues/336)).

```bash
cd packages/cpp
cmake --preset release -DAFD_BUILD_BENCHMARKS=ON
cmake --build --preset release --target afd_benchmarks
build/release/benchmarks/afd_benchmarks            # every case
build/release/benchmarks/afd_benchmarks validate   # cases whose name contains "validate"
```

Under Emscripten, configure with `emcmake cmake --preset emscripten -DAFD_BUILD_BENCHMARKS=ON`, build
the same target and run `node build/emscripten/benchmarks/afd_benchmarks.cjs`.

| Case | Measures (one operation) |
|---|---|
| `execute/trivial` | `execute` of a no-op command, no middleware: lookup, exposure, validation, handler, metadata |
| `execute/trace_id_middleware` | The same with `default_middleware()` reduced to the trace ID |
| `execute/default_middleware` | The same with all of `default_middleware()`; logging writes to a discarding sink |
| `direct_client/call` | `DirectClient::call` of the no-op command |
| `execute/validate/string_properties=N` | `execute` with an input schema of N required string properties (3, 20, 100) |
| `registry_1000/execute`, `/get`, `/list` | Dispatch, `get` and `list` on a registry of 1,000 commands |
| `execute_batch/n=N` | One batch of N no-op commands (1, 10, 100) |
| `execute_pipeline/n=N` | One pipeline of N steps, each after the first reading `$prev.value` (1, 10, 100) |
| `json_parse/1KB`, `/100KB` | Plain `nlohmann::json::parse` of the same text, the reference for `parse_bounded` |
| `parse_bounded/1KB`, `/100KB` | `parse_bounded` of a todo-list result |
| `serialize_result/1KB`, `/100KB` | `CommandResult` to `Json` to `wire::serialize` text |

CI's `C++ (benchmarks)` job runs it on the `release` preset (Linux, GCC) and uploads the output as the
`cpp-benchmarks` artifact; the `C++ (emscripten)` job runs it under Node and uploads
`cpp-benchmarks-wasm`. Every other C++ CI build compiles it without running it. Shared runners are
noisy, so compare runs rather than single numbers.

### Baseline

Recorded 2026-10-25 at commit `585265a` plus this harness, on an Apple M5 (10 cores), macOS 27.0.1.
Native: Apple clang 17.0.0 (clang-1700.6.4.2), CMake 4.4.3, `release` preset. WebAssembly: Emscripten
6.0.10, Node 24.21.0, `emscripten` preset. Other builds were running on the machine (load average
about 40), so treat these as upper bounds. Median nanoseconds per operation:

| Case | Native | WebAssembly |
|---|---:|---:|
| `execute/trivial` | 679 | 804 |
| `execute/trace_id_middleware` | 1,231 | 1,332 |
| `execute/default_middleware` | 2,112 | 2,853 |
| `direct_client/call` | 1,136 | 1,626 |
| `execute/validate/string_properties=3` | 1,760 | 1,710 |
| `execute/validate/string_properties=20` | 10,323 | 7,490 |
| `execute/validate/string_properties=100` | 58,202 | 40,379 |
| `registry_1000/execute` | 645 | 826 |
| `registry_1000/get` | 51 | 105 |
| `registry_1000/list` | 4,279 | 4,702 |
| `execute_batch/n=1` | 2,832 | 4,836 |
| `execute_batch/n=10` | 11,792 | 19,935 |
| `execute_batch/n=100` | 99,589 | 170,393 |
| `execute_pipeline/n=1` | 4,129 | 4,513 |
| `execute_pipeline/n=10` | 34,597 | 36,708 |
| `execute_pipeline/n=100` | 326,519 | 409,671 |
| `parse_bounded/1KB` | 16,990 | 26,294 |
| `parse_bounded/100KB` | 6,243,180 | 3,054,655 |
| `serialize_result/1KB` | 11,707 | 38,789 |
| `serialize_result/100KB` | 992,546 | 2,415,343 |

A call costs about 1 µs in process (about 2 µs with all of `default_middleware()`), and dispatch on 1,000 commands costs the same as on one.
Batch and pipeline scale linearly in N. The `parse_bounded` rows above predate the fix for
[#397](https://github.com/lushly-dev/afd/issues/397): it enforced the depth limit with a nlohmann parser
callback, and the callback parser rescans the enclosing container after every object, which is
quadratic in the number of objects in an array. It now builds the document from SAX events and costs
about the same as `json_parse`. On the same machine (load average about 25), median nanoseconds per
operation:

| Case | Native before | Native after | WebAssembly after |
|---|---:|---:|---:|
| `json_parse/1KB` | | 16,264–31,339 | 18,789 |
| `parse_bounded/1KB` | 23,036–26,469 | 19,254–23,885 | 18,103 |
| `json_parse/100KB` | | 1,402,186–2,228,992 | 1,587,483 |
| `parse_bounded/100KB` | 8,825,469–12,287,302 | 1,423,739–1,818,014 | 1,609,969 |

Native ranges are three interleaved runs of each build; before, 100 KB was about 6 to 9 times
`json_parse`, and after, within 10 percent of it.

### Hot-path copy reductions (#1768)

Recorded on Windows (MSVC 19.44, `release` preset) across two steady-clock interleaved runs of
`origin/main` (`a6e4496`) and the [#1768](https://github.com/lushly-dev/afd/issues/1768) branch
(a third interleaved pair throttled both builds equally and kept the same ratios). Median
nanoseconds per operation:

| Case | Before | After | Change |
|---|---:|---:|---:|
| `execute/trivial` | 1,319–1,434 | 1,078–1,095 | −18% to −25% |
| `execute/trace_id_middleware` | 1,831–1,897 | 1,923–1,937 | +1% to +5% |
| `execute/default_middleware` | 2,365–2,692 | 2,114–2,147 | −11% to −20% |
| `direct_client/call` | 2,057–2,148 | 1,620–1,647 | −20% to −25% |
| `registry_1000/execute` | 1,315–1,372 | 998–1,000 | −24% to −27% |
| `execute_batch/n=10` | 19,742–20,899 | 16,403–17,989 | −14% to −17% |
| `execute_batch/n=100` | 210,128–239,038 | 188,695–201,714 | −4% to −21% |
| `execute_pipeline/n=1` | 4,643–4,851 | 3,384–3,652 | −25% to −27% |
| `execute_pipeline/n=10` | 42,160–43,040 | 27,272–32,620 | −24% to −35% |
| `execute_pipeline/n=100` | 420,584–430,699 | 276,500–279,090 | −34% to −35% |
| `json_parse/1KB` (control) | 11,840–12,079 | 11,665–11,771 | −2% |

Installed registry middleware is stored in a shared immutable snapshot and invoked concurrently across overlapping calls without copying per call; stateful middleware must be thread-safe.
