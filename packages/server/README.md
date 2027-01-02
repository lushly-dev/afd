# @lushly-dev/afd-server

Server-side utilities for building AFD-compliant MCP servers with Zod validation.

## Installation

```bash
npm install @lushly-dev/afd-server zod
# or
pnpm add @lushly-dev/afd-server zod
```

`zod` (`^4.6.6`) is a peer dependency: your commands' schemas and the server share your application's copy.

## Features

- **Zod-based Command Definition** - Define commands with Zod schemas for type-safe validation
- **Auto JSON Schema Generation** - Automatic conversion to JSON Schema for MCP tool definitions
- **Multiple Transport Support** - stdio and Streamable HTTP (`/mcp`), each serving MCP 2026-07-28 and 2025 clients
- **Auto Transport Detection** - Automatically selects the right transport based on environment
- **Built-in Validation** - Automatic input validation before handler execution
- **Middleware System** - Logging, tracing, rate limiting, approvals, and custom middleware
- **Pre-execution Approvals** - Hold commands for human sign-off with signed, short-lived approval tokens
- **Command Prerequisites** - Declare `requires` dependencies so agents can plan execution order
- **Agent Discovery** - Grouped, individual or lazy tool strategies, `afd-detail`, and optional `afd-help`/`afd-docs`/`afd-schema` bootstrap tools
- **Full TypeScript Support** - Complete type inference from Zod schemas

## Quick Start

