# The findings block, version 1

A pull request's Review section ends with a fenced block that holds each review finding, its
class, file, line, disposition and decision, and the tree each reviewer read.
`scripts/findings.mjs` writes it, and Botcore's collector reads it from merged pull requests
(lushly-dev/afd#3188). This page is the format for both. The plan behind it is
[the test-effectiveness proposal](../features/active/test-effectiveness/test-effectiveness.proposal.md),
"A finding, the checks on its state, and a decision".

## How a session makes it

```bash
node scripts/findings.mjs snapshot          # before each reviewer starts; prints the tree id
node scripts/findings.mjs add --report review.txt --reviewer "Claude Opus 5.5" --effort high \
  --dispositions valid,declined,noise --reason 2="the port follows in #1234"
node scripts/findings.mjs amend --finding 1 --decision check-added --tests scripts/a.test.mjs
node scripts/findings.mjs prove             # the check added fails on the reviewed state
node scripts/findings.mjs render            # the block, for the Review section
node scripts/findings.mjs check-body --body-file body.md
```

- **`snapshot`** writes the working tree's objects (tracked, modified and untracked files that are
  not ignored) into the repository through a temporary index and records the tree's id. It makes
  no ref and does not touch the index or the working tree. Git keeps the unreferenced objects for
  as long as it keeps any (two weeks by default), so the state can be rebuilt later in the session.
- **`add`** reads a reviewer's report as it came back, one pass for each report. It reads each line
  that starts with `BLOCKER` or `IMPROVEMENT` and skips everything else (prose, `PRAISE`, the
  verdict). A line it cannot read, a class that is not on the list, a line that names a class but
  does not start with a label, or a file that is neither in the reviewed tree nor in `HEAD` is
  refused, with the lists, and nothing is recorded. Without `--dispositions` it prints the findings
  it read, numbered, and records nothing; a report with no findings is recorded only with
  `--dispositions none`. The same report from the same reviewer on the same tree is refused as a
  repeat. A second pass adds to the first and replaces nothing.
- **`amend`** corrects a finding (class, file, lines, disposition, decision), withdraws it with
  `--withdraw <why>` or restores a withdrawn one with `--restore <why>`. Each amendment is a newer
  line for the same finding. A class change that would take away a decision other than `open` is
  refused; amend the decision first.
- **`prove`** shows each check added (and each `covered` reason) failing on the reviewed state, in
  a worktree of its own, and writes the result into the finding's `proof` slot:
  [findings-proof.md](findings-proof.md).
- **`render`** prints the block. **`check-body`** refuses a body whose Review section has no block,
  or a block that does not parse, and prints the form. A body with no Review section passes.
  `prepare-pr` runs it before it opens the pull request and before an edit of the body. The factory lane runs
  it from its checkout of `main` on the body it is about to post (the adapter's `body_check` in
  `botcore.toml`), and `lane-enqueue` on the cell's body file first.
- **`check-body --pull-request <n>`** and **`check-body --merge-group <branch>`** check the body
  GitHub holds for that pull request, or for the one a merge group's branch
  (`gh-readonly-queue/<base>/pr-<n>-<sha>`) names, with `GITHUB_TOKEN` and `GITHUB_REPOSITORY` set
  (and `GITHUB_API_URL` where it is not github.com). A pull request opened before
  `FINDINGS_SINCE` (2026-12-01) is not asked; one that cannot be read exits 1, never 0. It needs
  no other module than `findings-lists.mjs` and no git, so `ci-ok` runs it from its checkout of
  the base, which holds only the scripts it names, in the pull request (`--pull-request`) and the
  merge group (`--merge-group`). Its `edited` trigger reruns it on a new body. `prove`'s module,
  which only `prove` loads, is not in that checkout; `merge-group-contract.test.mjs` names that
  `import()` and refuses a `ci-ok` step that runs `prove`.
- **`show`** prints the record's state as JSON.

Exit codes: 0 done, 3 refused (a line, word, body or state the script will not take), 2 a usage
error, anything else the script's own failure. `prove` adds 4: its proofs ran and were recorded,
and at least one is not `failed-as-expected`.

## A finding's line in a report

`prepare-pr`'s brief asks each reviewer to end every BLOCKER and IMPROVEMENT line with its class (a
PRAISE line needs none, and `add` skips one that has one):

```text
BLOCKER src/store.ts:42 — what is wrong and its impact. Evidence: what was read or run. Fix: the smallest change. Class: logic
```

- The label is `BLOCKER` or `IMPROVEMENT`, in capitals, at the start of the line. A heading, list
  or quote marker before it, and bold or square brackets around it, are allowed. A line that names
  `Class: <word>` without such a label (a table row, `Blocker`) is refused rather than skipped.
- The location is one path, then `:line` or `:start-end`, or no line. The whole location, or the
  path alone, may be in backticks, and the path may be absolute inside the repository, which is
  how reviewers are briefed. A Markdown link is read as its target: `[a.ts:3](/abs/src/a.ts:3)`,
  `[a.ts](src/a.ts#L3-L9)` (a column is dropped), in angle brackets or as a `file://` URL. A path outside the repository, with `..`, or not in the reviewed tree
  or `HEAD` (a word taken for a path, `a.mjs#L40`) is refused.
- A dash (`—`, `–`, `--` or `-`) or a colon follows the location, then a space.
- The line ends with `Class: <word>`, the word from the classes below or `missing-test`, in any
  case, optionally in backticks or parentheses and followed by a full stop.

## The lists

They live in `scripts/findings-lists.mjs`, which `findings.mjs` and the pieces after it import.
`scripts/findings-lists.test.mjs` holds `CLASSES` and `CHANNELS` to Botcore's copy in
`endpoints/botcore/src/botcore/commands/gate_outcome/record.py`.

