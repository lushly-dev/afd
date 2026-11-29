# Gate decisions

One file for each change made on the test-effectiveness evidence
([the plan](../../../docs/features/active/test-effectiveness/test-effectiveness.proposal.md#decisions-and-what-came-of-them)):
a finding settled or corrected after its pull request, a fix commit's `Found-by:` line corrected,
or a check added for a class in an area. One file each, so two branches never edit the same line.

No entry is written by hand. `node scripts/gate-decisions.mjs add <kind> ...` writes one, and
`node scripts/gate-decisions.mjs check`, in `pnpm check`, refuses a file it did not write, a file
that breaks the format, and an entry changed or removed since the merge base. A decision is
never edited: a newer entry replaces it (`--replaces <id>`), and the newest stands.

Before adding a test for a finding, read what was decided for its area, however old:

```bash
node scripts/gate-decisions.mjs read --area packages/core          # or --pull-request 21, --kind finding, --json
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
#   --class <class|missing-test> and --disposition <valid|overlap|noise|declined> always (declined
#   takes --reason "<why>"); a valid finding of a defect takes
#   --decision <check-added|no-check|deferred|open>: no-check takes --reason
#   <covered|judgment|one-off> (covered takes --covered-by "<check>"), deferred takes --issue <n>,
#   check-added takes --test <file> (repeatable) or --command "<command>"; check-added and covered
#   cite their proof with --proof <result> --proof-run <run> once findings.mjs prove has run

# Correct a landed fix commit's Found-by line (the files come from the commit)
node scripts/gate-decisions.mjs add found-by --commit <sha> --line "use contract #123" ...

# A check added for a class in an area, with its proof against the examples it was proposed for
node scripts/gate-decisions.mjs add check-added --id beds-parity-vectors --class parity \
  --area packages/beds --command "pnpm check:beds-vectors" \
  --example pr=12,finding=1,proof=failed-as-expected,run=<proof run> \
  --example issue=27,commit=<the fix's parent> ...  # no proof yet: reads as unproven
```

## Format 1

A reader such as Botcore's collector reads every `<id>.json` directly in this folder, at the
default branch's tip, and accepts each `format` up to its own. This README and a system's
dotfile (`.DS_Store`, `.gitkeep`: a hidden file not ending in `.json`) are not entries; the check
refuses any other file or folder here, a hidden `.json` file or folder included.

Every entry has these fields, in this order, with its kind's own fields after `target`:

| Field | Value |
| --- | --- |
| `format` | `1` |
| `id` | lowercase words joined by hyphens, at most 80 characters; the file is `<id>.json` |
| `kind` | `finding`, `found-by` or `check-added` |
| `date` | the day it was written, `YYYY-MM-DD` in UTC |
| `target` | what it is about; by kind, below |
| `files` | the files it was about, each `path`, `path:N` or `path:N-M`; at least one for `finding` |
| `evidence` | sentences it rests on, at least one |
| `expected` | what it is expected to do |
| `look_again` | the date to look again, `YYYY-MM-DD`, not before `date`; no check fails once it passes |
| `replaces` | the id of the entry it replaces, or `null` |
| `digest` | the script's stamp, below |

**The stamp.** `digest` is the sha256, in lowercase hex, of the entry without `digest`, written
as JSON with every object's keys sorted by code unit, no whitespace, strings escaped only as
`JSON.stringify` escapes them (no `\u` escape for a character outside ASCII: Python's
`json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`), whole numbers
only, then encoded as UTF-8. It tells a file the script wrote from one written or edited by hand;
it is not a signature, so the check also reads each `found-by` commit again (below). The files'
layout is not part of the format, and Biome does not format this folder.

The lists below are the plan's, from `scripts/findings-lists.mjs`, which `scripts/findings.mjs`
and the `Found-by:` check (`scripts/found-by.mjs`) also read and whose test holds them to Botcore's
`gate_outcome/record.py`. A commit's `Found-by:` lines are read with `found-by.mjs`, as Botcore
reads them. A finding's keys and ids are the findings block's
([findings-block.md](../../../docs/operations/findings-block.md)). Classes: `logic`, `contract`,
`parity`, `claim`, `security`, `concurrency`, `interface`, `other`.

**`finding`** settles or corrects one finding of one merged pull request.

- `target`: `{ "pull_request": <n>, "finding": "<id>" }`. The finding id is the string of digits
  the pull request's findings block gives it (`"1"`, `"2"`, ...; `scripts/findings.mjs`).
- `sets`: the finding's state as this entry states it, whole, under the findings block's own key
  names: `class` (a class or `missing-test`) and `disposition` (`valid`, `overlap`, `noise`,
  `declined`), always; `decision` (`check-added`, `no-check`, `deferred`, `open`) for a `valid`
  finding of a defect, and only then; and what each needs and nothing else: `reason` with
  `declined` (why) or with `no-check` (`covered`, `judgment`, `one-off`); `covered_by` (a check's
  name) with `covered`; `issue` (a number) with `deferred`; `added` with `check-added`; and `proof`
  with `check-added` or `covered`.
- **How a reader applies it** to the finding as the merged pull request's block holds it: the
  block's `class`, `disposition`, `reason`, `decision`, `covered_by`, `issue`, `added` and `proof`
  are all dropped, and the entry's `sets` take their place; the block's id, pass, label, file and
  lines stay. Only the standing entry applies; an entry it replaces no longer counts. The block's
  label is not in the entry: a reader that finds the result is one `findings.mjs` would refuse (a
  declined blocker) reports it and keeps the block's state.

**`found-by`** corrects a fix commit's `Found-by:` lines, which cannot change once it has landed.

- `target`: `{ "commit": "<id>" }`, a `fix` commit on the default branch.
- `was`: the lines the commit carries, as Botcore reads them (empty when it has none), each
  `{ "channel", "class", "issue" }` with `issue` a number (`0` included, as Botcore reads `#0`) or
  `null`.
- `lines`: the lines that replace them all, in that shape, with `channel` one of `review`,
  `check`, `daily`, `use`, `sweep`, `unknown` and `issue` a number from 1 or `null`; never the same
  as `was`.
- `files`: the files the commit changed, when it changed at most 100; for a wider commit, the ones
  the line is about. The check reads the commit again in every run: a `fix` subject, landed on
  the default branch, and `was` its own lines. Under CI, a commit missing from the clone fails.

**`check-added`** is a check for a class in an area, beyond one finding's test.

- `target`: `{ "class": "<class>", "area": "<folder>" }`.
- `added`: `{ "tests": ["<path>", ...] }` or `{ "command": "<command>" }`.
- `examples`: the examples it was proposed for, at least one, each
  `{ "pull_request", "finding", "tree"?, "proof" }` (a finding's reviewed state, `tree` its id
  where known) or `{ "issue", "commit", "proof" }` (an escape: `commit` is the state before its
  fix, the fix's parent). These are what `findings.mjs prove` runs an example on, `--tree` or
  `--commit`, and what its record line names as `tree` and `commit`. `add` takes `commit` as
  git does (`<fix>~1`, a short id) and writes its full id, as `prove --commit` records it, and
  takes `tree` as a full tree id only, as `prove --tree` does. An id this clone holds that is not
  of that type (a commit given as `tree`, a tree as `commit`) is refused, since `prove` could only
  answer `could-not-replay` for it; one the clone lacks is kept as given.

**A proof** is cited as `findings.mjs prove` reported it
([findings-proof.md](../../../docs/operations/findings-proof.md)): `{ "result", "run" }`, with
`result` one of `failed-as-expected`, `passed-without-the-change`, `failed-otherwise`,
`could-not-replay` (the item's `result`) and `run` the id of that run (the UUID `--json` prints as
`runs[].run`, the record line's `run`), or `null` while none has run. A check is
cited as proven when a proof it cites is `failed-as-expected`; with none, it reads as unproven
(`read` gives `proof_state` `cited` or `unproven`). The citation is only the entry's claim: the
proof's own record is the machine's, and only a reader that compares the two (Botcore's
collector: `recorded` or `claimed`) can call a check proven.

**Limits.** No other field, and no other key inside one, is allowed. All text is one line with
no space at either end: `evidence` items and `expected` 1 to 1,000 characters; a reason,
`covered_by` and a command 1 to 300, as in the findings block. A proof's `run` is a lowercase
UUID. A path is relative, uses `/`, has no empty, `.` or `..` part, no whitespace, backtick, `:`
or `\`, and is at most 400 characters (as in the findings block); `N` and `M` are whole numbers
from 1 with `M` not below `N`. Every list (`files`, `evidence`, `tests`, `was`, `lines`,
`examples`) holds at most 100 items and none twice.
`pull_request` and `issue` are whole numbers from 1; a finding id is one to six digits, not
starting with 0; commit and tree ids are 40 or 64 lowercase hex digits. Dates are real days.

**Replacing.** An entry replaces one of its own kind; a `finding` or `found-by` entry only one
about the same target, and never one already replaced. Of the entries about one finding or one
commit, exactly one stands: the one nothing replaces. A chain of replacements never loops, and an
entry is never dated after the one that replaces it.

**Versions.** A new kind, a new field or a changed rule makes a new `format`, and the script then
writes only that one; a reader refuses a `format` above its own rather than guess. Phase 4 adds
the kinds `trigger-narrowed`, `moved-to-daily`, `kept`, `restored` and `retired` that way, as
format 2; format 1 refuses them, and `restored` will replace a move or a narrowing.
