# Tool strategies

How an AFD MCP server presents its commands as MCP tools: the four strategies (`individual`,
`grouped`, `lazy` and `hybrid`), the exact `tools/list` of each and its order, how tool calls are
routed, how contexts scope the list, which names are reserved, the cache hints, and what the
server tells the agent about the strategy. Which strategies each language serves is in
[Implementation status](#implementation-status).

Every strategy's list is normative, so an agent sees the same tools whichever language serves
them: the owner decided the individual, grouped and lazy lists in
[#533](https://github.com/lushly-dev/afd/issues/533) on 2026-11-17 (see
[Alignment](#alignment-533)), and the [hybrid strategy](#hybrid) was specified first. **MUST**, **MUST NOT**, **SHOULD** and **MAY** are used as in
RFC 2119.

The [hybrid tool strategy proposal](../docs/features/complete/hybrid-tool-strategy/hybrid-tool-strategy.proposal.md)
explains why the hybrid exists and records the owner's decisions it follows.

## Terms

| Term | Tools |
| --- | --- |
| Meta-tools | `afd-discover`, `afd-detail`, `afd-call`, `afd-batch`, `afd-pipe`. The tool router handles them itself, in every strategy. TypeScript's, Rust's and C++'s definitions are [`meta-tools.json`](./meta-tools.json) |
| Context tools | `afd-context-list`, `afd-context-enter`, `afd-context-exit`. Registered as MCP-exposed commands (category `bootstrap`) when the server configures contexts |
| Bootstrap tools | `afd-help`, `afd-docs`, `afd-schema`. MCP-exposed commands (category `bootstrap`) where the server registers them |
| Command tool | The tool for one command, as the individual strategy lists it: `name`, `description`, `inputSchema` (with `confirm` where [Confirmations](./confirmations.md) adds it), `annotations`, the top-level `outputSchema` where the server advertises it, and `_meta` ([MCP tool fields](./command-metadata.md#mcp-tool-fields-mcp-2026-07-28-tool-surface)) |
| Grouped tool | One tool for a group of commands, taking `{ action, params }` |
| Exposed command | A command with `expose.mcp: true`. Only exposed commands are listed or callable over MCP ([D4](./error-codes.md#unknown-and-unexposed-commands-d4)) |

## Options and defaults

| | TypeScript (`createMcpServer`, `createMcpHandler`) | Python (`create_server`, `ServerConfig`) | Rust (`McpServer`, `server` feature) | C++ |
| --- | --- | --- | --- | --- |
| Strategy | `toolStrategy: 'individual' \| 'grouped' \| 'lazy' \| 'hybrid'` | `tool_strategy: Literal["individual", "grouped", "lazy", "hybrid"]` | `with_tool_strategy(ToolStrategy::Individual \| Grouped \| Lazy \| Hybrid)` | `StdioServerOptions::tool_strategy`: `ToolStrategy::individual \| grouped \| lazy \| hybrid` |
| Default | `individual` | `individual` | `Individual` | `individual` |
| Group name | `groupByFn` | `group_by` | `with_group_by` | `StdioServerOptions::group_by` |
| Contexts | `contexts` | `contexts` | `with_contexts` | `StdioServerOptions::contexts`, after `register_context_commands` |
| Bootstrap tools | `bootstrap: true` (default `false`) | `bootstrap=True` (default `False`) | `register_bootstrap_commands` on the registry | `register_bootstrap_commands` on the registry |
| `ttlMs` | `toolsListTtlMs` | `tools_list_ttl_ms` | `with_tools_list_ttl_ms` | `StdioServerOptions::tools_list_ttl_ms` |
| Hybrid first-class set | `firstClassTools` | `first_class_tools` | `with_first_class_tools` | `StdioServerOptions::first_class_tools` |

C++'s `afd::mcp_stdio` serves all four strategies.

### Choosing a strategy

The default is `individual` in every language, decided in
[#2632](https://github.com/lushly-dev/afd/issues/2632) on 2026-11-29 from the measurements in
[`tool-strategy-default-measurements.md`](../docs/features/complete/mcp-client-features/tool-strategy-default-measurements.md).
Under a client's tool search, the model loads only the command schemas a task needs, and
`individual` used 19% to 46% less session input than `grouped` on every multi-task session
measured, with no meta-tool fallback.

- **`grouped` is an explicit opt-in.** A server that wants one tool per group in its list MUST set
  the strategy to `grouped`; the list is unchanged from before #2632. Grouped calls run under every
  strategy ([Routing](#routing)), so moving the default changed the list and, in one case, a call:
  a name that is both an exposed command's and a group's runs the command outside `grouped`, where
  the grouped default ran the group's action. Under tool search a lookup loads the whole
  group, and a group whose `params.anyOf` is over budget hides its actions' schemas.
- **`lazy` is the bounded list** for clients without tool search, or for catalogs too large to
  list even as deferred names: its start cost does not grow with the catalog.
- **`hybrid`** is `lazy` plus a few first-class tools, for a server with a known hot path.

## Tool lists

Each list is in this order. "Commands" means the exposed commands in registration order, filtered
by the active context where the strategy filters (see [Contexts](#contexts)). Context and bootstrap
tools are exposed commands, so they appear among the commands wherever the server registers them.

Every strategy MUST list the five meta-tools first, in this order: `afd-discover`, `afd-detail`,
`afd-call`, `afd-batch`, `afd-pipe`. Every server's unknown-command suggestion names
`afd-discover` ([Routing](#routing)), so it is always listed. The order is the
[hybrid](#h3-the-tool-list-and-its-order) list's, so every strategy's list starts with the same
block.

### `individual`

The meta-tools, then one command tool per command.

### `grouped`

The meta-tools, then one grouped tool per group, in the order of each group's first command. By
default, context and bootstrap tools fall in the `bootstrap` group.

A command's group is `groupByFn`'s answer, else its `category`, else the first kebab-case segment of
its name, else `general`. Its action is its name without the first segment (`todo-create-batch` →
`create-batch`), and a group lists its actions in the order of its commands. A grouped tool's
`_meta.actions` carries, for each action, the command name, its input schema and the per-command
`_meta` fields ([Reporting rules](./command-metadata.md#reporting-rules)); when the serialized
per-action schemas fit in 8,192 characters and contain no `$ref`, `params` also carries them as
`anyOf` branches. Grouped tools carry no `annotations`.

### `lazy`

The meta-tools, then the context tools when contexts are configured, and nothing else: the
[hybrid](#hybrid) list with no first-class tools. It is the same in every context. Bootstrap tools
are not listed; `afd-discover` reports them and `afd-call` runs them.

### `hybrid`

Specified in [Hybrid](#h3-the-tool-list-and-its-order): the meta-tools, then the context tools when
contexts are configured, then the configured first-class command tools. All four languages serve it; see
[Implementation status](#implementation-status).

## Routing

The router handles a `tools/call` in this order, in every strategy and every language:

1. A meta-tool name runs that meta-tool, whether or not the strategy lists it.
2. A grouped tool name runs the command its `action` selects (`INVALID_GROUPED_CALL` without an
   action; `AMBIGUOUS_ACTION`, in every language, when more than one command matches). Under
   `grouped` it is checked before command names. Under every other strategy it applies only to a
   group name no exposed command the caller knows has, with a member the caller knows, so a command
   keeps its own name and a call written for a grouped server works whichever list the server
   serves (#2632). A command outside the active context still counts as having its name; a command
   hidden from the caller ([hidden commands](./authorization.md#hidden-commands)) does not, and a
   group whose members are all hidden is a name that does not exist for that caller.
3. Any other name is looked up as a command. An exposed command runs, so an agent can call a command
   that the strategy does not list (for example one found through `afd-discover` on a lazy server).
   An unknown or unexposed name answers `COMMAND_NOT_FOUND`, the same for both
   ([D4](./error-codes.md#unknown-and-unexposed-commands-d4)), and so does a command an authorized
   server hides from the caller ([hidden commands](./authorization.md#hidden-commands)), with a
   suggestion ending "Use afd-discover to list all commands."
   ([Suggestions](./error-codes.md#suggestions-name-only-tools-the-host-provides)).

Every route runs the same exposure, context, confirmation, approval and validation checks as a
command's own tool.

## Contexts

A server with contexts scopes these lists and calls as the `contexts` profile says: [contexts](./contexts.md#the-tool-strategies).

## Reserved names

A command cannot take a name the server provides itself.

| Language | Refused at registration |
| --- | --- |
| TypeScript | The meta-tool names always; the bootstrap names with `bootstrap: true`; the context names with `contexts`. Duplicates are refused too (`command-names.ts`) |
| Python | The meta-tool names always; the bootstrap names with `bootstrap=True`; the context names with `contexts`. Duplicates are refused too (`register` in `afd/server/factory.py`) |
| Rust | The bootstrap and context names, by `register_bootstrap_commands` and `with_contexts` when a command already has one. A command named like a meta-tool is not refused, but the router handles the meta-tool first, so the command is unreachable |
| C++ | The meta-tool names, by `register_command`; the bootstrap and context names by `register_bootstrap_commands` and `register_context_commands` when a command already has one |

## Host filtering of command lists

A host can supply the synchronous TypeScript server option `isCommandListed(command, context)`
on `createMcpServer` or `createMcpHandler` (#6487). HTTP listings receive the request's
`createContext` values. A host can look up an account plan there. On stdio there is no HTTP
request. Without the option the existing rules apply.

For every listing the server MUST evaluate the predicate afresh for each command the scope
filter shows. Only `true` includes it. A throw omits just that command. Decisions MUST stay
local to the listing, including when callers overlap. The five meta-tools remain available.
Apply the strategy and context rules to the remaining commands. This includes grouped actions,
hybrid first-class tools and bootstrap descriptions. Compute discovery tags, counts, pages,
`requires` and spelling suggestions from the filtered set. In `afd-detail` an omitted name
MUST get the same entry as an unknown name, even among several names.

Filtering MUST NOT change command lookup, access checks or execution, including `afd-call`,
batches and pipelines. A host must enforce access separately.

## Cache hints and `listChanged`

With host filtering, modern `tools/list` MUST use `cacheScope: "private"` and `ttlMs: 0`
in every strategy, overriding the table below and H6 even with an explicit TTL.
`server/discover` keeps its own public hint.

| Field | `individual`, `grouped` | `lazy`, `hybrid` |
| --- | --- | --- |
| `ttlMs` on `tools/list` and `server/discover` | `toolsListTtlMs` when set; otherwise 300,000, or 0 when contexts are configured, because the list can vary by `_meta["dev.afd/context"]`, which clients leave out of their cache key | `toolsListTtlMs` when set; otherwise 300,000 whether or not contexts are configured, because the list does not vary by context ([H6](#h6-cache-hints-and-listchanged)) |
| `cacheScope` | `public`; `private` on `tools/list` when the server filters tools by scope ([authorization, M6](./authorization.md#listing)) | The same |
| `capabilities.tools.listChanged` | `false` | `false` ([H6](#h6-cache-hints-and-listchanged)) |

Before #533, `lazy` took the 0 default under contexts too. No AFD server sends
`notifications/tools/list_changed`.

## `server/discover` instructions

Unless the server sets its own `instructions`, they are these sentences, joined by spaces:

1. "`<name>` is an AFD server. Every tool returns a CommandResult as JSON text: { success, data,
   error: { code, message, suggestion, recovery } }; follow error.suggestion to recover. When
   error.recovery is present, it is the same step in a form a program can follow."
2. By strategy:
   - `lazy`: "Call afd-discover to find commands, afd-detail for a command schema, and afd-call to
     run one."
   - `grouped`: "Each tool groups related commands: pass { action, params }. afd-detail returns a
     command schema; afd-call runs any command by name."
   - `individual`: "Each command is its own tool; afd-call also runs any command by name."
   - `hybrid`: see [H8](#h8-what-afd-help-serverdiscover-and-afd-detail-report).
3. "Use afd-batch for several independent commands and afd-pipe to chain them."
4. With bootstrap tools (TypeScript with `bootstrap: true`, Python with `bootstrap=True`; Rust and
   C++ when all three are registered and exposed): "afd-help, afd-docs and afd-schema describe this server."
5. With contexts: "Commands are scoped by context (afd-context-list lists them). Send
   `_meta["dev.afd/context"]` with a context name on tools/list and tools/call to work in that
   context."

## Alignment (#533)

Before [#533](https://github.com/lushly-dev/afd/issues/533), decided on 2026-11-17, TypeScript, Rust
and C++ listed `afd-batch`, `afd-pipe`, `afd-call` (and `afd-detail` under `grouped`) and no
context tools under `lazy`, while Python listed all five meta-tools in another order, the bootstrap
commands under `lazy` and `grouped`, and sorted grouped tools without `_meta.actions`, and defaulted
to `individual`. Every language now serves the lists above, with the meta-tools of
[`meta-tools.json`](./meta-tools.json) and `grouped` as its default; the hybrid strategy was
already the same everywhere. [#2632](https://github.com/lushly-dev/afd/issues/2632) later moved
the default to `individual` in every language (see [Choosing a strategy](#choosing-a-strategy)).

## Hybrid

A few first-class command tools for a server's hot path, listed after the tools the lazy strategy
uses. The list stays fixed as the command set grows; commands outside the first-class set change
without the client reloading tools; and `afd-call`, `afd-batch` and `afd-pipe` reach every other
command.

### H1. The first-class set is a server option

A hybrid server MUST take its first-class set as an ordered list of command names, an option of the
server. It is not a field of the command definition: whether a command is on the hot path is the
deployer's choice, and the list's order and cap need one owner.

| Language | Option |
| --- | --- |
| TypeScript | `toolStrategy: 'hybrid'` with `firstClassTools: string[]`, on `createMcpServer` and `createMcpHandler` |
| Python | `tool_strategy="hybrid"` with `first_class_tools: list[str]`, on `create_server` and `ServerConfig` |
| Rust | `with_tool_strategy(ToolStrategy::Hybrid)` with `with_first_class_tools(...)`. `ToolStrategy` is `Copy`, so the variant carries no list. `McpServer` registers commands and contexts after the strategy is chosen, so it checks the set when it starts: `McpServer::validate`, called by `serve_stdio` and `try_streamable_http_service` (`streamable_http_service` panics), and by every request over another transport, which answers `-32603` with the message |
| C++ | `ToolStrategy::hybrid` with `StdioServerOptions::first_class_tools`, checked by `StdioServer::create` |

A server MUST fail at construction when:

- the first-class set is given with any strategy other than `hybrid`;
- the strategy is `hybrid` and no first-class set is given;
- the strategy is `hybrid` and the first-class set is empty: that is the lazy strategy, and the
  server should be configured as such.

### H2. Validation at construction

A hybrid server MUST check its first-class set when it is constructed and refuse to start, with an
error whose message names the offending entry, when an entry:

| Entry | Why |
| --- | --- |
| Is not a registered command | A listed tool that cannot run breaks the list's contract |
| Names a command whose `expose.mcp` is not `true` | Listing it would reveal a private command ([D4](./error-codes.md#unknown-and-unexposed-commands-d4)) |
| Is a meta-tool name or a context tool name | Those tools are already listed |
| Appears more than once | Each tool is listed once; the error names the repeated entry |
| Is beyond the cap of 8 ([H5](#h5-a-cap-of-8)) | The error names the first entry beyond the cap |

Where the language's builder registers commands or contexts after the strategy is chosen (Rust's
`McpServer` builder and shared registry), the check MAY run when the server starts serving, but
MUST run before it answers any request.

A bootstrap tool (`afd-help`, `afd-docs`, `afd-schema`) MAY be first-class where the server
registers and exposes it.

The first-class set MUST NOT change while the server runs. A server whose command set can change at
runtime MUST re-check the set on each change, and MUST refuse a change that would remove or unexpose
a first-class command. Commands outside the set can be added or removed freely.

### H3. The tool list and its order

A hybrid `tools/list` MUST be, in this order:

1. `afd-discover`, `afd-detail`, `afd-call`, `afd-batch`, `afd-pipe`;
2. when contexts are configured, `afd-context-list`, `afd-context-enter`, `afd-context-exit`;
3. the first-class command tools, in the configured order.

Nothing else is listed. A bootstrap tool is listed only when it is first-class; otherwise
`afd-discover` reports it and `afd-call` runs it.

The fixed part comes first so that it is the same on every hybrid server and survives a change to
the first-class set: a client that caches its prompt by prefix reuses the whole fixed block, and a
change to the set invalidates only the tail.

Each first-class tool MUST equal the command tool the individual strategy would list for that
command on the same server: `name`, `description`, `inputSchema` (with `confirm` where
[Confirmations](./confirmations.md) adds it), `annotations`, the top-level
`outputSchema` where the server advertises it, and `_meta`. Each meta-tool and context tool MUST
equal the tool of the same name that the server lists under the lazy strategy, or under the
individual strategy for context tools; in TypeScript and Rust the meta-tools equal
[`meta-tools.json`](./meta-tools.json).

### H4. Contexts: a fixed list, scoped calls

A hybrid server with contexts follows [contexts, the hybrid strategy](./contexts.md#the-hybrid-strategy).

### H5. A cap of 8

A hybrid server MUST refuse more than 8 first-class tools. The cap is a constant of this spec, not
an option: a deployment that wants more command tools listed wants the individual or grouped
strategy. With the 5 meta-tools and 3 context tools, a hybrid list holds at most 16 tools. Raising
the cap later is a minor contract change.

### H6. Cache hints and `listChanged`

| Field | Rule |
| --- | --- |
| `ttlMs` | 0 on `tools/list` with [host filtering](#host-filtering-of-command-lists). Otherwise `toolsListTtlMs` when set; otherwise 300,000, whether or not contexts are configured, because the list does not vary by context ([H4](#h4-contexts-a-fixed-list-scoped-calls)) |
| `cacheScope` | `public`; `private` on `tools/list` when the server filters tools by scope, or by host predicate ([authorization, M6](./authorization.md#listing)) |
| `server/discover` | Public with the configured or default TTL |
| `capabilities.tools.listChanged` | `false`. A hybrid server MUST NOT send `notifications/tools/list_changed`: its configured set stays fixed ([H2](#h2-validation-at-construction)) |

Adding, removing or changing a command outside the first-class set changes what `afd-discover`,
`afd-detail` and `afd-call` see on the next call, and nothing in `tools/list`. A change to the
first-class set is a restart, which a client sees when its cached list expires.

### H7. Calls, confirmations, approvals and errors

A call through a first-class tool MUST behave exactly as the same call through the individual
strategy, and a call through a meta-tool exactly as under the lazy strategy.

| Concern | Rule |
| --- | --- |
| Exposure | Only exposed commands are first-class (H2), so D4 is unchanged: an unknown or private name answers `COMMAND_NOT_FOUND`, identically |
| Unlisted commands by name | A `tools/call` naming an exposed command that is not first-class MUST run it ([Routing](#routing)) |
| Contexts | `COMMAND_NOT_IN_CONTEXT`, with the suggestion [contexts](./contexts.md#the-tool-strategies) gives; both tools it names are listed when contexts are configured (H3) |
| Confirmations | First-class tools take the individual tools' `confirm` boolean, `afd-call` its `confirm` boolean, and `afd-batch` and `afd-pipe` the `confirm` array; elicitation as for every strategy |
| Approvals | A first-class tool is a call to a single command for [Asking the human over MCP](./approvals.md#asking-the-human-over-mcp); `afd-batch` and `afd-pipe` steps still fall back to `APPROVAL_REQUIRED` without asking |
| Unknown-command suggestion | Ends "Use afd-discover to list all commands.", which holds because `afd-discover` is always listed |
| Error codes | None new. Configuration mistakes are construction errors, not `CommandResult`s |

### H8. What `afd-help`, `server/discover` and `afd-detail` report

- **`afd-help`** reports, on every strategy, a top-level `toolStrategy`: `individual`, `grouped`,
  `lazy` or `hybrid`. On a hybrid server it also reports `firstClassTools`, the first-class names in
  list order, and each `commands` entry for a first-class command carries `firstClass: true`. Both
  are omitted on other strategies, and `firstClass` is omitted for other commands
  ([Reporting rules](./command-metadata.md#reporting-rules)). An `afd-help` that is not served by an
  MCP server (for example run in-process) omits all three, unless an in-process tool surface serves
  it (TypeScript's `createDirectToolSurface({ bootstrap: true })`), which reports its strategy as a
  server does.
- **`server/discover` instructions** for `hybrid` MUST say that the listed command tools are the
  common ones and that `afd-discover`, `afd-detail` and `afd-call` reach every other command. The
  default sentence is: "The command tools listed are the common ones. Call afd-discover to find
  others, afd-detail for a schema, and afd-call to run one."
- **`afd-discover` and `afd-detail`** do not change: whether a command is first-class is a property
  of the list, which the agent already has.

## Contract advertisement

Every AFD MCP server advertises the contract version and active profiles it implements in the MCP
handshake result under `_meta["dev.afd/contract"]`, so a client can discover what the server
promises before calling a tool:

```json
{
  "_meta": {
    "dev.afd/contract": {
      "version": "1.0",
      "profiles": {
        "app-calls": { "version": "1.0" },
        "output-budgets": { "version": "1.0" },
        "streaming": { "version": "1.0" }
      }
    }
  }
}
```

### Placement

| MCP era | Method / Result | Placement |
| --- | --- | --- |
| 2026-07-28 (stateless) | `server/discover` | `result._meta["dev.afd/contract"]`, alongside `dev.afd/contextFields` |
| 2025 (`initialize` handshake) | `InitializeResult` | `result._meta["dev.afd/contract"]` |

Legacy HTTP fallbacks (such as TypeScript's `2024-11-05` `/message` endpoint) MUST include the
same `_meta["dev.afd/contract"]` member on `InitializeResult`.

### Shape and ordering

- **`version`** MUST be the non-empty core contract version string equal to `spec/VERSION` and to
  `afd-help`'s `contractVersion`.
- **`profiles`** MUST be a JSON object mapping each advertised profile `id` from
  [`spec/registry.json`](./registry.json) to `{ "version": "<profile version>" }`. When no profile
  is active on the server, `profiles` MUST be `{}`. `<profile version>` is the registry's version of
  the profile, or an earlier minor version of it where rule 2's table below names one: the version
  this server instance follows in full (a minor version adds and breaks nothing,
  [registry](./registry.md#the-profiles)).
- **Key order**: servers MUST emit the keys of `profiles` in ascending Unicode code-point order so
  that `server/discover` and `initialize` answers are byte-stable across languages and restarts.

### Advertisement rules

1. **Always emitted.** Every AFD server MUST include `_meta["dev.afd/contract"]` on both
   `server/discover` and `InitializeResult`. A missing key means the server is not AFD or predates
   contract advertisement; clients fall back to `afd-help`.
2. **Full implementation and opt-in.** A server MUST advertise a profile `P` if and only if both
   hold:
   - The language implements `P` in full (every non-`na` capability listed under `P` in
     [`spec/registry.json`](./registry.json) is `yes` in that language's capability manifest). A
     partially implemented profile MUST NOT be advertised.
   - This server instance has `P` enabled:

| Profile | Advertised when |
| --- | --- |
| `authorization` | A bearer token verifier is configured |
| `tasks` | The server serves the MCP Tasks extension. Its version is 1.1 when the server [asks a person in a task](./tasks.md#asking-a-person-in-a-task) and 1.0 when it does not |
| `resources-and-skills` | A resource provider or skill catalog is configured |
| `resource-subscriptions` | Resource subscriptions are enabled on a resource provider over a supported transport ([`resource-subscriptions.md`](./resource-subscriptions.md), RS1–RS2) |
| `contexts` | Contexts are configured |
| `journal` | A journal middleware or recorder is configured |
| `idempotency` | An idempotency step is installed |
| `approvals` | An approval step is installed |
| `confirmations` | `confirmPrompt` is enforced on this surface |
| `http` | This exchange is served over Streamable HTTP |
| `plugin-manifest` | The host loads plugins through AFD |
| `atomic-batch`, `output-budgets`, `streaming`, `app-calls` | Always, when the language implements the profile in full |

3. **Forward compatibility.** Clients MUST ignore unrecognized fields and MUST keep unrecognized
   profile IDs without failing. A plain MCP client that ignores `_meta` MUST continue to complete
   `tools/list` and `tools/call` normally.
4. **Lenient parsing.** A client MUST treat a malformed whole advertisement as absent (`undefined`
   or `None`), never as an error. A whole advertisement is malformed when `_meta["dev.afd/contract"]`
   is not a plain JSON object, `version` is missing or not a non-empty string, or `profiles` is
   missing or not a plain JSON object. A single malformed entry inside `profiles` (not a plain JSON
   object, or missing or non-empty-string `version`) MUST be dropped while keeping every valid
   entry.

## Conformance

[`vectors/tool-strategies.json`](./vectors/tool-strategies.json) pins the hybrid strategy. It was
written by hand from this page, before any implementation served the strategy, and every language
loads it. It covers only the hybrid strategy; the todo conformance case `tool_list_grouped` checks
the grouped list against every backend, each of which opts into `grouped` explicitly.

Build every server from the file's `commands` and `contexts`:

- Every command takes an object input with no required properties and succeeds with its input as
  data. `expose.mcp` is the only exposure that matters.
- `config.contexts: true` configures both contexts, which registers the three context tools.
  `config.bootstrap: true` registers `afd-help`, `afd-docs` and `afd-schema`.
- `config.confirmations` is the confirmation mode; absent means `off`.
- `config.toolsListTtlMs` sets the `ttlMs` option; absent leaves the default.

For each entry in `servers`:

- **`lists`:** a modern-era (MCP 2026-07-28) `tools/list`, with `_meta["dev.afd/context"]` set to
  `context` when it is not `null`, returns exactly `tools`, in that order. Names only are compared;
  [H3](#h3-the-tool-list-and-its-order) also requires each first-class tool to equal the individual
  strategy's tool for the same command on the same server, which each language checks against its
  own individual list.
- **`ttlMs`:** the `ttlMs` of every `tools/list` result.
- **`calls`:** a modern-era `tools/call` of `tool` with `arguments` (absent means `{}`) and the
  context as above, from a client that declares no elicitation capability. The `CommandResult` has
  the expected `success`, and on failure the expected `error.code` and, when `expected.recovery` is
  given, `error.recovery` equal to it (`null`: no recovery). Suggestions are not compared.

Each entry in `constructionFailures` must fail when the server is built, or, where
[H2](#h2-validation-at-construction) allows it, before it answers its first request. When `entry`
is a string, the error message contains it. When `entry` is `null`, the fault is the combination of
options, and only the failure is checked.

The [protocol conformance](./protocol-conformance.md#acceptance-index) index names the tests that
exercise each strategy over a real transport. The 34-case todo conformance suite calls tools by
name, which every strategy serves, so it does not change.

## Implementation status

| Strategy | TypeScript | Python | Rust | C++ |
| --- | --- | --- | --- | --- |
| `individual` | Yes (the default) | Yes (the default) | Yes (the default) | Yes (the default) |
| `grouped` | Yes | Yes | Yes | Yes |
| `lazy` | Yes | Yes | Yes | Yes |
| `hybrid` | Yes | Yes (`create_server(tool_strategy="hybrid", first_class_tools=[...])`) | Yes (`McpServer::with_tool_strategy(ToolStrategy::Hybrid)` and `with_first_class_tools`) | Yes (`ToolStrategy::hybrid` and `StdioServerOptions::first_class_tools`) |
| `afd-help` `toolStrategy`, `firstClassTools`, `firstClass` | Yes | Yes | Yes | Yes |
| Loads [`vectors/tool-strategies.json`](./vectors/tool-strategies.json) | Yes (`tool-strategies-vectors.test.ts`) | Yes (`python/tests/test_tool_strategies_vectors.py`) | Yes (`packages/rust/tests/tool_strategies_vectors.rs`) | Yes (`packages/cpp/tests/tool_strategies_vectors_test.cpp`) |

Progress is recorded in the [hybrid tool strategy status](../docs/features/complete/hybrid-tool-strategy/STATUS.md).
