# Major windows: status

Epic: [#4141](https://github.com/lushly-dev/afd/issues/4141), complete. File new major-window work as a standalone issue that links this file.

Read this before the [proposal](./major-windows.proposal.md). A major version of a published unit
is released because the owner decided to, with its breaking changes landed together: a `major`
fragment is held until the unit's window is open, triage collects breaking work for that window,
and deterministic checks keep a break from landing as a minor.

| Field | Value |
| --- | --- |
| Approved | 2026-12-04, by the owner: the window file with a 56-day minimum gap, and the nine `afd-npm` packages stay on one version |
| Windows open | None. afd-npm's last major is 3.0.0 (2026-11-29), so its next window may open on 2027-01-24 without a waiver |
| Last verified | 2026-12-05 |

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
