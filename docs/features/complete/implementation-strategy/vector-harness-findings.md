# Vector harness findings

| | |
| --- | --- |
| Status | Done 2026-11-28. A time-boxed investigation (one session), with no production change |
| Issue | [#3134](https://github.com/lushly-dev/afd/issues/3134), decision S5 of the [implementation-strategy record](./proposal.md#the-owners-decisions) |
| Follow-up | [#3156](https://github.com/lushly-dev/afd/issues/3156): share each language's vector-test loader and MCP drivers |
| Measured at | `main` at `02871c5a5` |

## The question

The [record](./proposal.md#where-the-lines-went) found that files with `vectors` in their name,
outside `spec/`, were 10,574 of the 30,050 lines added by the last three cross-language features
(apps exposure, journal seams, idempotency keys): 35%, the largest single block. It asked whether
that code can shrink, through a shared case runner per language or the protocol conformance tier.

## In short

1. **Most of the 35% is not repeated setup.** In the feature vector tests, 73% of the lines are
   feature fixtures and feature-specific checks. Repeated setup (loading, case iteration,
   comparing a `CommandResult`, MCP drivers) is 21%.
2. **A shared case runner per language would have saved about 950 lines** on the three features:
   about 9% of their vector tests, and 3% of the 30,050. That is gross. The runner itself costs
   lines in each language, which this note did not estimate.
3. **No case can move to the protocol conformance tier as it stands.** With new fixture commands
   in all four todo backends, and a runner that reads more of `tools/list`, 26 to 32 of the 88
   idempotency cases could, and about 6 of the 12 dispatch-id cases. No apps-exposure case could.
4. **Recommendation:** do not build a cross-language runner or move cases into the conformance
   tier to save lines. Do share each language's loader and MCP drivers, which are copied in up to
   18 files per language, as one bounded chore ([#3156](https://github.com/lushly-dev/afd/issues/3156)).
   Confidence: about 80%.

## Method

The files are the vector tests the three features added or changed (the record's pull requests;
`git show --numstat` on each). Per language, they are:

- **TypeScript:** `packages/core/src/app-calls-vectors.test.ts`, and `app-calls`, `journal-seams`,
  `idempotency` and `approval` `-vectors.test.ts` in `packages/server/src/`.
- **Python:** `python/tests/test_{app_calls,journal_seams,idempotency,approval}_vectors.py`.
- **Rust:** `packages/rust/tests/{app_calls,journal_seams,idempotency,approval}_vectors.rs`.
- **C++:** `packages/cpp/tests/{app_calls,journal_seams,idempotency,approval}_vectors_test.cpp`.

The approval files are whole-file counts, though the journal-seams feature added only 16 to 78
lines to each.

Summing the vector-named insertions of those pull requests gives 10,576 lines. That is the record's
10,574 plus two lines in `scripts/check-vector-drift.mjs`. The files today hold 11,103 lines.

Every line of each file was given to one bucket:

- **IMP:** imports and headers.
- **LOAD:** reading the vector file.
- **ITER:** naming cases, skipping them and gap checks.
- **CMP:** generic `CommandResult` comparison.
- **DRIVE:** HTTP, stdio and JSON-RPC plumbing and tool-result unwrapping.
- **FIX:** feature fixtures.
- **BODY:** feature-specific checks.

The per-file reading was done by four subagents, one per language, each over the whole of its
files. Their bucket counts sum to each file's total. An exact-line check also ran: the share of
each file's non-trivial lines (25 characters or more, not comments) that appear word for word in
another vector test of the same language is 3% to 31% (median 9%).

## 1. Repeated setup and feature code

| Language | Lines | IMP | LOAD + ITER + CMP + DRIVE | FIX + BODY |
| --- | --- | --- | --- | --- |
| TypeScript | 2,460 | 160 | 737 (30%) | 1,563 (64%) |
| Python | 2,724 | 158 | 427 (16%) | 2,139 (79%) |
| Rust | 3,508 | 139 | 693 (20%) | 2,676 (76%) |
| C++ | 2,411 | 170 | 507 (21%) | 1,734 (72%) |
| **All** | **11,103** | **627 (6%)** | **2,364 (21%)** | **8,112 (73%)** |

DRIVE is the largest generic bucket: 336 lines in TypeScript, 256 in Python, 266 in Rust and 127
in C++. The feature buckets hold two things the record's 35% counted as harness:

- **Fixtures written for each case.** These are commands, registries, stores, clocks, middleware
  and hooks built from a case's description. Examples are `dispatchHarness` (TypeScript, 119
  lines), `HarnessStore` (Python, 53) and the grant fakes in `app_calls_vectors_test.cpp`.
- **Hand-written tests that load no vectors.** They sit in the same files: 777 lines in Python
  (298 in app calls and 479 in journal seams), and about 570 in Rust. No runner can remove them.
  TypeScript and C++ were not split this way.

None of the four languages has a shared vector loader or runner today:

- **TypeScript:** `packages/testing` has command helpers and MCP mocks, but no vector loader and no
  MCP client drivers.
- **Python:** `tests/conftest.py` is a docstring, and `afd.testing.assertions` is not used by
  these files.
- **Rust:** `tests/common` holds the HTTP and stdio drivers and auth helpers, behind the `server`
  feature.
- **C++:** the only shared test header is `json_schema_validator.hpp`.

What is copied from file to file:

| Helper | TypeScript | Python | Rust | C++ |
| --- | --- | --- | --- | --- |
| Loader | 18 of 18 vector tests | 17 of 17, plus 4 other tests that read vectors | 17 of 17, plus `error_codes.rs` | 15 of 15, plus `tool_meta_test.cpp` |
| Gap check for the language | 6 | 7 | 7 | ad hoc |
| HTTP or stdio JSON-RPC client | 8 | 5 (ASGI client) | `journal_seams_vectors.rs` `post` repeats `common::modern_post_with_meta` | 8 (framing over `handle_message`) |
| `CommandResult` comparator | 2, and they differ | one `_check` per file but approval | one per file | 2 |

## 2. What a shared runner per language would have saved

The runner assumed here is one loader, named cases with skip-by-name, one comparator for an
expected `CommandResult`, and shared HTTP and stdio drivers. Call sites, feature-specific skip
rules and feature checks stay.

| Language | Saved | Of its feature vector tests |
| --- | --- | --- |
| TypeScript | ~255 | 10% |
| Python | ~196 | 7% |
| Rust | ~291 | 8% |
| C++ | ~212 | 9% |
| **All** | **~950** | **9%** |

By feature, most of it is idempotency: about 547 lines (TypeScript 150, Python 117, Rust 164,
C++ 116), against about 330 for journal seams (300 in its own files and about 29 in the approval
files, mostly in lines that predate it) and about 79 for apps exposure. Of the 35% (10,574 lines),
a runner reaches about a tenth: had those lines never been written, vector tests would have been
9,624 of 29,100 lines added, about 33%.

The estimate is low because every case's fixture and assertion is about its own feature: an
idempotency step case asserts `handlerRuns` and the replay marker, and a journal-seams case asserts
what `on_approval_accepted` received. Python's nine redundant `@pytest.mark.asyncio` markers in
`test_app_calls_vectors.py` (the project sets `asyncio_mode = "auto"`) are counted as kept.

## 3. Which cases could run in the protocol conformance tier

The tier (`packages/examples/todo/dx/run-conformance.ts`, [language parity](../../../language-parity.md),
lines 89 and 90) drives each language's todo backend over stdio. It calls a command with `setup`,
`command` and `input`, and matches `expect` paths on the result. A vector case can move there only
if a fixed fixture command on each backend can produce it and its outcome shows on the wire.

| Vector file | Cases | Could move | Cannot move |
| --- | --- | --- | --- |
| `app-calls.json` | 25 | 0 | 25 |
| `journal-seams.json` | 24 | About 6 of the 12 `dispatchId` cases | Up to 18 (the 12 `approvalSummary` cases were not read under the fixture rule below) |
| `idempotency.json` | 88 | 26 to 32 | 56 to 62 |

Every one of these needs new fixture commands in all four todo backends; none can move as the
tier stands.

The four readings differ on a few borderline cases, so the idempotency figure is a range. The
TypeScript, Python, Rust and C++ readings gave 26 (30 with extra setup), 29, 32 and 28.

The idempotency cases that could move are its 4 `declaration` cases, 8 or 9 `key.delivery` cases
and 13 to 19 `step` cases. They need:

- a handler that returns the key it saw;
- a run counter the runner can read, because a failed call never shows how often the handler ran;
- a store reset per case;
- one command for each declaration, including an undeclared mutation, which the todo backends'
  own surface test (`surface.test.ts`, "reports no undeclared mutation") refuses today;
- a runner that reads `_meta.idempotency` and `idempotentHint`, which `toolListView()` in
  `packages/examples/todo/dx/conformance.ts` drops.

The dispatch-id cases follow the same rule: the id stays private (`spec/dispatch.md`, I4), but a
fixture handler could report how many runs it saw, how many distinct ids and whether each was well
formed. About 6 cases need nothing else: a single call, two calls, a batch, a pipeline, a nested
call, and "the result does not carry the id". The rest need per-case middleware (the `mw1` and
`mw2` readers, overwrite, retry), a caller-set context, a journal sink or an injected random
source. The `approvalSummary` cases were not read under this rule.

The cases that cannot move, and why:

- **The behaviour is not on the wire.** The `apps` and `agent` interfaces, `caller` and the call
  grant exist only in process; an MCP call always arrives as `mcp`.
- **The check reads a host hook.** Every `approvalSummary` case asserts what
  `onApprovalAccepted`, `onApprovalRequired` or a nonce store received. The 3 relay and
  elicitation cases already run over MCP but still check the hook.
- **It needs control the wire does not give:** an injected clock or random source, a handler held
  mid-call (concurrency), a store that cancels during `reserve`, per-case middleware (retry,
  overwrite, approval), a journal sink and `replay_journal`, or a second actor.
- **It is a library function or construction check:** `isExposedTo`, `isIdempotencyKey`,
  `deriveIdempotencyKey` and the `step.options` checks, which make no call: 24 cases.
- **It depends on the engine:** the four deadline cases (`continues`, `waits`, `cancels` and
  `drops`), of which each language runs only its own.

Moving these cases would not remove any language's idempotency or journal-seams harness, because
the cases left behind still need it. It would add fixture code to four backends and to the runner.

## 4. Recommendation

- **Do not build a cross-language case runner, and do not move vector cases into the protocol
  conformance tier to save lines.** The gross saving on the three features is about 3% of what they
  added, before the runner's own cost. The conformance tier cannot reach the apps-exposure file,
  and reaches the other two only through new fixtures in four backends.
- **Do share the copied setup in each language,** in the bounded chore
  [#3156](https://github.com/lushly-dev/afd/issues/3156): a loader, the gap check, named cases
  with skip-by-name, a generic comparator and the MCP drivers. It pays back on every future
  vector file and removes copies that already differ.
- **Do not expect it to change the cost model.** The vector harnesses stay large because each
  feature's cases need fixtures written against each engine, which is the record's finding that
  the engines are not the same machine.

Confidence: about 80% that a runner would not save a meaningful share of a feature's lines, and
about 70% that the shared helpers are worth their own pull requests. The second figure is lower
because their gain on files outside these three features was not measured.

## What was and was not checked

Checked:

- Every line of the 17 feature vector-test files, by bucket.
- The 10,574-line figure, reproduced from git.
- Exact-line duplication against all vector tests in each language.
- Which helpers are copied in the other vector tests: names and files, from search, not line
  counts.
- Every case of `app-calls.json`, `journal-seams.json` and `idempotency.json`, classified by what
  it needs, except that the 12 `approvalSummary` cases were not re-read under the rule that a
  fixture may report what it observed. A few, such as "a call no policy holds gets no summary",
  might move under it.
- The conformance tier's case format and its fixture hook (`PROTOCOL_CONFORMANCE=1` in each todo
  backend).

Not checked:

- The cost in lines of writing the shared runner itself.
- How much the other vector tests (dispatch, tool strategies, MCP resources, output budget, human
  relay, approver client and others) would save. Their copies were found, not counted.
- Whether a data-driven table could share the library-function cases (key form, derived keys,
  exposure) across languages.
- CI time and token cost. Lines remain the only measure, as in the record.
- Classification by a second reader. Each file was read once, by one subagent, and the case
  readings disagree by up to 6 idempotency cases.
