# Loam: share one Better Auth test host between afd-auth and loam-identity (#2776)

- Date: 2026-11-29
- Area: phase 3, identity
- Pull request: [#3355](https://github.com/lushly-dev/afd/pull/3355), on `t3/loam-phase-3-identity`, for [#2776](https://github.com/lushly-dev/afd/issues/2776) (epic [#3082](https://github.com/lushly-dev/afd/issues/3082))

Exported shared Node-only Better Auth test-host primitives from `@lushly-dev/afd-auth/testing`
(`allocateLoopbackPort`, `startTestHostChild`, `stopTestHostChild`, `startManagedTestHost`,
`openTestSqliteDatabase`, `listenTestHttpServer`, `runTestHostChild`), built separately from
`packages/auth/tsconfig.json` so browser entries remain free of Node types and modules (#811).
Refactored both `packages/auth/hosted/better-auth` (`local.ts`, `child-entry.ts`, `provider.ts`) and
`@lushly-dev/loam-identity/testing` (`index.ts`, `host-child.ts`) to run on the shared host instead of
maintaining copied child-process, scratch-cleanup, SQLite WAL/FK, and HTTP/HTTPS server boilerplate.
Closed the phase 3 specification follow-up row for #2776.
