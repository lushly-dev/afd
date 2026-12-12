# Loam phase 8 step 3a: AFD resource/skill authorize hook and /direct-skills subpath

- Date: 2026-12-12
- Area: phase 8, guides and the first consumer
- Branch: `t3/loam-phase-eight-collaboration` (based on `origin/main` at `0c2a6ff9be2e`)
- Pull request: [#5020](https://github.com/lushly-dev/afd/pull/5020)
- Issue: `#4988` (sub-issue of `#4986`, under `#1541`)

Implemented Phase 8 step 3a (D15, D241, T7) in `@lushly-dev/afd-server`:

- **Resource & skill `authorize` hook** (`packages/server/src/resources.ts`, `server-types.ts`,
  `server.ts`, `mcp-modern.ts`, `index.ts`): added optional `authorize?: ResourceAuthorizer`
  (`(credentials: Credentials) => ResourceAuthorization | Promise<ResourceAuthorization>`) on
  `McpServerOptions` / `McpHandlerOptions` (validated at construction to require `auth` and be a
  function; unaffected on stdio). Invoked inside `resources.ts`'s shared `guarded(...)` wrapper
  after bearer verification and `requiredScopes` checks across all six handlers (`resources/list`,
  `resources/templates/list`, `resources/read`, `skills/list`, `skills/get`, and
  `resources/directory/read`), failing closed on missing credentials (`UNAUTHORIZED`), returning
  JSON-RPC `-32600` (`ProtocolErrorCode.InvalidRequest`) with `data: { code }` on `{ ok: false }`,
  setting `ttlMs: 0` and `cacheScope: "private"` on modern-era responses (and SDK
  `resourceCacheHints`) when `authorize` is active so shared client caches never serve across
  credential partitions or after revocation, and returning `-32603` + `onError` on thrown errors or
  malformed decisions.
- **Browser-safe `@lushly-dev/afd-server/direct-skills` subpath**
  (`packages/server/src/skills-core.ts`, `direct-skills.ts`, `skills.ts`, `package.json`,
  `index.ts`): factored S2–S8 validation, UTF-8 byte ordering, RFC 3986 manifest boundary checks,
  MIME type lookup, RFC 4648 base64 encoding, and directory listing into pure-TypeScript
  `skills-core.ts` (zero `node:*`, `Buffer`, MCP SDK, or `zod` imports), shared by Node's
  synchronous `SkillCatalog` and the new WebCrypto-backed `createDirectSkillCatalog` +
  `handleRequest(...)` exported at `@lushly-dev/afd-server/direct-skills`.
- **Tests & budgets** (`packages/server/src/skills.test.ts`, `mcp-auth-resources.test.ts`,
  `entry-points.test.ts`): shared `skills.test.ts` checks and ordering across both `SkillCatalog`
  and `DirectSkillCatalog`; added `spec/vectors/mcp-resources.json` conformance tests, mutation
  isolation and base64 padding checks for `DirectSkillCatalog`; added modern + legacy HTTP,
  host-admitted, stdio, fail-closed, and construction tests for `authorize` across all six guarded
  handlers; added `@lushly-dev/afd-server/direct-skills` browser bundling, Buffer-free runtime, and
  budget tests (`DIRECT_SKILLS_BUDGET_BYTES = 112_500`, measured `109,991` B minified with esbuild
  0.28.2), leaving all `@lushly-dev/afd-server/direct` `DIRECT_BUDGETS` at `+0 B`.
