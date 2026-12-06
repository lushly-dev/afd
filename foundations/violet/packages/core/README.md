# @lushly-dev/violet-core

The native token engine behind Violet Design, a hierarchical design token platform. Nodes inherit tokens from their parents and add, override, subtract, reset or copy them; this package stores them, resolves inheritance and exports the result. It has no AFD dependency: the command layer that returns `CommandResult` envelopes for the CLI, REST API and MCP server is [`@lushly-dev/violet-afd`](../../../../integrations/violet-afd/README.md).

```bash
npm install @lushly-dev/violet-core@preview zod
```

```ts
import { createMemoryDatabase, exportTokens, resolveTokens } from '@lushly-dev/violet-core';

const db = createMemoryDatabase(); // or SQLiteDatabase / PostgresDatabase, written by your own code
const { tokens } = await resolveTokens(db, 'brand-dark', { filter: 'color.*' });
const { content } = await exportTokens(db, 'brand-dark', { format: 'css' }); // :root { --color-…: … }
```

Exports to CSS, SCSS, TypeScript, JSON, Swift, Kotlin, Dart, Tailwind and Lua. The CSS export names each property with `@lushly-dev/violet-runtime`'s `tokenCustomProperty`; with `prefix: 'violet'` it writes the names `@lushly-dev/violet-elements` reads (`--violet-color-surface-page`), so its output themes those components as it is. Failures throw `TokenDomainError` with the code, message and suggestion the matching command reports.

| Entry point  | Contents                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.`          | Data contracts and `ErrorCodes`, the `Database` interface, memory/overlay/SQLite/Postgres stores, export transformers, `resolveTokens`/`exportTokens`, token changes (`addToken`, `overrideToken`, `subtractToken`, `resetToken`), the hosted API OpenAPI document and the CSS validators                                                                                                                                                                               |
| `./worker`   | Worker-safe subset: `createMemoryDatabase`, `resolveTokens`/`exportTokens`, the token changes, the OpenAPI document                                                                                                                                                                                                                                                                                            |
| `./engine`   | Worker-safe building blocks: resolver, resolution cache, dependency graph, glob and constraint validators, token ids, transformers, memory and overlay stores, the native token API and token changes                                                                                                                                                                                                                               |
| `./analysis` | Analysis without AFD: the bound-subtree rules a node-bound key follows, subtree selection, `resolveNodeTokens` (with the bound and page-key views), `analyzeViolations`, `analyzeCompliance`, `analyzeHealth`, `analyzeDeviations`, `checkInterface`, `recordCheckSnapshot`, `analyzeTrends` and `analyzeTokenMatrix`, which throw `NodeNotFoundError` or `TokenDomainError`. No Node built-ins, so it runs in a worker |
| `./neon`     | The Neon store; needs the optional `@neondatabase/serverless` and `ws`                                                                                                                                                                                                                                                                                                                      |
| `./keys` | API keys for a host that keeps them: the scopes the hosted API checks, the `KeyStore` contract and `createMemoryKeyStore`. Web Crypto only, so it runs in a worker |
| `./keys/seeds` | Node-only: token generation and hashing, and the check of a `VIOLET_API_KEYS_JSON` seed list |
| `./webhooks` | Node-only webhook delivery: HMAC signing and verification, the URL policy, a request pinned to the address it checked, and `WebhookDispatcher`. The policy refuses private, link-local and other internal addresses, but allows `localhost`, `127.0.0.1` and `[::1]` (`DEV_LOOPBACK_HOSTS`) for local development; setting `VIOLET_WEBHOOK_ALLOW_PRIVATE=1` opts in to private destinations |
| `./css`      | CSS validators only                                                                                                                                                                                                                                                                                                                                                                         |
| `./types`    | Data contracts and `ErrorCodes`                                                                                                                                                                                                                                                                                                                                                             |

Storage backends are optional. SQLite needs the optional `better-sqlite3` package, and Neon needs `@neondatabase/serverless` and `ws`, declared as optional peers so your project's copies are used; `npm install --omit=optional` leaves only the dependency-free `@lushly-dev/violet-runtime` beside your project's `zod` peer, and in-memory storage, resolution and export still work.

`@lushly-dev/violet-core/css` holds allow-list validators for drawing token values safely: `safeCssColor`, `safeCssLength`, `safeFontFamily`, `safeShadow`, `safeDuration`, `safeEasing` and `safeCssNumber`. Each returns a rebuilt, safe value or `null` (never the input passed through), so a token holding `url(…)`, `;` or `}` can't reach a stylesheet. The subpath has no other imports, so browser code can load it alone.

The command registry, command definitions, `initializeCore`, `CommandResult` helpers and demo seed moved to `@lushly-dev/violet-afd`; see the [transition notes](../../../../docs/features/complete/platform-monorepo/violet-transition.md).

## License

MIT