For a complete HTTP server with CLI and scenario checks, follow the [project quickstart](https://github.com/lushly-dev/afd/blob/main/docs/quickstart.md). For strict TypeScript projects, install `@types/node` and include `"types": ["node"]` in `compilerOptions`.

```typescript
import { z } from 'zod';
import { defineCommand, createMcpServer, defaultMiddleware, success, failure } from '@lushly-dev/afd-server';

// Define a command with Zod schema
const greet = defineCommand({
  expose: { mcp: true }, // Explicitly allow remote invocation
  name: 'demo-greet',
  description: 'Greet a user by name',
  category: 'demo',
  input: z.object({
    name: z.string().min(1, 'Name is required'),
    formal: z.boolean().default(false),
  }),

  async handler(input) {
    const greeting = input.formal
      ? `Good day, ${input.name}.`
      : `Hello, ${input.name}!`;

    return success({ greeting }, {
      reasoning: `Generated ${input.formal ? 'formal' : 'casual'} greeting`,
      confidence: 1.0,
    });
  },
});

// Create and start the server (auto-detects transport)
const server = createMcpServer({
  name: 'my-server',
  version: '1.0.0',
  commands: [greet],
  middleware: defaultMiddleware(),  // Trace IDs, logging, slow-command warnings
  port: 3100,
});

await server.start();
console.error(`Server running at ${server.getUrl()}`);
```

## Remote Command Exposure

Remote invocation now enforces the core exposure contract: commands require `expose: { mcp: true }`. Omitting `expose`, omitting `expose.mcp`, or setting it to `false` keeps a command private. This applies to tool listing, discovery, direct MCP calls, `afd-call`, batch, pipelines, `/rpc`, and streaming. Existing applications should explicitly opt in their public commands. The server's in-process `execute()` and `executePipeline()` remain available for private commands.

Configured `contexts` automatically register `afd-context-list`, `afd-context-enter`, and `afd-context-exit`. Active contexts scope all remote execution paths. Context state belongs to the client, not the server: stdio has one stack, and each HTTP session has its own (see [Context Management](#context-management)).

## Embedding In A Host-Controlled HTTP Server

Use `createMcpHandler()` when your platform owns the HTTP server lifecycle and expects a request handler instead of a self-starting server object:

```typescript
import { createServer } from 'node:http';
import { createMcpHandler } from '@lushly-dev/afd-server';

const handler = createMcpHandler({
  name: 'my-server',
  version: '1.0.0',
  commands: [greet],
  host: '127.0.0.1',
  port: 3100,
});

createServer((req, res) => {
  void handler(req, res);
}).listen(3100, '127.0.0.1');
```

Call `handler.dispose()` when the embedding host shuts down to close active SSE/stream responses and drop HTTP sessions. The host still owns its listener and other connections.

Use `createMcpServer()` for the batteries-included standalone server. Use `createMcpHandler()` when you need AFD to plug into an existing Node HTTP host.

## Transport Protocols

The server supports multiple transport protocols for different use cases:

### Auto-Detection (Default)

By default, the server auto-detects the best transport based on the environment:

```typescript
const server = createMcpServer({
  name: 'my-server',
  version: '1.0.0',
  commands: [greet],
  // transport: 'auto' is the default
});

// When stdin is piped (IDE/agent context): uses stdio
// When stdin is a TTY (interactive context): uses HTTP
```

> **Pitfall:** `auto` picks stdio whenever stdin is not a TTY. Under Docker without `-t`, systemd, pm2 or CI, the server therefore speaks stdio and the HTTP port never opens. Set `transport: 'http'` for any server that must listen on the network. `start()` logs the resolved transport to stderr, for example `[my-server] MCP transport: stdio (auto-detected because stdin is not a TTY; set transport: 'http' to serve HTTP)`.

### stdio Transport (IDE/Agent Integration)

Use stdio for integration with IDE MCP clients like Cursor, Claude Code, or Antigravity:

```typescript
const server = createMcpServer({
  name: 'my-server',
  version: '1.0.0',
  commands: [greet],
  transport: 'stdio',  // Explicit stdio mode
});

await server.start();
// Server reads JSON-RPC from stdin, writes to stdout
```

stdio serves both MCP protocol eras on one connection: a client that opens with `server/discover` and per-request `_meta` gets MCP 2026-07-28, and a client that opens with `initialize` gets the 2025 protocol for the rest of the connection.

In your IDE's MCP configuration (adjust the path to match your project):
```json
{
  "mcpServers": {
    "my-server": {
      "command": "node",
      "args": ["path/to/your/server.js"]
    }
  }
}
```

### HTTP Transport (Browser/Web UI)

Use HTTP for browser-based clients and web UIs:

```typescript
const server = createMcpServer({
  name: 'my-server',
  version: '1.0.0',
  commands: [greet],
  transport: 'http',  // Explicit HTTP mode
  port: 3100,
});

await server.start();
console.error(`Server running at ${server.getUrl()}`);
// MCP clients connect to http://localhost:3100/mcp
```

Point MCP clients at `/mcp`, for example `claude mcp add --transport http my-server http://localhost:3100/mcp`. See [MCP endpoint](#mcp-endpoint-mcp).

## Defining Commands

### Browser-safe entry point: `@lushly-dev/afd-server/define`

The root entry loads the MCP SDK, `node:http` and `node:tls`, so it cannot be
bundled for the browser. Code that only defines commands (shared command
modules, UI state packages, in-app agents) can import from the `/define`
subpath instead. It exports `defineCommand`, `defineCommandWithSchema` (see
[below](#the-lean-path-definecommandwithschema)), the schema helpers
(`zodToJsonSchema`, `getRequiredFields`, `isObjectSchema`), the result helpers
(`success`, `failure`, `error`, `isSuccess`, `isFailure`), `defaultExpose` and
the matching types, with no MCP SDK or Node.js builtin in its module graph:

```typescript
import { z } from 'zod';
import { defineCommand, success } from '@lushly-dev/afd-server/define';

export const panelOpen = defineCommand({
  name: 'panel-open',
  description: 'Open a panel',
  input: z.object({ id: z.string() }),
  async handler(input) {
    return success({ id: input.id, open: true });
  },
});
```

The same functions are still exported from `@lushly-dev/afd-server`.

### The lean path: `defineCommandWithSchema`

`defineCommand` computes each command's JSON Schema with `toJSONSchema` as it
loads, and takes classic Zod. A browser bundle pays for both. When you already
have the JSON Schema, `defineCommandWithSchema` takes it as written, with a
classic or a [Zod Mini](https://zod.dev/packages/mini) schema to validate. A host
that defines every command this way and imports only `createDirectRegistry`,
`createJournalMiddleware` and the middleware bundles `zod/v4/core` and neither
classic Zod nor `toJSONSchema`. A test holds that, with esbuild. Import Zod Mini as
`import * as z from 'zod/mini'`: esbuild cannot tree-shake `import { z }`, and keeps
all of it, locales and `toJSONSchema` included. Vite 8 handles either form.

```typescript
import * as z from 'zod/mini';
import { defineCommandWithSchema, success } from '@lushly-dev/afd-server/define';

export const panelOpen = defineCommandWithSchema({
  name: 'panel-open',
  description: 'Open a panel',
  input: z.object({ id: z.string() }),
  jsonSchema: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
  },
  async handler(input) {
    return success({ id: input.id, open: true });
  },
});
```

- **Nothing compares the two.** `input` validates every call and `jsonSchema` is
  what every surface shows, so hold them equal in a test, against
  `zodToJsonSchema(schema)`. `advertisedInputSchema` still replaces it.
- **Output is not converted either.** Pass `outputJsonSchema` beside `output` to
  advertise it. With `output` alone, no surface shows an output schema.
- **`createDirectToolSurface` and the MCP servers still load both**, since their
  own tools are defined on classic Zod.
- **Messages.** Zod Mini loads no locale, so with no classic schema built on the
  page an issue says only `Invalid input`. `VALIDATION_ERROR` then builds its text
  from the issue, as Zod's English does for a wrong type, a value, a size other than a
  file's, an unknown key, a regex or a discriminator. A format keeps its own name (`Invalid
  email` for `Invalid email address`), and a rarer code, such as `multipleOf`, says
  `Invalid input`, with the field's path. With a locale loaded, or a message of the
  schema's own, nothing is rebuilt.

Types: `ZodCommandDefinition` with no type argument still reads as classic, so
`command.inputSchema.safeParse(input)` works as before. `AnyZodCommandDefinition` is a
command on either Zod. `createDirectRegistry`, `createMcpServerFor` and
`createMcpHandlerFor` take classic, Mini and mixed commands with no cast; `createMcpServer`
and `createMcpHandler` are the same factories for classic commands only. The `For` pair infers
the commands given: `server.getCommands()` returns that type, and `groupByFn` takes it or
`ZodCommandDefinition`, since the server's own context and bootstrap tools are classic.
The types for such a server are `McpServerFor<T>`, `McpServerOptionsFor<T>` and
`McpHandlerOptionsFor<T>`; `McpServer`, `McpServerOptions` and `McpHandlerOptions` stay
classic. A `taskStore` beside Mini commands must accept them: use
`TaskStoreFor<AnyZodCommandDefinition>` for your own, or `new InMemoryAnyTaskStore()` for the
built-in store with options. A `TaskStore` reads classic schemas and is refused there.

### In-process entry point: `@lushly-dev/afd-server/direct`

A host that runs commands in its own process (a browser app, a web worker, a
Tauri or Electron webview, or a Node.js host that does not want the MCP SDK)
imports from `/direct`. It exports everything `/define` does, plus:

- `createDirectRegistry`, with validation, middleware, exposure checks and
  error sanitization, as `createMcpServer` runs them, and AFD contexts scoped
  per call;
- `createDirectToolSurface`, the MCP tool surface for that registry (see
  below);
- `createApprovalMiddleware`, on WebCrypto (see [Approvals](#approvals)). A
  browser exposes WebCrypto only on a secure origin (HTTPS or `localhost`): over
  plain HTTP from a network address, such as a phone opening
  `http://192.168.x.x:5173/`, the app starts but every gated call returns
  `APPROVAL_UNAVAILABLE` with `details.reason: "no-webcrypto"`. To test from
  another device, serve HTTPS with a local certificate or use a tunnel;
- `createJournalMiddleware`, `JOURNAL_RESULT_UNSERIALIZABLE`, `replayJournal` and `MemoryJournalSink`;
- the middleware with no Node.js builtin in its module graph:
  `composeMiddleware`, `defaultMiddleware`, `createLoggingMiddleware`,
  `createTimingMiddleware`, `createRetryMiddleware`, `createTracingMiddleware`,
  `createAutoTraceIdMiddleware`, `createRateLimitMiddleware`,
  `createTelemetryMiddleware` and `ConsoleTelemetrySink`.

```typescript
import {
  createDirectRegistry,
  createJournalMiddleware,
  MemoryJournalSink,
} from '@lushly-dev/afd-server/direct';
import { panelOpen } from './commands.js';

const journal = new MemoryJournalSink();
const registry = createDirectRegistry([panelOpen], {
  middleware: [createJournalMiddleware(journal, { recordFailures: true })],
});
await registry.execute('panel-open', { id: 'settings' });
```

A test bundles `/direct` for the browser, failing on any MCP SDK or Node.js
builtin, and holds AFD's own code (minified, Zod excluded) to 39 KB for a host
that imports the registry, the journal and `defineCommand`, 52 KB with the
approval middleware as well, 74 KB for a host that also imports
`createDirectToolSurface`, and 113 KB for every export. A host that does
not import the tool surface does not bundle the tool router. A Chromium test
runs a command through the registry with the journal and approval middleware,
approves it through `DirectClient`, and replays the journal.

#### Contexts and `activeContext`

`createDirectRegistry(commands, { contexts })` takes the same context
definitions as `createMcpServer`. The active context is per-call input, as
`_meta["dev.afd/context"]` is on MCP 2026-07-28, never registry state: a call
names it in the `activeContext` option, passed beside the command context so a
handler cannot read or set it.

```typescript
const registry = createDirectRegistry(commands, {
  contexts: [{ name: 'billing' }, { name: 'writing' }],
});

await registry.execute('invoice-pay', { id: 'in-1' }, {}, { activeContext: 'billing' });
await registry.execute('note-create', { title: 'x' }, {}, { activeContext: 'billing' });
// → COMMAND_NOT_IN_CONTEXT: note-create declares contexts: ['writing']
await registry.execute('note-create', { title: 'x' }, {}, { activeContext: 'nope' });
// → CONTEXT_NOT_FOUND, before anything runs
```

Without `activeContext` every command is available, as on MCP with no context
selected. The option covers the commands a call runs through `afd-call`,
`afd-batch` and `afd-pipe` too. Naming a context on a registry that configures
none fails with `CONTEXT_NOT_FOUND`. `DirectClient` takes the same option on
`call()` and `pipe()` (see `@lushly-dev/afd-client`). Contexts scope what an
agent sees; they are not a security boundary.

#### The tool surface: `createDirectToolSurface`

An in-page agent that should see what an MCP agent sees gets the MCP tool
surface from the code the MCP server runs: its tool list for every strategy, its
tool router, the meta-tools (`afd-discover`, `afd-detail`, `afd-call`,
`afd-batch`, `afd-pipe`), the context tools when `contexts` is set, and, with
`bootstrap: true`, `afd-help`, `afd-docs` and `afd-schema`.

```typescript
import { createDirectRegistry, createDirectToolSurface } from '@lushly-dev/afd-server/direct';

const registry = createDirectRegistry(commands, {
  contexts,
  tools: createDirectToolSurface({ strategy: 'lazy' }),
});

registry.listTools();                                   // what an MCP server with these commands lists
registry.listTools({ strategy: 'grouped', activeContext: 'billing' });
await registry.execute('afd-discover', {}, {}, { activeContext: 'billing' });
await registry.execute('afd-call', { command: 'invoice-pay', input: { id: 'in-1' } });
```

The registry imports the `afd-batch` and `afd-pipe` runners on demand. Whether they
ship in separate files depends on the bundler. Await `registry.execute` before
relying on a command's effects. If a browser cannot fetch a runner chunk, the
promise rejects before any command in that request runs. Handle that rejection
separately from a command failure, for example by offering to reload the page.

| `createDirectToolSurface` option | Default | Description |
|--------|---------|-------------|
| `strategy` | `'individual'` | `'individual'`, `'grouped'`, `'lazy'` or `'hybrid'`: the default for `listTools`, and the strategy grouped tool calls route by |
| `firstClassTools` | — | The hybrid strategy's first-class commands, checked as `createMcpServer` checks them |
| `bootstrap` | `false` | Register `afd-help`, `afd-docs` and `afd-schema` |

- `registry.listTools({ strategy?, activeContext?, allow? })` returns exactly
  what an MCP server with the same commands, contexts and strategy lists, by
  calling the server's own tool list, with the server's defaults for
  `groupByFn`, `advertiseOutputSchema` and `confirmations` (in-process calls are
  never confirmation-gated). With `allow`, it leaves out the commands and tool
  names the predicate rejects (see below). It throws a `TypeError` on a
  registry built without `tools`, and a `RangeError` for an unknown context.
- `registry.execute` sends meta-tool names and grouped tool names through the
  server's tool router, as the server routes them: under the grouped strategy a
  group name comes before a command of that name, and under every other strategy
  it routes only when no exposed command has the name (#2632). It returns the JSON an
  MCP client reads (`afd-batch` a `BatchResult`, `afd-pipe` a
  `PipelineResult`). Command names, the context tools and the bootstrap tools
  run as commands. `hasCommand` answers `true` for the routed tool names.
- `afd-context-enter` and `afd-context-exit` behave as on the stateless MCP
  2026-07-28 lane: they validate the name, change nothing, and return
  `persisted: false` with the hint to send the context on each call. A host
  that wants a context stack keeps it and passes its top as `activeContext`.
- Exposure: where the MCP server lists and routes its MCP-exposed commands, the
  surface uses the commands exposed to the registry's `interface` (`'agent'`
  by default), and exposes its own tools to that interface. A registry built
  with `interface: 'mcp'` sees exactly the MCP server's commands.
- With the surface, a command named like a meta-tool always throws, and like a
  context or bootstrap tool when those are registered, as on `createMcpServer`.
  Refusals point to `afd-discover` and the context tools only when the surface
  serves them; without it, `COMMAND_NOT_FOUND` ends "Check the command name
  against the available commands." and `COMMAND_NOT_IN_CONTEXT` names the
  command's contexts.

#### The `allow` call option

`allow` is a trusted, in-process predicate over names, passed beside
`activeContext`. It covers the name a call names and every command that call
runs: the `afd-call` target, each `afd-batch` item, each `afd-pipe` step, a
grouped tool's action, and a command a handler runs by passing its own context
to `execute`. A name it rejects, or a predicate that throws, fails with
`COMMAND_NOT_ALLOWED` (the failure `DirectClient` gives) before anything runs.
`afd-discover`, `afd-detail` and the bootstrap tools leave refused commands
out, and so does `listTools({ allow })`.

```typescript
const allowed = new Set(['afd-call', 'afd-batch', 'note-list']);
const allow = (name: string) => allowed.has(name);

await registry.execute('afd-call', { command: 'note-list', input: {} }, {}, { allow }); // runs
await registry.execute('afd-call', { command: 'note-delete', input: { id: 'n1' } }, {}, { allow });
// → COMMAND_NOT_ALLOWED; so is note-delete as an afd-batch item or an afd-pipe step
registry.listTools({ allow }); // afd-batch, afd-call, note-list
```

`DirectClient` passes its own `allow` this way on every call, `pipe()` step and
approval retry, so allowing a meta-tool or a grouped tool no longer reaches
commands `allow` refuses. The registry binds the predicate to the call's context
as an opaque token, so handlers cannot read or replace it, and tool arguments
cannot carry one. Without `allow`, nothing changes. A grouped tool's own name
is checked too: allow the group (`note`) to call its permitted actions. The
action resolves among the permitted commands only, so a refused action is
`COMMAND_NOT_FOUND` and cannot make another ambiguous, and a group with no
permitted action is `COMMAND_NOT_ALLOWED`.

### Verified credentials: `@lushly-dev/afd-server/credentials`

`isVerifiedCredentials(value)` answers whether `value` is the `credentials`
object afd-server put on a call after verifying the call's token. The brand is
a private `WeakMap` holding each object's admitted expiry deadline, so a copy,
an object built with the same fields, the `credentials` a direct-registry
caller passes, and those a host's `createContext` sets are never recognised.
Branded credentials are frozen, and stop being recognised once their admitted
deadline (`expiresAt` plus any admission clock skew, checked against `now` in
`isVerifiedCredentials(value, now?)`, defaulting to `Date.now()`) has passed or
their request has ended. No entry exports
the functions that brand and unbrand: only the [`auth` option](#mcp-authorization)
brands, the credentials of a request it verified. A nested call keeps the brand
only if it is given the same object.

A host that serves MCP with token authorization through afd-auth's middleware
passes it there, so a token's call keeps its actor rather than the session's:

```typescript
import { createAuthMiddleware } from '@lushly-dev/afd-auth';
import { isVerifiedCredentials } from '@lushly-dev/afd-server/credentials';

const auth = createAuthMiddleware(adapter, { isVerifiedCredentials });
```

The entry loads nothing else of the server and is held browser-safe by
`entry-points.test.ts`. The root entry exports the same function.

### Direct skills: `@lushly-dev/afd-server/direct-skills`

`createDirectSkillCatalog(skills, options?)` is a browser-safe, pure-TypeScript
implementation of the Skills over MCP extension (`spec/mcp-resources.md`, S2 to
S8) backed by WebCrypto (`crypto.subtle.digest('SHA-256', ...)`) with zero
`node:*`, MCP SDK or Zod imports. In-process hosts such as browser or desktop
webview MCP dispatchers can dynamically import `@lushly-dev/afd-server/direct-skills`
without growing `@lushly-dev/afd-server/direct`, and forward `skills/list`,
`skills/get`, `resources/list`, `resources/templates/list`, `resources/read` and
`resources/directory/read` to `catalog.handleRequest(method, params, options?)`.

### Resource and skill authorization (`authorize`)

On HTTP servers with `auth`, `createMcpHandler` and `createMcpServer` also
accept `authorize?: (credentials: Credentials) => Promise<{ ok: true } | { ok: false; code: string; message: string }>`
(sync or async). It runs inside `resources.ts`'s shared guard after bearer
verification and scope checks across all six handlers (`resources/list`,
`resources/templates/list`, `resources/read`, `skills/list`, `skills/get` and
`resources/directory/read`), letting hosts reject callers whose standing changed
while a JWT is still valid (such as a disconnected agent or removed workspace
member). Refusals return JSON-RPC `-32600` (`InvalidRequest`) with
`data: { code }`; modern-era responses under `authorize` carry `ttlMs: 0` and
`cacheScope: "private"` so shared client caches never serve across credential
partitions or after revocation; stdio is unaffected.

### MCP authorization

With `auth`, `createMcpHandler` (and `createMcpServer` over HTTP) is an OAuth 2.1
protected resource, as [`spec/authorization.md`](https://github.com/lushly-dev/afd/blob/main/spec/authorization.md) M1
to M7 specify:

```typescript
import { createMcpHandler, JwtVerifier, jwksKeySource } from '@lushly-dev/afd-server';

const resource = 'https://todo.example.com/mcp';
const handler = createMcpHandler({
  name: 'todo',
  version: '1.0.0',
  commands,
  allowedHosts: ['todo.example.com'],
  auth: {
    resource,
    authorizationServers: ['https://auth.example.com'],
    scopesSupported: ['todo:read'],
    verifier: new JwtVerifier({
      rules: { resource },
      issuers: [
        {
          issuer: 'https://auth.example.com',
          algorithms: ['RS256', 'ES256', 'EdDSA'],
          // The host fetches; AFD opens no socket.
          keys: jwksKeySource(() => fetch('https://auth.example.com/jwks').then((r) => r.json())),
        },
      ],
    }),
  },
  // Map the verified credentials to an actor (optional).
  createContext: (_req, { credentials }) => ({
    actor: { kind: 'agent', id: credentials?.clientId, onBehalfOf: credentials?.subject },
  }),
});
```

- **Every HTTP route needs exactly one bearer token** in the `Authorization`
  header (`/mcp`, `/sse`, `/message`, `/rpc`, `/batch`, `/stream`, `/health`
  and any other path). A missing, malformed or refused one, a token in the query
  or a form body, or a second header is a 401 with M5's exact
  `WWW-Authenticate` challenge and JSON body. Only the RFC 9728 metadata,
  served by `GET` at `/.well-known/oauth-protected-resource<path>` and
  `/.well-known/oauth-protected-resource`, and CORS preflights are public.
  `/health` needs a token too, so it fails closed: a host that needs a public
  health check serves its own route before handing the request to the handler.
  stdio, `server.execute()` and in-process registries are unaffected.
- **`JwtVerifier`** applies every M3 rule itself, in order; `jose` checks the
  signature only, through WebCrypto (RS256 to RS512, PS256 to PS512, ES256,
  ES384 and EdDSA on Ed25519). The audience check is not optional: `aud` must be
  the `resource`, alone. `none` and `HS*` are always refused, the clock skew is
  at most 300 seconds (default 60) and the lifetime at most 3600 seconds by
  default. An opaque token goes to `createIntrospectionVerifier({ issuer, rules,
  introspect })`, given as `introspection`, whose `introspect(token)` is the
  host's RFC 7662 call; its rules must name the same resource and binding
  requirement. Give each issuer a key source of its own (a `kid` names a key
  only within one issuer's set): two issuers sharing one are refused, and so is
  an issuer `authorizationServers` does not name. `jwksKeySource` keeps the last
  good keys while loads fail, for at most `maxStaleMs` (default one hour), then
  answers `unavailable`.
- **An issuer that does not follow RFC 9068** takes a claim `profile` (M3.3):
  `createClaimProfile({ tokenTypes: ['JWT'], audience, tokenIdClaim: 'uti',
  clientIdClaim: 'azp', scopeClaims: ['scp', 'roles'] })` for a Microsoft Entra
  ID access token, say. A profile's `audience` is compared byte for byte instead
  of the `resource`, which stays the credentials' `resource`; a profile that
  admits `JWT` also refuses a token with no scope claim or with `nonce`,
  `at_hash` or `c_hash`, the marks of an ID token. That rule alone is not a full
  barrier against ID tokens, so configure an API audience distinct from every
  interactive login client ID, and keep the API registration separate from
  interactive sign-in clients. An invalid setting throws, naming it.
  Introspection takes no profile.
- **`scopeQualifier`** (M3.2), on the verifier's `rules` and on `auth` (default:
  the verifier's; the two must agree), is stripped from each granted scope and
  prefixed to every scope the server publishes: `scopes_supported` and the
  `scope=` of the 401 and 403 challenges; the 403's and `INSUFFICIENT_SCOPE`'s
  suggestions name the missing scopes qualified, and so does
  `INSUFFICIENT_SCOPE`'s `details.scopes`. A command's `scopes`,
  `requiredScopes` and a resolver stay bare.
- **Whatever the verifier, the layer checks** `rules.clockSkewS` (when present,
  a whole number from 0 to 300 seconds, or construction throws), the
  credentials' shape, their certificate binding against this request's TLS
  client certificate, the binding requirement, and `expiresAt` (within the
  verifier's skew), refusing with M5's 401.
- **HTTP sessions belong to their caller.** With `contexts`, a session that
  `initialize` creates on `/message` is bound to the credentials' issuer,
  subject and client; another caller presenting its `Mcp-Session-Id` is
  answered as for an unknown session, and another caller's `initialize` never
  evicts it (see [Sessions](#sessions-mcp-session-id)).
- **Commands see `context.credentials`** (`issuer`, `subject`, `clientId`,
  `scopes`, `resource`, `expiresAt`, `issuedAt`, and `authTime`, `acr` and `cnf`
  when present), frozen and recognised by `isVerifiedCredentials` until the
  request ends or its admitted expiry (`expiresAt` plus admission clock skew)
  passes. Once that deadline passes, afd-auth's middleware fails closed with
  `TOKEN_EXPIRED` without reading the session. Never the token: the layer removes the `Authorization` header
  before `createContext` runs, and the journal never records credentials.
  Without an `actor` from `createContext`, the actor is
  `{ kind: 'agent', id: <clientId>, onBehalfOf: <subject> }`.
- **A refused token's rule code** (`audience`, `expired`, ...) goes to
  `auth.onRefusal`, by default a `console.warn` line, with the issuer's alias;
  never the token or a claim. A host verifier may wrap `JwtVerifier` to refuse
  more with a code of its own, which is answered the same way.
- **Scopes (M6).** A command declares the scopes a caller's token needs with
  `defineCommand({ scopes: ['todo:write'] })`, and `auth.requiredScopes` names
  those every request needs; a call needs both, compared exactly. A missing
  scope is one 403 before dispatch, with M5's challenge
  (`Bearer error="insufficient_scope", scope="<missing>", resource_metadata=...`)
  and body, naming every missing scope of every step once, in step order: for
  a command's own tool, a grouped action, `afd-call`, each step of `afd-batch`
  and `afd-pipe`, `/rpc`, `/batch` and `/stream`. A JSON-RPC batch is refused
  with 400 first. A call decided after routing (`GET /stream`, say) fails with
  `INSUFFICIENT_SCOPE` (`details.scopes`, not retryable) before any
  confirmation, a batch or pipeline as a whole.
- **A resolver** (`auth.resolver`) decides every call instead of the static
  rule: `resolve(command, input, credentials)` answers `'allowed'`,
  `{ missing: [...] }` or `'defer'` (the registry answers), first on the
  arguments as sent, then again at execution on the validated input, so a rule
  keyed on an argument holds when a default or a pipeline step supplies it.
  `visible` and, optionally, `known` decide the listings; both must be pure.
- **Listing** (`auth.filterToolsByScope: true`): `tools/list` (then
  `cacheScope: "private"`), `afd-discover`, `afd-detail`, `afd-help` and
  grouped actions show only what the caller may use, and no suggestion names
  another command. With a resolver, a command its `known` rejects does not
  exist for that caller at all: every route answers it exactly as a name that
  does not exist, before validation, middleware or a confirmation.

#### A host's own layer

A gateway that authenticates its callers itself, instead of a bearer token,
vouches for each one with `handler.admit(req, credentials)`. **This is the host
vouching for a caller:** only a gateway that has itself authenticated the
caller may call it, never with anything the caller sent. The credentials are
checked as a verifier's are (shape, a numeric `expiresAt` not yet passed, the
certificate binding where required), frozen and branded while the handler
serves `req`; `admit` refuses a request that carries a bearer token, or was
admitted before. It exists only on the handler object, which the host holds.
The host then runs the bearer layer's own decision before dispatch, and passes
the body it read on to the handler:

```typescript
const check = handler.preDispatchCheck({
  challenge: new ScopeChallenge('Gateway', { realm: 'todo' }),
  scopeSource: 'a new assertion from the gateway',
});

async function serve(req, res) {
  const body = await readBody(req, check.maxBodyBytes + 1);
  try {
    handler.admit(req, await gatewayCredentials(req));
  } catch {
    // A bearer token beside the gateway's credentials, or credentials that fail the checks.
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('One request has one source of credentials');
    return;
  }
  const decided = check.decide(req, body);
  if (!decided.proceed) {
    res.writeHead(decided.status, decided.headers);
    res.end(decided.body);
    return;
  }
  await handler(req, res, body);
}
```

`decide` answers exactly what the bearer layer would after admitting the same
credentials (a 403, a 400 for a JSON-RPC batch, a 413 over the cap), but for a
403's challenge in the host's scheme and its suggestion. A request with
neither admitted credentials nor a valid bearer token still gets M5's 401.

A server that also runs afd-auth's middleware passes `isVerifiedCredentials` to
`createAuthMiddleware`, as [above](#verified-credentials-lushly-devafd-servercredentials).
A server with `auth` throws when it is built with afd-auth's middleware lacking it, in
`middleware` directly or inside `composeMiddleware`, rather than serve every token's call
as the adapter's session user. A middleware wrapped in a function of the host's own is not
seen, so it passes the option there too.

### Basic Command

```typescript
import { z } from 'zod';
import { defineCommand, success, failure } from '@lushly-dev/afd-server';

const createUser = defineCommand({
  name: 'user-create',
  title: 'Create user', // optional display label: the MCP tool title
  description: 'Create a new user',
  category: 'users',
  mutation: true,
  
  input: z.object({
    email: z.string().email(),
    name: z.string().min(1).max(100),
    role: z.enum(['admin', 'user', 'guest']).default('user'),
  }),
  
  async handler(input) {
    // Your implementation
    const user = await db.users.create(input);
    
    return success(user, {
      reasoning: `Created user ${user.email} with role ${user.role}`,
    });
  },
});
```

The advertised JSON Schema describes what a caller may **send** (Zod input mode): `role` has a default, so it is optional and only `email` and `name` are required. Input schemas may use `.transform()` and `.pipe()`; they are advertised by their input type (a `z.string().transform(Number)` field is a string), and the handler receives the transformed value. `output` schemas are generated in output mode. Integer fields (`z.number().int()`) are advertised as `type: 'integer'`. Examples are typed and validated as raw input, so they may omit defaulted fields.

### Command with Error Handling

```typescript
const getUser = defineCommand({
  name: 'user-get',
  description: 'Get a user by ID',
  category: 'users',
  errors: ['NOT_FOUND'],
  
  input: z.object({
    id: z.string().uuid(),
  }),
  
  async handler(input) {
    const user = await db.users.find(input.id);
    
    if (!user) {
      return failure({
        code: 'NOT_FOUND',
        message: `User with ID "${input.id}" not found`,
        suggestion: 'Check the ID or use user-list to find available users',
      });
    }
    
    return success(user);
  },
});
```

### Command with Prerequisites

```typescript
const secretData = defineCommand({
  name: 'secret-data',
  description: 'Return sensitive data for the authenticated user',
  requires: ['auth-sign-in'],  // Agent sees this before calling
  input: z.object({}),

  async handler(input, context) {
    return success({ secret: '...' });
  },
});
```

Prerequisites are metadata — they tell agents what to call first but are not enforced at runtime (middleware handles enforcement). They appear in MCP tool `_meta` (per action in `_meta.actions` for grouped tools), in `afd-detail`, and in `afd-help` output when the server has `bootstrap: true`.

### Command with Output Schema

Declare what a command returns so agents know the response shape before calling:

```typescript
const Todo = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
});

const listTodos = defineCommand({
  name: 'todo-list',
  description: 'List all todo items',
  input: z.object({ filter: z.enum(['all', 'active', 'done']).optional() }),
  output: Todo.array(),  // Agents see this in _meta.outputSchema and afd-detail
  async handler(input) {
    const todos = await store.list(input.filter);
    return success(todos, { reasoning: `Found ${todos.length} todos` });
  },
});
```

Output schemas are optional (backward compatible). They describe the shape of `CommandResult.data`, not the full envelope. No runtime output validation is performed.

### Command with Context Scoping

Restrict commands to specific contexts for large command sets:

```typescript
const formatDoc = defineCommand({
  name: 'doc-format',
  description: 'Format the current document',
  contexts: ['editing'],  // Only visible when 'editing' context is active
  input: z.object({ style: z.string() }),
  async handler(input) { ... },
});
```

Commands without `contexts` are universal (always visible). See "Context Management" below for server-level context configuration.

### Ask for missing input over MCP

With `confirmations: 'enforce'` or `'require-human'`, set `elicitInput: ['title', 'priority']`
on a command to ask a form-capable client for omitted required fields. Only list non-sensitive,
top-level strings, numbers, integers and booleans. A boolean field offers the string choices
`"true"` and `"false"` so one yes cannot set every flag. The server converts each choice to a
boolean before validation. Answers can travel in signed, readable
`requestState` during a subsequent confirmation or approval. Never list credentials.

The form appears only when all validation issues concern listed missing fields. The server
checks the answer against the original schema. Declining or cancelling stops the call with
`COMMAND_CANCELLED`. A malformed answer returns `VALIDATION_ERROR`. A command with
`confirmPrompt` still asks separately, even if the incomplete call carried an acknowledgement.
Ordinary clients without forms, secret and host-verified commands, task commands, batches
and pipelines retain their existing behavior. The terminal client cancels non-boolean forms.

### Command that asks for confirmation

A command with `confirmPrompt` can be gated on the server's MCP and HTTP surfaces with the
`confirmations` option ([`spec/confirmations.md`](https://github.com/lushly-dev/afd/blob/main/spec/confirmations.md)):

```typescript
const clearTodos = defineCommand({
  name: 'todo-clear',
  description: 'Delete every todo',
  mutation: true,
  destructive: true,
  confirmPrompt: 'Delete every todo? This cannot be undone.',
  input: z.object({}),
  async handler() { ... },
});

createMcpServer({ name: 'todo', version: '1.0.0', commands: [clearTodos], confirmations: 'enforce' });
```

- **An MCP client that supports elicitation** is asked `confirmPrompt` through an
  `input_required` result, and the command runs only if the user accepts. A decline gives
  `CONFIRMATION_DECLINED`.
- **Any other caller** gets `CONFIRMATION_REQUIRED` until it repeats the call with
  `confirm: true` (on `afd-batch` and `afd-pipe`, `confirm: ['todo-clear']`; on the HTTP
  routes, the `Afd-Confirm: todo-clear` header). That acknowledgement comes from the agent, not
  the user. `confirmations: 'require-human'` refuses it and accepts only an elicitation.
- **The `requestState` key is per process by default.** Without `confirmationKey` (a string or
  bytes, 32 bytes or more, checked when the server is created), each process signs the
  confirmation's `requestState` with its own random key, so the answer must reach the process
  that asked. Several instances behind one URL need the same `confirmationKey`; see
  [Several instances](#several-instances).

`server.execute()` and DirectClient calls are never gated.


## Server Configuration

```typescript
const server = createMcpServer({
  // Required
  name: 'my-server',
  version: '1.0.0',
  commands: [cmd1, cmd2, cmd3],

  // Optional
  port: 3100,              // Default: 3100
  host: 'localhost',       // Default: localhost
  transport: 'http',       // Default: 'auto' (see the pitfall above)
  cors: true,              // Send CORS headers for accepted origins (default: false)
  toolStrategy: 'individual', // Default: 'individual' (see "Tool Strategies")
  bootstrap: true,         // Add afd-help, afd-docs, afd-schema (default: false)
  resources: provider,     // MCP resources (see "Resources, Skills and Tool _meta")
  skills: catalog,         // Agent Skills over MCP (a SkillCatalog)

  // Per-request context for HTTP calls (see "Request Context")
  createContext: (req) => ({ clientIp: req.socket.remoteAddress ?? 'unknown' }),

  // Middleware — zero-config observability
  middleware: defaultMiddleware(),

  // Several processes behind one URL (see "Several instances")
  instances: 'multiple',
  confirmationKey: process.env.AFD_CONFIRMATION_KEY!, // shared by every instance

  // Callbacks
  onCommand(command, input, result) {
    console.log(`Executed ${command}:`, result.success);
  },
  onError(error) {
    console.error('Server error:', error);
  },
});
```

### Several instances

Two things are kept per process unless you share them:

| What | Default | Used when | Share it with |
|------|---------|-----------|---------------|
| The key that signs elicitation `requestState` | A random key per server or handler, so even two handlers in one process do not share it | `confirmations` is not `'off'`, or an approval middleware has `relay: 'mcp-elicitation'` | `confirmationKey` on every instance (32 bytes or more) |
| Spent single-use approval tokens and relay decisions | In memory, per `createApprovalMiddleware` | An approval middleware with `replay: 'single-use'`, or any approval middleware on a server with `humanRelay` | `nonceStore` on every instance's approval middleware |

Behind one process the defaults are enough. Behind several (a load balancer, or several engines answering the same callers), a `requestState` signed by one process is unanswered on another, so the person is asked again, and a single-use token works once on each process. Say which you run with `instances`:

- **`instances: 'multiple'`**: creating the server throws unless each default in use is supplied, naming what is missing.
- **`instances: 'single'`**: one process serves every request; nothing is required or logged. A supplied `confirmationKey` is still checked (32 bytes or more).
- **Left out**: as `'single'`, but a server served over HTTP (`start()` on the HTTP transport, or `createMcpHandler`) logs one warning to stderr when it relies on either default, once per process however many servers and handlers it creates. stdio logs nothing.

The check sees approval middleware passed in `middleware` directly or inside `composeMiddleware`, made by any installed copy of this package from this version on (older copies do not mark theirs), but not one wrapped inside another middleware. A `taskStore` is shared separately.

The `instances` check is TypeScript only for now. The Python server (`create_server(confirmation_key=...)`, else a random key per server, and the approval middleware's `nonce_store`, else memory) and the Rust server (`McpServer::with_confirmations_key`, else a random key, and `ApprovalMiddlewareOptions::with_nonce_store`, else memory) have the same defaults: share them yourself behind several processes.

## Middleware

### Default Middleware (Recommended)

`defaultMiddleware()` returns a pre-configured stack of three middleware covering common observability needs:

1. **Auto Trace ID** — generates `context.traceId` as an opaque 128-bit cryptographic random 32-hex ID (`spec/dispatch.md`, T1) when not present
2. **Structured Logging** — logs command start/completion with trace ID correlation
3. **Slow-Command Warnings** — warns when commands exceed a configurable threshold (default: 1000ms)

```typescript
import { defaultMiddleware } from '@lushly-dev/afd-server';

// Zero-config — all three enabled
middleware: defaultMiddleware()

// Selective disable
middleware: defaultMiddleware({ timing: false })

// Custom options
middleware: defaultMiddleware({
  logging: { logInput: true },
  timing: { slowThreshold: 500, onSlow: (name, ms) => logger.warn(`${name}: ${ms}ms`) },
  traceId: { generate: () => `custom-${Date.now()}` },
})

// Compose with custom middleware
middleware: [...defaultMiddleware(), myAuthMiddleware, myRateLimiter]
```

### Logging

```typescript
import { createLoggingMiddleware } from '@lushly-dev/afd-server';

const middleware = createLoggingMiddleware({
  log: console.log,        // Custom log function
  logInput: false,         // Don't log input (may contain sensitive data)
  logResult: false,        // Don't log full results
});
```

### Timing

```typescript
import { createTimingMiddleware } from '@lushly-dev/afd-server';

const middleware = createTimingMiddleware({
  slowThreshold: 1000,     // Warn if command takes > 1s
  onSlow(command, durationMs) {
    console.warn(`Slow command: ${command} took ${durationMs}ms`);
  },
});
```

### OpenTelemetry Tracing

```typescript
import { trace } from '@opentelemetry/api';
import { createTracingMiddleware } from '@lushly-dev/afd-server';

const tracer = trace.getTracer('my-app');

const middleware = createTracingMiddleware({
  tracer,
  spanPrefix: 'command',   // Span names: command.user-create, etc.
});
```

### Rate Limiting

Key the limiter on a value that identifies the caller. Over HTTP, provide it with `createContext`; the default key (`'global'`) shares one budget between all clients, and `traceId` is unique per call, so it never limits anything.

```typescript
import { createMcpServer, createRateLimitMiddleware } from '@lushly-dev/afd-server';

const server = createMcpServer({
  name: 'my-server',
  version: '1.0.0',
  commands,
  transport: 'http',
  // Prefer an authenticated user ID; fall back to the socket address. Do not trust
  // X-Forwarded-For unless your own proxy sets it.
  createContext: (req) => ({
    clientId: authenticate(req)?.userId ?? req.socket.remoteAddress ?? 'unknown',
  }),
  middleware: [
    createRateLimitMiddleware({
      maxRequests: 100,
      windowMs: 60000,         // 100 requests per minute, per client
      keyFn: (context) => String(context.clientId ?? 'unknown'),
    }),
  ],
});
```

### Retries

`createRetryMiddleware` reruns a command whose failure code passes `shouldRetry` (default: `TRANSIENT_ERROR` and `TIMEOUT`), up to `maxRetries` times (default: 3). The backoff is exponential and capped: retry `n` backs off `min(maxDelay, retryDelay * 2 ** (n - 1))`, with `retryDelay` defaulting to 100 ms and `maxDelay` to 5000 ms. With `jitter` (the default) each wait is a random time between half and all of that backoff; `jitter: false` waits exactly the backoff. When `context.signal` aborts, for example because the client disconnected or a batch deadline passed, the wait ends and the last failure is returned without further retries.

What it repeats follows the command's declaration ([`spec/idempotency.md`](https://github.com/lushly-dev/afd/blob/main/spec/idempotency.md#retrying), R1): a command declaring `idempotency: 'natural'` is retried; one declaring `idempotency: 'keyed'` only when the call carries an idempotency key; any other unless it declares `mutation: true`. A handler that returned `TIMEOUT` after a downstream write may already have applied it, and a retry of an undeclared mutation would apply it again. The middleware reads the declaration from the command the engine runs, not from its name; called directly, outside the engine, it counts every call as a mutation that declares nothing. Pass `retryMutations: true` only when every command it wraps is safe to repeat.

### Idempotency keys

A caller that does not know whether its change was applied sends the same call again with the same key ([`spec/idempotency.md`](https://github.com/lushly-dev/afd/blob/main/spec/idempotency.md)): in `_meta["dev.afd/idempotencyKey"]` over MCP, in a meta-tool's `meta` argument, or as `context.idempotencyKey` in process. The engine validates the key and puts it on the handler's context, so a handler that writes to a transactional store can commit the key with its write and answer a repeat itself. A server given the `idempotency` option does that for handlers that cannot, for commands that declare `idempotency: 'keyed'`:

```typescript
const server = createMcpServer({
  name: 'orders',
  version: '1.0.0',
  commands: [placeOrder], // declares mutation: true, idempotency: 'keyed'
  // The default store is in memory, for this process only; several processes share one.
  idempotency: { ttlMs: 86_400_000, leaseMs: 60_000 },
});
```

A repeat with the same key and input gets the first result with `metadata.idempotentReplay: true`; another input gets `IDEMPOTENCY_KEY_REUSED`, a repeat while the first still runs `IDEMPOTENCY_IN_PROGRESS`, and a repeat of a call whose handler returned `TIMEOUT` or threw `OUTCOME_UNKNOWN`, since nobody can say whether it was applied. A direct registry takes a step built with `createIdempotencyStep(options, { clock })`.

```typescript
import { createRetryMiddleware } from '@lushly-dev/afd-server';

const retry = createRetryMiddleware({
  maxRetries: 4,
  retryDelay: 200,  // 200, 400, 800, 1600 ms before jitter
  maxDelay: 1000,   // ...capped at 1000 ms
  shouldRetry: (code) => code === 'UPSTREAM_UNAVAILABLE',
});
```

### Approvals

`destructive` and `confirmPrompt` describe a command; `approval` holds it. A command whose `approval` policy requires it does not run until a human has approved that exact call. `createApprovalMiddleware` returns `APPROVAL_REQUIRED` before the handler runs, with a token the surface passes back once the human said yes:

```typescript
import { createApprovalMiddleware, createMcpServer, defineCommand, success } from '@lushly-dev/afd-server';

const todoDelete = defineCommand({
  name: 'todo-delete',
  description: 'Delete a todo permanently',
  mutation: true,
  destructive: true,
  // Or a function: (input, context) => context.actor?.kind === 'human' ? 'not-required' : 'required'
  approval: 'required',
  input: z.object({ id: z.string() }),
  async handler(input) {
    return success({ deleted: input.id });
  },
});

const server = createMcpServer({
  name: 'todo',
  version: '1.0.0',
  commands: [todoDelete],
  middleware: [
    createApprovalMiddleware({
      secret: process.env.AFD_APPROVAL_SECRET!, // required, at least 32 bytes, no default
      summarize: (command, input) => `Delete todo ${(input as { id: string }).id} (permanent)`,
    }),
  ],
});
```

A held call returns:

```json
{
  "success": false,
  "error": {
    "code": "APPROVAL_REQUIRED",
    "message": "todo-delete needs approval before it runs",
    "suggestion": "Ask the user to approve \"Delete todo 42 (permanent)\"; once they approve, the application retries the same call with the same input and details.approvalToken as its approval evidence (tool arguments cannot carry it). …",
    "retryable": false,
    "details": { "approvalToken": "afdap1.…", "expiresAt": "2026-10-26T12:05:00.000Z", "summary": "Delete todo 42 (permanent)" }
  }
}
```

To resume, retry the same command with the same input and `context.approval` set to the token, on the trusted host execution surface (`server.execute`). `createDirectRegistry` strips public `approval` evidence and keeps holds token-free; use a `DirectClient` with `onApprovalNeeded` to approve through its private exchange.

- **The token is the approval.** It is an HMAC-SHA256 over the command name, a keyed digest of the validated input (canonical JSON: sorted keys, so key order and defaults do not matter), a keyed digest of the actor's `kind`, `id` and `onBehalfOf`, an expiry and a random nonce. Tampered, expired, other-command, other-input and other-actor tokens are rejected, using constant-time comparisons; the new result's `details.reason` says why (which also tells a token's holder that its signature is valid).
- **Only trusted code sets `context.approval`**, after a human approved: a surface such as `createContext(req)` or the application, never tool arguments. Whoever holds a token can use it, and the `APPROVAL_REQUIRED` result goes to the caller. So `includeToken` defaults to `false` when `context.interface` is `'mcp'` (every MCP lane, and the HTTP routes of `createMcpHandler`), whose caller is the agent: deliver the token to the human through `onApprovalRequired`. Elsewhere it defaults to `true`; set it explicitly to override either default. A DirectClient/DirectRegistry or in-process CLI exchange always suppresses the token regardless of this option.
- **Plain JSON input only.** A validated input holding a `Map`, `Set`, `RegExp`, typed array, class instance, `bigint` or non-finite number cannot be bound without ambiguity, so such a call fails before the handler instead of being held.
- **Single-use by default.** A token runs the command once (`reason: 'already-used'` after). `replay: 'within-ttl'` lets it run the same call as often as it is presented until it expires, so one approval also covers repeats such as duplicate batch items. Spent tokens are remembered in memory by this middleware instance, so by default a token works once per process: share one `nonceStore` (`consume(nonce, expiresAt)` returning `true` only for an unused nonce, atomically) between every instance that uses the secret, across processes or between a server and a `createDirectRegistry`. A server with `instances: 'multiple'` refuses single-use approval middleware without one ([Several instances](#several-instances)).
- **Short-lived.** `ttlMs` defaults to 5 minutes, at most 24 hours. Time comes from the `clock` option, else the system clock; never from `context.clock`, which a caller can set.
- **Key rotation:** pass `secret: [newKey, oldKey]`; the first signs, any verifies.
- **WebCrypto.** The middleware uses `globalThis.crypto` (Node.js 22 and every current browser on a secure origin), so it also runs in a browser or webview through `@lushly-dev/afd-server/direct`. Tokens are byte for byte the same in TypeScript, Python, Rust and C++ (`spec/vectors/approval-tokens.json`).
- **In a page, the secret is not a boundary.** A signing secret held in a page is visible to every script on that page. The gate still stops a model from approving its own call through tool input, and DirectClient's private exchange never puts the secret or a token in a result the model reads, but it does not protect against code running in the page. When you need that, keep approvals on a server.
- **Fails closed.** A policy function that returns anything but `'not-required'` holds the call; one that throws fails it before the handler. Write policies so that a missing actor is held (`kind === 'human' ? 'not-required' : 'required'`).
- **A declared policy always holds.** The middleware decides from the policy and `confirmPrompt` of the command each call runs, and from the policy its `commands` option lists for that command: a call is held when either holds it. Without an approval middleware, `createMcpServer` and `createDirectRegistry` refuse a command whose policy is not `'not-required'` with `APPROVAL_UNAVAILABLE` before its handler runs (a policy function is not evaluated: declaring one needs the middleware). Each batch item, pipeline step and command run from another command's handler is checked on its own. The `commands` option is optional; outside those two, where no engine names the command, only it decides, and a command missing from it is not held.
- **One approval runs one handler, on the approved input.** The middleware admits the command and the canonical input it decided on (the input it verified the token against, computed before any await), and the engine takes that admission as it dispatches: a second dispatch on the same context, another command or an input changed after the approval answers `APPROVAL_UNAVAILABLE`. This holds whether the gating policy is the command's own or given only in the `commands` option. A call that needs approval on a validated input with no canonical form (a `bigint`, a `Set`, a class instance from a transform) gets `APPROVAL_UNAVAILABLE` with `details.reason: 'input-not-canonical'` from the middleware, without asking anyone; one its policy lets through runs, compared by identity at dispatch (a change inside the same object is not seen). An input that changes while the middleware decides (in a policy function) is refused the same way, and nobody is asked. Install one approval middleware per engine: a second one that does not gate a command leaves the first one's admission to decide, and a retry between two that both admit a call is refused, since each must admit it again; but two that both gate a command's own policy each ask. So put `createRetryMiddleware` before (outside) the approval middleware, where each attempt is decided again, never after it, where a retry is refused; and never change `input` in middleware after the approval.
- **Admission is not a boundary against code in the same process or page.** The records live on `globalThis`, shared by installed copies of this package, and any code running beside it could reach them; the gate stops the model, as the secret does in a page.
- **Actor binding is as strong as the actor.** The MCP default actor is `{ kind: 'agent' }` with no `id`, so tokens are bound to a specific agent or user only when `createContext` or auth middleware sets one. Install the middleware after any middleware that sets or refines `context.actor`.
- **Batches and pipelines** pass one `context.approval` to every step. Retrying a pipeline reruns its ungated steps, and a gated step whose input comes from an earlier step may never match its token, so approve such steps as separate calls. Over MCP with `relay: 'mcp-elicitation'`, a batch or pipeline is approved up front instead (below).
- `afd validate` warns (`MISSING_APPROVAL_POLICY`) about `mutation` or `destructive` commands that declare no policy. Declare `approval: 'not-required'` to say a command was considered and needs none.

#### Asking the human over MCP

Over MCP the caller is the agent, so the human has to be reached some other way. With `relay: 'mcp-elicitation'`, the middleware asks the human behind the MCP client, through a form elicitation, instead of returning a token:

```typescript
createApprovalMiddleware({ secret, relay: 'mcp-elicitation' });
```

A call to one gated command (its own tool, `afd-call` or a grouped tool) from a client that declares form elicitation gets an `input_required` result on `/mcp` (MCP 2026-07-28), or a server-sent `elicitation/create` on a 2025-era stdio connection. The form shows the approval summary, the command name and its validated input, and one required `approve` checkbox. The client asks its user and retries, and the command runs once:

- the `requestState` verifies (HMAC-signed with `confirmationKey`, bound to the method and the OAuth client id when there is one; an answer counts for 10 minutes from when it was asked);
- it names this command, validated input and actor (a digest keyed with the approval secret), and its nonce and expiry carry a MAC under the approval secret, so `confirmationKey` alone cannot mint an approval;
- the approval has not expired (`ttlMs`, on the middleware's clock);
- the answer is `accept` with `approve: true`;
- its nonce is unspent (single-use by default; `replay: 'within-ttl'` allows reuse).

No approval token is issued on this path, so the model never sees one. A stale, altered or mismatched state counts as unanswered and the human is asked again. A declined or cancelled form fails the call with `APPROVAL_REQUIRED`, `details.reason: 'declined'` and `retryable: false`. A call that needs both a confirmation and an approval asks for each in turn.

Calls that cannot elicit fail with `APPROVAL_REQUIRED` and no token, as without the relay:

- the client declares no form elicitation;
- a 2025-era HTTP request, or the legacy `/message` lane, which have no back channel.

An `afd-batch` or `afd-pipe` from a client that can elicit is approved up front, as a whole, before any step runs (#459): asking mid-run would rerun the earlier steps on the retry. One form lists every gated step's summary, command and validated input (a pipeline's `$input` references resolved), at most 20 of them, and on acceptance each gated step runs once on its own approval, bound to the whole request as sent and to its command, input and actor: an approval covers that exact batch or pipeline, never another call. Every nonce is spent before the first step runs, so a replayed retry runs nothing. A step whose command has an approval policy runs on the input validated up front, and the retry reads each gated step's approved input back from the `requestState`, so a schema whose default is random or reads the clock (`.default(() => randomUUID())`) runs the input the human was shown (#1414). The step is still validated as sent when it runs, so a schema that checks state an earlier step changed fails it with `VALIDATION_ERROR`. The `requestState` is signed, not encrypted: the client can read the kept input, schema defaults and transforms included, so a gated command's schema must not compute a secret. A decline runs nothing (`reason: 'declined'`). A pipeline whose gated step takes its input from an earlier step (`$prev`, `$first`, `$steps`) cannot be shown to the human first, so it runs nothing and fails with `APPROVAL_REQUIRED`, `details.reason: 'input-not-known'` and the step's index and command: split it there and call that command on its own.

Only the command the tool call routes to can use the relay, once: a command that a handler runs cannot elicit. An accepted approval that has expired or was already used is asked again, and the question says so. `onApprovalRequired` is not called on the relay path, since no token exists.

#### Recording an approval beside the call

A host that keeps its own record of what ran (an intent written before the handler, an audit trail stricter than the journal) needs two things AFD gives it ([`spec/dispatch.md`](https://github.com/lushly-dev/afd/blob/main/spec/dispatch.md#the-dispatch-id), [the approval summary](https://github.com/lushly-dev/afd/blob/main/spec/approvals.md#the-approval-summary)):

- **`context.dispatchId`**, an id the engine makes for each call: 128 random bits as 22 characters of base64url, never taken from the caller. Each batch item, pipeline step and command a handler runs gets its own, whatever trace id they share; a retry inside the chain keeps it. Middleware and the handler read it; a value a caller puts there is replaced, and a middleware that changes it does not change what later links read. It is not enumerable, so it is in no result, journal entry or context digest, and spread copies leave it out.
- **`onApprovalAccepted(summary, dispatchId)`**, called when the approval step admits a held call, before the handler, and waited for. The summary says how the call was admitted (`via`: `token`, `elicitation`, `relay` or `direct`), the command, an `inputDigest` and an `approvalId`, with `issuedAt` and `expiresAt` when the evidence carries them. It holds no token or nonce. A hook that throws or rejects fails the call with `COMMAND_EXECUTION_ERROR` before the handler runs, and the evidence stays spent, so a host that must record the approval first can rely on it.

```typescript
createApprovalMiddleware({
  secret,
  onApprovalRequired: ({ approvalId, approvalToken }) => notifyApprover(approvalId, approvalToken),
  onApprovalAccepted: async (summary, dispatchId) => {
    await audit.write({ dispatchId, approval: summary.approvalId, via: summary.via });
  },
});
```

`approvalId` is the join: `onApprovalRequired`'s request and DirectClient's `onApprovalNeeded` request carry the id the call's summary will have, so the surface that asks the person can keep it beside their answer. It names the approval, not the call: under `replay: 'within-ttl'` every call one token admits has the same `approvalId` and a different `dispatchId`. `inputDigest` is an unkeyed digest of the input, so store it only where you would store the input itself. Over the MCP relay no host code is asked, so only `onApprovalAccepted` sees the id.

#### An approver client

A trusted MCP client that shows a person the held action itself, such as an application shell that mounts this server, can carry the person's decision back (`spec/approvals.md`, "Approval evidence from an approver client"). Name it with `approver`, a predicate over the call's context after `createContext`:

```typescript
createMcpServer({
	name: 'mail',
	version: '1.0.0',
	commands,
	createContext: (_req, { credentials }) => ({ credentials }),
	approver: (context) => context.credentials?.clientId === 'loam-shell',
	middleware: [createApprovalMiddleware({ secret })],
});
```

- **An approver gets the token:** its `APPROVAL_REQUIRED` results carry `details.approvalToken` whatever `includeToken` says, and the relay never answers it with a form.
- **It retries one command on MCP 2026-07-28** with the token in `_meta["dev.afd/approval"]` (`AFD_APPROVAL_META_KEY`) and the same input. On `afd-batch`, `afd-pipe`, a 2025-era request or the HTTP `/rpc`, `/batch` and `/stream` routes the key fails the call with `APPROVAL_REQUIRED` before anything runs.
- **Its tokens bind its principal binding** (the actor and the credentials' issuer, subject and client), so another client, even of the same person, gets `credentials-mismatch`.
- **Anyone else's key is ignored,** and the key in tool arguments (or the HTTP routes' input) is refused with `VALIDATION_ERROR`, from every caller.
- **The approver promises** never to give the token to an agent or a model, and to present it only on a retry a person approved after seeing the action, shown by `approvalDisplay` from `@lushly-dev/afd-core`, which refuses input too large, too deep or hiding characters.

The relay trusts the MCP client application to put the question to a person. The server cannot tell a human's click from client code that accepts on its own, so the relay is off by default. Leave it off where the agent's own code is the MCP client, for example an `McpClient` whose `onElicitation` answers automatically. The relay's `requestState` is signed with the server's `confirmationKey`, a random key per process when it is not set, and its nonces are spent in the middleware's `nonceStore`, in memory per process by default: servers with several instances must share both and set `instances: 'multiple'` ([Several instances](#several-instances)).

`spec/approvals.md` is the cross-language contract.

### Declared Context Fields

Some values belong to a request rather than to one command's input: the project a shell is scoped to, the space a query targets, the calling app, a locale. Declare each one on the server or registry with `contextFields`, and a call carries it on its context under the field's name:

```typescript
const server = createMcpServer({
  name: 'shell',
  version: '1.0.0',
  commands,
  contextFields: [
    { name: 'scope', meta: 'dev.example/scope', schema: z.object({ project: z.string() }), journal: true },
    { name: 'locale', meta: 'dev.example/locale', schema: z.string().max(35) },
  ],
});
await server.execute('project-summary', {}, { scope: { project: 'p-1' } });
// The handler reads context.scope, validated by its schema.
```

- The value is validated before middleware runs. An invalid value, or a missing `required: true` one, fails the call with `VALIDATION_ERROR`, whose `details` name the `field` and its `meta` key. `null` is no value. AFD's own `afd-*` commands do not enforce `required`, so a client can discover the fields first.
- Names AFD already uses (`actor`, `approval`, `auth`, `clock`, `credentials`, `dispatchId`, `interface`, `random`, `session`, `signal`, `source`, `timeout`, `traceId`) are refused, as is a `meta` key without a reverse-DNS prefix or with `dev.afd/` or an MCP-reserved prefix.
- A field is a claim made by the caller: use it to narrow what a handler does (pick a project), never to grant access. Check the caller's access to the claimed scope.
- `journal: true` keeps the value in the journal (below). Only declare it for a field that never holds a secret.
- Over MCP the value comes from `tools/call`'s `params._meta[meta]`, on both eras and over stdio and HTTP; undeclared `_meta` keys are dropped, and a value `createContext` sets for the same name wins. On AFD's HTTP lanes, `/message` reads `params._meta`, `/rpc` reads `params._meta` and `/stream` the `_meta` member of its input (both leave it out of the command input), and `/batch` reads the body's `_meta`.
- A client that cannot set `_meta` can send the same values in the meta-tools' `meta` argument: `afd-call`, `afd-batch`, `afd-pipe`, `afd-discover` and `afd-detail` take `meta: { "dev.afd/context": "billing", "dev.loam/scope": { ... } }`, applied as if sent in `_meta`. Other keys are dropped, and a key sent both ways must agree, or the call fails with `VALIDATION_ERROR`.
- `server/discover` lists the fields under `_meta["dev.afd/context-fields"]` and `afd-help` returns them as `contextFields`, each with its JSON Schema. `tools/list` never varies by a field. `spec/context-fields.md` is the cross-language contract.

### Command Journal and Replay

`createJournalMiddleware(sink, options)` records successful calls by default (validation and lookup rejections never reach middleware) as a `JournalEntry`: command, validated input, actor, trace ID, a context digest, the result and the duration. By default, the journal keeps the actor, interface and trace ID and any declared journal fields. Each entry also holds a tape of the values the handler read from `context.clock` and `context.random`. Those reads are each call's own: where the runtime has `AsyncLocalStorage` (Node 22.3 and later), the journal gives the call, the calls nested in it and the work they start their own view of the two sources, so a concurrent call on the same context object reads the context's own and never lands on this call's tape (#2890); in a browser it sets them on the context for the length of the call, so give each dispatch its own context there, as every engine here does. Set `recordFailures: true` to diagnose failures from the handler or later middleware. Calls rejected by earlier middleware never reach the journal. Keep the default (`false`) when recording successful calls to rebuild state. When a result cannot be copied as JSON (a throwing getter, circular reference or `bigint`), the error goes to `onError`, the live return value is unchanged, and the entry records a `JOURNAL_RESULT_UNSERIALIZABLE` failure instead of dropping the call. A [declared context field](#declared-context-fields) marked `journal: true` is kept in the entry's `context`, or named in `contextOmitted` when its canonical JSON exceeds 4096 bytes or it has none (a cycle, a bigint or a non-finite number), and replay restores it. Commands named `auth-*` are skipped by default; `filter` and `redact` keep other secret inputs or results out (drop `tape` as well when a secret comes from `context.random`). Put it last in the middleware list.

`extraFields(context, result)` may return extra field names synchronously after the call finishes. Select only values trusted server code set and exclude secrets. These fields share the digest and 4096-byte limit per value with declared fields. They add no client inputs. Replay restores only declared names when the target supplies a context field list. A target without a list receives all recorded fields.

`replayJournal(registry, entries)` re-runs the entries in order against a fresh server or registry, feeds each call its recorded clock and random values, and reports every entry as `same`, `different` (with a structural diff) or `error`. For an entry recorded with `JOURNAL_RESULT_UNSERIALIZABLE`, replay still runs the command and adds a note that the original result was not captured: an unserializable replayed result reports `error`, a serializable one reports `different`, and a recorded-answer target returning the entry verbatim reports `same` with the note. Replay against a server with the same middleware: the journal middleware in it lines the tape up with the handler and records nothing during replay. It reports divergence; it does not make other nondeterminism go away. A journal entry does not show that a call was approved: with `recordFailures: true` the journal also keeps calls that never ran, such as an `APPROVAL_REQUIRED` hold, and `replayJournal` executes every entry it is given before comparing, failed ones included. So replay gated commands against a target with the approval middleware, which holds them again, or pass only the entries whose recorded result succeeded (`entries.filter((entry) => entry.result.success)`) to a target that serves those commands with `approval: 'not-required'`. A target without either refuses them with `APPROVAL_UNAVAILABLE`. The format is specified in [`spec/journal.md`](https://github.com/lushly-dev/afd/blob/main/spec/journal.md).

```typescript
import { readFileSync } from 'node:fs';
import { parseJournal } from '@lushly-dev/afd-core';
import { FileJournalSink } from '@lushly-dev/afd-core/journal-file';
import { createJournalMiddleware, createMcpServer, replayJournal } from '@lushly-dev/afd-server';

// Record
const server = createMcpServer({
  name: 'todo',
  version: '1.0.0',
  commands,
  middleware: [createJournalMiddleware(new FileJournalSink('./session.jsonl'), { recordFailures: false })],
});

// Later: replay against a fresh build
const entries = parseJournal(readFileSync('./session.jsonl', 'utf8'));
const report = await replayJournal(createMcpServer({ name: 'todo', version: '2.0.0', commands }), entries);
for (const entry of report.entries.filter((e) => e.status !== 'same')) {
  console.log(entry.seq, entry.command, entry.status, entry.differences ?? entry.error);
}
```

### Custom Middleware

```typescript
import type { CommandMiddleware } from '@lushly-dev/afd-server';

const myMiddleware: CommandMiddleware = async (commandName, input, context, next) => {
  console.log(`Before: ${commandName}`);
  const result = await next();
  console.log(`After: ${commandName}, success: ${result.success}`);
  return result;
};
```

## In-Process Agents: `createDirectRegistry`

For an AI agent in the same process, `DirectClient` from `@lushly-dev/afd-client`
skips the transport. Give it a registry built with `createDirectRegistry`, not
one that calls `command.handler(input)` directly: the registry runs every call
through the same engine as `createMcpServer` (Zod input validation, middleware,
error sanitization, `onCommand`/`onError`), and only lists and runs commands
exposed to the chosen interface.

```typescript
import { createDirectClient } from '@lushly-dev/afd-client';
import { createDirectRegistry, createLoggingMiddleware } from '@lushly-dev/afd-server';

const registry = createDirectRegistry(commands, {
  interface: 'agent',                    // default
  middleware: [createLoggingMiddleware()],
});
const client = createDirectClient(registry);

await client.call('todo-create', { title: { nested: true } });
// → { success: false, error: { code: 'VALIDATION_ERROR', ... } }
```

| Option | Default | Description |
|--------|---------|-------------|
| `interface` | `'agent'` | Interface served: `'agent'`, `'palette'`, `'mcp'` or `'cli'` |
| `middleware` | `[]` | Middleware, as for `createMcpServer` |
| `devMode` | `false` | Include exception messages and stacks in failures |
| `onCommand`, `onError` | — | Hooks, as for `createMcpServer` |
| `contexts` | — | Contexts, as for `createMcpServer`; a call names its own in the `activeContext` option |
| `tools` | — | `createDirectToolSurface()`: `listTools`, the meta-tools, the context tools and, optionally, the bootstrap tools |

A command is exposed to the interface when its `expose` flag for it is `true`.
Flags a command leaves out fall back to `defaultExpose` (`palette` and `agent`
on, `mcp` and `cli` off), so `expose: { mcp: true }` stays available to agents.
Set `expose: { agent: false }` to keep a command away from in-app agents.
Commands that are registered but not exposed are left out of
`listCommands()`/`hasCommand()`, and `execute()` returns `COMMAND_NOT_EXPOSED`
for them. Duplicate command names throw. `listCommands()` returns each exposed
command's summary including `title`, `category`, `mutation`, `destructive`,
`confirmPrompt`, `undoable`, `requires`, `tags`, `examples`, and `inputSchema`
when declared.

## Validation Utilities

```typescript
import { validateInput, validateOrThrow, isValid, patterns } from '@lushly-dev/afd-server';

// Validate and get result
const result = validateInput(schema, data);
if (!result.success) {
  console.log(result.errors);
}

// Validate or throw
try {
  const data = validateOrThrow(schema, input);
} catch (e) {
  if (e instanceof ValidationException) {
    console.log(e.errors);
  }
}

// Check validity
if (isValid(schema, data)) {
  // data is typed
}

// Common patterns
const schema = z.object({
  id: patterns.uuid,
  email: patterns.email,
  count: patterns.positiveInt,
  ...patterns.pagination,
});
```

## API Reference

### defineCommand(options)

Create a command definition with Zod schema.

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `name` | string | Yes | Unique command name (e.g., `user-create`) |
| `description` | string | Yes | Human-readable description |
| `input` | ZodType | Yes | Zod schema for input validation; advertised in Zod input mode (defaulted fields optional, transforms allowed) |
| `handler` | function | Yes | Command implementation |
| `category` | string | No | Category for grouping |
| `mutation` | boolean | No | Whether command has side effects |
| `version` | string | No | Command version |
| `tags` | string[] | No | Additional tags |
| `output` | ZodType | No | Output schema — declares response `data` shape for agent introspection |
| `contexts` | string[] | No | Restrict command to specific contexts (omit for universal) |
| `requires` | string[] | No | Commands that should be called before this one (metadata only) |
| `errors` | string[] | No | Possible error codes |
| `expose` | ExposeOptions | No | Surfaces the command is exposed to; `{ mcp: true }` is required for MCP tools |
| `examples` | `{ title, input }[]` | No | Example inputs, validated against `input` at define time |
| `approval` | `'required'` \| `'not-required'` \| `(input, context) => …` | No | Whether a call needs human approval before the handler runs (default `'not-required'`); enforced by [`createApprovalMiddleware`](#approvals), and refused with `APPROVAL_UNAVAILABLE` when no approval middleware admits the call |
| `confirmationMode` | `'host-verified'` | No | Requires a person's out-of-band confirmation through `createMcpServer({ humanRelay })`; never accepts `confirm`, form elicitation or form-mode approval relay; beside `task: 'optional' \| 'required'` the task asks through `input_required` (tasks 1.1), and is refused when the server does not ask a person in a task |
| `toolMeta` | `Record<string, unknown>` | No | Extra `_meta` entries on the command's tool, grouped action entry and `afd-detail`: prefixed keys with two or more labels, or `ui`; the server refuses others (see [Resources, Skills and Tool `_meta`](#resources-skills-and-tool-_meta)) |
| `advertisedInputSchema` | JSON Schema object | No | The input schema shown on every surface in place of the one generated from `input`, which still validates |

### createMcpServer(options)

Create an MCP server from commands.

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `name` | string | Yes | Server name |
| `version` | string | Yes | Server version |
| `commands` | array | Yes | Command definitions |
| `transport` | `'stdio' \| 'http' \| 'auto'` | No | Transport protocol (default: `'auto'`, which picks stdio whenever stdin is not a TTY) |
| `port` | number | No | Port for HTTP transport (default: 3100) |
| `host` | string | No | Host for HTTP transport (default: localhost) |
| `toolStrategy` | `'individual' \| 'grouped' \| 'lazy' \| 'hybrid'` | No | How commands appear as MCP tools (default: `'individual'`) |
| `firstClassTools` | `string[]` | With `'hybrid'` | The commands a hybrid server lists as their own tools, in list order (1 to 8; refused with any other strategy) |
| `groupByFn` | `(command) => string \| undefined` | No | Group name for the grouped strategy (default: `category`, else the first name segment) |
| `contexts` | `{ name, description }[]` | No | Context scopes for dynamic tool filtering |
| `bootstrap` | boolean | No | Register the `afd-help`, `afd-docs` and `afd-schema` MCP tools (default: `false`) |
| `devMode` | boolean | No | Exception details in error responses; changes no Origin or CORS check (default: false) |
| `cors` | boolean | No | Send CORS headers for accepted origins (default: false) |
| `allowedOrigins` | string[] | No | Additional exact browser origins, such as `http://localhost:5173` (refused otherwise, in `devMode` too) |
| `allowedHosts` | string[] | No | Accepted HTTP hostnames, without ports |
| `maxBodyBytes` | number | No | Maximum JSON body bytes (default: 1048576) |
| `createContext` | `(req, { credentials? }) => object \| Promise<object>` | No | Per-request values merged into the `CommandContext` of every remotely executed HTTP command; with `auth`, it is given the verified credentials |
| `auth` | `McpAuthOptions` | No | [MCP authorization](#mcp-authorization): every HTTP route needs a verified bearer token, and `scopes`, `requiredScopes`, a `resolver` and `filterToolsByScope` decide each call |
| `maxSseConnections` | number | No | Concurrent `/sse` connections before HTTP 503 (default: 100) |
| `maxSessions` | number | No | Live HTTP sessions when `contexts` are set; at the cap the owner's own least recently used session is evicted, or `initialize` gets 503 (default: 1000) |
| `maxSessionsPerOwner` | number | No | With `auth`, live HTTP sessions one issuer and subject may hold across its clients; at it, its own least recently used session is evicted (default: 100, never above `maxSessions`; checked but without effect when there are no `contexts`; throws without `auth`) |
| `sessionIdleTimeoutMs` | number | No | Idle time before an HTTP session expires (default: 1800000, 30 minutes) |
| `clock` | `Clock` | No | `context.clock` for every command, and the clock for HTTP session expiry (default: `systemClock`) |
| `random` | `RandomSource` | No | `context.random` for every command (default: `systemRandom`) |
| `actor` | `Actor` | No | `context.actor` for commands called over MCP when the context has none (default: `{ kind: 'agent' }`) |
| `instructions` | string | No | Agent guidance returned by MCP `server/discover` (default: a description of the tool strategy, meta-tools and contexts) |
| `toolsListTtlMs` | number | No | `ttlMs` freshness hint on MCP 2026-07-28 `tools/list` and `server/discover` results (default: 300000, or 0 when `contexts` are set); also the `ttlMs` of resource and skill results, which `contexts` never lower |
| `resources` | `ResourceProvider \| ResourceEntry[]` | No | MCP resources served on `/mcp` and stdio; declares the `resources` capability |
| `skills` | `SkillCatalog` | No | Agent Skills served through `skills/list`, `skills/get` and as `skill://` resources; declares `io.modelcontextprotocol/skills` |
| `confirmations` | `'off' \| 'enforce' \| 'require-human'` | No | Enforce `confirmPrompt` on the MCP and HTTP surfaces (default: `'off'`) |
| `humanRelay` | `HumanRelay` | No | Host-owned out-of-band confirmation relay (`begin`, `resume`, optional `approvedContext` and `pendingList`) for commands with `confirmationMode: 'host-verified'` |
| `confirmationKey` | `string \| Uint8Array` | No | Key (32 bytes or more) that signs elicitation `requestState` (default: a random key per process) |
| `instances` | `'single' \| 'multiple'` | No | `'multiple'` refuses per-process defaults in use; left out, HTTP logs one warning when it relies on one ([Several instances](#several-instances)) |
| `middleware` | array | No | Middleware functions |
| `onCommand` | function | No | Command execution callback |
| `onError` | function | No | Error callback |

### defaultMiddleware(options?)

Returns a pre-configured `CommandMiddleware[]` with trace ID generation, logging, and timing.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `logging` | `LoggingOptions \| false` | enabled | Structured logging config, or `false` to disable |
| `timing` | `TimingOptions \| false` | enabled (1000ms) | Slow-command warning config, or `false` to disable |
| `traceId` | `TraceIdOptions \| false` | enabled (32-hex) | Trace ID auto-generation config, or `false` to disable |

### Server Methods

| Method | Description |
|--------|-------------|
| `start()` | Start the server |
| `stop()` | Stop the server |
| `getUrl()` | Get server URL (`"stdio://"` for stdio transport) |
| `getTransport()` | Get the resolved transport mode (`"stdio"` or `"http"`) |
| `getCommands()` | Get registered commands |
| `execute(name, input, context)` | Execute command directly |

## HTTP Endpoints

The server exposes these endpoints:

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/mcp` | POST | MCP Streamable HTTP endpoint: MCP 2026-07-28 statelessly, and 2025 clients that send `initialize` |
| `/sse` | GET | Deprecated 2024-11-05 HTTP+SSE transport for older clients |
| `/message` | POST | Deprecated: JSON-RPC message endpoint of the `/sse` transport |
| `/rpc` | POST | Simple JSON-RPC for browser clients |
| `/health` | GET | Health check |
| `/batch` | POST | Batch command execution |
| `/stream/:name` | POST | SSE chunks with command input in the JSON body |
| `/stream/:name?input=...` | GET | Legacy streaming with JSON input in the query; refused (HTTP 405) for `mutation: true` commands; input over `maxBodyBytes` is refused (HTTP 413) |

### MCP endpoint (`/mcp`)

`/mcp` is the MCP endpoint for MCP clients and agents. It is served by the official MCP TypeScript SDK (`@modelcontextprotocol/server`), behind the same Host, Origin, CORS and `maxBodyBytes` checks as every other route.

- **MCP 2026-07-28 requests** carry their protocol version and client capabilities in `_meta` and the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers. Each request is served on its own, with no session: any instance behind a load balancer can answer it. `server/discover` returns the supported versions, capabilities, `instructions` and server identity. `tools/list` and `server/discover` results carry `ttlMs` (see `toolsListTtlMs`) and `cacheScope: "public"`.
- **2025 clients** that open with `initialize` are served on the same path, statelessly: no `Mcp-Session-Id` is issued, and `GET` and `DELETE` answer 405.
- **Protocol errors** follow the specification: header/body mismatch or a missing header is 400 with `-32020`, an unsupported protocol version is 400 with `-32022` and the supported list, a request missing required `_meta` is 400 with `-32602`, and an unknown method is 404 with `-32601`. These are answered on the wire and not reported to `onError`.
- **Tool results** are unchanged: the `CommandResult` JSON in `content[0].text`, with `isError` set on failure. Unknown and private commands are `COMMAND_NOT_FOUND` tool results.
- `createContext(req)` runs for every `tools/call`, and a handler error is reported to `onError` and answered as a redacted JSON-RPC internal error (details only in `devMode`).

The `/sse` and `/message` routes below are the deprecated 2024-11-05 transport. AFD 3.x still serves both for older clients. Use Streamable HTTP at `/mcp` for new integrations.

### JSON-RPC Behavior (`/message` and `/rpc`)

- A message with `"jsonrpc": "2.0"` and no `id` is a notification. It is answered with HTTP 202 and an empty body. On `/message` it is not executed (MCP notifications need no work here, and a request method sent without an `id` could not return its result). On `/rpc` the command runs, but its result is not sent. The simple `/rpc` format without a `jsonrpc` member is always answered, with `id: null` if omitted.
- Protocol errors are JSON-RPC error objects, with recovery guidance in `error.data.suggestion`:

| Code | Meaning | HTTP status |
|------|---------|-------------|
| `-32700` | Body is not valid JSON | 400 |
| `-32600` | Not a valid request object (including batch arrays, which are not supported) | 400 |
| `-32601` | Unknown MCP method | 200 |
| `-32602` | Invalid `tools/call` params | 200 |
| `-32603` | Internal error (for example a throwing `createContext`); details only in `devMode` | 200 |
| `-32000` | Transport rejection: Host, Origin, Content-Type or body size | 400, 403, 413 or 415 |
| `-32001` | Unknown or expired `Mcp-Session-Id` | 404 |
| `-32000` with `data.code: "SESSION_LIMIT_REACHED"` | `initialize` refused: the session store is full and the caller holds no session; retry after `Retry-After` (also `data.retryAfter`, in seconds) | 503 |

Command failures are not protocol errors: they stay AFD `CommandResult` failures inside `result`. `/batch` and `/stream` are not JSON-RPC and answer errors with `{ success: false, error: { code, message, suggestion } }`.

### Streaming (`/stream`)

`/stream/:name` answers with Server-Sent Events, one `event: chunk` per `StreamChunk`. It is not incremental streaming: the command's handler runs to completion first, and the chunks are produced from its final result afterwards. An array result becomes one `data` chunk per item, any other result a single `data` chunk, followed by a `complete` chunk; a failure becomes one `error` chunk. No `progress` chunks are emitted, and the time to the first chunk is the handler's full run time. Handlers return a single `CommandResult`; returning an async iterable is not supported, and the `StreamableCommand` marker from core is metadata only. If the client disconnects, the command's `context.signal` aborts.

Batch (`/batch`, `afd-batch`) and stream execution use the core `executeBatch()` and `executeStream()` executors with the server's command execution as the callback, so they behave like the core registry and DirectClient. Node servers (`createMcpServer` and `createMcpHandler`) support opt-in `options.atomic: true` by default across the execution engine, `afd-batch`, and `POST /batch`, advertising the `atomic-batch` (`1.0`) contract profile and `options.properties.atomic` on `afd-batch` ([`spec/atomic-batch.md`](../../spec/atomic-batch.md)). In-process `@lushly-dev/afd-server/direct` registries do not support atomic batches: they omit `atomic` from `afd-batch`'s schema and refuse `options.atomic: true` with `INVALID_BATCH_REQUEST` before any entry runs. Opt-in `options.atomic: true` validates every entry up front, runs sequentially, and executes reverse-order `undoCommand` rollbacks as ordinary calls (never bypassing approval, confirmation, scope, exposure, `allow`, or context checks); older hosts that lack the signal may ignore unknown options, so clients must check host support before sending `atomic: true`.

### Sessions (`Mcp-Session-Id`)

Sessions exist only on the deprecated `/message` lane; `/mcp` never issues one. When `contexts` are configured, `initialize` on `/message` returns an `Mcp-Session-Id` response header. Repeat it on later `/message`, `/rpc`, `/batch` and `/stream` requests to use that session's context stack. Requests without the header are stateless. An unknown or expired session ID is answered with HTTP 404; start a new session with `initialize`. `@lushly-dev/afd-client` does this automatically. Without `contexts`, no session is issued and the header is ignored.

A session belongs to the owner that created it. Only that owner can use it, and only its subject can displace it:

- **Owner.** With `auth`, the owner is the verified credentials' issuer, subject and client. Another principal presenting the session's ID is answered as for an unknown session. Without `auth` the transport carries no identity, so every caller is one owner and the unguessable session ID (a random UUID) is the only binding: anyone holding it can use the session.
- **Ending a session.** There is no explicit close (`DELETE` is not served). A session ends when it is idle for `sessionIdleTimeoutMs`, when an `initialize` of the same subject (issuer and subject, any client) displaces it at the quota or the cap, or when the server stops.
- **The quota.** With `auth`, one issuer and subject holds at most `maxSessionsPerOwner` live sessions (default 100, never more than `maxSessions`), counted across all its client IDs. At the quota, its `initialize` evicts its own least recently used session, so one subject cannot fill the store. Up to `maxSessions / maxSessionsPerOwner` distinct subjects (10 with the defaults) can still fill it between them; a new subject is then refused until sessions expire, so size the two for the subjects you expect. Without `contexts` no session is issued and the quota has no effect.
- **The cap.** At `maxSessions` live sessions, `initialize` evicts the least recently used session of the same subject. Only when the store is full and the subject holds no session is it refused: HTTP 503 with a `Retry-After` header, and a JSON-RPC error `-32000` carrying the request's `id` and `data: { code: "SESSION_LIMIT_REACHED", suggestion, retryAfter }`, whose suggestion is to retry after that delay or reuse a session. (`-32002` is not used: MCP reserves it as the deprecated `SERVER_NOT_INITIALIZED`.) `@lushly-dev/afd-client`'s `connect()` and calls report it as the retryable `SESSION_LIMIT_REACHED`. Another subject's session is never evicted. Without `auth`, every caller is one owner whose quota is `maxSessions`, so the least recently used session overall is evicted, as before.

### SSE Connections

`/sse` accepts at most `maxSseConnections` concurrent connections (default: 100); more receive HTTP 503 with `Retry-After`. Open connections get a `: ping` comment every 25 seconds so proxies keep them open and dead peers are detected. Closed connections are removed immediately, and `dispose()`/`stop()` closes the rest.

### Browser-Friendly `/rpc` Endpoint

The `/rpc` endpoint provides a simple JSON-RPC interface for browser clients:

```typescript
// Request format
{
  method: "command-name",  // The command to execute
  params: { ... },         // Input parameters
  id: 1                    // Optional request ID
}

// Response format
{
  jsonrpc: "2.0",
  id: 1,
  result: CommandResult    // The AFD CommandResult
}
```

### Browser Example (Vanilla JavaScript)

```javascript
async function callCommand(method, params) {
  const response = await fetch('http://localhost:3100/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params, id: Date.now() }),
  });

  const { result, error } = await response.json();
  if (error) throw new Error(error.message);
  return result;
}

// Usage
const result = await callCommand('demo-greet', { name: 'World' });
console.log(result.data.greeting); // "Hello, World!"
```

### CORS Configuration

HTTP requests validate Host and browser Origin before dispatch. The default Host allowlist contains the configured host and loopback names. Same-origin browser requests are accepted, and so are requests without an Origin (such as CLI clients) unless their Fetch Metadata says otherwise: one without an Origin whose `Sec-Fetch-Site` is `cross-site` or `same-site` gets 403. Cross-site browser requests are rejected unless their exact Origin is listed in `allowedOrigins`. Each `allowedOrigins` entry must be a serialized http(s) origin, `scheme://host[:port]` with no path or trailing slash; `*`, `null` or anything else throws when the server is built. `cors: true` (off by default) adds response headers for accepted origins, echoing the request's origin and never `*`; it does not disable request validation. `devMode` changes neither: it only adds exception details to errors, so a page a developer visits cannot reach a dev server. To call a local server from a browser app on another port, list that origin, for example `allowedOrigins: ['http://localhost:5173']`, with `cors: true`.

All POST endpoints require `Content-Type: application/json`. Request bodies, and the `input` query parameter of `GET /stream`, are limited to 1 MiB (UTF-8 bytes) by default; set `maxBodyBytes` to change the limit. Larger input is refused with HTTP 413 whatever header size limit the host sets. Configure `allowedHosts` and `allowedOrigins` explicitly when embedding behind a proxy. Forwarded headers are not trusted automatically.

POST streaming is preferred because input stays out of URLs. Legacy GET streaming remains supported and applies the same browser-origin policy.

Configure a browser UI explicitly:

```typescript
const server = createMcpServer({
  name: 'my-server',
  version: '1.0.0',
  commands: [greet],
  transport: 'http',
  port: 3100,
  cors: true,
  allowedOrigins: ['https://app.example.com'],
  allowedHosts: ['localhost', 'api.example.com'],
  maxBodyBytes: 1024 * 1024,
});
```

## Tool Strategies

`toolStrategy` controls how MCP-exposed commands appear in `tools/list`. Every strategy lists the five meta-tools first, in this order: `afd-discover`, `afd-detail`, `afd-call`, `afd-batch`, `afd-pipe` ([`spec/tool-strategies.md`](https://github.com/lushly-dev/afd/blob/main/spec/tool-strategies.md#tool-lists), #533). Then:

| Strategy | Tools listed after the meta-tools |
|----------|--------------|
| `individual` (default) | One tool per command, with its full input schema and `_meta` |
| `grouped` | One tool per group. A group is the command's `category`, else the first name segment (`todo-create` → `todo`), or `groupByFn(command)` |
| `lazy` | The context tools when `contexts` are set, and nothing else |
| `hybrid` | The context tools when `contexts` are set, then the commands in `firstClassTools` (at most 8) as individual tools. See [Hybrid Strategy](#hybrid-strategy-hot-path-plus-discovery) |

Choosing one:

- **`individual`, the default.** Clients with tool search (Claude Code among them) list the tools as deferred names and load only the schemas a task needs. In #2632's measurement it used 19–46% less session input than `grouped` on multi-task sessions, with no meta-tool fallback ([measurements](https://github.com/lushly-dev/afd/blob/main/docs/features/complete/mcp-client-features/tool-strategy-default-measurements.md)).
- **`grouped`, opt in with `toolStrategy: 'grouped'`.** The default before #2632. A group name (`todo` with `{ action, params }`) still runs under every strategy when no command has that name, so clients written for the grouped list keep working. Under tool search a lookup pulls a whole group's schemas, and a group over the `params.anyOf` budget hides its actions' schemas, so choose it only when a client wants few tools and reads `_meta.actions`.
- **`lazy`, for clients without tool search or very large catalogs.** It lists only the meta-tools, so its start cost stays the same whatever the catalog's size.

A grouped tool takes `{ action, params }`, where `action` is the command name without its group segment (`todo-create-batch` → `create-batch`). So that agents need not guess `params`, each grouped tool carries every action's schema and metadata in `_meta.actions`:

```json
{
  "name": "todo",
  "inputSchema": {
    "type": "object",
    "properties": {
      "action": { "type": "string", "enum": ["create", "list"] },
      "params": { "type": "object", "anyOf": [{ "title": "create", "...": "todo-create input schema" }] }
    },
    "required": ["action"]
  },
  "_meta": {
    "actions": [
      {
        "action": "create",
        "command": "todo-create",
        "description": "Create a todo",
        "inputSchema": { "type": "object", "properties": { "title": { "type": "string" } }, "required": ["title"] },
        "requires": ["auth-sign-in"],
        "mutation": true,
        "examples": [{ "title": "Basic", "input": { "title": "Buy milk" } }],
        "outputSchema": { "type": "object" }
      }
    ]
  }
}
```

When a group's per-action schemas are small (at most 8,192 characters of JSON, and no `$ref`), they are also inlined as `params.anyOf` branches titled with the action. They sit under `params` because some MCP hosts reject `oneOf`/`anyOf`/`allOf` at the top level of a tool schema, and they use `anyOf` because actions often share a params shape. For larger groups, read `_meta.actions` or call `afd-detail` with the command name.

## Lazy Strategy

For servers with many commands, the `lazy` strategy lists the 5 meta-tools (and the context tools) instead of the commands:

```typescript
const server = createMcpServer({
  name: 'my-server',
  version: '1.0.0',
  commands: allCommands,
  toolStrategy: 'lazy',
});
```

Agents discover commands at runtime: `afd-discover` (filter/list) → `afd-detail` (get schemas) → `afd-call` (execute).

| Meta-Tool | Description |
|-----------|-------------|
| `afd-discover` | List commands by category, tag, or search (paginated, max 200) |
| `afd-detail` | Get full schema for 1–10 commands by name |
| `afd-call` | Universal dispatcher — available in all strategies |
| `afd-batch` | Execute multiple commands in one call |
| `afd-pipe` | Pipeline execution with step references |

The meta-tools are routable in every strategy. Their arguments are validated against the schemas they advertise: invalid `afd-call`, `afd-discover` and `afd-detail` arguments return a `VALIDATION_ERROR` result (with `details.errors`), and invalid `afd-batch`/`afd-pipe` envelopes return `INVALID_BATCH_REQUEST`/`INVALID_PIPELINE_REQUEST`. A `null` argument to `afd-call`, `afd-discover` or `afd-detail` counts as omitted.

Output is kept small so lazy discovery stays cheap:

- Tool results are compact JSON (no indentation).
- An unknown command name, whether called directly, through `afd-call`, `/rpc`, a batch entry or a pipeline step, returns `COMMAND_NOT_FOUND`. Its suggestion names at most three close matches callable in the active context and points to `afd-discover`, for example `Did you mean 'todo-create'? Other close matches: 'todo-update'. Use afd-discover to list all commands.` It never lists every command.
- `afd-detail` entries for unknown names echo the requested name cut to 128 characters plus `…`. Found commands keep their exact name.

## Hybrid Strategy (Hot Path Plus Discovery)

The `hybrid` strategy lists a few commands as their own tools beside the lazy meta-tools. The list stays fixed as the command set grows, commands outside the set change without the client reloading tools, and `afd-call`, `afd-batch` and `afd-pipe` still reach every command ([`spec/tool-strategies.md`](https://github.com/lushly-dev/afd/blob/main/spec/tool-strategies.md#hybrid)).

```typescript
const server = createMcpServer({
  name: 'my-server',
  version: '1.0.0',
  commands: allCommands,
  toolStrategy: 'hybrid',
  firstClassTools: ['knowledge-search', 'knowledge-open', 'memory-remember'], // at most 8, in list order
});
```

`tools/list` is `afd-discover`, `afd-detail`, `afd-call`, `afd-batch`, `afd-pipe`; then `afd-context-list`, `afd-context-enter` and `afd-context-exit` when `contexts` are configured; then the first-class tools in the order given. Each first-class tool is the tool the `individual` strategy would list for that command (`inputSchema` with `confirm`, `annotations`, `outputSchema`, `_meta`).

- **Construction checks.** `createMcpServer` and `createMcpHandler` throw, naming the entry, when an entry is not a registered command, is not `expose.mcp`, is a meta-tool or context tool name, repeats, or is beyond the cap of 8; and when `firstClassTools` is given with another strategy, or `hybrid` has none or an empty list. A bootstrap tool (`afd-help`) may be first-class with `bootstrap: true`.
- **Contexts.** The list never varies by the active context, so `toolsListTtlMs` keeps its 300,000 default even with `contexts`. A first-class command outside its `contexts` stays listed and answers `COMMAND_NOT_IN_CONTEXT`; `afd validate --surface` warns about it.
- **Calls.** A first-class tool behaves as under `individual` (confirmations, approvals, errors); an exposed command that is not first-class runs by name or through the meta-tools.
- **Fixed while running.** `tools/list` never changes and `listChanged` is `false`; changing the set is a restart.
- **Reporting.** `afd-help` reports `toolStrategy` on every strategy and, on a hybrid server, `firstClassTools` and `firstClass: true` on those commands.

## Resources, Skills and Tool `_meta`

A server can serve more than tools: MCP **resources**, **Agent Skills** over the Skills extension (SEP-2640), extra `_meta` on a command's tool, and a command's input schema shown apart from the one that validates. Everything is opt-in; a server that uses none of it is unchanged. The rules are in [`spec/mcp-resources.md`](https://github.com/lushly-dev/afd/blob/main/spec/mcp-resources.md). It is served on `/mcp` and on stdio, in both MCP eras, not on the deprecated `/sse` and `/message` lane.

### Resources

```typescript
import { createMcpServer, MCP_APP_MIME_TYPE } from '@lushly-dev/afd-server';

const server = createMcpServer({
  name: 'notes',
  version: '1.0.0',
  commands,
  resources: {
    // Called on every list, so entries may change while the server runs.
    list: () => [
      { uri: 'ui://notes/list.html', name: 'Notes view', mimeType: MCP_APP_MIME_TYPE, content: viewHtml },
      { uri: 'file:///notes/readme.txt', name: 'Readme', mimeType: 'text/plain' },
    ],
    // Reads every entry that has no `content`; return `undefined` for an unknown URI.
    read: (uri) =>
      uri === 'file:///notes/readme.txt' ? { content: 'Hello\n' } : readNoteImage(uri),
    // Optional: the form of other URIs `read` answers, which a client asks for by id.
    templates: [{ uriTemplate: 'notes://image/{id}', name: 'Note image', mimeType: 'image/png' }],
  },
});
```

`resources` takes a provider (`list(caller?)`, optional `read(uri, caller?)`) or an array of static entries. The server then declares the `resources` capability (never `subscribe` or `listChanged`) and answers `resources/list`, `resources/read` and `resources/templates/list`.

- **Entries** need a `uri` (absolute, unique, no whitespace, not `skill://`) and a non-empty `name`; a `ui://` entry needs `MCP_APP_MIME_TYPE`. `_meta` follows the key rule below, without `ui`. A bad entry throws when the server is built, naming it; a provider that breaks a rule later is answered `-32603`.
- **`content`** (a string or `Uint8Array`) is served by the server, which fills `size` and sets `_meta["dev.afd/digest"]` (`sha256:<hex>`). Bytes that are valid UTF-8 are sent as `text`, others as `blob`.
- **An MCP Apps view** reads back with its own `_meta.ui` (`csp`, `permissions`, `domain`, `prefersBorder`): return `{ content, mimeType, _meta: { ui: { prefersBorder: true } } }` from `read`.
- **Templates** (`templates`, optional) need a `uriTemplate` (RFC 6570, starting with a literal scheme, unique) and a non-empty `name`, and follow the entries' rules for `skill://`, `ui://` and `_meta`. They are read and checked once, when the server is built, and every caller sees the same ones. A template only tells a client which URIs to ask for: `read` still decides each one.
- **Per-caller filtering and caching.** No cursor (a `cursor` is `-32602`), and lists never vary by connection, session or context. Under MCP authorization (`auth`), `list(caller)` and `read(uri, caller)` receive a frozen `ResourceCaller` carrying verified `credentials` (on HTTP; `undefined` on unauthenticated servers and over stdio) so a provider may filter listings and return `undefined` for unreadable URIs (answering `-32602`, identical to an absent URI). A modern-era result carries `ttlMs` (the `toolsListTtlMs` option, 300,000 by default, not lowered by `contexts`) and `cacheScope: "private"` on `resources/list` and provider-backed `resources/read` whenever a `ResourceProvider` is attached on an authorized server or a request carries verified credentials; static `SkillCatalog` reads, `resources/templates/list`, `skills/*`, and unauthenticated or skills-only servers carry `cacheScope: "public"`.
- **An unknown URI** is `-32602`, `Resource not found`, with `data: { uri }`, on both eras. A read runs no command, middleware, confirmation or journal entry, and `createContext` does not run for it.

### Skills

```typescript
import { createMcpServer, SkillCatalog, skillFromDirectory } from '@lushly-dev/afd-server';

const skills = new SkillCatalog(
  [
    await skillFromDirectory('acme/lint-rules', './skills/lint-rules'),
    { path: 'hello-greeting', files: { 'SKILL.md': skillMarkdown, 'references/STYLE.md': '# Style\n' } },
  ],
  { directoryRead: false }
);
createMcpServer({ name: 'notes', version: '1.0.0', commands, skills });
```

A `SkillCatalog` is fixed when it is built: it reads each skill's bytes once, checks them and computes the digests. The constructor throws, naming the skill and the rule, when:

- a skill has no `SKILL.md`, or its frontmatter is not one YAML mapping (read with the YAML 1.2 core schema, so `2026-11-01` stays a string; no tags, anchors, aliases, repeated keys or more than 64 levels);
- `name` is not 1 to 64 characters of `a-z`, `0-9` and `-` (no leading, trailing or doubled `-`), does not equal the path's last segment, or is used by another skill; `description` is empty or over 1,024 characters;
- a file path is not relative and `/`-separated, or a skill has more than 512 files or 16 MiB.

The server declares the `io.modelcontextprotocol/skills` extension (and `resources`), answers `skills/list` and `skills/get`, and serves every skill file as a `skill://<path>/<file>` resource after the provider's entries, each with `size`, a MIME type by suffix and its `dev.afd/digest`. `directoryRead: true` also serves `resources/directory/read` for every skill directory and declares `directoryRead`. `skillFromDirectory` refuses a symbolic link that leaves the directory. Skills are untrusted content: the server serves bytes and never acts on them.

### Tool `_meta`

```typescript
const notesList = defineCommand({
  name: 'notes-list',
  description: 'List notes',
  input: z.object({}),
  toolMeta: {
    ui: { resourceUri: 'ui://notes/list.html' }, // MCP Apps: the view of this tool
    'dev.umbel/origin': { plugin: 'notes' },
  },
  handler: async () => success({ notes: [] }),
});
```

`toolMeta` entries are emitted in the tool's `_meta` (individual strategy and hybrid first-class tools), in the command's entry of a grouped tool's `_meta.actions`, and by `afd-detail` as `toolMeta`; never on meta-tools. A key is allowed when it is a reverse-DNS prefixed key with two or more labels outside `dev.afd/` and the prefixes MCP reserves (`dev.umbel/origin`), or exactly `ui` (an object; a `resourceUri` must begin `ui://`). The server refuses any other key when it registers the command (`createMcpServer`, `createMcpHandler`), naming the command and the key, so an entry never replaces one the server sets. `defineCommand` and the in-process registry do not check, to keep `/direct` small.

### Advertised schema

`advertisedInputSchema` is the input schema every surface shows (tool `inputSchema`, grouped entries, `afd-detail`, `afd-schema`, `afd-docs`); `input` still validates every call. It must be a JSON object whose `type` is `"object"`, and nothing else in it is checked. Use it to re-serve a wrapped tool whose schema uses keywords the generated one cannot express. Keeping `input` no wider than the advertised schema is your job.

## Bootstrap Tools

Set `bootstrap: true` to register three onboarding tools, exposed over MCP like any other command:

```typescript
const server = createMcpServer({
  name: 'my-server',
  version: '1.0.0',
  commands: allCommands,
  bootstrap: true,
});
```

| Tool | Input | Returns |
|------|-------|---------|
| `afd-help` | `{ filter?, format?: 'brief' \| 'full' }` | Commands with `requires`, grouped by category (`full` adds tags, mutation and examples) |
| `afd-docs` | `{ command? }` | Markdown documentation with a parameter table per command |
| `afd-schema` | `{ format?: 'json' \| 'typescript' }` | Input JSON Schemas; `typescript` adds a module declaring one `<Command>Input` type per command |

They describe what a remote agent can see: MCP-exposed commands in the active context, including the built-in context and bootstrap commands. `server.execute('afd-help', {})` works in-process too. `getBootstrapCommands(getCommands)` returns the same tools (as `ZodCommandDefinition`s with `expose: { mcp: true }`) for custom setups; prefer the option with `createMcpServer`.

## Reserved and Duplicate Names

Server creation throws when two commands share a name, or when a command uses a name the server handles itself: `afd-call`, `afd-batch`, `afd-pipe`, `afd-discover` and `afd-detail` always; `afd-help`, `afd-docs` and `afd-schema` with `bootstrap: true`; `afd-context-list`, `afd-context-enter` and `afd-context-exit` when `contexts` is set.

## Context Management

Dynamic context scoping filters which commands are visible:

```typescript
const server = createMcpServer({
  name: 'my-server',
  version: '1.0.0',
  commands: allCommands,
  contexts: [
    { name: 'editing', description: 'Document editing tools' },
    { name: 'reviewing', description: 'Review and approval tools' },
  ],
});
```

When contexts are configured, the server registers three additional bootstrap commands:

- **`afd-context-list`** — Lists all contexts and the active context
- **`afd-context-enter`** — Pushes a context onto the stack (filters visible tools)
- **`afd-context-exit`** — Pops the current context (restores previous)

Commands without `contexts` are always visible. Context commands themselves are always visible.

Context state is per client:

- **stdio** opened with `initialize` serves one client, so it keeps one stack.
- **MCP 2026-07-28** (`/mcp`, and stdio connections opened with `server/discover`) is stateless: the active context is request input. Send `_meta["dev.afd/context"]` with a context name on `tools/list` and `tools/call` to work in that context; an unknown name is a `-32602` error. `afd-context-enter` and `afd-context-exit` validate the name but store nothing, and return `persisted: false` with a reasoning that says to use `_meta`. Because MCP clients cache `tools/list` without its `_meta`, `toolsListTtlMs` defaults to 0 when contexts are configured. Contexts are not a security boundary: use `createContext` and middleware to restrict commands by caller.
- **2025 clients on `/mcp`** have no session, so they see no active context and `afd-context-enter` returns `SESSION_REQUIRED`, as on `/message` without a session.
- **HTTP `/message`** keeps one stack per session. `initialize` returns an `Mcp-Session-Id` header, and requests that repeat it share that session's stack; one client entering a context never changes another client's `tools/list` or execution. Requests without the header see no active context, and `afd-context-enter`/`afd-context-exit` return `SESSION_REQUIRED` for them. Sessions expire after `sessionIdleTimeoutMs` of inactivity, and at most `maxSessions` are kept.
- **HTTP `/rpc`, `/batch` and `/stream`** use the stack of the session named by `Mcp-Session-Id`, which wins over `_meta`. A request without the header takes `_meta["dev.afd/context"]` (in `/rpc`'s `params._meta`, the `/batch` body's `_meta` or `/stream`'s input `_meta`) for that request only; an unknown name fails with `CONTEXT_NOT_FOUND`, and `afd-context-enter` and `afd-context-exit` still return `SESSION_REQUIRED`.
- A stack holds at most 16 contexts (`CONTEXT_DEPTH_EXCEEDED` beyond that), and re-entering the active context is a no-op.
- In-process `server.execute()` ignores contexts. `createDirectRegistry({ contexts })` scopes each call to its `activeContext` option instead (see the `/direct` entry above).

## Request Context

`createContext(req)` derives per-request values from the HTTP request, such as the authenticated user or the remote address. Its result is merged into the `CommandContext` of every command the request runs: `tools/call`, `afd-call`, `afd-batch` items, `afd-pipe` steps, `/rpc`, `/batch` and `/stream`. Middleware and handlers read the values from `context`:

```typescript
const server = createMcpServer({
  name: 'my-server',
  version: '1.0.0',
  commands,
  transport: 'http',
  createContext: async (req) => ({ user: await verifyBearerToken(req.headers.authorization) }),
  middleware: [
    async (command, input, context, next) =>
      context.user
        ? next()
        : failure({ code: 'UNAUTHORIZED', message: 'Sign in first', suggestion: 'Send a bearer token' }),
  ],
});
```

- The server sets `signal` and `interface` (`'mcp'`) itself; `createContext` cannot override them. A non-empty string `traceId` returned by `createContext` is preserved on single-command routes (`spec/dispatch.md`, T3); an empty or omitted `traceId` generates an opaque 32-hex ID (T1), and batch items and pipeline steps always receive independent opaque 32-hex IDs (T2).
- `context.signal` aborts when the client disconnects before the response is finished, on every route, not only streams. Long-running handlers should honor it.
- A positive finite `context.timeout` (milliseconds, for example from `createContext`) bounds each command's middleware and handler execution. The deadline aborts its signal and returns `TIMEOUT` with a recovery suggestion, even if the handler ignores cancellation. Each batch item and pipeline step gets its own deadline; batch/pipeline options still bound the whole operation. Nonpositive or nonfinite values disable this command deadline. A timed-out mutation may still complete if it already started: check its effect before retrying. Work waiting in middleware cannot start its handler after cancellation or timeout.
- This deadline boundary belongs to `createMcpServer` and `createMcpHandler`, including `server.execute()`. In-process hosts using `createDirectRegistry` get per-call deadlines through DirectClient; `/direct` alone includes no server deadline machinery.
- A throw from `createContext` is reported to `onError` and answered as an internal error (`-32603` on JSON-RPC routes, HTTP 500 elsewhere).
- Pipeline `$input` does not expose these values, so a pipeline cannot copy them into step inputs.
- stdio has no HTTP request, so `createContext` is not called there.

## Actor, Clock and Random

Every command context carries three standard values. Read them instead of ambient globals, so that tests and replays can control them and middleware can tell callers apart:

| Field | What it is | Filled in by |
|-------|------------|--------------|
| `context.actor` | Who is calling: `{ kind, id?, label?, onBehalfOf? }`, `kind` one of `human`, `agent`, `service`, `script`, `test` | MCP calls (stdio and HTTP): the `actor` option, default `{ kind: 'agent' }`; `createContext` can set one per request; `createAuthMiddleware` adds the session user. `server.execute()` sets none. |
| `context.clock` | `{ now(): number }`, milliseconds since the epoch | The `clock` option, default `systemClock` (`Date.now()`) |
| `context.random` | `{ next(): number; seed? }`, a number in [0, 1) | The `random` option, default `systemRandom` (`Math.random()`) |

A value the caller puts on the context always wins over the server default.

```typescript
import { fixedClock, seededRandom, systemClock, systemRandom } from '@lushly-dev/afd-core';

const createTodo = defineCommand({
  name: 'todo-create',
  description: 'Create a todo',
  input: z.object({ title: z.string() }),
  async handler(input, context) {
    // The fields are optional in the type (a handler can be called directly);
    // every AFD surface sets them.
    const clock = context.clock ?? systemClock;
    const random = context.random ?? systemRandom;
    const createdAt = new Date(clock.now()).toISOString();
    const id = `todo-${Math.floor(random.next() * 1e9)}`;
    return success({ id, title: input.title, createdAt });
  },
});

// Deterministic in tests: the same ids and timestamps on every run.
const server = createMcpServer({
  name: 'todo',
  version: '1.0.0',
  commands: [createTodo],
  clock: fixedClock('2026-01-01T00:00:00Z'),
  random: seededRandom('test-seed'),
});
```

- The execution engine stamps `metadata.actorKind` on every result whose context has an actor, and the telemetry middleware records it as `actorKind`. Only the kind is reported, never the actor's `id` or `label`.
- Middleware can read and refine `context.actor` before calling `next()`; `actorKind` reflects the actor after the middleware ran.
- The context's clock also times `metadata.executionTimeMs` and the telemetry middleware's timestamps, so a fixed clock gives deterministic durations.
- `seededRandom()` is reproducible, not cryptographic. Use `crypto.getRandomValues()` for tokens and keys.
- Using the actor to decide what data a handler returns is application logic: handlers read `context.actor` and filter their own data.

## Related

- [@lushly-dev/afd-core](https://github.com/lushly-dev/afd/tree/main/packages/core) - Core types and helpers
- [@lushly-dev/afd-client](https://github.com/lushly-dev/afd/tree/main/packages/client) - MCP client library
- [@lushly-dev/afd-cli](https://github.com/lushly-dev/afd/tree/main/packages/cli) - Command-line interface
- [Example: Todo App](https://github.com/lushly-dev/afd/tree/main/packages/examples/todo) - Complete working example

### Pipeline execution limits

Pipelines run sequentially. `parallel: true` and a step with `stream: true` (deprecated, not implemented) return an actionable `UNSUPPORTED_OPTION` failure on the offending step before invoking any command; `onProgress` is deprecated and never called. `timeoutMs` bounds each awaited step by the remaining pipeline deadline and aborts its `context.signal`; handlers must honor that signal to stop their own work. A timed-out mutation may still finish if its handler ignores cancellation, so inspect partial results before retrying. Numeric `$steps[n]` references use original request indices, including skipped or failed steps. `$first` refers to original step zero; `$prev` keeps the last successful result.

Variable references follow [`spec/pipeline-variables.md`](https://github.com/lushly-dev/afd/blob/main/spec/pipeline-variables.md). `afd-pipe` accepts an optional top-level `input` (any JSON value) that steps read as `$input` and `$input.<path>`; `$input` never exposes the server's execution context (trace ID, auth or other context values), which it used to. Only whole strings of the reference forms are resolved: other `$` strings such as `$9.99` are literals, and `$$` sends a literal `$`. Paths follow only own keys of plain JSON objects and in-bounds array indices, so `constructor`, `__proto__` and other `__`-prefixed segments never resolve. Unresolved references are omitted from objects, become `null` in arrays, and make `when` comparisons false. Step inputs or `input` nested deeper than 64 levels are rejected with `VALIDATION_ERROR` before any step runs. Step data is copied between steps, so a handler that mutates its input cannot change another step's data.

Default logging and console telemetry write to stderr so stdio MCP frames remain valid. In-memory rate limiting expires old client keys as requests arrive and caps active keys with `maxKeys` (default: 10000); new keys receive `RATE_LIMITED` while capacity is full.
