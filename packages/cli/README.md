# @lushly-dev/afd-cli

Command-line interface for Agent-First Development.

## Installation

```bash
npm install -g @lushly-dev/afd-cli
# or
pnpm add -g @lushly-dev/afd-cli
```

## Usage

### Connect to a Server

```bash
# Connect to an MCP server (MCP Streamable HTTP; 2026-07-28 when the server offers it)
afd connect http://localhost:3100/mcp

# Connect to an AFD server's deprecated /sse lane
afd connect http://localhost:3100/sse

# Check connection status
afd status
```

### Authenticate

#### OAuth 2.1 (MCP 2026-07-28)

For hosted MCP servers that require OAuth 2.1 (`spec/authorization.md`, M9), sign in with `afd auth login`:

```bash
# Discover RFC 9728 + RFC 8414 metadata and sign in with PKCE (S256)
afd auth login https://loam.example.com/mcp

# Pre-registered confidential client (secret bound to --issuer / AFD_OAUTH_ISSUER)
afd auth login https://loam.example.com/mcp --client-id my-cli-client \
  --client-secret-file ~/.config/loam.secret --issuer https://auth.example.com

# Print the authorize URL without launching a browser (also automatic when non-interactive)
afd auth login https://loam.example.com/mcp --no-browser

# Inspect stored sessions (never prints raw tokens), refresh, or log out
afd auth status
afd auth refresh https://loam.example.com/mcp
afd auth logout https://loam.example.com/mcp
```

`afd auth login` probes the MCP endpoint for a 401 `WWW-Authenticate` challenge before falling back to RFC 9728 protected-resource metadata and RFC 8414 / OpenID Connect Discovery authorization-server metadata, supports Client ID Metadata Documents (CIMD, default `https://afd.dev/oauth/cli-client.json`) and pre-registered clients, runs the authorization code flow with PKCE (`S256`) on an ephemeral `127.0.0.1` loopback redirect, and stores tokens in a separate owner-only `tokens.json` file outside `config.json`. Subsequent Streamable HTTP commands (`connect`, `status`, `tools`, `call`, `batch`, `validate`, `shell`, `scenario run`) attach the stored bearer token automatically to the exact bound resource URL and refresh it when expiring. Derived routes (`afd stream` targeting `/stream/<command>` and legacy `http`/`sse` transports) never receive a stored OAuth token automatically; pass `--header` or `AFD_HEADERS` explicitly if trusted.

#### Request Headers

Pass static credentials as request headers, not in the URL. `-H, --header "Name: value"`
is accepted by every command that connects (`connect`, `status`, `tools`,
`call`, `batch`, `stream`, `validate`, `shell`, `scenario run`) and can be
repeated. The `AFD_HEADERS` environment variable supplies the same headers, one
`Name: value` per line; a `--header` with the same name wins, and an explicit
`Authorization` header always takes precedence over stored OAuth tokens.

```bash
# One command
afd call todo-list --header "Authorization: Bearer $TOKEN"

# Every command in this shell session
export AFD_HEADERS="Authorization: Bearer $TOKEN"
afd connect https://api.example.com/sse
afd call todo-list
```

Headers are sent with every request, including the SSE stream and `stream`
requests, and are **never saved**: `afd connect --header ...` checks the
connection, but later commands need the header again (or `AFD_HEADERS`).

When the CLI prints a server URL, it replaces credentials with `***`: the
userinfo (`https://user:pass@...`) and the values of query parameters whose
names contain `token`, `key`, `secret`, `auth`, `password`, `signature` or
`credential`. Because `fetch` refuses URLs containing credentials, server URLs
with embedded userinfo are rejected up front as `INVALID_COMMAND_ARGS` (exit 2
with `AFD_FORMAT`, 1 without) with the URL redacted and a suggestion to pass
`--header` or `AFD_HEADERS`, before any request or config write. Query-parameter
credentials still connect and trigger `URL_CONTAINS_CREDENTIALS` when saved by
`afd connect`.

### List Tools

```bash
# List all available tools
afd tools

# Filter by category
afd tools --category document

# Output as JSON
afd tools --format json
```

