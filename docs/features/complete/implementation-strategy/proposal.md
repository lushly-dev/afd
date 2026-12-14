# Implementation strategy: four hand-written implementations, a shared core, generated types or tiers

Epic: [#1732](https://github.com/lushly-dev/afd/issues/1732). The decision and its three follow-ups are complete.
The [vector harness findings](vector-harness-findings.md) record the outcome of S5.

> **Goal**: Give the owner what is needed to decide how AFD's contract is implemented across
> TypeScript, Rust, C++ and Python: the options, what each costs and risks, what the last three
> cross-language features cost in git history, and a recommendation.

| Field | Value |
| --- | --- |
| Status | Decided 2026-11-28: the owner accepted S1, S2, S4 and S5 and rejected S3, because C++ users need the new profiles ([the owner's decisions](#the-owners-decisions)). S2 is [#3132](https://github.com/lushly-dev/afd/issues/3132), S4 [#3133](https://github.com/lushly-dev/afd/issues/3133) and S5 [#3134](https://github.com/lushly-dev/afd/issues/3134) |
| Author | The owner (drafted with Claude) |
| Issue | [#1742](https://github.com/lushly-dev/afd/issues/1742), found by the 2026-11-21 architecture review ([#1732](https://github.com/lushly-dev/afd/issues/1732), [contract issues](../architecture-review/STATUS.md#the-contract)) |
| Measured at | `main` at `44c2b141b`; GitHub figures read on 2026-11-28 |
| Packages | None changed by this record. The options concern `spec/`, `packages/core`, `packages/server`, `packages/rust`, `packages/cpp` and `python/` |
| Related | [Language parity](../../../language-parity.md); [contract registry](../../../../spec/registry.md); [architecture review decisions](../../complete/architecture-review/decisions.md) (AR1, AR4); [parity closure plan](../../complete/parity-closure/parity-closure.plan.md); [C++ support proposal](../../complete/cpp-support/proposal.md) |

## The question

Every contract feature is written by hand four times. Issue #1742 asks for a record that weighs
four options, measures what recent features cost, and leaves the decision to the owner:

- (a) Compile the pure, deterministic parts once and bind them in each language.
- (b) Generate types from a schema.
- (c) Give each language an explicit tier.
- (d) Keep the status quo, with a cost model.

Two earlier records touch this. The C++ proposal deferred TypeSpec code generation to "a separate
cross-language proposal" ([proposal](../../complete/cpp-support/proposal.md), lines 82 and 145).
That proposal was never written, and the one skill that described TypeSpec was removed because "No
TypeSpec exists in the repository" (`docs/operations/skills-audit-2026-11.md:119`). The same
proposal rejected the Rust crate through FFI for C++ hosts (lines 32 and 249) and noted that every
`parity` issue "costs one more implementation once C++ exists" (line 245). No record weighs a
shared core for the other languages.

The issue cites the language roles at `docs/features/active/parity-closure/parity-closure.plan.md:43-48`.
That folder moved to `complete/` in `62655068b` (#2802). The roles are now at
[`parity-closure.plan.md`](../../complete/parity-closure/parity-closure.plan.md), lines 41 to 48.

## Findings in short

1. **The gap count rose because specs land first. It has since fallen by more than half.** By this
   record's count, gap cells went from 68 (2026-09-28) to 79 (2026-11-21) and then to 33
   (2026-11-28).
2. **The last two features reached all four languages in 28 and 36 hours.** The earlier one, where
   the Python and C++ ports were filed as a separate parity issue, took 5 days 14 hours.
3. **The three features added 30,050 lines.** Spec and vectors are 16%. Each language port is 19%
   to 24%. Tests are 58% of the language lines.
4. **Pure, deterministic logic is a small part of these features:** an estimated 3% to 6% of the
   lines. Types and constants are an estimated 2% to 4%. The rest is engine wiring, surfaces and
   tests, which no option but a tier removes.
5. **A tier is the only option that removes a whole port.** "C++ core only" would have removed
   about 17% of the lines. The mechanism for it already exists: the owner split the contract into a
   core and optional profiles on 2026-11-21 (AR1).

## The gap count

The issue says the Planned, Partial and No cells in `docs/language-parity.md` grew from 69 on
2026-10-01 to 82 on 2026-11-21. The issue does not record its counting rule. This record uses one
that can be rerun: a cell counts when it sits in a table under `## Capability matrix`, is not in the
first column, and begins with the whole word `Planned`, `Partial` or `No`. Each figure is
`git show <commit>:docs/language-parity.md` passed through that rule.

| Date | Commit | Planned | Partial | No | Total |
| --- | --- | --- | --- | --- | --- |
| 2026-09-28 (the last change before 2026-10-01) | `8abba6092` | 0 | 34 | 34 | 68 |
| 2026-10-25 | `44a96d7e0` | 0 | 31 | 28 | 59 |
| 2026-11-07 (the peak) | `d88b71d7a` | 25 | 33 | 28 | 86 |
| 2026-11-17 | `67ca558ab` | 24 | 33 | 24 | 81 |
| 2026-11-20 | `68b002499` | 28 | 27 | 24 | 79 |
| 2026-11-21 | `c532db2ba` | 31 | 24 | 24 | 79 |
| 2026-11-23 | `c945cb0c8` | 9 | 25 | 17 | 51 |
| 2026-11-25 | `5b0744f95` | 8 | 23 | 4 | 35 |
| 2026-11-27 | `b96288b7e` | 22 | 22 | 4 | 48 |
| 2026-11-28 | `e7f7b6466` | 5 | 24 | 4 | 33 |

The rule gives 68 and 79 where the issue gives 69 and 82. The "Planned" count of 28 matches the
issue at `68b002499`. The difference of one and three cells does not change the reading.

What moves the count:

- **A spec that lands before its ports adds Planned cells.** The largest rises are spec pull
  requests: #588 (+16, `af7bb166e`), #793 (+12, `d88b71d7a`), #2803 (+12, `4fe39c170`), #630 (+8,
  `f1f8ff79d`) and #2796 (+8, `bdc08b4b3`). This follows the parity closure plan's first principle,
  "Spec first" ([plan](../../complete/parity-closure/parity-closure.plan.md), line 39).
- **Ports remove them.** The count fell from 79 to 51 in two days (2026-11-21 to 2026-11-23), and
  from 48 to 33 in one day when the idempotency and journal-seams ports merged.
- **"No" cells fell from 34 to 4.** These are the gaps nobody had planned. The largest single step
  was not a port: the commit that recorded decision D6's N/A rows took 10 of them out
  (`52fcfc400`, 14 to 4).

The `parity` label tells the same story. Of 152 issues with the label, 19 are open. 54 were opened
between 2026-10-01 and 2026-11-20. Since 2026-11-21, 73 were opened and 78 were closed
(`gh issue list --label parity --state all`, read 2026-11-28).

So the premise needs a correction. On 2026-11-21 the count was near its peak. One week later it is
lower than at any of the 194 commits that have changed the matrix. The count measures the lag between a spec
and its ports. It does not show a backlog that only grows. The cost question still stands: the
ports are being written, and each one is written by hand.

## The last three cross-language features

Selection rule: the three most recent contract features that have a spec page and a shared vector
file which all four languages now run. The first is the one the issue names.

Method: each pull request is one squash commit on `main`. Lines and files are
`git show --numstat <commit>`. A path is assigned to a language by its prefix: `spec/`;
`packages/rust/` and `packages/cpp/`; `python/`; any other `packages/` path is TypeScript; a todo
backend under `packages/examples/todo/backends/<language>/` counts for its language. "Docs" is
`docs/`, `.changeset/` and `.claude/`. A test file is one whose path has a `test` or `tests`
directory or a test file name. Times are GitHub's `createdAt` and `mergedAt`. All line figures are
insertions unless a deletion is shown.

### 1. Apps exposure and app-to-app calls

Pull requests [#1591](https://github.com/lushly-dev/afd/pull/1591) (`8c3425d88`) and
[#2348](https://github.com/lushly-dev/afd/pull/2348) (`118ec9013`).

The issue's figures for #1591 are correct: 55 files, 2,475 insertions and 58 deletions. Its branch
had 17 commits. In that pull request Python received 80 lines in 4 files and C++ received 63 lines
in 7 files. The Python lines are an error constant (`python/src/afd/core/errors.py`, +4), a journal
change (+11) and two test files (+65). The C++ lines are an error constant
(`packages/cpp/include/afd/errors.hpp`, +2), a journal change (+8) and tests (+52). The Python and
C++ behavior came four days later in #2348, under parity issue #1513.

| | Files | Lines added | Of which tests |
| --- | --- | --- | --- |
| Spec and vectors | 10 | 1,138 | n/a |
| TypeScript | 15 | 608 | 391 |
| Rust | 6 | 329 | 222 |
| Python | 12 | 995 | 575 |
| C++ | 17 | 817 | 586 |
| Docs | 13 | 248 | n/a |
| Other (Loam, Umbel, scripts) | 5 | 63 | 44 |
| **Total** | **78** | **4,198** (359 deleted) | |

- Commits: 2 on `main`; 18 on the two branches.
- Elapsed: the first branch commit was at 2026-11-18T08:29Z and #2348 merged at 2026-11-23T22:26Z,
  which is 5 days 14 hours. TypeScript and Rust were done after 27 hours 39 minutes. Python and C++
  followed 4 days 10 hours later.

### 2. Journal seams: the dispatch id and the approval summary

Epic [#2677](https://github.com/lushly-dev/afd/issues/2677), steps 1 to 4: #2796 (`bdc08b4b3`,
spec), #2846 (`7f994c7e4`, TypeScript), #2865 (`ece9110ca`, Rust), #2937 (`be59ec412`, C++) and
#2989 (`9ab343305`, Python). Step 0 (#3040) only records and pins existing behavior and is not
counted.

| | Files | Lines added | Of which tests |
| --- | --- | --- | --- |
| Spec and vectors | 14 | 950 | n/a |
| TypeScript | 19 | 1,327 | 1,029 |
| Rust | 16 | 1,762 | 1,339 |
| Python | 16 | 1,822 | 1,157 |
| C++ | 22 | 1,852 | 1,364 |
| Docs | 9 | 76 | n/a |
| Other | 5 | 9 | 3 |
| **Total** | **101** | **7,798** (385 deleted) | |

- Commits: 5 on `main`, one per pull request. Each branch had one commit.
- Elapsed: the spec pull request opened at 2026-11-27T02:25Z and the last port merged at
  2026-11-28T06:21Z, which is 27 hours 55 minutes. From the epic's creation it is 34 hours 23
  minutes.

### 3. Idempotency keys

Epic [#2672](https://github.com/lushly-dev/afd/issues/2672), steps 2 to 4: #2803 (`4fe39c170`,
spec), #2864 (`b96288b7e`, TypeScript), #3051 (`76895ac7a`, C++), #3058 (`fb6d70263`, Rust) and
#3060 (`e7f7b6466`, Python). Step 1, the retry fix in four languages (#2794, `c8fb75129`, 53 files,
1,514 lines), is left out because that pull request also carries two unrelated fixes.

| | Files | Lines added | Of which tests |
| --- | --- | --- | --- |
| Spec and vectors | 19 | 2,760 | n/a |
| TypeScript | 78 | 3,832 | 1,914 |
| Rust | 45 | 3,605 | 1,733 |
| Python | 58 | 4,431 | 2,121 |
| C++ | 41 | 3,187 | 1,873 |
| Docs | 13 | 207 | n/a |
| Other | 8 | 32 | 3 |
| **Total** | **262** | **18,054** (831 deleted) | |

- Commits: 5 on `main`, one per pull request. Each branch had one commit.
- Elapsed: the spec pull request opened at 2026-11-27T05:53Z and the last port merged at
  2026-11-28T18:15Z, which is 36 hours 22 minutes. From the epic's creation it is 46 hours 18
  minutes.

### Where the lines went

Across the three features, 30,050 lines were added:

| | Lines | Share | Relative to TypeScript |
| --- | --- | --- | --- |
| Spec and vectors | 4,848 | 16% | |
| TypeScript | 5,767 | 19% | 1.00 |
| Rust | 5,696 | 19% | 0.99 |
| Python | 7,248 | 24% | 1.26 |
| C++ | 5,856 | 19% | 1.02 |
| Docs and other | 635 | 2% | |

Three facts decide what each option can save.

- **Tests are 58% of the language lines** (14,304 of 24,567). Most of that is the code that loads a
  shared vector file and drives it through one language's engine. Files with `vectors` in their
  name, outside `spec/`, account for 10,574 lines: 35% of everything added. The vector files they
  run added 2,876 lines.
- **Source is 32%** (9,665 lines, leaving out tests, docs and example backends). Most of it is
  engine and surface wiring. In the TypeScript idempotency port, 1,722 source lines break down as
  the engine step (`idempotency-step.ts`, 572), the default store (`idempotency-store.ts`, 203), the
  key rules (`idempotency-keys.ts`, 129), type declarations (`idempotency.ts`, 61) and about 757
  lines of changes to the executor, router, server, client and CLI.
- **The engines are not the same machine.** At a deadline, TypeScript keeps the call running,
  Python cancels it, Rust drops it and C++ waits for it
  ([idempotency status](../../complete/idempotency-keys/STATUS.md): the C++ and Rust step lines and
  the TypeScript and Python notes under "What future sessions must know"). The
  idempotency step had to be written against each of those.

## The options

### (a) A shared core for the pure parts

The pure, deterministic parts are written once and each language binds them. The issue lists
validation, pipeline variables, batch scheduling, canonical JSON, approval tokens and the journal
cap. The natural source is the Rust crate, which already builds for `wasm32-unknown-unknown`
(`packages/rust/Cargo.toml:38`; tested in `.github/workflows/rust.yml:167`). TypeScript would load
WebAssembly, Python a native extension (PyO3), and C++ a C ABI.

What it buys:

- One copy of each rule, so the copies cannot drift. Drift in pure code is real. The approval
  summary's times differed by language for a fractional TTL: TypeScript kept the fraction, Python
  and Rust truncated it, and C++ rounded ([journal seams status](../../complete/journal-seams/STATUS.md),
  under "What future sessions must know"; filed as [#3054](https://github.com/lushly-dev/afd/issues/3054),
  later fixed in #3205). Earlier fixes of the
  same kind are `d4883809f` (#2305, pipeline key whitespace) and `400ed6a66` (#2227, null step data
  and boolean schemas).

What it costs:

- **A change to how three packages are built and shipped.**
  - Python is a pure-Python wheel built by hatchling (`python/pyproject.toml:2-3`). A native
    extension means a wheel per platform and a Rust toolchain in `python.yml` and in every source
    install.
  - C++ is distributed through CMake `FetchContent`, `find_package` and `add_subdirectory`
    ([language parity](../../../language-parity.md), line 37). The C++ proposal rejected Rust
    through FFI because it "adds a second toolchain and an FFI boundary" and "means integrating
    with the host's build system" ([proposal](../../complete/cpp-support/proposal.md), lines 32 and
    249). It also made builds without exceptions and RTTI a supported, CI-gated configuration
    (line 102). A shared Rust core reverses a confirmed decision for C++.
  - TypeScript has entry points for in-process hosts in a browser, worker or webview
    (`.claude/skills/afd-typescript/SKILL.md:20`). A WebAssembly module adds a binary and a loading
    step to them. This record did not measure the size or the load time.
- **It cannot take all six parts.**
  - Validation in TypeScript is Zod ([language parity](../../../language-parity.md), line 138).
    Handlers get Zod's parsed, typed input. A shared validator would replace the authoring model,
    not just the checker.
  - Batch scheduling runs on each language's own concurrency. A shared scheduler would have to be a
    state machine that tells the host what to start, which is a rewrite of four executors.
  - Canonical JSON is 73 lines in TypeScript (`packages/core/src/canonical-json.ts`) and 79 in
    Python (`python/src/afd/core/_canonical_json.py`), because the platform does the number
    spelling. It is 387 lines in Rust (`packages/rust/src/canonical.rs`) and 467 in C++
    (`packages/cpp/src/canonical_json.cpp`). Binding the Rust copy would replace about 75 lines in
    each of the two languages where the code is already short.
- **It moves the reference.** TypeScript is the behavioral reference today
  ([language parity](../../../language-parity.md), line 26), and in both recent epics the TypeScript
  port merged before the Rust one. With a Rust core, the pure part of a feature is written in Rust
  first.
- **Tests stay.** The vectors exercise each language's engine, so each language still needs its
  harness.

Other sources for the core are no better. A C or C++ core would force a C++ compiler on every Rust
consumer, including the WebAssembly target. Generating the pure code from one description is a
compiler project.

Risk: high. The one-time cost is not measured here. It includes three binding layers, three changed
release pipelines and the retirement of working, vector-tested code.

### (b) Generated types from a schema

Types and constants are declared once and emitted in four languages.

What already exists:

- Normative JSON Schema 2020-12 files for the wire types: `spec/schema/error.json`, `result.json`,
  `batch.json`, `pipeline.json`, `stream.json` and `output-envelope.json`
  ([`spec/schema/README.md`](../../../../spec/schema/README.md)).
- The error-code catalog as data: `spec/vectors/error-codes.json`, 53 codes with `retryable` and
  `profile`, which all four languages already check their hand-written constants against
  ([language parity](../../../language-parity.md), line 77).
- Every implementation must define every shared constant, a profile's included
  ([`spec/registry.md`](../../../../spec/registry.md), line 30). That is why #1591 gave Python and
  C++ a constant and nothing else.

What it buys:

- The "constants and skip stubs" step disappears. In #1591 the constant was added by hand in four
  files. The TypeScript pull request #2864 also changed the other three languages by hand, mostly
  to declare the new types and constants: Rust 172 lines, Python 163 and C++ 134.
- A type or constant cannot be missing or misspelt in one language.

What it costs:

- **The types are public API.** Each language shapes them its own way: Zod schemas and interfaces in
  TypeScript, serde structs in Rust, designated-initializer structs in C++. Replacing them with
  generated ones is a breaking change in four published packages (npm 2.5.0, PyPI 0.14.0, crates.io
  0.3.0 and `cpp-v0.3.0`; [language parity](../../../language-parity.md), lines 35 and 37).
- **Four emitters to own.** This record did not survey TypeSpec's emitters. The author does not know
  of a maintained TypeSpec emitter for C++ types that meets the no-exceptions rule, or one for
  plain Rust model types. That must be checked before TypeSpec is chosen. JSON Schema, which the
  repository already has, needs the same four emitters.
- **It reaches few lines.** See the estimates below.

A narrow form avoids most of the cost: generate only the error-code constants and catalog, from the
file that already exists, and leave the types hand-written. The existing vector tests would check
the generated output.

Risk: low for the narrow form; medium to high for full type generation.

### (c) Explicit tiers

Each language commits to a named part of the contract. The issue's example is C++ core only and
Python core plus server.

Most of the mechanism exists. The owner decided on 2026-11-21 that the contract is a core plus
optional, versioned profiles, and that "a language says which it implements"
([decisions](../../complete/architecture-review/decisions.md), AR1, line 14). There are 13 profiles
(AR4, line 17). "A profile is optional"
([`spec/registry.md`](../../../../spec/registry.md), line 49), and the parity document already
renders each language's status per profile, with N/A where a language leaves one out by design
([language parity](../../../language-parity.md), lines 52 to 67).

What is missing is the commitment. Nothing says which profiles a language will implement, so every
new profile is ported to all four. All three measured features are profile work: `app-calls`,
`idempotency`, and the approval summary of `approvals`. Only the dispatch id is core
([`spec/registry.md`](../../../../spec/registry.md), line 22).

What it buys:

- It removes whole ports. C++ was 19% of the lines of the three features.
- It turns a gap into a stated position. An N/A cell is not a gap.

What it costs:

- A consumer of the lower tier does without. In this repository, Rust is used by Umbel, Loam OS and
  Loam's mail engine (`endpoints/umbel/Cargo.toml:85`, `endpoints/loam-os/Cargo.toml:21`,
  `endpoints/loam/plugins/mail/engine/Cargo.toml:40`). Python is used by Botcore and Alfred
  (`endpoints/botcore/src/botcore/host.py:33-34`). C++ has no user in the repository beyond the todo
  backend (`packages/examples/todo/backends/cpp/CMakeLists.txt`). Its origin is an outside project,
  a C++ simulation ([C++ proposal](../../complete/cpp-support/proposal.md), line 36). Git history
  cannot show what that project needs.
- The core still applies everywhere: every constant, and failing closed on an approval policy
  ([`spec/registry.md`](../../../../spec/registry.md), lines 30 to 36).
- It does nothing for drift in what each language keeps.
- The issue's Python example saves nothing on these three features. Each of them is engine or
  server work, which "core plus server" includes.

Risk: low to adopt and easy to reverse, because a language can claim a profile later. The risk is in
choosing the wrong tier for a language whose users are not visible from here.

### (d) The status quo, with a cost model

Four hand-written implementations, kept in step by spec-first vectors, the capability manifests and
per-language parity issues.

The cost model, from the three features:

- **Lines.** A feature costs its spec and vectors, plus about 4.3 TypeScript ports (1.00 + 0.99 +
  1.26 + 1.02), plus 2% for docs. Spec and vectors are 12% to 27% of a feature. Tests are a little
  over half of every port.
- **A fourth language** adds about 19% to a feature's lines. Dropping to three would save that.
- **Elapsed time.** With the spec merged first and one issue per language, all four languages were
  done in 28 and 36 hours. Without that, the last two languages trailed by more than four days.
  A port's pull request was open for between 1 hour 6 minutes (#2989) and 7 hours 35 minutes
  (#3060).
- **Standing size.** Hand-written source, tests excluded, is about 64,000 lines in TypeScript (the
  `core`, `server`, `client`, `cli` and `testing` packages), 64,000 in Python, 52,000 in Rust
  (which includes tests kept inside `src/`) and 26,000 in C++. Tests add about 82,000, 70,000,
  34,000 and 23,000 (`git ls-files` and a line count at `44c2b141b`).
- **Drift.** Divergences still get through and are found later, such as #3054.

Not measured: agent tokens, CI minutes, merge-queue time and the owner's time on decisions. Git
does not record them. They are probably the real cost, since the lines themselves now arrive in
hours.

Risk: the standing size grows with every feature, and every later change to a feature is again four
changes.

## What each option would have cost

Measured lines are from the tables above. Savings are estimates. They come from the size of the
files that hold each kind of code in the measured commits, and they leave out the binding or
generator code each option would add. Read them as upper bounds.

| | Apps exposure | Journal seams | Idempotency keys | All three |
| --- | --- | --- | --- | --- |
| **(d) Status quo, measured** | 4,198 lines; 5 d 14 h | 7,798 lines; 28 h | 18,054 lines; 36 h | 30,050 lines |
| **(a) Shared core** | About 120 fewer (3%) | 300 to 600 fewer (4% to 8%) | 450 to 1,100 fewer (2% to 6%) | 870 to 1,820 fewer (3% to 6%) |
| **(b) Generated types** | 150 to 300 fewer (4% to 7%) | 100 to 200 fewer (1% to 3%) | 400 to 600 fewer (2% to 3%) | 650 to 1,100 fewer (2% to 4%) |
| **(c) Tiers, C++ core only** | 817 fewer (19%) | About 1,150 fewer (15%) | 3,187 fewer (18%) | About 5,150 fewer (17%) |

How each estimate was made:

- **(a), apps exposure.** The pure rule is the grant decision. TypeScript's copy is
  `packages/core/src/app-calls.ts`, 40 lines. Three other copies of that size would go.
- **(a), journal seams.** The pure rules are the approval summary and the dispatch id's format, an
  estimated 100 to 200 lines in each language. This is the feature where a shared core would have
  prevented a known divergence (#3054).
- **(a), idempotency.** The key rules are 129 lines in TypeScript, 174 in Rust
  (`packages/rust/src/idempotency/key.rs`) and 177 in Python
  (`python/src/afd/core/idempotency_keys.py`). The upper figure also shares the default in-memory
  store (203, 291 and 211 lines), which would need a redesign because a store is a host's seam.
- **(b).** Lines in the files that declare the new fields, types and error constants. For
  idempotency these are the declarations #2864 carried across languages, plus TypeScript's own.
- **(c).** The C++ lines of each feature. For journal seams the dispatch id is core and stays; the
  approval files are 298 of the 474 C++ source lines in #2937, and the tests are split in the same
  proportion. C++ already claims `approvals` 1.0, so this row would mean withdrawing a claim.
- **Elapsed time.** No option would have shortened the two recent features. C++ was not the last
  port to merge in either. Option (a) would have added an ordering step, Rust first. For apps
  exposure, the delay came from filing the Python and C++ ports as later work, which is a scheduling
  choice.

The table shows one thing clearly. Options (a) and (b) each reach a few percent of the work,
because these features are mostly wiring and tests. Only a tier changes the total by much.

## Recommendation

The decision is the owner's. This is a recommendation, with the author's confidence in each part.

1. **Keep four hand-written implementations. Do not build a shared core now.** Confidence: high,
   about 80%. The pure parts are 3% to 6% of recent work, and the parts the issue lists are already
   written and held by vectors. The cost is a new build and release story for Python, a WebAssembly
   dependency for TypeScript and the reversal of a confirmed C++ decision. The benefit that is real,
   less drift in pure code, is better bought with more vectors.
2. **Generate the error-code constants and catalog in all four languages from
   `spec/vectors/error-codes.json`. Do not adopt TypeSpec, and do not generate types.** Confidence:
   medium, about 70%. This is small, uses a file that exists, is checked by tests that exist, and
   ends the hand-written constants step. Type generation would break four public APIs for a 2% to 4%
   saving.
3. **Write the tier rule down, using the profiles already decided.** Proposed rule: the core is
   required in all four languages; a new profile is implemented in TypeScript, Rust and Python; C++
   implements a new profile when a named consumer asks for it, and keeps the profiles it has.
   Confidence: medium to low, about 55%. The saving is the largest on offer and the rule is easy to
   reverse. It is smaller than the "C++ core only" row above: C++ keeps `approvals`, so the
   approval-summary part of the journal seams' C++ port (about 1,150 of its 1,852 lines) stays. On
   the three features that leaves apps exposure and idempotency, 4,004 lines or about 13% of 30,050,
   and only if no consumer asks for either profile. The doubt is that the C++ users are outside this
   repository, and only the owner knows what they need. If C++ users do need new profiles, the
   answer is to keep porting, and the record is still useful as a stated choice.
4. **Keep measuring.** When an epic closes, record its lines per language and its elapsed time in
   its `STATUS.md`, and track the gap-cell count over time with the rule above. Confidence: medium,
   about 75%. This record took its numbers from git by hand; the next review should not have to.

One finding is outside the four options. The code that runs shared vectors is 35% of the lines, the
largest single block, and it is written four times per feature. Whether it can be made smaller is
worth a short, separate look: for example, a common case runner in each language, or running more
cases through the protocol conformance tier, which already drives all four backends from one
runner ([language parity](../../../language-parity.md), lines 89 to 90). This record did not
investigate it; the [vector harness findings](./vector-harness-findings.md) did (S5).

### What would change the recommendation

- **Toward a shared core:** a fifth language; repeated drift in pure code that vectors fail to
  catch; or a decision that Python may ship native wheels for another reason.
- **Toward full type generation:** a breaking major version of all four packages planned for
  another reason, which would absorb the API change.
- **Against the C++ tier rule:** a named C++ consumer that needs the profiles, or evidence that a C++
  port costs little in tokens and CI.
- **Against the status quo:** measured tokens or CI time per port that turn out to be large. They
  are not measured here.

## Decisions for the owner

| # | Question | Recommendation |
| --- | --- | --- |
| S1 | Build a shared core for the pure parts? | No, not now |
| S2 | Generate code from a schema? | Yes for error-code constants and the catalog; no for types; TypeSpec not adopted |
| S3 | Set a tier for each language? | Yes: the core everywhere; new profiles in TypeScript, Rust and Python; C++ on a named consumer's request |
| S4 | Record cost per epic and track the gap count? | Yes |
| S5 | Look at the size of the vector harnesses? | A short investigation only |

If the owner accepts any of these, each becomes its own issue. S3 would be recorded in
[`spec/registry.md`](../../../../spec/registry.md) and the capability manifests. This record
changes neither.

## The owner's decisions

Decided 2026-11-28.

| # | Decision | Issue |
| --- | --- | --- |
| S1 | Accepted: no shared core | None needed |
| S2 | Accepted: `scripts/generate-error-codes.mjs` writes the error-code constants and the catalog in all four languages from `spec/vectors/error-codes.json`. No generated types, no TypeSpec | [#3132](https://github.com/lushly-dev/afd/issues/3132) |
| S3 | Rejected: C++ users need the new profiles, so every new profile is ported to all four languages. No tier rule is recorded | None |
| S4 | Accepted: `scripts/epic-cost.mjs` measures an epic by this record's method, and the [epic cost ledger](../../../operations/epic-costs.md) holds each closed epic's figures and the gap count | [#3133](https://github.com/lushly-dev/afd/issues/3133) |
| S5 | Accepted as a time-boxed investigation only. [Findings](./vector-harness-findings.md): a shared runner would have saved about 3% of the three features' lines, and no case can move to the conformance tier without new fixtures in four backends; the copied loaders and MCP drivers are shared in [#3156](https://github.com/lushly-dev/afd/issues/3156) | [#3134](https://github.com/lushly-dev/afd/issues/3134) |

With S3 rejected, the 13% saving it offered is not available, and the cost of a port in C++ stays
what the three features show. The [first item under "What would change the
recommendation"](#what-would-change-the-recommendation) for the tier rule has happened: a named C++
consumer needs the profiles.

## Limits of this record

- **Lines are a weak measure of cost.** They count generated-looking test code the same as a hard
  engine change. Tokens, CI time and the owner's attention were not measured.
- **Three features is a small sample,** and two of them come from the same two days and the same
  way of working.
- **A fourth recent feature was not measured:** the approver client, whose TypeScript part merged in
  #1475 (2026-11-17) and whose Python and C++ parts merged in #3022 (2026-11-28).
- **The savings are estimates** made from file sizes, not from building any option. No binding,
  generator or WebAssembly module was built or timed.
- **Pull-request open time undercounts work.** A branch is worked on before its pull request opens.
- **The file counts** are unique files per feature. A file changed by two pull requests in one
  feature is counted once, so the totals are lower than the sum of GitHub's per-PR counts.
- **TypeSpec's current emitters were not surveyed.**
