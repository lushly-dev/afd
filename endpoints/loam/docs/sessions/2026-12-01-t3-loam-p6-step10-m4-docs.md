# Phase 6 step 10, M4 documents

- Date: 2026-12-01
- Area: phase 6, hosts and distribution
- Branch: `t3/loam-p6-step10-m4-docs` ([#3722](https://github.com/lushly-dev/afd/issues/3722), under [#1545](https://github.com/lushly-dev/afd/issues/1545))

Added `endpoints/loam/packages/host/server.json` generated from `@lushly-dev/loam-host`'s
`package.json` version by `scripts/build-server-json.mjs` during `build`, alongside vendored
schemas `test/fixtures/server.schema.2025-12-11.json` (SHA-256 `3fba0959...`) and SEP-2127
`test/fixtures/server-card.schema.json` (pinned to `experimental-ext-server-card@28db12c9b4a3`,
SHA-256 `8d17e223...`).

Implemented M4 discovery endpoints in `endpoints/loam/packages/host/src/discovery.ts` and wired
them into `host.ts` and `startDevHost` (`dev.ts`, `testing/*`): `<base>mcp/server-card` (on by
default, `application/mcp-server-card+json`, `version: ""` to satisfy SEP-2127's required string
without disclosing a package version), `/.well-known/ai-catalog.json` (off by default,
`application/ai-catalog+json`), and `<base>mcp/agents.md` (off by default, `text/markdown`,
generated from live `HOSTED_MCP_COMMANDS`), all with open CORS (`Access-Control-Allow-Origin: *`,
`Access-Control-Allow-Methods: GET`), `Cache-Control: public, max-age=3600`, SHA-256 `ETag` and
`304 Not Modified`, `HEAD`/`OPTIONS`/`405`, and 404 without CORS when disabled or in `local` mode.

Added `P6-E6` (`endpoints/loam/packages/host/src/discovery.test.ts`), `P6-H11`
(`endpoints/loam/packages/web/test/hosted/discovery.test.ts`), and the deployment guide
`endpoints/loam/docs/guides/deploy.md` linked from `endpoints/loam/README.md` and `STATUS.md`.
