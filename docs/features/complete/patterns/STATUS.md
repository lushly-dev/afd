# Patterns: status

Epic: [#1073](https://github.com/lushly-dev/afd/issues/1073) (closes on merge of this archive; Slice 1 and Specimen Slice 2 complete); Slice 2 Umbel copy serving and Loam adoption followed under [#3712](https://github.com/lushly-dev/afd/issues/3712), which closed with the Slice 2 exit on 2026-12-02. File new work as its own issue.

Read this before the [proposal](patterns.proposal.md). It records exactly what is done and what is
not, so an agent never has to scan the code to learn what is current. It follows the shape of the
[Component Briefs status](../../complete/component-briefs/STATUS.md).

## How to keep this file

- "Done" means merged to `main` with evidence linked. Anything else is "in progress" or "open",
  with what remains spelled out.
- Record how you verified it, the command or check, and the absolute date.
- Write down follow-ups that are not yet issues, with the date and who raised them. Link the issue
  when one exists.
- Never delete history. Mark an entry superseded and point to what replaced it.

## Status block

- **State:** complete — partially complete archive (closing Epic [#1073](https://github.com/lushly-dev/afd/issues/1073) on 2026-12-01 with all of Slice 1 and Specimen Slice 2 merged: Phase 0 step 0.5 **go with changes** approved 2026-11-22 on
  [#1966](https://github.com/lushly-dev/afd/issues/1966); Phase A specification
  [#2133](https://github.com/lushly-dev/afd/issues/2133) merged in
  [#2139](https://github.com/lushly-dev/afd/pull/2139); Phase B Step B1
  [#2144](https://github.com/lushly-dev/afd/issues/2144) merged in
  [#2203](https://github.com/lushly-dev/afd/pull/2203); Phase B Step B2
  [#2145](https://github.com/lushly-dev/afd/issues/2145) merged in
  [#2306](https://github.com/lushly-dev/afd/pull/2306); Phase B Step B3
  [#2146](https://github.com/lushly-dev/afd/issues/2146) merged in
  [#2525](https://github.com/lushly-dev/afd/pull/2525); Phase B Step B5 Slice 1
  [#2147](https://github.com/lushly-dev/afd/issues/2147) and Phase C Step C1
  [#2148](https://github.com/lushly-dev/afd/issues/2148) merged in
  [#2565](https://github.com/lushly-dev/afd/pull/2565); Phase C Step C2 Slice 1
  [#2149](https://github.com/lushly-dev/afd/issues/2149) merged in
  [#2573](https://github.com/lushly-dev/afd/pull/2573); Phase C Step C3 Slice 1
  [#2150](https://github.com/lushly-dev/afd/issues/2150) merged in
  [#2581](https://github.com/lushly-dev/afd/pull/2581); Phase B Step B4
  [#2822](https://github.com/lushly-dev/afd/issues/2822) merged in
  [#3158](https://github.com/lushly-dev/afd/pull/3158); Phase B Step B5 Slice 2
  [#2823](https://github.com/lushly-dev/afd/issues/2823) merged in
  [#3448](https://github.com/lushly-dev/afd/pull/3448); Phase D Step D1
  [#2826](https://github.com/lushly-dev/afd/issues/2826) merged in
  [#3364](https://github.com/lushly-dev/afd/pull/3364); follow-up
  [#3373](https://github.com/lushly-dev/afd/issues/3373) closed 2026-12-01 as already satisfied).
- **Epic:** [#1073](https://github.com/lushly-dev/afd/issues/1073) (closes on merge of this archive); Slice 2 copy serving and Loam adoption followed under [#3712](https://github.com/lushly-dev/afd/issues/3712) (`#2824` → `#2825` → `#2827` → `#3896`), which closed with the Slice 2 exit on 2026-12-02. This file remains the source of truth for progress.
- **Done:** the proposal; owner walkthrough decisions (section 12 and decisions 1–20); ten jobs as
  scenario files; three-seat reader walks and two-model independent review ([#1133](https://github.com/lushly-dev/afd/issues/1133),
  [#2020](https://github.com/lushly-dev/afd/pull/2020)); Phase 0 steps 0.1–0.5 ([#1966](https://github.com/lushly-dev/afd/issues/1966),
  [#2122](https://github.com/lushly-dev/afd/pull/2122), closed with 2026-11-22 **go with changes**
  decision recorded on `#1966`); Phase A specification, companion amendments, and revised scenarios
  ([#2133](https://github.com/lushly-dev/afd/issues/2133), [#2139](https://github.com/lushly-dev/afd/pull/2139));
  Phase B Step B1 pattern schema, `patternSources`, and static `specimen-validate` checks
  ([#2144](https://github.com/lushly-dev/afd/issues/2144), [#2203](https://github.com/lushly-dev/afd/pull/2203));
  Phase B Step B2 `press`, capture 0.10 ARIA states, role sets/name matchers, and portable expectations with host-climb ([#2145](https://github.com/lushly-dev/afd/issues/2145), [#2306](https://github.com/lushly-dev/afd/pull/2306));
  Phase B Step B3 gate setups, filtered `specimen-list`, native portable gate run, `patterns@1` coverage, `specimen-suggest` setup stubs, PA-8 capture skip, and P0-4 fixture upgrades ([#2146](https://github.com/lushly-dev/afd/issues/2146), [#2525](https://github.com/lushly-dev/afd/pull/2525));
  Phase B Step B5 Slice 1 Pack Format 2 and Phase C Step C1 Umbel format 2 reader & cross-library aggregation ([#2147](https://github.com/lushly-dev/afd/issues/2147), [#2148](https://github.com/lushly-dev/afd/issues/2148), [#2565](https://github.com/lushly-dev/afd/pull/2565));
  Phase C Step C2 Slice 1 `components-pattern-list` and `components-pattern-open` ([#2149](https://github.com/lushly-dev/afd/issues/2149), [#2573](https://github.com/lushly-dev/afd/pull/2573));
  Phase C Step C3 Slice 1 patterns in `components-brief` and `components-open` ([#2150](https://github.com/lushly-dev/afd/issues/2150), [#2581](https://github.com/lushly-dev/afd/pull/2581));
  Phase B Step B4 saved copies and copy gate cases ([#2822](https://github.com/lushly-dev/afd/issues/2822), [#3158](https://github.com/lushly-dev/afd/pull/3158));
  Phase B Step B5 Slice 2 copy records and the browserless `fingerprintsOnly` check ([#2823](https://github.com/lushly-dev/afd/issues/2823), [#3448](https://github.com/lushly-dev/afd/pull/3448));
  Phase D Step D1 `violet-elements` patterns ([#2826](https://github.com/lushly-dev/afd/issues/2826), [#3364](https://github.com/lushly-dev/afd/pull/3364)).
- **Not done (split out 2026-12-01):** Slice 2 Umbel copy serving and Loam adoption moved to follow-up epic [#3712](https://github.com/lushly-dev/afd/issues/3712) (C2 Slice 2 [#2824](https://github.com/lushly-dev/afd/issues/2824) done; C3 Slice 2 [#2825](https://github.com/lushly-dev/afd/issues/2825) done; D2 Loam copies [#2827](https://github.com/lushly-dev/afd/issues/2827) done; the ten scenarios against the built commands [#3896](https://github.com/lushly-dev/afd/issues/3896) done); standalone issues [#2828](https://github.com/lushly-dev/afd/issues/2828) (D3 Lushly second consumer), [#1967](https://github.com/lushly-dev/afd/issues/1967) (pointer context), and [#3711](https://github.com/lushly-dev/afd/issues/3711) (Step 5b `patternCustomize` net-negative shedding overhead). See [Delivery steps](#delivery-steps) and [What is not done](#what-is-not-done).
- **Last verified:** 2026-12-02, the ten scenarios against the built commands ([How the jobs were checked](#how-the-jobs-were-checked)). Before that, 2026-12-01 on Rust 1.100.1 (`cargo test -p umbel-plugin-components --test it fast_af::unshed_brief_size_with_and_without_patterns -- --nocapture`) and Node 26.13.1 (doc link/line/boundary checks): confirmed `+1,935 B` to `+2,887 B` unshed delta and verified `#3373` is already satisfied (`useWhen`/`avoidWhen` already absent from `components-brief`). Earlier full D1 verification on 2026-11-29 (Node 26.13.1, Rust 1.100.0): 31/31 pattern gates on `violet-*`, 16/16 unchanged on `example-*`, 20/20 seeded faults caught across both pairs (Criteria 1, 2 and 4 pass), rebuilt format 2 pack (421/421 cases, 82 exported files), Umbel `fast_af` (8/8) & `facts` (42/42), owner accepted Criterion 3 real-pack delta on 2026-11-29 (`#3364`), and P0-7 `dialog.modal` builder benchmark ($4.61 of $25.00 cap).
- **Follow-ups:** the [table below](#follow-ups-not-yet-issues).

## Delivery steps

Each step sits on its own blank-line-separated list item so concurrent pull requests never conflict.

- **Phase A — Specifications and Pack Format 2 ([#2133](https://github.com/lushly-dev/afd/issues/2133)):** Done 2026-11-22 ([#2139](https://github.com/lushly-dev/afd/pull/2139)). [`spec.md`](spec.md), [Umbel Amendment A31](../../../../endpoints/umbel/docs/plugins/components/spec.md#amendment-a31-patterns-and-saved-copies-1073), [Design Decisions gate-case skip](../../complete/design-decisions/design-decisions.proposal.md), and all 10 revised scenarios merged.

- **Phase B — Specimen (B1–B5):** Done 2026-11-30 (B5 Slice 2, the last step, merged in [#3448](https://github.com/lushly-dev/afd/pull/3448)). B1 ([#2144](https://github.com/lushly-dev/afd/issues/2144), merged in [#2203](https://github.com/lushly-dev/afd/pull/2203)) pattern schema/validation; B2 ([#2145](https://github.com/lushly-dev/afd/issues/2145), [#2306](https://github.com/lushly-dev/afd/pull/2306)) `press`, capture 0.10 ARIA states (incl. `invalid`), `a11y`/`focus`/`layout` + host-climb; B3 ([#2146](https://github.com/lushly-dev/afd/issues/2146), merged in [#2525](https://github.com/lushly-dev/afd/pull/2525)) setups, filtered `specimen-list`, native gate `specimen-run`, `patterns@1` (`patternLibrary`), upgraded `fixtures/pack-library/{select,field}.js` stubs (P0-4); B4 (own item below); B5 Slice 1 ([#2147](https://github.com/lushly-dev/afd/issues/2147), merged in [#2565](https://github.com/lushly-dev/afd/pull/2565)) Pack Format 2 (`docs/pack-format.md`, `checkPack`, `PATTERN_SETUP_MISSING`, per-error suggestions; Slice 2 has its own item below).

- **Phase C — Umbel `components` plugin (C1–C3):** Slice 1 done; Slice 2 moved to [#3712](https://github.com/lushly-dev/afd/issues/3712) on 2026-12-01. C1 ([#2148](https://github.com/lushly-dev/afd/issues/2148), merged in [#2565](https://github.com/lushly-dev/afd/pull/2565)) format 2 reader & cross-library aggregation; C2 Slice 1 ([#2149](https://github.com/lushly-dev/afd/issues/2149), merged in [#2573](https://github.com/lushly-dev/afd/pull/2573)) `components-pattern-list` & `components-pattern-open`; C3 Slice 1 ([#2150](https://github.com/lushly-dev/afd/issues/2150), merged in [#2581](https://github.com/lushly-dev/afd/pull/2581)) `components-brief` patterns (compact links, `patternCustomize` shed before `usage`, `out-of-context` vs `minimum_basis`), with Slice 2 in the C2 and C3 items below.

- **B4 — Saved copies ([#2822](https://github.com/lushly-dev/afd/issues/2822)):** Done 2026-11-29 (merged in [#3158](https://github.com/lushly-dev/afd/pull/3158)). `specimen-pattern-save` in all three modes (capture by `id` + `target` or Pointing `point`, in-place verify/promote, `refreshStale` with `dryRun`), zero-error standalone remount, `tokens`/`themeStylesheet`, `pack.dependencies`/`pack.localElements` admission, `revision` over `canonicalJson({ html, css })` only, `fingerprint` (§5.3), `PATTERN_UNKNOWN`/`ALREADY_EXISTS`/`COPY_NOT_FOUND`/`COPY_DOWNGRADE_REFUSED`/`COPY_REFRESH_UNSUPPORTED` with suggestions, copy gate cases `<pattern>--<name>--gate--<gate>` and `kind: 'copy'` coverage, and the `specimen pattern-save` CLI verb. Verified by `foundations/specimen/src/pattern-save.test.ts` (Chromium, jobs 6, 7 and 10 Specimen steps, seeded erroring, property-bound and scripted regions all `draft`) and `pattern-copies.test.ts`. The fingerprint agreement with B5 Slice 2 is recorded under [B4 decisions](#b4-decisions-2026-11-28). Depends on B3 and B5 Slice 1 (both merged).

- **B5 Slice 2 — Copy records in Pack Format 2 ([#2823](https://github.com/lushly-dev/afd/issues/2823)):** Done 2026-11-30 (merged in [#3448](https://github.com/lushly-dev/afd/pull/3448)). `specimen-pack` writes each complete, unedited copy of a local pattern to `data/<library>/patterns/<pattern>/<name>.json` with the source record's `revision` and `fingerprint` unchanged and the keep bases its gates gave, and lists it in the pattern record's `implementations`. A complete copy edited since it was verified blocks the build with `COPY_REVISION_STALE` (B4 decision 9), and a copy's gated keep with no gate case blocks it with `PATTERN_SETUP_MISSING` (or `GATE_FAILED`). `specimen-pack-export` rechecks copy records (all but `keep`) against the saved copies. `specimen-pack-check { fingerprintsOnly: true }` (CLI `--fingerprints-only`) runs no browser and returns `stale[]` and `changedTags`, naming precise tags from committed component records ([spec.md §5.4 amendment](spec.md#54-browserless-staleness-check-specimen-pack-check)). Verified by `foundations/specimen/src/pack-copies.test.ts` (browserless build, export, job 7 steps 1 and 4, proven-or-all `tags` against observed `form` and enriched records) and `pattern-save.test.ts` (Chromium: job 7 save → pack → rename → stale → re-save → pack → clean, plus a clean full `packCheck`; a verified copy packed with its `verified` keep, and `PATTERN_SETUP_MISSING`, `GATE_FAILED` and `COPY_REVISION_STALE` refusals with a one-component build unaffected). Depends on B4 (merged). Unblocks C2/C3 Slice 2.

- **C2 Slice 2 — Copies from `components-pattern-open` ([#2824](https://github.com/lushly-dev/afd/issues/2824)):** Done 2026-12-01 (merged in [#3735](https://github.com/lushly-dev/afd/pull/3735), under follow-up epic [#3712](https://github.com/lushly-dev/afd/issues/3712)). Added `source` to `components-pattern-open` (`schemas/components-pattern-open.input.json`, `src/input.rs`, `src/pattern_open.rs`, Amendment A31.4) and deterministic HTML provenance stamping (`src/stamp.rs`: `data-pattern-copy` on single-root elements, prepended `<!-- pattern-copy: ... -->` on multi-root/non-element starts), serving copy `revision`, `fingerprint`, `dependencies`, `tokens`, optional `themeStylesheet`, optional `changeNote`, `css`, and stamped `html` with `implementation` filtering, `skip`/budget pagination, `approvalStatus`/`minimum_basis` enforcement, and D153 text flagging. Verified by `umbel-plugin-components` (`stamp::tests`, `pattern_commands::*` Jobs 6/8/10, `content_stays_content::copy_source_text_is_served_only_inside_content_and_flagged`, `fixtures_invalid`, `conformance`) and compiled-vs-`.wasm` parity (`endpoints/umbel/tests/it/component_components.rs`). Unblocks C3 Slice 2 (`#2825`).

- **C3 Slice 2 — `content.copies` and `OUTDATED_COPIES` ([#2825](https://github.com/lushly-dev/afd/issues/2825)):** Done 2026-12-02 (merged in [#3872](https://github.com/lushly-dev/afd/pull/3872), under follow-up epic [#3712](https://github.com/lushly-dev/afd/issues/3712)). Added linear-pass provenance marker extraction and pack resolution (`src/copies.rs`) for `data-pattern-copy` attributes and `<!-- pattern-copy: ... -->` comments with `PACK_PATTERNS` + `umbel-scan` D153 gating (including cross-segment `/` checks); wired `content.copies`, library envelope membership, `content.patterns` linkage (with `patternBindings` / `approvalStatus`), `OUTDATED_COPIES` warnings, 128-marker cap (`omitted` `reason: "limit"`), Step 10c shedding (`pieces: ["copies"]`, skipped when `content.components` is empty), and `render: "text"` `[copies]` quoting into `components-brief` (`src/brief.rs`, `src/render.rs`); and extended `components-check` (`src/check.rs`) to report `copies[]` and `OUTDATED_COPIES` when any touched library is format 2 while staying byte-identical to A30 on pages without provenance markers. Verified by `umbel-plugin-components` (`copies::tests`, `check::tests`, `brief_patterns::*` Jobs 8 & 10, `check::*`, `content_stays_content::hostile_provenance_markers_are_dropped_in_brief_and_check`, `fast_af::*` confirming Loam `chrome` 64,374 B at 96k and 38,378 B at 40k, 0 B growth) and compiled-vs-`.wasm` parity (`endpoints/umbel/tests/it/component_components.rs`). Unblocks D2 (`#2827`).

- **Phase D — First consumers (D1–D3):** D1 done; D2 done under [#3712](https://github.com/lushly-dev/afd/issues/3712); D3 detached as standalone on 2026-12-01.

- **D1 — `violet-elements` patterns ([#2826](https://github.com/lushly-dev/afd/issues/2826)):** Done 2026-11-30 (merged in [#3364](https://github.com/lushly-dev/afd/pull/3364); owner accepted Criterion 3 real-pack delta on 2026-11-29 and follow-up [#3373](https://github.com/lushly-dev/afd/issues/3373) closed 2026-12-01 as already satisfied). Authored `select` (8 gated keeps), `field` (8 gated keeps) and `dialog.modal` (7 gated keeps) under `foundations/fast-af/packages/violet-elements/specimens/patterns/<pattern>/pattern.json`; added `implements` links to `violet-select`, `violet-text-field`, `violet-text-area` and `violet-dialog` guides while preserving all API-specific component/shared guidance; added 11 play-free setup stories; fixed top-layer modal `<dialog>` AXTree role resolution, remaining-timeout `TARGET_NOT_FOUND` polling (`foundations/specimen/host/src/page.rs`, unit tests in `page_tests.rs`), and viewport-anchored modal `layout` host-climb (`foundations/specimen/src/browser/expectations.ts`, Chromium regression test in `pattern-gates-edge.test.ts`, Specimen provenance recorded); rebuilt and exported the format 2 pack (82 files, 421/421 cases passed); updated Umbel `tests/it/{facts,fast_af}.rs` and added `fast_af::unshed_brief_size_with_and_without_patterns`; verified Slice 1 exit criteria 1, 2 and 4 (31/31 gates on `violet-*`, 16/16 unchanged on `example-*`, 20/20 seeded faults caught across both pairs, `0` validate errors, `schema-partitions@1` and `guides@1` identical) and measured Criterion 3 as NOT met as written (`+1,935 B` to `+2,887 B` unshed non-example delta when preserving API guidance, pushing Loam `chrome` past 96k to shed `examples`; accepted by owner, see [Slice 1 exit criteria verification](#step-d1-slice-1-exit-criteria-verification-2026-11-29)); and ran the P0-7 `dialog.modal` builder benchmark ([Step D1 findings](#step-d1-dialogmodal-builder-benchmark-p0-7-2026-11-29)). Depends on Phases B and C Slice 1 (all merged).

- **D2 — Loam copies ([#2827](https://github.com/lushly-dev/afd/issues/2827)):** Done 2026-12-02 under epic [#3712](https://github.com/lushly-dev/afd/issues/3712) (merged in [#3891](https://github.com/lushly-dev/afd/pull/3891)). Loam's chrome configures `pack.dependencies`, `pack.localElements` and `pack.themeStylesheet`, authors `side-part`, `status-bar` and `app-notice` with every `keep` gated from the component checklist, and commits four `complete` copies and their pack. Slice 2 exit criteria 5 and 6 pass on them in `endpoints/loam/packages/web/test/browser/patterns.test.ts` (Chromium, in Loam's CI). Saving them found two defects in `specimen-pattern-save`, fixed with it (spec §5.1 rules 4 and 5). How Loam keeps them: [design.md](../../../../endpoints/loam/docs/design.md#patterns-and-saved-copies).

- **Slice 2 exit — the ten scenarios against the built commands ([#3896](https://github.com/lushly-dev/afd/issues/3896)):** Done 2026-12-02 (merged in [#3902](https://github.com/lushly-dev/afd/pull/3902)). All ten files (44 steps) pass, with no exception, against `specimen-mcp` and `umbel-first-party` over MCP stdio, in `endpoints/specimen-server/scenarios/`, which `specimen.yml`'s `patterns` job runs. With criteria 5 and 6 (D2), this is the Slice 2 exit, and epic [#3712](https://github.com/lushly-dev/afd/issues/3712) closes. See [How the jobs were checked](#how-the-jobs-were-checked).

- **D3 — Second consumer library, Lushly ([#2828](https://github.com/lushly-dev/afd/issues/2828)):** Open (detached from `#1073` as a standalone issue on 2026-12-01). Slice 1 patterns are ready in D1 (`#2826`); Slice 2 parts follow D2 (`#2827`); the Lushly side lands in the `lushly` repository.

- **Amendment — Agent-First Design Phase A (approved 2026-11-24, Epic [#2544](https://github.com/lushly-dev/afd/issues/2544)):** Applied in [`spec.md` §8](spec.md#8-amendment-agent-first-design-phase-a-approved-2026-11-24): `afd-defaults@<semver>` (10 result-state patterns), `approvalStatus` + Pack Format 2 schema updates + `components-brief` `patterns[]` / `includeProposed`, copied patterns (`derivedFrom`, `waivedKeep`, `WAIVER_REASON_REQUIRED`, `specimen-pattern-fork`/`compare`/`merge`), and compiled `patternBindings` for WASI Umbel. Implementation follows under [#2544](https://github.com/lushly-dev/afd/issues/2544).

### B4 decisions (2026-11-28)

Settled while implementing [#2822](https://github.com/lushly-dev/afd/issues/2822) where `spec.md` §5 left a choice open; each took the stricter reading. Two independent reviews (`claude-opus-5-5` and `gpt-6-astra`, both `high`) and a focused pass tightened items 3–6 and added 9–11.

1. **Fingerprint contract for B5 Slice 2 ([#2823](https://github.com/lushly-dev/afd/issues/2823)).** `copyFingerprint(tags, manifests)` and `copyManifests(config)` in `foundations/specimen/src/pattern-copies.ts` are the one definition. Each tag the copy uses contributes `{ tag, manifest: { attributes: [{ name, type? }], slots, events, cssProperties, form } }` (names sorted by code unit; `attributes` from reflected properties and attribute declarations; `form` from a declaration's `formAssociated: true` or static `formAssociated` member, or a pack record's `api.form.associated`), or `{ tag, local: true }` for a `pack.localElements.tags` tag with no declaration; a tag nothing declares contributes nothing. A pack-root source contributes the same fields as a manifest, never descriptions or bases. Sources are read in order and the first declaration wins: the bench `manifest`, each `pack.dependencies` entry (a CEM file, a directory with `custom-elements.json`, or a pack root's `data/*/components/*.json`), then `pack.localElements.manifest` and `.tags`. A packed copy record must carry the source record's `fingerprint` unchanged, and `fingerprintsOnly` recomputes it with the same function over the record's `dependencies`. `refreshStale`'s preview `tags` lists every tag the copy uses, because a single digest cannot say which one changed; #2823 may name precise `changedTags` from committed component records.
2. **Revision bytes.** `revision` hashes the exact text of `<name>.html` and `<name>.css`; a capture writes each with one trailing line feed, so an in-place check of an untouched copy gives the same digest.
3. **Standalone remount.** A copy remounts in the specimen it was captured from, whose module registers the components, but in a plain `div` canvas with none of the page's ancestors (as a retained story's canvas), as wide as the region and its margins were in the page, so a block that filled a padded story canvas or a page column is compared at its own width. The page mounts `pack.themeStylesheet` when it resolves to a readable file, then the copy's CSS and HTML. Styles the module adds to the document stay active, as a consumer's component library's would; the remount then lists the rules of those page stylesheets that match a copy element, or set an inherited property (not a custom property) on the canvas or its ancestors, and are not in the copy's CSS, and any such rule, or a stylesheet the page cannot read, makes it a draft; so does a rule of the copy's own CSS that applies to nothing when it stands alone, which matched only through the page's markup (an ancestor's `.sidebar .card { width }` the container width would otherwise hide). Custom properties are left to `tokens` and `pack.themeStylesheet`. Capture tries a selector with a dynamic pseudo-class inside `:not()`/`:is()`/`:where()`/`:has()` with it as always true and as never true, keeping the rule if either matches, plus the `@keyframes`, `@font-face` and `@property` rules kept rules name, `@layer` order statements, and an `@import`'s media and layer. Copy gate cases mount the same way. Only these isolated remounts let an undefined element stay undefined; the pack's example check is unchanged.
4. **Page-bound handlers.** Capture records every handler bound to each light-DOM element of the region (`on*` attributes, `on*` properties, and each listener added through `addEventListener`, counted per event type, Specimen's own event recorder excluded), on custom elements as on plain ones, and the same again on the remount. A handler the remount does not bind again was the page's, and is counted as `handler`: a component's own listeners come back with its module, and because listeners are counted, a page `click` listener on a component that listens for `click` itself is still lost. Handlers on the region's ancestors up to the mount root count too, and so do document and window listeners the remount does not add again, since either may be delegated to it. The ledger is installed by the first render that extracts a region, before its specimen module loads, and lives in the lazy region chunk, so the bench shell carries none of it. Listeners a module adds at its top level are added again on remount and so are not counted, as module styles are not (item 3); listeners page code adds to a shadow root are not seen.
5. **Bound data.** The remount compares each element's tag, role, name and ARIA states, its `state` (values, checked, selected, slotted counts, observed properties; not focus), its attributes other than id references, its own text (light and open shadow DOM) and its box. `bound-data` counts the custom elements whose subtree differs and the plain elements whose own state, attributes or text differ, so a region whose state a property set is never `complete`. A capture whose roles the host could not read, or a remount with an undefined element, is never `complete` either.
6. **In-place verify.** `remount.same` means zero console and page errors, every custom element defined, no page rule the copy lacks, and the browser parsing the same elements the file holds. One scanner (`startTagNames` in `pattern-copies.ts`) reads the file's start tags, and `dependencies` too, as the HTML tokenizer does: it skips comments however the tokenizer ends them (`-->`, `--!>`, `<!-->`, `<!--->`). An unclosed comment runs to the end of the input, as it does in the browser, so it hides the same tags on both sides and does not by itself make a draft. `editedInPlace` becomes `true`; HTML and CSS are never rewritten.
7. **Root and patterns location.** An unadmitted custom element at the region root is reported but kept (there would be nothing left to save). `createPattern` writes `specimens/patterns/<pattern>/pattern.json` and refuses when explicit `patterns` globs would not find it, or when an invalid file is already there.
8. **Fresh gate cases.** `specimen-run`, suites and `specimen-coverage` reload the configuration when a pattern or copy file changed, so an author's edit between steps (job 6) takes effect without restarting the bench. A copy's setup case `<pattern>--<name>` names its gate cases and its `kind: 'copy'` coverage; it is not listed as a separate entry.
9. **Edited copies run no gates.** A copy whose `.html` or `.css` no longer hashes to its record's `revision` is loaded with the warning `COPY_REVISION_STALE` and, whatever its `status`, synthesizes no gate cases until `specimen-pattern-save { pattern, name, replace: true }` verifies it; a complete one stays a `kind: 'copy'` implementation whose gated keep statements are `missing`, so coverage is not complete, and `refreshStale` will not capture it again over the edit. #2823 should refuse to pack such a copy for the same reason.
10. **More refusals.** A copy whose path leaves the bench root (a symbolic link in `copies/` or `.specimen/`) is refused with `PATH_OUTSIDE_ROOT` before anything is rendered or written; an existing record that does not parse, or a new one that would not (more than 64 tags or 256 tokens), with `COPY_RECORD_INVALID`; unreadable dependency manifests with `PACK_DEPENDENCY_UNREADABLE`; and an element gone between the target's resolution and the capture with `TARGET_NOT_FOUND` (or `POINT_STALE` for a point). Batch refresh carries each error's suggestion, as the `spec.md` §5.1 amendment of 2026-11-28 adds; the new codes are rows in §5.5.
11. **Known strictness.** Attributes are compared with `class` and `style`, so a component that writes a measured style or toggles a class from an observer saves a draft; and a retained-story origin whose runtime adds document listeners while rendering would too. Both err toward draft.

## Steps (pre-implementation history)

| Step | State | Evidence |
| --- | --- | --- |
| Draft the proposal | Done 2026-11-12 | [`patterns.proposal.md`](patterns.proposal.md) |
| Write the jobs as scenarios | Done 2026-11-12; revised 2026-11-21 and 2026-11-22 | [`scenarios/`](scenarios/), ten files, 44 steps |
| Check the scenarios | Done 2026-11-21; re-run 2026-11-22 for Phase A | [How the jobs were checked](#how-the-jobs-were-checked) |
| Save as a proposal and open the epic | Done 2026-11-12 | Epic [#1073](https://github.com/lushly-dev/afd/issues/1073) |
| The owner cuts, adds and ranks the jobs, and answers the proposal's section 12 | Done 2026-11-21 | Proposal, sections 4, 8 and 12 (all 7 questions resolved, decisions 1–20 ratified) |
| Walk the paths with readers who did not write them | Done 2026-11-21 ([#1133](https://github.com/lushly-dev/afd/issues/1133), [#2020](https://github.com/lushly-dev/afd/pull/2020)) | Pass 1: three fresh read-only readers (Person, Job List, Calling Agent); Pass 2: one fresh read-only reader over post-walk additions ([The walk](#the-walk)) |
| Independent review of the proposal | Done 2026-11-21 ([#1133](https://github.com/lushly-dev/afd/issues/1133), [#2020](https://github.com/lushly-dev/afd/pull/2020)) | Two-model first review (`gemini-4-neon` + `claude-opus-5-5` `high`) + focused verification passes ([The review](#the-review)) |
| Phase 0, steps 0.1 to 0.5 | Done 2026-11-22 ([#1966](https://github.com/lushly-dev/afd/issues/1966), [#2122](https://github.com/lushly-dev/afd/pull/2122), merged as `cfdb77d8b9`) | [Phase 0 findings](#phase-0-findings) ($2.89 of $25.00 cap spent on 0.3; step 0.5 owner decision recorded 2026-11-22: **go with changes**) |
| Phase A, specify | Done 2026-11-22 ([#2133](https://github.com/lushly-dev/afd/issues/2133), [#2139](https://github.com/lushly-dev/afd/pull/2139)) | [`spec.md`](spec.md), [Umbel Amendment A31](../../../../endpoints/umbel/docs/plugins/components/spec.md#amendment-a31-patterns-and-saved-copies-1073), [Design Decisions amendment](../../complete/design-decisions/design-decisions.proposal.md), revised [`scenarios/`](scenarios/) |
| Phases B to D | Partially complete archive 2026-12-01 (Slice 1 + Specimen Slice 2 done: Phase B B1–B5 [#2203](https://github.com/lushly-dev/afd/pull/2203), [#2306](https://github.com/lushly-dev/afd/pull/2306), [#2525](https://github.com/lushly-dev/afd/pull/2525), [#2565](https://github.com/lushly-dev/afd/pull/2565), [#3158](https://github.com/lushly-dev/afd/pull/3158), [#3448](https://github.com/lushly-dev/afd/pull/3448); Phase C Slice 1 [#2565](https://github.com/lushly-dev/afd/pull/2565), [#2573](https://github.com/lushly-dev/afd/pull/2573), [#2581](https://github.com/lushly-dev/afd/pull/2581); D1 [#3364](https://github.com/lushly-dev/afd/pull/3364); Slice 2 Umbel/Loam split to [#3712](https://github.com/lushly-dev/afd/issues/3712) and D3 [#2828](https://github.com/lushly-dev/afd/issues/2828) standalone) | [`spec.md` §7](spec.md#7-phase-deliverables-and-measurement-gates) |

## What is not done

- Superseded 2026-11-27 by the items below (#2147–#2150 have merged): **Phase B remaining steps:** Slice 2 saved copies (`specimen-pattern-save`) and Pack Format 2 ([#2147](https://github.com/lushly-dev/afd/issues/2147)) remain open.
- Superseded 2026-11-27 by the items below (#2147–#2150 have merged): **Phases C and D:** Umbel `components` plugin format-2 reader and pattern commands
  ([#2148](https://github.com/lushly-dev/afd/issues/2148)–[#2150](https://github.com/lushly-dev/afd/issues/2150))
  and first consumers (`violet-elements`, Loam, Lushly) remain open.

- Superseded 2026-11-30 (B5 Slice 2 merged in [#3448](https://github.com/lushly-dev/afd/pull/3448)): **Slice 2, Specimen:** B5 Slice 2 ([#2823](https://github.com/lushly-dev/afd/issues/2823)) (B4 [#2822](https://github.com/lushly-dev/afd/issues/2822) merged in [#3158](https://github.com/lushly-dev/afd/pull/3158)).

- **Slice 2, Umbel (moved to follow-up epic [#3712](https://github.com/lushly-dev/afd/issues/3712) on 2026-12-01):** C2 Slice 2 ([#2824](https://github.com/lushly-dev/afd/issues/2824), done 2026-12-01) and C3 Slice 2 ([#2825](https://github.com/lushly-dev/afd/issues/2825), done 2026-12-02).

- **Phase D (split out 2026-12-01):** D1 ([#2826](https://github.com/lushly-dev/afd/issues/2826), merged in [#3364](https://github.com/lushly-dev/afd/pull/3364) on 2026-11-30, superseded here), D2 ([#2827](https://github.com/lushly-dev/afd/issues/2827), done 2026-12-02 under [#3712](https://github.com/lushly-dev/afd/issues/3712)) and D3 ([#2828](https://github.com/lushly-dev/afd/issues/2828), detached as standalone).

- **Standalone follow-ups (outside `#1073`):** pointer context ([#1967](https://github.com/lushly-dev/afd/issues/1967), split out 2026-11-29) and Step 5b `patternCustomize` net-negative shedding overhead ([#3711](https://github.com/lushly-dev/afd/issues/3711), filed 2026-12-01).

### Step D1: `dialog.modal` builder benchmark (P0-7, 2026-11-29)

Measured 2026-11-29 on Node 26.13.1 against `violet-dialog.ts` (561 lines) and `specimens/patterns/dialog.modal/pattern.json` using the owner-approved **$25.00 cap** ([#2826](https://github.com/lushly-dev/afd/issues/2826), 2026-11-27) and the exact Phase 0.3 protocol: 15 isolated `claude -p --model sonnet --effort medium` sessions (3 arms x 5 interleaved runs, fresh `about:blank` page per gate in Chromium) building a standalone zero-dependency Web Component (`<acme-modal-dialog>`). Scored against all 7 `dialog.modal` pattern gates (held back from Arms a and b; runnable by Arm c via `node run-gates.mjs`) plus 4 held-back transfer/edge-case gates held back from all arms (`HB1` `request-close` `preventDefault()` on Escape keeps dialog open with `detail.source === "keyboard"`, `HB2` `request-close` `preventDefault()` on Close button keeps dialog open with `detail.source === "close-button"`, `HB3` programmatic `hide("confirmed")` skips `request-close`, sets `returnValue`, fires `open-change` and restores focus, `HB4` focus returns to a trigger nested inside another component's open shadow root). Total spend: **$4.6100** (**18.4%** of the $25.00 cap; circuit breaker at $20.00 never reached).

| Arm (5 runs each) | Pattern gates (of 35) | Held-back gates (of 20) | Combined (of 55) | Flawless runs (11/11) | Median total tokens (range) | Median turns | Total cost (5 runs) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **a. Source alone** | 35/35 (100%) | 20/20 (100%) | **55/55 (100%)** | 5/5 | **195 033** (187 229–263 564) | 5 | **$1.4572** |
| **b. Pattern + reference** | 35/35 (100%) | 20/20 (100%) | **55/55 (100%)** | 5/5 | **219 340** (150 917–291 389) | 5 | **$1.6302** |
| **c. Pattern + ref + gates** | 35/35 (100%) | 20/20 (100%) | **55/55 (100%)** | 5/5 | **218 989** (151 821–223 439) | 5 | **$1.5227** |

- **Takeaway (compared with Phase 0.3 `select`):** On `violet-select` (846 lines of custom ARIA/popup/form logic), adding the pattern cut median tokens 43%–54% and caught Arm (a)'s `aria-invalid` omissions (96.7% → 100%). On `violet-dialog` (561 lines wrapping the native `<dialog>` element, where `showModal()` handles top-layer, backdrop, inertness, focus trap and Escape natively), Sonnet reached 100% (55/55) in all three arms when given the full reference source and explicit API spec; reading `pattern.json` beside a short native-element reference added ~12% median tokens (+4.5% cost in Arm c, +11.9% in Arm b). Arm (c)'s runnable gates still added executable browser verification with zero overfitting (20/20 held-back) for +$0.013/run over Arm (a). This confirms patterns yield their largest authoring efficiency and accuracy gains on custom/complex ARIA controls (`select`, `combobox`, `data-grid`) or when building without a direct reference source, while portable gates provide repeatable regression checks across implementations regardless of source simplicity.

### Step D1: Slice 1 exit criteria verification (2026-11-29)

- **Criterion 1 — PASS (portable unchanged gates across two libraries + seeded faults):** `specimens/patterns/{select,field,dialog.modal}/pattern.json` passed **31/31** gates on `violet-*` via `pnpm -F @lushly-dev/violet-elements pack:build` (`violet-select` 8/8, `violet-text-field` 8/8, `violet-text-area` 8/8, `violet-dialog` 7/7; 421/421 total cases). The exact unchanged `select` and `field` pattern files passed **16/16** gates on `foundations/specimen/fixtures/pack-library/{select,field}.js` (`example-select` 8/8, `example-field` 8/8) and caught **20/20 (100%)** seeded faults across both pairs (5/5 `example-select`, 5/5 `example-field`, 5/5 `violet-select`, 5/5 `violet-text-field`), verified via out-of-tree throwaway Specimen harnesses matching Phase 0's protocol (`STATUS.md` Phase 0 note).
- **Criterion 2 — PASS (strictly portable):** `specimen-validate` (run inside `pack:build` and standalone) reported `0` errors across all 3 pattern files (no tag, attribute, selector, or custom event).
- **Criterion 3 — NOT MET as written (brief size <= post-A24 baseline without patterns; owner decision needed):** Measured reproducibly via `cargo test -p umbel-plugin-components --test it fast_af::unshed_brief_size_with_and_without_patterns -- --nocapture`, comparing the committed pack with patterns against the same pack with `patterns: []` (plus `main` `32b6152070` before D1):

  | Page (declarations) | Non-examples unshed (without → with) | 96k whole (without → with) | 40k default (without → with) | `detail: "api"` (without → with) |
  | --- | ---: | --- | --- | --- |
  | **Loam `chrome`** (`99,146 B`) | `75,389` → `78,276 B` (**`+2,887 B`**) | `95,847 B` (no shed) → `64,420 B` (**sheds `examples`**; unshed ~`98,734 B`) | `39,512` → `38,575 B` (sheds `slots` + 3× `patternCustomize`) | `40,719` → `41,423 B` (`+704 B`, 41.8% ≤ 50%) |
  | **Loam `console`** (`48,848 B`) | `42,597` → `44,532 B` (**`+1,935 B`**) | `42,619` → `44,554 B` (**`+1,935 B`**, no shed) | `31,613` → `33,548 B` (**`+1,935 B`**, both shed `examples`) | `19,312` → `19,775 B` (`+463 B`, 40.5% ≤ 50%) |
  | **Loam, every package** (`101,293 B`) | `78,569` → `81,456 B` (**`+2,887 B`**) | `65,124` → `68,011 B` (**`+2,887 B`**, both shed `examples`) | `37,384` → `34,449 B` (sheds `ruleText` + 3× `patternCustomize`) | `42,089` → `42,793 B` (`+704 B`, 42.2% ≤ 50%) |
  | **Twenty-component page** (`103,351 B`) | `72,170` → `75,057 B` (**`+2,887 B`**) | `86,131` → `89,018 B` (**`+2,887 B`**, no shed) | `38,395` → `37,700 B` (sheds `slots` + 3× `patternCustomize`) | `40,643` → `41,347 B` (`+704 B`, 40.0% ≤ 50%) |

  Why it grew: portable `keep` statements cannot name component-specific attributes, properties, or methods (`label`, `placeholder`, `supporting-text`, `value` non-reflection, `<fieldset disabled>`, `checkValidity()`, `invalid` custom validity error, `Home`/`End`/`Space`, `show()`), so those facts stay in `shared.guide.json` and component guides; meanwhile `content.patterns` adds 3 pattern entries (23 verified `keep` statements) plus per-component `patterns` links (`+1,935 B` on 2-pattern `console`, `+2,887 B` on 3-pattern pages; plus `+336 B` net vs `main` `95,511 B` from `select`'s new setup example). All Component Briefs invariants still pass (`whole < declarations`, `api <= half` on all 4 pages, 20 components in 40k in ~944 ms, `facts.rs` 42/42 with 34 in brief / 8 via `components-open`), but Loam `chrome` crosses 96k unshed and sheds `examples`, and 40k briefs shed one step earlier. Shedding is not a size reduction; Criterion 3 fails as written and requires an owner decision (accept the real-pack delta as on Component Briefs Criterion 2, or trim default brief pattern fields in Umbel C3).

  - **Owner resolution & `#3373` breakdown (2026-11-29 / 2026-12-01, supersedes the open decision above):** The owner accepted the real-pack delta on 2026-11-29 (`#3364`) and filed [#3373](https://github.com/lushly-dev/afd/issues/3373) to trim `useWhen`/`avoidWhen` from default `components-brief` pattern entries. Investigation on 2026-12-01 confirmed `components-brief` (`endpoints/umbel/plugins/components/src/brief.rs:579-594`, Amendment A31.5) already never serves `useWhen` or `avoidWhen` (only `components-pattern-open` serves them, `pattern_open.rs:497-532`). The exact `+2,887 B` unshed delta across `select` (`907 B`), `field` (`900 B`), and `dialog.modal` (`923 B`) breaks down as: `keep` array values `2,036 B` (70.5%, 23 statements), `content.patterns[]` envelope (`library`, `pattern`, `status`, `approvalStatus`, braces, and `63 B` of `,"keep":`/`,"customize":` field keys) `350 B` (12.1%), `customize` array values `344 B` (11.9%, 1 statement per pattern), and component `patterns` links (`92 B`) + `,"patterns":[,,]` wrapper (`16 B`) + reasoning (`49 B`) = `157 B` (5.4%). While `fast_af::unshed_brief_size_with_and_without_patterns` confirms Step 5b (`patternCustomize`) fires on 40k briefs, serializing `brief.rs:591-593,845-862` against the committed pack records shows that Step 5b removes `383 B` (`122–133 B`/pattern: `344 B` array values + `39 B` `,"customize":` keys) while adding `655 B` (`658 B` with 3 commas; `213–227 B`/entry) of callable `omitted` entries — a computed net **`+275 B`** growth (`+276 B` if `shed_count` in `reasoning` crosses 9→10). By owner decision on 2026-12-01, `#3373` was closed as already satisfied and the Step 5b shedding overhead was filed separately as [#3711](https://github.com/lushly-dev/afd/issues/3711).
- **Criterion 4 — PASS (`schema-partitions@1` and `guides@1` parity):** Comparing `bench.coverage({ component: "violet-select" })` with `patterns` configured vs `patterns: []` produced byte-identical `components` (`schema-partitions@1`) and `guides` (`guides@1`) reports.

## Phase 0 findings

Measured 2026-11-22 against `main` at `3a7c3e54be` on Node 26.13.0, Chromium headless shell (rev
1255), Specimen's built native host (`specimen-host` release build), and Umbel's
`umbel-plugin-components` `fast_af` test suite. Results were not re-run after syncing the branch
onto `49857af555` (which includes `9355c5835` adjusting `violet-text-field` narrow-grid CSS and
regenerating dark theme tokens). Each step's go/no-go rule was fixed during this session before
running its measurement (not pre-published in `#1966`). All measurement scripts were throwaway
harnesses kept outside the repository; only this record is committed.

### Session-fixed go/no-go rules

| Step | Go | Go with changes | Stop |
| --- | --- | --- | --- |
| 0.1 Portable gates | >= 60% of each pattern's drafted `keep` statements portable; runs unchanged on both pairs; >= 4/5 seeded faults caught per component (>= 16/20); focus observable across shadow roots | >= 80% fault detection on real components or >= 50% portable, but target matching or capture extensions need Phase A adjustments | < 50% portable, < 3/5 faults caught on real components, or focus/ARIA unreadable |
| 0.2 Saved regions | >= 70% (>= 14/20) remount with identical roles/states and 0% false `complete` | 40%–69% reproduce cleanly, or theme/manifest rules need Phase A changes, with 0% false `complete` | < 40% reproduce cleanly or remount yields false `complete` |
| 0.3 Builder ($25 cap) | Arm (c) >= +15 pp over Arm (a) at <= 2x median cost/tokens; OR Arm (b) >= +10 pp or >= 20% fewer median tokens at >= equal score | Arm (c) >= +10 pp over Arm (a) while Arm (b) shows no gain | Neither Arm (b) nor (c) improves pass rate (> 5 pp) or cuts median tokens/cost >= 20% |
| 0.4 Brief size | Loam `chrome` default brief <= post-A24 baseline (96k whole and 40k budget) and `api` <= 50% of declarations | Grows <= 5% due to link overhead or added `customize` prose, fixable via shedding/compact links | Grows > 5% or exceeds declarations |

### Step 0.1: Portable gates (`select` and `field`)

**Verdict: Go with changes.**

- **Focus capture works today across open shadow roots.** Verified live via Specimen's
  `createInProcessBench` (`foundations/specimen/src/browser/capture.ts:112-123` walks
  `document.activeElement` through `shadowRoot.activeElement` and populates
  `ElementObservation.state.focused`):
  - `violet-select` (`components-select--overview`):
    `root/div:1/form:1/violet-select:1/shadow/div:1/div:2/button:1` → `state.focused: true`,
    `accessibility: { role: "button", name: "Propagation path Direct seed" }`.
  - `violet-text-field` (`components-text-field--overview`):
    `root/violet-text-field:1/shadow/div:1/div:1/input:1` → `state.focused: true`,
    `accessibility: { role: "searchbox", name: "Plant name" }`.
  - `example-select` (`checks--select-open`): `accessibility: { role: "combobox", name: "Size" }`,
    `state.focused: false` (stub lacks `tabindex`).
  - `example-field` (`example-field--default`): `accessibility: { role: "textbox", name: "Email" }`,
    `state.focused: false` (stub lacks `tabindex`).
- **ARIA states gap is wider than the proposal assumed.** `foundations/specimen/host/src/aria.rs:344-348`
  records only `{ role, name }` on `ElementObservation.accessibility`. Its snapshot formatter
  (`aria.rs:8-9,52-58`) emits only Playwright's states (`checked`, `pressed`, `selected`, `expanded`,
  `disabled`, and `level`) into the page-level YAML `a11y.snapshot` string; `invalid` hits `_ => None`
  and is absent from both `ElementObservation.accessibility` and `a11y.snapshot` (available only in
  raw CDP `Accessibility.getFullAXTree`). Phase B2 must surface structured ARIA states—including
  `invalid`—directly from CDP `Accessibility.getFullAXTree`.
- **Statement portability (reported on both denominators for Step 0.5 clarity):**
  - **Against drafted pattern `keep` statements (rule denominator):** 8/8 `select` (100%) and 8/8
    `field` (100%) ran as zero-tag, zero-selector portable gates (`select`: `named`,
    `opens-on-click`, `escape-closes`, `keyboard-select`, `form-submits-value`, `disabled-inert`,
    `invalid-validity`, `fits-narrow`; `field`: `named`, `form-submits-initial`, `focusable`,
    `accepts-text-and-commits`, `disabled-inert`, `invalid-aria`, `invalid-validity`,
    `fits-narrow`).
  - **Against existing `violet-elements` guide files:**
    - `violet-select.guide.json` (8 statements: 5 `usage`, 3 `a11y`): **5/8 (62.5%)** map to
      portable pattern behaviors (`select.value`, `select.open`, `select.typeahead`, `select.name`,
      `select.focus`) and **3/8** stay component-specific (`select.unmatched` raw-value property
      handling, `select.events` JS `selectValue()` + `CustomEvent.detail.value`, `select.error`
      `error-text` description ordering).
    - `violet-text-field.guide.json` (5 statements: 4 `usage`, 1 `a11y`): **2/5 (40.0%)** map to
      portable pattern behaviors (`text-field.validation`, `text-field.commit`) and **3/5** stay
      component-specific (`text-field.error`'s no-`error-text`/danger-colour styling detail,
      `text-field.before` named slot, `text-field.describedby` host ARIA element reflection).
      However, `violet-text-field`'s core field contract lives in `shared.guide.json`, where **5/7**
      applicable field/form rules (`field.label`, `field.placeholder`, `field.supporting-text`,
      `form.participation`, `form.invalid`) express portable pattern behaviors (combined
      `violet-text-field` guide + shared field/form rules: **7/12 = 58.3%**; `text-field.error`'s
      core `aria-invalid` + linked-reason wording is duplicated verbatim in `violet-text-area.guide.json`
      and is evaluated in Step 0.4 S3 as a shared statement, while its danger-colour detail remains
      unportable for gates).
- **Baseline pass rates & 20 seeded faults (5 per component):**

| Component | Baseline shared gates passed | Caught by unchanged shared gates | Fault-to-gate mapping |
| --- | --- | --- | --- |
| `violet-select` | 8/8 (7/8 before `validity` host-climb) | **5/5** (4/5 before fix) | `F1-missing-label`→`named`, `F2-no-open`→`opens-on-click`, `F3-escape-drops-focus`→`escape-closes`, `F4-no-form-value`→`keyboard-select`/`form-submits-value`, `F5-validity-ignored`→`invalid-validity` |
| `example-select` | 5/8 (`escape-closes`, `keyboard-select`, `invalid-validity` fail on stub) | **4/5** (+1 via stub-only check) | Shared: `F1-missing-label`→`named`, `F2-no-open`→`opens-on-click`, `F4-no-form-value`→`form-submits-value`, `F5-narrow-overflow`→`fits-narrow`. Stub-only: `F3-no-change-event` caught only by a stub `click`→`change` check (`violet-select` fires `change` on choice, not open) |
| `violet-text-field` | 8/8 (7/8 before `layout` host-climb) | **5/5** (4/5 before fix) | `F1-missing-label`→`named`, `F2-no-form-value`→`form-submits-initial`/`accepts-text-and-commits`, `F3-no-change-event`→`accepts-text-and-commits`, `F4-validity-broken`→`invalid-aria`/`invalid-validity`, `F5-narrow-overflow`→`fits-narrow` |
| `example-field` | 5/8 (`focusable`, `accepts-text-and-commits`, `invalid-validity` fail on stub) | **4/5** (+1 via stub-only check) | Shared: `F1-missing-label`→`named`, `F2-no-form-value`→`form-submits-initial`, `F3-missing-invalid-state`→`invalid-aria`, `F5-narrow-overflow`→`fits-narrow`. Stub-only: `F4-no-change-event` caught only by a stub `click`→`change` check (stub lacks `<input>` editing) |
| **Total** | **26/32** (16/16 on real Violet components) | **18/20 (90%)** shared (20/20 incl. 2 stub-only) | Meets pre-registered >= 4/5 per component and >= 16/20 overall on strictly shared portable gates |

- **Four portability/engine gaps uncovered (must be folded into Phase A):**
  1. **Strict `{ role, name }` target matching fails across real implementations:**
     `{ role: "combobox", name: "Fruit" }` matched `example-select` and failed `violet-select`
     (whose trigger is `<button aria-haspopup="listbox">` with accessible name
     `"Fruit Select an option"` / `"Fruit Direct seed"`). Pattern setup targets need role sets
     (e.g. `["combobox", "button"]`, `["textbox", "searchbox"]`) and name prefix/contains matchers
     (`nameStartsWith` / `nameContains`).
  2. **`validity` expectation must host-climb to form-associated custom elements:** Resolving
     `violet-select`'s trigger hits the inner shadow `<button>`, whose native
     `HTMLButtonElement.checkValidity()` always returns `true` and masks
     `<violet-select>.checkValidity() === false`. Climbing to the enclosing `formAssociated` custom
     element (aligning with
     [Pointing §4.1](../../complete/pointing/pointing.proposal.md#41-one-rule-for-what-is-selected))
     fixed baseline `violet-select` (7/8 → 8/8) and caught `F5-validity-ignored`.
  3. **`layout` expectation must host-climb for custom elements:** On `violet-text-field`, the inner
     shadow `<input>` has `height: 19px` inside a `36px` `.control-frame`, false-failing
     `minHeight: 24` until `layout` measured the host custom element box (7/8 → 8/8; caught
     `F5-narrow-overflow`).
  4. **Fixture stub completeness:** `foundations/specimen/fixtures/pack-library/{select,field}.js`
     (51 and 40 lines) lack `tabindex`, keyboard handlers, text editing, and `checkValidity()`.
     Upgrading those fixture stubs (or pairing with a second full library) is needed before Slice 1
     exit criterion 1 can run the full gate set against both pairs.
- **Step kinds & expectations needed beyond today's `foundations/specimen/src/types.ts:43-106`:**
  action `press` (key/chord); expectations `a11y` (`nameNonEmpty`, `nameIncludes`, `expanded`,
  `disabled`, `invalid`, `selected`, `checked`), `focus` (boolean), `layout` (`noOverflow`,
  `minHeight`, `noOuterMargin`, with host-climb), plus `validity` host-climb and existing
  `form`/`event` (with `absent`).

### Step 0.2: Saved region reproduction (20 regions)

**Verdict: Go with changes.**

Captured 20 regions via Specimen (`createInProcessBench`, light and dark themes), extracted light
DOM with Specimen's `exampleMarkup()`, and remounted each standalone in Chromium both with and
without its theme stylesheet:

| Source (10 each) | Same roles & 0 errors | Same box (<= 2px) | Complete (strict `violet` CEM) | Complete (with app-local tags) | Theme-dependent (light vs dark) | Visually shifts unthemed (light) | External tokens referenced |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Loam chrome** | 7/10 (70%) | 9/10 (90%) | **0/10 (0%)** | **7/10 (70%)** | 10/10 (100%) | 10/10 (100%) | 11–68 per region |
| **`violet-elements`** | 8/10 (80%) | 9/10 (90%) | **8/10 (80%)** | **8/10 (80%)** | 10/10 (100%) | 3/10 (30%) | 42–85 per region |
| **Combined (20)** | **15/20 (75%)** | **18/20 (90%)** | **8/20 (40%)** | **15/20 (75%)** | **20/20 (100%)** | **13/20 (65%)** | **11–85 per region** |

- **Stripped breakdown across all 20 regions:** `0` `<script>` tags and `0` inline `on*` event
  handlers were found in any of the 20 regions. All 10 `violet-elements` regions had `0` stripped
  items. All 10 Loam chrome regions triggered `unmanifested-element` (`1–2` `loam-*` tags per
  region) because Loam has no Custom Elements Manifest of its own (`pack.dependencies` covers only
  `violet-elements`).
- **Cleanly reproduced (15/20 with app-local tags):** Loam `empty-state`, `notice`, `statusbar`,
  `sidebar`, `titlebar`, `panel`, `resize-handle`; `violet-elements` `components-button--overview`,
  `alert--overview`, `card--overview`, `empty-state--overview`, `text-field--invalid`,
  `select--disabled`, `checkbox--overview`, `badge--overview`.
- **Cleanly caught as `draft` (5/20; 0/20 silent false `complete`):**
  - **4 property-driven regions** whose data is set via JS properties and not reflected in HTML
    attributes: Loam `app-list` (`.items` lost → renders empty paragraph), `app-part-header`
    (`.actions` lost → 0 buttons), `app-list-failed` (`.failure` lost → renders empty paragraph),
    and `violet-elements` `components-data-grid-attachment-cell--overview` (attachments lost →
    renders `"Add attachments"`).
  - **1 runtime remount error:** `components-tabs--overview` matched accessible roles and box height
    on remount, **but threw `PAGEERROR: tab.syncPresentation is not a function`** (the known library
    defect noted in Component Briefs' `prototype.md`). Proves remount verification must fail on any
    console/page error, not only DOM/role diffs.
- **Two mandatory Phase A adjustments for Slice 2:**
  1. **App-local custom elements (`0/10` strict CEM on Loam):** Under §5.4 step 3's strict manifest
     filter, all 10 Loam regions drop to `draft` because `loam-*` tags are unmanifested. Phase A
     must allow declared app-local custom elements (e.g. local CEM or explicit app tag list) so Loam
     can save complete copies.
  2. **Theme tokens must be recorded on saved copies:** 20/20 regions are theme-sensitive and read
     11–85 external `--color-*`/`--shell-*`/`--space-*`/`--radius-*`/`--font-*` custom properties;
     10/10 Loam regions and 3/10 `violet-elements` regions (`empty-state`, `text-field--invalid`,
     `select--disabled`) visibly degrade even in light mode without the theme stylesheet. Pack
     format 2 copy records should record referenced external tokens and/or required theme stylesheet.

### Step 0.3: Builder experiment ($25 hard cap)

**Verdict: Go.**

Ran 15 isolated `claude -p --model sonnet --effort medium` sessions (3 arms x 5 interleaved runs)
building a standalone zero-dependency Web Component (`<acme-select>` + `<acme-option>`). Scored
every output in real Chromium against 8 pattern gates (held back from Arms a and b; runnable by
Arm c via `node run-gates.mjs`) plus 4 transfer/edge-case gates held back from all three arms
(`HB1` disabled option skipped on `ArrowDown`, `HB2` `form.reset()` restores initial value, `HB3`
outside click closes popup, `HB4` `End` key selects last enabled option). Total spend: **$2.8915**
(sum of unrounded per-run costs; arm totals below round to `$2.8916`), **11.6%** of the **$25.00**
hard cap (circuit breaker at $20.00).

| Arm (5 runs each) | Pattern gates (of 40) | Held-back gates (of 20) | Combined (of 60) | Flawless runs (12/12) | Median total tokens (range) | Median tool calls | Total cost (5 runs) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **a. Source alone** | 38/40 (95.0%) | 20/20 (100%) | **58/60 (96.7%)** | 3/5 | **251 101** (108 519–273 317) | 12 | **$1.0943** |
| **b. Pattern + reference** | 40/40 (100%) | 20/20 (100%) | **60/60 (100%)** | 5/5 | **115 014** (73 167–149 067) | 5 | **$0.9054** |
| **c. Pattern + ref + gates** | 40/40 (100%) | 20/20 (100%) | **60/60 (100%)** | 5/5 | **142 162** (103 970–212 088) | 7 | **$0.8919** |

- **Session-fixed Go rule satisfied:** Arm (b) achieved **100% (60/60, 5/5 flawless)** vs Arm (a)'s
  **96.7% (58/60, 3/5 flawless)** while cutting median total tokens by **54.2%** (115 014 vs
  251 101; threshold >= 20%), tool calls by **58%** (5 vs 12), and total cost by **17.3%** ($0.9054
  vs $1.0943). Arm (c) also hit **100% (60/60, 5/5 flawless, 20/20 held-back with zero overfitting)**
  with **43.4%** fewer median tokens (142 162 vs 251 101) and the lowest total cost (**$0.8919**,
  -18.5% vs Arm a).
- **Root cause of Arm (a)'s defects:** Both failing source-only runs (`a-1`, `a-2`) missed the exact
  same requirement (`invalid-validity: a11y-invalid`, leaving `aria-invalid="false"` on the trigger
  while invalid). That requirement is buried in 846 lines of FAST-AF template/lifecycle code in
  `violet-select.ts`, whereas `select.pattern.json` stated it directly in one `keep` sentence.
- **Measurement transparency notes:**
  - During runs 1–3, the first evaluator version reused one page across gates without
    `page.goto('about:blank')`, triggering `CustomElementRegistry` duplicate-definition errors on
    implementations without `if (!customElements.get(...))` (causing 1 extra fix cycle in `c-2` and
    `c-3` and an initial harness failure on `b-3`). Fixed with `page.goto('about:blank')` per gate;
    all 15 produced files were scored identically on the clean evaluator, and runs 4–5 ran
    end-to-end on the clean evaluator (`c-4`: 103 970 tokens, 4 calls; `c-5`: 128 570 tokens, 5
    calls; both 8/8 on first gate run).
  - Because Sonnet 5.5 already reached 96.7% on Arm (a) when given full reference source, step 0.3
    demonstrates a large efficiency gain and elimination of subtle a11y omissions rather than a wide
    raw accuracy gap. Step D1 should re-measure on a harder pattern (`dialog.modal` or an unfamiliar
    target without direct source).

### Step 0.4: Brief size check (post-A24 baseline)

**Verdict: Go with changes.**

Verified post-A24 Rust baseline via `cargo test -p umbel-plugin-components --test fast_af -- --nocapture`
at `3a7c3e54be` (note: `detail: "api"` is now `36.7%–39.7%` vs `33%–37%` noted in
`patterns.proposal.md:180` because `#1147` expanded attribute value lists, as `fast_af.rs:173`
records). Then simulated moving shared `violet-elements` field statements into a `field` pattern:

| Page (post-A24 Rust `fast_af.rs` baseline) | Declarations | Whole (96k B, % of decls) | Default (40k B) | `detail: "api"` (% of decls) |
| --- | ---: | ---: | ---: | ---: |
| **Loam `chrome`** (22 components) | 99 146 B | **92 302 B** (93.1%) | **37 473 B** | **38 901 B** (39.2%) |
| Loam `console` (8 components) | 48 848 B | 39 834 B (81.5%) | 39 834 B | 17 911 B (36.7%) |
| Loam, every package and app (24 components) | 101 293 B | 62 955 B (sheds examples) | 39 493 B | 40 231 B (39.7%) |
| Twenty-component page (20 components) | 103 351 B | 81 323 B (78.7%) | 39 080 B | 38 680 B (37.4%) |

- **Simulator calibration on Loam `chrome`:** un-shed whole = `91 667 B` vs Rust `92 302 B`
  (`-635 B`, `-0.69%`), `api` = `38 266 B` vs Rust `38 901 B` (`-635 B`, `-1.63%`)—a constant ~29 B
  per-component envelope offset (`library`/scan metadata) shared identically by baseline and pattern
  variants, so byte deltas cancel it cleanly. At the 40 000 B budget, that `-635 B` offset left the
  simulator one discrete shedding step higher (`39 372 B` vs Rust `37 473 B`, `+5.07%`). All
  percentages below are computed against the Rust `fast_af.rs` baseline (`92 302 B` whole /
  `37 473 B` default 40k).

Measured deltas on **Loam `chrome`** (22 components) when moving shared field statements from
`shared.guide.json:194-303` into a `field` pattern (S3–S6 move the 5 shared rules `field.label`,
`field.placeholder`, `field.supporting-text`, `field.value-attribute`, `field.input-change` plus the
verbatim duplicate `text-field.error`/`text-area.error` wording):

| Variant | Whole (96k B) delta | Default (40k B) delta | `detail: "api"` delta |
| --- | ---: | ---: | ---: |
| S1: Move 3 shared field rules (`field.label`, `field.placeholder`, `field.supporting-text`), `keep` only, object links | **-85 B** (-0.09%) | **-85 B** (-0.23%) | -29 B |
| S2: S1 + 2 new `customize` statements (~343 B), object links | +258 B (+0.28%) | +258 B (+0.69%) | -29 B |
| S3: Move 5 shared field rules + duplicate `error` wording + 2 `customize`, object links (`customize` sheds after `slots`) | **-255 B** (-0.28%) | +240 B (+0.64%) | -119 B |
| S4: S3 with compact same-library links (`"patterns": ["field"]`) (`customize` sheds after `slots`) | **-375 B** (-0.41%) | +120 B (+0.32%) | -239 B |
| S5: S4 + shed `content.patterns[].customize` before `usage` (measured) | **-375 B** (-0.41%) | **-223 B** (-0.60%) | -239 B |
| S6: S3 (object links) + shed `content.patterns[].customize` before `usage` (measured) | **-255 B** (-0.28%) | **-103 B** (-0.27%) | -119 B |

- **Takeaway:** Under the draft shedding order (S3/S4), 40k-budget briefs grew `+120 B` to `+240 B`
  because `usage` had already been shed while `content.patterns[].customize` stayed until after
  `slots`. Reordering `patternCustomize` to shed before `usage` (measured in S5 and S6) makes all
  four pages in `pages.json` strictly smaller than the post-A24 baseline at both 96k and 40k budgets
  even with object links (`-103 B` at 40k, `-255 B` whole on Loam `chrome`), and compact
  same-library links save an extra `120 B` (`-223 B` at 40k, `-375 B` whole, `-239 B` api).

### Step 0.5: Owner decision (approved 2026-11-22)

**Owner decision (2026-11-22, via Focus; recorded on [#1966](https://github.com/lushly-dev/afd/issues/1966)): Approved — go with changes.**
Proceed to Phase A specification ([#2133](https://github.com/lushly-dev/afd/issues/2133)), folding
in all seven concrete adjustments proven by Phase 0 (Phases B–D stay gated on Phase A exit):

1. **Role sets & prefix/substring name matchers** on pattern setup targets (0.1) → [`spec.md` §2.4](spec.md#24-setup-targets).
2. **Host-climb for `validity` (form-associated host) and `layout` (custom element host)** (0.1) → [`spec.md` §3.2](spec.md#32-expectations-and-host-climb).
3. **Structured ARIA states (including `invalid`) on `ElementObservation.accessibility`** from CDP
   `Accessibility.getFullAXTree` (focus already works via `state.focused`) (0.1) → [`spec.md` §3.4](spec.md#34-capture-010-structured-aria-states).
4. **Upgrade `fixtures/pack-library` stubs** (`example-select`, `example-field`) with `tabindex`,
   keyboard handling, text editing, and `checkValidity()` before Slice 1 exit (0.1) → [`spec.md` §7](spec.md#7-phase-deliverables-and-measurement-gates) (Step B3).
5. **Require zero remount page/console errors**, record referenced theme tokens/stylesheets on saved
   copies, and define app-local custom element handling for apps without a CEM like Loam (0.2) → [`spec.md` §1.2, §5.1, §6.5](spec.md#51-specimen-pattern-save).
6. **Shed `content.patterns[].customize` before `usage`** and allow compact same-library string
   pattern links in `components-brief` (0.4) → [Umbel Amendment A31.5](../../../../endpoints/umbel/docs/plugins/components/spec.md#a315-components-brief-extensions-components-open-section-and-phase-04-shedding-order-step-c3).
7. **Re-measure builder value on a harder pattern (`dialog.modal`) in step D1** to test correctness
   separation beyond `select`'s 96.7% source-only baseline (0.3) → [`spec.md` §7](spec.md#7-phase-deliverables-and-measurement-gates) (Step D1).

## The walk

| Date | Reader | Seats | Verdict | Findings |
| --- | --- | --- | --- | --- |
| 2026-11-21 | Three fresh read-only subagents (`research`, `gemini-4-neon`), one per seat, briefed separately without author conclusions | The person, the job list, the calling agent | Revise (all three) | 14 blockers (10 root issues), 15 improvements |
| 2026-11-21 | One fresh read-only subagent (`research`, `gemini-4-neon`) walking the post-walk additions (Job 10, `specimen-list`, `PATTERN_SETUP_MISSING`, `PATTERN_UNKNOWN`, `fingerprintsOnly`) | All three seats | Revise | 2 blockers (4 coverage levels vs 3 packable bases; Job 10 single-bench scoping + `kind: case`/`case`), 6 improvements — both blockers and all 6 improvements applied |

All 14 blockers were applied to [`patterns.proposal.md`](patterns.proposal.md) and [`scenarios/`](scenarios/)
(see proposal [section 4](patterns.proposal.md#4-jobs)). Dispositions for all 15 improvements:

| Improvement (seat) | Disposition | Reason / Change |
| --- | --- | --- |
| Person I1: facet governance, `scope`/`limit` on `components-pattern-list` | Applied (partial) | Added `scope` filter and `availableFacets` on unfiltered/empty answers; facet vocabulary governance stays open for Phase A |
| Person I2: `createPattern` guard, `complete`→`draft` guard, `screenshot`, missing errors | Applied (partial) | Added `createPattern: true` + `PATTERN_UNKNOWN`, `screenshot` on save, and `SPECIMEN_NOT_FOUND`; `complete`→`draft` downgrade guard on `replace: true` deferred to Phase A |
| Person I3: `stale[]` origin fields, static no-browser staleness check, batch refresh | Applied (partial) | Added `pattern`, `name`, `origin` to `stale[]` and `fingerprintsOnly: true` static mode; batch copy refresh deferred to Phase A |
| Person I4: pattern/copy deprecation (`status: deprecated` / `replacedBy`) | Deferred to Phase A | Tracked in Phase A and Follow-ups; not needed before Phase 0 proves the format |
| Person I5: library-qualified `known`/`patterns@1`, provenance stamping, diffability | Applied (partial) | Adopted `<library>/<id>` in `known`/`patterns@1` and `components-pattern-open` stamping (plus in-repo disk rule); revision change notes deferred to Phase A |
| Person I6: `specimen-list` in §6, `specimen-capture` skip, validation codes, 2-pass cost | Applied (partial) | Added filtered `specimen-list` (`kind: story \| native \| gate`) and logged Design Decisions `specimen-capture` skip as a Phase A follow-up; extra static codes (`GATE_UNKNOWN`, `TARGET_UNKNOWN`) belong in Phase A schema |
| Person I7: `STATUS.md` stale against proposal | Applied | Synced `STATUS.md` with 2026-11-21 revision |
| Job List I1: Scenarios 2, 3, 8, 9 stopped short of outcomes | Applied | Asserted `customize` + component `patterns` (02), `setups`/`gates` + `specimen-run` (03), `keep` + `css` (08), `specimen-run` + `patterns.complete` + `out-of-context` basis (09) |
| Job List I2: missing refusal/authoring/quiet scenarios | Applied (partial) | Added `PATTERN_SETUP_MISSING` (03), `PATTERN_UNKNOWN` + draft promotion (06), and `guides.obligations: guides@1` (04); `PATTERN_AMBIGUOUS` and unreadable-pack remain sibling/unit tests in Phase A |
| Job List I3: `use-when`/`avoid-when` kebab mismatch & stale `STATUS.md` | Applied | Fixed `gaps` to camelCase (`useWhen`, `avoidWhen`) in 06 and synced `STATUS.md` |
| Calling Agent I1: first-class tool cap, `availableFacets`, `components-check` overlap | Applied (partial) | Stated non-first-class placement (7/8 cap) and `availableFacets`; outdated-copy warnings in `components-check` deferred to Phase A |
| Calling Agent I2: §3 stale on A28 `content.guidance` and A30 `components-check` | Applied | Updated §3 for A28/A30 and documented `content.guidance` vs `content.patterns` boundary |
| Calling Agent I3: `components-brief` `known`/A24 `omitted`/`detail: "api"`/`sections` | Applied | Added `sections: ["patterns"]`, `detail: "api"` rule, dropped fragile `omitted: { length: 0 }` in 02 |
| Calling Agent I4: bracket field paths, `--gate--` separator, browserless check, 3 packable bases | Applied | Changed `05` to `scenario[0]`, gate ids to `--gate--`, added `fingerprintsOnly: true`, preserved the 3 packable bases in format 2 while `missing` blocks packing |
| Calling Agent I5: Umbel reload requirement after `specimen-pack-export` | Applied | Noted server reload requirement in `06-save-a-working-region.scenario.yaml` header and §3 |

## The review

| Date | Reviewer | Scope | Verdict | Findings |
| --- | --- | --- | --- | --- |
| 2026-11-21 | Fresh read-only reviewer (`gemini-4-neon` `high`) | `patterns.proposal.md`, `STATUS.md`, all 10 scenarios at `537536a65` vs `main` `9e2aff933` | Revise | 4 blockers, 9 improvements — all 4 blockers and all 9 improvements applied |
| 2026-11-21 | Cross-provider reviewer (`claude-opus-5-5` `high`; note: `gpt-6.2-astra` absent from local Codex catalog) | Same brief and commit | Revise | 6 blockers (3 overlapping with above), 13 improvements — all 6 blockers and all 13 improvements applied |
| 2026-11-21 | Focused verification pass (`gemini-4-neon` `high`) | Post-fix diff (7 named blockers + full link/count check) | Approve | 7/7 blockers resolved, 0 blockers, 1 minor improvement (`Person I2` disposition wording — applied) |
| 2026-11-22 | Fresh two-model review (`gemini-4-neon` + `claude-opus-5-5` `high`; `gpt-6.2-astra` absent from local Codex catalog) | Phase A [`spec.md`](spec.md), Umbel Amendment A31, Design Decisions amendment, promoted `active/patterns/`, and 10 revised scenarios (`#2133`) | Revise | 8 deduplicated blockers (A31.1 sort order vs Job 9, on-disk `CopySourceRecord` schema & copy lifecycle, `refreshStale` edit protection, callable `omitted[]` recovery & `detail: "api"` / Step 13, `minimum_basis` & `out-of-context` brief visibility, `SuiteStory` / `runOutputSchema` extensions, canonical `fingerprint`/`revision` hash alignment, `agent-os/STATUS.md` link) + improvements — all applied |
| 2026-11-22 | Focused verification pass (`claude-opus-5-5` `high`) | Post-fix Phase A diff verifying all 8 blockers + spot-checked improvements | Approve | 8/8 blockers resolved, 0 blockers, 3 minor improvements (Section 10 wording, catalog vs host file-cap note, unique `SuiteStory` gate names — all applied) |

## How the jobs were checked

Since 2026-12-02 ([#3896](https://github.com/lushly-dev/afd/issues/3896)) the files run against the
built commands, in CI and with one command
([how to run it](../../../../endpoints/specimen-server/README.md#the-patterns-scenarios)). Each
scenario gets a project written to match the state its header describes, and the edits a header says
a person makes between steps are made there. Two things stand in for what a file cannot hold:

- Jobs 8 and 10 write `sha256:1111…` for the revision the pack serves. The run puts the saved copy's
  real revision in its place in the file, and never changes an answer.
- Umbel reads an exported pack when it starts, so the run restarts it after an export (job 6).

The run found one expectation that was wrong in a file, and none in a command. Job 6, step 4 expected
`remount.same: false` for a region that lost only its click handlers. Spec §5.1 rule 5 compares
elements, roles, states, boxes and errors, which handlers do not change, so the answer is `true`, and
`stripped` is what keeps the copy a draft (rule 6). The file now says so.

Breaking the state or the command on purpose failed the matching file each time: job 4 with a sound
dropdown, job 9 with the desktop library's pack not served, and job 5 with `specimen-validate` letting
`state` expectations through.

The checks before the commands were built:

Re-run 2026-11-22 in this worktree at `da52418b1` after revising the scenarios to the Phase A
contracts (`patternLibrary` on `specimen-coverage`, compact same-library `patterns` links on
`components-brief`, `remount.errors` on `specimen-pattern-save`) and moving `patterns/` to
`docs/features/active/patterns/`, on Node 26.13.0 (`.nvmrc`) with `@lushly-dev/afd-cli` built:

```text
$ node packages/cli/dist/bin.js scenario validate docs/features/active/patterns/scenarios
✓ All 10 scenario(s) are valid!

$ (the dry-run, expect-ref scan and coverage script from jobs-first.md, run in packages/testing)
dry run: 10 files, 0 with errors; expect refs: 0
{"totalScenarios":10,"totalSteps":44,
 "commands":{"tested":12,"known":12,"untested":[],"coverage":100},
 "errors":{"tested":5,"known":9,"untested":["TARGET_NOT_FOUND","SPECIMEN_NOT_FOUND","COPY_DOWNGRADE_REFUSED","PATTERN_AMBIGUOUS"],"coverage":55.55555555555556},
 "jobs":{"count":10,…}}
not drafted: []
```

*(Earlier runs: 2026-11-21 at `9e2aff933` — 10 files, 44 steps, 12/12 commands, 5/8 errors, 0 dry-run
errors; 2026-11-12 at `d152f3dc` — 9 files, 28 steps, 9/11 commands, 3/5 errors, 0 dry-run errors.)*

The known commands given to the script are the twelve in [`spec.md`](spec.md) and
[Umbel Amendment A31](../../../../endpoints/umbel/docs/plugins/components/spec.md#amendment-a31-patterns-and-saved-copies-1073)
(the Slice 2 `components-check` `OUTDATED_COPIES` warning extends A30's existing check command and is
covered by Umbel's `tests/check.rs`), and the known errors are the nine Patterns-owned command error
codes checked by scenarios (plus `COPY_NOT_FOUND` and `COPY_REFRESH_UNSUPPORTED` unit-tested in B4;
`POINT_STALE` is owned by Pointing; `OUTDATED_COPIES` is a warning). Phase A additions that add no
new jobs or commands (`COPY_DOWNGRADE_REFUSED`, `refreshStale`, pattern/copy deprecation,
`components-check` `OUTDATED_COPIES`, and Design Decisions `skipped.gates`) are verified by Phase
B/C unit and integration tests rather than extra scenario files. Because `afd-testing`'s evaluator
(`packages/testing/src/runner/evaluator.ts:180-220,452-462`) requires exact array lengths when
matching object arrays and compares plain arrays whole, partial lists use dotted index paths; step
references are resolved in `input` only (`scenario-runner.ts:308`), and the scan confirmed zero
`${{` references in `expect`.

## What was read to write it

Read on `main` at `d152f3dc` (2026-11-12) and re-verified at `9e2aff933` (2026-11-21):

- Specimen: `README.md`, `docs/pack-format.md` (version 1), `schema/guide/*.schema.json`,
  `src/types.ts`, `src/schema.ts`, `src/validate.ts`, `src/bench-runtime.ts`, `src/guides.ts`,
  `src/pack-types.ts`, `src/pack-schema.ts`, `integrations/specimen-afd/src/commands.ts`,
  `endpoints/specimen-cli/src/cli.ts` and `endpoints/specimen-server/README.md`.
- Component Briefs: `STATUS.md` (completed 2026-11-13), `prototype.md` and `first-consumer.md`.
- Umbel: `endpoints/umbel/docs/plugins/components/spec.md`, `umbel-plugin.toml`, `src/*.rs`,
  `tests/fast_af.rs` and `first-party/tests/first_class.rs`.
- Sibling proposals: `design-decisions`, `screens-from-jobs`, `pointing` and `scales`.
- FAST-AF: the combobox guide, `src/shared.guide.json`, the button's stories, `pack/GAPS.md` and `README.md`.
- Loam: `endpoints/loam/packages/chrome/specimens/support.ts`, screen specimens and the design skill.
- AFD: `jobs-first.md`, `.gitignore`, `docs/features/README.md`, `packages/testing/src/runner/{evaluator,scenario-runner}.ts`.

## Follow-ups not yet issues

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-12 | First draft | Sizes named by position (`xs` to `xl`) are hard to extend and seldom say what a size is for. A separate proposal could state a scale as a Violet constraint, name tokens by purpose and derive one size from another; Violet refuses a reference with a transform today (`NOT_IMPLEMENTED`). Raised with the owner, who dislikes position names; out of this proposal's scope | Moved 2026-11-13 to the [Scales](../../complete/scales/scales.proposal.md) proposal ([#1111](https://github.com/lushly-dev/afd/issues/1111)) |
| 2026-11-12 | First draft | Loam's screen specimens set up state with a stub client, separately from the scenario files that assert the same commands. Specimen's application-command runner (T11) would let one scenario drive a screen to a state. The proposal lists it under Later | Moved 2026-11-13 to the [Screens from Jobs](../../complete/screens-from-jobs/screens-from-jobs.proposal.md) proposal ([#1109](https://github.com/lushly-dev/afd/issues/1109)). Correction: Loam has no scenario files; its job tests are Vitest |
| 2026-11-12 | First draft | The [design-to-code proposal](../../archived/design-to-code/00-overview.md) assumes designs are authored in a drawing tool. This proposal assumes the rendered screen is the medium. Whether to retire or rewrite that proposal is the owner's call | Filed 2026-11-21 as [#1968](https://github.com/lushly-dev/afd/issues/1968) (assigned to owner, `needs:decision`); retired and archived to `docs/features/archived/design-to-code/` on 2026-12-14 per owner decision (2026-11-23) |
| 2026-11-12 | First draft | `violet-elements`' README still tells a reader to run Storybook, and its one performance baseline names a story that no longer exists. Found while surveying; not this proposal's work | Tracked in [#1085](https://github.com/lushly-dev/afd/issues/1085) |
| 2026-11-21 | Owner walkthrough | Pointer type (`coarse` / `fine`) is not part of Specimen's context model; touch pattern gates rely on viewport alone until added | Filed 2026-11-21 as [#1967](https://github.com/lushly-dev/afd/issues/1967) (split out of `#1073` as standalone on 2026-11-29; deferred until multi-device gates) |
| 2026-11-21 | Owner walkthrough | 45 of `violet-elements`' 77 pack records have no role (`pack/GAPS.md:15`; does not block gates, which read the live tree) | Tracked in [#1146](https://github.com/lushly-dev/afd/issues/1146) |
| 2026-11-21 | Walk & Review | Phase A specification items deferred past Phase 0: pattern/copy deprecation (`status: deprecated` / `replacedBy`), outdated-copy warnings in `components-check`, batch copy refresh, `patternLibrary` naming in `specimen-coverage`, and amending Design Decisions (`#1108`) so unfiltered `specimen-capture` skips gate cases | Specified 2026-11-22 in Phase A ([#2133](https://github.com/lushly-dev/afd/issues/2133)): [`spec.md`](spec.md), [Umbel Amendment A31](../../../../endpoints/umbel/docs/plugins/components/spec.md#amendment-a31-patterns-and-saved-copies-1073), and [Design Decisions](../../complete/design-decisions/design-decisions.proposal.md) |
| 2026-11-21 | Owner walkthrough | Drop `needs:decision` label on epic [#1073](https://github.com/lushly-dev/afd/issues/1073) once [#2020](https://github.com/lushly-dev/afd/pull/2020) lands (Phases A–D stay gated on Phase 0.5) | Done 2026-11-22 ([#2020](https://github.com/lushly-dev/afd/pull/2020) merged) |
| 2026-11-22 | Phase 0.1 ([#1966](https://github.com/lushly-dev/afd/issues/1966)) | Phase A gate specification updates: role sets & prefix/substring name matchers on setup targets; host-climb for `validity` (form-associated host) and `layout` (custom element host); structured ARIA states (including `invalid`) from CDP `Accessibility.getFullAXTree` | Specified 2026-11-22 in [`spec.md` §2.4, §3.2, §3.4](spec.md) ([#2133](https://github.com/lushly-dev/afd/issues/2133)); implementation in Phase B2 |
| 2026-11-22 | Phase 0.1 ([#1966](https://github.com/lushly-dev/afd/issues/1966)) | Upgrade `foundations/specimen/fixtures/pack-library/{select,field}.js` stubs with `tabindex`, keyboard handling, text input, and `checkValidity()` (or pair with a second full library) so Slice 1 exit criterion 1 can run the full gate suite across both pairs | Done 2026-11-24 in Step B3 ([#2146](https://github.com/lushly-dev/afd/issues/2146) / [#2525](https://github.com/lushly-dev/afd/pull/2525)): 32/32 baseline gates pass across `example-*` and divergent `alt-*` pairs and catch 10/10 seeded faults |
| 2026-11-22 | Phase 0.2 ([#1966](https://github.com/lushly-dev/afd/issues/1966)) | Define app-local custom element handling (local CEM or `pack.localElements`), zero-error remount enforcement, and referenced theme token/stylesheet metadata on saved copies in pack format 2 | Specified 2026-11-22 in [`spec.md` §1.2, §5.1, §6.5](spec.md) ([#2133](https://github.com/lushly-dev/afd/issues/2133)); implementation in Phases B4/B5 |
| 2026-11-22 | Phase 0.3 & 0.4 ([#1966](https://github.com/lushly-dev/afd/issues/1966)) | Shed `content.patterns[].customize` before `usage` and allow compact same-library pattern links in `components-brief` (Phase A); re-measure builder value on a harder pattern (`dialog.modal`) in step D1 | Shedding & compact links specified 2026-11-22 in [Umbel Amendment A31.5](../../../../endpoints/umbel/docs/plugins/components/spec.md#a315-components-brief-extensions-components-open-section-and-phase-04-shedding-order-step-c3) ([#2133](https://github.com/lushly-dev/afd/issues/2133)); `dialog.modal` re-measurement tracked in [`spec.md` §7](spec.md#7-phase-deliverables-and-measurement-gates) (Step D1) |
| 2026-11-29 | Step D1 ([#2826](https://github.com/lushly-dev/afd/issues/2826)) | Real-pack Criterion 3 brief size grew `+1,935 B`–`+2,887 B` unshed (pushing Loam `chrome` past 96k to shed `examples`) because portable `keep` cannot replace API-specific guide statements; decide whether to accept the real-pack growth (as on Component Briefs Criterion 2) or trim default brief pattern fields in Umbel | Accepted by owner 2026-11-29 on [#3364](https://github.com/lushly-dev/afd/pull/3364); follow-up [#3373](https://github.com/lushly-dev/afd/issues/3373) closed 2026-12-01 as already satisfied (`useWhen`/`avoidWhen` already absent from `components-brief`) |
| 2026-12-01 | `#3373` investigation | Under 40k budget pressure, Step 5b (`patternCustomize`) removes `383 B` across `select`, `field` and `dialog.modal` (`122–133 B`/pattern: `344 B` values + `39 B` `,"customize":` keys) while adding `655 B` (`658 B` with 3 commas; `213–227 B`/entry) of callable `omitted` entries (computed net `+275 B` growth) | Filed 2026-12-01 as standalone [#3711](https://github.com/lushly-dev/afd/issues/3711) (`status:planned`, `execution:bounded`) |
| 2026-12-01 | `#1073` archive | Two references to `docs/features/active/patterns/spec.md` sit inside Specimen-tracked packages (`foundations/specimen/docs/pack-format.md:13` URL and `integrations/specimen-afd/src/relay.ts:130` comment) and were left untouched during archive to avoid Specimen provenance/CI churn | Done 2026-12-02 in [#3891](https://github.com/lushly-dev/afd/pull/3891) |
| 2026-12-02 | Step D2 ([#2827](https://github.com/lushly-dev/afd/issues/2827)) | `components-check` reports every tag of a pattern-only library as `unknown-tag`, since its pack declares a prefix and no component | Done 2026-12-02 in [#3915](https://github.com/lushly-dev/afd/pull/3915) ([#3890](https://github.com/lushly-dev/afd/issues/3890)) |
| 2026-12-02 | Step D2 ([#2827](https://github.com/lushly-dev/afd/issues/2827)) | A `layout` expectation measures the nearest custom element's host, so a minimum target size cannot be gated for a control inside a shadow root (Loam's side-part close button), nor can content cut off by an inner `overflow: hidden` | Open: needs a way for a gate to ask for the control itself |

## Session log

| Date | Session | What changed |
| --- | --- | --- |
| 2026-11-12 | First draft | A discussion with the owner on how interfaces are built when agents do the building led to this proposal: components stay; guidance, requirements and gates are separated from a component's code; a working region can be saved as a reference; reuse is by instance or by copy. The proposal, nine scenario files and this file were written, and the scenario checks run. Then committed as a proposal, and epic #1073 opened |
| 2026-11-21 | Walkthrough & `#1133` | Walked the proposal section by section with the owner, resolving all seven section 12 questions (decisions 1–20), reconciling shared conventions with Design Decisions / Screens from Jobs / Pointing, and filing Phase 0 ([#1966](https://github.com/lushly-dev/afd/issues/1966)), pointer context ([#1967](https://github.com/lushly-dev/afd/issues/1967)) and design-to-code ([#1968](https://github.com/lushly-dev/afd/issues/1968)). Ran three-seat reader walks (pass 1 + pass 2 on additions) and two-model independent review (`gemini-4-neon` + `claude-opus-5-5` `high`), applied all blockers and improvements, updated `docs/features/README.md`, and verified all 10 scenarios (44 steps, 12/12 commands, 5/8 errors, 0 dry-run errors) |
| 2026-11-22 | Phase 0 (`#1966`) | Executed Phase 0 steps 0.1–0.4 via throwaway measurement harnesses with session-fixed go/no-go rules: (0.1) confirmed Specimen focus capture across open shadow roots, documented the `aria.rs` `invalid` gap, ran portable `select`/`field` gates catching 18/20 faults via shared gates (10/10 on real `violet-*`, 4/5 on each `example-*` stub, plus 2 stub-only click-change checks), and identified 4 Phase A gate/target gaps; (0.2) tested 20 saved regions (10 Loam chrome + 10 `violet-elements`), finding 15/20 (75%) faithful remount with app tags (8/20 strict CEM), 0/20 false `complete`, and 20/20 theme-token dependency; (0.3) ran 15 isolated Sonnet 5.5 builder sessions ($2.89 of $25.00 cap), cutting median tokens 43%–54% and reaching 60/60 (100%) on both pattern arms vs 58/60 (96.7%) source-only; (0.4) verified post-A24 Rust `fast_af.rs` baseline and measured `field` brief size (-103 B to -223 B at 40k and -255 B to -375 B whole once `customize` sheds before `usage`). Recorded findings and **go with changes** recommendation for step 0.5 in `STATUS.md` (merged in [#2122](https://github.com/lushly-dev/afd/pull/2122) as `cfdb77d8b9`) |
| 2026-11-22 | Step 0.5 & Phase A (`#2133`) | Recorded owner's step 0.5 **go with changes** decision on [#1966](https://github.com/lushly-dev/afd/issues/1966) and in `STATUS.md`; promoted `docs/features/proposed/patterns/` → `docs/features/active/patterns/`, updated `docs/features/README.md` and all sibling links; opened sub-issue [#2133](https://github.com/lushly-dev/afd/issues/2133) under [#1073](https://github.com/lushly-dev/afd/issues/1073). Authored Phase A [`spec.md`](spec.md) (Specimen pattern schema, portable gates, capture 0.10 ARIA states, Slice 2 saved copies, Pack Format 2), [Umbel Amendment A31](../../../../endpoints/umbel/docs/plugins/components/spec.md#amendment-a31-patterns-and-saved-copies-1073), and [Design Decisions gate-case skip amendment](../../complete/design-decisions/design-decisions.proposal.md), folding in all seven Phase 0 adjustments and all deferred Phase A items. Revised all 10 scenarios (`patternLibrary`, compact same-library `patterns` links, `remount.errors`) and verified 10/10 valid, 0 dry-run errors, 0 expect refs, 12/12 commands (100%), 5/9 errors on Node 26.13.0 |
| 2026-11-22 | Phase B Step B1 (`#2144`) | Implemented static pattern files (`pattern.json` Zod schema and `@lushly-dev/specimen/pattern.schema.json`), all 9 ASCII format-2 identifier forms (including split-on-`/` <= 64 `qualifiedPattern`), `PatternTarget` role sets and mutually exclusive name matchers (P0-1), `BenchConfig` `patterns`/`patternSources` and manifest-less app `pack` config (`dependencies`/`localElements`/`themeStylesheet`), `guideComponentSchema` `implements`/`contexts`, offline `patternSources` loading, static `parameters.specimen.{patternSetup,contexts}` extraction in `specimen-host`, and zero-browser `specimen-validate` portability/reference checks passing Job 5 (`05-refuse-an-unportable-gate`). Recorded newly minted [#2144](https://github.com/lushly-dev/afd/issues/2144)–[#2150](https://github.com/lushly-dev/afd/issues/2150) beside the Delivery steps (merged in [#2203](https://github.com/lushly-dev/afd/pull/2203)) |
| 2026-11-23 | Phase B Step B2 (`#2145`) | Bumped `CAPTURE_VERSION` to `'0.10'` and extracted structured `ElementObservation.accessibility.states` (`checked`, `pressed`, `selected`, `expanded`, `disabled`, `invalid` incl. `grammar`/`spelling`, `readonly`, `required`, `level`) from CDP `Accessibility.getFullAXTree` in `specimen-host/src/aria.rs` (note: Chromium 146's Blink `AXNodeObject` normalizes authored `aria-invalid="grammar"`/`"spelling"` on `<input>` to CDP boolean `true`, while `specimen-host` Rust tests verify exact `"grammar"`/`"spelling"` CDP token preservation); implemented `{ press, target? }` keyboard chords in `keyboard.rs`/`page.rs` (verifying target focus before dispatch, dispatching native `keyDown`/`keyUp` for printable keys including literal Space and non-US Unicode, and preserving retained-play Playwright parity); added role sets (`role: string \| string[]`) and `nameStartsWith`/`nameContains` target matching preserving `TARGET_NOT_FOUND`/`TARGET_AMBIGUOUS`; and implemented portable `a11y`, `focus`, and `layout` expectations plus host-climb for `validity`, `layout`, `form` (including external `form="..."` owners), and `event` (origin-scoped host fallback and expectation step-id intervals), verified in Chromium on `example-*`, shadow form-associated controls, and real `violet-select`/`violet-text-field` ([#2306](https://github.com/lushly-dev/afd/pull/2306)) |
| 2026-11-24 | Phase B Step B3 (`#2146`) | Implemented setup bindings (`patternSetup`/`contexts` on native specimens via config or static OXC extraction in `host/src/csf/native.rs` and on play-free retained stories), synthesized lowercase `PACK_PATTERNS.story`-validated gate cases (`<case>--gate--<gate>`, max 200 chars), filtered & cursor-paginated `specimen-list` (`kind`/`component`/`pattern`/`match`/`limit`/`after`/`next`), native portable gate execution in `specimen-host` (`host/src/gate.rs`, `host/src/a11y_expect.rs`, retiring `page.rs` from `file-size-limits.json`) and `specimen-run` (`capture: 'none'` default, pre-launch `out-of-context`, `SuiteRun.counts.outOfContext`), `patterns@1` coverage keeping `schema-partitions@1`/`guides@1` byte-identical, `specimen-suggest` component and tagless setup stubs, PA-8 `specimen-capture` default gate skipping with explicit gate capture + axe, CLI flags, and P0-4 `fixtures/pack-library/{select,field}.js` stub upgrades passing 32/32 cross-pair baseline gates and catching 10/10 seeded faults ([#2525](https://github.com/lushly-dev/afd/pull/2525)) |
| 2026-11-27 | Unblock `#1073` | The epic had stalled after C3 Slice 1: every filed spec §7 delivery sub-issue was closed (only deferred #1967 remained open) and no issue existed for B4, B5 Slice 2, C2/C3 Slice 2 or D1–D3, so nothing was dispatchable. Filed them as [#2822](https://github.com/lushly-dev/afd/issues/2822)–[#2828](https://github.com/lushly-dev/afd/issues/2828) under the epic, each blocked on the dependencies it names, gave each its own Delivery steps item, and marked the stale not-done entries superseded |
| 2026-11-28 | Phase B Step B4 (`#2822`) | Implemented `specimen-pattern-save` (capture by `id` + `target` or `point`, in-place verify/promote, `refreshStale` with `dryRun`) with page-side region extraction (`src/browser/region.ts`, lazy chunk outside the shell budget), a listener ledger in the capture instrumentation, standalone remount comparison (elements, roles, states, boxes within 2 px, zero console/page errors), stripping (`script`, `handler`, `bound-data`, `unmanifested-element`), `tokens`/`themeStylesheet`, `revision`/`fingerprint`, the downgrade guard, copy gate cases and `kind: 'copy'` coverage, the AFD command and the `specimen pattern-save` CLI verb. Settled ten open points as [B4 decisions](#b4-decisions-2026-11-28), including the fingerprint contract B5 Slice 2 compares; a two-model review (`claude-opus-5-5` and `gpt-6-astra`, `high`) found nine blockers (remount not standalone, element state and text not compared, page handlers on custom hosts, edited copies keeping `complete`, path containment, batch recovery) that were fixed with regression seeds. Verified on Node 26 with `pattern-save.test.ts` (Chromium: jobs 6, 7 and 10 Specimen steps; seeded erroring, property-bound, value-bound, handler-bound, ancestor-styled and scripted regions all `draft`; revision unchanged across a manifest-only change) and `pattern-copies.test.ts` (merged in [#3158](https://github.com/lushly-dev/afd/pull/3158) on 2026-11-29) |
| 2026-11-29 | Phase B Step B5 Slice 2 (`#2823`) | Emitted complete saved copies as Pack Format 2 copy records from `buildPack` (`packableCopies`, `packCopyRecord` in `src/pack-build.ts`), added copy `kind: 'copy'` implementations to pattern records, `COPY_REVISION_STALE` and copy `PATTERN_SETUP_MISSING`/`GATE_FAILED` build problems in `src/pack-run.ts`, the copy recheck in `exportPack`'s staleness, and the browserless `checkFingerprints` (`src/pack-fingerprints.ts`) behind `specimen-pack-check { fingerprintsOnly: true }` with `packCheckRequestSchema`/`packFingerprintCheckRunSchema` and the CLI flag. Settled how `tags` is named (committed component records, else every dependency) as a §5.4 amendment. Verified on Node 26 with `pack-copies.test.ts`, the Chromium job 7 case in `pattern-save.test.ts`, the specimen unit suite (624 passed), `specimen-afd` (35) and `specimen-cli` (44) (merged in [#3448](https://github.com/lushly-dev/afd/pull/3448) on 2026-11-30) |
| 2026-11-29 | Phase D Step D1 (`#2826`) | Authored `violet-elements` patterns (`select`, `field`, `dialog.modal`) under `foundations/fast-af/packages/violet-elements/specimens/patterns/*/pattern.json`, linked them via `implements` while preserving API-specific component/shared guidance, and added 11 play-free setup stories. Fixed top-layer modal `<dialog>` AXTree role resolution, remaining-timeout `TARGET_NOT_FOUND` polling (`foundations/specimen/host/src/page.rs`, `page_tests.rs`), and viewport-anchored modal `layout` host-climb (`foundations/specimen/src/browser/expectations.ts`, Chromium regression test in `pattern-gates-edge.test.ts`, Specimen provenance). Rebuilt and exported the format 2 pack (82 files, 421/421 cases), updated Umbel `tests/it/{facts,fast_af}.rs` and added `fast_af::unshed_brief_size_with_and_without_patterns`. Verified Criteria 1, 2 and 4 (31/31 `violet-*` gates, 16/16 unchanged `example-*` gates, 20/20 seeded faults caught, `0` validate errors, `schema-partitions@1` & `guides@1` identical), recorded Criterion 3 as NOT met (`+1,935 B`–`+2,887 B` unshed with 3 patterns while preserving API guidance; owner decision open), and ran the P0-7 `dialog.modal` builder benchmark ($4.61 of $25.00 cap; 55/55 across all three arms) |
| 2026-12-01 | `#3373` closure & `#1073` split/archive | Investigated `#3373` and verified via `brief.rs:579-594`, Amendment A31.5 and live `fast_af::unshed_brief_size_with_and_without_patterns` (Rust 1.100.1) that `components-brief` already never serves `useWhen`/`avoidWhen` (only `components-pattern-open` does). Recorded the exact `+2,887 B` breakdown (`keep` `2,036 B`, envelope + field keys `350 B`, `customize` `344 B`, links/wrapper/reasoning `157 B`) and computed that Step 5b (`patternCustomize`) shedding adds net `+275 B` (`658 B` `omitted` entries minus `383 B` removed) on short 1-item entries. By owner decision: closed [#3373](https://github.com/lushly-dev/afd/issues/3373) as already satisfied, filed [#3711](https://github.com/lushly-dev/afd/issues/3711) for Step 5b shedding overhead, opened follow-up epic [#3712](https://github.com/lushly-dev/afd/issues/3712) for Slice 2 Umbel copy serving & Loam adoption and moved [#2824](https://github.com/lushly-dev/afd/issues/2824) (cleared stale `blocked`, triaged to `status:planned`) → [#2825](https://github.com/lushly-dev/afd/issues/2825) → [#2827](https://github.com/lushly-dev/afd/issues/2827) under it, detached [#2828](https://github.com/lushly-dev/afd/issues/2828) as standalone, moved `docs/features/active/patterns/` → `docs/features/complete/patterns/`, updated `docs/features/README.md` and internal links, closing [#1073](https://github.com/lushly-dev/afd/issues/1073) as a partially complete archive |
| 2026-12-01 | Phase C Step C2 Slice 2 (`#2824`) | Implemented saved-copy `source` serving in `components-pattern-open` (`schemas/components-pattern-open.input.json`, `src/input.rs`, `src/pattern_open.rs`) and deterministic HTML provenance stamping (`src/stamp.rs`: `data-pattern-copy` on single-root elements, prepended `<!-- pattern-copy: ... -->` on multi-root/non-element starts, replacing any existing root `data-pattern-copy` without duplicating). Preserved `source` across `omitted[].open` budget shedding and `skip` pagination (`sections: ["source"]` and `["implementations", "source"]`), scanned `html`/`css`/`themeStylesheet`/`changeNote` under D153, and verified Jobs 6, 8 and 10 Umbel steps, D153 copy canaries (`content_stays_content.rs`), and compiled-vs-`.wasm` parity (`component_components.rs`) on Rust 1.100.0 ([#3735](https://github.com/lushly-dev/afd/pull/3735)) |
| 2026-12-02 | Phase C Step C3 Slice 2 (`#2825`) | Cleared stale `blocked` label on `#2825` and implemented `content.copies` and `OUTDATED_COPIES` in `components-brief` and `components-check` (`src/copies.rs`, `src/brief.rs`, `src/check.rs`, `src/render.rs`, `src/fail.rs`, Amendments A31.5, A31.7–A31.9): linear-pass provenance marker extraction for `data-pattern-copy` attributes and `<!-- pattern-copy: ... -->` comments with `PACK_PATTERNS` + `umbel-scan` D153 gating, 128-marker caps (`omitted` `reason: "limit"` in brief, `truncated: true` + balanced budget truncation with `findings` in check), Step 10c shedding (skipped when `content.components` is empty), library envelope and `content.patterns` linkage, `render: "text"` `[copies]` quoting, and byte-identical A30 output on marker-free pages. Verified Jobs 8 and 10 Umbel steps, `fast_af.rs` Loam `chrome` baselines (64,374 B at 96k, 38,378 B at 40k, +0 B delta), D153 hostile marker rejection, and compiled-vs-`.wasm` parity (`component_components.rs`) ([#3872](https://github.com/lushly-dev/afd/pull/3872)) |
| 2026-12-02 | Phase D Step D2 (`#2827`) | Loam's first patterns and saved copies, in [#3891](https://github.com/lushly-dev/afd/pull/3891): three gated patterns, four `complete` copies and a committed pack in `endpoints/loam/packages/chrome/`, with Slice 2 exit criteria 5 and 6 tested on them in Chromium. Fixed `specimen-pattern-save` recording no `themeStylesheet` for a copy of custom elements alone and comparing the place of parts with no box, and the two stale `active/patterns` references. Checked end to end with the release build of `umbel-first-party`: `components-pattern-open` serves the copies and `components-check` reads their markers |
| 2026-12-02 | Slice 2 exit (`#3896`) | Ran the ten scenario files against the built commands for the first time, in [#3902](https://github.com/lushly-dev/afd/pull/3902): `endpoints/specimen-server/scenarios/` starts `specimen-mcp` and `umbel-first-party` and gives each file a project in the state it describes. Nine passed as written; job 6 had one expectation that contradicted spec §5.1 rule 5, now corrected. A `patterns` job in `specimen.yml` keeps them running |
