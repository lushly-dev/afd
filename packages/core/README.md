# @lushly-dev/afd-core

Core types and utilities for Agent-First Development.

## Installation

```bash
npm install @lushly-dev/afd-core
# or
pnpm add @lushly-dev/afd-core
```

## Overview

This package provides the foundational types used across all AFD packages:

- **CommandResult** - Standard result type with UX-enabling fields
- **CommandError** - Actionable error structure
- **CommandDefinition** - Full command schema with handler
- **MCP types** - Model Context Protocol types for agent communication

## Entry points

| Import | Contents | Runs in |
|--------|----------|---------|
| `@lushly-dev/afd-core` | All types and helpers; not `connectors` or `platform` | Node.js and browsers |
| `@lushly-dev/afd-core/commands` | Command types, `defaultExpose`, `validateCommandName`, `createCommandRegistry`, MCP tool conversion | Node.js and browsers |
| `@lushly-dev/afd-core/result` | `CommandResult`, `success`, `failure`, `error`, `isSuccess`, `isFailure` | Node.js and browsers |
| `@lushly-dev/afd-core/errors` | `CommandError`, `Recovery`, `isCommandRecovery`, `RECOVERY_KINDS`, `ErrorCodes` and the error helpers | Node.js and browsers |
| `@lushly-dev/afd-core/connectors` | `GitHubConnector`, `PackageManagerConnector` and their types | Node.js only |
| `@lushly-dev/afd-core/journal-file` | `FileJournalSink`, a JSON Lines command journal on disk | Node.js only |
| `@lushly-dev/afd-core/journal-indexeddb` | `IndexedDbJournalSink`, a command journal in IndexedDB, and `IndexedDbJournalError` | Browsers, workers and webviews |
| `@lushly-dev/afd-core/platform` | `exec`, `findUp`, `isWindows` and other process helpers | Node.js only |

### Connectors live in their own subpath

`GitHubConnector` and `PackageManagerConnector` spawn processes through
`node:child_process`, so they are exported only from the `connectors` subpath:

```typescript
import { GitHubConnector, PackageManagerConnector } from '@lushly-dev/afd-core/connectors';
```

Since 2.0 the root entry no longer re-exports them, so it bundles for the
browser (for example with `esbuild --bundle --platform=browser`).

### Command journal

`JournalEntry`, the `JournalSink` interface, `MemoryJournalSink`, `createContextDigest` and the
JSON Lines helpers (`serializeJournal`, `parseJournal`) are in the root entry. The file sink needs
`node:fs`, so it has its own subpath:

```typescript
import { FileJournalSink } from '@lushly-dev/afd-core/journal-file';
```

Every sink's `read(range)` takes an inclusive `seq` range (`from`, `to`) and `last`, at most that
many entries from the end of the range, still in `seq` order: `read({ last: 1 })` is the last
entry, which gives the last `seq` without reading the rest. The IndexedDB sink walks back from the
end for it; the file sink still reads the file. A custom sink written before `last` returns the
whole range, so take its tail with `n === 0 ? [] : entries.slice(-n)` when the sink is not
yours (`.slice(-0)` is the whole range). `last` must be a safe integer, 0 or more; anything else
is a `RangeError`.

In a browser, web worker or webview, `IndexedDbJournalSink` keeps the journal in IndexedDB:

```typescript
import { IndexedDbJournalSink } from '@lushly-dev/afd-core/journal-indexeddb';

const sink = new IndexedDbJournalSink({ name: 'my-app-journal' });
await sink.lock(); // rejects with code JOURNAL_LOCKED when another tab is writing
```

It owns the database `name`, with one object store, `entries`, keyed by `seq`, and stores each
entry as the JSON value the file sink would write. `read(range)` reads the inclusive `seq` range
without the lock. As the file sink allows one process per file, this sink allows one writer per
database: before its first `append` it takes the Web Lock `<name>:writer` and holds it until
`close()`. When another context holds it, `append` and `lock()` reject with an
`IndexedDbJournalError` whose `code` is `JOURNAL_LOCKED`, with a `suggestion`, instead of
waiting; call `lock()` at startup to find out before any command runs. Without the Web Locks
API it refuses to write (`JOURNAL_LOCK_UNAVAILABLE`). `close()` resolves once the lock is free;
an append still waiting for the lock then rejects with `JOURNAL_CLOSED`. A read waits for the
appends started before it, as the file sink's does. In Node.js tests, pass `indexedDB` (from
`fake-indexeddb`) and `locks`.

