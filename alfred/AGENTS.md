# Alfred - Agent Documentation

AFD's quality bot — deterministic architecture compliance checks so agents can skip expensive reasoning.

> **Philosophy:** Anything that can be checked mechanically, Alfred checks.

---

## Overview

Alfred is a Python package that validates AFD codebases follow architectural conventions. Its managed host provides one explicit catalog through CLI, MCP and AFD DirectClient, including five AFD-specific checks (`alfred_lint`, `alfred_parity`, `alfred_quality`, `alfred-result-guards`, `alfred-error-contracts`; underscore aliases `alfred_result_guards` and `alfred_error_contracts` also resolve). The old Botcore plugin remains a trusted compatibility interface. All commands return `CommandResult` and are async.

---

## Development Commands

```bash
# Install with all extras (as CI does; local uv sources select afd and Botcore from this
# repository, editable, without publishing them)
cd alfred
uv sync --frozen --all-extras --dev

# From the repository root: list the managed catalog, then select a target and profile
# explicitly for an operation
uv run --project alfred alfred --workspace . catalog

# Run tests
uv run --locked pytest tests/ -v

# Run single test file
uv run pytest tests/test_lint.py -v

# Lint
uv run --locked ruff check .

# CLI
uv run alfred --workspace /path/to/worktree lint [--path PATH] [--measures-out FILE]
uv run alfred --workspace /path/to/worktree parity [--path PATH] [--measures-out FILE]
uv run alfred --workspace /path/to/worktree quality [--path PATH] [--measures-out FILE]
uv run alfred --workspace /path/to/worktree result-guards [--path PATH] [--measures-out FILE]
uv run alfred --workspace /path/to/worktree error-contracts [--path PATH] [--measures-out FILE]
uv run alfred --workspace /path/to/worktree measures [--out FILE] [--measures-target ID]

# MCP server
uv run python -m alfred.mcp_server --workspace /path/to/worktree # stdio only; --sse is refused
```

---

## Commands

### `alfred lint` — Architecture Compliance

Wraps `AFDLinter` from `alfred.linter`. Scans Python, TypeScript, Rust and C++ files for AFD anti-patterns.

| Rule | Language | Severity | Description |
|------|----------|----------|-------------|
| `afd-command-result` | Python, Rust | Error | Handlers must return `CommandResult` |
| `afd-actionable-errors` | Python | Warning | `error()` calls must include `suggestion=` |
| `afd-no-direct-fetch` | Python, TS | Error | No `fetch()`/`axios`/`httpx` in UI layer |
| `afd-kebab-naming` | TypeScript | Error | Command names must be kebab-case |
| `afd-no-business-in-ui` | TypeScript | Warning | No `.map().filter()`, `.reduce()`, `new Date()`, `Math.*` in UI |
| `afd-layer-imports` | All | Warning | UI can't import from `services/`, `core/`, or `api/` directly |
| `afd-no-ambient-time` | All | Warning | No ambient time inside a command handler; read the context's clock (table below) |
| `afd-no-ambient-random` | All | Warning | No ambient randomness inside a command handler; read the context's random source (table below) |


**Ambient rules by language.** Detection is heuristic (`alfred/src/alfred/linter/ambient.py`); handlers passed by reference across files are not followed, and parameter lists that also name a `Next` type are middleware and skipped. Known false negatives: Rust handlers written as methods of a plain `impl` (registered through a wrapper) and untyped Rust closures.

