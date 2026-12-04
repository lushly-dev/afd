# Major windows: status

Epic: [#4141](https://github.com/lushly-dev/afd/issues/4141). File new work for this area as its sub-issue.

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
  window, or a unit whose version is past its `lastMajor` with no window for that major; both version steps apply the same rule before they write, and close a window whose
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
  in four languages together. Holding a track's breaks at 1.0 and above needs more than the
  hold (see Known gaps).

## Not done

- **Cluster** ([#4144](https://github.com/lushly-dev/afd/issues/4144)): the `breaking` label, the
  triage question, a next-major epic per unit and `dispatch` leaving breaking work out until the
  window opens. Until it lands, a cell that takes a breaking issue learns of the hold at the gate.
  Its approach (the unit is named by the issue's parent epic, recorded per unit in the window
  file) is agreed on the issue.

## Known gaps

- A behaviour change behind an unchanged signature passes every detect check; review is the one
  check on it.
- The Python check accepts any pending `afd-python` fragment with a breaking entry, not one this
  change added, so once one is pending a further break passes until the next Python release.
- The two npm checks read a renamed fragment differently: the API report credits its bump under
  the new path, while the manifest check counts only a fragment the change adds or raises. The hold
  reads every pending fragment either way.
- A manifest break on a 0.x prerelease line (`0.3.0-preview.8`) needs a `major`, because a `minor`
  stays inside the caret range; with the hold, that waits for the unit's 1.0 window.
- The tracks (Python, Botcore, Rust, C++) record a break as a `### Breaking changes` entry, and
  nothing ties that entry to a `major` bump; a fragment cannot take a track to 1.0 either. No
  track is at 1.0 today; before one is, a breaking entry there should require `major`.
- A unit with no `lastMajor` has no recorded major to compare its version with, so a version
  raised past a major by hand is caught only once one is recorded. Today that is every unit except
  `afd-npm`: the 0.x units, `fast-element` (3.1.4-preview) and the Specimen units (2.2.0-preview).
  Recording `fast-element`'s 3.0.0 would cover it.
- `lastMajor.date` is written by the version step or by hand and is not compared with the release
  tag.
- `scripts/release-control.mjs`, whose `version` command refuses a held major and closes a spent
  window, is not a gate path: the check, which is, still refuses the fragment and fails a spent
  window left open.
