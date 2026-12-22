# Specimen status

Read this before anything else in Specimen (`foundations/specimen`, with `integrations/specimen-afd`, `integrations/specimen-afd-runner`, `integrations/specimen-fast-af`, `endpoints/specimen-cli` and `endpoints/specimen-server`), and update it before you end a session that changed Specimen. It is the source of truth for the area's progress: an agent should never have to scan the code to learn what is current. `brief-status` and `start-session` read it.

There is no Specimen epic. File work with the `area:specimen` label; work that belongs to a feature goes under that feature's epic, and its feature's `STATUS.md` tracks it. If Specimen gets an epic of its own, put an `Epic:` line at the top of this file.

Started 2026-12-07 ([#4268](https://github.com/lushly-dev/afd/issues/4268)) from the [Specimens feature's archived status](../../../docs/features/complete/specimens/STATUS.md), which closed on 2026-11-14 and stays the record of the build-out (T01 to T12), and from the git log since. Reconciled against `main` at `43542cef0`.

## How to keep this file

- **Say exactly what is done and exactly what is not.** "Done" means merged to `main` with the pull request linked. Anything else is "in progress" or "open", with what remains spelled out.
- **Record how you verified it**: the command or check, and the date.
- **Write down follow-ups that are not yet issues** in [Follow-ups](#follow-ups-not-yet-issues), with the date and who raised them. Link the issue once one exists.
- **Never delete history.** Mark an entry superseded and point to what replaced it. When this file grows long, move finished entries verbatim to a `STATUS.archive-<date>.md` beside it and link it under [Archive](#archive).

## Where Specimen stands

As of 2026-12-07.

- **Release.** On npm as a preview: `@lushly-dev/specimen` is at `2.2.0-preview.11`, with the CLI, the FAST-AF plugin and the five native host packages (Linux x64 and arm64, macOS x64 and arm64, Windows x64). Installs name `@preview`; `latest` is the `0.0.0-bootstrap.0` placeholder ([the release record](../../../docs/features/complete/specimens/t08-cutover.md#the-preview-release)). Changes ship as changesets ([#2877](https://github.com/lushly-dev/afd/pull/2877)); merging the release PR is the maintainer's.
- **Consumers.** AFD's FAST-AF stories (`violet-elements`' `test:stories`: every story, the story contract, the static build's budgets, `pack-check` and `pack-export`) and Lushly's stories ([lushly#2116](https://github.com/lushly-dev/lushly/issues/2116), done 2026-11-11). Loam keeps its first patterns and saved copies in Specimen ([#3891](https://github.com/lushly-dev/afd/pull/3891)). `specimen brief` reads packs with no server ([#5568](https://github.com/lushly-dev/afd/issues/5568)). Umbel's `components` plugin serves the packs Specimen builds.
- **Agent surface.** `integrations/specimen-afd` defines the commands; `endpoints/specimen-cli` and `endpoints/specimen-server` (MCP over stdio, [#1320](https://github.com/lushly-dev/afd/pull/1320)) serve them, generated from the schemas since [#3122](https://github.com/lushly-dev/afd/pull/3122).

## The owner's decisions of 2026-12-22

Specimen's goal is to help agents use components better. That a person can review the work is a smaller, second goal. A review of the area against it found that agents could not reach a brief: the `umbel` server that serves them needs a Rust build almost no checkout has, so in this repository it had failed to start in nearly every recent session. The owner decided:

1. **The brief command comes first** ([#5568](https://github.com/lushly-dev/afd/issues/5568)): packs readable from Specimen's CLI, with nothing to build or run.
2. **A small trial before a command that checks an agent's own page** ([#5569](https://github.com/lushly-dev/afd/issues/5569)). The owner sets its decision rule and spending cap before it runs. Run on 2026-12-22 ([record](../../../docs/features/complete/component-briefs/page-check.md)): the pages reached the owner's bar, but the check's report never led to a fix, so whether to build the command is the owner's to decide.
3. **New decision, note, job and pattern features are paused, not removed,** until something uses the ones there are. Fixes to them continue. An issue that adds to them waits for the owner.

## What landed since the archive (2026-11-14 to 2026-12-07)

Each line is merged to `main`; the pull request is the evidence.

| Area | What | Merged in |
| --- | --- | --- |
| Hosts | Windows x64 native host and its package (G13, [#1262](https://github.com/lushly-dev/afd/issues/1262)) | [#1293](https://github.com/lushly-dev/afd/pull/1293) |
| Packs | Roles from shadow trees; a guide error fails the build; pack-check remount fixes and faster remounts; saved copies packed and fingerprints checked offline; a corpus generated from Zod for pack readers; settled remounts | [#1235](https://github.com/lushly-dev/afd/pull/1235), [#1340](https://github.com/lushly-dev/afd/pull/1340), [#2731](https://github.com/lushly-dev/afd/pull/2731), [#3128](https://github.com/lushly-dev/afd/pull/3128), [#3448](https://github.com/lushly-dev/afd/pull/3448), [#3152](https://github.com/lushly-dev/afd/pull/3152), [#4273](https://github.com/lushly-dev/afd/pull/4273) |
| Patterns | Pattern schema and gate checks, portable gates, native pattern gates and coverage, Pack Format 2, `pattern-save` copies ([Patterns](../../../docs/features/complete/patterns/STATUS.md)) | [#2203](https://github.com/lushly-dev/afd/pull/2203), [#2306](https://github.com/lushly-dev/afd/pull/2306), [#2525](https://github.com/lushly-dev/afd/pull/2525), [#3158](https://github.com/lushly-dev/afd/pull/3158) |
| Pointing and notes | Climb rule, pointer URI and Pick mode; `point`, `point-move`, `point-check`; pinned notes ([Pointing](../../../docs/features/complete/pointing/STATUS.md)) | [#2190](https://github.com/lushly-dev/afd/pull/2190), [#2353](https://github.com/lushly-dev/afd/pull/2353), [#2512](https://github.com/lushly-dev/afd/pull/2512) |
| Design decisions | Capture sets, comparison, decision records, review, `require-human` confirmations, decision cards, panel walks and reviews, design-observe ([Design Decisions](../../../docs/features/complete/design-decisions/STATUS.md)) | [#2289](https://github.com/lushly-dev/afd/pull/2289) and the 2026-11-23 to 2026-11-25 series |
| Jobs | Job entries, job commands, the `specimen-afd-runner` integration and the `jobs@1` obligation set ([Screens from Jobs](../../../docs/features/complete/screens-from-jobs/STATUS.md)) | [#2326](https://github.com/lushly-dev/afd/pull/2326), [#2354](https://github.com/lushly-dev/afd/pull/2354), [#2376](https://github.com/lushly-dev/afd/pull/2376), [#2388](https://github.com/lushly-dev/afd/pull/2388) |
| State contract | `component-state@1`: codes and play helpers, the gaps the C1 review found, deferred state members and protected fields ([Controls](../../../docs/features/active/controls/STATUS.md), epic [#3741](https://github.com/lushly-dev/afd/issues/3741)) | [#4288](https://github.com/lushly-dev/afd/pull/4288), [#4347](https://github.com/lushly-dev/afd/pull/4347), [#4478](https://github.com/lushly-dev/afd/pull/4478) |
| Bench | Playwright 1.65.1; the static build fails on waste and reports size deltas; `specimen serve`; Chromium's sandbox kept; optional peers | [#3350](https://github.com/lushly-dev/afd/pull/3350), [#2644](https://github.com/lushly-dev/afd/pull/2644), [#2995](https://github.com/lushly-dev/afd/pull/2995), [#4026](https://github.com/lushly-dev/afd/pull/4026), [#2232](https://github.com/lushly-dev/afd/pull/2232), [#3113](https://github.com/lushly-dev/afd/pull/3113) |

## Open work

The open `area:specimen` issues, as of 2026-12-07 (`gh issue list --label area:specimen --state open`), leaving out #4268, which this file closes, and the Controls epic [#3741](https://github.com/lushly-dev/afd/issues/3741), whose Specimen work is #2489:

| Issue | What | State |
| --- | --- | --- |
| [#4824](https://github.com/lushly-dev/afd/issues/4824) | `buildStatic` tree-shakes side-effect-only `src/**/*.define.ts` imports when `package.json` scopes `sideEffects` to `dist/` | In progress on `t3/lushly-perf-specimen-rss`: pre-resolve `sourceSideEffects` plugin in `buildStatic` clears Vite's `moduleSideEffects: false` for consumer source files while keeping dependencies and Specimen's own runtime tree-shaken; also disables Vite's modulepreload polyfill (`shellBytes` 71,106 → 70,633 B on `violet-elements`) and adds per-importer `axe.min.js` selection plus `jest-dom`-scoped `aria-query` deduplication in the native host bundler |
| [#3114](https://github.com/lushly-dev/afd/issues/3114) | `pack-check` reuses a first pass the caller already ran | Done, merged in [#4651](https://github.com/lushly-dev/afd/pull/4651): `contract({ keepPackPass: true })` keeps a pack pass in the bench, and `pack`/`packCheck` with `reusePass` run only pass 2 and the remounts when it matches. A library option for now: the commands' schemas do not take it, since an exported schema's change needs a Specimen major ([#4645](https://github.com/lushly-dev/afd/issues/4645)). `violet-elements`' `test:stories` uses it: 870 s to 641 s wall, the pack check 622 s to 371 s, same 83 records and 0 unstable (Linux, load 42 to 50, 2026-12-07) |
| [#4645](https://github.com/lushly-dev/afd/issues/4645) | Take `keepPackPass` and `reusePass` in the MCP commands | In progress: owner decided 2026-12-07 for the API-report rule over a Specimen major; `api-report-diff.mjs` counts added optional schema/object fields as `minor`, `contractRequestSchema`/`contractRunSchema`/`packRequestSchema`/`packCheckRequestSchema`/`packRunSchema`/`packCheckRunSchema` accept `keepPackPass`/`reusePass` and return `packPass`/`firstPass`, and `specimen-afd` descriptions note the one-bench / MCP-session scope |
| [#4359](https://github.com/lushly-dev/afd/issues/4359) | `component-state@1` compares the literal text `[undefined]` equal to `undefined` | In review on `fleet/4359-specimen-undefined-text`: `describe()` gives `undefined` as `{ $undefined: true }`, which no string equals and which JSON keeps, with a recorder and an evaluator case |
| [#2489](https://github.com/lushly-dev/afd/issues/2489) | Controls phase C, the state contract, in Specimen and `violet-elements` | Deferred, under [#3741](https://github.com/lushly-dev/afd/issues/3741) |
| [#2828](https://github.com/lushly-dev/afd/issues/2828) | Lushly claims `violet-elements` patterns as a second consumer (Patterns D3) | Deferred, blocked |
| [#2214](https://github.com/lushly-dev/afd/issues/2214) | Design Decisions slice 2: `decision-discard` and `decision-restore` | Done 2026-12-14 ([#5205](https://github.com/lushly-dev/afd/pull/5205)): `discardDecision`/`restoreDecision` with git `revision`/`discardedAt`, `CHOSEN_VARIANT`/`EXPORT_MISSING` refusals, static export verification, CLI flags/positionals, and MCP `require-human` form elicitation |
| [#2045](https://github.com/lushly-dev/afd/issues/2045) | Point-scoped token preview and outside diff for `specimen-impact` | Deferred, blocked |
| [#2040](https://github.com/lushly-dev/afd/issues/2040) | Screens from Jobs slice 2: job review against Design Decisions | In progress on `t3/verify-phase5b-specimen-jobs` |
| [#1967](https://github.com/lushly-dev/afd/issues/1967) | Pointer type (coarse or fine) in the specimen context | Deferred, blocked |
| [#1262](https://github.com/lushly-dev/afd/issues/1262) | Windows x64 native host: implemented in #1293; what is left needs an operator | Deferred |
| [#1211](https://github.com/lushly-dev/afd/issues/1211) | Optional T09 and T10: Violet context, observed impact and lens | Deferred, needs a decision |
| [#1169](https://github.com/lushly-dev/afd/issues/1169) | Post-cutover evidence and host follow-ups | Deferred |

## Follow-ups not yet issues

| Date | Raised by | Follow-up |
| --- | --- | --- |
| 2026-12-07 | #3114 session | `violet-elements`' `test:stories` uses the kept pass; Lushly's queue final, the other caller #3114 names, can take it up the same way in Lushly's repository |

## Session log

- **2026-12-22** ([#5569](https://github.com/lushly-dev/afd/issues/5569)): ran the page-check trial, 45 sessions on `main` at `b7aee6223`, with a throwaway script and no change to Specimen ([record](../../../docs/features/complete/component-briefs/page-check.md)). It found that `violet-tree` ignores a `value` set in markup ([#5602](https://github.com/lushly-dev/afd/issues/5602)).

- **2026-12-22** ([#5568](https://github.com/lushly-dev/afd/issues/5568)): added `specimen-brief`: `briefComponents` in `foundations/specimen/src/brief.ts` with pack discovery in `brief-packs.ts`, the command last in `createSpecimenCommands` and first of the MCP server's first-class tools, the CLI's `brief` with no bench, `scripts/components-brief.mjs` for this repository, and the markup hook naming it. The five jobs are scenario files in `endpoints/specimen-server/scenarios/brief/`, replayed by `src/brief.scenarios.test.ts`. The Component Briefs form page's seven components take 21,645 bytes, against 30,286 from Umbel's brief.

- **2026-12-21** ([#5469](https://github.com/lushly-dev/afd/issues/5469)) In progress on `t3/bench-cache-close-race`: extracted and extended `optimizerWrites()` in `foundations/specimen/src/vite-optimizer-writes.ts` (wired and re-exported from `foundations/specimen/src/vite.ts`) with ref-counted bench-cache (`.vite`) commit-span, `fs.rename`, and `fsp.rm` tracking attached to each Vite dev environment's `depsOptimizer` so `startBenchServer().close()` waits for pending zero-dependency `onCrawlEnd` commits/renames and unawaited temp cleanups before removing the bench root, separates writer starts (`buildStart`, `_metadata.json`, `fs.rename`) from cleanup starts (`fsp.rm`) so nested `.vite` cleanups never mask genuine removal errors, removes again only when a late writer began during teardown (and only retries directory-race errors `ENOTEMPTY`/`EBUSY`/`EPERM` on a late writer), restores hooks in `finally`, and propagates genuine removal errors on the first root attempt without retries or suppression. Added deterministic barrier regressions in `foundations/specimen/src/serve.test.ts` (confirmed 3/3 red runs on base `d41ccbd577c7` before repair reproducing `ENOTEMPTY` and premature `deps_temp_*` deletion for both reload error handlers, and confirmed red on `cad7e2487` for nested `.vite` cleanup overlapping `EACCES`) covering both handlers, commit retry-gap/temp-cleanup/late-rename ordering, concurrent bench root ref-counting, and genuine `EACCES`/`ENOTEMPTY` error propagation with and without nested `.vite` cleanup. Verified on Linux (Node 26.13.1) with `@lushly-dev/specimen` build, typecheck, full unit suite, `src/lifecycle.test.ts` (including `#809`), `pnpm test:tooling`, and `pnpm verify`; awaiting FM-authorized Windows load verification before delivery (cross-provider review satisfied by Gemini 4 Neon `high` + Claude Opus 5.5 `high` while Codex/Astra is unavailable).

- **2026-12-20** Review, comparison and browser notices use an even outline so the accent stays clear of rounded corners (merged in #5509). Ran `pnpm -F @lushly-dev/specimen build` and `pnpm -F @lushly-dev/specimen test`.

- **2026-12-15** ([#2040](https://github.com/lushly-dev/afd/issues/2040)) Standalone Phase 5b verification is in progress. Ran `pnpm -F @lushly-dev/specimen-server exec vitest run src/server.test.ts -t "Screens from Jobs"` against disposable job capture sets. The MCP tests cover Jobs 4, 5, 7 and 10 with a fixture HumanRelay and the server's default `require-human` policy.

- **2026-12-14** ([#2214](https://github.com/lushly-dev/afd/issues/2214)): implemented Design Decisions Phase 6 (`decision-discard` and `decision-restore`, `mutation: true`, `confirmPrompt`) across `foundations/specimen`, `integrations/specimen-afd`, `endpoints/specimen-cli`, and `endpoints/specimen-server`, with git `revision`/`discardedAt` recording, static export verification, `CHOSEN_VARIANT` and `EXPORT_MISSING` refusals, CLI flag/positional support, and MCP `confirmations: 'require-human'` form elicitation. Per staff decision (keeping the `specimen-afd` major window closed), added a narrow `minor` rule in `scripts/release/api-report-diff.mjs` for strict append-only `ZodCommandDefinition` additions to `createSpecimenCommands`'s `readonly` return tuple (exact-length type assertions or fixed-arity destructuring without a rest element may error; widening to `readonly ZodCommandDefinition[]` waits for the next major). Verified with `decision-lifecycle.test.ts` (Scenario 02 6/6 and Scenario 09 5/5), `validate.test.ts`, `commands.test.ts`, `cli.test.ts`, `server.test.ts`, `api-report.test.mjs`, and an `InProcessExecutor` replay of the verbatim Scenario 02/09 YAML files.

- **2026-12-09** ([#4824](https://github.com/lushly-dev/afd/issues/4824)): fixed `buildStatic` stripping side-effect-only consumer source imports when `package.json` scopes `sideEffects` to `dist/` (with browser regression test in `src/static-build.test.ts` and live check on `violet-button`), disabled Vite's modulepreload polyfill in `buildStatic` (−473 B shell), added per-importer `axe.min.js` selection and `jest-dom`-scoped `aria-query` deduplication in `host/src/bundle.rs` (with Rust unit and end-to-end bundle tests), and projected `violet-elements`'s 1.59 MB `custom-elements.json` to a 12.8 kB events-only manifest for Specimen preview. Verified with `cargo test --locked`, Specimen unit suite, `src/static-build.test.ts`, and `node scripts/fast-af-generated.mjs`.

- **2026-12-09** ([#4645](https://github.com/lushly-dev/afd/issues/4645)): taught `api-report-diff.mjs` that added optional fields on exported Zod schemas and inline object types are `minor`, added `keepPackPass`/`packPass` and `reusePass`/`firstPass` to Specimen's command schemas and `specimen-afd` descriptions, and updated `pack-check-request.test.ts` and `commands.test.ts`.
- **2026-12-07** ([#4268](https://github.com/lushly-dev/afd/issues/4268), [#3114](https://github.com/lushly-dev/afd/issues/3114)): started this file; `contract` can keep a pack pass and `pack`/`packCheck` can reuse it. Verified with Specimen's unit suite, `src/pack-run.test.ts` in Chromium (15 of 15), `specimen-afd`'s tests and `violet-elements`' `test:stories` with and without reuse.

## Archive

- [Specimens feature status](../../../docs/features/complete/specimens/STATUS.md): the build-out to 2026-11-14 (T01 to T12), the preview release, the owner's decisions and the follow-ups of that time.