The server package records entries (`createJournalMiddleware`) and replays them
(`replayJournal`). The format is in [`spec/journal.md`](https://github.com/lushly-dev/afd/blob/main/spec/journal.md).

### Contract version

`AFD_CONTRACT_VERSION` is the version of the AFD contract's core this package implements
(`spec/VERSION`): result and errors, dispatch, validation, batch and pipeline, exposure and
the meta-tools, which the TypeScript, Python, Rust and C++ implementations share. Each
profile has its own version in `spec/registry.json`. It is independent of the package
version. `afd-help` reports it as `contractVersion`, and the server advertises it as
`version` in `_meta["dev.afd/contract"]`.

```typescript
import { AFD_CONTRACT_VERSION } from '@lushly-dev/afd-core';
```

### Running processes

`exec(['git', 'status'], options)` from the `platform` subpath never uses a shell. It
captures at most `maxOutputBytes` (default 10 MiB, `DEFAULT_MAX_OUTPUT_BYTES`) from each of
stdout and stderr. Past that it kills the process and returns
`errorCode: 'OUTPUT_LIMIT_EXCEEDED'` with the output captured up to the limit.

## Usage

### Creating Command Results

```typescript
import { success, failure, type CommandResult } from '@lushly-dev/afd-core';

// Successful result with UX-enabling fields
const result: CommandResult<Document> = success(
  { id: 'doc-123', title: 'My Document' },
  {
    confidence: 0.95,
    reasoning: 'Document created with all required fields',
    sources: [{ type: 'template', title: 'Default Template' }]
  }
);

// Failed result with actionable error
const error = failure({
  code: 'VALIDATION_ERROR',
  message: 'Title is required',
  suggestion: 'Provide a title and try again',
  retryable: false
});
```

### Using Type Guards

```typescript
import { isSuccess, isFailure } from '@lushly-dev/afd-core';

if (isSuccess(result)) {
  console.log(result.data); // Typed as T (undefined for void commands)
}

if (isFailure(result)) {
  console.log(result.error); // TypeScript knows error exists
}
```

`isSuccess` checks only `success === true`, so a void command's `success(undefined)` is a success.
`isFailure` checks only `success === false`, so every result is exactly one of the two, and
`{ success: false }` without an `error` is a failure. Results built with `failure()` always carry an
`error`; read one from an untrusted peer defensively (`result.error?.code`).

### Defining Commands

```typescript
import {
  type CommandDefinition,
  createCommandRegistry,
  success,
  validationError
} from '@lushly-dev/afd-core';

interface CreateDocInput {
  title: string;
  content?: string;
}

interface Document {
  id: string;
  title: string;
  content: string;
}

const createDocument: CommandDefinition<CreateDocInput, Document> = {
  name: 'document-create',
  description: 'Creates a new document',
  category: 'documents',
  parameters: [
    { name: 'title', type: 'string', description: 'Document title', required: true },
    { name: 'content', type: 'string', description: 'Document content' }
  ],
  handler: async (input) => {
    if (!input.title) {
      return failure(validationError('Title is required'));
    }
    
    const doc = await db.createDocument(input);
    return success(doc, {
      confidence: 1.0,
      reasoning: 'Document created successfully'
    });
  }
};

// Register and list
const registry = createCommandRegistry();
registry.register(createDocument);
registry.listByExposure('mcp');
```

`createCommandRegistry` is a catalog: register, look up and list commands by category, tag or
exposure. Its `execute`, `executeBatch` and `executeStream` are **deprecated**: they run none of
the server engine's steps (input validation, middleware, contexts, approval and result
metadata), and skip the exposure check when the context names no interface, so a result
can differ from what production returns. Run commands with `createDirectRegistry` from
`@lushly-dev/afd-server` (or `@lushly-dev/afd-server/direct` in a browser), which runs the engine
`createMcpServer` does; add `tools: createDirectToolSurface()` for the MCP tool surface, and run a
batch with `execute('afd-batch', { commands })`. App-to-app calls go through
`createAppCallRegistry(commands, { callGrant })`.

