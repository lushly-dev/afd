# Hosted Violet verification, 2026-12-15

[Phase D, #3632](https://github.com/lushly-dev/afd/issues/3632) used a disposable
Vercel project in iad1 and a dedicated Neon Free database. The operator approved
only included usage. This run exercised the deployed API, a browser and a consumer
repository. No production data or production keys were used.

## What ran

Built `@lushly-dev/violet-api` and its dependencies at
[`903d629b6`](https://github.com/lushly-dev/afd/commit/903d629b6655a1feccbd4d5c3e081d82ff9782ff)
with Node 26.13.1 and pnpm 12.22. The API suite passed 306 tests and skipped 15.
The 15 skips were database tests across five suites. The unit run had no
test Neon URL or local Postgres proxy configured. The hosted checks below
ran separately.

The deployment used the built Vercel entry from `endpoints/violet-service`.
esbuild 0.28.2 bundled `dist/vercel.js` as a Node 24 ESM function at
`api/v1/service.js`, with a `createRequire(import.meta.url)` shim for CommonJS
dependencies. The bundle's SHA-256 was
`9f6395555618cd5c953371fa4e156818e21b62de5a37964de61a294f511809eb`.
The deployment included `migrations/*.sql` from the package root. The first
catch-all route served health but returned 404 for nested paths. Rewriting
`/api/v1/:path*` to `/api/v1/service` fixed the failure. The remaining checks
used that rewrite.

- **Database and startup.** Without a database, production health returned 503.
  A local script called `getNeonMigrationStatus` with `DATABASE_URL_UNPOOLED`
  and found zero migrations applied and eight pending. It ran `runNeonMigrations`
  on that direct connection and checked status again on both the direct URL and
  the pooled `DATABASE_URL`. Each returned eight applied and none pending.
  The deployed API used the pooled `DATABASE_URL` provided by the integration.
  We did not switch API traffic to direct connections or measure connection
  limits. The first health request to a fresh
  deployment took 627 ms and the next took 239 ms. Health returned 200 with
  47 commands. These client timings include network time. The first request
  estimates cold start after deployment. We did not independently verify that
  the database had suspended or isolate function initialization time.
- **Import and export.** Seeded a temporary root key (`*`) in the database.
  Used API keys on the hosted `POST /api/v1/command` route for import,
  `violet-key-create` for scoped keys, exports and rollback. After
  checking that the tree was empty, one `violet-import-tree` call imported nine
  DTCG files in 6,001 ms. Two branch-bound `export:read` keys each returned
  four files through `violet-export-record`.
- **Browser.** A Chromium page on loopback port 18362 loaded a light node by
  `apiUrl` with a bound, origin-restricted `theme:read` key. On the same page,
  `VioletRuntime.switchNode` switched to dark. Both requests returned 200 and
  182 tokens. The adopted stylesheet changed `--app-color-text-primary` from
  `#18181b` to `#F5EFE3`. A second page on port 18363 could not read a response.
- **Inheritance and rollback.** A shared display font reached both sites and a
  shared size reached both apps. A change to one product's primary action
  background stayed on that branch. Removing the temporary overrides with
  `violet-token-remove` restored both original export checksums.
- **Consumer workflow.** Generated the sync template with `violet cicd setup
  --templates sync` for a light node in a disposable Git repository. Seeded
  CSS and JSON from the hosted API, then ran `workflow_dispatch` using
  `act` 0.2.99 on Windows with jq 1.8.2. The local runner defaulted to
  PowerShell and could not execute Bash steps meant for `ubuntu-latest`.
  A local copy set the default shell to Git Bash and
  kept the generated step bodies unchanged. It fetched from the live service
  and detected up-to-date files. This exercised the no-change path locally.
  It did not use hosted Actions minutes or exercise publishing a pull request.

This run did not measure large trees or page staleness, send hosted webhooks
or check ETag revalidation and HTTP 304 responses.

## Teardown and cost

Deleted the disposable Neon resource and Vercel project. The Marketplace
integration listing showed no remaining resource for the test, and Vercel
project inspection returned `project_not_found`. The temporary keys belonged
to the deleted database.

The team's Vercel usage reading rose from $0.09 to $0.26 of $20 included
between the initial check and teardown. The $0.17 difference includes other
team activity and can lag. It is not an itemized cost for this run. Neon used
its Free plan. No paid upgrade or overage appeared in the readback.