Text output groups tools by `_meta.category`. A tool without a category is
grouped by its kebab-case domain, the part of the name before the first `-`
(`todo-create` → `todo`), which is also what `--category` matches.

### Call Commands

```bash
# Call with JSON arguments
afd call document-create '{"title": "My Document"}'

# Call with key=value pairs
afd call document-get id=doc-123

# Quote values that contain spaces
afd call document-create 'title="Quarterly report" tags=["q3", "finance"]'

# Verbose output (shows reasoning, sources, etc.)
afd call document-analyze id=doc-123 --verbose

# Output as JSON
afd call document-list --format json

# Use another server for one call without replacing the saved connection
afd call document-list --connect http://localhost:3200/mcp --format json
```

Arguments are one JSON object, or whitespace-separated `key=value` pairs. A
value is read as JSON when it parses (`count=2`, `done=true`,
`tags=["a", "b"]`, `title="Two words"`) and as a string otherwise
(`id=doc-123`, `note='single-quoted text'`). A word without `=` is an error.
`stream` and the shell parse arguments the same way.

### Approvals

A command whose `approval` policy holds it fails with `APPROVAL_REQUIRED`
when the server installs `createApprovalMiddleware` (see
`spec/approvals.md`, "Approvals"). `afd call` can approve it when it
runs the command in-process, on the registry a module exports:

```bash
# On a terminal: shows the summary and expiry, asks "Approve? [y/N]", and on
# yes retries the same command and input through a private approval exchange
afd call todo-delete id=42 --module ./dist/registry.js

# Scripts: approve without asking
afd call todo-delete id=42 --module ./dist/registry.js --approve --format json
```

`--module` takes the same exports as `afd replay`: a registry or a factory
returning one. The CLI uses a private approval exchange: the middleware-issued
credential stays out of held results and is released to one retry only after
approval. The server checks command/input/actor binding, expiry and replay.
The exchange also works when the CLI and project load separate copies of core. `--approve` approves once: when the retry is held
again (an expired token, say), the result is printed and the exit code is 1.
On a terminal, a held retry asks again.

With no terminal and no `--approve`, the `APPROVAL_REQUIRED` result is
printed unchanged (JSON intact with `--format json`) and the exit code is 1.

Over MCP (`--connect` or a saved connection) `--approve` is rejected: approval
evidence must come from trusted code, never from tool arguments. A server
that relays approvals (`relay: 'mcp-elicitation'`) asks the person behind the
client through a form elicitation, which the CLI asks at a terminal (`[y/N]`)
and answers. With no terminal, or against a server without the relay, the
`APPROVAL_REQUIRED` result is printed unchanged. A client the server names as
an approver carries evidence in `_meta["dev.afd/approval"]`; the CLI is not
one.

### Validate Commands

```bash
# Check the connected server's tool listing (executes nothing)
afd validate

# Also call read-only tools and validate their CommandResult envelopes
afd validate --execute

# Validate specific category
afd validate --category document

# Strict mode (warnings become errors)
afd validate --strict

# Verbose output
afd validate --verbose
```

By default, `afd validate` never calls a tool. It checks what `tools/list`
advertises: names, descriptions, input schemas, and `_meta.examples`.

`--execute` also calls each read-only tool and validates the returned `CommandResult`:

- Only tools positively marked read-only (`annotations.readOnlyHint: true` or
  `_meta.mutation: false`, without `mutation: true`, `destructive: true`,
  `destructiveHint: true`, or `readOnlyHint: false`) are called.
- Tools marked mutating or destructive, or carrying no read-only marker (such as
  unannotated tools from non-AFD MCP servers), are never called; each one is
  listed as `skipped` with the reason.
- Each call uses `_meta.examples[0].input` when the server advertises an
  example, and `{}` otherwise.

`--category <name>` matches the tool's `_meta.category`. Tools without a
category match when their name starts with `<name>-` (for example, `todo`
matches `todo-create`).

### Interactive Shell

