# @lushly-dev/violet-afd

The AFD command layer behind Violet Design, a hierarchical design token platform. Nodes inherit tokens from their parents and add, override, subtract, reset or copy them; every capability is a command that returns a structured `CommandResult`, so the CLI, REST API and MCP server all share one behavior.

```bash
npm install @lushly-dev/violet-core@preview @lushly-dev/violet-afd@preview zod
```

```ts
import { initializeCore, registry } from '@lushly-dev/violet-afd';
import { createMemoryDatabase } from '@lushly-dev/violet-core';

initializeCore();
const context = { db: createMemoryDatabase(), actor: 'build' };

await registry.execute('violet-node-create', { name: 'base', type: 'root' }, context);
await registry.execute('violet-token-add', { nodeId: 'base', tokenId: 'color.bg', value: '#FFFFFF' }, context);
const css = await registry.execute('violet-node-export', { nodeId: 'base', format: 'css' }, context);
```

Exports to CSS, SCSS, TypeScript, JSON, Swift, Kotlin, Dart, Tailwind and Lua. Imports Style Dictionary and DTCG JSON, including whole node trees from files (`violet-import-tree`), and writes a tree back as files, one per node with only its own tokens (`violet-export-tree`). `violet-export-record` records any tree, subtracts, resets and copies included, as one JSON file per node with every operation, constraint and resolved value, for a repository to keep as the tree's history. `violet-interface-check` checks that every id of a component interface, such as `violet-elements`' `tokens/interface.json`, resolves in each theme node.

Writes refuse, with `VALIDATION_ERROR`, token ids that cannot become safe CSS names or use reserved path segments (`violet-token-add`, `violet-token-override`, `violet-token-copy`, `violet-import-json`, `violet-import-tree`), and refuse, with `INVALID_TOKEN_VALUE`, a value its type cannot hold safely in CSS (`violet-token-add`, `violet-token-override`, `violet-import-json`, `violet-import-tree`); the CSS and SCSS exports check again. The CSS export also refuses, with `VALIDATION_ERROR`, a `selector` that cannot stand alone as one CSS selector list. Operation sequences are allocated atomically with each insert through `Database.appendOperation`. A host that journals calls can pass `now()` and `random()` on the command context, so a replayed write stamps the same times and ids.

SQLite storage needs the optional `better-sqlite3` package; in-memory storage needs nothing native.

This package is the pre-split `@lushly-dev/violet-core` command surface, moved out of the native foundation [`@lushly-dev/violet-core`](../../foundations/violet/packages/core/README.md), which it requires as a peer. Its root offers the commands, their registry and results (`CommandResult`, `success`, `failure`, `ErrorCodes`), `initializeCore` and the demo seed; since #1781 it no longer re-exports `@lushly-dev/violet-core`, so stores, data contracts and Violet's domain functions (key seeds, webhook delivery, analysis, token files) are imported from violet-core itself. `./commands` holds the command definitions and their helpers, and `./worker`, `./types` and `./css` keep their earlier contents. It depends on `@lushly-dev/afd-core` `^2.2.0 || ^3.0.0`, the workspace's AFD core, in place of the `^0.1.1` the source declared; see the [transition notes](../../docs/features/complete/platform-monorepo/violet-transition.md).

`@lushly-dev/violet-afd/css` re-exports the native `@lushly-dev/violet-core/css`: it holds allow-list validators for drawing token values safely: `safeCssColor`, `safeCssLength`, `safeFontFamily`, `safeShadow`, `safeDuration`, `safeEasing` and `safeCssNumber`, and `checkCssTokenValue`, the check the writes and exports run. Each validator returns a rebuilt, safe value or `null` (never the input passed through), so a token holding `url(…)`, `;` or `}` can't reach a stylesheet. The subpath has no other imports, so browser code can load it alone.

## License

MIT
