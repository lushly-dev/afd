# Major windows: status

Epic: [#4141](https://github.com/lushly-dev/afd/issues/4141), complete. File new major-window work as a standalone issue that links this file.

Read this before the [proposal](./major-windows.proposal.md). The owner decides when to release a major version.
When a break requires a major, the checks below hold its `major` fragment until the unit's
window opens and reject a `minor` bump for that break.

| Field | Value |
| --- | --- |
| Approved | 2026-12-04, by the owner: the window file with a 56-day minimum gap, and the nine `afd-npm` packages stay on one version |
| Windows open | None. afd-npm's last major is 3.0.0 (2026-11-29), so its next window may open on 2027-01-24 without a waiver |
| Original implementation verified | 2026-12-05 |

## Build and merge exception

The [2026-12-16 CEO decision](https://github.com/lushly-dev/afd/issues/5307#issuecomment-7762168774)
relayed by Chief and the Factory Orchestrator supersedes earlier lists. It approves building
exactly 28 changes in eight units.
**All breaking implementation merges remain on hold pending the CEO's global freeze decision.**
This includes pre-1.0 minor breaks.

- `afd-npm` ([#4446](https://github.com/lushly-dev/afd/issues/4446)) — [#4265](https://github.com/lushly-dev/afd/issues/4265), [#5008](https://github.com/lushly-dev/afd/issues/5008), [#5011](https://github.com/lushly-dev/afd/issues/5011), [#5012](https://github.com/lushly-dev/afd/issues/5012),
  [#5013](https://github.com/lushly-dev/afd/issues/5013), [#5014](https://github.com/lushly-dev/afd/issues/5014), [#5015](https://github.com/lushly-dev/afd/issues/5015) and [#5337](https://github.com/lushly-dev/afd/issues/5337).
- Violet Elements ([#5130](https://github.com/lushly-dev/afd/issues/5130)) — [#4977](https://github.com/lushly-dev/afd/issues/4977), [#4979](https://github.com/lushly-dev/afd/issues/4979), [#4980](https://github.com/lushly-dev/afd/issues/4980),
  [#5312](https://github.com/lushly-dev/afd/issues/5312), [#5315](https://github.com/lushly-dev/afd/issues/5315) and [#2450](https://github.com/lushly-dev/afd/issues/2450).
- `specimen-afd` ([#5310](https://github.com/lushly-dev/afd/issues/5310)) — [#5218](https://github.com/lushly-dev/afd/issues/5218) only.
- `violet-npm` ([#5316](https://github.com/lushly-dev/afd/issues/5316)) — [#5324](https://github.com/lushly-dev/afd/issues/5324) and [#5325](https://github.com/lushly-dev/afd/issues/5325).
- `fast-element` ([#5317](https://github.com/lushly-dev/afd/issues/5317)) — [#5326](https://github.com/lushly-dev/afd/issues/5326).
- Python (`afd-python-changes`, [#5318](https://github.com/lushly-dev/afd/issues/5318)) — [#5327](https://github.com/lushly-dev/afd/issues/5327), [#5328](https://github.com/lushly-dev/afd/issues/5328) and [#5329](https://github.com/lushly-dev/afd/issues/5329).
- Rust (`afd-rust-changes`, [#5319](https://github.com/lushly-dev/afd/issues/5319)) — [#5330](https://github.com/lushly-dev/afd/issues/5330), [#5331](https://github.com/lushly-dev/afd/issues/5331), [#5332](https://github.com/lushly-dev/afd/issues/5332),
  [#5333](https://github.com/lushly-dev/afd/issues/5333), [#5334](https://github.com/lushly-dev/afd/issues/5334) and [#5335](https://github.com/lushly-dev/afd/issues/5335).
- C++ (`afd-cpp-changes`, [#5320](https://github.com/lushly-dev/afd/issues/5320)) — [#5336](https://github.com/lushly-dev/afd/issues/5336).

### What still blocks delivery

Every unlisted break remains held. All windows remain closed without a waiver of the 56-day
gap. Dispatch still holds breaking issues and `pnpm check:tracks` rejects closed-window
`major` fragments. The [policy prerequisite](https://github.com/lushly-dev/afd/issues/5308#issuecomment-7762169546)
requires an exact match on issue, unit and fragment, rejecting mixed or ambiguous plans.
Registering an epic opens no window. Normal reviews and checks still apply.
Window state does not establish a release freeze. A held fragment can block new version
preparation across units without stopping existing intents, tags, retries or publications.
Keep the [release protections](../../../operations/platform-releases.md#major-windows) independent.

Do not enqueue, enable auto-merge or merge any breaking implementation PR until the CEO's
decision permits it, [#5308](https://github.com/lushly-dev/afd/issues/5308) is enforced and all of the following have been verified.

1. One normal `afd-npm` 3.x release.
2. One non-major Violet Elements preview after [#5224](https://github.com/lushly-dev/afd/issues/5224) and the compatibility restoration
   in [#5311](https://github.com/lushly-dev/afd/issues/5311) land. Both publications must exclude the breaks.
3. Updated consumer pins for that preview.

Before removing aliases, prove the published preview shipped the restored swatch sizes
for [#5312](https://github.com/lushly-dev/afd/issues/5312), legacy sizes alongside density on all five controls for [#5315](https://github.com/lushly-dev/afd/issues/5315) and the
unprefixed CSS block for [#2450](https://github.com/lushly-dev/afd/issues/2450). See [Controls](../../active/controls/STATUS.md#what-is-not-done).
The prerequisites and supporting work in [#5311](https://github.com/lushly-dev/afd/issues/5311), [#5313](https://github.com/lushly-dev/afd/issues/5313), [#5314](https://github.com/lushly-dev/afd/issues/5314), [#5321](https://github.com/lushly-dev/afd/issues/5321) and [#5224](https://github.com/lushly-dev/afd/issues/5224) are outside
the exception.

### Migration evidence for each issue

- Verify the shipped version. Use the applicable npm bump rules for previews. Below 1.0,
  Python, Rust and C++ breaks require `minor` track fragments with a **Breaking changes**
  entry. They need no 1.0 window. Only a necessary major may require a window.
- In the fragment, name the affected users, packages, APIs and changed behavior. Give
  replacements, before-and-after code and the shipped deprecation version and date, or
  say none shipped. Supply a codemod or lint rule for mechanical changes or explain why
  neither fits.
- Check Lushly, Violet, Stronghold, Mechanic, Trillium, AFD examples and endpoints for
  uses and changed defaults. List hits in the PR, migrate local consumers and link external
  migration issues to the epic. Extend one guide per unit with each break, mitigation,
  tooling and upgrade order. The last PR checks completeness. Coordinate the earlier
  release notices and guide links in [#5314](https://github.com/lushly-dev/afd/issues/5314) with the release owner.
- Before either [#5337](https://github.com/lushly-dev/afd/issues/5337) or [#5329](https://github.com/lushly-dev/afd/issues/5329) merges, migrate **all** internal legacy MCP callers to
  Streamable HTTP and verify them. Include Umbel and the Violet service, record hits and
  absences, link migrations and guide clients through the upgrade before server removal.
  Keep stdio and Streamable HTTP event streams. Rust has no legacy SSE server to remove.
  [#5335](https://github.com/lushly-dev/afd/issues/5335) retires deprecated port types and re-exports.
- Limit [#5218](https://github.com/lushly-dev/afd/issues/5218) to the `createSpecimenCommands` readonly array return type and associated
  report and classification cleanup. Bench methods stay unchanged.
- For [#5326](https://github.com/lushly-dev/afd/issues/5326), record the base and reason for local divergence in
  [FAST-AF provenance](../../../../foundations/fast-af/provenance/provenance.json).
  Prove a clean [Microsoft upstream sync](../../../../foundations/fast-af/README.md)
  against the pinned source, preserving unrelated adaptations. Stop if either proof is missing.

No version changes, version or release PRs, tags, release workflows or publishing are
authorized, including automated and prerelease paths. Each major needs separate owner approval.

## Done

- **Hold** ([#4143](https://github.com/lushly-dev/afd/issues/4143)): `pnpm check:tracks` refuses a
  `major` fragment unless its unit's window in `scripts/release/major-windows.json` is open for
  the next major, refuses a window opened inside the gap without a waiver, and fails a spent
  window, or a unit whose version is past its `lastMajor` (or, with none written, the major of its
  inventory `initialVersion`, #4293) with no window for that major; both version steps apply the same rule before they write, and close a window whose
  major they release; the file, its rules and `scripts/release-track.mjs` are in the factory's
  `gate_paths`. Proven on the repository itself: a planted `major` fragment for
  `@lushly-dev/afd-auth` failed the check by name, a window opened five days after 3.0.0 failed
  with the day it may open, and both passed again once removed.

- **Detect, manifests** ([#4145](https://github.com/lushly-dev/afd/issues/4145), #4262):
  `scripts/release/manifest-breaks.mjs`, run by `pnpm check` and the pre-push hook, fails a
  published package's manifest break (a peer added, narrowed or moved from `dependencies`,
  `engines.node` raised, an export, entry field or `bin` command removed, `type` flipped) unless
  the change adds a breaking fragment for it or its fixed group.

- **Detect, TypeScript** ([#4146](https://github.com/lushly-dev/afd/issues/4146), #4264): a
  committed report of each `afd-npm` package's exported API in `docs/api/`; `pnpm check` fails a
  stale report and a change whose fragments, those it adds or renames, are smaller than the bump
  the report's diff needs.

- **Detect, Python** ([#4147](https://github.com/lushly-dev/afd/issues/4147), #4241): the
  `Python (API break check)` job in `python.yml` runs `griffe check` against the newest
  `python-v*` tag and fails a break that no pending `afd-python` fragment records under
  `### Breaking changes`, or, between the version step and the tag, the staged version's changelog
  section.

- **Decision, 0.x tracks** ([#4148](https://github.com/lushly-dev/afd/issues/4148)): no window
  below 1.0, chosen by the owner on 2026-12-04. Releases on those tracks are cut one at a time by
  the owner, the version moves by a minor either way, and a window would slow renames that land
  in four languages together.

- **Tracks at 1.0** ([#4292](https://github.com/lushly-dev/afd/issues/4292)): a track reaches
  1.0.0 through a `major` fragment admitted by the owner's window for 1 on its `<track>-changes`
  unit, and from 1.0 `pnpm check:tracks` refuses a fragment with a `### Breaking changes` entry
  unless it is `major`, which the hold then keeps until the window opens; a breaking `patch` is
  refused at any version. `scripts/release/tracks.mjs`, which holds the rule, is a factory gate
  path, beside `scripts/release/inventory.json` (#4293).

- **Cluster** ([#4144](https://github.com/lushly-dev/afd/issues/4144)): a `breaking` issue is
  filed under its unit's next-major epic, which `units.<unit>.epic` in the window file names;
  `dispatch` and the factory's `issue-check` hold it until that unit's window, naming the same
  epic, is open, and hold one under no unit's epic until it is filed there. The triage skill asks the
  question and files the epic. A window or epic keyed on a unit that keeps no fragments fails the
  check.

- **Detect, TypeScript preview units** ([#4335](https://github.com/lushly-dev/afd/issues/4335)):
  `fast-element` and the Specimen packages `specimen`, `specimen-afd` and `specimen-cli` have
  committed reports in `docs/api/` and the same bump rule as the `afd-npm` packages; Specimen's
  native-host packages export no API and are left out.

## Known gaps

- A behaviour change behind an unchanged signature passes every detect check; review is the one
  check on it.
- The TypeScript report lists a package's exports, not its global augmentations: removing
  fast-element's `HTMLElementEventMap` entry for `context-request` leaves the report unchanged,
  though consumers lose that event's type. Review is the check on a `declare global` change.
- The Python check accepts any pending `afd-python` fragment with a breaking entry, not one this
  change added, so once one is pending a further break passes until the next Python release.
- The two npm checks read a renamed fragment differently: the API report credits its bump under
  the new path, while the manifest check counts only a fragment the change adds or raises. The hold
  reads every pending fragment either way.
- A manifest break on a 0.x prerelease line (`0.3.0-preview.8`) needs a `major`, because a `minor`
  stays inside the caret range; with the hold, that waits for the unit's 1.0 window.
- `lastMajor.date` is written by the version step or by hand and is not compared with the release
  tag.
- `scripts/release-control.mjs`, whose `version` command refuses a held major and closes a spent
  window, is not a gate path: the check, which is, still refuses the fragment and fails a spent
  window left open.
