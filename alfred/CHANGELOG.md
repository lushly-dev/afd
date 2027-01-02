# Changelog

## Unreleased

- In direct Python calls, `alfred_quality` now reports `NOT_FOUND` for missing paths and checks individual source files. On a single file, `alfred_error_contracts` now follows sibling imports by default so it can flag undeclared errors from helpers (#6790).
- `alfred_lint` decides what is UI code from the path below the project root (the nearest folder with `.git` or Botcore configuration), so a checkout below `ui/` no longer gets UI rules on every file. It compares whole folder names (`gui/` and `web-components/` are not UI folders). The Python function also accepts a single file as `path`; the CLI and MCP still take folders only (#5816).
- `alfred_lint` checks a folder that itself sits below a skipped name, such as a checkout in `.claude/worktrees/`. It read no files there and passed (#5727).
- The multi-language linter (`AFDLinter`, `ambient`, `ts_scan`) moved from `afd.lushx_ext` into `alfred.linter`; Alfred no longer depends on `afd` for linting (#1759).

- `alfred_parity`'s vector coverage counts a TypeScript suite that loads a vector file through the shared loader (`loadVectors`, imported from `packages/core/test-support/vectors.ts` under any name, called with the file's name, `.json` optional) as loading it (#3156).
- `alfred_parity`'s vector check counts a Rust suite that loads a file through the shared `spec_vectors::load` (`packages/rust/tests/spec_vectors/mod.rs`, #3156), while that module reads and parses the path itself.
- Add `alfred_result_guards` (`alfred result-guards`) to detect silent early returns guarded on `CommandResult` properties (`.success`, `.data`, `.error` / `error`) in JavaScript/TypeScript and Python test files, and `alfred_error_contracts` (`alfred error-contracts`) to verify TypeScript and Python command handlers only return error codes declared in their `errors` list (plus AFD universal and option-implied framework codes). Both are re-derived under MIT from Lushly's checks (owner decision 2026-11-16, #2833) and wired into the managed host, CLI, check plans, Health 1.0 measures, and legacy Botcore plugin.
- A command called in its other spelling (`dev-lint` for `dev_lint`), which Botcore's host now resolves, gets the same target selection, `.md` suffix and `TARGET_REQUIRED` guard as its registered name.
- `alfred_parity`'s vector coverage counts a Python suite that loads a vector file through the shared loader (`from tests.vector_support import load`, then `load("<file>.json")`) as loading it (#3156).
- `alfred_quality` reports `description-too-long` above 300 characters (was 120) as a `warning` that does not count toward `issue_count`; each issue carries a `severity` and the result adds `warning_count`.

## 0.2.0

- Add one Alfred command host shared by CLI, MCP and AFD DirectClient, with explicit worktree/package/area selection and discoverable command effects and applicability.
- Add native development, workspace, documentation, specification and skill commands alongside the established AFD lint, parity and quality checks. AFD architectural rules remain scoped to AFD packages and integrations.
- Preserve execution success separately from quality verdicts. Required plans fail for skipped, unavailable, errored and failing checks.
- Bind npm fragment operations to the approved AFD root controller and route consume through the selected-unit version controller. Other projects retain their own release protocols.
- Require explicit CLI/MCP workspace selection. Keep lint/parity/quality aliases and provide structured `alfred-call`; raw Python requires explicit trusted-local opt-in.
- Validate AFD skill projections through the shared read-only profile checker while retaining native skill behavior for external projects.
- Require Botcore 0.6 for the opt-in host API. Preserve normal wheel dependencies and local AFD/Botcore development sources. Source import does not authorize publication.
