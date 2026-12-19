# Gate decisions

One file for each change made on the test-effectiveness evidence
([the plan](../../../docs/features/complete/test-effectiveness/test-effectiveness.proposal.md#decisions-and-what-came-of-them)):
a finding settled or corrected after its pull request, a fix commit's `Found-by:` line corrected,
a check added for a class in an area, or a workflow/check decision (`trigger-narrowed`,
`moved-to-daily`, `kept`, `restored`, `retired`). One file each, so two branches never edit the
same line.

No entry is written by hand. `node scripts/gate-decisions.mjs add <kind> ...` writes one, and
`node scripts/gate-decisions.mjs check`, in `pnpm check`, refuses a file it did not write, a file
that breaks the format, an entry changed or removed since the merge base, and any unrecorded
workflow narrowing against the merge base. A decision is never edited: a newer entry replaces it
(`--replaces <id>`), and the newest stands.

Before adding a test for a finding, read what was decided for its area, however old:

```bash
node scripts/gate-decisions.mjs read --area packages/core          # or --pull-request 21, --kind finding, --workflow ci.yml, --json
```

## Writing one

Every kind takes `--evidence "<what it rests on>"` (repeatable), `--expected "<what it is expected
to do>"`, `--look-again <YYYY-MM-DD or 90d>`, and optionally `--file <path[:N[-M]]>` (repeatable),
`--replaces <id>` and `--id <id>`.

```bash
# Settle or correct one finding of one pull request: its whole state (--file is required here)
node scripts/gate-decisions.mjs add finding --pull-request 21 --finding 1 --class parity \
  --disposition valid --decision no-check --reason one-off \
  --file packages/beds/src/rows.ts:40-52 ...

# Correct a landed fix commit's Found-by line (the files come from the commit)
node scripts/gate-decisions.mjs add found-by --commit <sha> --line "use contract #123" ...

# A check added for a class in an area, with its proof against the examples it was proposed for
node scripts/gate-decisions.mjs add check-added --id beds-parity-vectors --class parity \
  --area packages/beds --command "pnpm check:beds-vectors" \
  --example pr=12,finding=1,proof=failed-as-expected,run=<proof run> ...

# Narrow a workflow's trigger (requires owner approval metadata)
node scripts/gate-decisions.mjs add trigger-narrowed --workflow shed.yml \
  --approved-by owner --approved-at 2026-11-30 --approved-how direct \
  --replay '{"days":60,"runs_considered":320,"runs_skipped":48,"minutes":610,"failures":0}' ...

# Move a job/check to a workflow's own schedule (requires owner approval metadata and existing cron)
node scripts/gate-decisions.mjs add moved-to-daily --workflow shed.yml --job browser \
  --schedule "17 6 * * *" --approved-by owner --approved-at 2026-11-30 --approved-how focus ...

# Retire a workflow, job, or check (requires owner approval metadata)
node scripts/gate-decisions.mjs add retired --workflow shed.yml --job legacy \
  --approved-by owner --approved-at 2026-11-30 --approved-how direct ...

# Record that a check was examined and left alone (no owner approval needed)
node scripts/gate-decisions.mjs add kept --workflow beds.yml --job unit-tests ...

# Undo a move, narrowing, or retirement (--replaces is required; no owner approval needed)
node scripts/gate-decisions.mjs add restored --workflow beds.yml --job gate \
  --replaces beds-gate-daily ...
```

## Format 2 (backwards-compatible with Format 1)

A reader such as Botcore's collector reads every `<id>.json` directly in this folder, at the
default branch's tip, and accepts each `format` up to its own (`1` and `2`). This README and a
system's dotfile (`.DS_Store`, `.gitkeep`: a hidden file not ending in `.json`) are not entries;
the check refuses any other file or folder here, a hidden `.json` file or folder included.

Every entry has these fields, in this order, with its kind's own fields after `target`:

| Field | Value |
| --- | --- |
| `format` | `2` (`1` remains readable for `finding`, `found-by`, and `check-added`) |
| `id` | lowercase words joined by hyphens, at most 80 characters; the file is `<id>.json` |
| `kind` | `finding`, `found-by`, `check-added`, `trigger-narrowed`, `moved-to-daily`, `kept`, `restored`, or `retired` |
| `date` | the day it was written, `YYYY-MM-DD` in UTC |
| `target` | what it is about; by kind, below |
| `files` | the files it was about, each `path`, `path:N` or `path:N-M`; at least one for `finding` |
| `evidence` | sentences it rests on, at least one |
| `expected` | what it is expected to do |
| `look_again` | the date to look again, `YYYY-MM-DD`, not before `date`; no check fails once it passes |
| `replaces` | the id of the entry it replaces, or `null` (required and non-null for `restored`) |
| `digest` | the script's stamp, below |

**The stamp.** `digest` is the sha256, in lowercase hex, of the entry without `digest`, written
as JSON with every object's keys sorted by code unit, no whitespace, strings escaped only as
`JSON.stringify` escapes them (no `\u` escape for a character outside ASCII: Python's
`json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`), whole numbers
only, then encoded as UTF-8. It tells a file the script wrote from one written or edited by hand;
it is not a signature, so the check also reads each `found-by` commit again. The files' layout is
not part of the format, and Biome does not format this folder.

The lists below come from `scripts/findings-lists.mjs`, which `scripts/findings.mjs` and
`scripts/found-by.mjs` also read and whose test holds them to Botcore's `gate_outcome/record.py`.
Classes: `logic`, `contract`, `parity`, `claim`, `security`, `concurrency`, `interface`, `other`.

### Format 1 kinds (valid in formats 1 and 2)

**`finding`** settles or corrects one finding of one merged pull request.

- `target`: `{ "pull_request": <n>, "finding": "<id>" }`.
- `sets`: the finding's state whole (`class`, `disposition`, and for valid defects `decision` plus
  its required fields: `reason`, `covered_by`, `issue`, `added`, `proof`).

**`found-by`** corrects a landed `fix` commit's `Found-by:` lines.

- `target`: `{ "commit": "<id>" }`, a `fix` commit on the default branch.
- `was`: the lines the commit carries, as Botcore reads them.
- `lines`: the replacement lines (never identical to `was`).

**`check-added`** is a check added for a class in an area, beyond one finding's test.

- `target`: `{ "class": "<class>", "area": "<folder>" }`.
- `added`: `{ "tests": ["<path>", ...] }` or `{ "command": "<command>" }`.
- `examples`: the examples it was proposed for (`pull_request` + `finding` [+ `tree`] or `issue` +
  `commit`), each with `proof` (`{ "result", "run" }` or `null`).

### Format 2 workflow and check kinds

Each targets a workflow (and optionally a job or check in it):

- `target`: `{ "workflow": "<file.yml>", "job"?: "<job id or name>", "check"?: "<check or step>" }`.
- `approved` (required on narrowing kinds `trigger-narrowed`, `moved-to-daily`, `retired`):
  `{ "by": "<who>", "at": "<YYYY-MM-DD>", "how": "<how>" }`.
- `schedule` (required on `moved-to-daily`): 5-field cron string matching an entry in the
  workflow's `on.schedule`.
- `replay` (present on `trigger-narrowed`, `moved-to-daily`, `retired`, `kept`; `null` when no
  replay was run): `{ "days": 1..365, "runs_considered": <int>, "runs_skipped": <int>,
  "minutes": <whole int>, "failures"?: <int>, "not_replayed"?: <int>, "paths"?: [...],
  "events"?: [...] }`.

- **`trigger-narrowed`** narrows a workflow's `on:` events or path/branch filters.
  Fields after `target`: `approved`, `replay`.
- **`moved-to-daily`** moves a job/check off pull requests/merge groups onto the workflow's own
  schedule. Fields after `target`: `schedule`, `approved`, `replay`.
- **`retired`** removes a workflow, job, or check with owner approval.
  Fields after `target`: `approved`, `replay`.
- **`kept`** records that a check was examined and kept as-is.
  Fields after `target`: `replay`.
- **`restored`** undoes a standing `trigger-narrowed`, `moved-to-daily`, or `retired` decision on
  the same target. `replaces` is required and non-null. No extra fields after `target`.

### Workflow-change guard (`gate-decisions.mjs check`)

In `pnpm check`, `scripts/gate-decisions.mjs check` reads `.github/workflows/*.{yml,yaml}` against
the merge base and refuses:

1. Removing a workflow, removing an event from `on:` (or a cron from `on.schedule`), narrowing
   `paths` / `paths-ignore` / `branches` / `branches-ignore`, or adding/changing a job or step
   `if:` condition on `github.event_name` / `github.event.schedule` without a newly added standing
   narrowing decision entry (`trigger-narrowed`, `moved-to-daily`, or `retired`).

   One removal needs no entry: an archived feature's literal
   `docs/features/active/<name>/scenarios/**` glob dropped from both `pull_request.paths` and
   `push.paths`, once git proves the move (#4961). The proof reads the files the folder tracked
   just before the move: at the base, or at the single parent of the last base commit that touched
   the folder. No other base commit, merges included, may have removed a file from it, so a scenario
   renamed while the feature was active also needs the entry, and so does a move that lands through a
   merge commit rather than a single-parent one. Each file must arrive unchanged
   (same mode and object) at its own path under `docs/features/complete/<name>/scenarios/`. That
   folder must have held nothing before the move. Each destination must still be tracked at HEAD
   and in the index, and selected by both events' `paths`. Those `paths` must not use `?`, `+`,
   ranges or escapes, which the proof does not model. Neither HEAD nor the index may track a file
   under the old path. Missing history, an empty source, a partial or split move, a changed file, a
   leftover file, an uncovered file or one event alone still needs the entry, and the problem says
   which. The check notes each proved move.
2. Any narrowing entry missing valid `approved: { by, at, how }` metadata.
3. Moving a job to a schedule that its workflow does not declare in `on.schedule` (either in a
   `moved-to-daily` entry or in a workflow `if:` expression).
4. Renaming or removing a workflow, job, or check named by a standing non-`retired` decision entry
   without replacing that entry (`--replaces <id>`).

### Owner approval holds

- **Interactive sessions (`prepare-pr` step 9):** a PR adding a narrowing gate decision
  (`trigger-narrowed`, `moved-to-daily`, `retired`) stays open for the owner with the
  `gate-outcome-replay` output in its body. Taking a job out of what the merge queue waits for is a
  merge-queue switch and requires a direct message from the owner.
- **Software factory lane:** any cell branch (not only `area:factory`) adding a narrowing gate
  decision is held under `gate-change` until the owner releases that exact head with
  `measure-approve`.

**Limits.** No other field, and no other key inside one, is allowed. All text is one line with
no space at either end: `evidence` items and `expected` 1 to 1,000 characters; short labels
(`reason`, `covered_by`, `command`, `job`, `check`, `approved.by`, `approved.how`) 1 to 300. Every
list holds at most 100 items and none twice. Numbers in `replay` are whole integers so JS and Python
produce identical stamps.

**Replacing.** Each kind replaces only the kinds listed in `REPLACES` (`scripts/gate-decisions.mjs`
and `botcore/commands/gate_outcome/decisions.py`): `finding` and `found-by` replace the same target;
`restored` replaces a standing `trigger-narrowed`, `moved-to-daily`, or `retired` entry on the same
target; other workflow/check kinds may replace an older workflow/check entry when renaming a check
or changing its tier. Of entries sharing a target, at most one stands. Replacement chains never loop
and never point forward in date.
