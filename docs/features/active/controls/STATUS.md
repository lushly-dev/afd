# Controls: status

Epic: [#3741](https://github.com/lushly-dev/afd/issues/3741). File Controls follow-ups here.
Breaking changes to `violet-elements` belong under its [next-major epic](https://github.com/lushly-dev/afd/issues/5130).

Read this before the [proposal](controls.proposal.md). It records exactly what is done and what
is not, so an agent never has to scan the code to learn what is current.

## How to keep this file

- "Done" means merged to `main` with evidence linked. Anything else is "in progress" or "open",
  with what remains spelled out.
- Record how you verified it, the command or check, and the absolute date.
- Write down follow-ups that are not yet issues, with the date and who raised them. Link the
  issue when one exists.
- Never delete history. Mark an entry superseded and point to what replaced it.
- Edit only your step's own line under [Steps](#steps); never add a running summary line of
  which steps are done or next.

## Status block

- **State:** active. Approved by the owner on 2026-11-24 ("Agree with all six recommendations,
  proceed with phase A") and promoted from `proposed/` to `active/`.
- **Approved scope:** 18 jobs, 14 scenario files, 4 commands and 4 error codes, in the
  [proposal](controls.proposal.md) and [`packages/view-state/scenarios/controls/`](../../../../packages/view-state/scenarios/controls/), with the six decisions of
  the proposal's section 10.
- **Phase A's contract** is [spec.md](spec.md); **phase C's** is
  [state-contract.spec.md](state-contract.spec.md), drafted in #4189; the owner's decisions on
  its five questions are its section 9.
- **Phases A–D are built.** The work includes the registry, the four commands, the
  change notices (`onChange` / `notify`), the native and custom-element binders (`bindControl`,
  `bindControls`, `parseControlContracts`, `stateContracts`), and the shared view-state binder
  (`bindViewState`) in `@lushly-dev/afd-view-state`, Specimen's `component-state@1` check and all
  33 declared + 17 stateless `violet-elements` guides with
  `@lushly-dev/violet-elements/state-contracts.json` enforced at `"error"` by default, plus Phase D's
  Todo Copilot tag-binding integration and application measure ([measure.md](measure.md)) in
  [#5079](https://github.com/lushly-dev/afd/pull/5079).

## Steps

- **Jobs, drafted commands and scenarios.** Done 2026-11-24, merged in #2480.

- **Walks by a reader who did not write them.** Done 2026-11-24, merged in #2480: three walks
  by one reader, recorded in the proposal's section 6.

- **The owner cuts, adds and ranks the jobs.** Done 2026-11-24: agreed with all six
  recommendations of the proposal's section 10; none cut or added. Recorded in #2493.

- **Phase A's specification** ([#2487](https://github.com/lushly-dev/afd/issues/2487)). Done
  2026-11-24, merged in #2493: [spec.md](spec.md).

- **Phase A, the registry and the four commands**
  ([#2487](https://github.com/lushly-dev/afd/issues/2487)). Done 2026-11-24, merged in #2529:
  `ControlRegistry` and `createControlCommands` in `@lushly-dev/afd-view-state/controls` and
  `/controls/commands`, with the fourteen scenarios moved beside the code and passing in the
  package's tests through a `controls` fixture adapter.

- **Phase B, the binder** ([#2488](https://github.com/lushly-dev/afd/issues/2488)). Done
  2026-12-03, merged in #3946: `bindControl`, `bindControls`, `ControlContract`,
  `ControlRegistry.onChange` / `notify`, finite-number state validation, and `bindViewState` on a
  shared element-binding core, verified in unit tests and real Chromium (including React 19
  controlled inputs).

- **Phase C, the state contract in Specimen and the library**
  ([#2489](https://github.com/lushly-dev/afd/issues/2489)). Completed 2026-12-12 in
  [#5001](https://github.com/lushly-dev/afd/pull/5001). Phase B cleared the deferral on 2026-12-04. Specified in
  [state-contract.spec.md](state-contract.spec.md) from a survey of all 50 candidate tags (33
  declared, 17 stateless); the owner decided its five questions on 2026-12-04 (section 9):
  values set from script are quiet, overlays keep announcing every open and close with a
  `reason` on a person's change. The build is six steps, C1 to C6, filed under #3741 as
  [#4222](https://github.com/lushly-dev/afd/issues/4222) (Specimen) and #4223 to
  #4227 (the components, originally deferred until C1 landed). **C1 (#4222) merged in #4288:** the
  `state` and `stateless` guide fields and their load checks, `person()` and `script()` in
  `@lushly-dev/specimen/evidence`, the evidence's `state` channel, the nine `component-state@1`
  codes at `"warning"` with `contract.state`'s per-tag `"error"` list, and a passing and failing
  fixture per code under `foundations/specimen/fixtures/state/`; the readings it took where the
  specification is open are under [Phase C1's build](#phase-c1s-build-2026-12-05-merged-in-4288-base-90cf30c7).
  [#4333](https://github.com/lushly-dev/afd/issues/4333) closes six gaps review of C1 found
  (the specification's section 4.4): child events that leak, siblings one action changes, the
  pair's detail, the `guides` gate, unknown held tags and the recorder's install order.
  [#4328](https://github.com/lushly-dev/afd/issues/4328) closes two more: the contract run
  settles state members a plugin deferred, and the state checks leave protected fields out.
  **C2 (#4223), fields and toggles,** merged in #4352:
  text-field, text-area, time-picker, chat-composer, slider, range-slider, radio, checkbox,
  switch, radio-group and segmented-control declare their state and are held at `"error"`;
  see [Phase C2's build](#phase-c2s-build-2026-12-05-merged-in-4352-base-75e107af).
  **C3 (#4224), choices and dates,** merged in #4573:
  select, listbox, combobox, color-picker, file-upload, calendar, date-picker and
  date-range-picker declare their state and are held at `"error"`; see
  [Phase C3's build](#phase-c3s-build-2026-12-05-merged-in-4573-base-ddd5c328).
  **C4 (#4225), navigation and disclosure,** merged in #4727: tabs,
  pagination, carousel, accordion-item, tree, reasoning-block and tool-result-card declare
  their state and are held at `"error"`; see
  [Phase C4's build](#phase-c4s-build-2026-12-07-merged-in-4727-base-c808fd03).
  **C5 (#4226), overlays,** merged in #4811: dialog, confirm-dialog,
  popover, menu, teaching-tip, toast and snackbar declare `open` as a lifecycle entry with its
  `reasons` and are held at `"error"`; see [Phase C5's build](#phase-c5s-build-2026-12-07-merged-in-4811).
  **C6 (#4227), ship and enforce,** merged in #5001: `stateless` on the remaining twelve
  tags (grid, six editors, gantt, file-explorer, tooltip, color-swatch, progress), follow-up
  issues [#4977](https://github.com/lushly-dev/afd/issues/4977)–[#4980](https://github.com/lushly-dev/afd/issues/4980),
  `state-contracts.json` generated by `state-contracts:build` and checked for drift in `build` and
  `test:stories`, `contract.state.default` set to `"error"`, rebuilt `site/js/vendor/fast-af.js`,
  and a Chromium `bindControl` test over every `control` entry; see
  [Phase C6's build](#phase-c6s-build-2026-12-12-merged-in-5001).

- **Phase D, in an application, with the measure**
  ([#2490](https://github.com/lushly-dev/afd/issues/2490)). Merged 2026-12-13 in
  [#5079](https://github.com/lushly-dev/afd/pull/5079) after B and C shipped. The change includes
  `parseControlContracts` / `isStateContractsDocument` and `BindControlsOptions.stateContracts` in
  `@lushly-dev/afd-view-state/controls` (with companion `also` events, `multiple` choice mode on
  `selectedValues`, and custom-element password latching + format inference), verified in unit
  tests and Chromium over all 14 Violet `control` tags; Todo Copilot (`@afd/example-todo-ui`,
  FAST-AF, React 19, and `todo-directclient`) wired by tag from
  `@lushly-dev/violet-elements/state-contracts.json` with agent-fill marks, accessible live status,
  and multi-call person take-back (`control-restore`); and the sequential live Claude Sonnet
  measure across all three arms on both tasks recorded in [measure.md](measure.md) and
  [measure-results.json](measure-results.json).

## What is not done

- **Controls [#3741](https://github.com/lushly-dev/afd/issues/3741)** tracks
  [#5084](https://github.com/lushly-dev/afd/issues/5084) (forward `aria-describedby` to the select trigger).
  ([#4623](https://github.com/lushly-dev/afd/issues/4623) merged in #5114; [#4978](https://github.com/lushly-dev/afd/issues/4978) merged in #5227.)
- **Violet Elements 1.0.0 ([#5130](https://github.com/lushly-dev/afd/issues/5130)).** The
  [2026-12-16 decision](../../complete/major-windows/STATUS.md#build-and-merge-exception)
  permits building six Violet changes. [#4977](https://github.com/lushly-dev/afd/issues/4977) covers composite widget state and the tree
  expansion event detail. Separate compatible widget declarations from the event rename.
  [#4979](https://github.com/lushly-dev/afd/issues/4979) moves overlay `open-change` to `toggle` and [#4980](https://github.com/lushly-dev/afd/issues/4980) makes combobox `value` the submitted value.
  The other three removals need evidence from a published compatible preview.
  - [#5312](https://github.com/lushly-dev/afd/issues/5312) waits for [#5311](https://github.com/lushly-dev/afd/issues/5311) to ship the restored swatch sizes `compact`, `natural` and `comfortable`.
  - [#5315](https://github.com/lushly-dev/afd/issues/5315) waits for both density and legacy size aliases to ship on date-picker, time-picker,
    date-range-picker, file-upload and color-picker.
  - [#2450](https://github.com/lushly-dev/afd/issues/2450) waits for the unprefixed CSS alias block to ship in a preview.
- **Other approved builds.** The remaining 22 of the 28 changes span seven units.
  - `afd-npm` ([#4446](https://github.com/lushly-dev/afd/issues/4446)) — [#4265](https://github.com/lushly-dev/afd/issues/4265), [#5008](https://github.com/lushly-dev/afd/issues/5008), [#5011](https://github.com/lushly-dev/afd/issues/5011), [#5012](https://github.com/lushly-dev/afd/issues/5012),
    [#5013](https://github.com/lushly-dev/afd/issues/5013), [#5014](https://github.com/lushly-dev/afd/issues/5014), [#5015](https://github.com/lushly-dev/afd/issues/5015) and [#5337](https://github.com/lushly-dev/afd/issues/5337).
  - `specimen-afd` ([#5310](https://github.com/lushly-dev/afd/issues/5310)) — [#5218](https://github.com/lushly-dev/afd/issues/5218) only.
  - `violet-npm` ([#5316](https://github.com/lushly-dev/afd/issues/5316)) — [#5324](https://github.com/lushly-dev/afd/issues/5324) and [#5325](https://github.com/lushly-dev/afd/issues/5325).
  - `fast-element` ([#5317](https://github.com/lushly-dev/afd/issues/5317)) — [#5326](https://github.com/lushly-dev/afd/issues/5326).
  - Python (`afd-python-changes`, [#5318](https://github.com/lushly-dev/afd/issues/5318)) — [#5327](https://github.com/lushly-dev/afd/issues/5327), [#5328](https://github.com/lushly-dev/afd/issues/5328) and [#5329](https://github.com/lushly-dev/afd/issues/5329).
  - Rust (`afd-rust-changes`, [#5319](https://github.com/lushly-dev/afd/issues/5319)) — [#5330](https://github.com/lushly-dev/afd/issues/5330), [#5331](https://github.com/lushly-dev/afd/issues/5331), [#5332](https://github.com/lushly-dev/afd/issues/5332),
    [#5333](https://github.com/lushly-dev/afd/issues/5333), [#5334](https://github.com/lushly-dev/afd/issues/5334) and [#5335](https://github.com/lushly-dev/afd/issues/5335).
  - C++ (`afd-cpp-changes`, [#5320](https://github.com/lushly-dev/afd/issues/5320)) — [#5336](https://github.com/lushly-dev/afd/issues/5336).
- **Consumer checks.** Follow the [migration requirements](../../complete/major-windows/STATUS.md#migration-evidence-for-each-issue)
  for consumer evidence, one guide per unit and the FAST provenance and upstream sync checks.
  Before either [#5337](https://github.com/lushly-dev/afd/issues/5337) or [#5329](https://github.com/lushly-dev/afd/issues/5329) merges, migrate and verify every internal legacy MCP caller
  on Streamable HTTP. Keep stdio and Streamable HTTP event streams. Rust has no legacy SSE server to remove.
- **Merge and release holds.** The CEO's global freeze decision is pending. All breaking
  implementation merges remain held, including the Python, Rust and C++ 0.x breaks.
  Those use `minor` track fragments with **Breaking changes** entries. Apply npm preview
  rules separately. All [major windows](../../../operations/platform-releases.md#major-windows)
  remain closed without a gap waiver. Dispatch still holds breaking issues and
  `pnpm check:tracks` rejects closed-window `major` fragments.
  Do not enqueue, enable auto-merge or merge any breaking implementation PR until the
  CEO's decision permits it, [#5308](https://github.com/lushly-dev/afd/issues/5308) enforces the exact issue, unit and fragment checks,
  and both normal publications and updated consumer pins are verified. Verify one
  `afd-npm` 3.x release and one non-major Violet Elements preview after [#5224](https://github.com/lushly-dev/afd/issues/5224) and [#5311](https://github.com/lushly-dev/afd/issues/5311)
  land, both excluding the breaks. Normal reviews and checks still apply.
  No version changes, version or release PRs, tags, release workflows or publishing are
  authorized, including automated and prerelease paths. Each major needs separate owner approval.
- **The fixtures can be applied only in the package's tests.** The `controls` fixture adapter
  is in `packages/view-state/src/controls/scenarios.test.ts`, so the CLI's `scenario run` has
  no adapter for them.
- **What the walks and measure left open:** async framework render settling after `view-state-set`
  inside `afd-batch` (observed in [measure.md](measure.md)), and the remaining open points in the
  proposal's section 9 (journal redaction, `pattern`, repeated rows).

## How it was checked

### The proposal, 2026-11-24, on a branch from `main` at `8347a597`

- **Claims about the repository** in the proposal's section 2 that carry no mark were read
  first-hand from the files they cite. The lines marked *surveyed* were read by three reader
  agents the same day, each citing its lines; a sample was checked first-hand.
- **The scenario checks,** as [jobs first](../../../../.claude/skills/afd/references/jobs-first.md)
  describes, after `pnpm -F "@lushly-dev/afd-cli..." build`, on the scenarios as merged:
  - `node packages/cli/dist/bin.js scenario validate` on the scenarios folder: "All 14
    scenario(s) are valid!"
  - the dry run with `checkFixtures`: no error in 14 files and 65 steps;
  - coverage: commands 4 of 4 tested, errors 4 of 4 tested, `not drafted: []`.
- **The walks:** one fresh reader on Claude Opus 5.5 at `high`, given the owner's words before
  the proposal, then the proposal, the scenario files and the host's own files. It walked
  three times, and the proposal's section 6 says what each walk found, what was taken and what
  was declined. The third walk found every `rev` in the fourteen files to be the control's own
  at its step and every job's sentence the same in the table and its file; its five findings
  were rules to state, which added no job and no command, so no fourth walk followed.
- **Links:** a throwaway script resolved every relative link and anchor in the proposal and
  this file, and found none broken.
- **Independent review:** two fresh read-only reviewers on one brief, Claude Opus 5.5 at
  `high` and Gemini 4 Neon at `high`, given both exchanges with the owner. Both said revise,
  with nine blockers between them, all fixed:
  - two places gave the owner the session's own choices: commands of its own under "Decided",
    and "no presses" as following from his decision;
  - the rule for secrets was stated three ways;
  - #2275 was named as this proposal's issue while its scope excluded the work, so the
    proposal was posted there as its approach;
  - job 5 was outside the first slice though a first-slice scenario names its command, and no
    phase's exit ran its scenario;
  - the error table had no row for `control-choices` on a control with no choices;
  - "never named in a refusal" contradicted a scenario that echoes the id sent;
  - the proposal said a secret never reaches the journal, which holds only while failures are
    not recorded;
  - the surveyed table called `violet-select` and others broken that follow the rules.

  Both found every unmarked claim about the repository to hold. *Improvements taken:* the
  session's reading of the owner's reply marked as the session's; the reply quoted to its
  last character; "No AFD package acts on `undoCommand`"; what the guard proves; exits for
  every scenario, the notice's actor and the view-state binder; a write put back that a
  listener has already heard; a restore's notice. *Declined:* renaming `control-choices`,
  which section 9 leaves to the specification. A focused pass by the first reviewer approved
  the fixes, and a second focused pass approved three corrections of wording it noted.

### The approval and phase A's specification, 2026-11-24, on a branch from `main` at `bd374912`

- **The owner's approval** is quoted whole in the proposal's section 10.
- **The specification against the scenarios:** each message, suggestion and reason a scenario
  asserts was read against the words the specification gives for it, and the order of checks
  against each step that depends on it (a secret before a `rev`, a state before a `rev`, a
  `rev` before a value).
- **The scenario checks** were run again after the move to `active/`: 14 of 14 valid, 65
  steps, commands 4 of 4, errors 4 of 4.
- **Links:** the same script, over the proposal, the specification, this file and the two
  Agent-First Design files that link here, found none broken.
- **Independent review:** two fresh read-only reviewers on one brief, Claude Opus 5.5 at
  `high` and Gemini 4 Neon at `high`, given the six recommendations the owner was shown and
  his reply. Both said revise: eight blockers from the first and seven from the second, three
  of the second's overlapping the first's, all fixed.
  - **In the specification:** `fix-input` recoveries with nothing to fix, which every reader
    drops; a secret, and a control changed before the call, appearing in `affected`; the
    `stop` the proposal gives `control-choices` when its caller cannot set; the registry's
    notice built a phase early; an id sent twice checked before a secret; "no new dependency"
    against a type and a test the package cannot reach; a restore's order of checks; values
    left undefined (an empty string against a format, the four formats, a number with one
    bound, a list of choices); a handler that throws on `read`, and on writing back; and an
    exit list that left `maxLength`, `offset`, the budget and duplicate ids untested.
  - **In the proposal:** section 10 marked as decided some wording longer than the owner was
    shown. It now quotes what he was shown and calls the rest this document's.

  Both traced all 65 steps of the fourteen scenarios against the specification's words and
  found each to hold, before and after the rewrite. A focused pass by the first reviewer
  found the fifteen fixed and one new blocker, a rule for a group on an empty screen that
  section 9 did not name; a second focused pass approved that fix, a write-back when a
  `read` throws, and deciding again which entries are unchanged.

### Phase A's build, 2026-11-24, on a branch from `main` at `4e29e82b`

- **The package's tests:** `pnpm -F @lushly-dev/afd-view-state test` passes 10 files and 282
  tests. The fourteen scenarios are among them, run through the commands on a direct registry
  with a fixture adapter written in the test.
- **The exit list:** each line of the specification's section 10 has a test.
  `integrity.test.ts` holds the ones the review added.
- **Red before green:** sixteen of the first nineteen tests the review added were run against
  the build as first written and failed there, as the reviewer found too; the other three
  assert what it already did. Of the four tests added for the focused pass's blocker, the two
  that show the refusal failed against the code before that fix; the other two hold behaviour
  it kept.
- **The gates:** `pnpm verify` on the `.nvmrc` Node passes all 62 steps it plans for this
  change, at `f645e5d3`: the TypeScript check over 22 packages; Loam's unit, browser (Chromium,
  Firefox and WebKit), walk, mounted and hosted suites; the hosted fixtures; alfred; the two
  Loam plugins; the desktop's cargo checks; and the todo example's conformance and interop
  suites. What it leaves to CI is what it lists as remote only.
- **Independent review:** two fresh read-only reviewers on one brief, Claude Opus 5.5 at
  `high` and Gemini 4 Neon at `high`. Each ran the built package to prove what it found. Both
  said revise: three blockers from the first and five from the second, two of them shared, all
  fixed.
  - A list in a result, a choice from `control-choices`, or a list given to a handler, was
    the registry's own. A caller that changed `previous` chose what a restore wrote, and one
    that changed `value` hid a person's next change.
  - One counter issued a `rev` to every control, a secret among them, so the gap between two
    revs told how often a secret changed. A secret now has none.
  - A call that wrote and was written back left the registry holding what it read in the
    middle. The same revs were then refused, an earlier fill could not be restored, and a
    restore that failed could not be sent again.
  - An entry checked again was checked as already resolved, not as sent, so a label could
    pick the wrong one of the choices an earlier write brought.
  - A control a write of the same call made a secret came back with its value and `rev`.
  - A control a write of the same call unregistered, or registered again, was reported with
    what it held before.

  *Improvements taken:* a `read` that returns what is not a state is `INTERNAL_ERROR`; a write
  that changed its control and then threw is put back; a choice control with no choices says
  so; a handler is told to put no value in an error; `ControlScreen` is named in the
  specification; the budget test now shows a page holds all that fits; the budget's encoder
  is made once; a test's comment is back on its constant; and the `control-choices` refusal
  for an unknown id checks its recovery as the other refusals do. No improvement was left
  out. The specification gained a rule for each of the first five.
- **The focused pass** by the first reviewer found the eight fixed and one more, older than
  the fixes and allowed by the specification as it stood: an entry whose value an earlier
  entry of the same call had changed was written with no check of its `rev`, so it could
  replace what a person typed without the caller having read it. It is now refused as
  changed, with a rule in the specification's 5.3 and four tests.
- **A second focused pass** found that fixed and one more of the same kind, in the undo: a
  restore replayed a fill in the order it was written, and where the fill's second write had
  moved its first control, it wrote over what the person had typed there. A restore now takes
  each entry at its turn and puts a control back only if it still holds what the fill gave
  it, and `undoArgs` run backwards. Four expectations in the restore's tests changed with the
  order, and of its three new tests the two that show the fix failed against the code before
  it.
- **A third focused pass** found that fixed and a fault the fix itself brought: with nothing
  forgotten when a value changed, a person who changed a value and changed it back was undone.
  A fill is now forgotten when a command's first look at a control finds something other than
  what the last writing call left, and kept through what a writing call does itself. Of the
  two tests added, the one that shows the fix failed against the code before it, and the
  other holds an undo finished in a second call, which forgetting too readily would break.
- **A fourth focused pass approved,** having tried each fix against a fresh build and found
  no further fault. It asked for one more test, of two fills undone in turn, which was added
  and seen to fail with the line it guards removed.
- **A pass on the last improvements,** once the pull request was open, approved them and found
  the first one half done: a `read` that returned an object of the wrong shape was still taken
  as a state, and a `secret` flag set to something other than true was read as false, so the
  value was listed. The registry now checks each field's type, with a rule in the
  specification's section 3. Eleven of the twelve tests added for it failed against the code
  before it; the twelfth holds that a well-formed state is still read. It also asked for a
  test of a choice control with no choices, which was added and seen to fail with its line
  removed.
- **A pass on that check** found the code right and the specification's new words ahead of
  it: a read of no object has its own message, and a flag left `undefined` is absent, as a
  false one is. It also found a list with a gap taken as a list of text. The words now say
  what the code does, a gap is refused, and the two tests for it failed with `every` alone.

### Epic split and phase B scheduling, 2026-12-01, on a branch from `main` at `6366eaae`

- **GitHub state read-back:** `gh api graphql` confirmed epic `#3741` (`issueType: Epic`,
  `parent: null`, sub-issues `#2488`–`#2490` open), `#1385` (only `#3710` still open; `#2487`
  closed), `#2277`/`#3271`/`#3273` detached (`parent: null`), and `#2488` unassigned with
  `status:planned`, `execution:integrative` and `risk:medium`. `node scripts/issue-labels.mjs
  check 1385 3741 2488 2489 2490 2277 3271 3273 3710 --json` reported 0 violations, and `node
  scripts/issue-labels.mjs dispatch --json` listed `#2488`.
- **Doc checks and gates:** `pnpm verify` passed all 28 `check (ci.yml)` steps including
  `doc-lines` and `doc-links` (no packages affected, no path-filtered workflow triggered).

### Phase B's build, 2026-12-03, merged in #3946 (base `0fd9e50d`)

- **The package's unit tests:** `pnpm -F @lushly-dev/afd-view-state exec vitest run --coverage`
  passes 12 files and 331 tests (93.6% statements, 85.61% branches, 99.28% functions, 95.64%
  lines), covering `ControlRegistry.onChange`/`notify`, finite-number state validation, empty
  number inputs, `bindControl`, `bindControls`, `ControlContract`, `bindViewState`, and
  browser entry isolation (`entry.test.ts`). Emitted declarations were checked with `tsc` under
  both Node-only (`ES2024`) and DOM (`ES2024,DOM`) libs.
- **Browser tests in real Chromium:** `node --test packages/view-state/browser/binder.chromium.test.mjs`
  (wired into `scripts/run-hosted-local.mjs` and `hosted-fixtures.yml`) verifies all six phase B
  exit criteria in Chromium: native controls and a custom element reach the same listener for
  both a person and an agent; React 19 controlled inputs (text, number, textarea, select,
  checkbox, radio, and conditionally mounted inputs) follow `control-set` and `control-restore`;
  a person's typing and a silent script write each issue a new `rev`; `onChange` carries the
  caller's actor, `rev`, and `source` (`set`, `restore`, `control`) while never emitting for
  secrets (even after a show-password toggle); `bindViewState` reads, writes, replaces, and
  undoes both ways without feedback loops; and unbound controls (and disconnected elements until
  re-attached) are never listed.
- **Independent review:** two fresh read-only reviewers on one brief, Gemini 4 Neon (`high`) and
  Claude Opus 5.5 (`high`), found 5 distinct blockers (solo radio label fallback, latching
  secret status across show-password toggles, detached-container pruning and re-attach
  re-binding, `bindControls` initial-scan rollback, and stale unregistered element `notify`)
  plus 10 improvements and 2 test-coverage gaps; all fixed and all 13 code findings proved red
  against the reviewed snapshot via `node scripts/findings.mjs prove`.

### Phase C's specification, 2026-12-04, on a branch from `main` at `3c46db49`

- **The survey:** one reader agent read every component under
  `foundations/fast-af/packages/violet-elements/src/` and cited a line for each claim; the
  session checked a sample first-hand (checkbox `:274`, combobox `:848`, tabs `:426`, select
  `:808`, date-picker `:509`, Loam's palette `:70` and `:383`), each within a line of the cite.
  A script over `custom-elements.json` listed 47 candidate tags and three were added by hand;
  every one of the 50 is named in the specification's tables.
- **Independent review:** two fresh read-only reviewers on one brief, Claude Opus 5.5 at `high`
  and Gemini 4 Neon at `high`. Both said revise, with eight and nine blockers, most shared, all
  fixed: recording in the capture phase saw events a host stops; the survey missed eleven tags;
  `also` had no stated criterion; a date picker's two events contradicted the shared-event
  rule; the helpers' import was the Node-only root; several `control` entries per tag did not
  fit `bindControls`; the form-entry check fell on `view` properties; and listeners in Loam,
  the library and the todo examples were missed or misread. The improvements were taken; the
  findings record is in the pull request.
- **The owner's decisions:** before answering, the owner asked for industry practice. The
  platform, web.dev, Lit, Shoelace, Material Web, Fluent and React Aria agree that a value set
  from script announces nothing; for an overlay, the platform and the web-component libraries
  announce a script's open and close, and only React's controlled components do not. The
  recommendation on overlays was reversed to match, which also keeps the five overlay
  listeners in Loam and the library as they are. The owner took all five revised
  recommendations. Four focused passes by one reviewer (Claude Opus 5.5 at `high`) covered
  the changed rules. The first said revise with four blockers: light dismiss bypassed the
  person's path; confirm-dialog emits no `open-change`; teaching-tip's script close also
  emits `dismiss`; and `script()` kept no value from before its write. The next two found how
  C5 marks a script's change: on the property's callback it marked a person's too, a cause
  left by a call that changed nothing mislabelled the next change, dialog's browser-made close
  had no reason, and a confirm does not close. All were fixed, and the fourth pass approved
  with two wording fixes, applied after it.
- **The gates:** `pnpm verify --list` plans no package suite for the two documents.

### Phase C1's build, 2026-12-05, merged in #4288 (base `90cf30c7`)

- **The fixtures:** `foundations/specimen/src/state.test.ts` runs the contract over
  `fixtures/state/` in Chromium: seven passing elements (among them one that stops a child's
  event inside its shadow tree, an overlay that echoes a write a task later, a field whose
  commit `change` follows its edits and a control that submits under another name than its
  own) report no `component-state@1` code, and each of the seventeen failing elements reports
  only its own. Unit tests in `state-contract.test.ts` run
  the same rules on recorded windows, and `guides.test.ts` gives each load check a failing
  guide.
- **Seen to fail:** with each of the nine codes removed in turn, exactly that code's failing
  fixtures went red and every other test stayed green; with the guide's member check removed,
  its three tests went red. Each was restored and passed again.
- **`violet-elements`' `test:stories`:** green in the final `pnpm verify` on 2026-12-05: "443
  of 443 stories passed; fastbot-parity@1 and component-state@1: 0 errors, 47 warnings, over
  81 components and 83 story files". All 47 warnings are `MISSING_STATE_DECLARATION`, one for
  each tag on section 4.2's list, as no Violet guide declares `state` or `stateless` before
  C2. The bench shell measured 71,084 bytes against `main`'s 70,771 and the 71,500 budget,
  with `state` loaded lazily beside `expectations`.
- **Readings this step took, where the specification leaves it open** (the session's, not the
  owner's):
  - A tag on the list that declares neither `state` nor `stateless` is the contract's
    `MISSING_STATE_DECLARATION`, not also a guide load problem: section 3 lists it among the
    load checks, but a load problem is an error `contract.state` cannot hold at `"warning"`,
    and the 15 tags with no guide file have no file for a load check to read. The list is
    computed from the manifest by section 4.2's rule, not kept.
  - `component-state@1` runs only in a project with guide files, where a component can
    declare its state; `ContractRun.rules` lists it then.
  - A component's windows count from its own story file's plays, as `fastbot-parity@1`'s
    codes do, and each code is reported once per property, naming the first story by id.
  - A `state:` claim records whether it carried a check, as a `guide:` claim does, and only a
    checked one after a `script` window that changed the property counts.
  - The channel is `channels.evidence.state`, present when a run sends `observe` (contract and
    coverage runs). A `script` window reads form entries only for a declared `control` of a
    named, form-associated element in a form. It reads all of the form's entries, since an
    element may submit under other names than its own and a window changes only its element,
    with the page's own `FormData`, so the read is not counted as a play's form evidence.
    Coverage leaves `state:` claims to the contract, as it leaves `guide:` claims to
    `guides@1`. Settling stops after 5 s of
    continuous events.
  - `STATE_ANNOUNCED_TWICE` applies to a window whether or not it changed the property, as
    section 4.2 words it; the lifecycle `reason` check applies to the declared event.
  - `personMethods` are checked against the manifest's public, non-static `method` members,
    always as an error: a plugin can add properties and events, which defers those, but never
    methods.
  - A `state:` claim counts for the `script` window just before it on the same element: a
    `person` window between them takes it away.
  - The commit exception holds only for an entry whose event and `also` hold both `input` and
    `change`. An edit waits for its commit when its window changed the property and announced
    `input` without `change`; a `change` in a window, or a script's write that changes the
    property, ends the wait.
  - A tag whose manifest module has no path has no story file, and still owes its state: it
    is held to the rules with no plays, so it reports `MISSING_STATE_DECLARATION` or the
    missing evidence, with no file.

### Phase C2's build, 2026-12-05, merged in #4352 (base `75e107af`)

- **The changes:** checkbox and switch stop their inner input's composed `input` and emit their
  own with `{ checked }`; radio-group stops a radio's `change` at its slot, and
  segmented-control a segment's `select-request` and `disabled-change`, in place of listeners on
  the host; segmented-control's `change` carries `{ value }`; chat-composer stops its text
  area's `input` and `change` and announces `input` `{ value }` on each edit and when a submit
  clears it. Slider and range-slider announce `input` only when the value changes and `change`
  only to commit an announced edit, so a pointer's press where the value already is announces
  nothing, as a native range input. Radio-group takes a value a script writes as written, `""`
  included, and adopts an already checked radio only when its radios change. Text-field,
  text-area, time-picker and radio needed only their declarations. The `control` entries read
  `displayErrorText` and `effectiveDisabled`, so an authored error text shows only while invalid
  and a `<fieldset disabled>` counts. Specimen's guide check now refuses a `control` entry whose
  `*Property` or `label.property` the tag lacks, which phase B's binder would refuse at bind
  time. Range-slider and color-picker joined `form.participation`. Radio's `checked` and
  range-slider's `valueStart` and `valueEnd` are `view` entries: a lone radio inside a group
  would otherwise be bound as a second control.
- **The stories:** each of the eleven has a `State` story that changes every declared property
  in `person()`, assigns it in `script()` and claims what is shown. `pnpm test:stories` passes
  465 of 465 stories with no `component-state@1` error; the other 36 tags stay at
  `MISSING_STATE_DECLARATION` warnings for C3 to C6.
- **Red before green:** with the five changed components put back as on `main` and the new
  stories kept, the contract reported seven errors across checkbox and switch
  (`STATE_DETAIL_MISMATCH`), radio-group (`STATE_ANNOUNCED_TWICE`), segmented-control
  (`STATE_DETAIL_MISMATCH`) and chat-composer (`STATE_NOT_ANNOUNCED`, `STATE_ANNOUNCED_TWICE`,
  `STATE_ANNOUNCED_UNCHANGED`).
- **The unit specs** of the changed components pass: 13 files, 283 tests.
- **Listeners checked:** nothing outside the library listens for a segment's `select-request` or
  `disabled-change` on the control, or for the composer's `input` or `change`; Loam's copilot
  panel listens only for the composer's `submit` and `stop`.

### Phase C3's build, 2026-12-05, merged in #4573 (base `ddd5c328`)

- **The changes:** select, listbox and combobox take a slotted option's `request-select` at
  their slot and stop it there, in place of a listener on the host, so no option's event leaves
  the list. Choosing the option already chosen announces nothing in select, listbox and
  combobox. Combobox declares `selectedOptionValue` (decision 2) and its text, `value`: a
  script's assignment of the choice shows that option's label, or clears the text, quietly; a
  change of the choice announces `input` and `change` with one detail naming both, `{ value,
  selectedOptionValue }` (`label` too when an option is chosen), where `change` alone carried
  `selectedValue` (#5616 put `selectedValue` back beside it, deprecated, until Violet 1.0); a
  keystroke that keeps the choice announces only `{ value }` on `input`, and
  a commit of it `change`; a person's close that puts back the chosen label or clears unmatched
  text announces the text the same way; and a commit that changes nothing is quiet.
  File-upload's `remove` carries `{ file, index }`, so `files` is announced once, and
  `clearFiles()` with no file announces nothing. The calendar's range detail gives an empty end
  as `""`, re-picking the chosen day announces nothing, and a new `pick` event, not composed,
  reports every pick so date-picker still closes on the chosen day, while a new day still closes
  it before `input` and `change`, as before. Date-range-picker stops the calendar's `input` at
  its template and announces `{ start, end }` with `""` for an empty date. Color-picker needed
  only its declaration.
- **The declarations:** select, listbox, combobox, color-picker and date-picker are `control`
  entries; color-picker and date-picker use `input` with `change` under `also`, as text-field
  does, since a person edits them and commits. Combobox's `selectedOptionValue` uses `change`
  with `input` under `also`, and its `value` is a `view` entry using `input` with `change` under
  `also`, so a keystroke's `{ value }` is the text's announcement and not the choice's (section
  4.4). File-upload's `files`, the calendar's `value`, `start` and `end` and date-range-picker's
  `start` and `end` are `view` entries (section 3). The choices are read from `violet-option`
  with `labelText`, so an option's description is not its label.
- **Review:** the first review found that declaring `selectedOptionValue` alone made every
  keystroke an announcement of an unchanged choice; declaring the text as a second entry, with
  details naming only what changed, resolves it without an exception to rule 2. The second
  review found that file-upload's `setFiles()` announced the same files again (a duplicate
  dropped in multiple mode), that options arriving late left combobox's last commit stale, and
  that Umbel's facts fixture quoted combobox's old `change` text; each is fixed, the first two
  with a test that fails without the fix. A third, focused pass found that Tab or a press outside
  with unmatched text emitted `change` twice (the input still held the old text when the native
  `change` fired); `hide(true)` now writes the input at once, with Tab and outside-press tests.
  Resumed on shadow-1 on 2026-12-07: combobox's guide usage text and changeset bullet now say
  the details name what changed (re-choosing with altered text and an empty-valued option give
  `{ value }`), the pack is rebuilt, and the three passes are recorded with
  `scripts/findings.mjs`, each added check shown failing on the reviewed tree.
  A fourth, focused pass on those fixes approved them; it found the guide's list of closes
  missing Alt+ArrowUp and focus loss (reworded), and two edge paths, a focus moved by script
  while the list is open and a `slotchange` refreshing the last commit, filed as #4576.
- **The stories:** each of the eight has a `State` story (the calendar a second, `StateRange`)
  that changes every declared property in `person()` (combobox's typing with and without a
  choice, and Escape, included), assigns it in `script()` and claims what is shown. `pnpm
  test:stories` passes 474 of 474 stories with no `component-state@1` error; 28 tags stay at
  `MISSING_STATE_DECLARATION` warnings for C4 to C6.
- **Red before green:** with the seven changed components put back as on `main` and the new
  stories kept, the contract reported 15 errors across all seven (`STATE_ANNOUNCED_UNCHANGED`,
  `STATE_ANNOUNCED_TWICE`, `STATE_DETAIL_MISMATCH`, `STATE_NOT_ANNOUNCED`,
  `MISSING_SCRIPT_EVIDENCE`), and the new unit tests failed.

### Phase C4's build, 2026-12-07, merged in #4727 (base `c808fd03`)

- **The changes:** tabs, pagination, carousel, reasoning-block and tool-result-card announce
  from the person's path, not the property's change callback, so a script's write is quiet:
  tabs' `change` carries `{ activeid }` and no longer fires at startup; pagination's `change`
  carries `{ page }` and `page-change` is gone; carousel's `change` carries `{ activeIndex }`,
  `slide-change` is gone, and the positions a smooth scroll of its own passes are no longer
  taken as a person's scroll (it tracks the slide it scrolls to until `scrollend`, with a
  150 ms pause in its place where `scrollend` is missing), and a person's own scroll is
  announced once, where it ends, not for each slide it passes; reasoning-block and
  tool-result-card gain `change` `{ expanded }` on a person's press, through a new
  `handleToggleClick()`, while `toggleExpanded()` stays a script's write. Accordion-item
  toggles itself and announces `change` `{ expanded }`; a single-mode accordion hears that
  `change` at its slot and collapses the others, each announcing its own, in place of
  `toggle-request` and the accordion's own `change` (#5615 brought back the accordion's
  `handleToggleRequest(event)`, deprecated, and gave the item's `change` a deprecated `item`). The tree takes its items'
  `select-request` and `toggle-request` at its slot and stops them there, announces `change`
  only when `value` changes, and gains `activate` (`{ itemValue, itemId }`, not composed) for
  every pick; Loam's tree (`sections/tree.ts`) moved its listener to `activate` and still
  stops the tree's `change`. Accordion, option, option-group, segment and tree-item declare
  `stateless`; pagination and carousel gained guide files.
- **Readings this step took** (the session's, not the owner's): pagination's `goToPage()`,
  `goPrevious()` and `goNext()` and carousel's `goTo()`, `next()` and `previous()` are
  `personMethods`, as the buttons call them; `activate`'s detail names `itemValue`, not
  `value`, so it does not announce the tree's `value`; every declaration is a `view` entry,
  as none is a value a form holds.
- **Left as it is:** the tree's `expanded-change` detail holds `value` (the item's), which
  section 2 reads as announcing the tree's `value`, so a play that expands a branch inside a
  `person` window would report `STATE_ANNOUNCED_UNCHANGED`. The tree's expansion is out of
  phase C (decision 3) and Loam reads that key (`sections/tree.ts:306`), so the `State` story
  expands nothing; renaming the key belongs with the expansion follow-up C6 files.
- **The stories:** each of the seven has a `State` story that changes the declared property in
  `person()` (a press, a key, a re-press that changes nothing, and for the carousel a scroll of
  its own), assigns it in `script()` and claims what is shown; accordion-item has a second,
  `StateInSingleAccordion`, where a press on another item collapses the one recorded. `pnpm
  test:stories` passes 482 of 482 stories with no `component-state@1` error; 17 warnings stay
  for C5 and C6.
- **The unit specs** of the nine changed components pass (119 tests), with new tests for each
  announcement and each quiet write.

### Phase C5's build, 2026-12-07, merged in #4811

- **The changes:** each of the seven keeps one pending cause for its next `open-change`: a
  person's reason, a script's (none), or nothing pending. A person's path sets its reason just
  before the call that changes `open`; `openChanged`, `show()`, `hide()` and `toggle()` set a
  script's only when nothing is pending; the cause is cleared when the event is emitted or the
  call changes nothing. A close the browser makes with nothing pending gets a fallback:
  `"light-dismiss"` in popover's, menu's and teaching-tip's `toggle` handler, `"keyboard"` in
  dialog's `close` handler. Dialog's `cancel` handler tells Escape, seen by a keydown listener
  on the document while the dialog is open, from a press outside (`"overlay"`), for
  `request-close`'s `source` and the `reason`; a close request without Escape counts as the
  keyboard's unless the dialog takes a press outside (`closedby="any"`). Dialog now announces
  a close it makes when it calls `close()`, while `open` reads false, not at the `close` event
  a task later, which a reopening in the same task would come before, and a dialog moved in
  the page while open still tells Escape from a press outside. Popover, menu and
  teaching-tip announce nothing for a `toggle` whose old and new states are the same, but set
  `open` to match it, as a script's open and close in one task leave it. Confirm-dialog gains
  its own `open-change`, echoing a script's write and announcing a person's cancel with
  `"cancel"` or its inner dialog's reason, after `cancel`.
  Teaching-tip emits `dismiss` only after a change with a reason, from its close button
  (`handleCloseClick()`) or the browser. Toast and snackbar pass `dismiss(reason)`'s reason to
  `open-change`. Teaching-tip and snackbar gained guide files.
- **Readings this step took** (the session's, not the owner's): `requestClose()` (dialog)
  and `dismiss()` (toast, snackbar) are `personMethods`, as the close buttons and timers call
  them; popover's and menu's `toggle()` stays a script's, as the specification's section 6
  says; confirm-dialog's `reasons` are `"cancel"`, `"keyboard"`, `"overlay"` and
  `"close-button"`, its inner dialog's included, though the inner dialog has no close button.
- **Loam and the popover layer:** Loam's palette (`elements/palette.ts:70`), project switcher
  (`rail/switcher.ts:64`) and new-document menu (`new/new-menu.ts:256`), and
  `violet-popover-layer`, read only `detail.open` and still get every open and close, so none
  moved.
  The menu's cause adds 507 bytes to the chrome's `new` chunk (17,261 to 17,768), over its
  17,610 ceiling; the owner raised it to 17,950 (Loam's D235, phase 7 specification 14.22).
- **The stories:** each of the seven has a `State` story that opens it in `script()` and
  closes it in `person()` by each reason a play can reach (light dismiss by Escape), and closes
  it once more in `script()`. `pnpm test:stories` passes 489 of 489 stories with no
  `component-state@1` error.
- **The unit specs** of the seven pass (122 tests), with new tests for each reason but
  menu's Tab and light dismiss, each echo, confirm-dialog's, popover's and dialog's writes
  that change nothing, and one file per review finding fixed.
- **Left as it is:** a pointer press on the trigger of an open popover is a light dismiss
  that the click then reopens, so the press does not close it; this predates C5 and is
  [#4623](https://github.com/lushly-dev/afd/issues/4623). The `State` story closes it by trigger with Enter.

### Phase C6's build, 2026-12-12, merged in #5001

- **Follow-up issues filed under epic #3741:** [#4977](https://github.com/lushly-dev/afd/issues/4977)
  (composite widgets `violet-data-grid`, its six cell editors, `violet-gantt`, `violet-file-explorer`,
  and `violet-tree` expansion including renaming `expanded-change`'s `value` key),
  [#4978](https://github.com/lushly-dev/afd/issues/4978) (fields' popup `open` lifecycle entries),
  [#4979](https://github.com/lushly-dev/afd/issues/4979) (rename overlays' `open-change` to native
  `toggle`), and [#4980](https://github.com/lushly-dev/afd/issues/4980) (move `violet-combobox`'s
  `value` toward the submitted value).
- **Remaining `stateless` declarations and guides:** added `stateless` to `violet-tooltip` and
  `violet-progress`, linked `#4977` in `violet-tree-item`, and added guide files with `stateless`
  for `violet-color-swatch`, `violet-data-grid`, its six cell editors, `violet-gantt` and
  `violet-file-explorer`.
- **`state-contracts.json` and drift check:** `foundations/fast-af/packages/violet-elements/scripts/state-contracts.mjs`
  writes `state-contracts.json` (`version: 1`, `library: "violet-elements"`, 33 components sorted by
  tag) via `pnpm state-contracts:build`; `build` and `scripts/run-stories.mjs` run `--check` so
  root `pnpm test:stories` and `specimen.yml` fail on a hand-edited file without overwriting it.
  Listed in `files`, exported as `./state-contracts.json`, and checked in
  `scripts/verify-package-exports.mjs`, `scripts/codemods/split-define.mjs`, and
  `tests/consumers/fast-af/verify-artifacts.mjs` (with FAST-AF provenance recorded). Hand-editing
  `violet-text-field`'s `event` in `state-contracts.json` failed both root `pnpm test:stories` and
  `node scripts/state-contracts.mjs --check` with exit 1 without mutating the file; restoring it
  passed, and `node --test scripts/state-contracts.test.mjs` passed 5/5.
- **Enforcement and rebuilt artifacts:** set `contract.state.default` to `"error"` in
  `specimen.config.json`, verified `custom-elements.json` unchanged, rebuilt the committed pack
  (`pack:build`) and `site/js/vendor/fast-af.js` (`scripts/build-site-fast-af.mjs`). `pnpm
  test:stories` passed 489 of 489 stories with `fastbot-parity@1 and component-state@1: 0 errors,
  0 warnings, over 83 components and 85 story files`, and `pack-check` matched all 83 records.
- **Chromium `bindControl` check:** `packages/examples/todo/frontends/fast-af/test/state-contracts.test.ts`
  (harness in `packages/examples/todo/frontends/shared/test/state-contracts-suite.ts` and
  `state-contracts-harness.ts`) reads `@lushly-dev/violet-elements/state-contracts.json`, mounts
  every `binds: "control"` component (14 of 14), binds each with `bindControl` on a `ControlRegistry`,
  writes a value of its `kind` through `control-set`, checks read-back via `control-list` and
  event delivery, and restores via `control-restore`; passes in Chromium with zero page or console
  errors.

### Phase D's build and measure, 2026-12-13, on `t3/phase-d-tag-binding-measure`

- **Tag-based contract binding (`@lushly-dev/afd-view-state/controls`):** added
  `parseControlContracts`, `isStateContractsDocument`, `StateContractsDocument`,
  `BindControlsOptions.stateContracts`, `ControlContract.also`, `ControlContract.multipleProperty`
  (defaulting to `selectedValues` for `multiple` choice custom elements), custom-element
  `type="password"` secret latching, and custom-element `type` format inference (`email`/`date`/`time`/`color`).
  Verified with 13 unit test files (339 tests), browser bundle isolation (`entry.test.ts`),
  Node-only `.d.ts` compilation (`ES2024` without DOM lib), `api-report.mjs --check`, and Chromium
  `state-contracts.test.ts` binding all 14 Violet `control` tags plus `<violet-listbox multiple>`,
  `<violet-text-field type="password">` and `<violet-text-field type="email">` in one
  `bindControls(..., { stateContracts })` call.
- **Application (Todo Copilot):** bound `<todo-app>`'s add-todo form by tag from
  `@lushly-dev/violet-elements/state-contracts.json` in `@afd/example-todo-ui/controls`, wired
  page-hosted `control-*` commands into `todo-directclient` (excluded from `look` mode for job 17),
  highlighted agent-filled controls via `onChange` (`data-agent-filled`, `aria-describedby`, and
  mounted `role="status"` live region, job 15), and added multi-call person take-back
  (`control-restore` as `human`, job 11). Verified in unit tests (`controls.test.ts`) and Chromium
  across FAST-AF, React 19, and `todo-directclient` browser suites (19/19 copilot + page tests,
  14/14 FAST-AF, 10/10 React).
- **Live model measure ([measure.md](measure.md), [measure-results.json](measure-results.json)):**
  ran Claude Sonnet sequentially with rotated arm order (3 runs per arm across all three arms on
  both tasks) on the Project Settings screen (`violet-elements`) in headless Chromium via
  `packages/examples/todo/frontends/shared/benchmark/run-measure.mjs`. On UI SDK's Project Settings
  task: `afd-controls` 12 calls / 14.0k chars / 23 s / 138.1k tokens / $0.091 (3/3),
  `afd-workaround` 5 calls / 6.2k chars / 12 s / 48.9k tokens / $0.048 (3/3), `browser` 17 calls /
  50.3k chars / 31 s / 284.4k tokens / $0.150 (3/3). On the guardrails task (concurrent person
  edit, `type="password"` secret without `autocomplete`, invalid choice, draft-only):
  `afd-controls` 0 wrong fills (3/3); `afd-workaround` (with hand-coded enum and manual secret
  omission) 0 wrong fills via prompt-driven TOCTOU polling (3/3); `browser` 3 wrong fills across
  3 runs (1 median, 0/3: Playwright `ariaSnapshot` exposed the password secret in plaintext).

## Follow-ups not yet issues

| Date | Raised by | Follow-up | Status |
| --- | --- | --- | --- |
| 2026-11-24 | The survey for this proposal | `violet-elements`' `attribute-taxonomy.jsonc` lists `violet-date-range-picker` under `name.usedBy`, and the component has no `name` attribute. Checked first-hand | Fixed in #508's taxonomy check, which removes the entry and fails any such drift in `fast-af.yml` |
| 2026-11-24 | This proposal | Whether a journal should skip `control-*` commands, whose input is a person's draft, as two recorders skip `auth-*` | Open; the proposal's section 9 |
| 2026-11-24 | This proposal | The measure in the proposal's section 7: one form filled by a model through these commands, through a workaround and through UI SDK's public benchmark task | Done 2026-12-13 in [#2490](https://github.com/lushly-dev/afd/issues/2490); results in [measure.md](measure.md) |
| 2026-11-24 | Phase A's review | A read of `NaN` or an infinity, as a value or a limit, is taken as a number and listed as `null`, which the output schema does not allow. Decide it with phase B's binder, which reads an empty number input | Settled in phase B ([#2488](https://github.com/lushly-dev/afd/issues/2488)): `normalizeState` refuses non-finite numbers (`INTERNAL_ERROR`) and empty native number inputs read as `""` (restorable to `""`) |
| 2026-12-13 | Phase D's review | `<violet-select>` ignores host `aria-describedby` (unlike `<violet-text-field>`), so only the title text field carries the per-field "Filled by Copilot" description; the mounted `role="status"` live region still announces the fill | Filed as [#5084](https://github.com/lushly-dev/afd/issues/5084) under Controls |

## Session log

| Date | Session | What changed |
| --- | --- | --- |
| 2026-11-24 | The proposal | After the comparison with UI SDK, the owner said AFD should have a designed path for an agent to change the controls on a screen, in place of a command that sets values and code in the interface that applies them. Three surveys read how view state is used, how `violet-elements`' components hold state and how Specimen checks a component. The jobs were written as scenarios, and a reader walked them three times. The walks replaced an optional guard with a `rev` on each control, made the undo a command of its own that carries no values, and added three jobs. Nothing was built |
| 2026-11-24 | The approval and phase A's specification | The owner agreed with all six recommendations and said to proceed with phase A. The proposal moved to `active/`. Its phases were filed as #2487 to #2490 under the epic (then #1385), the later three deferred on the one before, and #2275 was closed as replaced. Phase A's specification pins each command's input, result, checks in order and the words of every refusal, and settles what the proposal left to it: one screen for a registry, a fifth code for a handler that throws, and the five reasons a restore skips. Nothing was built |
| 2026-11-24 | Phase A | Built `ControlRegistry` and the four `control-*` commands to the specification, in two new entries of `@lushly-dev/afd-view-state`, with no DOM. The scenarios moved to `packages/view-state/scenarios/controls/`, and all fourteen pass in the package's tests through a fixture adapter written there; unit tests cover each line of the specification's exit list. The binder is still phase B's |
| 2026-12-01 | Epic split and phase B scheduling | By owner decision, split Controls phases B–D ([#2488](https://github.com/lushly-dev/afd/issues/2488)–[#2490](https://github.com/lushly-dev/afd/issues/2490)) out of [#1385](https://github.com/lushly-dev/afd/issues/1385) into dedicated Controls epic [#3741](https://github.com/lushly-dev/afd/issues/3741), detached [#2277](https://github.com/lushly-dev/afd/issues/2277), [#3271](https://github.com/lushly-dev/afd/issues/3271) and [#3273](https://github.com/lushly-dev/afd/issues/3273) as standalone issues, and moved phase B ([#2488](https://github.com/lushly-dev/afd/issues/2488)) to `status:planned` (`execution:integrative`, `risk:medium`) in the factory queue; verified via `gh api graphql`, `issue-labels.mjs check`/`dispatch`, and `pnpm verify` |
| 2026-12-03 | Phase B (#3946) | Built the shared element-binding core (`element-binding.ts`), `bindViewState` + `ViewStateRegistry.notify`, `ControlRegistry.onChange`/`notify`, finite-number state validation, and `bindControl`/`bindControls` for native controls and contracted custom elements in `@lushly-dev/afd-view-state`, with unit tests and real Chromium browser tests (including React 19 controlled inputs) wired into `scripts/run-hosted-local.mjs`; merged in #3946 |
| 2026-12-04 | Phase C's specification | Lifted #2489's deferral and claimed it. Surveyed the 50 candidate tags, and wrote [state-contract.spec.md](state-contract.spec.md): the rules exactly, a `state` declaration per property in the guide file shaped as phase B's `ControlContract`, nine Specimen codes under `component-state@1` with two play helpers, the shipped `state-contracts.json`, and six steps. Two reviewers' findings fixed. The owner decided the five questions after an industry comparison, reversing the overlay rule to announce every open and close with a `reason` on a person's change; four more review passes on the changed rules. Filed C1 to C6 as #4222 to #4227. Nothing was built |
| 2026-12-05 | Phase C1 (#4222) | Built Specimen's part of the state contract: the guide fields and their checks, `person()` and `script()`, the `state` channel and the nine codes at `"warning"`, with a fixture per code seen to fail before its code held. No `violet-elements` component changed |
| 2026-12-05 | C1's review gaps (#4333) | Closed the six gaps review of C1 found, each with a test seen to fail without it: every tag's events watched (fixture `s-leaks-child`), sibling properties read in a `person` window (fixture `s-range`), the `input`/`change` pair's detail compared whole, the state rules gated on the `guides` key, an unknown tag in `contract.state.error` refused, and the recorder installed in `resolve` before a story loads (fixture `s-form-patched`). Review (Astra high, Opus high) added that an event another entry declares is that entry's announcement, a sibling's commit ends its pending edits, an inherited name is no tag, and C3 moves the option's `request-select` stops off the host |
| 2026-12-05 | Phase C2 (#4223) | Claimed C2 once C1 merged. Declared the state of the eleven fields and toggles, fixed the five that broke a rule (checkbox, switch, radio-group, segmented-control, chat-composer), gave each a `State` story and held all eleven at `"error"` |
| 2026-12-05 | Phase C3 (#4224) | Claimed C3 once C2 merged. Declared the state of the eight choices and dates, fixed the seven that broke a rule (select, listbox, combobox, file-upload, calendar, date-picker, date-range-picker), gave each a `State` story and held all eight at `"error"` |
| 2026-12-06 | State check gaps (#4328), merged in #4478 | Settled state members a plugin deferred in the contract run, against the schema a story of the tag reports in the page (the manifest's when none does), with what is still missing a `GUIDE_UNKNOWN_MEMBER` error; left protected fields out of the state checks and `MISSING_STATE_DECLARATION`. Each case seen to fail before the fix. No `violet-elements` component changed |
| 2026-12-07 | Phase C4 (#4225) | Claimed C4 and C5 together. Declared the state of the seven navigation and disclosure components, fixed each to announce only a person's change with the property in its detail, moved Loam's tree to the new `activate`, gave each a `State` story and held all seven at `"error"` |
| 2026-12-07 | Phase C5 (#4226) | Declared the seven overlays' `open` as lifecycle entries, gave each a pending cause so every open and close is announced once with a `reason` for a person's change and none for a script's, added confirm-dialog's `open-change`, gave each a `State` story and held all seven at `"error"` |
| 2026-12-12 | Phase C6 (#4227) | Cleared stale `blocked` on #4227, filed follow-up issues #4977–#4980 under #3741, added `stateless` guides for the remaining 12 tags, shipped `state-contracts.json` with drift and export checks, raised `contract.state.default` to `"error"`, rebuilt pack and `site/js/vendor/fast-af.js`, and added the Chromium `bindControl` test covering all 14 `control` entries |
| 2026-12-13 | Phase D (#2490) | Lifted deferral on #2490 and claimed it. Added `parseControlContracts` and `BindControlsOptions.stateContracts` (plus `also` events, `multiple` choice mode, and custom-element secret/format detection) in `@lushly-dev/afd-view-state/controls`, wired tag-based binding + agent-fill marks + person take-back (`control-restore`) into Todo Copilot (`@afd/example-todo-ui` + `todo-directclient`), and ran the live Claude Sonnet measure across `afd-controls`, `afd-workaround`, and `browser` on UI SDK's Project Settings task and a guardrails task ([measure.md](measure.md)) |
| 2026-12-14 | Field popup lifecycle (#4978) | Declared `open` as a `view` `lifecycle: true` state entry on `violet-select`, `violet-combobox`, `violet-color-picker`, `violet-date-picker` and `violet-date-range-picker`; made `violet-color-picker`'s `open` settable from script (with `TriggerPress` re-click close); echoed `open-change` without a `reason` for script writes and with a `reason` for person changes; extended `State` stories and unit specs; regenerated `custom-elements.json`, `state-contracts.json`, the committed pack, and Loam's generated allow-list and kit reference |
| 2026-12-21 | Measure rerun for afd.dev | Ran the measure's `browser` and `afd-workaround` arms again with Claude Sonnet 5.6 (10 runs a task) and Claude Haiku 5.5 (5 runs) for the site's home page, and added `modelIds` and `--replay` to `run-measure.mjs` ([measure.md](measure.md#rerun-for-afddev-2026-12-21)). No Controls code changed |
