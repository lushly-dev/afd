---
'@lushly-dev/violet-afd': minor
'@lushly-dev/violet-cli': patch
'@lushly-dev/violet-server': patch
---

**Breaking:** `@lushly-dev/violet-afd`'s root and `./commands` no longer re-export `@lushly-dev/violet-core` ([#1781](https://github.com/lushly-dev/afd/issues/1781)). `./commands` offers the command definitions, the registry and the command helpers (call and node scope, legacy names, JSON schemas). The root offers the same, plus the AFD results (`CommandResult`, `success`, `failure`, `isSuccess`, `isFailure` and the other result types, with `ErrorCodes` and its `ErrorCode` type, the codes a result carries), `initializeCore` and the demo seed, which `./commands` does not. Import everything else from violet-core:

- **Stores and data contracts:** the `Database` type, `createMemoryDatabase`, `createSQLiteDatabase`, `MemoryDatabase`, `SQLiteDatabase`, `PostgresDatabase`, the schemas and types, `exportTokens`, `buildOpenApiSpec` and the rest of the native root from `@lushly-dev/violet-core`; the Neon store (`NeonPostgresClient`, `createNeonPostgresClient`) from `@lushly-dev/violet-core/neon`.
- **Domain functions the earlier slices of #1781 moved:** API keys from `@lushly-dev/violet-core/keys` (store, scopes) and `/keys/seeds` (seeds, hashing); webhook delivery (`sign`, `verify`, the URL policy, the pinned request, `WebhookDispatcher`) from `/webhooks`; the bound-subtree rules, analysis, matrix and change-impact schemas from `/analysis`; token files, file names, constraint checks and `ResolutionCache` from `/engine`.

`./worker`, `./types` and `./css` keep their contents; `./worker` still offers the bound-scope rules, `ROOT_SCOPE` and the `Database` type, as before. violet-cli and violet-server import the stores and OpenAPI document from violet-core directly; their behaviour does not change.