| Language | Handler scope | `afd-no-ambient-time` | `afd-no-ambient-random` | Use instead |
|----------|---------------|-----------------------|-------------------------|-------------|
| TypeScript | Inline `handler` of `defineCommand(...)` | `Date.now()`, argument-less `new Date()`, `performance.now()` | `Math.random()`, `crypto.randomUUID()`, and `randomUUID`/`randomBytes`/`randomInt` imported from `crypto` or `node:crypto` (named, aliased, namespace or default import) | `(context.clock ?? systemClock).now()`, `(context.random ?? systemRandom).next()` |
| Python | Functions decorated with `@<x>.command(...)` taking a description or `@define_command(...)`; a `CommandDefinition(handler=...)` lambda, same-file function (matched by name) or `self.<method>` of the enclosing class; nested functions included. Parsed with `ast`; a call counts only when its module was imported and is not shadowed by a handler parameter | `time.time()`, `monotonic()`, `perf_counter()` (and `_ns`), `datetime.now()`, `utcnow()`, `today()`, `date.today()` | `random.*` except a seeded `random.Random(seed)`, `secrets` generators (`token_*`, `randbelow`, `randbits`, `choice`, `SystemRandom`), `uuid.uuid1()`, `uuid4()`, `os.urandom()` | `context.clock.now()`, `context.random.next()` |
| Rust | `impl CommandHandler for` bodies, free `fn`s taking a `CommandContext`, closures with a `CommandContext`-typed parameter; methods of other `impl` blocks are skipped | `SystemTime::now()`, `Instant::now()`, `Utc::now()`, `Local::now()`, `OffsetDateTime::now_utc()`/`now_local()` | `rand::random`, `rand::thread_rng`, `rand::rng`, `thread_rng()`, `Uuid::new_v4()`/`now_v1()`/`now_v7()`, `OsRng` | `context.clock().now()`, `context.random().next()` |
| C++ (`.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.hh`, `.hxx`) | Lambdas, functions and functor `operator()` whose parameters name `CommandContext` (parameter lists over 2000 characters are missed) | `std::chrono::*_clock::now()`, `std::time`, `time(nullptr)`, `clock_gettime`, `gettimeofday` | `std::rand()`, `rand()`, `std::random_device` | `context.clock->wall_ms()` (`steady_ms()` for durations), `context.random->next()` |

**UI folders:** `components/`, `ui/` and `views/`, plus `app/` for `afd-no-direct-fetch` and `app/pages/` for `afd-layer-imports`. They are whole folder names on the path from the project root: the nearest folder above the file with `.git`, `botcore.toml` or `[tool.botcore]` in `pyproject.toml`. Without one, the path starts at the linted folder's own name.

