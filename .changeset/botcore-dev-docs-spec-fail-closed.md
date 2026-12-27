---
"lushly-botcore": patch
---

### Fixed

- **`dev-check-paths`** now matches exclude and allowlist globs against workspace-relative paths without letting `*` cross directories (while bare filename patterns still match at any depth), scans Python raw strings instead of skipping lines containing `r"` or `r'`, and excludes backslash-prefixed regex escapes such as `r"\d\d:\d\d"` from the Windows drive pattern (#6035).
- **`dev-check-coverage`** for Python writes pytest coverage JSON into an isolated temporary report directory and fails with `NO_COVERAGE_DATA` when pytest fails or writes no parseable metrics, instead of reading a stale `coverage.json` (#6035).
- **`dev-dead-code`** and **`dev-circular-imports`** fail closed with a `suggestion` when their underlying tools (`vulture`, `knip`, `cargo-udeps`, `madge`) are unavailable or fail while preserving findings output when tools report dead code, and Python import scanning resolves relative imports (`from .b import y`, `from . import b`, `from . import ATTR`, `from ..b import y`) (#6035).
- **`dev-check-deps`** (`staged_only=True`) compares staged `pyproject.toml` dependency declarations (including PEP 621, Poetry, `tool.uv.dev-dependencies` and `build-system.requires`) against `HEAD` via TOML parsing, skips comments and pip option flags in `requirements.txt`, and fails closed with a `suggestion` when `git`, `pip` or PyPI queries fail (#6035).
- **`docs-check-changelog`** and **`dev-check-lockfile`** pass `--relative` to `git diff --cached` so nested workspaces inside a larger repository match their own staged files, and fail closed with a `suggestion` when `git diff` fails (#6035).
- **`resolve_language`** walks up parent directories below the workspace root for language markers without letting a root marker override `config.language`, **`detect_package`** rejects sibling paths sharing a string prefix, **`spec-status`** and **`spec-validate`** resolve relative paths against the workspace, **`dev-lint`/`dev-test`/`dev-build`** honor explicit `language` without a workspace, **`dev-lint`** scopes `ruff`, `biome` and `clippy` to `package`, and `UNKNOWN_LINTER`/`UNKNOWN_TEST_RUNNER` include actionable suggestions (#6035).
