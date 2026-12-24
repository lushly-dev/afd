# AFD - Agent-First Development for Python

Build commands that Python callers, terminals and MCP clients can use. Every caller gets a structured result.

[PyPI](https://pypi.org/project/afd/) describes the published package. On GitHub, `main` also includes changes awaiting release. For the API and CLI options that match your installation, run `python -c "import afd; print(afd.__version__)"` and open the matching `python-vX.Y.Z` [tag](https://github.com/lushly-dev/afd/tags).

Python follows the shared AFD feature set and agent-visible behavior, but keeps Pythonic APIs where that fits the language better. The goal is functional parity, not a byte-for-byte TypeScript port.

## What is AFD?

**Agent-First Development** is a software development methodology where AI agents are treated as first-class users from day one. Instead of building UI first and adding API/agent access later, AFD inverts this:

```
Traditional:  UI → API → Agent Access (afterthought)
Agent-First:  Commands → Validation → UI (surface)
```

Core AFD surfaces stay framework-agnostic. React or browser integrations belong in examples and ecosystem layers, not in the `afd` core package.

## Installation

```bash
# Core types only
pip install afd

# With MCP server support
pip install "afd[server]"

# With MCP client (network transports)
pip install "afd[client]"

# With CLI
pip install "afd[cli]"

# With testing utilities
pip install "afd[testing]"

# Everything
pip install "afd[all]"
```

### Upgrading from 0.14.0 to this checkout

| If your code relies on | What to change |
|---|---|
| One MCP tool per category | Pass `tool_strategy="grouped"` to `create_server`. The new default lists individual commands. |
| An omitted `mutation` meaning read-only | Set `mutation=False` for reads and `True` for writes. Unset now means unknown (`None`). Use keyword arguments for command metadata. |
| Constructing `ApprovalRequest` or `DirectApprovalRequest` yourself | Supply the required `approval_id` keyword. Compute it with `afd.server.approval_id(key)`. The server supplies it to callbacks. |
| Importing the repository linter from `afd.lushx_ext.linters` | The linter moved to `alfred.linter` and ships separately from the AFD wheel. |

## Quick Start

### Define a Command

```python
from afd import CommandResult, success, error
from afd.server import define_command
from pydantic import BaseModel, Field

class Todo(BaseModel):
    id: str
    title: str
    done: bool = False

class CreateTodoInput(BaseModel):
    title: str = Field(..., min_length=1)

@define_command(
    name="todo-create",
    description="Create a new todo item",
    input_schema=CreateTodoInput,
)
async def create_todo(input: CreateTodoInput) -> CommandResult[Todo]:
    todo = Todo(id="todo-1", title=input.title)
    return success(
        data=todo,
        reasoning="Created new todo with default status",
    )
```

A handler receives the whole command input as its first argument. With `input_schema`, that input is validated and passed as a model instance; without it, the handler gets the raw input dict.

### Create an MCP Server

```python
from afd import ExposeOptions, success
from afd.server import create_server

server = create_server(
    name="todo-app",
    version="1.0.0",
)

# Todo and CreateTodoInput are defined in the example above.
@server.command(
    name="todo-create",
    description="Create a todo",
    input_schema=CreateTodoInput,
    expose=ExposeOptions(mcp=True),
)
async def create_todo(input: CreateTodoInput):
    todo = Todo(id="todo-1", title=input.title)
    return success(data=todo)

# Run the server (stdio for VS Code/Cursor).
server.run()
# Or serve MCP Streamable HTTP at http://127.0.0.1:8000/mcp:
# server.run(transport="streamable-http", port=8000, stateless_http=True)
```

Both transports serve MCP 2026-07-28 (stateless, per-request `_meta`) and 2025 clients that open with `initialize`, from one stdio connection or one `/mcp` endpoint. `server.run()` and `server.run_async()` pass transport options (`host`, `port`, `stateless_http`, `json_response`, `transport_security`, ...) to the MCP SDK, and `server.streamable_http_app(**options)` returns the ASGI app for mounting. `server/discover` returns the `instructions` given to `create_server` (a description of the meta-tools by default), and `tools/list` carries a `ttlMs` freshness hint (`tools_list_ttl_ms`; 5 minutes by default, 0 when `contexts` are set).

With `contexts`, an MCP 2026-07-28 request selects its context with `_meta["dev.afd/context"]` on `tools/list` and `tools/call`; there is no session to remember `afd-context-enter`, which then validates the name and returns `persisted: false`. 2025 clients on a stateful transport keep one context stack per connection, as before.

MCP exposure is opt-in. A command without `expose=ExposeOptions(mcp=True)` is invisible over MCP: it is not listed as a tool, and `afd-call` returns `COMMAND_NOT_FOUND` for it.

### Test Your Commands

Install `pip install "afd[testing]"`, save this as `test_todo.py` and run `python -m pytest -q`. Import the fixture explicitly so pytest discovers it in your project.

```python
import pytest
from afd.testing import assert_success, mock_server

@pytest.mark.asyncio
async def test_create_todo(mock_server):
    @mock_server.command("todo-create")
    async def handler(input):
        from afd import success
        return success({"id": "1", "title": input["title"]})

    result = await mock_server.execute("todo-create", {"title": "Test"})

    data = assert_success(result)
    assert data["title"] == "Test"
```

### Testing Helpers

Execute and validate commands with automatic timing and error wrapping:

```python
from afd.testing import test_command, create_mock_command, create_test_context

# Run a handler with timing + validation
result = await test_command(my_handler, {"title": "Test"})
assert result.is_success
assert result.execution_time_ms >= 0

# Create mock commands for testing dependencies
cmd = create_mock_command("user-get", lambda inp: {"id": inp["id"]})
result = await cmd.handler({"id": 1}, None)
assert result.success

# Batch-test with expectations
from afd.testing import test_command_multiple

results = await test_command_multiple(my_handler, [
    {"input": {"title": "OK"}, "expect_success": True},
    {"input": {}, "expect_success": False, "expect_error": "VALIDATION_ERROR"},
])
assert all(r["passed"] for r in results)
```

### Validators

Non-throwing validators return a `ValidationResult` for programmatic use:

```python
from afd.testing import validate_result, validate_error, validate_command_definition

vr = validate_result(result)
assert vr.valid
assert len(vr.errors) == 0

# Validate with stricter options
from afd.testing import ResultValidationOptions
vr = validate_result(result, ResultValidationOptions(require_confidence=True))
for warning in vr.warnings:
    print(f"{warning.path}: {warning.message}")
```

### Additional Assertions

```python
from afd.testing import (
    assert_has_suggestion,   # Error includes recovery suggestion
    assert_retryable,        # Error retryable flag matches
    assert_step_status,      # Plan step has expected status
    assert_ai_result,        # Composite: confidence + reasoning + optional sources
)

# Validate error quality
error_result = error("NOT_FOUND", "Missing", suggestion="Check ID")
assert_has_suggestion(error_result)
assert_retryable(error_result, expected=False)

# Validate AI command output
ai_result = success(data, confidence=0.95, reasoning="Computed from input")
assert_ai_result(ai_result, min_confidence=0.9)
```

## Core Types

### CommandResult

The standard return type for all commands:

```python
from afd import CommandResult, success, error

# Successful result
result = success(
    data={"id": "123"},
    reasoning="Created successfully",
    confidence=0.95,
)

# Error result
result = error(
    code="NOT_FOUND",
    message="Resource not found",
    suggestion="Check the ID and try again",
)
```

### UX-Enabling Fields

AFD results include optional fields that enable rich agent experiences:

| Field          | Purpose                                |
| -------------- | -------------------------------------- |
| `confidence`   | 0-1 score for UI confidence indicators |
| `reasoning`    | Explains "why" for transparency        |
| `sources`      | Attribution for verification           |
| `plan`         | Multi-step operation visibility        |
| `alternatives` | Other options considered               |
| `warnings`     | Non-fatal issues to surface            |

### Wire Format

Results cross language boundaries as JSON in the same shape as the TypeScript and
Rust packages (see [`spec/wire`](https://github.com/lushly-dev/afd/blob/main/spec/wire/README.md)): keys are camelCase and
unset fields are omitted, never `null`. Python attributes stay snake_case.

```python
from afd import CommandResult, success
from afd.core.wire import to_wire

to_wire(success({"id": "1"}, undo_command="todo-delete"))
# {'success': True, 'data': {'id': '1'}, 'undoCommand': 'todo-delete'}

# Parsing accepts camelCase and snake_case
CommandResult.model_validate({"success": True, "undoCommand": "todo-delete"})
```

The MCP server sends failures with `isError: true`, and a missing or mistyped
argument returns a `VALIDATION_ERROR` result with `details.errors`,
`details.missingFields` and a `suggestion`. Every command result carries
`metadata.executionTimeMs` and a per-call `metadata.traceId`, as in TypeScript. An
exception from a handler or a middleware becomes a `COMMAND_EXECUTION_ERROR` whose
message is "An internal error occurred" unless `create_server(dev_mode=True)`.
`execute_pipeline` and `SimpleRegistry` redact the same way and take the same `dev_mode`
keyword, as does the core registry (`create_command_registry`), whose execution is
deprecated (#4427).

### Batches and Pipelines

`afd-batch` and `afd-pipe` run commands, never built-in tools: a batch item or pipeline
step naming `afd-batch`, `afd-pipe`, `afd-call`, `afd-discover` or `afd-detail` rejects
the whole request before anything runs, and so does a malformed `when` condition
(for example `$exist` or `{"$eq": "x"}`).

- The envelope is checked as TypeScript checks it. A blank command name, `null` in place
  of an omitted optional field, or a string where a boolean or number belongs returns a
  failed `BatchResult` with `INVALID_BATCH_REQUEST`, or a `PipelineResult` whose one
  step (index -1) carries `INVALID_PIPELINE_REQUEST`, and nothing runs.
- A batch holds at most 500 commands, with `parallelism` at most 16. Configure the caps
  with `create_server(max_batch_size=..., max_batch_parallelism=...)`; a larger request
  returns `INVALID_BATCH_REQUEST`.
- With `stopOnError`, a failure stops new starts: commands already running finish normally
  and keep their results, and commands not yet started report `COMMAND_SKIPPED`. A batch
  `timeout` cancels and awaits running commands, which report `BATCH_TIMEOUT`, so nothing
  keeps running after the result is sent.
- Opt-in `options.atomic = True` (and `afd batch --atomic` in the CLI) validates every
  entry up front, runs sequentially (effective concurrency 1 even if `parallelism` > 1), and
  rolls completed mutating entries back in reverse order via `undoCommand`/`undoArgs` as
  ordinary calls ([`spec/atomic-batch.md`](../spec/atomic-batch.md)). Servers advertise
  `"atomic-batch": { "version": "1.0" }` in `_meta["dev.afd/contract"].profiles` and
  `options.properties.atomic` on `afd-batch`. `McpClient.batch()` and `afd batch --atomic`
  check those signals before sending and refuse locally with `UNSUPPORTED_OPTION` against
  older hosts (which might otherwise ignore unknown options and execute an ordinary batch).
- A handler (or middleware) that returns something other than a `CommandResult` gets an
  `INVALID_COMMAND_RESULT` failure, the same on a single call, a batch item, a pipeline step
  and a stream; a dict with a boolean `success` is read as a result.
- Pipelines run sequentially. `options.parallel` and a step with `stream: true` are not
  implemented: the offending step (step 0 for `parallel`) fails with
  `UNSUPPORTED_OPTION` and every other step is skipped, before any command runs.
  `DirectClient.pipe()` rejects a streaming step the same way.

### Telemetry

Track command execution with standardized telemetry events:

```python
from afd import create_telemetry_event, ConsoleTelemetrySink, to_wire

# Create an event from execution data
event = create_telemetry_event(
    command_name="todo-create",
    started_at="2024-01-15T10:30:00.000Z",
    completed_at="2024-01-15T10:30:00.150Z",
    success=True,
    trace_id="trace-abc123",
)
# duration_ms is auto-calculated: 150.0

# Log to console (text or JSON format); JSON lines are camelCase, as in TypeScript
sink = ConsoleTelemetrySink(format="json")
sink.record(event)  # {"commandName": "todo-create", ..., "_prefix": "[Telemetry]"}

# Implement a custom sink
class MyMonitoringSink:
    def record(self, event):
        send_to_monitoring(to_wire(event))  # camelCase: commandName, durationMs, ...

    def flush(self):
        pass
```

### Middleware

Add cross-cutting concerns to command execution. As in TypeScript, middleware only runs
for a call that reaches a handler: the server rejects an unknown, unexposed or
out-of-context command, or invalid input, first. The `input` a middleware receives is
the validated input the handler gets (the schema's model instance).

```python
from afd.server import (
    create_server,
    default_middleware,
    compose_middleware,
    create_logging_middleware,
    create_timing_middleware,
    create_retry_middleware,
)

# Zero-config: logging, timing, and auto trace ID (returns a list)
server = create_server(name="todo-app", middleware=default_middleware())

# Or compose a custom stack into one middleware; the first one runs outermost
stack = compose_middleware(
    create_logging_middleware(),
    create_timing_middleware(slow_threshold=500),  # warn when a command takes over 500 ms
    create_retry_middleware(max_retries=3),
)
server = create_server(name="todo-app", middleware=[stack])

# Retries back off exponentially like TypeScript's createRetryMiddleware: retry n waits
# min(max_delay, retry_delay * 2 ** (n - 1)) ms (defaults 100 and 5000), randomized to
# between half and all of that unless jitter=False. A command declaring mutation=True is
# never retried unless retry_mutations=True: its failure may follow a write already applied.
retry = create_retry_middleware(max_retries=5, retry_delay=200, max_delay=2000, jitter=False)

# Fixed-window rate limit: 100 calls per minute per client. Expired windows are
# evicted; at most max_keys (default 10,000) clients are tracked at once.
from afd.server import create_rate_limit_middleware

limit = create_rate_limit_middleware(
    max_requests=100,
    window_ms=60_000,
    key_fn=lambda ctx: ctx.extra.get("client_id", "anonymous"),
)
```

### Command Journal

Record each call to a JSON Lines journal and replay it later to reproduce a session or
turn it into a regression test (`spec/journal.md`). Put the journal middleware last, so its
tape holds the clock and random values the handler read. An entry keeps the actor, the
interface and the trace ID from the context, and no other context value.

```python
from pathlib import Path

from afd import FileJournalSink, parse_journal
from afd.server import create_journal_middleware, create_server, replay_journal

sink = FileJournalSink("session.jsonl")
server = create_server(name="todo-app", middleware=[create_journal_middleware(sink)])

# Later, against a fresh server with the same commands:
entries = parse_journal(Path("session.jsonl").read_text(encoding="utf-8"))
report = await replay_journal(fresh_server, entries)
for entry in report.entries:
    if entry.status != "same":
        print(entry.seq, entry.command, entry.status, entry.differences or entry.error)
```

Inputs and results are recorded as they are, so a command that takes or returns a secret (a
password argument, an issued token) declares `secret=True`. The journal never records a call to
it unless it was given `redact`, whatever `filter` says; it reads the declaration from the
command the engine runs, not from its name. A `redact` whose second positional parameter has no
default (or that has a parameter named `info`) gets a `JournalRedactInfo` whose `secret` says
which calls those are (`None` where the journal cannot read it: a `DirectClient`'s own
middleware, another host's chain that binds no dispatch, or a chain a handler runs, where no
call is recorded without `redact`). The default `filter` also skips commands named `auth-*`.

An engine of its own that runs AFD middleware outside AFD's executor, such as Botcore's
`CommandHost`, gives the journal the declaration with `afd.core.open_dispatch`: open a dispatch on
the context it passes down the chain, bind the continuation it hands the chain, and close it when
the call ends (as a context manager it closes itself). `compose_middleware` passes the binding on.
An engine whose own chain may hold no recorder runs a secret call through
`afd.server.run_off_tape(context, next_fn)`, so it reads no recording parent's tape. The recorder
and `run_off_tape` set the clock and random source for their own dispatch only, so calls an engine
runs concurrently on one context object each read their own (#2703). Move work that reads them to
another thread with `asyncio.to_thread`, which carries the dispatch along.

```python
from afd.core import open_dispatch

with open_dispatch(context, secret=command_is_secret) as dispatch:
    result = await chain(name, input, context, dispatch.bind(run_handler))
```

```python
from afd.server import JournalRedactInfo

def redact(record, info: JournalRedactInfo):
    if info.secret is not False:
        record.input, record.result, record.tape = {}, {"success": record.result["success"]}, None
    return record

server = create_server("vault", middleware=[create_journal_middleware(sink, redact=redact)])

@server.command(name="vault-unlock", description="Unlock the vault", input_schema=Unlock, secret=True)
async def unlock(input: Unlock): ...
```

## MCP Client (Network)

Connect to remote MCP servers. A URL that does not end in `/sse` or `/message` uses MCP Streamable HTTP through the official MCP SDK client: MCP 2026-07-28 when the server offers it, else the 2025 `initialize` handshake (`McpClientConfig.protocol_mode`: `"auto"`, `"legacy"` or `"modern"`). The `sse` and `http` transports of an AFD server's 2024-11-05 lane are deprecated.

When `McpClient.call()` hits a timeout, connection/transport loss, HTTP 5xx, JSON-RPC `-32603`, or a failed MCP task poll, tools not positively declared `_meta.mutation: false` before dispatch (without contradicting `destructive`, `destructiveHint`, or `readOnlyHint: false`) return `OUTCOME_UNKNOWN` with `retryable=False` and the underlying cause in `details["cause"]`. Tools positively declared `_meta.mutation: false` return the underlying retryable error (`TIMEOUT`, `INTERNAL_ERROR`, `HTTP_5xx`, `TRANSPORT_ERROR`).

```python
from afd import McpClient, McpClientConfig, create_client

# Quick setup
client = create_client("http://localhost:3100/mcp")
await client.connect()

# Call a command (returns CommandResult)
result = await client.call("todo-create", {"title": "Hello"})
print(result.data)

# Raw tool call (no CommandResult wrapping)
raw = await client.call_tool("ping", {})

# Batch execution
batch_result = await client.batch([
    {"name": "todo-create", "input": {"title": "First"}},
    {"name": "todo-create", "input": {"title": "Second"}},
])

# Pipeline (variables: $prev, $first, $steps[N], $steps.<alias>, $input;
# see spec/pipeline-variables.md)
pipe_result = await client.pipe([
    {"command": "user-get", "input": {"id": 1}, "as": "user"},
    {"command": "order-list", "input": {"user_id": "$steps.user.id"}},
])

# Stream results
async for chunk in client.stream("long-task", {"query": "..."}):
    print(chunk)

await client.disconnect()
```

Use transports directly for lower-level control:

```python
from afd.transports import StreamableHttpTransport, create_transport

transport = create_transport("streamable-http", "http://localhost:3100/mcp")
await transport.connect()
result = await transport.call_tool("ping", {})
await transport.disconnect()
```

`failure(command_error, ...)` accepts the same result options as `success` (confidence,
reasoning, sources, plan, alternatives, warnings, suggestions, metadata and undo fields),
without a data payload. Both `define_command` and `server.command` accept `errors` and
`execution_time` (`instant`, `fast`, `slow`, `long-running`); the server decorator also
accepts `handoff` and `handoff_protocol`.

## Handoff Connections

`create_handoff()` includes a fresh default reconnect policy: allowed, 3 attempts,
1000 ms backoff. An explicit policy replaces it. The handoff client uses the same
fallback for legacy handoffs; explicit `ReconnectionOptions` values win over metadata.
Unset `max_attempts` and `backoff_ms` are `None` and inherit metadata or the default.

Connect to streaming protocols (WebSocket, SSE) returned by handoff commands:

```bash
# Install with client dependencies
pip install "afd[client]"
```

```python
from afd import (
    connect_handoff,
    create_reconnecting_handoff,
    register_builtin_handlers,
    HandoffConnectionOptions,
    ReconnectionOptions,
)
from afd.core.handoff import is_handoff

# Register built-in WebSocket and SSE handlers
register_builtin_handlers()

# Connect to a handoff result
result = await client.call('chat-connect', {'room_id': 'room-123'})

if result.success and is_handoff(result.data):
    # Simple connection
    conn = await connect_handoff(result.data, HandoffConnectionOptions(
        on_message=lambda msg: print('Message:', msg),
    ))

    # Or with auto-reconnect
    conn = await create_reconnecting_handoff(client, result.data,
        ReconnectionOptions(
            reconnect_command='chat-reconnect',
            session_id=result.data.get('credentials', {}).get('sessionId'),
            on_reconnect=lambda n: print(f'Reconnecting (attempt {n})'),
        ),
    )

    await conn.close()  # stops any reconnect in progress; nothing stays open
```

- The built-in handlers read in a background task: every message reaches `on_message`
  (parsed as JSON when it is JSON) and a close by the server reaches `on_disconnect`.
- A `credentials.token` is sent as an `Authorization: Bearer` header, never in the URL.
- A reconnecting connection retries with exponential backoff until it connects, runs
  out of attempts (`on_reconnect_failed`, state `failed`) or is closed. Before each
  attempt it calls `reconnect_command` with `reconnect_args` plus `sessionId` (the
  wire name, as in TypeScript) set from the `session_id` option.
- `create_handoff()` returns the wire format (`sessionId`, `expectedLatency`,
  `expiresAt`, `maxAttempts`, `backoffMs`); the handoff helpers accept camelCase or
  snake_case.

## Private in-process approvals

`create_direct_registry` runs decorated commands through the server's validation and middleware,
with agent exposure checks by default (`interface="cli"` selects the CLI boundary). It lists
only registered, exposed commands; raw `execute` refuses an unexposed command with
`COMMAND_NOT_EXPOSED`, while `DirectClient.call` treats it as `UNKNOWN_TOOL`.
`DirectClientOptions(allow=lambda name: name.startswith("item-"), middleware=[...])`
(or the same keywords on `create_direct_client`) filters listing and calls, including
pipeline steps and nested registry calls that forward the handler context. A nested
call can narrow the policy but cannot widen it. Only an explicit `True` permits a name; false or a throwing predicate
returns `COMMAND_NOT_ALLOWED` before lookup. Client middleware uses the server's
`(name, input, context, next_fn)` signature and wraps each attempt in list order,
outside registry middleware, within the call's total deadline. Thrown exceptions are
redacted as `COMMAND_EXECUTION_ERROR`. Direct registries serve registered commands;
MCP meta-tools and the in-process tool surface remain outside this boundary.
`DirectClientOptions(on_approval_needed=...)` asks trusted application code with token-free
metadata; only `True` permits one retry, and only `False` declines (a hook that raises or answers
anything else leaves the hold for a person). Public call/pipeline contexts cannot approve, and
held results, observers and journals receive no token. A deadline includes the human wait.
Use the server's `execute` only as a trusted host API when handling tokens out of band.
Without an approval middleware, `create_server` and `create_direct_registry` refuse a command whose
`approval` policy is not `"not-required"` with `APPROVAL_UNAVAILABLE` before its handler runs
(#1886); place retry middleware, and middleware that changes the input, before the approval
middleware, since one approval runs one handler on the approved input. Middleware that moves
`next_fn` to a thread uses `asyncio.to_thread` or `contextvars.copy_context().run`; otherwise a
call on a context object that overlapping calls share is refused. An input that changes while
the middleware decides (in a policy function) is refused with `APPROVAL_UNAVAILABLE`
(`reason: "admission-mismatch"`), and nobody is asked. Install one approval middleware per
engine: a second one that no policy of its own gates for a command leaves the first one's
admission to decide, but two that both gate a command's own policy each ask for it.

```python
from afd import DirectClient, DirectClientOptions, create_direct_registry
from afd.server import create_approval_middleware

registry = create_direct_registry(commands, middleware=[
    create_approval_middleware(secret=secret_from_environment),
])
client = DirectClient(registry, DirectClientOptions(on_approval_needed=ask_human))
# ask_human(request) returns True only after approval; request never contains a token.
```

## Approvals over MCP

`create_approval_middleware(..., relay="mcp-elicitation")` asks the person behind an MCP client
that declares form elicitation, instead of returning a token: on MCP 2026-07-28 with an
`input_required` result, on a 2025 stdio or stateful HTTP connection with a server-sent
elicitation. The question shows the summary, the command and its validated input, and the call
runs once the person approves; a decline fails it with `APPROVAL_REQUIRED` and
`details.reason: "declined"`. An `afd-batch` or `afd-pipe` is asked about once, before any step
runs. The relay trusts the client application to show the question to a person, so leave it off
where the agent's own code is the MCP client.

### Several instances

By default, an MCP server signs elicitation `requestState` with a random per-server key and each
single-use approval middleware records spent nonces in memory. When several processes serve one
URL, share both and pass `instances="multiple"` to `create_server(...)`:

- `confirmation_key` (string or bytes, at least 32 bytes; validated and copied at creation) must be
  supplied when `confirmations` is not `"off"` or an approval middleware uses
  `relay="mcp-elicitation"`.
- `nonce_store` must be supplied on every single-use `create_approval_middleware(...)` (seen
  directly or inside `compose_middleware`).
- With `instances="multiple"`, creating the server raises `ValueError` if an active per-process
  default is missing. When `instances` is omitted, serving over HTTP (`streamable_http_app`,
  `sse_app`, or `run` / `run_async` over HTTP) logs one warning per process to stderr;
  `instances="single"` silences it, and stdio logs nothing.

## The dispatch id and the approval summary

A host that keeps its own record of a call (an intent written before the handler, an approval)
keys it by `context.dispatch_id` (`spec/dispatch.md`, "The dispatch id"). The engine sets it
before anything else runs: 128 bits from `secrets`, as 22 characters of unpadded base64url, never
drawn from `context.random`. Each batch item, pipeline step and command a handler runs through
the registry gets its own; the outer call keeps its own. The engine keeps the id itself, keyed
by the context object the call runs on, and `dispatch_id` is a read-only property that looks it
up (assigning it raises `AttributeError`), so every middleware and the handler read the same
value. Nothing on the object holds it: copies, pickles, `vars()`, `repr`, results, journal entries
and the journal's context digest never carry it, and a copy reads `None`. A context of the host's
own class that is not an AFD context (a slotted dataclass, say) runs on a copy of it whose class
adds the property, with every field kept. A value under `dispatch_id` or `dispatchId` in
`context.extra` is removed when the call starts, and a declared context field of either name
fails registration.

A `define_command` function called as a plain function, `await create_doc(input, context)`, is
not a dispatch. While it runs, `context.dispatch_id` reads `None`, so it never reads the id of
the call whose context it was handed; once it returns, the caller reads its own id again.
Nothing is copied or changed. The engine's own call reads the id, also through a decorator
around the function that uses `functools.wraps`, which the engine runs. The `None` is a context
variable: a task the plain call starts and `asyncio.to_thread` see it, but a raw
`threading.Thread` or `loop.run_in_executor` started inside it does not copy context variables
and reads the outer call's id.

`create_approval_middleware(..., on_approval_accepted=hook)` calls and awaits
`hook(summary, dispatch_id)` when the middleware admits a held call (an accepted token, a
DirectClient approval, relay evidence, an answer over the MCP relay, each gated step of an
`afd-batch` or `afd-pipe` approved up front), before the handler runs
(`spec/approvals.md`, "The approval summary"). `ApprovalSummary` has `via` (`token`,
`elicitation`, `relay` or `direct`), `command`, `input_digest`, `approval_id`, and `issued_at` and
`expires_at` when the evidence carries them; `to_dict()` gives the camelCase JSON. It holds no
token, nonce or decision id. An exception from the hook fails the call with
`COMMAND_EXECUTION_ERROR` before the handler, as a raising middleware does, and the evidence
stays spent. `ApprovalRequest.approval_id` and `DirectApprovalRequest.approval_id` give the asking
side the id the summary will carry, and `approval_id(key)` from `afd.server.approval` computes it.

```python
async def record(summary: ApprovalSummary, dispatch_id: str | None) -> None:
    await approvals.insert(dispatch_id, summary.to_dict())  # raise to refuse the call

middleware = [create_approval_middleware(secret=secret, on_approval_accepted=record)]
```

## Application authentication (`afd.auth`)

`afd.auth` provides the provider-agnostic `AuthAdapter` protocol, discriminated `AuthSessionState` models (`UNAUTHENTICATED`, `LOADING`, `AuthenticatedSessionState`), `AuthAdapterError`, `ListenerSet`, `create_auth_middleware`, `create_auth_commands` (`auth-sign-in`, `auth-sign-out`, `auth-session-get`), and `MockAuthAdapter`.

```python
from afd.auth import MockAuthAdapter, create_auth_commands, create_auth_middleware
from afd.server import create_server, is_verified_credentials

adapter = MockAuthAdapter()
server = create_server(
    "my-app",
    middleware=[
        create_auth_middleware(
            adapter,
            is_verified_credentials=is_verified_credentials,
        )
    ],
)
for cmd in create_auth_commands(adapter):
    server.register(cmd)
```

On a server configured with MCP bearer-token `auth`, pass `is_verified_credentials=is_verified_credentials` from `afd.server`; `create_server(...)` refuses to start with an `afd.auth` middleware lacking it (directly or inside `compose_middleware`). `create_journal_middleware` skips `auth-*` commands by default, and never records `auth-sign-in`, which declares `secret`, without `redact`.

## CLI

Check `afd --help` for the commands installed. The 0.14.0 CLI has no `afd auth` or `AFD_FORMAT` support. On that version use `afd --json call` and inspect the result's `success` field, since a failed command can exit 0. The following examples cover the CLI in this checkout.

```bash
afd auth login https://example.com/mcp  # OAuth 2.1 PKCE (S256) login (CIMD or --client-id)
afd auth status                         # Show stored OAuth sessions (never prints raw tokens)
afd auth refresh https://example.com/mcp
afd auth logout https://example.com/mcp
afd connect http://localhost:3100/mcp   # MCP Streamable HTTP (/sse and /message URLs use the deprecated transports)
afd tools
afd call todo-create '{"title": "Hello"}'
afd call todo-create 'title="Buy milk" priority=2' -H "Authorization: Bearer $TOKEN"
afd batch '[{"command": "todo-create", "input": {"title": "One"}}, {"command": "todo-list"}]'
afd stream export-run '{"format": "csv"}'
```

`afd auth` implements the MCP OAuth 2.1 CLI client (`spec/authorization.md`, M9): RFC 9728 protected-resource and RFC 8414 / OIDC Discovery authorization-server metadata discovery, Client ID Metadata Document (CIMD) and pre-registered clients (`--client-id`, `--client-secret-file` / `AFD_OAUTH_CLIENT_SECRET` with explicit `--issuer` / `AFD_OAUTH_ISSUER` binding), authorization code flow with PKCE (`S256`) and loopback `127.0.0.1` callback, and owner-only token storage in `~/.afd/tokens.json` (separate from `state.json`) with automatic expiry refresh and URL/header redaction. Streamable HTTP commands (`connect`, `status`, `tools`, `call`, `batch`, `validate`, `shell`) attach stored OAuth bearer tokens automatically (explicit `-H "Authorization: ..."` / `AFD_HEADERS` always takes precedence; derived routes such as `afd stream` and legacy `sse`/`http` refuse automatic attachment).

`afd batch` sends one `afd-batch` call (a JSON array or a `.json` file; `-s` stops on the
first error, `-t` sets the batch deadline in milliseconds, `-p` the parallelism) and exits 2 when
some commands fail. `afd stream` takes a JSON object or `key=value` pairs and reads AFD's
`POST /stream/<command>` events, which the TypeScript server serves; `-f json` prints one chunk
per line, and Ctrl+C exits 130.

For an agent, set `AFD_FORMAT=json` (or `text`) once. It sets the default output format and
turns on exit codes that are the same for every command. Each failure the CLI raises itself
is then a `CommandResult` failure with a `code` and a `suggestion`, on one stdout line with
JSON and on stderr with text; a server's failed result is printed as the server sent it, as in
TypeScript:

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | The command failed: a failed result, or a batch in which any command failed |
| 2 | Usage: an argument or option was refused before anything was sent (`INVALID_COMMAND_ARGS`) |
| 3 | Not connected: no server is saved, or the connection failed (`NOT_CONNECTED`, `CONNECTION_ERROR`, `UNAUTHORIZED`) |
| 4 | Outcome unknown (`OUTCOME_UNKNOWN`): the request may have been applied, so check before repeating it, or repeat it with the same `--idempotency-key` |
| 130 | `stream` cancelled with Ctrl+C |

Without `AFD_FORMAT` each command keeps its earlier codes, and `afd call` exits 0 even for a
failed result. These are the TypeScript CLI's codes (`packages/cli/README.md`, "Exit Codes").
`afd call`, `afd batch` and `afd stream` make one request and exit, so they skip `tools/list`
when they connect.

With JSON (`AFD_FORMAT=json`, `--json`, or `-f json` on the command), `connect`, `disconnect`,
`status` and `validate` print a `CommandResult` in the TypeScript CLI's shapes
(`packages/cli/README.md`, "Output Formats"). Each `url` has its credentials replaced by `***`:

| Command | `data` on success |
|---------|-------------------|
| `connect` | `{connected: true, url, transport, serverInfo: {name, version}}`, with `warnings` beside `data` when the URL carries credentials or headers were not saved |
| `disconnect` | `{disconnected: true, url}`, or `{disconnected: false}` when nothing was connected |
| `status` | `{connected: true, url, transport, serverInfo}`; `{connected: false}` when no server is saved; `{connected: false, url, transport, error: {code, message, suggestion, retryable}}` when the saved server cannot be reached, which exits 0: `code` is `CONNECTION_ERROR` (retryable) or `UNAUTHORIZED`, or `INVALID_COMMAND_ARGS` when the saved target is not a server URL |
| `validate` | `{mode: "commands", valid, executed, strict, category?, summary: {total, passed, warnings, failed, skipped}, results: [{name, valid, errors, warnings, skipped?, error?}]}` |
| `validate --surface` | `{mode: "surface", valid, strict, warnings, findings, summary, skills?}` |

A refused argument or target is reported before the command runs, as a `CommandResult` only
with `AFD_FORMAT`, as for every command. `transport` and `serverInfo` are left out for `mock`. `status` connects to the saved server to
check it, and takes `-H` like the other commands. When `validate` does not pass, the result is
a failure with code `VALIDATION_FAILED` (exit 1) and the same report in `error.details`.
By default, `validate` inspects each tool's listing (name, description, `inputSchema`,
`_meta.examples` and approval policies) without calling any tool; `--category` filters by
`_meta.category` or `<name>-` prefix, and `--execute` calls only tools positively marked
read-only (`annotations.readOnlyHint: true` or `_meta.mutation: false`).

Arguments are one shell argument: a JSON object or `key=value` pairs (quote it when it holds
several pairs or spaces), whose values are parsed as JSON when they can be (`count=2`,
`done=true`) and kept as strings otherwise (`title=milk`). An empty argument means `{}`. `connect`, `status`, `tools`,
`call`, `validate`, `shell`, `batch` and `stream` send each `-H "Name: value"` header and those
in `AFD_HEADERS` (one per line); headers are never saved.

`afd connect` takes a server URL (or `mock` for testing); it does not start or name
servers. `afd call item-delete --module ./commands.py` instead loads a trusted Python file
exporting `registry`. It prompts for approval on an interactive terminal; `--approve`
explicitly authorizes one retry. JSON or noninteractive calls remain held without that flag.
`--timeout 5000` includes the decision wait. Remote `--approve` is rejected.

## Packages

| Extra       | Contents                                                             |
| ----------- | -------------------------------------------------------------------- |
| (core)      | `CommandResult`, `success()`, `error()`, error types, metadata types, `afd.auth` |
| `[server]`  | MCP server factory, `@define_command`, `create_server()`             |
| `[client]`  | `McpClient`, SSE/HTTP transports, handoff connection handlers       |
| `[cli]`     | Click-based CLI for connecting to MCP servers                        |
| `[testing]` | Assertions, helpers, validators, scenario runner, `mock_server` fixture |

## Related

- [AFD TypeScript](https://github.com/lushly-dev/afd/tree/main/packages) - Original TypeScript implementation
- [AFD Whitepaper](https://github.com/lushly-dev/afd/blob/main/docs/whitepaper/AFD-Whitepaper.md) - Why AFD?
- [Command metadata](https://github.com/lushly-dev/afd/blob/main/spec/command-metadata.md) - What a command declares, in every language

## License

MIT
