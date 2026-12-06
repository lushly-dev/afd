# Major windows

> **Goal:** a major version of a published unit is released because the owner decided to release
> it, with its breaking changes collected and landed together, and never because one pull request
> carried a `major` fragment.

| Field | Value |
| --- | --- |
| Status | Complete. The owner approved the approach on 2026-12-04; every sub-issue of the epic landed by 2026-12-05. What shipped and the known gaps are in [STATUS.md](./STATUS.md) |
| Author | The owner (drafted with Claude) |
| Epic | [#4141](https://github.com/lushly-dev/afd/issues/4141) |
| Code | `scripts/release/major-windows.mjs`, `scripts/release/major-windows.json`, `scripts/release-track.mjs` (`pnpm check:tracks`) |
| Related | [Platform release controls](../../../operations/platform-releases.md#major-windows), the `prepare-pr`, `cut-release` and `triage-issues` skills, the [software factory](../../active/software-factory/software-factory.proposal.md) |

## The problem

Most of what lands on `main` is written by agents, a pull request at a time, with no person
reading it. Each pull request records its own version impact as a fragment in `.changeset/`, and
the version pull request folds whatever is pending. That works for minors and patches: the number
moves once per release, however many pull requests landed.

It does not work for majors. A `major` fragment passed every gate, so the next version pull
request released a major that nobody had decided on:

| Release | Published | What made it a major |
| --- | --- | --- |
| afd-npm 2.0.0 | 2026-10-12 | Three pull requests (#225, #254, #255) across `afd-core`, `afd-server` and `afd-view-state` |
| afd-npm 3.0.0 | 2026-11-29 | One fragment in one pull request ([#2645](https://github.com/lushly-dev/afd/pull/2645): `zod` became a peer dependency), five days after 2.5.0 and seven weeks after 2.0.0 |

The nine `afd-npm` packages share a version (`fixed` in `.changeset/config.json`), so one fragment
for one package moves all nine. `prepare-pr` told an agent to add a `major` fragment whenever it
removed or renamed an export, so this was the system working as written. It had no place where a
major was a decision.

The opposite failure is as real. Rust has `cargo semver-checks`; the TypeScript and Python
packages have nothing that compares their public surface with the last release, so a break can
land recorded as a minor, and holding majors makes that the easy way through a gate.

## Jobs

| # | Job | Done when |
| --- | --- | --- |
| J1 | **A break does not release itself.** An agent's change removes an export and records it as `major` | `pnpm check:tracks` fails, names the fragment, the package and the unit, and says to ship the compatible half and file the removal |
| J2 | **The owner opens a major.** The owner decides the next major of a unit is due | One edit to `scripts/release/major-windows.json` opens the window; `major` fragments for that unit then pass |
| J3 | **A major cannot follow a major by days.** A window is opened soon after the last major | The check fails until the minimum gap has passed, unless the window says why it cannot wait |
| J4 | **A window closes itself.** The version step releases the major | The release commit replaces the window with the last major's version and day; a later `major` fragment is held again |
| J5 | **Breaking work is collected.** Triage meets an issue whose fix breaks a published consumer | It carries `breaking`, sits under the unit's next-major epic and is not dispatched until the window opens |
| J6 | **A break cannot hide as a minor.** A change breaks a manifest contract, an exported TypeScript API or the Python public API and records a minor | A deterministic check fails and names what broke |
| J7 | **A repair cannot open a window.** A factory cell's branch fails the hold | The lane refuses a repair that edits the windows file or its rules |

## Design

Three parts. Each is useful alone, and they are built in this order.

### Hold

`scripts/release/major-windows.json` records, for each release unit, the last major and, when the
owner opens one, the window:

```json
{
	"schemaVersion": 1,
	"minimumGapDays": 56,
	"units": {
		"afd-npm": {
			"lastMajor": { "version": "3.0.0", "date": "2026-11-29" },
			"open": { "major": 4, "epic": 1234 }
		}
	}
}
```

`pnpm check:tracks`, which already reads every fragment in `pnpm check`, the pre-push hook and CI,
applies the rules in `scripts/release/major-windows.mjs`:

- **Closed by default.** A `major` fragment for a package passes only when its unit has `open`
  and `open.major` is the next major from the package's version. A unit the file does not name is
  closed, and so is every unit when the file is missing or cannot be read as written: nothing
  admits a major by being absent or misspelt, and an unknown key fails rather than being ignored.
- **The window names its major, so it shuts by itself.** Once the unit reaches `open.major`, the
  window is spent and admits nothing. The version step (`pnpm version-packages`, and
  `pnpm version-track` for a track) replaces a spent `open` with `lastMajor` in the release
  commit, and the check fails a spent window left behind. The day it records is the UTC day the
  step ran, never a date the caller chose, because the next gap is measured from it. A prerelease
  of the major (`4.0.0-preview.1`) keeps the window open, because the major is still on its way.
- **The version steps hold too.** Both apply the check's rule before they write anything, so a
  `major` fragment that reached `main` round the check is refused there and not versioned.
- **The gap.** A window may not open sooner than `minimumGapDays` after `lastMajor.date`, and it
  must record that date to open at all. `open.waiver` states why a major cannot wait; it goes when
  the window does. The file may raise the number, to ten years at most, and may not set it under
  56 days: lowering it would shorten every gap without a reason, which the waiver gives one major
  at a time. A unit's first major (`1.0.0`) has nothing to measure from. A unit first published
  above 1.0 (Specimen began at `2.2.0-preview`) has no `N.0.0` to date, so with no `lastMajor`
  written its first window opens only with a waiver that says so (found in review).
- **The reason.** `open.epic` is the issue that collects the unit's breaking changes.

With the window closed, a breaking change ships as its compatible half: the new behaviour beside
the old, the old marked deprecated, in a minor. The removal is filed as an issue and lands when
the window opens. This is why the hold costs the stream nothing: the work that matters to users
(the new behaviour) still lands the day it is ready.

Opening a window is the owner's decision, as publishing is: an agent edits `open` only when the
owner names that step in the current turn. The file, its rules and the script that runs them in
the check are in the factory's `gate_paths`, so a cell's repair can neither open a window nor
unhook the rule to turn a check green.

The tracks below 1.0 never take a `major` fragment (`pnpm check:tracks` already refuses one: it
would release 1.0.0). Their breaking minors need no window: the owner chose that on 2026-12-04
([#4148](https://github.com/lushly-dev/afd/issues/4148)). At 1.0 and above a track's break is still
a `### Breaking changes` entry that need not be `major`, so holding it needs a further rule (STATUS.md).

### Cluster

Triage learns the question "would this change remove, rename or change the meaning of something a
consumer of a published unit can observe?" An issue that answers yes takes a `breaking` label and
goes under the unit's next-major epic, and `dispatch` leaves it out until the window opens. Its
compatible half, where there is one, is filed as its own planned issue. When the owner opens the
window, the epic's sub-issues become the factory's queue, and the major is released when the
epic is empty ([#4144](https://github.com/lushly-dev/afd/issues/4144)).

### Detect

Deterministic checks, so the hold cannot be passed by recording a break as a minor:

- **Manifests** ([#4145](https://github.com/lushly-dev/afd/issues/4145)): a peer dependency added
  or narrowed, a dependency moved to a peer, `engines` raised, an `exports` entry or `bin` removed.
  The cause of 3.0.0 was one of these.
- **TypeScript** ([#4146](https://github.com/lushly-dev/afd/issues/4146)): a committed report of
  each published package's exported API, compared with the fragment's bump.
- **Python** ([#4147](https://github.com/lushly-dev/afd/issues/4147)): `griffe check` against the
  last release.
- **Rust:** `cargo semver-checks`, already in `rust.yml`.

A behaviour change behind an unchanged signature is not decidable. It stays with review, which
treats an unmigrated breaking change as a blocker.

## Decisions

| Decision | Choice | Why |
| --- | --- | --- |
| Where a major is decided | A checked-in window per unit, enforced by `pnpm check:tracks` | One reviewable act by the owner; the gate already reads every fragment |
| Minimum gap | 56 days, with a stated waiver | 2.5.0 to 3.0.0 took five days; a security fix must still be able to ship |
| Lowering the gap in the file | Refused: 56 is the floor, and the file may only raise it, to ten years at most | The edit that opens a window could otherwise set the gap to one day and need no waiver (found in review) |
| The day a window closes on | The clock's UTC day, not `--date` | A changelog date set back would shorten the next gap (found in review) |
| The nine `afd-npm` packages | Stay on one version | "AFD 4" is a clearer story than nine numbers, and the hold removes the cost of one package's break moving all nine |
| Breaking minors on the 0.x tracks | No window ([#4148](https://github.com/lushly-dev/afd/issues/4148)) | The owner cuts those releases one at a time, the version moves by a minor either way, and a window would slow renames that land in four languages together |
| A long-lived `next` branch | No | At this merge rate it would be in conflict with `main` within a day; deprecate in the stream and remove in the window keeps one trunk |

## Not in this plan

- **Lushly.** The hold and the label port as they are, but Lushly keeps its own triage rules
  ([#2834](https://github.com/lushly-dev/afd/issues/2834)); its copy is that repository's work.
- **The contract version.** `spec/VERSION` already changes only through the specification
  process.