Until they are removed, the deprecated methods keep these rules:

- Pass `{ interface: 'mcp' }` (or `'cli'`, `'agent'`, `'palette'`) as the context to
  `execute`, `executeBatch` or `executeStream` and the command's `expose` options are
  checked on every entry point, including each batch entry.
- `executeBatch` validates the whole request with `isBatchRequest()` before running
  anything, and `options.timeout` is a deadline at any `parallelism`.
- A handler that throws returns `COMMAND_EXECUTION_ERROR` without the exception message
  or stack. Pass `createCommandRegistry({ devMode: true })` to include them.

Batch and stream execution live in `executeBatch()` and `executeStream()`, which take an
`execute` callback like `executePipeline()`, so other hosts can reuse the same semantics. The MCP
server uses them too.

`executeStream()` does not stream incrementally: the command runs to completion, then its result is
turned into chunks (one `data` chunk per array item, or one for any other value, then `complete`).
`StreamableCommand` is metadata only. The deprecated `registry.executeStream(name, input, { signal, timeout })`
honors both options: `timeout` is a deadline for the whole stream, after which the command's
signal aborts and the stream ends with a `STREAM_TIMEOUT` error chunk, even if the command ignores
the signal.

### Creating Errors

```typescript
import {
  validationError,
  notFoundError,
  rateLimitError,
  createError
} from '@lushly-dev/afd-core';

// Pre-built error factories
const err1 = validationError('Invalid email format');
const err2 = notFoundError('Document', 'doc-123');
const err3 = rateLimitError(60); // Retry after 60 seconds

// Custom errors
const err4 = createError('CUSTOM_ERROR', 'Something went wrong', {
  suggestion: 'Try doing X instead',
  retryable: true,
  details: { foo: 'bar' }
});
```

### MCP Integration

```typescript
import {
  createMcpRequest,
  commandToMcpTool,
  type McpRequest,
  type McpTool
} from '@lushly-dev/afd-core';

// Convert command to MCP tool format
const tool: McpTool = commandToMcpTool(createDocument);

// Create MCP request
const request: McpRequest = createMcpRequest('tools/call', {
  name: 'document-create',
  arguments: { title: 'New Doc' }
});
```

### Pipelines

