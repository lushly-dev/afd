# Build your first AFD project

You'll create a small TypeScript service, call it from a terminal and give an agent access to the same commands. The only data store is a Map in this process. Restarting the server clears it.

Use Node.js 22.12 or later and npm. The examples use a Bash-compatible shell. To build AFD itself, follow [repository setup](../SETUP.md).

## 1. Start in an empty directory

```bash
mkdir todo-afd && cd todo-afd
npm init -y && npm pkg set type=module
npm install -D tsx typescript @types/node
npm install @lushly-dev/afd-server@^3 @lushly-dev/afd-cli@^3 zod
npx afd --version
```

The CLI should report 3.x. Use the local `npx afd` throughout, especially if you also have Python's `afd` on your path.

## 2. Describe the job

A user adds a task and checks that it was saved. The second step should find the exact item the first step created, even when several tasks share a title.

```bash
mkdir scenarios
```

Create `scenarios/todo-lifecycle.scenario.yaml`. Step 1 uses the id step 0 returned:

```yaml
name: Create and fetch a todo
description: As a user, I can create a todo and fetch it back
job: todo-lifecycle
tags: [smoke, step-refs]

steps:
  - command: todo-create
    description: Create a todo
    input: { title: Buy groceries }
    expect: { success: true }

  - command: todo-get
    description: Fetch it by the id step 0 returned
    input:
      id: ${{ steps[0].data.id }}
    expect:
      success: true
      data: { title: Buy groceries }
```

## 3. Give the job two commands

Both commands opt in to remote access. Only `todo-create` changes state. The server validates the title before the handler runs.

Create `server.ts`:

```typescript
import { createMcpServer, defineCommand, failure, success } from '@lushly-dev/afd-server';
import { z } from 'zod';

const todos = new Map<string, { id: string; title: string; done: boolean }>();

const createTodo = defineCommand({
  name: 'todo-create',
  description: 'Create a todo item from a title',
  category: 'todo',
  expose: { mcp: true, cli: true }, // remote surfaces are opt-in
  mutation: true,
  input: z.object({ title: z.string().min(1, 'Title is required') }),
  async handler({ title }) {
    const todo = { id: crypto.randomUUID(), title, done: false };
    todos.set(todo.id, todo);
    return success(todo, { reasoning: `Created "${title}"`, confidence: 1 });
  },
});

const getTodo = defineCommand({
  name: 'todo-get',
  mutation: false,
  description: 'Get a todo item by its id',
  category: 'todo',
  expose: { mcp: true, cli: true },
  input: z.object({ id: z.string() }),
  async handler({ id }) {
    const todo = todos.get(id);
    if (!todo) {
      return failure({
        code: 'NOT_FOUND',
        message: `No todo with id "${id}"`,
        suggestion: 'Call todo-create first, then use the id it returns',
      });
    }
    return success(todo);
  },
});

const server = createMcpServer({
  name: 'todo',
  version: '0.1.0',
  commands: [createTodo, getTodo],
  transport: 'http',
  port: 3100,
});

await server.start();
console.log(`AFD server running at ${server.getUrl()}`);
```

Check the types, then start the server. For a persistent TypeScript configuration, include `"types": ["node"]` in `compilerOptions`.

```bash
npx tsc --noEmit --strict --module nodenext --target es2023 --types node server.ts
npx tsx server.ts
```

## 4. Check what an agent can do

Leave the server running. In a second terminal in the same directory, run these one at a time. Connecting saves the server address as the CLI's current connection.

```bash
npx afd connect http://localhost:3100/mcp
npx afd tools
npx afd call todo-create '{"title":"Buy groceries"}'
```

Look for `todo-create` and `todo-get` alongside AFD's discovery and execution tools. By default the server lists each command separately. The successful call returns an ID, the title and `done: false`.

Try two calls that **should fail**. Each exits with code 1.

```bash
npx afd call todo-create '{"title":""}'
npx afd call todo-get '{"id":"nope"}'
```

An empty title returns `VALIDATION_ERROR`. A missing item returns `NOT_FOUND` and suggests creating an item and using the returned ID.

## 5. Prove the whole job

```bash
npx afd scenario run scenarios/ --server http://localhost:3100/mcp
npx afd validate --surface
```

The scenario should pass both steps. Validation checks the two commands for issues an agent would encounter. The example passes with informational findings. Add an `output` schema to each command to describe its result. Before enabling automatic retries, decide how to prevent a second create from adding a duplicate. See [idempotency](../spec/idempotency.md).

## 6. Hand it to an agent

Use `http://localhost:3100/mcp` as the Streamable HTTP endpoint in your MCP client. For Claude Code, run

```bash
claude mcp add --transport http todo http://localhost:3100/mcp
```

Ask the agent to create a task, fetch it by the ID it just received and show you the title. Ask for an unknown ID too. It should explain how to recover without inventing a task.

This example runs locally and has no sign-in. Read the [security guidance](../SECURITY.md) before making a service available to others. For a caller inside your app, see [DirectClient](../packages/client/README.md#directclient). For a larger example, try the [multi-language todo app](../packages/examples/todo/README.md).

## Packages

| Package | What it does |
|---------|-------------|
| **@lushly-dev/afd-core** | Core types — `CommandResult`, `CommandError`, batching, streaming |
| **@lushly-dev/afd-server** | Zod-based MCP server factory with middleware (logging, timing, rate limiting, telemetry), plus a browser-safe in-process registry |
| **@lushly-dev/afd-client** | MCP client over Streamable HTTP (the older SSE transport still works) + `DirectClient`, which runs commands in-process with no transport or serialization between caller and command |
| **@lushly-dev/afd-testing** | JTBD scenario runner, surface validation, coverage analysis, MCP agent integration |
| **@lushly-dev/afd-cli** | CLI for connecting, calling, validating, and exploring commands |
| **@lushly-dev/afd-auth** | Provider-agnostic auth adapter — middleware, commands, session sync, React hooks, adapters for Mock/Convex/BetterAuth |
| **@lushly-dev/afd-view-state** | UI view state (panels, selections, tool modes) managed through commands, so agents and tests can see and drive it |
| **@lushly-dev/afd-adapters** | Frontend adapters for rendering `CommandResult` → styled HTML with CSS variable theming |
| **@lushly-dev/local-db** | Async data adapter with swappable backends (memory, HTTP, IndexedDB, SQLite) for command storage |
