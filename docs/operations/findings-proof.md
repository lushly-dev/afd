# The proof of a check, and its record

A check added for a review finding counts only once it is shown failing on the state the reviewer
read. `node scripts/findings.mjs prove` shows it, without touching the session's working tree, and
writes the result in two places: the finding's `proof` slot in the branch's findings record (from
which the Review block is rendered, [findings-block.md](findings-block.md)) and a line in the
proof's own record on the machine, which Botcore's collector reads (lushly-dev/afd#3188). This page
covers both the command and that record. The plan behind it is
[the test-effectiveness proposal](../features/complete/test-effectiveness/test-effectiveness.proposal.md),
"The proof".

## Running it

```bash
node scripts/findings.mjs prove                         # every finding that waits for a proof
node scripts/findings.mjs prove --finding 2,3           # these findings, also proven again
node scripts/findings.mjs prove --finding 4 --with scripts/check-order.mjs,biome.json
node scripts/findings.mjs prove --commit <fix>~1 --tests packages/a/src/a.test.ts --json
node scripts/findings.mjs prove --tree <tree id> --command "pnpm check:order"
node scripts/findings.mjs prove --finding 5 --timeout 3600     # a step may run an hour
node scripts/findings.mjs prove --finding 6 --allow-build-failure  # a runner command meant to fail in a build
```

- **A finding waits for a proof** when it is `valid` and its decision is `check-added` (with
  `--tests` or `--command`, `findings.mjs amend`) or `no-check` with reason `covered`, and its
  `proof` is `null`. Its reviewed state is the tree its pass recorded (`snapshot`).
- **The check added** is the finding's test files as they are in the working tree when `prove`
  starts (later edits do not reach it), or its command, which must exit non-zero on the reviewed
  state. `--with` names further files to copy in as they are now: a helper the tests import, or the
  gate script and configuration a command needs. When a `--command` runs a known test runner
  (`vitest`, `pytest`, `node --test`, `cargo test`, `playwright test`, `ctest`), failing without
  the reader naming a failing case is `failed-otherwise` ("the command ended before its test
  runner reported a case") so a pre-test build failure is not recorded as a catch. The runner must
  be named in the command (for example `pnpm exec vitest run …`), because a package script such as
  `pnpm test` or `pnpm -F pkg test:browser` counts as a non-runner command. Pass
  `--allow-build-failure` for a `--command` check that is meant to fail in a build (for example,
  a type error); nothing is inferred from the output, and `--allow-build-failure` is refused for
  `--tests` checks.
- **`covered`** is proven by the named check failing on the reviewed state as it was: `covered_by`
  is a comma-separated list of test files in the reviewed tree, run as they were there. It is free
  text, so a command is never run from it: anything else is `could-not-replay`, and the covering
  check is named by its test files.
- **An example** for a check proposed for a class (a `check-added` decision, lushly-dev/afd#3186)
  is a named commit (`--commit`, such as the parent of an escape's fix) or tree (`--tree`, a
  finding's reviewed state while git keeps it) with `--tests` or `--command`. No finding is written;
  the decision cites the run's id, which `--json` prints as `runs[].run`.
- It needs `uv`: Botcore is called from the checkout's own copy (`uv run --frozen --project
  endpoints/botcore botcore ...`), never an installed release, for its failing-test reader and for
  removing the proof's worktree. Its Python environment is the proof's own
  (`UV_PROJECT_ENVIRONMENT`, in `botcore-env-<hash>` beside the proofs' worktrees), so the session's
  `endpoints/botcore/.venv` is never synced.
- **A step may run 30 minutes** (`--timeout <seconds>`, a whole number, sets another limit for
  every step: the install, the builds and the check). A step still running then is stopped with
  every process it started (its process group on POSIX, SIGTERM then SIGKILL 5 seconds later;
  `taskkill /T /F` on Windows), so a check that hangs on the reviewed state, such as a test of a
  bug that starves the event loop, cannot hold the proof or its worktree. The check's own step is
  then `timed-out`; an install or setup step `failed-otherwise` and a build `could-not-replay`,
  each saying it did not finish.
- Paths are refused before anything runs when they are not plain repository paths, lie inside
  `.git` (in any case, since a volume may not tell `.GIT` apart), are links in the working tree, or when a `--with` file is also a test file of the check.

Exit codes: 0 every proof `failed-as-expected`, 4 every proof ran and was recorded but at least
one result is another, 5 every proof `failed-as-expected` but Botcore left a proof's worktree
(listed in the output and in `--json`'s `left`, each with Botcore's code), 3 refused (nothing waits for a proof, a finding with no check, a test file
missing from the working tree), 2 a usage error, 130 stopped by a signal, anything else the
script's own failure.

## What it does

1. `botcore disk-remove-proof --repo <checkout> --json` removes the worktrees of proofs that were
   cut off. A Botcore that does not answer stops the proof here, before anything is made.
2. For each reviewed tree it checks that git still has every object of the tree (else
   `could-not-replay`), writes a commit object for the tree (no ref) and adds a worktree of it:
   `git worktree add --detach --lock --reason "botcore-proof pid=<pid> started=<seconds>"`, in
   `$AFD_PROOF_ROOT`, by default `.afd-proofs/` beside the checkout. `botcore docs disk` has the
   mark's rules.
3. It finds the check each test file belongs to with `pnpm verify`'s own planner
   (`scripts/affected.mjs`, the worktree's generated suite table):

   | File | Check | Steps |
   | --- | --- | --- |
   | `scripts/**/*.test.mjs`, `tests/consumers/**/*.test.mjs` listed in the working tree's `scripts/run-tooling-tests.mjs` | `ci.yml (tooling tests)` | `node --test <files>` |
   | A workspace package's file its `test` script runs | `ci.yml (<package>)` | the check's build (the package and its dependencies), then the package's `test` script (narrowed to the target test file(s) with `--coverage.enabled=false` when the script is a supported Vitest run) |
   | A workspace package's file its `test` script does not run (a browser or e2e test, or a package with no `test` script) | the workflow whose step runs the package's script that does | that suite's setup and build steps, then that step (`health-dashboard.yml`'s `test:browser`, `loam.yml`'s `test:walk`); supported Vitest scripts (without `pre`/`post` hooks; leading `&&` prerequisites such as `build:host` run as `setup` steps through `pnpm`, so a prerequisite failure or timeout reports `failed-otherwise` with the `--timeout` hint, and chained multi-config runs such as Loam web's `test:browser` run only the matching Vitest config(s)) run narrowed to the target test file(s) with `--coverage.enabled=false`, while unsupported runners run unchanged |
   | A lane package's file | the workflow whose steps name it | its setup and build steps, then the test steps that name the package and run a script that may run the file |
   | A Python test | the suite whose step folder holds it | its setup and build steps (a build in another folder too), then the `pytest` step that collects the file. `--prove-added` runs only files with added cases, relative to the step folder and respecting its explicit paths or configured `testpaths` and its `--ignore` options. Review replays run the full step. |
   | A test of a Botcore sibling package, or an integration scenario | `botcore.yml (<package folder>: package_tests.py)`, one check per package | its setup and build steps, then `python scripts/package_tests.py --only <files>`, which runs those files with the package's own process, folder, path and arguments, without its coverage floor |
   | A Rust file | the suite whose step folder holds it | its setup and build steps, then its `cargo test` steps. `--prove-added` runs only the added cases ([below](#added-rust-cases)). |
   | A C++ test file | the suite whose `ctest` step folder holds it | its configure and build on the reviewed state, then a targeted rebuild (`cmake --build ... --target <target>`) and `ctest` filtered to that target |

   Which of a package's scripts runs a file is read from the vitest configs the script names
   (`--config <file>`, else the package's `vitest.config.*`), each `vitest` run of a chained script
   read in turn: their `test.include` and `test.exclude` globs, read from the config's text without
   its comments and `coverage` block, with a `const` array the file spreads and the lists of a config
   it extends (`...base.test`) read in place, then the run's own file filters and `--exclude`. A
   config whose lists cannot be read (a list built any other way, or `projects`) leaves the file
   with the package's `test` script. A file no planned step's script runs is `could-not-replay`,
   naming the script to prove it with `--command` (Specimen's browser suites, which the local suite
   reaches through the root `test:specimen`). A lane package's file is refused the same way when no
   step names a script that runs it.

   Lints, format checks and type checks are not run: they would fail for other reasons than the
   defect. A file no planned step runs is `could-not-replay`, with why: a tooling test the gate's
   list leaves out, which no gate would run; a file `package_tests.py` refuses, by name, as in none
   of its packages, and any file it runs when the reviewed state's copy has no `--only`; and a C++ file that is not
   a source of any CTest test target under the suite's CMake project (for a newly added C++ test
   file, pass its `CMakeLists.txt` with `--with`).
4. All of a tree's findings whose tests belong to one check are proven in one run. A finding
   whose tests belong to two checks is `failed-otherwise`: prove each as its own finding.
5. In the worktree it installs the dependencies (`pnpm install --frozen-lockfile --prefer-offline
   --ignore-scripts`, which leaves out only the root's `lefthook install`, so the checkout's hooks
   are not rewritten; and for a `--command` that invokes Python tooling inside a locked Python
   project folder such as `cd python && uv run pytest ...`, that suite's `uv sync` setup step once
   per proof worktree so dev/testing extras are present), runs the check's build on the reviewed
   state, then adds the check and runs
   it. Only the failure is run: that the cases pass after the fix is read from `pnpm verify` on the
   final tree. The worktree's checkouts run with no hooks (`core.hooksPath` pointing nowhere), and
   the steps without a hook's `GIT_` variables or the session's `VIRTUAL_ENV` and
   `UV_PROJECT_ENVIRONMENT`. A file is written only where no folder on its way, nor the file itself,
   is a link in the reviewed state; otherwise the finding is `could-not-replay`.
6. The steps run in order. A finding is answered at the first step where its own case fails, its
   file fails to load, or the step fails naming no test; a finding whose cases that step did not run
   goes on to the next. A case counts as run only when the output shows it: cargo's `test <name> ...
   ok|FAILED` row under the `Running` line of one of the crate's own test binaries, the C++ test
   target's active case list (`ctest --show-only=json-v1` and `--list-test-cases` / `--list-tests` /
   `--gtest_list_tests`) with a completed run, the test file named in a pytest step's output (`-rA` is
   added to `pytest` so it lists the cases that passed), a case's own row in `package_tests.py`'s
   output (`--prove-added` reports a case with none, skipped or in the `live` tier, as
   `could-not-replay`), a narrowed vitest step's passed mark on the
   file's own line (`✓ <file> > <case>` or `✓ <file> (<n> tests)`: `--reporter=verbose --no-color`
   replaces any reporter the step forwards, since vitest 5 out of a terminal prints only the summary
   for a passing file and a coloured project name loses its `|name|` form, and green counts, a
   skipped `↓` case or the command line are no evidence), the file named in an unnarrowed vitest
   step's output, or the file given to `node --test`. A finding whose cases no step showed running is
   `failed-otherwise`.
7. Botcore's failing-test reader (`botcore failing-tests-read --exit-code <n> --json`, given the
   output of the step that failed on standard input) names the failing tests in it. The output is
   not passed with `--file`, which reads only inside the call's target: the logs live outside both
   trees.
8. `botcore disk-remove-proof <worktree> --json` removes the worktree, its build output included,
   whatever the result (a step stopped at the time limit included) and when the run is stopped by
   a signal. Stopping a run first terminates the
   running step's whole process tree (its process group on POSIX; `taskkill /T /F` on Windows) so no
   descendant keeps holding the worktree open during removal. A run killed outright leaves it for
   the next `prove` or the hourly disk job.

The checks' output stays in a folder under the system's temporary folder, printed at the end, and
never in either record.

### Tests inside a Rust source file

A test module (`#[cfg(test)] mod tests { ... }`) is applied to the reviewed file by itself: the
reviewed file, read from the reviewed commit, keeps everything outside the module, and its own
module, if any, is replaced by the current one. The added cases are the module's top-level cases
that are new or changed, each from its test attribute to its function's closing brace. A test
module kept in a file of its own (`#[cfg(test)] mod tests;` in the reviewed parent, with
`src/a/tests.rs`) is copied whole, and its added cases are read the same way. `cargo test` runs
with the module as its filter, so its other cases run beside them; the steps run in order until
every added case has failed or run. The result is `failed-as-expected` only when an added case
fails. The cases cannot be told from the fix, and the result is `could-not-replay` with why, when
the file is new since the reviewed state, holds more than one `#[cfg(test)]` item or a test outside
the module, or the module adds no case. A file outside `src/` that is not an integration test
(`tests/`, `benches/`, `examples/`) is also `could-not-replay`. An integration test file is copied
whole and runs every `cargo test` step. A `covered` reason naming a module file looks for the
reviewed module's own cases.

Cargo's output is kept inside the worktree (`CARGO_TARGET_DIR=target`, relative to each step's
folder, and `CARGO_BUILD_BUILD_DIR={workspace-root}/target`), so a machine whose Cargo
configuration or environment puts it elsewhere neither keeps a cold build for every proof nor
writes the reviewed state's binaries over a shared folder.

### Added Rust cases

`--prove-added` does not run a workspace's suite for an added case
([lushly-dev/afd#6408](https://github.com/lushly-dev/afd/issues/6408)). Each crate's source files,
and each of its integration targets, is a run of its own, and each `cargo test` step is narrowed to
the crate (`-p`), the target (`--lib`, `--bins` or `--test <target>`) and the added cases' names. An
integration file's target is the one whose `mod` declarations, `#[path]` ones included, reach it; a
file that belongs to no target is `could-not-replay` without a run. A step that would run none of the
cases (another crate or target, or its own filters leave them out) is skipped. Two kinds of step are
left as they are written, since the crate they run cannot be told: one that turns on features for
several packages at once, and one that names no package and runs outside the crate's folder.

An added case that no step showed running is `could-not-replay`, never a pass, and its reason gives
the command to run. The command names the features read from the `cfg`s around the case, on the
modules above it and from the target's `required-features`; a `cfg` that asks for anything else
leaves `<feature>` in it. A new module file needs the file that declares it: pass that with `--with`.
When one case of a file fails and another in it is behind a feature, the file is answered at that
step, so the second is `could-not-replay` even if a later step would turn its feature on.

Review replays (`findings.mjs prove`) keep the steps described above.

### C++ test files

A C++ test source file is mapped through the suite's `CMakeLists.txt` tree (`add_executable`,
`target_sources`, `add_test` and `*_discover_tests`) to the CTest target that builds it; if a new
test file was added to `CMakeLists.txt`, supply that `CMakeLists.txt` with `--with` so the target
resolves and CMake reconfigures after the overlay. The added cases are the file's new or changed
test definitions (`TEST_CASE`, `TEST_CASE_FIXTURE`, `TEST_CASE_TEMPLATE`, `SCENARIO`,
`TEMPLATE_TEST_CASE`, `TEST`, `TEST_F`, `TEST_P`), compared by full body against the reviewed file
(or every case in the reviewed file for a `covered` reason).

The planned configure and build steps run on the reviewed state first (`could-not-replay` if the
reviewed state does not build). Whenever a C++ group has a single CMake configure step followed by
build and CTest steps in one project folder targeting the same preset or binary directory, the
prover redirects each phase into a fresh proof-keyed build folder inside that project folder
([lushly-dev/afd#3442](https://github.com/lushly-dev/afd/issues/3442)):

- `.afd-proof-base-<hash>` holds the reviewed state's pristine build (configured and built once per
  reviewed tree, never touched by an overlay, and reused by `covered` groups and later groups on the
  same tree);
- `.afd-proof-overlay-<n>` holds each overlaid group's fresh configure and targeted build
  (`--target <target>`), removed (best-effort with retries) as soon as its CTest step finishes;
- Each proof build folder receives a `.gitignore` containing `*` so git status and Biome ignore it
  for any later `--command` group in the same tree;
- When no CMake file (`CMakeLists.txt`, `CMakePresets.json`, `CMakeUserPresets.json`, `*.cmake`) was overlaid, the overlay
  configure passes `-DFETCHCONTENT_SOURCE_DIR_<UPPER_DEP>` pointing at `<baseDir>/_deps/*-src` so
  downloaded dependency sources are reused without sharing `<dep>-build` or `<dep>-subbuild`
  folders, and `CMAKE_BUILD_PARALLEL_LEVEL` defaults to up to 8 jobs when unset.

Preset builds (`cmake --build --preset <name>`, `ctest --preset <name>`) carry `configuration` and
`execution.noTestsAction` from `CMakePresets.json` (and `CMakeUserPresets.json` when present, with
earlier `inherits` entries taking precedence as in CMake). If preset files use `include` or a
resolved build/test preset sets fields that redirection would drop (`targets`, `environment`,
`nativeToolOptions`, `filter`, or an inherited configure preset `environment`), the group falls back
to the in-place path below.

Because every isolated C++ build starts from an empty folder (including its own `_deps` build tree),
it never reuses stale objects and does not depend on file times or the wall clock: isolated C++
groups skip mtime stamping and the clock guard (though a clock step seen during one remains sticky
in `clockWatch` and still stops a later non-isolated group in the same tree). Measured on
`packages/cpp` (`dev` preset, GCC 13.3 on a loaded 20-core Linux host, load average 33.7): baseline
configure 2.40 s, baseline build (`-j8`, cached once per tree) 153.64 s, overlay configure with
cached sources 0.64 s, and overlay `--target afd_tests` (`-j8`) 134.09 s; `covered` groups incur no
extra build, and defaulting `CMAKE_BUILD_PARALLEL_LEVEL` (up to 8) replaces the previous
single-threaded (`-j1`) build that exceeded 135 s for a single pass.

For non-isolated builds and opaque `--command` groups (whose internal build paths the prover cannot
rewrite), `#3394`/`#3414`'s timestamp stamping and wall-clock guard are kept: overlaid and restored files
are stamped in a later whole second than the last step's writes (for macOS's `/usr/bin/make`, GNU
Make 3.81), and the wall clock is read against a monotonic clock each second through the proof, at
each step's exit, before each stamp and after each group (a reading is taken again when its
monotonic reads are more than 5 ms apart, and skipped after five such tries). Between two readings,
a drop beyond what a slew can do (0.6% of the interval: macOS slews by at most 5 ms a second, plus
room for the clocks' rate difference) adds to a running excess that a rise pays back; an excess
over 50 ms means the clock was stepped back, and the run stops with an error: nothing is recorded
for that tree or any later one, so run prove again. A slew at up to 5 ms a second passes while
readings come each second; a drop of more than 50 ms across a gap of over 5 s between readings (a
blocked event loop) also stops the run, since it could be a step back. For those opaque builds, the
guard still cannot see a step back within 50 ms plus 0.6% of the interval (~56 ms at 1 s) or two
canceling steps between readings (forward, then back by less).

After the overlay, only the affected target is built (`cmake --build <dir> --target <target>`; a
compile error here is `failed-otherwise`, since the reviewed state built cleanly), and `ctest` runs
against that fresh build folder filtered to that target with `--output-on-failure`.
Failing case names are read from the framework's output (doctest, Catch2, GoogleTest, or per-case
CTest discovery) and matched against the finding's added cases, so pre-existing failures in the same
target do not prove a new case. When none of the added cases failed, the target's active case list
(via `ctest --show-only=json-v1` and `--list-test-cases`, `--list-tests` or `--gtest_list_tests`) confirms the added
cases were compiled in and unskipped; a skipped or compiled-out case, or a binary that stopped
before printing its summary, is `failed-otherwise`.

## The results

| Result | When |
| --- | --- |
| `failed-as-expected` | A case of the finding's test files fails that the reviewed file did not hold (a Rust module's or C++ test file's added case; for a `covered` reason, any of its cases), or the command exits non-zero: a gate script's or non-runner command's exit, a known test runner's run in which the reader names a failing case, or a runner command given `--allow-build-failure` whose output shows none of the startup, missing-file or no-test lines `failed-otherwise` lists (a run whose reader names only files that did not load is `failed-otherwise`) |
| `passed-without-the-change` | The check passes on the reviewed state with the finding's cases shown running, or only cases that are not the finding's fail (or that the reviewed file held, when the check left the file as it was) |
| `failed-otherwise` | The finding's test file does not load or set up (a name it imports is missing there; pytest's `ERROR` rows), the check fails naming no test (a build error inside the test step, a missing name), the disk is full, the dependencies or a setup step fail, the command is not found (126, 127, 9009), its runner fails to start or rejects its arguments (`uv`'s `error: Failed to spawn: <name>`, `pnpm exec`'s `Command "..." not found`, pytest's usage/missing-path errors or exit 4, vitest's `CACError`), or fails for want of a program, module or file (`Cannot find module`, `ENOENT`, a shell's `command not found` or `sh: 1: <name>: not found`, Python's `No module named <name>`, or Windows `cmd.exe`'s missing-command/file messages; the launcher lines only at a line's start and where the reader names no failing case, the others, where it names one, only outside a quotation, a diff line or a line node:test writes to title a case or suite (TAP, spec or dot), which a failing case's own output may hold, or as a TAP block's own `code:`; an assertion's own message is printed unquoted, so a log held in one still stops the run, and under TAP or dot a case titled with a bare script path reads as a file that did not load), the command's runner ran no test, whatever its exit (including pytest exit 5), and the reader names no failing case beyond files that did not load or pytest's `ERROR` setup rows (a line that starts with vitest's `No test files found`, `Tests  no tests` or an all-`skipped`/`todo` `Tests` summary, vite's `Failed to resolve import` or `Failed to load url`, jest's `No tests found` or all-`skipped`/`0 total` summary, Playwright's `Error: No tests found`, pytest's `no tests ran`, all-`deselected`/`skipped` summary, `ERROR collecting` or `Interrupted: 1 error during collection`, node:test's `tests 0`, all-`skipped`/`todo` summary or `Could not find '<file>'`, `pnpm`'s `No projects matched the filters`, or cargo test binaries whose `test result:` lines all have `0 passed; 0 failed` and matching `running 0 tests` banners, read without terminal colours or `pnpm -r`'s package prefix), a command running a known test runner (`vitest`, `pytest`, `node --test`, `cargo test`, `playwright test`, `ctest`) fails without naming a failing case and without `--allow-build-failure`, or no step shows the finding's cases running |
| `timed-out` | The check's step (a test step, or the command) did not finish within the time limit and was stopped. It is neither a pass nor a catch: the collector counts a `check-added` decision only with `failed-as-expected`, so a hang the check sees on the reviewed state is recorded but leaves the decision `check-unproven` |
| `could-not-replay` | The reviewed state's objects are gone, it does not build, no check runs the file, a Rust module's cases cannot be told from the fix, another finding in the run names the same test file, only cases the reviewed file held failed in a file the check changed, a write would follow a link in the reviewed state, a command names a file the reviewed state lacks (add it with `--with`; a path is also looked for in the folders the command runs in: `cd <dir>`, `--root`, `--dir`, `-C <dir>`, `uv`'s `--directory <dir>` / `--project <dir>`, and the package `pnpm -F <name>` picks, so `pnpm -F <pkg> exec vitest run src/a.spec.ts` may name it by its path in the package), or `covered_by` names no test files of the reviewed tree |

Outside Rust and C++, the cases are told apart by file and title: a failure in the finding's test file is its
own unless the reviewed file already held a case of that title (quoted in a `test`, `it` or `describe`
call, or a pytest `def`). Such a case failing is not the added case: when the check changed the file
it may be that case made stricter, which cannot be told from one that failed before, so the result
is `could-not-replay` (give the added check a case of its own). A Rust case counts only in one of
its crate's own test binaries, so a same-named case of another workspace member is not taken for it.
Two findings naming one test file cannot be told apart, so both are `could-not-replay`: give each
finding its own test file.

## The record

One file for each repository on each machine, appended to under a lock beside it (`.lock`), never
rewritten, and written by nothing but `prove`:

```text
<state>/<owner>/<name>/proofs.jsonl
```

`<state>` is `$BOTCORE_PROOF_STATE` when set, else Botcore's state folder's `proofs`:
`$XDG_STATE_HOME/botcore/proofs` (default `~/.local/state/botcore/proofs`) or, on Windows,
`%LOCALAPPDATA%\botcore\proofs`. `<owner>/<name>` is origin's GitHub repository in lower case. It
sits beside the gate-outcome folder, not in it: the gate-outcome record is replaced by its fold under
its own lock, and a proof never writes to it.

Each line is one run of one check, as a JSON object:

| Key | Value |
| --- | --- |
| `v` | `1`, the version of the line. A reader refuses a version it does not know |
| `type` | `"proof"` |
| `run` | The run's id (a UUID); a finding's `proof.run` names it |
| `at` | When the tree's proof started, ISO 8601 in UTC |
| `repository` | `owner/name` |
| `tree` | The tree proven: a finding's reviewed state, or the named commit's tree |
| `commit` | The named commit of an example, else `null` |
| `source` | `review` for findings, `example` for a class's example |
| `check` | The check run (`ci.yml (tooling tests)`, `rust.yml (packages/rust)`, `command: <command>`), or `null` when nothing ran (the tree could not be rebuilt, or no check runs the files) |
| `steps` | The commands run, in order, without the install |
| `seconds` | How long the run took |
| `items` | One for each finding or example in the run |

An item:

| Key | Value |
| --- | --- |
| `finding` | The finding's id in the branch's record, or `null` for an example |
| `kind` | `tests` or `command` |
| `tests` / `command` | The test files, or the command |
| `with` | The `--with` files, when given |
| `covered` | `true` for a `covered` reason |
| `allow_build_failure` | `true` when `--allow-build-failure` was given for a command check |
| `cases` | The failing cases the reader named that are the finding's (a Rust module's or C++ test file's added cases when they passed), at most 50 names of at most 200 characters |
| `result` | From the proof results |
| `why` | For any result but `failed-as-expected`: the proof's own sentence, naming only the commands it ran and the files the finding named |

A line holds no command output and no file contents beyond the names of the cases. The block's
`proof` is `{"result": ..., "run": ...}`; the collector tells a proof the block claims and a line
holds (`recorded`) from one only the block claims (`claimed`), and counts `check-added` only with a
`recorded` `failed-as-expected`.