**Skipped directories** (names below the linted folder; those above it don't count): `node_modules`, `.venv`, `__pycache__`, `.git`, `dist`, `build`, `target`, `.pytest_cache`, `.claude`, `.agent`, `chrome-profile`

**Options:** `exclude_story_test_files`, `rule_path_excludes` (rule id → path substrings) and `rule_severity_overrides` (rule id → `"error"`, `"warning"` or `"off"`) pass through to `AFDLinter`; unset options keep the linter's defaults. An unknown rule id or severity returns `INVALID_INPUT`; an unsupported option returns `UNSUPPORTED_OPTION`.

**Returns:** `{ passed, files_checked, error_count, warning_count, issues[], suppressed: { total, by_rule, by_reason } }`. `reasoning` appends `(N suppressed)` when anything was suppressed, so "0 errors" from a clean tree can be told apart from "0 errors" because findings were suppressed.

### `alfred parity` — Cross-Language API Surface, Wire-Shape and Contract-Version Sync

Three checks.

**Name parity** compares public exports across the TypeScript, Python, Rust and C++ entry points to detect API drift.

| Entry Point | Source |
|-------------|--------|
| TypeScript | `packages/core/src/index.ts`: `export { a, b as c } from`, `export type { }`, inline `type`, `export * from` (followed into the module), `export * as ns`, and direct `export function/const/class/interface/type/enum` declarations; comments ignored |
| Python | `python/src/afd/__init__.py`: `__all__` read with `ast`, including `__all__ +=`, `.extend()`, `.append()` and `__all__ + [...]` |
| Rust | `packages/rust/src/lib.rs`: `pub use` in every form (single items, groups, nested groups, `self`, `as` aliases, `*` followed into the module) and top-level `pub fn/struct/enum/trait/type/const/static`; `pub(crate)`, `#[cfg(test)]` and items inside blocks ignored |
| C++ | `packages/cpp/include/afd/afd.hpp`, following `#include "afd/..."`: declarations directly in `namespace afd` (classes, structs, enums, `using` aliases, `constexpr` constants, free functions); a nested public namespace such as `afd::error_codes` counts as one export; `afd::detail`, class members, function bodies, comments, string contents and preprocessor lines ignored; C++ idioms with no TypeScript counterpart (`to_json`, `Json`, `Expected`, the version constants) skipped |

- TypeScript is treated as the **source of truth**
- Normalizes naming (camelCase → snake_case) for cross-language comparison
- Filters out TS-only platform utilities (`exec`, path/OS helpers, connectors)
- Skips version-related exports (`__version__`, `VERSION`, `is_native`, `is_wasm`) and the contract version constants (`AFD_CONTRACT_VERSION`, `CONTRACT_VERSION`, `contract_version`), which the contract-version check compares by value

**Wire shapes** checks the golden fixtures in `spec/wire/*.json` (see `spec/wire/README.md`): each must be valid JSON and be referenced by name in all four round-trip suites (`packages/server/src/wire-fixtures.test.ts`, `python/tests/test_wire_fixtures.py`, `packages/rust/tests/wire_fixtures.rs`, `packages/cpp/tests/wire_fixtures_test.cpp`). An uncovered fixture, a missing suite, or a missing `spec/wire` is a gap.

**Contract version** reads `spec/VERSION` (see `spec/CHANGELOG.md`) and the constant each language declares: `AFD_CONTRACT_VERSION` in `packages/core/src/contract.ts`, `CONTRACT_VERSION` in `python/src/afd/core/contract.py` (read with `ast`) and `packages/rust/src/lib.rs`, and `contract_version` in `packages/cpp/cmake/version.hpp.in`. Comments are ignored. A missing `spec/VERSION`, a constant that is not found, and a constant that differs each count as one gap.

- `total_gaps` = `name_gaps` + `wire_fixtures.gaps` + `contract_version.gaps`; the CLI exits 1 when it is above zero
- Confidence = `1.0 - total_gaps / (TS exports + fixtures × 4 + 4)`
- `tests/test_parity.py::test_parity_on_real_repo` holds the repo to budgets: no uncovered fixture, every contract constant equal to `spec/VERSION`, core exports found in every language, and `missing_from_python` / `missing_from_rust` / `missing_from_cpp` no larger than `NAME_GAP_BUDGET` (lower the budget when a gap closes)

**Returns:** `{ counts, missing_from_python[], missing_from_rust[], missing_from_cpp[], missing_from_typescript[], extra_in_*[], name_gaps, wire_fixtures: { fixtures[], suites, missing_suites[], invalid_fixtures[], uncovered{}, gaps }, contract_version: { spec_file, expected, sources{}, versions{}, missing[], mismatched[], gaps }, total_gaps }`

### `alfred quality` — Command Description Quality

Scans `defineCommand()` (TypeScript) and `@server.command()` / `define_command()` (Python) definitions for description quality issues.

- TypeScript: a comment-aware scanner handles generic calls (`defineCommand<In, Out>({...})`), nested objects before `description` (`expose: { mcp: true }`), any quoting and escapes (`"Don't"`), templates without `${}` and `+` concatenation. Only the definition's top-level `name` and `description` count; calls in comments are ignored.
- Python: definitions are read with `ast` (keyword or positional `name`/`description`), so docstring examples are ignored.
- The walk prunes `node_modules`, `.venv`, `dist` and the other `AFDLinter.SKIP_DIRS`, and matches the skip path patterns (`.claude/`, ...) relative to the scanned root.

| Check | Rule | Threshold |
|-------|------|-----------|
| Too short | `description-too-short` | < 10 characters |
| Too long | `description-too-long` | > 300 characters (a `warning`; not counted in `issue_count`) |
| Non-imperative | `not-imperative` | Doesn't start with a recognized verb |
| Near-duplicate | `near-duplicate` | > 80% word overlap between descriptions |

Recognized imperative verbs include: get, list, create, update, delete, validate, search, export, import, analyze, check, run, build, test, deploy, start, stop, generate, sync, resolve, compile, install, configure, and ~25 more.

**Returns:** `{ commands_scanned, typescript_commands, python_commands, issue_count, warning_count, issues[] }`. Each issue carries a `severity` (`error` or `warning`); `issue_count` counts errors only, so warnings never fail the quality verdict.

### `alfred result-guards` — No Silent Early Returns on `CommandResult` in Tests

Re-derived under MIT from Lushly's `scripts/check-test-result-guards.mjs` (owner decision 2026-11-16, #2833). Scans JavaScript/TypeScript (`*.test.*`, `*.spec.*`) and Python (`test_*.py`, `*_test.py`) test files for bare early returns guarded on `CommandResult` properties (`.success`, `.data`, `.error`, or `error`), which allow a test to pass without asserting when a command fails.

- TypeScript/JavaScript: comment-, string-, template- and regex-aware scanner checks `if (...) return;` and braced `if (...) { ... return; }` blocks that lack an assertion or `throw` (non-empty returns such as `return false`, `return 'ok'`, or `return expect(...)`, and returns inside nested callbacks, are ignored).
- Python: `ast`-based scanner checks bare `return` and `return None` inside `test_*` functions (and `class Test*` methods), ignoring non-test helpers, nested function definitions, explicit `assert`/`raise`/`fail`, and non-`None` return values.
- Rule id: `no-result-guard-early-return`.

**Returns:** `{ verdict, passed, files_checked, violation_count, violations[], scan_error_count, scan_errors[] }` plus an actionable `suggestion` (and `CommandResult.suggestions`) when failing or unavailable.

### `alfred error-contracts` — Command Error Contract Verification

Re-derived under MIT from Lushly's `scripts/check-command-error-contracts.mjs` (owner decision 2026-11-16, #2833). Scans non-test TypeScript (`defineCommand`, `defineCommandWithSchema`) and Python (`@server.command`, `define_command`) command definitions that declare an `errors` list and verifies that every error code returned by the handler (including transitively through file-local helper functions, while ignoring `success(...)` payloads) is declared in `errors` or is an AFD framework code.

- Universal framework codes allowed automatically: `VALIDATION_ERROR`, `INTERNAL_ERROR`, `COMMAND_EXECUTION_ERROR`.
- Option-implied framework codes allowed automatically: `APPROVAL_REQUIRED` / `APPROVAL_UNAVAILABLE` when `approval` is active; `CONFIRMATION_REQUIRED` / `CONFIRMATION_DECLINED` when `confirmationMode`/`confirmPrompt` is set; `OUTPUT_VALIDATION_ERROR` when `output`/`output_schema` is set; `OUTPUT_BUDGET_EXCEEDED` when `outputBudget`/`output_budget` is set; `IDEMPOTENCY_KEY_REUSED` / `IDEMPOTENCY_IN_PROGRESS` / `OUTCOME_UNKNOWN` when `idempotency` is `'keyed'`.
- Rule id: `undeclared-error-code`.
- Static-analysis boundaries: follows file-local and repo-local relative imported helpers (within the workspace containment boundary) and resolves string/array/object constants, while ignoring `success(...)` payloads, string literals, and non-AFD calls (such as `logger.error(...)`). Unreadable/unparseable files or empty scans return `verdict: "unavailable"` rather than `"passed"`.

**Returns:** `{ verdict, passed, commands_checked, typescript_commands, python_commands, violation_count, violations[], scan_error_count, scan_errors[] }` plus an actionable `suggestion` (and `CommandResult.suggestions`) when failing or unavailable.

---

## MCP Server

Uses Botcore's `create_host_mcp_server()` factory (backed by `afd.server.create_server`) and Alfred's `build_alfred_host()`:

| Tool | Description |
|------|-------------|
| `afd-discover`, `afd-detail`, `afd-call`, `afd-batch`, `afd-pipe` | Standard AFD meta-tools for discovery, schemas (with each command's `effect:*` tags), execution, batches and pipelines |

Reference documentation by topic is the `info_docs` command (`afd-call` with `{"command": "info_docs", "input": {"topic": "..."}}`), and Alfred's whole catalog, with each command's applicability, tool availability and policy, is `info_catalog`. The `alfred-start`, `alfred-docs` and `alfred-call` aliases were retired with Botcore's (#2505).

---

Managed inspection rejects declared writers and subprocesses before execution. Raw Python requires explicit `--raw-python --profile trusted-local`; trusted local code is not a sandbox. See README.md for target resolution, capabilities, quality verdicts, required check plans and the approved npm controller binding.

## Plugin System

`AlfredPlugin` implements botcore's plugin interface and auto-registers via the `botcore.plugins` entry point:

```toml
[project.entry-points."botcore.plugins"]
alfred = "alfred.plugin:AlfredPlugin"
```

Registers 5 legacy commands + inline docs. No custom configuration schema. This plugin is deliberately not admitted to managed inspection (`host_context_safe = False`); managed AFD commands use contextual wrappers.

---

## Project Structure

```
alfred/
├── pyproject.toml
├── AGENTS.md
├── src/alfred/
│   ├── __init__.py         # Package init, version
│   ├── cli.py              # Managed catalog/call CLI plus lint/parity/quality/result-guards/error-contracts/measures
│   ├── host.py             # Per-worktree host, targets, scoped AFD checks and plans
│   ├── measures.py         # Health 1.0 trend measures extractor and writer
│   ├── release_controller.py # Approved root npm fragment/version binding
│   ├── npm_fragments.mjs   # Static structured-stdin fragment bridge
│   ├── plugin.py           # BotCorePlugin (auto-discovered)
│   ├── mcp_server.py       # MCP server entry point
│   ├── linter/
│   │   ├── __init__.py     # Re-exports AFDLinter, LintIssue, LintResult, Severity, Language
│   │   ├── ambient.py      # Ambient time/randomness scanners (Python, Rust, C++)
│   │   ├── linters.py      # AFDLinter multi-language architecture linter
│   │   └── ts_scan.py      # TypeScript source masking, handler span and command-name scanner
│   └── commands/
│       ├── __init__.py             # Re-exports all commands
│       ├── _error_contracts_ts.py  # TypeScript/JS parser for alfred_error_contracts
│       ├── error_contracts.py      # alfred_error_contracts — declared vs returned error codes
│       ├── lint.py                 # alfred_lint — architecture compliance
│       ├── parity.py               # alfred_parity — cross-language sync
│       ├── quality.py              # alfred_quality — description quality
│       └── result_guards.py        # alfred_result_guards — no silent early returns in tests
└── tests/
    ├── test_error_contracts.py # Error contract tests (red/green/control + real repo)
    ├── test_lint.py            # Lint command tests
    ├── test_linters.py         # AFDLinter rule, calibration and suppression tests
    ├── test_measures.py        # Health 1.0 measures & CLI workspace-write guards
    ├── test_parity.py          # Parity tests
    ├── test_quality.py         # Description quality tests
    └── test_result_guards.py   # Result guard tests (red/green/control)
```

**Tests:** Run the complete Alfred suite from this repository; full-repository parity and quality checks must run alongside disposable release-controller fixtures. Native Node/pnpm dependencies are required for those fixtures.

---

## Dependencies

- **Core:** `lushly-botcore>=0.6.0`, `afd>=0.8.0`, `click>=8.0`, `rich>=13.0`
- **MCP:** `lushly-botcore[mcp]`
- **Python:** ≥3.11

In development, `[tool.uv.sources]` installs `afd` from the repo's `python/` directory (editable), so
`uv run alfred` and `uv run pytest` run against the same, current `afd` code, and `uv.lock` records
that path instead of a PyPI release. The source is uv-only: a built alfred wheel still requires
`afd>=0.2.0` and installs `afd` from PyPI.

---

## Key Patterns

- All commands are **async** functions returning `CommandResult[dict]`
- Uses `success()` and `error()` from `afd.core.result`
- Every error includes `suggestion=` for agent recovery
- CLI exits with code 1 on failures (CI-compatible)
- Managed entry points require an explicit workspace and resolve paths inside the selected target; legacy bare Python functions retain their historical cwd default