```bash
# Start interactive mode (reopens the saved connection, if any)
afd shell

# Connect to another server and save it as the default connection
afd shell --url http://localhost:3100/mcp

# Choose the transport and timeout, send a header, and never reconnect
afd shell --url http://localhost:3100/mcp --transport streamable-http --timeout 10000 \
  --header "Authorization: Bearer $TOKEN" --no-reconnect
```

In the shell:

```
afd:connected> tools
afd:connected> tools todo
afd:connected> todo-create {"title": "Buy  oat milk"}
afd:connected> call todo-get id=todo-123
afd:connected> todo-update id=todo-123 title="Buy oat milk"
afd:connected> connect http://localhost:3200/message http
afd:connected> help
afd:connected> exit
```

- Only the first word is split off a line. Tool arguments are parsed from the
  rest of the line as it was typed, so spaces inside JSON strings and quoted
  values are kept.
- `<name> [args]` calls a tool without `call` when the name is in the server's
  tool list, or when it looks like an AFD command name (`domain-action`, or a
  legacy dotted name). Grouped and lazy servers do not list every command.
  Shell commands (`status`, `tools`, ...) take precedence; use `call <name>`
  for a tool with the same name.
- `--url` and `connect <url> [streamable-http|sse|http]` pick `sse` for a URL
  ending in `/sse`, `http` for one ending in `/message`, and `streamable-http`
  otherwise, and save the URL together with its transport and timeout. Without `--url`, the shell reopens the saved connection with its
  saved transport and timeout.
- The shell reconnects when its connection drops, unless you pass
  `--no-reconnect` or the saved connection was made with
  `afd connect --no-reconnect`.
- `exit` (or closing piped input) finishes every command already entered, then
  disconnects. Lines after `exit` are ignored.

### Batch and Stream

```bash
# Several commands in one request (exit code 2 if any command failed; 1 with AFD_FORMAT set)
afd batch '[{"command":"todo-create","input":{"title":"A"}},{"command":"todo-list"}]'

# Opt-in atomic batch: validates up front, runs sequentially, and rolls back via undoCommand on failure
afd batch '[{"command":"todo-create","input":{"title":"A"}},{"command":"todo-create","input":{"title":"B"}}]' --atomic

# Stream a command's results with progress
afd stream export-run format=csv
```

`afd batch --atomic` sets `options.atomic: true` ([`spec/atomic-batch.md`](../../spec/atomic-batch.md)). Before sending, the client checks that the host advertises the `atomic-batch` contract profile (`_meta["dev.afd/contract"].profiles["atomic-batch"]`) or `options.properties.atomic` on `afd-batch`'s `inputSchema`; against an older host that advertises neither, the CLI refuses locally with `UNSUPPORTED_OPTION` so the batch is never silently executed as an ordinary batch.

### Scenarios

```bash
# Run JTBD scenario files against a server
afd scenario run ./scenarios --server http://localhost:3100/mcp

# Keep going after a scenario fails
afd scenario run ./scenarios --server http://localhost:3100/mcp --no-stop-on-failure

# Fail if any scenario file does not parse (recommended in CI)
afd scenario run ./scenarios --server http://localhost:3100/mcp --fail-on-parse-error
```

Scenario files run in path order. By default the run stops after the first
scenario that does not pass (including a `partial` one, where some steps
failed); `--no-stop-on-failure` runs them all. Within a scenario, a failed step
always skips the remaining steps unless that step sets `continueOnFailure`.
A step's `meta` (such as `{ dev.afd/idempotencyKey: k1 }`) is sent as the call's
`_meta`; the file format is in `packages/testing/README.md`.

A file that does not parse is skipped. Text output warns about it; the JSON
report lists it in `parseErrors`, with its `path` and `error`. By default the
run still exits 0 when the scenarios that parsed pass; pass
`--fail-on-parse-error` to exit non-zero when any file does not parse (the
scenarios that parsed still run and are reported). With JSON output (`--json` or
`AFD_FORMAT=json`), when no scenario files match, `scenario run` prints a
`NOT_FOUND` JSON failure with a suggestion and exits 1.

`scenario run`, `scenario validate` and `scenario coverage` have two JSON shapes:

