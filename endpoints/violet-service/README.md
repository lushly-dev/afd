# @lushly-dev/violet-api (`endpoints/violet-service`)

Hosted Hono REST API for Violet Design, serving the `/api/v1` contract over `@lushly-dev/violet-afd`, `@lushly-dev/violet-core`, and Neon Postgres.

Imported from [lushly-dev/violet](https://github.com/lushly-dev/violet) (`packages/api` at `59b4bfa6`, verified unchanged at `c4e86635`) under MIT as part of Hosted Violet Phase A1 ([#3630](https://github.com/lushly-dev/afd/issues/3630)). Provenance records live in [`foundations/violet/provenance/`](../../foundations/violet/provenance/provenance.json).

## Surface

- **Public routes:** `GET /api/v1/health`, `GET /api/v1/health/commands`, `GET /api/v1/openapi`
- **Authenticated routes (`X-API-Key`):** `/api/v1/nodes`, `/api/v1/tokens`, `/api/v1/export`, `/api/v1/analyze`, `/api/v1/audit`
- **Migrations:** [`migrations/`](./migrations/) (`0001_core_schema.sql` through `0006_api_key_node_and_origins.sql`), applied with `pnpm -F @lushly-dev/violet-api migrate` (or checked read-only with `pnpm -F @lushly-dev/violet-api migrate:check`). The `webhooks` and `webhook_deliveries` tables in `0001` are retained for Phase C1b ([#3718](https://github.com/lushly-dev/afd/issues/3718)).
- **Keys:** each request's key becomes a call scope (key id, bound node, scopes) that every route passes to the command layer (`commandContext` in `src/middleware/context.ts`). `violet-key-create`, `violet-key-list` and `violet-key-revoke` keep keys in the `api_keys` table with the node each is bound to and its allowed origins (`0006`), and only the root key (unbound, `*`) may run them; a revoked key's next request is refused with 401. The root key is seeded with `VIOLET_API_KEYS_JSON` (made offline with `violet apikeys create`). No route runs the key commands yet: the command route is phase A3 ([#3715](https://github.com/lushly-dev/afd/issues/3715)). Binding and origins are recorded, not enforced, until phases B2 and B3 ([#3631](https://github.com/lushly-dev/afd/issues/3631)). Run `migrate` before deploying this version: the key lookup reads the `0006` columns.
- **Smoke checks:** `pnpm -F @lushly-dev/violet-api smoke [--allow-production] [--keep] [--json]` (reads `VIOLET_SMOKE_BASE_URL`, `VIOLET_SMOKE_API_KEY`, and `VIOLET_SMOKE_LIMITED_KEY`).
- **Live gate:** `pnpm -F @lushly-dev/violet-api live:gate` starts this service as a real HTTP process after its migrations, on a database it creates on `VIOLET_TEST_POSTGRES_URL`'s server (with `VIOLET_NEON_LOCAL_PROXY=1`), runs `violet-runtime` and the fetch step of the generated `tokens-sync.yml` against it, then stops it and requires every case to fail on a refused connection ([`test/live/`](./test/live/), [#3714](https://github.com/lushly-dev/afd/issues/3714)). `violet.yml`'s `stores` job runs it; it needs `bash`, `curl` and `jq`.
- **Vercel entry point:** exported from `src/vercel.ts` (`@lushly-dev/violet-api`). No root `vercel.json` is added to `lushly-dev/afd`.

## Smoke checks cleanup

If a post-deploy smoke run leaves a smoke node behind (for example with `--keep` or after a failed cleanup), delete it via `DELETE /api/v1/nodes/<node-id>?force=true` using an API key with `nodes:write`, or remove the row directly in Postgres (`DELETE FROM operations WHERE node_id = '<node-id>'; DELETE FROM nodes WHERE id = '<node-id>';`).

## Environment variables

- `ENVIRONMENT` (`development`, `test`, `preview`, `production`; falls back to `VERCEL_ENV` / `NODE_ENV`, fail-closed when unset)
- `VIOLET_NEON_DATABASE_URL` or `DATABASE_URL` (required outside explicit `development` / `test`)
- `VIOLET_API_KEYS_JSON` (optional bootstrap API keys)
- `VIOLET_CORS_ORIGINS` (comma/whitespace-separated exact `scheme://host[:port]` origins)
- `VIOLET_API_URL` (optional public base URL advertised in `/api/v1/openapi`)

## Release status

Quarantined (`violet-service` in [`scripts/release/inventory.json`](../../scripts/release/inventory.json), `private: true`, no release route) until Phase D ([#3632](https://github.com/lushly-dev/afd/issues/3632)) proves a live deployment end to end, after which it is eligible for admission on `npm-prerelease`.
