# Phase 8 specification: guides and the first consumer

Epic: [#4986](https://github.com/lushly-dev/afd/issues/4986) (sub-issue of [#1541](https://github.com/lushly-dev/afd/issues/1541)).

| Field | Value |
| --- | --- |
| Phase | 8, guides and the first consumer ([architecture section 9](../../architecture.md#9-phases)) |
| Owner | Repository owner approves, answering [section 10](#10-questions-for-the-owner) (Q1 to Q5); the phase 8 owning agent implements |
| Read first | [STATUS.md](../../STATUS.md); the [architecture](../../architecture.md) (sections 2, 4, 5, 6 and 9); the [proposal](../../proposal.md) ("Guides and tools for building your own" and "First proof"); the [decision log](../../decisions.md) (D15, D18, D19, D47 to D49, D54, D58, D63, D65 to D68, D106 to D109, D112, D128 to D140, D144, D148, D165 to D168, D174, D189 to D199, D237 to D239); [phase 6](../6-hosts/spec.md) (sections 7, 10.8, 11.5); [phase 7](../7-builder/spec.md) (sections 3.7, 5.3, 8, 11, 13, 19); [Mail status](../../../../../docs/features/active/mail/STATUS.md) and [app amendment](../../../plugins/mail/docs/app.amendment.md) (section 11) |
| Elevation | Exact pages, skill names, MCP methods, CLI scaffolds, schemas, files, error codes, tests, budgets and pull requests. An implementing agent needs no further design decision; where it finds one, it stops and amends this document by pull request |

## Status

- **Exited:** 2026-12-27; `--phase 8` exits 0 on manual runs on `main` at `d93e1b9b` ([the exit run](#phase-8-exit-2026-12-27)).
- **State:** **approved 2026-12-12** ([#4985](https://github.com/lushly-dev/afd/pull/4985), epic [#4986](https://github.com/lushly-dev/afd/issues/4986)), written 2026-12-12 after phase 7 exited on 2026-12-09 ([phase 7 exit run](../7-builder/spec.md#phase-7-exit-2026-12-09)), revised after two-model independent review (Gemini 4 Neon `high` + GPT-6.2 Astra `high`; [Review 2026-12-12](#review-2026-12-12)), and approved by the owner with [Q1 to Q5](#10-questions-for-the-owner) all answered **(a)** and recorded as **D240 to D243** in [decisions.md](../../decisions.md). Each step's state is its line in [STATUS.md](../../STATUS.md#8-guides-and-the-first-consumer).
- **Last verified:** 2026-12-12 against `main` at `819893c2`, the baseline before step 1, from this evidence read in the repository; the steps have since changed much of it, and the exit is verified by [the exit run](#phase-8-exit-2026-12-27):
  - **CLI scaffolds (`packages/cli/src/`):** `templates.ts:14-51,194-209,229-254` writes `manifest_version = 1` for `native`, `view` (frame HTML, building via `vite build --mode main && vite build --mode handlers`) and `mounted` only, with no v5 worker-view scaffold and no document-type scaffold, and emits caret devDependencies (`vite`, `vitest`, `typescript`, `@types/node`); `app-new.ts:31` defaults `--dep-spec` to `'workspace:*'`; `cli.ts:35-102` exposes `app new|check|pack`, `deployment check|write`, `plugin check|pack`, `pack check` and `copilot key set`.
  - **Test kit (`packages/testing/src/`):** `index.ts:101-191` (`createAppTestKernel`) writes `'<!doctype html>'` for `manifest.view.handlers` and `ui.resources[].path` (lines 136-141) and explicitly refuses `kind === 'mounted'` with `MOUNT_TRANSPORT_UNAVAILABLE` (line 114); `createFixturePorts` (`packages/kernel/src/testing-probe.ts:245-331`) lacks `openHandlerWorker`, so `packages/kernel/src/apps/index.ts:494` refuses v5 worker apps with `APP_WORKER_UNAVAILABLE`; `scaffold.test.ts:17,26` tests `native` and `view` only, symlinking `node_modules` for offline Vitest runs; `index.ts:28-33` exports `gradeAffordance`.
  - **Manifest catalogs & schemas (`packages/manifest/`):** `src/catalogs.ts:35-180` holds `SURFACE_CATALOG_V1` (22 surfaces), `GRANT_CATALOG_V1` (11 grants), `COMPOSITIONS_V1` (7 compositions, 2 served: `console`, `list-detail`); `src/core-rules.ts:375-394` enforces `skill.name === plugin.id || skill.name.startsWith(plugin.id + '-')` and path-tail equality; `src/document-rules.ts:164-170,244-291` requires `store` grant (`:254-264`), `content_version` and `instance_commands` for non-kit document types and permits kit types on any non-mounted kind; `schemas/server.v1.json`, `deployment.v4.json`, `deployment.v5.json`, `projection.v4.json` and `projection.v5.json` are closed (`additionalProperties: false`); `src/check-projection.ts:56-63,171-200` (`hostAdmitted`) validates `host` keys by hand and `src/host.test.ts:193` holds schema parity. `cli/src/file-rules.ts:175-187,231-235` checks `SKILL.md` presence via `checkPath` without rejecting internal symlinks or checking non-`SKILL.md` files/frontmatter; `cli/src/tree.ts:54` reads UTF-8 with lossy replacement (`readFile(..., 'utf8')`); `deployment/src/tree.ts:83-94,104-110` (`listCopy`) follows internal symlinks; `deployment/src/deployment.ts:746` copies packed apps into `site/apps/<instance>/`.
  - **Skills in the repository:** `skills/exports.json` lists `loam-design` (18,180 B + 5 references, `worker-views.md` 6,468 B), `loam-sdk` (9,328 B, worker apps only) and `loam-builder` (4,619 B) under `profiles.afd.local`. `pnpm check:skills` reports **7,298 of 7,300** description characters across 29 skills (2 characters of headroom). `kernel/src/copilot/builder.test.ts:179-183` pins `builder-preamble.ts` equal to `.claude/skills/loam-sdk/SKILL.md`, `loam-design/references/worker-views.md` and `loam-builder/SKILL.md` within 24 KiB; `.github/workflows/loam.yml` and `scripts/affected/scope.mjs` do not watch `.claude/skills/loam-*` or `endpoints/loam/docs/guides/**`.
  - **MCP endpoints, auth and AFD skills support:** `packages/server/src/skills.ts` (`SkillCatalog`, `SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills'`, `DIGEST_META_KEY = 'dev.afd/digest'`) and `packages/server/src/resources.ts:410-508` implement `spec/mcp-resources.md` S1–S8 for Node MCP servers (`node:crypto`, `node:fs/promises`): `SkillCatalog` is immutable at construction (`skills.ts:5`), enforces globally unique frontmatter `name` across prefixes (`skills.ts:360-366`), validates frontmatter/URIs (`skills.ts:261-304`), and `skillFromDirectory` follows internal symlinks (`skills.ts:474-483`). `resources.ts:418` checks bearer/scopes (`credentials`) inside `guarded(...)` (`resources.ts:445-478`) without running command middleware; Loam checks active agent connection at `packages/identity/src/mcp.ts:163` (`principalOf`) and enforces workspace membership in command middleware at `packages/kernel/src/server/principal-gate.ts:90-99` (`decideAccess`). `packages/server/src/server.ts:134` defaults `bootstrap` to `false` (no `afd-help`). `packages/server/src/entry-points.test.ts:226-310,543-564` enforces `DIRECT_BUDGETS` (including `every-export`) on `@lushly-dev/afd-server/direct`. `packages/host/src/mcp.ts:475-490` calls `createMcpHandler` with no `skills` option; `packages/host/src/host.ts:539` serves `<data>/public/site/` anonymously. `packages/kernel/src/inbound/index.ts:6,123,298,404-423` uses `INBOUND_PROTOCOL_VERSION = '2024-11-05'`, returns `-32601` for `server/discover`, disables bootstrap (`afd-help`), and answers `initialize` (`capabilities: { tools: {} }`), `ping`, `tools/list` and `tools/call` only. `packages/desktop/src-tauri/src/site.rs:1-120` serves exact paths with no directory listing and blocks `mounts.json` / `desktop-state.json`; `packages/desktop/src-tauri/src/materialize.rs:633,681,777` emits projection **v4** and copies regular package files verbatim; `packages/desktop/src-tauri/src/desktop_state.rs:50` uses `#[serde(deny_unknown_fields, rename_all = "camelCase")]`; `packages/web/src/ports.ts:135` reads unbounded text unless passed `{ maxBytes }`.
  - **Existing guides and README:** `endpoints/loam/docs/guides/` holds `deploy.md` (phase 6) and `desktop-store.md` (phase 6 10.5, containing 3 unmarked shell fences); `endpoints/loam/README.md:23-40` still reports phases 3 to 6 as in progress and phase 7 as not started.
  - **First consumer (local desktop Loam, Mail first):** `endpoints/loam/plugins/mail/loam-plugin.toml` declares `mail` + `mailapp` + `loam-mail` (`http-service`, `mode = "approver"`, `tasks = true`), with a placeholder SHA-256 for `darwin-arm64`; `packages/desktop/src-tauri/src/plugins_cli.rs:53-61` and `materialize.rs:493-520` require a plugin bundle (`loam-plugin.toml` / `.loam-plugin`, `[engine]` optional) for `loam-desktop plugin install`; `packages/desktop/src-tauri/src/engine_run.rs:94` strips environment variables via `apply_clean_env` and `plugins_engine.rs:219` rejects `test-doubles` binaries without debug admission; `docs/features/active/mail/STATUS.md` records phases B to E, F0 to F7k, F8 (MCP Tasks, `#4075`) and F9a (`loam-batch-review`, `#4076`) merged, with F9b in review and F7l–F7m (HTML content frame, N1) unbuilt; `packages/desktop/test/mail.test.ts` runs `P5-A9`, `A-T5`, `A-T7`, `A-T11` and `A-T14` through a CLI-written deployment, not a `.loam-plugin` archive installed in managed mode.
  - **Bundles and inventory:** `web/scripts/budget.mjs` sets `jsMinified: 374_050`, `jsGzip: 112_170`, `inboundMinified: 46_110` (measured `45,197`), `copilotBuilderMinified: 22_820` (measured `22,452`); every `@lushly-dev/loam-*` package is `private: true` (D112), and every unit listed in `scripts/release/inventory.json` is quarantined (`loam-renderer` is private and not listed in the inventory).
- **Done:** steps 1 to 6 and the exit; prerequisites (phases 0 to 7) all exited on `main`; the first consumer's generic-needs ledger is recorded in [STATUS.md](../../STATUS.md#8-guides-and-the-first-consumer).
- **Not done:** nothing the exit needs; the open items are the [follow-ups](#11-follow-ups).
- **Follow-ups:** [section 11](#11-follow-ups).

## What this phase serves

The architecture's phase 8 row ([section 9](../../architecture.md#9-phases)):

> **Goal:** Authoring skills and guides; the local, individual Loam on the desktop as the first consumer, the hosted collaboration Loam following when it starts (D128, D133; until 2026-11-16, the Lushly support application).
>
> **Exit criterion:** A newcomer builds and loads an app from the guide alone and from the builder alone; the local Loam runs with its own apps, mail first (D135), and no change to Loam.
>
> **The specification must settle:** Guide structure; which skills the shell emits; the generic needs the first consumer surfaced, recorded in the status.

| Principle / Decision | How phase 8 serves it |
| --- | --- |
| Principle 16; D19, D128, D133, D135 | Proves the local, individual desktop Loam with Mail first and a second app beside it, with zero edits to Loam's core packages; records every generic need surfaced in `STATUS.md`; keeps the hosted collaboration Loam seam clean for Lushly's repository |
| Principle 17; D15 (AFD first) | Emits skills using AFD's `io.modelcontextprotocol/skills` extension (`spec/mcp-resources.md`, `SkillCatalog`), adding an `authorize` hook on resource/skill handlers and a browser-safe `@lushly-dev/afd-server/direct-skills` subpath rather than inventing a Loam-only wire shape |
| Principle 19; D48 | `quickstart-app.md` and `loam app new` start every app on the console as its first UI before adding custom views |
| Principle 20; D47, D49, D195, D199 | Proves the builder-only newcomer path (Trial B) and `quickstart-builder.md` (`P8-G4`) alongside the repository path (`quickstart-app.md`, Trial A), while preserving D199's rule that stored artifacts never declare `skills[]` and never inject prompt prose into emitted skills |
| D54, D65, D109, D144, D165–D168 | Proves Mail via `.loam-plugin` managed-mode desktop install (`host-setup` / `loam-desktop plugin install`), one-way plugin boundaries (`pnpm check:boundaries`), and deployer-curated skill emission only (never silently injecting app skills into the copilot system prompt) |
| D112 | Nothing publishes in phase 8 without the owner's release step (Q4) |

### Carried from earlier phases, answered here

| From | What it asks | Answered in |
| --- | --- | --- |
| Architecture §9, phase 8 | Guide structure; which skills the shell emits; generic needs surfaced by the first consumer | Sections [2](#2-skills-authoring-and-shell-emitted-d240-d241), [3](#3-the-guide-set-and-generated-references-d242) and [4](#4-first-consumer-local-desktop-loam-with-mail-first-d128-d133-d135-d243) |
| Proposal, "Guides and tools" | `app new` scaffolding for native, sandboxed view, mounted server and document type; authoring skills for apps, surfaces and compositions in `skills/exports.json`; shell emits skills for installed apps | Sections [1](#1-scaffolds-test-kit-and-orientation), [2](#2-skills-authoring-and-shell-emitted-d240-d241) and [3](#3-the-guide-set-and-generated-references-d242) |
| Phase 7 follow-up (2026-12-07, step 9) | `.claude/skills/loam-*` sources are not watched by `loam.yml` or `scripts/affected`, so a skill edit can leave `builder-preamble.ts` stale | Section [2.1](#21-repository-authoring-skills-d240-q2) and step 2 |
| Phase 7 follow-up (2026-12-07, step 10) | `app-export` names SDK peer `*` and Vite `^8.3.0`; clarify what an author depends on while packages stay quarantined | Section [1.2](#12-dependencies-while-quarantined-and-offline-toolchain-setup-d112-q4) and Q4 |
| Mail proposal (L1–L8) & app amendment (N1–N6) | Record every generic shell need the first consumer surfaced and its disposition in Loam's `STATUS.md` | Section [4.1](#41-generic-shell-needs-surfaced-by-the-first-consumer) and [STATUS.md](../../STATUS.md#8-guides-and-the-first-consumer) |

## Trajectory refresh

Refreshed 2026-12-12 for the rows phase 8 depends on. **Nothing found changes the architecture.**

| Row | Checked against | Finding on 2026-12-12 | Effect on phase 8 |
| --- | --- | --- | --- |
| W13, Agent Skills & MCP Skills | `spec/mcp-resources.md`, `packages/server/src/skills.ts` & `resources.ts` (`#615`), Umbel phase 7 spec D254 (approved 2026-12-10) | `io.modelcontextprotocol/skills` (SEP-2640) is implemented in `@lushly-dev/afd-server` (`SkillCatalog`, `skills/list`, `skills/get`, `skill://<path>/<file>` with `dev.afd/digest`). `SkillCatalog` is static per boot and requires globally unique frontmatter `name` even across path prefixes (`skills.ts:360-366`); `resources.ts:418` does not run command middleware | Loam reuses AFD's `SkillCatalog` on `loam-host` (static per boot, deduplicated by `(plugin.id, skill.name)`, stored outside `public/site/`), adds an `authorize` hook inside `resources.ts`'s shared `guarded(...)` wrapper for live `connectionOf` + `membershipOf` admission, and adds `@lushly-dev/afd-server/direct-skills` for desktop inbound MCP (2.2) |
| W14, Platform migration quarantine | `scripts/release/inventory.json`, `endpoints/loam/packages/*/package.json` | Every `@lushly-dev/loam-*` package remains `private: true` (quarantined in `inventory.json`; `loam-renderer` unlisted; D112) | Guides use workspace / `--dep-spec` paths cleanly with offline toolchain setup and avoid dead registry install commands (1.2, 3.3, Q4) |
| W36, Server Cards & AI Catalog | `endpoints/loam/packages/host/src/discovery.ts`, Umbel phase 7 W21–W22, `#4909` | SEP-2127 server card and AI Catalog v0.9 (`specVersion: "0.9"`) remain current; Loam's catalog now says `"0.9"` ([#4909](https://github.com/lushly-dev/afd/issues/4909), [#5025](https://github.com/lushly-dev/afd/pull/5025)). Public discovery documents expose no app or skill names | Emitted skills live strictly behind authenticated MCP endpoints (`<base>mcp`, `loam-inbound`) and outside `public/site/`, never on public discovery or static file routes (2.2, T1) |
| W1 & W3 (D174) | `endpoints/loam/docs/decisions.md` (D174, D185, D189) | Scoped custom element registries floor is Chromium 146, Firefox 159, Safari 26 (desktop WebKitGTK keeps polyfill); outside-authored views run in a worker (`runtime = "worker"`) | `app-kinds.md` states the exact support floor, trust lines and worker vs frame rule |
| Other watchlist rows | Not re-checked | Phases 0 to 7 refreshes stand; none bears on guides, emitted skills or the local desktop proof | None |

## Terms

Entered the [glossary](../../architecture.md#12-glossary) on approval (2026-12-12):

- **Shell skill:** an internal collector classification for a skill shipped by Loam itself (e.g. `use-loam`), emitted on authenticated MCP endpoints beside installed apps' skills (2.2; not a wire field in `spec/mcp-resources.md`).
- **App skill:** an internal collector classification for a skill declared under `[[skills]]` in a deployer-installed app manifest (path `<plugin.id>/<skill-name>`), emitted by the shell (2.2; not a wire field in `spec/mcp-resources.md`).
- **Guide:** a page under `endpoints/loam/docs/guides/` whose runnable command blocks are executed by the guide-walk test (3.1, 3.3).
- **Newcomer trial:** a scripted, read-only-bounded test in which two fresh agents build and load an app using only the guide (Trial A) or only a running Loam builder (Trial B), with no access to Loam's source code (6.2).

## 1. Scaffolds, test kit and orientation

Dry-reading the existing CLI and test kit against the newcomer path uncovered four gaps that must land before the guide is written so the guide teaches clean commands rather than workarounds.

### 1.1 `loam app new` (`packages/cli/src/templates.ts`, `app-new.ts`, `cli.ts`, `commands.ts`)

Extend `loam app new` without breaking existing invocations (`--kind native|view|mounted` stays valid):

```sh
loam app new <id> --kind native|view|mounted [--runtime frame|worker] [--document-type none|native|kit-text|kit-table] [--dir <dir>] [--dep-spec <spec>]
```

| Flag combination | Manifest version | What it scaffolds |
| --- | --- | --- |
| `--kind native` (default `--document-type none`) | `5` | Native ES module (`src/app.ts`, `vite.config.ts`, `vitest.config.ts`, `tsconfig.json`, `tsconfig.browser.json`, `schemas/<id>-ping.input.json`, `test/app.test.ts`). No `ui` so the console is its first UI (D48) |
| `--kind native --document-type native` | `5` | Adds `[[grants]]` for `documents` and `store` (required by `document-rules.ts:164-170,254-264`), a `[[ui.documents]]` entry (`content_version = 1`, `editor`, `binding`, `content_schema`, `blank` template, starter `instance_commands` `<id>-content-get` and `-set`), starter editor element in `src/editor.ts`, and a `document-create` + `replay()` case in `test/app.test.ts` |
| `--kind view` (default `--runtime frame`) | `5` | Existing single-file HTML frame view (`[view] handlers = "dist/handlers.html"`, `src/handlers.ts`, `src/handlers.html`, `src/main.html`, `vite.config.ts`, `vitest.config.ts`; `package.json` `build` runs `vite build --mode main && vite build --mode handlers`) |
| `--kind view --runtime worker` | `5` | Worker app matching `app-export`'s layout (phase 7 §5.3 & §11.1): `[view] runtime = "worker"`, `handlers = "dist/handlers.js"`, `[[ui.resources]]` `dist/view.js`, `src/handlers.js`, `src/view.js`, `vite.config.js`, `vitest.config.ts`, `tests/affordance.json` (valid starter prompt), `test/app.test.ts` (kernel + `gradeAffordance` stub) |
| Any non-mounted kind with `--document-type kit-text\|kit-table` | `5` | Adds a v5 kit document type (`editor = { kit = "text" \| "table" }`, with a valid flat `row_schema` for `table`, valid on `native`, `view/frame` and `view/worker` per `document-rules.ts:244-291`) and `documents` grant, plus a `document-create` / `document-content-set` test case |
| `--kind mounted` | `5` | Mounted server manifest (`[mount] prefix`, `transport = "http"`), `package.json` (`check`, `pack` only), `README.md` |

Validation rules (fail closed before writing any file):
- `--runtime` is refused with `CLI_USAGE` unless `--kind view`.
- `--document-type native` is refused with `CLI_USAGE` unless `--kind native`.
- `--document-type kit-text` and `kit-table` are refused with `CLI_USAGE` when `--kind mounted`.
- Every non-mounted scaffolded directory passes `loam app check .`, its `package.json` `build` script, `loam app pack . --out dist/package`, and `vitest run` out of the box; a `mounted` scaffold passes `loam app check .` and `loam app pack . --out dist/package`.

### 1.2 Dependencies while quarantined and offline toolchain setup (D112, Q4)

While every `@lushly-dev/loam-*` package remains `private: true` under D112:
- `loam app new` keeps `--dep-spec` defaulting to `workspace:*` for monorepo apps, and supports `--dep-spec 'link:<abs-path-to-loam-packages>/{unit}'` (`templates.ts:174`) for directories outside the monorepo on the same machine.
- Because `templates.ts:205-208` also emits devDependencies (`vite`, `vitest`, `typescript`, `@types/node`), offline CI tests (`P8-G1`, `P8-G3` `guide-walk`, `P8-G4` export check) and Trial A's isolated scratch workspace supply those devDependencies offline via the workspace's preinstalled `node_modules` symlink or local pnpm store (`--offline --store-dir`), matching `packages/testing/src/scaffold.test.ts:26` — zero network fetches in CI.
- `quickstart-app.md` uses a clean directory outside `endpoints/loam/` with `--dep-spec`, proving that a newcomer's app lives outside Loam's source tree and compiles against built `@lushly-dev/loam-*` packages with zero edits to Loam.
- If the owner selects option (b) on [Q4](#q4-scope--publishing-author-facing-lushly-devloam--packages-vs-staying-quarantined-d112), the default switches to the published caret range once those packages (and their required workspace runtime dependencies: `loam-kernel`, `loam-deployment`, `loam-theme`, `loam-renderer`, etc.) release.

### 1.3 `createAppTestKernel` for v5 worker apps (`packages/testing/src/index.ts`, `packages/kernel/src/testing-probe.ts`)

Today `createAppTestKernel` populates `files` with `'<!doctype html>'` (`index.ts:136-141`), and `createFixturePorts` (`kernel/src/testing-probe.ts:245-331`) omits `openHandlerWorker`, causing `kernel/src/apps/index.ts:494` to refuse every `view.runtime === 'worker'` app with `APP_WORKER_UNAVAILABLE`. Step 1 closes both:
- `createAppTestKernel` accepts either `definition: AppDefinitionV1` (native and frame views) or `workerHandlers: WorkerHandlersV1` (exported by `@lushly-dev/loam-sdk/remote`, `sdk/src/remote-runtime.ts:156`) for `manifest.view?.runtime === 'worker'`. Mounted manifests keep returning `MOUNT_TRANSPORT_UNAVAILABLE` (`testing/src/index.ts:114`).
- `createFixturePorts` gains an in-process `openHandlerWorker` adapter (mirroring `inProcessFrame` in `testing-probe.ts`, wiring a `MessageChannel` to `serveWorkerHandlers` in process), and `createAppTestKernel` populates `.js` stub files (`''`) for worker apps' `handlers` and `ui.resources[].path`.
- `packages/testing/src/scaffold.test.ts` expands from `['native', 'view']` to test every scaffold shape with its applicable checks (`native`, `native + document-type`, `view/frame`, `view/worker`, `view/worker + kit-table`, and `mounted`).

### 1.4 `endpoints/loam/README.md`

Update `endpoints/loam/README.md` so its status section accurately reflects exited phases 0 to 7, links directly to `docs/guides/README.md` and `docs/STATUS.md`, and removes stale text stating that phases 3 to 6 are still being built.

## 2. Skills: authoring and shell-emitted (D240, D241)

This section settles the architecture's required item **"which skills the shell emits"** and aligns repository authoring skills with the guide set.

### 2.1 Repository authoring skills (D240, Q2)

| Skill | Audience | Status | Budget note |
| --- | --- | --- | --- |
| `loam-design` | Chrome, kit, native/view authors | Existing (`.claude/skills/loam-design/SKILL.md` + 5 references, `worker-views.md` in builder preamble) | Unchanged |
| `loam-sdk` | Builder drafts & v5 worker apps | Existing (`.claude/skills/loam-sdk/SKILL.md`, 9,328 B) | Stays lean: bundled into `builder-preamble.ts` (<= 24 KiB, `copilotBuilderMinified`) |
| `loam-builder` | Driving Loam's in-shell builder loop | Existing (`.claude/skills/loam-builder/SKILL.md`, 4,619 B) | Stays in `builder-preamble.ts` |
| `loam-apps` | Repository app & plugin authors (native, frame view, mounted, document types, surfaces, compositions, test kit, `.loam-plugin`) | **New** (`.claude/skills/loam-apps/SKILL.md`, added to `skills/exports.json` `profiles.afd.local`) | Not in `builder-preamble.ts` (`copilotBuilderMinified` +0 B). `pnpm check:skills` currently sits at **7,298 / 7,300** description chars (2 chars headroom); step 2 funds `loam-apps` (~220 chars) by trimming ~220 chars from verbose existing `profiles.afd.local` descriptions (keeping `listingBudget` at `7,300` so agent listing overhead does not grow), or raises `listingBudget` only if trimming would harm trigger accuracy (Q2) |

Rules keeping skills and guides true to the code:
1. `loam-apps` stays concise (< 8 KiB) and links to `endpoints/loam/docs/guides/` rather than duplicating reference tables; a test (`packages/testing/src/skills-links.test.ts`, row `P8-S1`) asserts every guide path it links exists and every CLI subcommand it names matches `cli.ts`'s `SUBCOMMANDS`.
2. **CI watch fix (phase 7 follow-up of 2026-12-07):** `.github/workflows/loam.yml` watches `.claude/skills/loam-sdk/**`, `.claude/skills/loam-builder/**`, `.claude/skills/loam-design/references/worker-views.md`, `.claude/skills/loam-apps/**` and `endpoints/loam/docs/guides/**`. In `scripts/affected/scope.mjs` (using `ownTests: true` with **no** `except: PROSE`):
   - builder preamble sources (`loam-sdk/SKILL.md`, `loam-builder/SKILL.md`, `loam-design/references/worker-views.md`) map to `@lushly-dev/loam-kernel` (`ownTests: true`, running `builder.test.ts` without selecting dependents);
   - `.claude/skills/loam-apps/` and `endpoints/loam/docs/guides/` map to `@lushly-dev/loam-testing` (`ownTests: true`) and `endpoints/loam/docs/guides/quickstart-builder.md` also maps to `@lushly-dev/loam-web` (`ownTests: true`), deliberately **not** mapping to `@lushly-dev/loam-cli` (which `loam.yml:144` lists in the `hosted` gate) so guide and skill edits do not open the frozen hosted lane unnecessarily.

### 2.2 Which skills the shell emits over MCP (D241, Q1)

Both authenticated MCP surfaces of Loam — the hosted server (`<base>mcp`, `@lushly-dev/loam-host`) and the desktop inbound endpoint (`loam-inbound`, `@lushly-dev/loam-kernel/inbound`) — emit skills via AFD's `io.modelcontextprotocol/skills` extension (`spec/mcp-resources.md`, S1 to S8): `skills/list`, `skills/get`, `resources/list` and `resources/read` for `skill://` URIs carrying `dev.afd/digest`. Wire entries are strictly S3's `{ uri, frontmatter, resources }` (no extra `origin` wire property).

#### What is emitted

| Collector class (internal) | Skill path (`skill://<path>/...`) | Source | Emitted by default? |
| --- | --- | --- | --- |
| Shell skill | `use-loam` | Bundled from `endpoints/loam/packages/kernel/src/skills/use-loam/SKILL.md` (checked against its source in unit tests): explains `tools/list` (and `afd-detail` where exposed; neither `<base>mcp` nor `loam-inbound` enables `afd-help` bootstrap per `server.ts:134` and `inbound/index.ts:298`), `dev.loam/scope` in `_meta`, autonomy (`CONFIRMATION_PENDING`, `confirmation-get`, `confirmation-withdraw`), and `dev.loam/labels` untrusted content markers | **Yes** (when emission is on, the default) |
| App skill | `<plugin.id>/<skill-name>` | `[[skills]]` entries in packed **deployer-installed** apps (`source: 'deployment' | 'host'`, kinds `native`, `view`, and `mounted` whose local manifest declares `[[skills]]`) | **Yes** (static per deployment boot; see deduplication rule below) |
| Authoring skills (`loam-sdk`, `loam-builder`, `loam-apps`, `loam-design`) | — | Repository / builder copilot preamble only | **No** by default on runtime MCP endpoints (Q1) |

#### What is NEVER emitted (trust boundary)

1. **Stored artifacts (`source: 'artifact'`):** D199 (`ARTIFACT_MANIFEST_KEYS`) already refuses `[[skills]]` on drafts and published worker apps; the skill collector additionally skips any app whose `source === 'artifact'`, fail-closed.
2. **Remote mounted servers' own MCP skills:** Loam never proxies or re-emits `skills/*` from a remote mounted MCP server (`D144`: mounted servers are untrusted content). Only `[[skills]]` files bundled in the deployer's local packed `mount/` manifest (reviewed and accepted by the deployer or desktop `host-setup` consent) are eligible.
3. **Unauthenticated or public routes (`T1`):**
   - `<base>mcp/server-card`, `/.well-known/ai-catalog.json` and `<base>mcp/agents.md` never expose skill contents or installed app skill names.
   - **Hosted skill files stay strictly outside `<data>/public/site/`:** `packages/host/src/host.ts:539` serves everything in `<data>/public/site/` without MCP authentication. Therefore, for `--host hosted`, `loam deployment write` omits declared `[[skills]]` directories from `<data>/public/site/apps/<instance>/` and writes validated skill files into a private host-only directory `<data>/skills/<instance>/` (mode `0700`, never served by `serveSite`). `P8-S2` verifies that anonymous `GET /apps/<instance>/skills-index.json` and `GET /apps/<instance>/<skill.path>/SKILL.md` return `404`.
4. **Revoked members and disconnected agents (`T7`):** AFD's `packages/server/src/resources.ts:418` validates bearer tokens and scopes (`credentials`) inside its shared `guarded(...)` wrapper without invoking command middleware. On Loam's command path, `packages/identity/src/mcp.ts:163` (`principalOf`) only checks agent standing (`connectionOf`) and mints a `KernelPrincipalV1` with `role: null` (empty `membership.members`) when `membershipOf` is `null`, relying on downstream command-middleware `decideAccess` ("line 0", `kernel/src/server/principal-gate.ts:90-99`) to reject non-members — and `resources.ts` handlers never run `decideAccess`. Therefore:
   - Step 3a adds an optional `authorize?: (credentials: Credentials) => Promise<{ ok: true } | { ok: false; code: string; message: string }>` hook to `createMcpHandler` / `resources.ts`, invoked inside `resources.ts`'s shared `guarded(...)` wrapper (`resources.ts:445-478`) so all six handlers (`skills/list`, `skills/get`, `resources/list`, `resources/templates/list`, `resources/read`, and `resources/directory/read`) are gated uniformly.
   - Step 3b wires `loam-host`'s `authorize` hook in `packages/host/src/mcp.ts` to check **both** live agent standing (`connectionOf` with `status === 'active'`, else `AGENT_NOT_CONNECTED`) and live workspace membership (`membershipOf !== null`, else `WORKSPACE_NOT_MEMBER`) directly against the store without minting a principal in `PrincipalRegistry`, so a removed workspace member or disconnected agent loses skill and resource access immediately even while its JWT has not yet expired (`P8-S2`).
5. **No silent copilot prompt injection (`T8`):** Emitted app `[[skills]]` are **not** automatically injected into the in-shell copilot's system prompt (`copilot/src/context.ts:110`), because `packages/desktop/src-tauri/src/plugins.rs:155` discloses identity, kind and grants at install consent without disclosing skill prose. The in-shell copilot continues to use Phase 5's explicit agent packs (`late/packs.ts:457`, with active-scope and enabled checks); optional copilot adoption of app `[[skills]]` waits for an explicit consent-UI follow-up ([section 11](#11-follow-ups)).

#### Names, multi-instance deduplication, pre-copy validation, bounds and error codes

- **Reserved names (`SKILL_NAME_RESERVED`):** `packages/manifest/src/core-rules.ts` refuses `skills[].name === 'use-loam'` and any `skills[].name` starting with `'loam-'` with `SKILL_NAME_RESERVED`, preventing `plugin.id = "use"` from declaring `use-loam` or `plugin.id = "loam"` from shadowing shell skills.
- **Multi-instance uniqueness (`SkillCatalog` S2 rule):** `packages/server/src/skills.ts:360-366` requires every skill's frontmatter `name` to be unique across a catalog even under different prefixes, and `core-rules.ts:377` already scopes each app's `skill.name` to `plugin.id` (`<id>` or `<id>-<name>`). Therefore:
  - When a deployment lists multiple instances of the same app (e.g. two mounted Umbel instances `work` and `personal` sharing `plugin.id = "umbel"` and `skill.name = "umbel-guide"`), the collector emits that skill **once** under path `<plugin.id>/<skill-name>` if all instances' skill files have identical SHA-256 digests.
  - If two deployed packages declare the same `skill.name` with differing file bytes, `loam deployment check` refuses with `DEPLOYMENT_SKILL_CONFLICT` (D66), and at runtime the collector drops the conflicting app skill fail-closed and logs a warning rather than crashing boot.
- **Static catalog per boot:** Matching `packages/server/src/skills.ts:5` and `resources.ts:491-504`, the emitted `SkillCatalog` is built once at host boot from the deployment's non-artifact apps and holds zero workspace or project data. (Hosted `tools/list` uses the fixed `HOSTED_MCP_COMMANDS` allow-list, and apps disabled via `workspace-app-update` remain listed as disabled in `kernel.ts:410`; the static skill catalog likewise reflects the booted deployment without mutating per request.)
- **Pre-copy symlink rejection, strict UTF-8, frontmatter validation and bounds (`T4`):**
  - Because `packages/cli/src/tree.ts:54` uses lossy `readFile(..., 'utf8')` and `packages/deployment/src/tree.ts:83-94,104-110` (`listCopy`) follows internal symlinks before `deployment.ts:746` copies packages into the site, every source reader — `packages/cli/src/file-rules.ts` (`skillFindings`), `packages/cli/src/tree.ts`, `packages/cli/src/app-pack.ts`, `packages/deployment/src/tree.ts` (`deployment check` and `deployment write`, covering prepacked packages that arrived outside `loam app pack`), `packages/desktop/src-tauri/src/materialize.rs`, and `packages/host/src/mcp.ts`'s collector (walking `<data>/skills/` with `lstat`, never calling `skillFromDirectory` on untrusted trees) — must:
    1. Reject **any** symlink on any path component inside a declared skill directory via `lstat` (`SKILL_SYMLINK_REFUSED`);
    2. Decode every regular file from raw bytes with `new TextDecoder('utf-8', { fatal: true })` (`SKILL_INVALID_UTF8`) and measure `byteLength`, never UTF-16 `.length`;
    3. Enforce **64 KiB per file**, **16 files per skill**, **8 skills per app**, and **256 KiB total emitted catalog** (`SKILL_LIMIT_EXCEEDED`);
    4. Validate AFD's `SkillCatalog` rules (`packages/server/src/skills.ts:261-304`: valid frontmatter `name`/`description`, `name === lastSegment(path)`, valid relative resource URIs) at `loam app check`, `loam app pack`, and `loam deployment check` time (`SKILL_FRONTMATTER_INVALID`).
  - **Deterministic aggregate-cap handling at runtime:** the collector always admits `use-loam` first, then sorts candidate app skills by `<plugin.id>/<skill-name>` in ascending UTF-8 byte order, admitting each skill whole while the running total stays `<= 256 KiB` and dropping any overflowing or invalid skill fail-closed with a warning (never dropping `use-loam`, never crashing boot).

#### Desktop skill index generation, closed schemas and runtime validation

Because `packages/desktop/src-tauri/src/site.rs` serves exact paths with no directory listing and blocks `mounts.json` and `desktop-state.json`, and because a package-supplied index cannot be trusted (`plugin_archive.rs:1122`, `materialize.rs:777`):
1. **Host-generated `skills-index.json` (never trusted from an incoming package):** `loam deployment write --host desktop` (for CLI-managed deployments) and `packages/desktop/src-tauri/src/materialize.rs` (for managed-mode installs) **generate** `skills-index.json` (`{ version: 1, skills: [{ name, path, files: string[] }] }`, UTF-8-sorted relative paths) directly from the staged, validated app directory's `app-manifest.json` `[[skills]]` roots — overwriting/ignoring any `skills-index.json` present in the incoming package — after rejecting symlinks and enforcing UTF-8 and byte/count limits. Existing packs that lack a `skills-index.json` (such as `hello-guide`) automatically receive one when materialized; if an already-materialized directory lacks `skills-index.json` (`404`), the webview treats it as zero skills.
2. **Webview runtime defense-in-depth:** `packages/kernel/src/inbound/` (using `ports.fetchText(url, { maxBytes: 65_536 })`, never unbounded `web/src/ports.ts:135`) validates `skills-index.json` before fetching any skill file: every entry's `name` and `path` must match an entry declared in the app's validated `app-manifest.json` `[[skills]]` (refusing undeclared skills and `SKILL_NAME_RESERVED`), every path in `files[]` must be relative with no empty, `.`, `..`, or backslash segments and stay inside `skill.path`, every fetched file uses `{ maxBytes: 65_536 }`, and the 16-file/8-skill/256 KiB caps are re-enforced. An invalid index fails closed (`SKILL_INDEX_INVALID`, logged as a warning, emitting zero skills for that app). `P8-S3` tests tampered `skills-index.json` (`../` traversal, undeclared skill, reserved name, oversized file).
3. **Closed schema updates and v4/v5 parity (exact):**
   - `packages/manifest/schemas/server.v1.json`: add optional top-level `skills: { type: "object", properties: { emit: { type: "boolean" } }, additionalProperties: false }` (default `{ emit: true }`).
   - `packages/manifest/schemas/deployment.v4.json` AND `deployment.v5.json`: add optional `skills: { type: "boolean" }` under `#/$defs/host` (`[host] skills`, default `true`).
   - `packages/manifest/schemas/projection.v4.json` AND `projection.v5.json`: add optional `skills: { type: "boolean" }` under `#/$defs/host` (`host.skills`), emitted by `deployment/src/deployment.ts` and `packages/desktop/src-tauri/src/materialize.rs` (which emits projection v4 at `:681`) **only when `false`**, so existing `generation` hashes and golden fixtures remain byte-for-byte unchanged under the default (`true`).
   - `packages/manifest/src/check-projection.ts` (`hostAdmitted`, lines 56-63): admit optional boolean `skills` on `host` for both v4 and v5, keeping `packages/manifest/src/host.test.ts:193` schema parity intact.
   - `packages/desktop/src-tauri/src/desktop_state.rs:50`: add `#[serde(default = "default_skills_emit")] pub skills_emit: bool` (returning `true`, serialized as `"skillsEmit"` under `rename_all = "camelCase"`), so existing `desktop-state.json` files deserialize cleanly with emission enabled. `createInboundDispatcher` reads `projection.host?.skills !== false`; when `false`, `initialize` omits `resources` and `io.modelcontextprotocol/skills` and `skills/*` returns `-32601`. `P8-S3` tests both an existing profile without `"skillsEmit"` and a managed profile with `"skillsEmit": false`.

#### AFD-first browser-safe seam (D15), desktop discovery and bundle budgets

- **Hosted (`@lushly-dev/loam-host`):** `packages/host/src/mcp.ts` passes the boot-built `SkillCatalog` (or `undefined` when `[skills] emit = false`) and `authorize` (live `connectionOf` + `membershipOf` admission, no principal minting) into `createMcpHandler({ ..., skills, authorize })`. Full `spec/mcp-resources.md` S1–S8 conformance (both `server/discover` and `initialize`).
- **Desktop inbound (`@lushly-dev/loam-kernel/inbound`):**
  - Step 3a adds a dedicated browser-safe subpath `@lushly-dev/afd-server/direct-skills` (pure TypeScript + WebCrypto `crypto.subtle.digest('SHA-256', ...)`, zero `node:*` imports, implementing S2–S8 of `spec/mcp-resources.md`, sharing conformance cases with `packages/server/src/skills.test.ts`), leaving all existing `@lushly-dev/afd-server/direct` `DIRECT_BUDGETS` (including `every-export` in `packages/server/src/entry-points.test.ts`) at **+0 B**, with a new budget row for `/direct-skills`.
  - **Desktop protocol discovery scope:** `packages/kernel/src/inbound/index.ts:6,123` deliberately speaks legacy `INBOUND_PROTOCOL_VERSION = '2024-11-05'` and returns `-32601` for `server/discover` so AFD's client falls back to `initialize`. Desktop therefore advertises `capabilities: { tools: {}, resources: {}, experimental: { 'io.modelcontextprotocol/skills': {} } }` on `initialize` (when `host.skills !== false`) and keeps `-32601` for `server/discover`; its S1 conformance is explicitly scoped to `initialize` on the legacy protocol.
  - `kernel/src/inbound/index.ts` imports `@lushly-dev/afd-server/direct-skills` dynamically on the first `skills/*` or `resources/*` request, measured by a new `inboundSkillsMinified` row in `web/scripts/budget.mjs` (section 7).

## 3. The guide set and generated references (D242)

This section settles the architecture's required item **"Guide structure"**.

### 3.1 Where and for whom

All Loam guides live in `endpoints/loam/docs/guides/`, plain Markdown, linked from `endpoints/loam/README.md` (not duplicated on `afd.dev` in phase 8; see [Q5](#q5-scope--publishing-loam-guides-on-afddev)). Every page names its reader (`Author`, `Deployer`, `Operator`, or `Both`) in its first paragraph.

### 3.2 Pages

| Page | Reader | Contents | Step |
| --- | --- | --- | --- |
| `README.md` | Both | What Loam is, decision table (in-shell Builder vs Worker View vs Frame View vs Native vs Mounted vs Engine Plugin), reading order | 4 |
| `quickstart-app.md` | Author | **Exit criterion path 1 (repository newcomer).** From an empty directory outside Loam: `loam app new`, add a state-changing command + input schema, test with `createAppTestKernel` and `replay()`, `vite build`, `loam app check`, `loam app pack`, write a minimal `loam.deployment.toml`, `loam deployment write --host static`, boot and run the command in the console. **Zero `not-run` blocks.** | 4 |
| `quickstart-builder.md` | Author | **Builder walkthrough (`P8-G4`).** Open New → App in Loam, describe an app to the builder copilot (and the exact `app-*` commands behind it), fix an `app-check` finding, preview in the stage console and worker view, publish to self, and export (`app-export` / `.zip`) into a package accepted by `vite build` and `loam app check`. | 4 |
| `app-kinds.md` | Author | Deep dive on all four app shapes: worker view (v5, `/remote`, kit allow-list, D189–D194), frame view (`/view`, single-file HTML, second-origin sandbox, WebRTC D185/D189), native (`defineApp`, `kit.define`, scoped registry floor D174, trust disclosure D54), and mounted server (`[mount]`, exposure D65, labels D144, held previews & approvals, MCP Tasks, mounted `ui://` views D169/D239). | 4 |
| `surfaces-and-compositions.md` | Author | Using surfaces, layout presets, `console` (D48) and `list-detail`, overlays policy, settings, experiments, notifications, keybindings, Violet tokens (`loam-design`, `lint:tokens`, Specimen). | 4 |
| `documents-and-automations.md` | Author | Document types (v5 kit `text`/`table` types vs native/view editors, `binding`, references, embeds, `document-content-get`/`-set`) and app events + automations (`ui.automations`, `ctx.events.publish`, `event-ack`). | 4 |
| `testing-and-affordance.md` | Author | `createAppTestKernel` (`grants`, `scope`, `agents`, `replay()`), AFD YAML scenarios, and `gradeAffordance` (`tests/affordance.json`). | 4 |
| `plugins-and-desktop.md` | Author / Operator | Engine-backed and app-only plugins (`loam-plugin.toml`, `loam plugin check`, `loam plugin pack`, `.loam-plugin`, `/health` proof, `pair`/`unpair`, `loam-desktop plugin install`, `host-setup` consent), referencing Mail as the worked example without hard-coding Mail in Loam. | 4 |
| `deploy.md` | Deployer | **Existing (phase 6).** Updated with `[skills] emit` / `[host] skills` config, private `<data>/skills/` note, and v5 worker apps note; all shell fences annotated for `guide-walk`. | 4 |
| `desktop-store.md` | Operator | **Existing (phase 6 10.5).** Cross-linked from `guides/README.md`, and its three existing shell fences annotated with `<!-- not-run: ... -->` / `<!-- guide-run -->` and a committed allowance so `guide-walk` covers every page cleanly. | 4 |
| `reference/surfaces.md` | Author | **Generated** from `SURFACE_CATALOG_V1` and `COMPOSITIONS_V1` (`packages/manifest/src/catalogs.ts`). | 4 |
| `reference/grants.md` | Author | **Generated** from `GRANT_CATALOG_V1` and `ARTIFACT_GRANTS` (`packages/kernel/src/builder/check.ts:97`). | 4 |
| `reference/manifest.md` | Author | **Generated** from `packages/manifest/schemas/app-manifest.v5.json` and `packages/manifest/src/_generated/admitted-keys.ts`. | 4 |
| `reference/kit.md` | Author | **Generated** from `KIT_ELEMENT_NAMES_V1`, `WORKER_KIT_ELEMENT_NAMES_V1` and `RENDERER_ALLOW_LIST`. | 4 |

### 3.3 Guide-walk test and reference freshness

1. **Generated references (`packages/cli/scripts/generate-guide-refs.mjs`):** writes the four files under `endpoints/loam/docs/guides/reference/` directly from workspace tables. A unit test (`packages/testing/src/guide-refs.test.ts`, row `P8-G2`) fails whenever any committed reference page differs from the generated output (`LOAM_UPDATE_GUIDES=1` rewrites them).
2. **Guide-walk test (`packages/testing/src/guide-walk.test.ts`, row `P8-G3`):** parses every `.md` file in `endpoints/loam/docs/guides/` (excluding `reference/`), finds every fenced `sh` / `bash` block, and requires either:
   - `<!-- guide-run -->` (optionally with an output assertion comment `<!-- guide-expect: <substring> -->`), executed sequentially per page in a fresh temp directory against the workspace-built `@lushly-dev/loam-*` packages and offline symlinked dev toolchain (section 1.2) with **zero network access**, OR
   - `<!-- not-run: <reason> -->`, counted against a committed per-page allowance (`quickstart-app.md` allowance is **0**; `deploy.md` and `desktop-store.md` hold their exact justified allowances).
   Any unmarked command block, any non-zero exit, any missed expectation, or any page over its `not-run` allowance fails the test.
3. **Builder guide test (`packages/web/test/browser/apps/builder-guide.test.ts`, row `P8-G4`):** executes every step of `quickstart-builder.md` in Chromium against the built shell (New → App → write starter files → `app-check` → `app-preview` → run in console & worker view → `app-publish` → `app-export` → `vite build` + `loam app check` using the offline toolchain).
4. **CI triggers:** `.github/workflows/loam.yml` adds `'endpoints/loam/docs/guides/**'` after `'!endpoints/loam/docs/**'`, and `scripts/affected/scope.mjs` maps `endpoints/loam/docs/guides/` to `@lushly-dev/loam-testing` (`ownTests: true`, no `except: PROSE`) and `quickstart-builder.md` to `@lushly-dev/loam-web` (`ownTests: true`), so guide edits run `P8-G2`, `P8-G3` and `P8-G4` without opening the frozen hosted lane (`loam.yml:144`).

## 4. First consumer: local desktop Loam with Mail first (D128, D133, D135; D243)

This section settles the architecture's required item **"the generic needs the first consumer surfaced, recorded in the status"** and proves the second half of the exit criterion: *"the local Loam runs with its own apps, mail first (D135), and no change to Loam."*

### 4.1 Generic shell needs surfaced by the first consumer

Every generic need surfaced by Mail (`docs/features/active/mail/mail.proposal.md` §6, L1–L8; `endpoints/loam/plugins/mail/docs/app.amendment.md` §11, N1–N6) and the local desktop Loam (D128–D140) is settled here and indexed in [STATUS.md](../../STATUS.md#8-guides-and-the-first-consumer):

| Need | What the first consumer surfaced | Status in Loam on 2026-12-12 | Phase 8 disposition |
| --- | --- | --- | --- |
| L1, L2 | Untrusted content labelling (`per-part` / `whole`) and taint propagation across apps | **Done** (phase 5, D144, D200, `#2056`, `#4179`, `#4180`, `#4326`, `#4363`) | Verified; no phase 8 shell change |
| L3 | Shell surface for long-running commands over MCP Tasks (`task-start`/`-get`/`-list`/`-cancel`, titlebar indicator, `loam-task-panel`) | **Done** (`#4075`, Mail F8b–F8e) | Verified; documented in `app-kinds.md` |
| L4 | Kit component for reviewing a batch of proposed changes within confirmation ceilings (`loam-batch-review`, `PREVIEW_LIMITS_V1`, `measurePreview`) | **Done** (`#4076`, `#4791`, Mail F9a; V9 adoption F9b in review) | Verified; documented in `surfaces-and-compositions.md` |
| L5 | A plugin brings its own engine without shell-core coupling or webview command lines (`loam-plugin.toml`, `.loam-plugin`, `host-setup`, `/health` proof, OS keychain, login service) | **Done** (phase 5 step 9, D148, D165–D168, `#2735`–`#2949`) | Proven end-to-end with Mail in `P8-C1` |
| L6 | Fresh-context batch composition units (`dev.loam/unit`, HMAC claim) | **Done** (phase 5 step 6 & Mail F3, `#2412`) | Verified; no phase 8 shell change |
| L7 | Shell approval releasing a mounted server's person-only command with preview | **Done** (phase 5 step 5, Mail F2a/F2b, `#2312`, `#2399`, `#4132`) | Verified; documented in `app-kinds.md` |
| L8 | Self-contained plugin directory (`endpoints/loam/plugins/<name>/`) and one-way `loam-plugins.yml` | **Done** (D109, `#1003`) | Verified by `P8-C2` |
| D130, D136–D140, D186 | Desktop inbound MCP & CLI (`loam-inbound-<client>`, `dev.loam/labels`) | **Done** (phase 6 step 11b, `#3574`, `#4181`) | Extended by section 2.2 with emitted skills |
| D160, D182–D183 | Desktop Rust SQLite store with automatic startup backups | **Done** (phase 6 steps 11c–11e, `#3210`, `#3518`, `#3548`) | Verified; documented in `desktop-store.md` |
| N2 | `mail-sender-screen-batch` released with confirmation preview | **Done** (`#4058`, `#4089`) | Verified; no phase 8 shell change |
| N4 | No further shell mechanism needed for Mail's operation polling or `mount-notified` | **Closed (no-op)** (`app.amendment.md` §11) | Recorded as closed |
| N6 | Optional keys in held preview input (`preview.optional`) | **Done** (`#4218`, `#4247`) | Verified; documented in `app-kinds.md` |
| D237, D238 | `confirmation-list` for app reload recovery of waiting confirmations | **Done** (`#4358`) | Verified; documented in `app-kinds.md` |
| D239 | Mounted `ui://` view reading instance images (`#4859`), calling instance tools (`#4860`), hearing changes (`#4861`) | **In progress** (`#4859`, `#4860` landed; `#4861` planned) | Tracked under `#3396`; documented in `app-kinds.md` |
| **N1** | Sandboxed HTML content frame for native surfaces (for Mail F7m) | **Done** (D267, `#6080`) | `loam-content-frame`, listed in `reference/kit.md`; built outside phase 8 |
| **N3** | Native app file save / download port (also desktop webview `.zip` download from phase 7 step 10b) | **Done** for native apps (D275, `#6082`); the builder's `.zip` export does not use it yet | `context.files.save`; built outside phase 8. The export stays in `STATUS.md` as a follow-up |
| **N5** | Native surface store (`AppContextV1.store`) | **Open**, non-blocking (`app.amendment.md` §11) | Recorded in `STATUS.md`; tracked as follow-up |
| **D131** | Local-to-hosted Loam link (inbox/event pull receiver) | **Open**, deferred to hosted collaboration Loam (2027, D129) | Recorded in `STATUS.md`; out of scope here |

### 4.2 Proving the local desktop Loam with Mail first (`P8-C1`, `P8-C2`)

Existing `packages/desktop/test/mail.test.ts` proves Mail on the desktop through a CLI-written `loam.deployment.toml`. Phase 8 closes the remaining consumer gap with two explicit checks, changing **zero** runtime behavior of Loam's core packages for Mail:

1. **Managed-mode `.loam-plugin` install with Mail + a second consumer app (`P8-C1`):**
   - A new desktop integration test (`packages/desktop/test/consumer-mail-plugin.test.ts`, running in `loam-desktop.yml` on Linux and Windows) stages two `.loam-plugin` archives:
     1. **Mail:** staged from `endpoints/loam/plugins/mail/` with the current runner's freshly built `loam-mail` binary (`--features test-doubles`) and real SHA-256 in a staged copy of `loam-plugin.toml`, verified by `loam plugin check` and packed by `loam plugin pack`.
     2. **A second independent consumer app:** freshly scaffolded via `loam app new` (with a declared `[[skills]]` entry), packed via `loam app pack`, wrapped in an **app-only** `loam-plugin.toml` (no `[engine]`, admitted by `loam-plugin.v1.json` and `packages/desktop/src-tauri/src/materialize.rs:502`), verified by `loam plugin check` and packed by `loam plugin pack`.
   - **Test-doubles & clean-environment contract (preserving `engine_run.rs:94`):** `packages/desktop/src-tauri/src/engine_run.rs:94` strips environment variables with `apply_clean_env`, and `plugins_engine.rs:219` rejects `test-doubles` binaries unless debug admission is enabled. `P8-C1` leaves `apply_clean_env` completely unchanged: it runs in an isolated temporary profile/service directory using the existing debug-only test-doubles admission flag, and adds a `#[cfg(feature = "test-doubles")]`-only fixture file inside Mail's own isolated plugin data directory (recording the scripted loopback IMAP/SMTP endpoints and test sign-ins, never compiled into release builds) so `engine_run.rs` spawns `loam-mail serve --port <port>` under the exact production clean environment.
   - Installs both `.loam-plugin` archives into that fresh managed-mode `loam-desktop` profile via `loam-desktop plugin install` (zero hand-edited deployment files, zero Loam core changes) and verifies:
     - Mail's engine starts, pairs over `/health` proof, and serves `mail` + `mailapp` alongside the second app;
     - A user reads the seeded mailbox in `mailapp`, sends a reply through Loam's confirmation preview, and runs a command in the second app in the same desktop session;
     - `loam-inbound` serves `use-loam` and the second app's `<plugin.id>/<skill-name>` over loopback MCP (`P8-S3`), with zero secrets or bearer tokens leaked into the page or logs.
   - Note on Mail's platform keychains: Mail's production `loam-plugin.toml` currently lists `darwin-arm64` (`#1997` / plugin §14); `P8-C1` stages the runner's target triple using the `test-doubles` fixture contract above so Linux and Windows CI verify the full `.loam-plugin` lifecycle without waiting on Mail's OS keychain ports.
2. **One-way boundary & no-core-change proof (`P8-C2`):**
   - `pnpm check:boundaries` plus a dedicated contract assertion beside `packages/web/test/unit/document-types.test.ts` (`packages/web/test/unit/plugin-boundary.test.ts`) confirms no non-test file under `endpoints/loam/packages/` or `endpoints/loam/apps/` imports anything from `endpoints/loam/plugins/` or hard-codes `"mailapp"` / `"loam-mail"` (explicitly allow-listing only the SMTP `mail` table in `packages/manifest/schemas/server.v1.json:64` and the error-suggestion examples in `packages/manifest/src/read-plugin.ts:288,349-350`).

### 4.3 Hosted collaboration Loam (D128, D133)

The hosted collaboration Loam for Lushly starts in Lushly's repository when the owner opens it (D129). Phase 8 leaves it untouched beyond keeping `deploy.md` accurate, emitting skills on `<base>mcp` (section 2.2), and preserving the D131 and D46 (collaboration service) seams.

## 5. Security and trust boundaries

| ID | Threat | Mitigation | Test |
| --- | --- | --- | --- |
| T1 | Unauthenticated caller reads emitted skills or installed app names | Hosted skill files live in private `<data>/skills/` outside `<data>/public/site/` (anonymous `GET` returns `404`); public discovery routes (`server-card`, `ai-catalog.json`, `agents.md`) never list skills; emitted skills are served only on authenticated `<base>mcp` and `loam-inbound` | `P8-S2`, `P8-S3` |
| T2 | Outside-authored artifact or remote mounted server injects prompt instructions into emitted skills | Artifacts cannot declare `[[skills]]` (D199) and the collector skips `source === 'artifact'`; remote mounted MCP servers' skills are never proxied or re-emitted; only deployer-packed manifests' `[[skills]]` are collected | `P8-S2`, `P8-S3` |
| T3 | An app shadows a shell skill or collides with another app's skill | `core-rules.ts` refuses `use-loam` and `loam-*` on `skills[].name` (`SKILL_NAME_RESERVED`); same-app multi-instance skills deduplicate by identical digest under `<plugin.id>/<skill-name>`, and differing collisions fail `deployment check` (`DEPLOYMENT_SKILL_CONFLICT`, D66) and drop fail-closed at runtime | `P8-S2`, `P8-S3` |
| T4 | Path traversal, symlink escape, invalid UTF-8, tampered index, or memory exhaustion via skill files | Every pre-copy reader (`file-rules.ts`, `cli/src/tree.ts`, `app-pack`, `deployment/src/tree.ts`, `materialize.rs`, `loam-host` collector) rejects *any* symlink via `lstat` (`SKILL_SYMLINK_REFUSED`), validates strict UTF-8 (`SKILL_INVALID_UTF8`) and frontmatter (`SKILL_FRONTMATTER_INVALID`), and enforces 64 KiB/file, 16 files/skill, 8 skills/app and 256 KiB total catalog (`SKILL_LIMIT_EXCEEDED`); desktop `skills-index.json` is host-generated (ignoring package-supplied indices) and re-validated with `{ maxBytes: 65_536 }` in the webview (`SKILL_INDEX_INVALID`) | `P8-S2`, `P8-S3` |
| T5 | Scaffold or guide-walk runs untrusted network code or unpinned dependencies | `loam app new` writes pinned local/workspace specs (D112) and no `postinstall` scripts; `guide-walk` runs offline in a clean temp directory with `quickstart-app.md` `not-run` allowance = 0 | `P8-G1`, `P8-G3` |
| T6 | Consumer plugin bypasses desktop trust boundaries | `P8-C1` installs both Mail and the second app through `loam-desktop plugin install` (managed mode, SHA-256 archive check, `/health` proof, unchanged `apply_clean_env`, no tokens/bearers in page or logs), keeping D54 and D165–D168 intact | `P8-C1`, `P8-C2` |
| T7 | Removed workspace member or disconnected agent reads hosted skills with a still-valid JWT | AFD `createMcpHandler` / `resources.ts` invokes `authorize` inside its shared `guarded(...)` wrapper (covering all six `skills/*` and `resources/*` handlers including `resources/templates/list`), and `loam-host` checks live `connectionOf` (`status === 'active'`, else `AGENT_NOT_CONNECTED`) and `membershipOf !== null` (else `WORKSPACE_NOT_MEMBER`) directly without minting a principal | `P8-S2` |
| T8 | Installed app prose silently enters the copilot system prompt without consent disclosure | App `[[skills]]` are not injected into the copilot system prompt in phase 8; copilot keeps Phase 5's explicit agent packs (`late/packs.ts:457`) | `P8-S2`, `P8-S3` |

## 6. Exit criterion, newcomer trials and tests

### 6.1 Automated exit rows (`--phase 8` in `scripts/loam-exit-check.mjs`)

`node scripts/loam-exit-check.mjs <loam run id> <ci run id> <loam-desktop run id> --phase 8` checks all three workflows on one `main` commit (attempt 1, reusing `scripts/loam-exit-check-config.mjs`'s per-workflow `WORKFLOWS` required/skipped job rules — every required job `success`, and `ci.yml`'s `Pull request title` `skipped` on manual `workflow_dispatch`), checks `P8-` titles against `scripts/loam-exit-check.p8.minimums.json` (no skipped/retried/failed titles), and verifies phase 7's budget rows plus `inboundSkillsMinified` remain within ceilings:

| Row | Clause | Place |
| --- | --- | --- |
| `P8-G1` | `loam app new` scaffolds all six combinations: for non-mounted kinds (`native`, `native + document-type`, `view/frame`, `view/worker`, `view/worker + kit-table`), each passes `app check`, its `package.json` `build` script (both modes for frame view), `app pack`, `createAppTestKernel` (with `openHandlerWorker` for worker apps) and `replay()`; for `mounted`, `app check` and `app pack` pass and `createAppTestKernel` returns `MOUNT_TRANSPORT_UNAVAILABLE` | `loam.yml`: Units (`loam-cli`, `loam-testing`) |
| `P8-G2` | Generated references (`reference/surfaces.md`, `grants.md`, `manifest.md`, `kit.md`) match live workspace tables byte for byte | `loam.yml`: Units (`loam-testing`) |
| `P8-G3` | Guide-walk test passes every runnable block across `endpoints/loam/docs/guides/` (`deploy.md` and `desktop-store.md` included), with 0 `not-run` blocks in `quickstart-app.md` and every other page within its committed allowance | `loam.yml`: Units (`loam-testing`) + Chromium (`loam-web`, `builder-guide.test.ts` boots `quickstart-app.md`'s site) |
| `P8-G4` | `quickstart-builder.md` walkthrough passes end to end in Chromium (create, write, check, preview console + view, publish to self, export, offline `vite build` + `loam app check`) | `loam.yml`: Chromium (`loam-web`) |
| `P8-S1` | Repository skills (`skills/exports.json`, `pnpm check:skills` within `listingBudget`, `loam-apps` guide links and CLI names, `builder-preamble.ts` <= 24 KiB) pass; `loam.yml` and `scripts/affected` watch skill and guide paths without opening `hosted` for guide/skill-only edits | `ci.yml` + `loam.yml`: Units (`loam-testing`) |
| `P8-S2` | Hosted `<base>mcp` emits static boot-time `SkillCatalog` (`use-loam` + deployed apps' `<plugin.id>/<skill-name>`) via `io.modelcontextprotocol/skills` (`skills/list`, `skills/get`, `skill://` resources + `dev.afd/digest`); anonymous HTTP to `apps/<instance>/skills*` returns `404`; disconnected agent / removed member with live JWT refused (`T7`); `[skills] emit = false` disables; artifacts & remote mounts excluded; pre-copy symlinks, strict UTF-8, frontmatter, bounds, `SKILL_NAME_RESERVED` & `DEPLOYMENT_SKILL_CONFLICT` enforced | `loam.yml`: Units (`loam-cli`, `loam-deployment`, `loam-manifest`) + Hosted development profile: Units (`loam-host`) and Hosted (`loam-web` hosted) |
| `P8-S3` | Desktop `loam-inbound` emits the same skill catalog via `@lushly-dev/afd-server/direct-skills` and host-generated `skills-index.json` (on legacy `initialize`; `server/discover` stays `-32601`); existing `desktop-state.json` without `skillsEmit` defaults to enabled; `skillsEmit: false` (`host.skills: false` on v4/v5 projections) disables; tampered `skills-index.json` refused (`SKILL_INDEX_INVALID`); `dev.loam/labels` unaffected; first-paint delta `<= 0 B` vs base; `inboundMinified` & `inboundSkillsMinified` within ceilings | `loam.yml`: Units (`loam-kernel`, `loam-manifest`, `loam-deployment`, `loam-web`) + `loam-desktop.yml`: Desktop on Linux & Windows |
| `P8-C1` | Local desktop Loam runs Mail installed as a `.loam-plugin` in managed mode (under unchanged `apply_clean_env`) alongside a second app-only `.loam-plugin`, completing a real read + confirmed send + second-app command + `loam-inbound` skill read with zero secrets in page/logs and zero Loam core changes | `loam-desktop.yml`: Desktop on Linux & Windows |
| `P8-C2` | One-way plugin boundary (`pnpm check:boundaries` + `plugin-boundary.test.ts`) and generic-needs ledger recorded in `STATUS.md` | `loam.yml`: Units (`loam-web`) + `ci.yml` |

### 6.2 Newcomer trials (required for phase 8 exit)

Automated tests prove the guide does not rot; newcomer trials prove a real newcomer actually succeeds from the guide alone and from the builder alone (matching Umbel phase 7 §9.3):

1. **Trial A — Repository newcomer (from `endpoints/loam/docs/guides/` alone):**
   - **Who:** two fresh agents on two model families (Claude Opus 5.5 and Gemini 4 Neon at review effort; or GPT-6.2 Astra if a primary pool is unavailable per `model-routing.md`), neither having worked on Loam in that conversation.
   - **Isolation:** clean scratch workspace outside `endpoints/loam/packages/` and `apps/`, given **only** the files under `endpoints/loam/docs/guides/`, the built `--dep-spec` path to `@lushly-dev/loam-*`, the offline dev-toolchain setup (section 1.2), the built web shell `--dist` path (`endpoints/loam/packages/web/dist`), and a local static file server / test runner to boot the written site (no reading of Loam's source code or `apps/hello`; transcripts checked for out-of-bounds reads).
   - **Task:** build a new Loam app of the agent's own design (not `hello` or `pantry`) with at least one read command and one mutating command, a `createAppTestKernel` test with `replay()`, passing `loam app check` and `loam app pack`, and loaded via `loam deployment write` in the booted shell where the command executes and returns the expected result stated in advance.
   - **Pass bar:** both agents succeed with zero hints after the initial brief; every stall or ambiguity found in a transcript is filed as a guide defect and fixed before the exit is recorded.
2. **Trial B — Builder newcomer (from the builder alone, no guide walkthrough):**
   - **Who:** two fresh agents on two model families (same selection rule as Trial A).
   - **Isolation:** given **only** a running Loam shell (with its built-in builder section and builder copilot, whose preamble ships `loam-sdk`, `loam-builder` and `loam-design/references/worker-views.md`) and the plain-English task below — **no** `quickstart-builder.md` walkthrough, **no** repository checkout, and **no** terminal access.
   - **Task:** create a new app of the agent's own design with a worker view and at least one state-changing command, iterate through `app-check` until `ok: true`, preview it, publish it to self, **run its command on the published app in Loam and observe the expected result stated in advance**, and export it (`app-export` / `.zip`). After the newcomer finishes, the **trial harness** writes the exported files to a scratch directory and runs `vite build` and `loam app check` on them (offline toolchain).
   - **Pass bar:** both agents succeed without hints, produce the stated observable result from their published app, and both exported packages pass the harness's `vite build` + `loam app check`; every stall is fixed in the builder UI or builder skills (`loam-sdk` / `loam-builder`) before exit.

Transcript summaries and any defects fixed are recorded in the phase 8 exit session file in `endpoints/loam/docs/sessions/`.

## 7. Bundle budgets and CI impact

| Row | Current ceiling (measured) | Phase 8 requirement | How held |
| --- | --- | --- | --- |
| `jsMinified` / `jsGzip` (`web/scripts/budget.mjs`) | `374,050` / `112,170` | Unchanged ceilings; **<= 0 B delta** vs base build | Emitted skills live in `loam-host` (Node) and in desktop-only lazy `inbound`; nothing enters first paint |
| `inboundMinified` (`web/scripts/budget.mjs`) | `46,110` (`45,197`, 913 B headroom) | Unchanged ceiling (`<= 46,110`) | Dynamically import `@lushly-dev/afd-server/direct-skills` on first `skills/*` or `resources/*` request |
| `inboundSkillsMinified` (`web/scripts/budget.mjs`, **new**) | `119,260` (`117,945`, ~1.1% headroom) | New measured row (step 3b measurement + ~2% headroom, recorded per D161) | Measures the dynamic `inbound-skills` chunk so lazy growth is budgeted rather than hidden from `budget.mjs:195` |
| `copilotBuilderMinified` (`web/scripts/budget.mjs`) | `22,820` (`22,452`, 368 B headroom) | Unchanged ceiling; **<= 0 B delta** vs base build | Repository-app authoring lives in `loam-apps`, outside `builder-preamble.ts` |
| `@lushly-dev/afd-server/direct` (`entry-points.test.ts`) | Existing `DIRECT_BUDGETS` | Unchanged ceilings; **<= 0 B delta** | Browser-safe skill surface ships at its own subpath `@lushly-dev/afd-server/direct-skills` with its own budget row |

### 7.1 Amended 2026-12-12: step 3b's `inboundSkillsMinified` ceiling

Phase 8 step 3b (`#4990`, D241, approved in [#4985](https://github.com/lushly-dev/afd/pull/4985)) adds the new `inboundSkillsMinified` row in `endpoints/loam/packages/web/scripts/budget.mjs` for the desktop-only lazy `inbound-skills` chunk (`@lushly-dev/afd-server/direct-skills` including YAML frontmatter parsing, WebCrypto SHA-256 hashing, `skills-index.json` validation, and the embedded `use-loam` shell skill). Measured at **117,945** bytes minified; ceiling set to **119,260** bytes (within ~2% headroom, rounded up to 10 bytes per D161). First paint (`jsMinified` / `jsGzip`), `inboundMinified` (`45,996` of `46,110`), and `copilotBuilderMinified` remain unchanged.

### 7.2 Amended 2026-12-20: step 6's `builderMinified` ceiling

Phase 8 step 6's Trial B ([#4993](https://github.com/lushly-dev/afd/issues/4993), 6.2) found no way to publish from the builder: a newcomer took "Promotion steps" for it, then typed the artifact's id and revision into the palette's `app-publish` form. The builder's stage gains Publish, a form of one changelog field that runs `app-publish` of the checked revision the stage shows. The `builder` chunk measures **22,170** bytes minified with it; `builderMinified` rises from **21,130** to **22,400** bytes, approved by the owner as D250.

## 8. Out of scope, and the seams reserved

| Item | When | Seam |
| --- | --- | --- |
| Hosted collaboration Loam for Lushly | When Lushly opens its deployment specification (D128, D129, 2027) | `deploy.md`, `<base>mcp`, D131 receiver seam |
| Collaboration service (sync, presence, sharing, threads) | Its own specification (`phases/collaboration/spec.md`, D46) | Document `binding` (phase 2), `collaboration` grant |
| Mail's `N1` (HTML content frame), `N3` (native save-file port), `N5` (native surface store) | Own amendments/issues unless Q3 pulls `N1` in | `AppContextV1` (`packages/sdk`), `STATUS.md` ledger |
| Copilot adoption of app `[[skills]]` with consent disclosure | Separate follow-up after `host-setup` consent adds skill disclosure & upgrade diffs (`T8`) | `packages/desktop/src-tauri/src/plugins.rs:155`, `late/packs.ts:457` |
| Publishing `@lushly-dev/loam-*` to npm, installers, OCI image, or MCP Registry | Maintainer release decision (D112, Q4) | `scripts/release/inventory.json`, `deploy.md` |
| Publishing Loam guides on `afd.dev` | Separate site session (Q5) | `endpoints/loam/docs/guides/` |

## 9. Implementation plan

Each step is one pull request, lands through the merge queue, and updates its own line in `endpoints/loam/docs/STATUS.md` and its own session file in `endpoints/loam/docs/sessions/`.

| Step | Work | Depends on | Done when |
| --- | --- | --- | --- |
| 1 | Scaffolds, test kit & README: `loam app new` (`--runtime`, `--document-type`, v5 manifests), `createAppTestKernel` (`WorkerHandlersV1` + in-process `openHandlerWorker`), expanded `scaffold.test.ts` (per-kind checks + offline toolchain), refreshed `endpoints/loam/README.md` (section 1) | Approval | `P8-G1` passes in `loam.yml` |
| 2 | Authoring skills & CI watch: `.claude/skills/loam-apps/SKILL.md` (per Q2, keeping `pnpm check:skills` within `listingBudget`), `skills/exports.json`, `skills-links.test.ts`, `.github/workflows/loam.yml` and `scripts/affected/scope.mjs` (`ownTests: true`, no `except: PROSE`) watching Loam skill and guide paths without opening `hosted` (section 2.1) | 1 | `P8-S1` and `pnpm check:skills` pass |
| 3a | AFD first (D15): `authorize` hook inside `createMcpHandler` / `resources.ts`'s shared `guarded(...)` wrapper covering all six resource and skill handlers including `resources/templates/list` (`T7`), plus browser-safe `@lushly-dev/afd-server/direct-skills` subpath sharing `spec/mcp-resources.md` S2–S8 conformance tests with `SkillCatalog`, leaving `/direct` `DIRECT_BUDGETS` at +0 B (section 2.2) | Approval | `packages/server` tests and `entry-points.test.ts` budgets pass |
| 3b | Shell-emitted skills: `SKILL_NAME_RESERVED`, `DEPLOYMENT_SKILL_CONFLICT`, `SKILL_SYMLINK_REFUSED`, `SKILL_INVALID_UTF8`, `SKILL_FRONTMATTER_INVALID`, `SKILL_LIMIT_EXCEEDED`, `SKILL_INDEX_INVALID`; pre-copy `lstat` symlink refusal & strict UTF-8/frontmatter checks in `file-rules.ts`, `cli/src/tree.ts`, `app-pack`, `deployment/src/tree.ts`, `materialize.rs`, `loam-host`; private `<data>/skills/` outside `<data>/public/site/`; host-generated `skills-index.json` + webview `{ maxBytes }` validation; closed schema updates (`server.v1.json`, `deployment.v4/v5.json`, `projection.v4/v5.json`, `check-projection.ts`, `desktop_state.rs` `skillsEmit`); `use-loam` shell skill; `loam-host` `<base>mcp` (`authorize` checking live `connectionOf` + `membershipOf` directly without minting a principal) + desktop `loam-inbound` lazy wiring + `inboundSkillsMinified` budget row (section 2.2) | 3a, Q1 | `P8-S2` and `P8-S3` pass; first paint `<= 0 B` delta, `inboundMinified` & `inboundSkillsMinified` within ceilings |
| 4 | Generated references, guide set & guide-walk: `generate-guide-refs.mjs` + 4 `reference/*.md` pages, all new `docs/guides/*.md` pages, `deploy.md` & `desktop-store.md` annotations, `guide-refs.test.ts` & `guide-walk.test.ts` in `packages/testing`, `builder-guide.test.ts` in Chromium (section 3) | 1, 2, 3b | `P8-G2`, `P8-G3` and `P8-G4` pass in `loam.yml` |
| 5 | First consumer proof & boundary check: Mail `test-doubles` clean-env fixture file + `consumer-mail-plugin.test.ts` (Mail `.loam-plugin` + second app-only `.loam-plugin` installed in managed mode in `loam-desktop`), `plugin-boundary.test.ts` beside `document-types.test.ts`, verification link in `STATUS.md` generic-needs ledger (section 4) | 1, 3b | `P8-C1` and `P8-C2` pass in `loam-desktop.yml` and `loam.yml` |
| 6 | Exit check & newcomer trials: wire `--phase 8` in `scripts/loam-exit-check.mjs` + `p8.minimums.json` (3 workflows reusing `WORKFLOWS` required/skipped rules), run manual workflows on one `main` commit, run Trial A (guides alone) and Trial B (builder alone), fix any stalls, record exit in `STATUS.md` (section 6) | 1 to 5 | `--phase 8` exits 0 on attempt 1 and both newcomer trials pass |

## 10. Questions for the owner

**Answered 2026-12-12 by the owner:** all five questions approved as **(a)** and recorded as **D240 to D243** in [decisions.md](../../decisions.md) ([#4985](https://github.com/lushly-dev/afd/pull/4985)).

### Q1. Trust model — Which skills does the shell emit on authenticated MCP endpoints? (D241)

- **(a) Recommended:** Emit `use-loam` plus deployer-installed apps' `[[skills]]` (deduplicated per `(plugin.id, skill.name)` at `<plugin.id>/<skill-name>`, static per boot, hosted files stored outside `public/site/`, gated by live `connectionOf` + `membershipOf` admission) by default (`[skills] emit = true` / `[host] skills = true`, with an off-switch). Do not emit authoring skills (`loam-sdk`, `loam-builder`, `loam-apps`) on runtime workspaces by default; never emit stored artifacts' or remote mounted servers' skills; never inject app `[[skills]]` into the copilot system prompt without consent disclosure.
  - *Tradeoff:* External agents connecting to a workspace get concise usage instructions and installed apps' guidance without paying context cost for app-authoring skills, cannot read skills after revocation or anonymously, and cannot steer the copilot silently.
  - *Cost:* One small `use-loam` skill, the AFD `authorize` hook + `/direct-skills` browser-safe subpath, and private `<data>/skills/` storage (steps 3a–3b).
- **(b) Also emit authoring skills (`loam-sdk`, `loam-builder`) by default on every MCP endpoint.**
  - *Tradeoff:* Any connected agent can immediately learn how to author Loam apps, at the cost of ~14 KiB of authoring skills advertised on workspaces where agents only use apps (and hosted `<base>mcp` does not expose `app-draft-*`).
- **(c) Emit no skills by default (`emit = false`, opt-in only).**
  - *Tradeoff:* Zero extra MCP surface by default, but external agents do not discover `dev.loam/scope`, `dev.loam/labels` or installed app skills unless deployers turn it on.

**Recommendation:** (a). **Confidence:** high.

### Q2. Scope — Where do repository-app authoring rules live in `skills/exports.json`? (D240)

- **(a) Recommended:** A new sibling skill `.claude/skills/loam-apps/SKILL.md` in `skills/exports.json` (`profiles.afd.local`), leaving `loam-sdk` focused on v5 worker apps and inside the builder copilot's 24 KiB preamble. Because `pnpm check:skills` is currently at **7,298 of 7,300** description characters, step 2 funds `loam-apps` (~220 chars) by trimming verbose descriptions across existing `profiles.afd.local` skills so `listingBudget` stays at `7,300` (or raises `listingBudget` only if trimming hurts triggers).
  - *Tradeoff:* Zero bytes added to `copilotBuilderMinified`; repository authors immediately find a skill named for native, frame, mounted and plugin apps without growing the overall skill listing budget.
- **(b) Keep everything under `loam-sdk/references/` without adding a new skill.**
  - *Tradeoff:* Zero `listingBudget` work, but `loam-sdk`'s listing description stays tied to worker apps and repository/plugin authors must guess to look inside it.

**Recommendation:** (a). **Confidence:** high.

### Q3. Scope — Do Mail's remaining open Loam needs (`N1`, `N3`, `N5`) gate phase 8's exit? (D243)

- **(a) Recommended:** Record `N1` (sandboxed HTML content frame for native apps), `N3` (native save-file port), `N5` (native surface store) and `D131` (local-to-hosted link) in Loam's `STATUS.md` generic-needs ledger as open follow-ups, and keep them outside phase 8's exit gate. Mail's full local client (V1–V9 text mode, F8 MCP Tasks, F9 batch review) already runs on desktop Loam without them.
  - *Tradeoff:* Phase 8 exits cleanly without coupling its timeline to `N1`'s security-sensitive HTML frame design; `N1` stays tracked for Mail F7m as its own amendment.
- **(b) Pull `N1` (the sandboxed HTML content frame) into phase 8 before exit.**
  - *Tradeoff:* Mail renders HTML messages before phase 8 exits, at the cost of adding a new sandboxed-frame amendment, CSP/sizing decisions and trust review to phase 8.

**Recommendation:** (a). **Confidence:** high.

### Q4. Scope — Publishing author-facing `@lushly-dev/loam-*` packages vs staying quarantined (D112)

- **(a) Recommended:** Keep all `@lushly-dev/loam-*` packages quarantined (`private: true`, D112) during phase 8; `quickstart-app.md` and `loam app new` use workspace / `--dep-spec link:` paths (with offline toolchain setup in CI) and note that packages are not yet published to npm. Lifting quarantine remains a separate maintainer decision.
  - *Tradeoff:* Matches D112 and `AGENTS.md` ("Publishing is the maintainer's"); avoids blocking phase 8 on npm release routes, changesets and public API freeze.
- **(b) Prepare npm release routes for `@lushly-dev/loam-{manifest,sdk,testing,cli}` and their required workspace dependencies (`loam-kernel`, `loam-deployment`, `loam-theme`, etc.) during phase 8 (still published only by the maintainer).**
  - *Tradeoff:* Enables external `npm install` in `quickstart-app.md` once published, at the cost of freezing the full transitive Loam package dependency graph and inventory routes now.

**Recommendation:** (a). **Confidence:** high.

### Q5. Scope — Publishing Loam guides on `afd.dev`

- **(a) Recommended:** Keep guides in `endpoints/loam/docs/guides/` only for phase 8 (matching Umbel phase 7 Q8 / D260), linked from `endpoints/loam/README.md`.
  - *Tradeoff:* Single source of truth tested directly by `guide-walk`; avoids coupling phase 8 to `site/` design work (`afd-site-design`).
- **(b) Also publish the guides on `afd.dev` (`site/`) in phase 8.**
  - *Tradeoff:* Public web docs immediately, at the cost of site layout/design work and maintaining sync.

**Recommendation:** (a). **Confidence:** high.

## Phase 8 exit, 2026-12-27

**Phase 8 has exited.** Steps 1 to 5 and step 6's exit check ([#5414](https://github.com/lushly-dev/afd/pull/5414)) are merged, each on its line in [STATUS.md](../../STATUS.md#8-guides-and-the-first-consumer). Newcomer trials A and B passed with no hints ([session record](../../sessions/2026-12-19-t3-loam-p8-step6-trials.md), with the transcript summaries 6.2 asks for), and the fixes for every stall they found are merged ([#5475](https://github.com/lushly-dev/afd/pull/5475)).

**Earlier readings.** Two sets of manual runs on `main` at `c138fab` (2026-12-20) failed the check outside phase 8's rows: the long Editor walk's seed 702 (#5471; #5477 fixed a reduced reproduction, and the long walk passed on the exit run), the hosted P3-H4 count (#5480, fixed by #5483) and `ci.yml`'s Node 22 job, whose Violet tests timed out because each in-memory database made its own `AsyncLocalStorage` (#5372; its root cause, #6054, fixed in #5505). Every `P8-` row and every bundle row passed in both sets.

**The exit run.** Manual `workflow_dispatch` runs on `main` at `d93e1b9b` (`d93e1b9bf`, 2026-12-27): `loam.yml` ([52081039071](https://github.com/lushly-dev/afd/actions/runs/52081039071), attempt 1, all 17 jobs `success`), `ci.yml` ([52081042014](https://github.com/lushly-dev/afd/actions/runs/52081042014), attempt 1, Node 22.x, 24.x and 26.x `success`; `Pull request title` skipped by design) and `loam-desktop.yml` ([52081044767](https://github.com/lushly-dev/afd/actions/runs/52081044767), attempt 1, Linux, Windows and macOS `success`). `node scripts/loam-exit-check.mjs 52081039071 52081042014 52081044767 --phase 8` exits 0 against `scripts/loam-exit-check.p8.minimums.json`:

| Row | Counts |
| --- | --- |
| P8-G1 | Units 20 |
| P8-G2 | Units 2 |
| P8-G3 | Units 4; Chromium 1 |
| P8-G4 | Chromium 1 |
| P8-S1 | Units 4 |
| P8-S2 | Units 18; Units, `loam-host` 5; Hosted 1 |
| P8-S3 | Units 15; Desktop on Linux 1; Desktop on Windows 1 |
| P8-C1 | Desktop on Linux 4; Desktop on Windows 4 |
| P8-C2 | Units 2 |

Every bundle row is within its ceiling, among them JavaScript minified 324,871 of 333,880, gzip 101,110 of 102,330, the builder chunk 22,362 of 22,400 and the desktop's lazy `inbound-skills` chunk 119,135 of 119,260; the nearest row to its ceiling is the `automations` chunk at 4,404 of 4,415. The architecture's exit criterion is met by Trial A with P8-G3 and P8-G4 (an app built and loaded from the guide alone), Trial B (from the builder alone) and P8-C1 and P8-C2 (the local Loam runs Mail and an app-only plugin, with no change to Loam). Follow-ups are [section 11](#11-follow-ups).

## Review 2026-12-12

Two-model independent review against `main` at `819893c2` (Claude Opus 5.5 hit its weekly rate limit on pass 1, so GPT-6.2 Astra `high` stood in per `docs/operations/model-routing.md`):
- **Pass 1 — Gemini 4 Neon (`high`, read-only):** 8 blockers and 9 improvements (verdict: `revise`). All resolved before re-check and cross-provider review.
- **Focused re-check — Gemini 4 Neon (`high`, read-only):** confirmed B1–B3, B5–B8 and I1–I9 resolved; raised 2 blockers in B4 (v4/v5 `host.skills` + `check-projection.ts`/`desktop_state.rs`, and desktop `skills-index.json` runtime bounds) and 2 improvements (`TextDecoder` fatal UTF-8 + `app-pack`/`listCopy` symlinks, citation polish).
- **Cross-provider review — GPT-6.2 Astra (`high`, read-only):** 11 blockers (2 overlapping Neon's re-check) and 7 improvements (verdict: `revise`).
- **Final focused re-check — Gemini 4 Neon (`high`, read-only, tree `5bd73198`):** verified items 1 and 3–12 cleanly; caught 1 security blocker (wiring `principalOf` directly does not reject non-members because `principalOf` returns `role: null` and leaves rejection to command-middleware `decideAccess`, plus mints a principal in `PrincipalRegistry`) and 1 contract improvement (`resources/templates/list` also goes through `resources.ts`'s shared `guarded(...)` wrapper). Both resolved in this revision:

| # | Finding (Neon re-checks + Astra `high`) | Resolution |
| --- | --- | --- |
| A-B1 | Hosted skill files in `site/apps/<instance>/` are publicly served by `host.ts:539` | Moved hosted skill files to private `<data>/skills/<instance>/` (`0700`, excluded from `public/site/`); added anonymous `404` checks to `P8-S2` (§2.2, T1) |
| A-B2 / N2-B1 / N2-I1 | Hosted skill/resource reads (`resources.ts:418`) bypass Loam's revocation/membership check, `principalOf` alone does not reject non-members (`role: null`) and mints a principal, and `resources/templates/list` is also inside `guarded(...)` | Added `authorize` hook inside AFD `resources.ts`'s shared `guarded(...)` wrapper (all six `skills/*` and `resources/*` handlers including `resources/templates/list`, step 3a), wired in `loam-host` (step 3b) to check live `connectionOf` (`status === 'active'`, else `AGENT_NOT_CONNECTED`) and `membershipOf !== null` (else `WORKSPACE_NOT_MEMBER`) directly without minting a principal, tested in `P8-S2` (§2.2, T7) |
| A-B3 / N-B2 | Desktop trusted package-supplied `skills-index.json`, `ports.fetchText` is unbounded without `{ maxBytes }`, and existing packs lack an index | Host-generate `skills-index.json` in `deployment write` & `materialize.rs` (overwriting package copies, automatically indexing existing packs); re-validate in webview with `{ maxBytes: 65_536 }`, `SKILL_INDEX_INVALID`, tested in `P8-S3` (§2.2, T4) |
| A-B4 / N-I1 | `deployment/src/tree.ts:84` (`listCopy`) follows internal symlinks before copying prepacked apps; `cli/src/tree.ts:54` uses lossy UTF-8 | Enforced pre-copy `lstat` symlink refusal, `TextDecoder('utf-8', { fatal: true })`, `byteLength`, and `SkillCatalog` frontmatter checks across `file-rules.ts`, `cli/src/tree.ts`, `app-pack`, `deployment/src/tree.ts`, `materialize.rs`, and `loam-host` (§2.2, T4) |
| A-B5 / N-B1 | Desktop off-switch omitted v4 schemas (`materialize.rs:681` emits v4), `check-projection.ts` (`hostAdmitted`), and `DesktopState` camelCase `skillsEmit` default | Specified optional `host.skills` (omitted when `true` to preserve `generation`/golden fixtures) in `deployment.v4/v5.json`, `projection.v4/v5.json`, `check-projection.ts`, and `DesktopState` `skills_emit`/`skillsEmit` with `default = true` (§2.2, `P8-S3`) |
| A-B6 | Wiring app `[[skills]]` into copilot silently injects prose not disclosed in `plugins.rs:155` consent | Removed silent copilot injection from phase 8 (§2.2, T8); kept copilot on explicit Phase 5 packs and logged consent-disclosed adoption as a follow-up (§11) |
| A-B7 | Managed Mail test `P8-C1` clashed with `engine_run.rs:94` `apply_clean_env` and `plugins_engine.rs:219` test-doubles check | Specified isolated test profile + debug-only admission + Mail `#[cfg(feature = "test-doubles")]` fixture file in Mail's isolated data dir, leaving `apply_clean_env` unchanged (§4.2, T6) |
| A-B8 | `P8-G1` required Vite + `createAppTestKernel` for `mounted` (which returns `MOUNT_TRANSPORT_UNAVAILABLE`) and single-mode Vite for frame views | Split `P8-G1` per kind: non-mounted runs package `build` script + `createAppTestKernel` + `replay()`; `mounted` runs `app check` + `app pack` and asserts `MOUNT_TRANSPORT_UNAVAILABLE` (§1.1, §6.1) |
| A-B9 | Trial B gave a walkthrough, allowed a headless harness, and did not run the published app | Removed walkthrough & headless shortcut from Trial B (keeping walkthrough in `P8-G4`); Trial B gives only a running Loam builder + task and requires an observable result from the published app (§6.2) |
| A-B10 | Generic-needs ledger was deferred to step 5 instead of recorded in `STATUS.md` now | Added the generic-needs ledger summary table to `STATUS.md` under `### 8. Guides and the first consumer` now (§4.1, `STATUS.md`) |
| A-B11 | Manual exit check requires `ci.yml` `Pull request title` to be `skipped` (`loam-exit-check-config.mjs:94`), not `success` | Reused `WORKFLOWS` required/skipped job rules in §6.1 and step 6 |
| A-I1–I7, N-I2 | Pre-boot frontmatter/UTF-8 error codes & deterministic cap drop; legacy `initialize`-only desktop discovery (`server/discover` stays `-32601`); `use-loam` teaching `tools/list` (not `afd-help`); offline dev-toolchain setup & Q4(b) transitive deps; `desktop-store.md` fence annotations; static catalog & `loam-renderer` inventory accuracy; new `inboundSkillsMinified` budget row & base-delta check; `document-rules.ts:254-264` & `packages/desktop/src-tauri/` paths | All taken across Status, §§1–7, §9 and Q4 |

## 11. Follow-ups

| Date | Raised by | Follow-up | Where |
| --- | --- | --- | --- |
| 2026-12-12 | Phase 8 spec draft | Mail's `N1` (sandboxed HTML content frame for native apps), `N3` (native save-file port / desktop `.zip` download) and `N5` (native surface store) stay tracked as generic Loam needs outside phase 8 unless Q3 chooses (b) | Section 4.1; `STATUS.md` |
| 2026-12-12 | Phase 8 spec review (Astra) | Optional copilot adoption of deployer-installed app `[[skills]]` requires disclosing skill names/digests and upgrade diffs in `host-setup` consent (`packages/desktop/src-tauri/src/plugins.rs:155`) plus `late/packs.ts:457` enabled/scope checks; kept out of phase 8 (`T8`) | Section 2.2, 8 |
| 2026-12-12 | Phase 8 spec draft | Mail's production `loam-plugin.toml` currently lists `darwin-arm64` only until Windows and Linux platform keychains land in Mail's engine (`plugins/mail/docs/plugin.spec.md` §14); `P8-C1` uses Mail's `test-doubles` clean-env fixture contract on Linux and Windows CI | Section 4.2 |