- **`AFD_FORMAT=json`** prints one `CommandResult`, as every command does. The
  report is in `data`, or in `error.details` when the command did not pass
  ([JSON](#json)).
- **`--json`** prints the report by itself, with no `success` field. It wins
  when `AFD_FORMAT=json` is set too. A failure that has no report, such as a
  refused option, is then still a `CommandResult` failure. Without
  `AFD_FORMAT=json`, some of those failures are text on stderr.

`scenario init` has no `--json`; it follows `AFD_FORMAT`.

### Replay a Journal

```bash
# Replay a JSON Lines journal against a fresh registry and diff each result
afd replay session.jsonl --module ./dist/registry.js

# CI: JSON report, ignore a field that legitimately changes, stop at the first divergence
afd replay session.jsonl --module ./dist/registry.js --format json \
  --ignore data.updatedAt --stop-on-divergence
```

`afd replay` reads a journal written by `createJournalMiddleware` (format in
[`spec/journal.md`](https://github.com/lushly-dev/afd/blob/main/spec/journal.md)) and replays it with `replayJournal`
from `@lushly-dev/afd-server`. Each entry is reported as `same`, `different`
(with the paths that changed) or `error`; the exit code is 1 when any entry is
not `same`, so the command works as a CI regression check.

`--module` names a JavaScript module whose default export (or the export named
by `--export`) is a registry, such as the result of `createMcpServer()`, or a
function, possibly async, returning one. A factory is called once, so the
registry starts empty; give it the same middleware as the recording server.

The CLI replays with the `@lushly-dev/afd-server` the module itself resolves
(its own `node_modules`), falling back to the CLI's copy, so the registry's
journal middleware recognizes the replay and records nothing.

Replay runs in-process only. Each call gets its recorded clock readings,
random values, actor, interface and trace ID, which an MCP connection cannot
carry, and replaying into a long-lived server would re-run its mutations
against existing state. `--from`/`--to` also start from a fresh registry, so
state written by earlier entries is missing and can cause divergence.

Replay executes the journal's commands against the module's real handlers, and
`--module` is code the CLI runs: replay only journals you trust, or give the
registry fake dependencies. To bound memory, files over 64 MiB, lines over
1 MiB (`--max-line-bytes`) and journals over 10,000 entries (`--max-entries`,
counted before `--from`/`--to`) are rejected before parsing. There is no
per-command timeout. `metadata.executionTimeMs` is always left out of the
comparison.

## Commands

| Command | Description |
|---------|-------------|
| `auth login\|status\|refresh\|logout` | Sign in to OAuth 2.1 MCP servers and manage stored tokens |
| `connect <url>` | Connect to an MCP server |
| `disconnect` | Disconnect from server |
| `status` | Show connection status |
| `tools` | List available tools |
| `call <name> [args]` | Call a tool with arguments |
| `batch <commands>` | Run several commands in one request |
| `stream <name> [args]` | Stream a command's results |
| `validate` | Validate the tool listing (and, with `--execute`, command results) |
| `shell` | Start interactive mode |
| `scenario run\|validate\|init` | Run, check or create JTBD scenario files |
| `replay <file>` | Replay a command journal in-process and diff the results |

## Options

### Global Options

| Option | Description |
|--------|-------------|
| `-V, --version` | Output version number |
| `-h, --help` | Display help |

### connect

| Option | Description |
|--------|-------------|
| `-t, --transport <type>` | Transport type (streamable-http, sse, http). Default: inferred from the URL |
| `--timeout <ms>` | Connection timeout. Default: 30000 |
| `--no-reconnect` | Save the connection with auto-reconnect off, so `afd shell` does not reconnect it when it drops. One-shot commands never reconnect |
| `-H, --header <header>` | Request header `"Name: value"`, repeatable. Not saved |
| `-f, --format <format>` | Output format (json, text). Default: text, or `AFD_FORMAT` ([Output Formats](#output-formats)) |

### disconnect

| Option | Description |
|--------|-------------|
| `-f, --format <format>` | Output format (json, text). Default: text, or `AFD_FORMAT` ([Output Formats](#output-formats)) |

### status

| Option | Description |
|--------|-------------|
| `-H, --header <header>` | Request header `"Name: value"`, repeatable |
| `-f, --format <format>` | Output format (json, text). Default: text, or `AFD_FORMAT` ([Output Formats](#output-formats)) |

### auth

| Option | Description |
|--------|-------------|
| `login [url]` | Sign in via OAuth 2.1 authorization code + PKCE (`S256`). Default URL: saved connection |
| `--client-id <id>` | Pre-registered client ID or CIMD HTTPS URL (also `AFD_OAUTH_CLIENT_ID`) |
| `--client-secret-file <path>` | Owner-only file holding a confidential client secret (or `AFD_OAUTH_CLIENT_SECRET`; never persisted) |
| `--issuer <url>` | Authorization server issuer (required when using a client secret; also `AFD_OAUTH_ISSUER`) |
| `--scope <scopes>` | Space-separated OAuth scopes to request |
| `--redirect-port <port>` | Pin the `127.0.0.1` loopback callback port (default: ephemeral) |
| `--no-browser` | Print the authorization URL without opening a browser (automatic when non-interactive) |
| `--no-offline` | Do not request `offline_access` automatically |
| `--timeout <ms>` | Browser authorization timeout in milliseconds. Default: 300000 |
| `status [url]` | List stored OAuth sessions without printing token values (`-f, --format json\|text`) |
| `refresh [url]` | Force-refresh the stored token (`--client-secret-file`, `--issuer`, `-f, --format`) |
| `logout [url]` | Remove stored tokens for one server, or `--all` to clear every session |

### tools

| Option | Description |
|--------|-------------|
| `-c, --category <name>` | Filter by `_meta.category` (or `<name>-` name prefix) |
| `-f, --format <format>` | Output format (json, text). Default: text, or `AFD_FORMAT` ([Output Formats](#output-formats)) |
| `--refresh` | Force refresh from server |

### call

| Option | Description |
|--------|-------------|
| `--connect <url>` | Use a server URL for this call only |
| `--transport <type>` | Transport for `--connect` (streamable-http, sse, http). Default: inferred from the URL |
| `--timeout <ms>` | Connection timeout for this call |
| `-H, --header <header>` | Request header `"Name: value"`, repeatable |
| `-f, --format <format>` | Output format (json, text). Default: text, or `AFD_FORMAT` ([Output Formats](#output-formats)) |
| `-v, --verbose` | Show detailed output |
| `-m, --module <path>` | Run the command in-process on the registry this module exports, instead of over MCP |
| `--export <name>` | Export to use from `--module`. Default: `default` |
| `--approve` | Approve a call held for approval without asking (needs `--module`) |
| `--idempotency-key <key>` | Send the call with this idempotency key (`spec/idempotency.md`); repeat a call whose outcome you do not know with the same key |
| `--meta <key=value>` | Send a `_meta` value with the call, repeatable, such as a declared context field (`--meta dev.example/tenant=acme`); the value is parsed as JSON when it can be. Not with `--module` |
| `--context <name>` | Run the call in this context (`_meta["dev.afd/context"]`). Not with `--module` |

### stream

| Option | Description |
|--------|-------------|
| `-t, --timeout <ms>` | Timeout for the whole stream. Default: 60000 |
| `-f, --format <format>` | Output format (json, text). Default: text, or `AFD_FORMAT` ([Output Formats](#output-formats)) |
| `--no-progress` | Hide progress updates |
| `-H, --header <header>` | Request header `"Name: value"`, repeatable |
| `--meta <key=value>` | Send a `_meta` value in the stream's body, repeatable, such as a declared context field (`--meta dev.example/tenant=acme`); the value is parsed as JSON when it can be |
| `--context <name>` | Run this stream in this context (`_meta["dev.afd/context"]`); `/stream` takes it when the stream has no MCP session (#4184) |
| `--confirm <command>` | Confirm this command up front (the `Afd-Confirm` header), repeatable; `/stream` cannot ask |

### validate

| Option | Description |
|--------|-------------|
| `-c, --category <name>` | Validate only tools whose `_meta.category` (or `<name>-` name prefix) matches |
| `--execute` | Also call read-only tools (`annotations.readOnlyHint: true` or `_meta.mutation: false`) and validate their result; skips mutation, destructive, and unmarked tools |
| `--strict` | Treat warnings as errors |
| `-v, --verbose` | Show detailed results |
| `-H, --header <header>` | Request header `"Name: value"`, repeatable |
| `-f, --format <format>` | Output format (json, text). Default: text, or `AFD_FORMAT` ([Output Formats](#output-formats)) |

### shell

| Option | Description |
|--------|-------------|
| `-u, --url <url>` | Server URL to connect to and save. Default: the saved connection |
| `-t, --transport <type>` | Transport (streamable-http, sse, http). Default: the saved one, or inferred from the URL |
| `--timeout <ms>` | Request timeout. Default: the saved timeout, or 30000 |
| `--no-reconnect` | Do not reconnect when the connection drops |
| `-H, --header <header>` | Request header `"Name: value"`, repeatable. Not saved |

### scenario run

| Option | Description |
|--------|-------------|
| `-s, --server <url>` | Server to test against (required) |
| `-t, --transport <type>` | Transport (streamable-http, sse, http). Default: inferred from the URL |
| `--stop-on-failure` / `--no-stop-on-failure` | Stop after the first failing scenario (default), or run them all |
| `--fail-on-parse-error` | Exit non-zero if any scenario file fails to parse (scenarios that parse still run and are reported) |
| `--timeout <ms>` | Timeout per command. Default: 30000 |
| `-H, --header <header>` | Request header `"Name: value"`, repeatable |
| `--json` | Print the bare report ([Scenarios](#scenarios)). Without it, `AFD_FORMAT` sets the format |
| `-v, --verbose`, `--no-color` | Detail and color of text output |

### replay

| Option | Description |
|--------|-------------|
| `-m, --module <path>` | Module exporting a registry or a factory returning one (required) |
| `--export <name>` | Export to use from `--module`. Default: `default` |
| `--ignore <path>` | Result path left out of the comparison, e.g. `data.updatedAt`, repeatable |
| `--seed <seed>` | Seed for random values an entry has no recording for. Default: `afd-replay` |
| `--stop-on-divergence` | Stop after the first entry that is not `same` |
| `--from <seq>`, `--to <seq>` | Replay only entries in this `seq` range (inclusive) |
| `--max-entries <n>` | Most journal entries accepted. Default: 10000 |
| `--max-line-bytes <n>` | Longest journal line accepted. Default: 1048576 |
| `-f, --format <format>` | Output format (json, text). Default: text, or `AFD_FORMAT` ([Output Formats](#output-formats)) |
| `-v, --verbose` | Also list entries that replayed the same |

## Configuration

The CLI stores configuration in `~/.config/afd-cli-nodejs/config.json` (Linux),
`~/Library/Preferences/afd-cli-nodejs/config.json` (macOS) or
`%APPDATA%\afd-cli-nodejs\Config\config.json` (Windows). `afd connect` prints a
warning with the path when it saves a URL that contains credentials.

The file is created readable only by you (mode `0600`); a file saved by an
older version with a wider mode is narrowed the next time the CLI runs.

Stored settings:
- `serverUrl`: Last connected server URL
- `transport`: The transport used with that URL (`streamable-http`, `sse` or `http`), saved with it
- `timeout`: Default timeout
- `autoReconnect`: The `--no-reconnect` choice from the last `connect`, used by `afd shell`
- `format`: Default output format
- `debug`: Debug mode

Request headers (`--header`, `AFD_HEADERS`) are never stored.

`tools`, `call`, `batch`, `stream`, `validate`, and `status` recreate this
connection when they run in a later process. `disconnect` removes the saved
connection.

Every command except `shell` is one-shot: it connects without auto-reconnect
and disconnects when it finishes, so it exits after printing its result over
either transport. `shell` keeps its connection until you type `exit` or close
its input.

## Output Formats

`-f text` or `-f json`; the default is text. `AFD_FORMAT=json` or
`AFD_FORMAT=text` changes that default and turns on the exit codes below, so an
agent sets `AFD_FORMAT=json` once. The next major release makes JSON the
default whenever stdout is not a terminal. `afd stream` prints one JSON chunk per
line; a failure before the stream starts (a refused argument, no connection) is
a single `CommandResult` failure line instead, so read `success` or `type`.

### Text

Human-readable output with colors and formatting. Text that comes from the
server (data strings, reasoning, warnings, error messages and suggestions, tool
names and descriptions, stream data) is printed with control characters and
escape sequences removed, so a server cannot retitle your terminal, plant
hyperlinks or move the cursor to overwrite earlier output. Newlines and tabs are
kept.

```
✓ Success

Data:
{
  "id": "doc-123",
  "title": "My Document"
}

Confidence: ████████░░ 80%

Reasoning: Document created with default template
```

### JSON

Machine-readable JSON output. Values are printed exactly as the server sent
them, with control characters escaped: `JSON.stringify` escapes C0
(`0x00`–`0x1f`), and the CLI also escapes DEL (`0x7f`) and C1 (`0x80`–`0x9f`) as
`\u00xx`, which `JSON.stringify` leaves raw, so `JSON.parse` still returns the
exact original value.

```json
{
  "success": true,
  "data": {
    "id": "doc-123",
    "title": "My Document"
  },
  "confidence": 0.8,
  "reasoning": "Document created with default template"
}
```

`connect`, `disconnect`, `status` and `validate` print a `CommandResult` too.
Each `url` has its credentials replaced by `***`.

| Command | `data` on success |
|---------|-------------------|
| `connect` | `{ connected: true, url, transport, serverInfo: { name, version } }`, with `warnings` beside `data` when the URL carries credentials or headers were not saved. A failure is `CONNECTION_ERROR` or `UNAUTHORIZED` |
| `disconnect` | `{ disconnected: true, url }`, or `{ disconnected: false }` when nothing was connected |
| `status` | `{ connected: true, url, transport, serverInfo }`; `{ connected: false }` when no server is saved; `{ connected: false, url, transport, error: { code, message, suggestion, retryable } }` when the saved server cannot be reached ([Error Handling](#error-handling)) |
| `validate` | `{ mode: "commands", valid, executed, strict, category?, summary: { total, passed, warnings, failed, skipped }, results: [{ name, valid, errors, warnings, skipped?, error? }] }` |
| `validate --surface` | `{ mode: "surface", valid, strict, summary: { commandCount, rulesEvaluated, durationMs, errorCount, warningCount, infoCount, suppressedCount }, source, findings, skills }` |

When `validate` does not pass, the result is a failure with code
`VALIDATION_FAILED` and the same report in `error.details`.

The `scenario` commands do the same with `AFD_FORMAT=json` and no `--json` flag:

| Command | `data` on success | Failure code |
|---------|-------------------|--------------|
| `scenario run` | `{ title, durationMs, scenarios, summary, parseErrors, generatedAt, environment }`, with `warnings` beside `data` for skipped files | `SCENARIO_FAILED`, or `PARSE_ERROR` with `--fail-on-parse-error` when every scenario that ran passed |
| `scenario validate` | `{ passed, validCount, invalidCount, entries: [{ path, valid, errors }], coverage?, failureReasons }` | `VALIDATION_FAILED` |
| `scenario coverage` | `{ scenarioCount, parseErrors, coverage, hasExpectedCommands, passed, failureReasons }`, with `warnings` when the server's commands could not all be listed | `COVERAGE_FAILED` |
| `scenario init` | `{ created: true, path }` | `ALREADY_EXISTS`, `NOT_A_DIRECTORY` when a parent of the path is a file, or `WRITE_FAILED` |

## Error Handling

Errors include helpful suggestions:

```
✗ Failed

Error: [VALIDATION_ERROR] Title is required

Suggestion: Provide a title in the arguments
```

With JSON, every failure is a `CommandResult` failure on stdout with a `code`
and a `suggestion`, including the ones the CLI raises before anything reaches
a server: a refused argument or option is `INVALID_COMMAND_ARGS`, no saved
server is `NOT_CONNECTED`, and a server that cannot be reached is
`CONNECTION_ERROR` (or `UNAUTHORIZED`). These are printed on one line:

```json
{"success":false,"error":{"code":"NOT_CONNECTED","message":"Not connected: no server URL is saved or given","suggestion":"Run \"afd connect <url>\" first (afd call also takes --connect <url> for one call)","retryable":false}}
```

`afd validate` fails with `VALIDATION_FAILED` when the server it inspects does
not pass (exit 1 with `AFD_FORMAT` set); `error.details` holds the report. It
is not `VALIDATION_ERROR`, which means the input you sent was refused.

`afd status` answers a question, so a saved server that cannot be reached is
not a failure: it exits 0 with `success: true` and reports the problem in
`data`, as text mode does. `data.error` carries the same `code`
(`CONNECTION_ERROR`, `UNAUTHORIZED`, or `INVALID_COMMAND_ARGS` if `config.json`
holds a URL with embedded userinfo) and `retryable` that `afd connect` would
fail with, and a `suggestion`: the same one for `UNAUTHORIZED` and
`INVALID_COMMAND_ARGS`, and for `CONNECTION_ERROR` one that points to
`afd connect --transport`, since `status` has no `--transport` option:

```json
{
  "success": true,
  "data": {
    "connected": false,
    "url": "http://localhost:3100/mcp",
    "transport": "streamable-http",
    "error": {
      "code": "CONNECTION_ERROR",
      "message": "Could not connect to http://localhost:3100/mcp: Version negotiation probe failed: fetch failed",
      "suggestion": "Check that the server is running at http://localhost:3100/mcp; if the transport is wrong, run \"afd connect <url> --transport <type>\" again",
      "retryable": true
    }
  }
}
```

## Exit Codes

With `AFD_FORMAT` set (`json` or `text`), every command uses the same codes, so
a script or an agent can branch on them without reading the output:

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | The command failed: a failed result, or a batch in which any command failed; `replay`: an entry was `different` or `error` |
| 2 | Usage: an argument or option was refused before anything was sent (`INVALID_COMMAND_ARGS`); `call --module` and `replay`: the module (or journal) could not be loaded |
| 3 | Not connected: no server is saved, or the connection failed (`NOT_CONNECTED`, `CONNECTION_ERROR`, `UNAUTHORIZED`) |
| 4 | Outcome unknown (`OUTCOME_UNKNOWN`): the request may have been applied, so check before repeating it, or repeat it with the same `--idempotency-key` |
| 130 | `stream` cancelled with Ctrl+C |

Without `AFD_FORMAT`, the CLI keeps its earlier codes: every failure exits 1,
except a batch in which some commands failed, which exits 2 (`replay` keeps
0, 1 and 2 as above, and a cancelled stream 130). The next major release drops
these, and the codes above become the only ones.

`afd call`, `afd batch` and `afd stream` make one request and exit, so they
skip the `tools/list` request when they connect. When `afd call` then loses a
result, it lists the tools: for a read-only tool it reports the transport's
error (`retryable: true`), since repeating the call is safe; otherwise, or if
the list cannot be fetched, it reports `OUTCOME_UNKNOWN`.
`afd batch` and `afd stream` report `OUTCOME_UNKNOWN` for a lost result.

## Examples

### Complete Workflow

```bash
# Connect
afd connect http://localhost:3100/mcp

# List what's available
afd tools

# Create something
afd call document-create '{"title": "Test Doc"}'

# Validate the server's tool listing (add --execute to call read-only tools)
afd validate

# Interactive exploration
afd shell
```

### CI/CD Integration

```bash
# AFD_FORMAT=json: JSON output and the agent exit codes for every command
export AFD_FORMAT=json
afd connect http://localhost:3100/mcp
afd call document-list | jq '.data'
afd validate --strict || exit 1

# Regression check: replay a recorded session against the current build
afd replay fixtures/session.jsonl --module ./dist/registry.js
```

## License

MIT