| List | Words |
| --- | --- |
| Class | `logic`, `contract`, `parity`, `claim`, `security`, `concurrency`, `interface`, `other` |
| Request for a test | `missing-test`: a test asked for where behaviour is new. Counted apart, never a defect, and never given a decision |
| Label | `blocker`, `improvement` |
| Disposition | `valid`, `overlap` (the other reviewer found it too), `noise`, `declined` (an improvement skipped, with its reason; a blocker cannot be declined) |
| Decision, for a `valid` finding of a defect | `check-added`, `no-check`, `deferred`, `open` |
| Reason for `no-check` | `covered` (by a named check), `judgment`, `one-off` |
| Proof result | `failed-as-expected`, `passed-without-the-change`, `failed-otherwise`, `could-not-replay`, `timed-out` |

## The block

The block opens with a line that is exactly three backticks and `afd-findings`, at the start of the
line and with nothing after it (a fence written another way, with tildes, more backticks, an indent
or more words, is refused), and closes with three backticks. It sits inside the section whose
heading starts with the word `Review`: a Markdown `#` heading of any level (not an underlined or
HTML heading), which ends at the next heading of the same level or higher. A `Review` heading
inside that section (`### Review notes`) is part of it. A body has at most one Review section, and
that section holds exactly one block. Each line of the block is one JSON object. The first is the header; each line after it is one finding, in
order of id. With no findings the block is its header alone.

````text
```afd-findings
{"format":"afd-findings","version":1,"passes":[{"pass":1,"reviewer":"Claude Opus 5.5","effort":"high","tree":"3056079ed796c362b85f837590ac636248574215"},{"pass":2,"reviewer":"Gemini 4 Neon","effort":"high","tree":"3056079ed796c362b85f837590ac636248574215"}],"findings":3,"missing_tests":1}
{"id":"1","pass":1,"label":"blocker","class":"logic","file":"scripts/a.mjs","lines":"12","disposition":"valid","decision":"check-added","added":{"tests":["scripts/a.test.mjs"]},"proof":null}
{"id":"2","pass":1,"label":"improvement","class":"parity","file":"scripts/b.mjs","lines":"3-9","disposition":"declined","reason":"the port follows in #1234"}
{"id":"3","pass":1,"label":"improvement","class":"missing-test","file":"scripts/c.mjs","lines":"1","disposition":"valid"}
{"id":"4","pass":2,"label":"blocker","class":"logic","file":"scripts/a.mjs","lines":"12","disposition":"overlap"}
```
````

### The header

| Key | Value |
| --- | --- |
| `format` | `"afd-findings"` |
| `version` | `1`. A reader that does not know the version refuses the block rather than guessing |
| `passes` | One object for each report added, in order, at least one: `pass` (1, 2, ... in order), `reviewer` (the model as the session named it), `effort`, `tree` (the id of the tree that reviewer read, 40 or 64 hexadecimal characters) |
| `findings` | How many finding lines are not `missing-test` |
| `missing_tests` | How many are |

### A finding

Every finding has these keys:

| Key | Value |
| --- | --- |
| `id` | A string of digits, `"1"` upwards, given when the finding is added. It never changes and is never reused: a second pass continues the count, and a withdrawn finding leaves a gap. A decision file names a finding by its pull request and this id |
| `pass` | The pass whose report it came from |
| `label` | From the labels |
| `class` | From the classes, or `missing-test` |
| `file` | A path relative to the repository, with `/` |
| `lines` | `"40"`, `"40-52"`, or `null` when the reviewer named no line |
| `disposition` | From the dispositions |

The rest depend on the finding's state, and a finding carries those keys and no others:

| State | Keys |
| --- | --- |
| `declined` | `reason`: why the improvement was skipped |
| `valid`, not `missing-test` | `decision` |
| `decision: check-added` | `added`: `{"tests": [paths]}` (test files) or `{"command": "<command>"}` (a lint rule or gate that must fail on the reviewed state); `proof` |
| `decision: no-check` | `reason`: from the reasons for `no-check` |
| `reason: covered` | `covered_by`: the check that covers it; `proof` |
| `decision: deferred` | `issue`: the number of the issue it was filed as |

`proof` is `null` until `prove` runs, then
`{"result": "<proof result>", "run": "<id of the proof's line in the machine's record>"}`; the
record and its lines are in [findings-proof.md](findings-proof.md). A proof
the block claims and no machine's record holds is `claimed`, apart from `recorded`; that is the
collector's to tell. The block holds no finding's prose: the Review section's text says what each
finding was.

### Changing the format

Any change to a key, a list or what a value means is a new version. `check-body` refuses a version
it does not know, so a new version reaches the script, and the collector, before any pull request
uses it.

## The record behind it

The block is rendered from a record in the worktree's own git directory, where it cannot be
committed: `afd-findings/<branch>.jsonl` under `git rev-parse --git-path`, the branch name
URL-encoded, so each branch keeps its own and a detached HEAD is refused. It is appended to, never
rewritten, under a lock file beside it. Each line is a JSON object with `"v":1` and a `type`:

- `snapshot`: `tree`, `at`.
- `pass`: `pass`, `reviewer`, `effort`, `tree`, `at`.
- `finding`: the finding's keys as in the block, plus `rev` (1 when added, one more for each
  amendment), `summary` (the reviewer's sentence, which the block leaves out), `at`, `withdrawn`
  with its reason once withdrawn, and `restored` with its reason once restored. The line with the
  highest `rev` for an id is the finding; a withdrawn one is left out of the block.

`prove` reads this record for each finding's reviewed tree and writes its result into the `proof`
slot as a newer line of the finding, unless the finding changed while it was proven.