`executePipeline` runs chained steps; the server's `afd-pipe` tool and `DirectClient.pipe` both use it.
Variable references follow [`spec/pipeline-variables.md`](https://github.com/lushly-dev/afd/blob/main/spec/pipeline-variables.md)
and the `PipelineResult` wire rules live in [`spec/schema/README.md`](https://github.com/lushly-dev/afd/blob/main/spec/schema/README.md#pipelineresult),
which Python, Rust and C++ implement too.

Per [`spec/schema/README.md`](https://github.com/lushly-dev/afd/blob/main/spec/schema/README.md#pipelineresult),
`result.data` holds the **last successful step's** `data` (omitted when no step succeeded), and
`result.metadata.confidence` is the minimum confidence across **successful** steps (defaulting to
`1` when successful steps omit `confidence`, or `0` when none succeeded). If a conditional step is
skipped or fails, `result.data` can still hold another successful step's answer—either an earlier
step (as in the three-step example below) or a later step that succeeded after a false `when` or
under `continueOnFailure`—and `result.metadata.confidence` can still be `1`.

Give the requested step an alias (`as`) that no other step in the request uses, and inspect
`result.steps` for both `command` and `status` before reporting success (the lookup returns the
first matching alias):

- **`success`**: the aliased step matches the requested `command` and has `status === 'success'`.
- **`skipped`**: the aliased step matches `command` and has `status === 'skipped'`; `step.error` is
  present when the step was skipped due to a pipeline timeout (`PIPELINE_TIMEOUT`) or caller
  cancellation (`COMMAND_CANCELLED`), and absent for a false `when` condition or another step's
  non-timeout failure (including `UNSUPPORTED_OPTION` on a later step). Any last successful step's
  answer stays in `result.data`.
- **`failed`**: the aliased step matches `command` and has `status === 'failure'`; inspect
  `step.error` while any last successful step's answer stays in `result.data`.
- **`missing`**: no step has that alias, or the step at that alias ran a different `command`. For a
  pre-execution rejection (one synthetic step with `index: -1` and `command: ''`), check
  `result.steps[0]` when `index === -1` and read its `error` (`code` and `suggestion`) to
  distinguish a rejected request from a mistyped alias.

Data truthiness cannot establish success. Checking `if (result.data)` mistakes another successful
step for the requested step when the requested step was skipped or failed, and checking
`if (step.data)` drops valid `false`, `0`, `""` or explicit `null` payloads. Establish success from
`step.status` and `step.command` first; where data is expected, check presence instead of truthiness
(`step.data !== undefined` in TypeScript; `'data' in step.model_fields_set` on a Python
`StepResult`, or `'data' in step` on a wire dict from `to_wire`) so `false`, `0` and explicit `null`
remain distinct from omitted `data`. The existing behavior vectors in
[`spec/vectors/pipeline-variables.json`](https://github.com/lushly-dev/afd/blob/main/spec/vectors/pipeline-variables.json)
and [`spec/vectors/batch-controls.json`](https://github.com/lushly-dev/afd/blob/main/spec/vectors/batch-controls.json)
pin explicit `null` vs. omitted `data`, retained last-successful-step `data`, `PIPELINE_TIMEOUT`
on skipped steps, and synthetic `index: -1` rejections across implementations.

#### TypeScript example (effect-free local stub)

```typescript
import {
  createError,
  executePipeline,
  failure,
  success,
  type CommandError,
  type CommandExecutor,
  type CommandResult,
  type PipelineRequest,
  type PipelineResult,
} from '@lushly-dev/afd-core';

function createLocalStub(options: {
  items: Array<{ id: string }>;
  invoiceResult?: CommandResult;
}): CommandExecutor {
  return async (name, input) => {
    if (name === 'user-get') return success({ id: 'u-1', email: 'ada@example.com' });
    if (name === 'order-list') {
      const { currency } = input as { currency: string };
      return success({ items: options.items, currency });
    }
    if (name === 'invoice-send') {
      return options.invoiceResult ?? success({ sent: true });
    }
    return failure(
      createError('COMMAND_NOT_FOUND', `Unknown command: ${name}`, {
        suggestion: 'Check the step command name and try again',
      })
    );
  };
}

type RequestedStepOutcome =
  | { outcome: 'success'; hasData: boolean; data: unknown }
  | {
      outcome: 'skipped';
      error: CommandError | undefined;
      hasLastSuccessfulData: boolean;
      lastSuccessfulData: unknown;
    }
  | {
      outcome: 'failed';
      error: CommandError | undefined;
      hasLastSuccessfulData: boolean;
      lastSuccessfulData: unknown;
    }
  | {
      outcome: 'missing';
      rejectionError: CommandError | undefined;
      hasLastSuccessfulData: boolean;
      lastSuccessfulData: unknown;
    };

function checkRequestedStep(
  result: PipelineResult,
  alias: string,
  command: string
): RequestedStepOutcome {
  const hasLastSuccessfulData = result.data !== undefined;
  const rejectionError = result.steps[0]?.index === -1 ? result.steps[0].error : undefined;
  const step = result.steps.find((s) => s.alias === alias);
  if (!step || step.command !== command) {
    return {
      outcome: 'missing',
      rejectionError,
      hasLastSuccessfulData,
      lastSuccessfulData: result.data,
    };
  }
  if (step.status === 'success') {
    // Preserve false, 0 and explicit null while distinguishing omitted data.
    return { outcome: 'success', hasData: step.data !== undefined, data: step.data };
  }
  if (step.status === 'skipped') {
    return {
      outcome: 'skipped',
      error: step.error,
      hasLastSuccessfulData,
      lastSuccessfulData: result.data,
    };
  }
  if (step.status === 'failure') {
    return {
      outcome: 'failed',
      error: step.error,
      hasLastSuccessfulData,
      lastSuccessfulData: result.data,
    };
  }
  return {
    outcome: 'missing',
    rejectionError,
    hasLastSuccessfulData,
    lastSuccessfulData: result.data,
  };
}

const request: PipelineRequest = {
  input: { userId: 'u-1' }, // any JSON value; steps read it as $input
  steps: [
    { command: 'user-get', input: { id: '$input.userId' }, as: 'user' },
    { command: 'order-list', input: { userId: '$prev.id', currency: '$$USD' } },
    {
      command: 'invoice-send',
      input: { email: '$steps.user.email' },
      as: 'invoice',
      when: { $exists: '$prev.items[0]' },
    },
  ],
};

// Skipped: order-list returns no items, result.data retains order-list's output, confidence is 1.
const skipped = await executePipeline(request, createLocalStub({ items: [] }));
checkRequestedStep(skipped, 'invoice', 'invoice-send');
// { outcome: 'skipped', error: undefined, hasLastSuccessfulData: true, lastSuccessfulData: { items: [], currency: '$USD' } }

// Failed: invoice-send fails, result.data still retains order-list's output, confidence is 1.
const failed = await executePipeline(
  request,
  createLocalStub({
    items: [{ id: 'ord-1' }],
    invoiceResult: failure(
      createError('INVOICE_DELIVERY_FAILED', 'Mailbox temporarily unavailable', {
        suggestion: 'Retry invoice-send once mail delivery recovers',
        retryable: true,
      })
    ),
  })
);
checkRequestedStep(failed, 'invoice', 'invoice-send');
// { outcome: 'failed', error: { code: 'INVOICE_DELIVERY_FAILED', ... }, hasLastSuccessfulData: true, lastSuccessfulData: { items: [{ id: 'ord-1' }], currency: '$USD' } }
```

#### Python equivalent (effect-free local stub)

```python
from typing import Any

from afd import CommandResult, error, success
from afd.core.pipeline import (
    PipelineRequest,
    PipelineResult,
    PipelineStep,
    StepStatus,
    execute_pipeline,
)


def make_local_stub(
    items: list[dict[str, str]],
    invoice_result: CommandResult[Any] | None = None,
):
    async def stub(name: str, input: dict[str, Any]) -> CommandResult[Any]:
        if name == "user-get":
            return success({"id": "u-1", "email": "ada@example.com"})
        if name == "order-list":
            return success({"items": items, "currency": input["currency"]})
        if name == "invoice-send":
            return invoice_result if invoice_result is not None else success({"sent": True})
        return error(
            "COMMAND_NOT_FOUND",
            f"Unknown command: {name}",
            suggestion="Check the step command name and try again",
        )

    return stub


def check_requested_step(
    result: PipelineResult[Any],
    alias: str,
    command: str,
) -> dict[str, Any]:
    has_last_successful = "data" in result.model_fields_set
    rejection_error = (
        result.steps[0].error if result.steps and result.steps[0].index == -1 else None
    )
    step = next((s for s in result.steps if s.alias == alias), None)
    if step is None or step.command != command:
        return {
            "outcome": "missing",
            "rejection_error": rejection_error,
            "has_last_successful_data": has_last_successful,
            "last_successful_data": result.data,
        }
    if step.status == StepStatus.SUCCESS:
        # model_fields_set preserves False, 0 and explicit None while detecting omitted data.
        return {
            "outcome": "success",
            "has_data": "data" in step.model_fields_set,
            "data": step.data,
        }
    if step.status == StepStatus.SKIPPED:
        return {
            "outcome": "skipped",
            "error": step.error,
            "has_last_successful_data": has_last_successful,
            "last_successful_data": result.data,
        }
    if step.status == StepStatus.FAILURE:
        return {
            "outcome": "failed",
            "error": step.error,
            "has_last_successful_data": has_last_successful,
            "last_successful_data": result.data,
        }
    return {
        "outcome": "missing",
        "rejection_error": rejection_error,
        "has_last_successful_data": has_last_successful,
        "last_successful_data": result.data,
    }


request = PipelineRequest(
    input={"userId": "u-1"},
    steps=[
        PipelineStep(command="user-get", input={"id": "$input.userId"}, as_="user"),
        PipelineStep(command="order-list", input={"userId": "$prev.id", "currency": "$$USD"}),
        PipelineStep(
            command="invoice-send",
            input={"email": "$steps.user.email"},
            as_="invoice",
            when={"$exists": "$prev.items[0]"},
        ),
    ],
)

skipped = await execute_pipeline(request, make_local_stub(items=[]))
check_requested_step(skipped, "invoice", "invoice-send")
# {'outcome': 'skipped', 'error': None, 'has_last_successful_data': True, 'last_successful_data': {'items': [], 'currency': '$USD'}}

failed = await execute_pipeline(
    request,
    make_local_stub(
        items=[{"id": "ord-1"}],
        invoice_result=error(
            "INVOICE_DELIVERY_FAILED",
            "Mailbox temporarily unavailable",
            suggestion="Retry invoice-send once mail delivery recovers",
            retryable=True,
        ),
    ),
)
check_requested_step(failed, "invoice", "invoice-send")
# {'outcome': 'failed', 'error': CommandError(...), 'has_last_successful_data': True, 'last_successful_data': {'items': [{'id': 'ord-1'}], 'currency': '$USD'}}
```

#### Reference and execution rules

- A string is a reference only when the **whole string** is `$prev`, `$first`, `$steps[N]`,
  `$steps.<alias>` or `$input`, optionally followed by `.<path>` (`user.name`, `items[2]`, `items.2`).
  `$prev` is the last successful step. Other strings (`$9.99`, `$HOME`) pass through unchanged,
  `$$` sends a literal `$` (`'$$USD'` becomes `'$USD'`), and strings over 1024 characters are literals.
- `$input` is the request's `input` field. **It is never the executor's `context`**; before this
  change it resolved to that context, so trace IDs, auth or other host values could be copied into a
  command input.
- Paths follow only own keys of plain JSON objects and in-bounds array indices. `constructor`,
  `__proto__`, any `__`-prefixed segment and array `length` never resolve.
- An unresolved reference is omitted from an object and becomes `null` in an array. In `when`
  conditions it is absent: `$exists` is false and every comparison with it is false.
- Step inputs or a request `input` nested deeper than 64 levels fail with `VALIDATION_ERROR` before
  any step runs. A malformed request fails with `INVALID_PIPELINE_REQUEST`.
- Step data is copied (`structuredClone`) when it is recorded and when it is resolved, so a handler
  that mutates its input cannot change another step's data.
- Steps run one after another. `options.parallel: true` and a step with `stream: true` are not
  implemented: the offending step (step 0 for `parallel`) fails with `UNSUPPORTED_OPTION` and every
  other step is skipped, before any command runs. `PipelineStep.stream` and `options.onProgress` are
  deprecated; `onProgress` is accepted but never called.

## Types

### CommandResult<T>

The standard return type for all AFD commands:

```typescript
interface CommandResult<T> {
  // Core fields
  success: boolean;
  data?: T;
  error?: CommandError;
  
  // UX-enabling fields
  confidence?: number;      // 0-1
  reasoning?: string;       // Why this result
  sources?: Source[];       // Information sources
  plan?: PlanStep[];        // Multi-step plan
  alternatives?: Alternative<T>[];
  warnings?: Warning[];
  metadata?: ResultMetadata;
}
```

### CommandError

Actionable error structure:

```typescript
interface CommandError {
  code: string;           // Machine-readable code
  message: string;        // Human-readable message
  suggestion?: string;    // What user can do
  retryable?: boolean;    // Can retry help?
  details?: Record<string, unknown>;
  cause?: CommandError | Error;
}
```

`wrapError()` turns a thrown `Error` into a plain `CommandError`: it keeps the message
and any `code`, `suggestion` and `retryable` fields, drops everything else (such as a
Node system error's `path`), never puts the stack in `details`, and keeps `cause` only
when it is a `CommandError`. `isCommandError()` returns `false` for `Error` instances.
A Node system error (`ENOENT`, `EACCES`, ... with Node's `errno` or `syscall`, or a common
POSIX code) keeps its code, but its message, which names the file or address, is replaced
with a generic one such as `A system error occurred: ENOENT (no such file or directory)`.

### CommandDefinition

Full command schema:

```typescript
interface CommandDefinition<TInput, TOutput> {
  name: string;
  description: string;
  category?: string;
  parameters: CommandParameter[];
  returns?: JsonSchema;
  errors?: string[];
  handler: CommandHandler<TInput, TOutput>;
  version?: string;
  tags?: string[];
  mutation?: boolean;
  executionTime?: 'instant' | 'fast' | 'slow' | 'long-running';
}
```

## License

MIT
