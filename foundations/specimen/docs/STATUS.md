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

## Linux x64 host in CI

In progress on `t3/ready-lushly-dev-afd-6018` ([#6018](https://github.com/lushly-dev/afd/issues/6018)).
Specimen builds the release host on Ubuntu 22.04 for the Linux x64 package, stories, Chromium and
Patterns. The other platforms still build in parallel. On 2026-12-31, `pnpm check:ci` confirmed
the local suite still includes the build. The PR run will measure runner time and elapsed time.

## Site bundle

Merged in #5892 (2026-12-25). `scripts/build-site-specimen.mjs` could
not bundle `specimen-afd` for the site, because the commands had come to import four names its shim lacked.
The shim is now `scripts/site-specimen-shim.mjs`, and `scripts/build-site-specimen.test.mjs` fails when a
name is missing or the bundle would need Node. The list filter moved to `src/list-filter.ts` so the site
can bundle it; `pattern-gates.ts` still exports it. That PR did not regenerate the committed bundle and captures:
the bundle was from `2.2.0-preview.4` and the captures from `2.2.0-preview.6` (capture
version 0.9), and a new bundle refuses those captures, so they had to be replaced together.

The old bundle and captures were superseded by [#6052](https://github.com/lushly-dev/afd/pull/6052) (merged
2026-12-26), which rebuilt both together: `specimen-afd` `2.2.0-preview.8`, with captures from bench
`2.2.0-preview.11` (capture version 0.10, Chromium 159). The page now lists all 52 commands, and
`scripts/build-site-specimen.test.mjs` fails when the page and the bundle disagree. `scripts/check-site.mjs`
requires the component and rule files in `site/umbel/pack` to match `site/specimen/pack`, so a refresh that
changes them must also re-record Umbel's run with `scripts/build-site-umbel.mjs`. Verified on 2026-12-25 with
`pnpm verify`, and by opening both Specimen pages in Chromium at eight widths and both Umbel pages at three.

## Bench shell with Vite 8.3.7

In progress in [#5731](https://github.com/lushly-dev/afd/pull/5731) for #5658.
On 2026-12-24, building the Violet Elements bench against the merge with `d5610062e`
measured 71,533 bytes before sharing the lazy expectations import and 71,369 after.
The limit remains 71,500 bytes. The same three callers load expectations on demand.

## The owner's decisions of 2026-12-22

Specimen's goal is to help agents use components better. That a person can review the work is a smaller, second goal. A review of the area against it found that agents could not reach a brief: the `umbel` server that serves them needs a Rust build almost no checkout has, so in this repository it had failed to start in nearly every recent session. The owner decided:

1. **The brief command comes first** ([#5568](https://github.com/lushly-dev/afd/issues/5568)): packs readable from Specimen's CLI, with nothing to build or run.
2. **A small trial before a command that checks an agent's own page** ([#5569](https://github.com/lushly-dev/afd/issues/5569)). The owner sets its decision rule and spending cap before it runs. Run on 2026-12-22 ([record](../../../docs/features/complete/component-briefs/page-check.md)): the pages reached the owner's bar, but the check's report never led to a fix. A follow-up asked for the same result without giving the check: the 8 pages it finished were as good, but 6 of the 8 agents wrote their own browser script, at more than twice the cost. Part of that cost is the trial's own, since Specimen's browser host was not built in its checkouts. The owner approved the command that day: `specimen page-check`.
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

GitHub holds the list, and this file keeps no copy of it. To see every open issue:

```bash
gh issue list --repo lushly-dev/afd --label area:specimen --state open --limit 1000
```

Without `--limit`, `gh` stops at 30. An issue's `status:` label says whether it is deferred, and its body or comments say why (`gh issue view <number> --repo lushly-dev/afd --json title,body,comments`). On an epic, `status:deferred` is a [convention, not a hold](../../../.claude/skills/triage-issues/references/epics.md). Record a reason on the issue, not here.

One rule is not on the issues: an issue that adds a decision, note, job or pattern feature waits for the owner, whatever its labels say. It is decision 3 of [2026-12-22](#the-owners-decisions-of-2026-12-22).

## Follow-ups not yet issues

| Date | Raised by | Follow-up |
| --- | --- | --- |
| 2026-12-07 | #3114 session | `violet-elements`' `test:stories` uses the kept pass; Lushly's queue final, the other caller #3114 names, can take it up the same way in Lushly's repository |

## Session log

- **2027-01-02** ([#6755](https://github.com/lushly-dev/afd/issues/6755), merged in [#6864](https://github.com/lushly-dev/afd/pull/6864)). Batch `decision-record` calls on bound pattern fork cards now stage `specimen.config.json` `patternBindings` updates cumulatively in memory across cards during preflight and write each modified config file once in Phase 2, keeping the pre-call bytes as its rollback backup. Approving multiple bound fork cards keeps all bindings, rejecting multiple staged forks removes all of them while preserving unrelated bindings, and midway write failures restore the pre-call config. Verified with `vitest run src/pattern-fork.test.ts src/cards-release.test.ts` after confirming the two new batch approve and batch reject regression tests failed on `main`.

- **2027-01-02** ([#6770](https://github.com/lushly-dev/afd/issues/6770), merged in [#6877](https://github.com/lushly-dev/afd/pull/6877)). `recordEvents` in `foundations/specimen/src/browser/events.ts` now deduplicates per dispatch by recording only at the outermost observed capture listener on `event.composedPath()` for that event type instead of retaining seen `Event` instances in a `WeakSet`, so re-dispatching the same `Event` object across steps, synchronously back-to-back, or after `initEvent()` records each dispatch once while still collapsing multiple capture listeners for one dispatch and staying within `SHELL_BUDGET`. Extended `foundations/specimen/src/events.test.ts` and `foundations/specimen/fixtures/events/` with four regression tests.

- **2027-01-02** ([#6774](https://github.com/lushly-dev/afd/issues/6774), merged in [#6879](https://github.com/lushly-dev/afd/pull/6879)). `computePatternCoverage` now marks `patterns@1` coverage incomplete (`complete: false`) with a `reason` when an explicit `pattern` filter matches no implementations, while keeping components that no pattern applies to complete when no `pattern` filter is given. Added optional `reason` to `PatternCoverage` and `patternCoverageSchema` and regenerated API reports. Verified with `vitest run src/pattern-gates-edge.test.ts` after confirming the new regression test failed on `main`.

- **2027-01-02** ([#6754](https://github.com/lushly-dev/afd/issues/6754), merged in [#6863](https://github.com/lushly-dev/afd/pull/6863)). Withdrawing a `panel-review` run now marks the run's provisional panel `answer` decisions with `withdrawn: true`, `withdrawnAt`, and `withdrawnReason` (never touching person-made answers or decisions owned by another active run), rolls back newly recorded provisional answers on failed run publication, and excludes withdrawn provisional panel answers (and legacy withdrawn run records) in `specimen-review` and `decision-list`. Verified with `vitest run src/panel-review-calibrate.test.ts src/review.test.ts src/decisions.test.ts src/cards-release.test.ts`, `@lushly-dev/specimen` and `@lushly-dev/specimen-afd` unit suites, `pnpm check`, and `pnpm test:specimen` after confirming the four new regression tests failed on `main`.

- **2027-01-01** ([#6752](https://github.com/lushly-dev/afd/issues/6752), in progress). `compareCardOrder` in `foundations/specimen/src/cards.ts` now orders approved cards by decision instant (from validated `approve` card decision records in `specimens/decisions/`) or `createdAt` via `parseIsoClockMs` before breaking ties by decision id and card id, loading decision files lazily only for candidate waiver/removal cards. Reintroducing a keep waiver after an approved merge removal now always surfaces a new open `keep-waiver` card regardless of random decision id order, while post-removal approvals still cover the waiver. Verified with `vitest run src/cards-release.test.ts src/pattern-fork.test.ts` and `pnpm -F @lushly-dev/specimen test` after confirming all five added regression tests failed on `main`.

- **2027-01-01** ([#6732](https://github.com/lushly-dev/afd/issues/6732), in progress). Coverage no longer treats an `absent: true` event expectation as proof that an `event:<name>` obligation fired: `ExpectationRecord` records `absent: true` when an event expectation checks for absence, and `unproven()` requires a non-absent event expectation. Event obligation evidence now reads the matching capture's own checkpoint and element instead of taking the first target for the specimen id. Verified with `vitest run src/coverage.test.ts src/events.test.ts src/coverage-evidence-count.test.ts` after confirming the two new regression tests failed on `main`.

- **2027-01-01** ([#1967](https://github.com/lushly-dev/afd/issues/1967), in progress). Capture and point contexts accept a primary pointer type. The point and set tests failed before the change and passed afterward. Chromium confirmed both pointer types and the default at a fixed viewport in the driver tests. Pattern gates and implementation limits wait for the reader rollout in [#5596](https://github.com/lushly-dev/afd/issues/5596).

- **2027-01-01** ([#6436](https://github.com/lushly-dev/afd/issues/6436), merged in [#6620](https://github.com/lushly-dev/afd/pull/6620)). A one-component pack build remounts only examples owned by that component. Both capture passes still include cases that render it inside another component. Verified with `vitest run src/pack-select.test.ts` and byte comparisons of the field and nested option records from 33 synthetic cases.

- **2027-01-01** ([#6543](https://github.com/lushly-dev/afd/issues/6543), in progress). Pack builds now keep digests and library tags from the comparison pass, including saved passes. The pack selection tests passed, and a synthetic 1,200-case build produced identical files with 89.5 MiB retained after pass two, down from 165.0 MiB. Review and merge remain.

- **2026-12-29** ([#6413](https://github.com/lushly-dev/afd/issues/6413), in progress). Specimen tests now retry temporary directory removal up to ten times when Windows briefly locks a folder after the bench closes. Compared the 52 edited test files and their shared Vite fixture with the base and verified that only retry options and formatting changed.

- **2026-12-25** (in progress): the MCP server records a person's decision on a design card only for the text the person was asked about (`wrapSpecimenHumanRelay` in `endpoints/specimen-server/src/server.ts`). It kept that text's digest in memory and skipped the check without one, as when the card did not read at the time, after a restart, or when the relay named the question by a new state. The cards now go into the input the relay binds, as `decidedCards`, so a card that changes is asked about again, and the person's page can show exactly what is bound. A card that changes after the answer is `STALE_CARD`, and a card that does not read is refused before anyone is asked. Five of the six new tests in `server.test.ts` failed before the fix; the late change was refused before too.

- **2026-12-25** ([#5788](https://github.com/lushly-dev/afd/issues/5788), in progress): replaced the "Open work" table of 2026-12-07 with the command that lists the issues, since 7 of its 13 had closed and newer ones were missing. The [table as it stood](https://github.com/lushly-dev/afd/blob/caab5d3e6ac2913284195fdcf6ed10aadc0a3bc4/foundations/specimen/docs/STATUS.md#open-work) keeps its notes on the closed ones. Checked on GitHub that every deferred issue gives its reason, apart from the Controls epic (#3741), where the label is a convention.

- **2026-12-25** ([#5713](https://github.com/lushly-dev/afd/issues/5713), merged in [#5888](https://github.com/lushly-dev/afd/pull/5888)): the CLI refuses an empty argument, where it dropped one, so `specimen baseline ""` recorded a new baseline for every specimen (`parseSpecimenArgs` in `endpoints/specimen-cli/src/schema-cli.ts`). `endpoints/specimen-cli/src/empty-positional.test.ts` failed before the fix and passes after it.

- **2026-12-24** ([#5705](https://github.com/lushly-dev/afd/issues/5705), in progress): the native host quotes the ARIA snapshot line of an element with a name and no children when YAML would misread it, as Playwright 1.65.1 does: an empty text field, an element with no children, and one whose only text repeats its name (`element()` in `foundations/specimen/host/src/aria.rs`). Snapshots with such names differ from earlier ones. `foundations/specimen/host/tests/aria_childless_key.rs` failed before the fix and passes after it; no browser was used for that test.

- **2026-12-24**: the MCP server lists `specimen-page-check` beside `specimen-brief`, so an agent sees its options without a lookup. It takes the place of `panel-walk`, which is reached through `afd-call`: `panel-review` runs walks itself.

- **2026-12-24** ([#5779](https://github.com/lushly-dev/afd/issues/5779), merged in [#5781](https://github.com/lushly-dev/afd/pull/5781)): `specimen --help` lists the commands and `specimen COMMAND --help` a command's arguments and options, from the schemas (`endpoints/specimen-cli/src/help.ts`). Every request field now has a description, where 431 of the CLI's 440 options had none, and a test holds the CLI to that. MCP callers read the same text: the input schemas of the eight tools the server lists grew from about 4,800 to 9,800 bytes. A request's context uses `requestContextSchema`, a described copy of `contextSchema`, so the published pattern schemas are unchanged. Not done: the empty ID in [#5713](https://github.com/lushly-dev/afd/issues/5713), and `--name=value`, which only `serve` accepts.

- **2026-12-23** (merged in [#5689](https://github.com/lushly-dev/afd/pull/5689)): the settled accessibility check, and so `page-check` and its picture, waits up to a second for transitions and animations to end (`untilAnimationsEnd` in `foundations/specimen/src/browser/quiet.ts`). The style that pauses them sits in the page's head and does not reach a shadow root, so a `violet-button` still fading to a dark theme was reported at a contrast of 2.4 to 1. The check itself restarts the page's own keyframe animations, so the wait comes again before the capture; without it a page that fades in was photographed blank. Verified on Linux with `pnpm -F @lushly-dev/specimen test`, the browser suites and `specimen page-check` over Violet's 85 story files: all 489 stories pass. Each page waits at most two seconds more, one before each look; over the whole set that cost less than the machine's own variation (37 to 53 s, against 42 to 43 s before).

- **2026-12-23** ([#5637](https://github.com/lushly-dev/afd/issues/5637), merged in [#5661](https://github.com/lushly-dev/afd/pull/5661)): updated `person()` and `script()` in `foundations/specimen/src/evidence.ts` to yield one microtask turn and wait two animation frames when `requestAnimationFrame` is available and no `__specimenState` recorder is installed, matching `browser/state.ts`'s frame settle without installing the contract recorder or adding the 100 ms event-quiet wait. Added unit tests in `src/evidence.test.ts` and an isolated synthetic State story test in `src/state.test.ts` running the same async-rendering story under both `bench.contract()` and `bench.run()`. Verified on Linux (Node 26.13.1) with `@lushly-dev/specimen` build, typecheck, unit suite, `src/state.test.ts`, and 4/4 passing `specimen run` checks on `components-combobox--state`, `conversation-composer--state`, and `components-toast--state`.

- **2026-12-23** ([#5630](https://github.com/lushly-dev/afd/issues/5630), in progress). The native host opens story files with spaces in their names, reports line and column for story syntax errors and includes stable bench paths for failed loads. On Linux, all 72 tests passed with `cargo test --locked`, including a request for a bundled story with a space in its name. Formatting, Clippy and the Specimen provenance checks passed. Delivery checks and merge remain pending.

- **2026-12-22** ([#5569](https://github.com/lushly-dev/afd/issues/5569), merged in [#5638](https://github.com/lushly-dev/afd/pull/5638)): added `specimen-page-check`: `checkPage` in `foundations/specimen/src/page-check.ts` opens a story file the configuration need not list, with the project's preview, plugins, static files and network rules, and reports errors, undefined elements, broken accessibility rules and a picture's path. The CLI's `page-check` needs no bench or configuration. `scripts/page-check.mjs` runs it in this repository after `pnpm install` alone: 9 seconds the first time, with the published native host downloaded and the missing packages built, then 1 second. The three jobs are scenario files in `endpoints/specimen-server/scenarios/page-check/`, replayed by `page-check.scenarios.test.ts` in the scenarios job. It checks story files only, not HTML pages or native specimen modules, and does not judge how a page looks. An undefined element a story adds to the body, beside its root, is now recorded in every capture; all 489 Violet stories and their pack stay the same. Verified on Linux with Specimen's whole suite, the scenarios and the packed consumers, and on 179 pages from 28 of Violet's story files: 176 clean, with no warning. The other three fail under `specimen run` too ([#5637](https://github.com/lushly-dev/afd/issues/5637)). Gaps in the host's own messages are [#5630](https://github.com/lushly-dev/afd/issues/5630).

- **2026-12-22** ([#5569](https://github.com/lushly-dev/afd/issues/5569)): ran the page-check trial, 45 sessions on `main` at `b7aee6223`, with a throwaway script and no change to Specimen ([record](../../../docs/features/complete/component-briefs/page-check.md)). It found that `violet-tree` ignores a `value` set in markup ([#5602](https://github.com/lushly-dev/afd/issues/5602)).

- **2026-12-22** ([#5568](https://github.com/lushly-dev/afd/issues/5568)): added `specimen-brief`: `briefComponents` in `foundations/specimen/src/brief.ts` with pack discovery in `brief-packs.ts`, the command last in `createSpecimenCommands` and first of the MCP server's first-class tools, the CLI's `brief` with no bench, `scripts/components-brief.mjs` for this repository, and the markup hook naming it. The five jobs are scenario files in `endpoints/specimen-server/scenarios/brief/`, replayed by `src/brief.scenarios.test.ts`. The Component Briefs form page's seven components take 21,645 bytes, against 30,286 from Umbel's brief.

- **2026-12-21** ([#5469](https://github.com/lushly-dev/afd/issues/5469)) In progress on `t3/bench-cache-close-race`: extracted and extended `optimizerWrites()` in `foundations/specimen/src/vite-optimizer-writes.ts` (wired and re-exported from `foundations/specimen/src/vite.ts`) with ref-counted bench-cache (`.vite`) commit-span, `fs.rename`, and `fsp.rm` tracking attached to each Vite dev environment's `depsOptimizer` so `startBenchServer().close()` waits for pending zero-dependency `onCrawlEnd` commits/renames and unawaited temp cleanups before removing the bench root, separates writer starts (`buildStart`, `_metadata.json`, `fs.rename`) from cleanup starts (`fsp.rm`) so nested `.vite` cleanups never mask genuine removal errors, removes again only when a late writer began during teardown (and only retries directory-race errors `ENOTEMPTY`/`EBUSY`/`EPERM` on a late writer), restores hooks in `finally`, and propagates genuine removal errors on the first root attempt without retries or suppression. Added deterministic barrier regressions in `foundations/specimen/src/serve.test.ts` (confirmed 3/3 red runs on base `d41ccbd577c7` before repair reproducing `ENOTEMPTY` and premature `deps_temp_*` deletion for both reload error handlers, and confirmed red on `cad7e2487` for nested `.vite` cleanup overlapping `EACCES`) covering both handlers, commit retry-gap/temp-cleanup/late-rename ordering, concurrent bench root ref-counting, and genuine `EACCES`/`ENOTEMPTY` error propagation with and without nested `.vite` cleanup. Verified on Linux (Node 26.13.1) with `@lushly-dev/specimen` build, typecheck, full unit suite, `src/lifecycle.test.ts` (including `#809`), `pnpm test:tooling`, and `pnpm verify`; awaiting FM-authorized Windows load verification before delivery (cross-provider review satisfied by Gemini 4 Neon `high` + Claude Opus 5.5 `high` while Codex/Astra is unavailable).

- **2026-12-20** Review, comparison and browser notices use an even outline so the accent stays clear of rounded corners (merged in #5509). Ran `pnpm -F @lushly-dev/specimen build` and `pnpm -F @lushly-dev/specimen test`.

- **2026-12-15** ([#2040](https://github.com/lushly-dev/afd/issues/2040)) Standalone Phase 5b verification is in progress. Ran `pnpm -F @lushly-dev/specimen-server exec vitest run src/server.test.ts -t "Screens from Jobs"` against disposable job capture sets. The MCP tests cover Jobs 4, 5, 7 and 10 with a fixture HumanRelay and the server's default `require-human` policy.

- **2026-12-14** ([#2214](https://github.com/lushly-dev/afd/issues/2214)): implemented Design Decisions Phase 6 (`decision-discard` and `decision-restore`, `mutation: true`, `confirmPrompt`) across `foundations/specimen`, `integrations/specimen-afd`, `endpoints/specimen-cli`, and `endpoints/specimen-server`, with git `revision`/`discardedAt` recording, static export verification, `CHOSEN_VARIANT` and `EXPORT_MISSING` refusals, CLI flag/positional support, and MCP `confirmations: 'require-human'` form elicitation. Per staff decision (keeping the `specimen-afd` major window closed), added a narrow `minor` rule in `scripts/release/api-report-diff.mjs` for strict append-only `ZodCommandDefinition` additions to `createSpecimenCommands`'s `readonly` return tuple (exact-length type assertions or fixed-arity destructuring without a rest element may error; widening to `readonly ZodCommandDefinition[]` waits for the next major). Verified with `decision-lifecycle.test.ts` (Scenario 02 6/6 and Scenario 09 5/5), `validate.test.ts`, `commands.test.ts`, `cli.test.ts`, `server.test.ts`, `api-report.test.mjs`, and an `InProcessExecutor` replay of the verbatim Scenario 02/09 YAML files.

- **2026-12-13** ([#4762](https://github.com/lushly-dev/afd/issues/4762), [#5112](https://github.com/lushly-dev/afd/pull/5112)): `contract` no longer counts a `parameters.docs.description` or `parameters.a11yException` set to `undefined` (serialized as `{ $undefined: true }`) or left blank as present. Four paired fixtures in `compat/contract` (`x-docs-undefined`, `x-docs-empty`, `x-a11y-undefined`, `x-a11y-empty`) failed before the fix and pass after it. Verified with `src/contract.test.ts` (22 of 22).

- **2026-12-09** ([#4824](https://github.com/lushly-dev/afd/issues/4824)): fixed `buildStatic` stripping side-effect-only consumer source imports when `package.json` scopes `sideEffects` to `dist/` (with browser regression test in `src/static-build.test.ts` and live check on `violet-button`), disabled Vite's modulepreload polyfill in `buildStatic` (−473 B shell), added per-importer `axe.min.js` selection and `jest-dom`-scoped `aria-query` deduplication in `host/src/bundle.rs` (with Rust unit and end-to-end bundle tests), and projected `violet-elements`'s 1.59 MB `custom-elements.json` to a 12.8 kB events-only manifest for Specimen preview. Verified with `cargo test --locked`, Specimen unit suite, `src/static-build.test.ts`, and `node scripts/fast-af-generated.mjs`.

- **2026-12-09** ([#4645](https://github.com/lushly-dev/afd/issues/4645)): taught `api-report-diff.mjs` that added optional fields on exported Zod schemas and inline object types are `minor`, added `keepPackPass`/`packPass` and `reusePass`/`firstPass` to Specimen's command schemas and `specimen-afd` descriptions, and updated `pack-check-request.test.ts` and `commands.test.ts`.
- **2026-12-07** ([#4268](https://github.com/lushly-dev/afd/issues/4268), [#3114](https://github.com/lushly-dev/afd/issues/3114)): started this file; `contract` can keep a pack pass and `pack`/`packCheck` can reuse it. Verified with Specimen's unit suite, `src/pack-run.test.ts` in Chromium (15 of 15), `specimen-afd`'s tests and `violet-elements`' `test:stories` with and without reuse.

## Archive

- [Specimens feature status](../../../docs/features/complete/specimens/STATUS.md): the build-out to 2026-11-14 (T01 to T12), the preview release, the owner's decisions and the follow-ups of that time.
