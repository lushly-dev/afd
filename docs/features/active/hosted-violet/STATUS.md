# Hosted Violet: status

Epic: [#3629](https://github.com/lushly-dev/afd/issues/3629). File new work for this area as a
sub-issue of the epic.

Read this before the [proposal](hosted-violet.proposal.md). It records exactly what is done and
what is not, so an agent never has to scan the code to learn what is current.

## How to keep this file

- "Done" means merged to `main` with evidence linked. Anything else is "open", "in progress",
  "blocked" or "deferred", with what remains or blocks it spelled out.
- Each pull request edits only its own row under [Phases](#phases) or
  [Decisions](#decisions) and appends a row to the [Session log](#session-log). Do not add a
  running sentence saying which phases are done, blocked or next.
- Record how you verified it, the command or check, and the absolute date.
- Write down follow-ups that are not yet issues in [Follow-ups](#follow-ups), with the date and
  who raised them. Link the issue when one exists.
- Never delete history. Mark an entry superseded and point to what replaced it.

## Status block

- **State:** active on 2026-12-01 (proposed 2026-11-30) under epic
  [#3629](https://github.com/lushly-dev/afd/issues/3629). Each phase's state is on its own row
  below.
- **Baseline:** read on 2026-11-30 against `main` at `fe586d3bc` (the API application in the
  private Violet repository was not read then; on 2026-12-01 all three private applications were
  read and content-audited at `lushly-dev/violet` `HEAD` `c4e86635`, recorded in
  [lushly-dev/violet#140](https://github.com/lushly-dev/violet/issues/140#issuecomment-7332827009)).
- **Jobs:** nineteen (job 19, print, detached 2026-12-01 with
  [#3635](https://github.com/lushly-dev/afd/issues/3635)), twelve as scenario files in
  [`scenarios/`](scenarios/), against nine drafted commands and eight error codes. The scenario
  checks passed on 2026-11-30 (12 of 12 valid, 146 steps, 22 of 22 commands used, 8 of 8 error
  codes shown).
- **Walks:** two on 2026-11-30, each by a reader who did not write the plan: the first from
  three seats, the second of what the first added. What they changed and what was declined is
  in the [proposal's section 8](hosted-violet.proposal.md#8-what-the-walks-changed).
- **Tracked elsewhere:** command names and `defineCommand`
  ([#1781](https://github.com/lushly-dev/afd/issues/1781)); the file-driven workflows proved in
  a consumer ([#502](https://github.com/lushly-dev/afd/issues/502)); the evaluation of the
  private applications (lushly-dev/violet#140).

## Decisions

The owner's, from the [proposal's section 11](hosted-violet.proposal.md#11-for-the-owner).

| Decision | State |
| --- | --- |
| 1. Which applications come in, and the licence | Asked 2026-11-30; decided 2026-12-01 ([#3630 comment](https://github.com/lushly-dev/afd/issues/3630#issuecomment-7332825668), [violet#140 comment](https://github.com/lushly-dev/violet/issues/140#issuecomment-7332827009)): import only `packages/api` as `endpoints/violet-service` under MIT; leave `packages/web`, `vendor/*.tgz` and `packages/figma` in `lushly-dev/violet` |
| 2. The release route for the service | Asked 2026-11-30; decided 2026-12-01 ([#3630 comment](https://github.com/lushly-dev/afd/issues/3630#issuecomment-7332825668)): register `endpoints/violet-service` as a quarantined unit in `scripts/release/inventory.json` (admit on `npm-prerelease` after Phase D passes); keep `src/vercel.ts` inside that endpoint with no root `vercel.json`; keep `webhooks`/`webhook_deliveries` tables in migration `0001` |
| 3. How a hosted change is reviewed, and whether a second key is enough | Accepted 2026-12-01 — scheduled export first (E1), then proposals on protected nodes with second-key `changes:approve` (E2); removed `needs:decision` from [#3633](https://github.com/lushly-dev/afd/issues/3633) |
| 4. Whether print is Violet's business | Accepted 2026-12-01 — detached [#3635](https://github.com/lushly-dev/afd/issues/3635) from [#3629](https://github.com/lushly-dev/afd/issues/3629); [#3635](https://github.com/lushly-dev/afd/issues/3635) stays open as its own deferred issue |
| 5. The jobs: cut, add, rank | Accepted 2026-12-01 — Phase B (keys) ranked before Phase E (review) after Phase A; job 19 (print) detached with [#3635](https://github.com/lushly-dev/afd/issues/3635) |
| 6. Filing the gaps of section 3 | Asked 2026-11-30; decided 2026-12-01: filed A2 ([#3714](https://github.com/lushly-dev/afd/issues/3714)), A3 ([#3715](https://github.com/lushly-dev/afd/issues/3715)), B1 ([#3716](https://github.com/lushly-dev/afd/issues/3716)), C1a ([#3717](https://github.com/lushly-dev/afd/issues/3717)), C1b ([#3718](https://github.com/lushly-dev/afd/issues/3718)) and C2 ([#3719](https://github.com/lushly-dev/afd/issues/3719)) under [#3629](https://github.com/lushly-dev/afd/issues/3629) |

## Phases

The phases, their order and what each waits on are in the
[proposal's section 6](hosted-violet.proposal.md#6-phases). GitHub labels stay on the linked
issues; this table records each phase's state and next gate.

| Phase | Issue | Scope | State | Notes / next gate |
| --- | --- | --- | --- | --- |
| A1 | [#3630](https://github.com/lushly-dev/afd/issues/3630) | The API application and its migrations as `endpoints/violet-service`; the two skipped hosted-migration cases run | Done | Merged in [#3737](https://github.com/lushly-dev/afd/pull/3737): imported `packages/api` at `59b4bfa6` (unchanged at `c4e86635`) as `endpoints/violet-service` under MIT with provenance records, un-skipped both hosted-migration tests, wired `violet.yml` (unit + Postgres/Neon `stores` job) and disposable-DB live HTTP/migration tests |
| A2 | [#3714](https://github.com/lushly-dev/afd/issues/3714) | The local end-to-end gate: the service on `postgres:17`, the real runtime client, the sync workflow's fetch | Done | Merged in [#3793](https://github.com/lushly-dev/afd/pull/3793): `violet.yml`'s `stores` job runs `live:gate` (`endpoints/violet-service/test/live/`), which starts the service after its migrations, has `violet-runtime` load and switch nodes and runs the fetch step of the `tokens-sync.yml` that `violet cicd setup` writes, then stops it and requires every case to fail on a refused connection |
| A3 | [#3715](https://github.com/lushly-dev/afd/issues/3715) | A command route on the service, a CLI path to it, `import.tree` through the instance | Open | Waits on A1 |
| A4 | [#3630](https://github.com/lushly-dev/afd/issues/3630) | The release unit and its route | Done | Merged in [#3737](https://github.com/lushly-dev/afd/pull/3737): registered `violet-service` (`@lushly-dev/violet-api`) as a quarantined unit in `scripts/release/inventory.json` (`routes: []`, `private: true`, eligible for `npm-prerelease` after Phase D) |
| B1 | [#3716](https://github.com/lushly-dev/afd/issues/3716) | Keys in the store with their node recorded, `violet-key-list`, `violet-key-revoke`, a revoked key refused | In review ([#3806](https://github.com/lushly-dev/afd/pull/3806)) | Migration `0006` records `node_id` and `origins` on `api_keys`; `violet-key-create`, `violet-key-list` and `violet-key-revoke` in `violet-afd` over a `KeyStore` (the service's is the `api_keys` table); the call scope `{key, node, scopes}` on `CommandContext.scope`, set by the service's `commandContext` on every route and checked by the registry, refuses key commands to all but the root key, and to a context with no scope (the CLI passes `LOCAL_ROOT_SCOPE`). Proposal §10's question decided: the token is returned once, as `violet apikeys create` does, and B1 adds no secret-store hand-off. Scenario `02` passes in `violet-afd`'s tests; `key-revocation.test.ts` shows a revoked key's next request refused (memory and Postgres). Reachable over HTTP once A3 adds the command route. Not done: key expiry, `node.delete` revoking keys (B2), and the review's deferred items in [#3785](https://github.com/lushly-dev/afd/issues/3785) |
| B2 | [#3631](https://github.com/lushly-dev/afd/issues/3631) | A key bound to a node, enforced on every command and route | Open | Waits on B1 |
| B3 | [#3631](https://github.com/lushly-dev/afd/issues/3631) | The page's key | Open | Waits on B2 |
| C1a | [#3717](https://github.com/lushly-dev/afd/issues/3717) | `tokens-sync.yml` on a schedule, and the three out-of-date statements | In review | [#3784](https://github.com/lushly-dev/afd/pull/3784): `tokens-sync.yml` also runs daily at 04:41 UTC on the setup node (`cli.test.ts`); the three statements, and the CLI README's, corrected against the registry on 2026-12-02. Done when merged |
| C1b | [#3718](https://github.com/lushly-dev/afd/issues/3718) | An event to registered webhooks when a change applies | In review | Service write routes compute affected nodes from the token tree (descendants, includes and copies) and deliver signed webhook events with delivery rows in `webhook_deliveries` (`test/webhooks.test.ts`, `test/migrations-postgres.test.ts`). Done when merged |
| C2 | [#3719](https://github.com/lushly-dev/afd/issues/3719) | `ETag` and cache headers on node tokens, and revalidation in the runtime | In review | `GET /api/v1/nodes/{id}/tokens` emits deterministic weak `ETag`, `Cache-Control: private, no-cache`, `Vary: X-API-Key` and `304 Not Modified` (`test/etag.test.ts`, `test/migrations-postgres.test.ts`); `violet-runtime` stores `ETag` and revalidates with `If-None-Match` (`client-cache.test.ts`, `cache-indexeddb.test.ts`); `304` and post-write cases added to `test/live/service.live.test.ts`. Done when merged |
| D | [#3632](https://github.com/lushly-dev/afd/issues/3632) | A disposable deployment proved end to end | Blocked | A1 to A3, B2, B3, C1b, C2; operator work |
| E1 | [#3633](https://github.com/lushly-dev/afd/issues/3633) | A scheduled export of the tree to a repository; first `export.tree` writing any tree, or another record | Open | Waits on A3 |
| E2 | [#3633](https://github.com/lushly-dev/afd/issues/3633) | Impact for a whole tree read a page at a time, then proposals and protected nodes | Open | Waits on B1 and B2 |
| F1 | [#3634](https://github.com/lushly-dev/afd/issues/3634) | Several `--from` directories | In review | `--from` repeats or takes a comma list and reads every directory into one tree; a node id in two directories fails `NODE_ALREADY_EXISTS` naming both files; `cicd setup --tokens-dir` and the generated validate and release workflows take the same list. [#3794](https://github.com/lushly-dev/afd/pull/3794); done when merged |
| F2 | [#3635](https://github.com/lushly-dev/afd/issues/3635) | A print export | Deferred | Detached from [#3629](https://github.com/lushly-dev/afd/issues/3629) on 2026-12-01 (Decision 4); tracked on [#3635](https://github.com/lushly-dev/afd/issues/3635) as its own deferred issue |

## Follow-ups

Not yet issues unless a row links one. Each was raised on 2026-11-30 by the session that wrote
the plan or by one of its readers.

| Follow-up | Where it is described | State |
| --- | --- | --- |
| Phases A2, A3, B1, C1a, C1b and C2 as sub-issues of the epic | Proposal, sections 3 and 6 | Superseded 2026-12-01: filed under [#3629](https://github.com/lushly-dev/afd/issues/3629) as [#3714](https://github.com/lushly-dev/afd/issues/3714) (A2), [#3715](https://github.com/lushly-dev/afd/issues/3715) (A3), [#3716](https://github.com/lushly-dev/afd/issues/3716) (B1), [#3717](https://github.com/lushly-dev/afd/issues/3717) (C1a), [#3718](https://github.com/lushly-dev/afd/issues/3718) (C1b) and [#3719](https://github.com/lushly-dev/afd/issues/3719) (C2); A2, A3, B1, C1b and C2 are open in Phases waiting on A1 ([#3630](https://github.com/lushly-dev/afd/issues/3630)) and labelled `status:deferred`, `blocked` on GitHub |
| `CLI_NOT_PUBLISHED_NOTE` in `endpoints/violet-cli/src/cicd-templates.ts`, the first criterion of [#502](https://github.com/lushly-dev/afd/issues/502) and the "nothing was published" line of the [transition notes](../../complete/platform-monorepo/violet-transition.md) predate the previews published on 2026-11-16 | Proposal, section 3, gap 8 | Corrected on 2026-12-02 in C1a ([#3717](https://github.com/lushly-dev/afd/issues/3717)): the note is now `CLI_PREVIEW_NOTE` and the install hints say `@preview`, because `latest` is still the `0.0.0-bootstrap.0` placeholder |
| Tailwind and Lua are not in `HOSTED_EXPORT_FORMATS` | Proposal, section 3, gap 6 | Open |
| Putting a tree back after a direct or bulk write: undo on an unprotected node, restoring a removed node, restoring a tree from an export. It needs an `import.tree` that updates | Proposal, sections 8 and 12 | Out of this epic's scope; not filed |
| `WebhookDispatcher`'s node filter matches by id prefix, not by descent (`integrations/violet-afd/src/webhooks/dispatcher.ts`, `matchesNodeFilter`). The filter is wrong for any tree whose ids do not follow their parents' | Proposal, section 3, gap 3 | Open; phase C1b does not use it |
| `node.delete` does not check for nodes that copy from the node it removes, and the resolver reads a copy's source without checking that it is live, so the copier keeps a value from a node nobody can open (`integrations/violet-afd/src/commands/node/delete.ts`, `foundations/violet/packages/core/src/engine/resolver.ts`). Reported by the second walk and not checked first-hand | Proposal, section 8 | Open |
| Outbound webhook HTTP delivery performs a pre-check DNS lookup in `assertWebhookUrlSafe` before `fetch` resolves the host again (TOCTOU DNS rebinding); pin validated IPs on outbound connections before A3 ([#3715](https://github.com/lushly-dev/afd/issues/3715)) exposes webhook registration over HTTP | [#3798](https://github.com/lushly-dev/afd/issues/3798) | Open |
| `endpoints/violet-service` records failed webhook attempts in `webhook_deliveries` with `nextRetryAt: null` because no retry scheduler runs there yet (and deadline-skipped deliveries with `attempts: 0` remain matched by `listDeliveries({ status: 'pending' })` until a retry sweep or distinct skipped status is added); `computeAffectedGraph` also duplicates `changes.impact`'s tree walk and scans `getOperations` per live node | Phase C1b review (2026-12-02) | Open |

## Session log

| Date | Change | Evidence |
| --- | --- | --- |
| 2026-11-30 | The plan, twelve scenario files, this file and the feature index row; a step's `scope` in `scripts/check-doc-scenarios.mjs` | [#3648](https://github.com/lushly-dev/afd/pull/3648) |
| 2026-12-01 | Audited all 120 blobs in `packages/api`, `packages/web`, `packages/figma`, `api/violet.js` and `vercel.json` at `lushly-dev/violet` `HEAD` (`c4e86635`, zero code drift since `59b4bfa6`, regex content scan via `gh api` found no real secrets, Vercel/Neon IDs, emails or private domains); recorded decisions 1, 2 and 6, retitled and updated [#3630](https://github.com/lushly-dev/afd/issues/3630) and [violet#140](https://github.com/lushly-dev/violet/issues/140#issuecomment-7332827009), and filed sub-issues [#3714](https://github.com/lushly-dev/afd/issues/3714) to [#3719](https://github.com/lushly-dev/afd/issues/3719) under [#3629](https://github.com/lushly-dev/afd/issues/3629) | [#3723](https://github.com/lushly-dev/afd/pull/3723); [violet#140](https://github.com/lushly-dev/violet/issues/140#issuecomment-7332827009); `pnpm verify`, `check-doc-lines.mjs`, `check-doc-links.mjs` |
| 2026-12-01 | Recorded Decisions 3–5 (accepted 2026-12-01), updated [#3633](https://github.com/lushly-dev/afd/issues/3633) (removed `needs:decision`), detached [#3635](https://github.com/lushly-dev/afd/issues/3635) from [#3629](https://github.com/lushly-dev/afd/issues/3629), synced [proposal](hosted-violet.proposal.md) §6/header, and triaged Phase A–C sub-issues [#3714](https://github.com/lushly-dev/afd/issues/3714)–[#3719](https://github.com/lushly-dev/afd/issues/3719) | [#3724](https://github.com/lushly-dev/afd/pull/3724); verified 2026-12-01 via `node scripts/issue-labels.mjs check 3629 3630 3631 3632 3633 3634 3635 3714 3715 3716 3717 3718 3719` (0 violations, 0 untriaged) and GraphQL sub-issue readback |
| 2026-12-01 | Phase A1 & A4 ([#3630](https://github.com/lushly-dev/afd/issues/3630)): imported `packages/api` at `59b4bfa6` as `endpoints/violet-service` (`@lushly-dev/violet-api`) under MIT with full provenance records; added migration `0005` (`constraints.disabled_reason`) and hardened `0002` legacy key upgrade, `ALLOW_DEV_API_KEY`, `createApp()` init, and validation errors; registered quarantined `violet-service` unit in `scripts/release/inventory.json`; un-skipped both hosted-migration tests; wired `violet.yml` (build, lint, unit tests, Postgres/Neon `stores` job with disposable-DB live HTTP test); promoted `hosted-violet` from `proposed/` to `active/` | [#3737](https://github.com/lushly-dev/afd/pull/3737); `pnpm check`, `pnpm test:violet`, `pnpm test:tooling`, live `postgres:17` Docker run (`violet-core` + `violet-afd` 908/908 `test:db`, `violet-api` 193/193) |
| 2026-12-02 | Phase C1a ([#3717](https://github.com/lushly-dev/afd/issues/3717)): `tokens-sync.yml` gets a daily `schedule` trigger (04:41 UTC, the setup node), pushes its branch only when the tokens differ from it and still opens a pull request when none is open; `CLI_NOT_PUBLISHED_NOTE` replaced by `CLI_PREVIEW_NOTE` and `CLI_INSTALL_SPEC` (`@lushly-dev/violet-cli@preview`); the transition notes, the CLI README and [#502](https://github.com/lushly-dev/afd/issues/502)'s first criterion corrected, and the snapshot install hints and the root changelog's Violet line | [#3784](https://github.com/lushly-dev/afd/pull/3784); `npm view` of all five Violet packages (`preview` = `0.3.0-preview.7`, first `0.3.0-preview.0` on 2026-11-16, `latest` = `0.0.0-bootstrap.0`) and the CLI's npm provenance (`release.yml` on `main`), read 2026-12-02; `cicd-templates.test.ts` and `cli.test.ts` (151 passed), the schedule assertion and the branch-and-pull-request test each seen failing without their change; review by Opus 5.5 and Gemini 4 Neon |
| 2026-12-02 | Phase A2 ([#3714](https://github.com/lushly-dev/afd/issues/3714)): the live gate on the running service in `violet.yml`'s `stores` job; the gate's verdict has a default-suite test (`test/live-gate-verdict.test.ts`); the default service suite leaves `test/live/` to its own config, and test discovery registers `gate.mjs` as that config's driver | [#3793](https://github.com/lushly-dev/afd/pull/3793); local `postgres:17` Docker run on 2026-12-02: `live:gate` green (2 cases up, both failing on a refused connection once stopped); planted a moved export route, a changed runtime path and a case that passes without the service, each failing the gate; `violet-api` 200/200 |
| 2026-12-02 | Phase B1 ([#3716](https://github.com/lushly-dev/afd/issues/3716)): keys stored with their node and origins (migration `0006`), `violet-key-create`, `violet-key-list` and `violet-key-revoke`, the root-key-only rule through the call scope, and a revoked key refused by the service | [#3806](https://github.com/lushly-dev/afd/pull/3806); scenario `02-list-and-revoke-keys` in `integrations/violet-afd/scenarios/hosted-keys.scenarios.test.ts`; `violet-afd` `test:db` 946/946, `violet-core` `test:db` 323/323 and `violet-api` 198/198 on a local `postgres:17` container on 2026-12-02 |
| 2026-12-02 | Phase F1 ([#3634](https://github.com/lushly-dev/afd/issues/3634)): `violet --from` repeats or takes a comma-separated list and reads every directory into one `import.tree` call, so parents, includes and aliases resolve across them; files are named by the directory as given (relative to the working directory), a file reached twice is read once, a value naming an existing path stays one directory, and read failures return a `CommandResult` with a suggestion; `cicd setup --tokens-dir` takes the list, with `package-lock.json` as the trigger for a directory under `node_modules` | [#3794](https://github.com/lushly-dev/afd/pull/3794); `pnpm verify` on the head merged with [#3806](https://github.com/lushly-dev/afd/pull/3806), `cli.test.ts` and `cicd-templates.test.ts` (a root-only command over several directories runs as the local root key, two-directory export with inherited and aliased values, duplicate id naming both paths, repeated and nested directories, a generated workflow run over a project and a shared base) |
| 2026-12-02 | Phases C1b ([#3718](https://github.com/lushly-dev/afd/issues/3718)) and C2 ([#3719](https://github.com/lushly-dev/afd/issues/3719)): `endpoints/violet-service` computes affected nodes by tree descent (plus transitive `includes` and `copy` edges) on writes and delivers signed webhook events recorded in `webhook_deliveries` (`src/webhooks.ts`, `test/webhooks.test.ts`, `test/migrations-postgres.test.ts`); `GET /api/v1/nodes/{id}/tokens` returns deterministic weak `ETag`, `Cache-Control: private, no-cache`, `Vary: X-API-Key` and `304 Not Modified` (`src/etag.ts`, `test/etag.test.ts`), CORS allows `If-None-Match` and exposes `ETag`, `violet-runtime` persists `ETag` and revalidates cached nodes with `If-None-Match` (`client-cache.test.ts`, `cache-indexeddb.test.ts`), and `test/live/service.live.test.ts` adds the live `304` and post-write revalidation case | [#3811](https://github.com/lushly-dev/afd/pull/3811); `violet-runtime` (169 passed), `violet-api` unit (216 passed), disposable `postgres:17` Neon proxy (4 passed) and `live:gate` (3 cases passed up, 3 refused down), `violet-provenance.test.mjs` (5 passed) |
