"""Extract per-test-file execution outcomes and durations from CI job logs (`lushly-dev/afd#5971`).

Reads standard runner lines from Vitest, pytest (verbose/summary and `--durations`), Playwright,
`node --test`, and `cargo test` after stripping GitHub Actions timestamps and ANSI escapes.
Returns only validated repo-relative paths, non-negative finite seconds (or None when untimed),
and fixed-enum outcomes (`passed`, `failed`, `skipped`). Never returns raw log text.
"""

from __future__ import annotations

import re

from botcore.commands.gate_outcome.pairs_diff import normalize_repo_path
from botcore.commands.gate_outcome.per_file_schema import (
    MAX_TEST_FILES_PER_LINE,
    TEST_FILES_RULES,
    file_runs_id,
)
from botcore.commands.gate_outcome.record import checked, repo_path_ok

_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_STAMP = re.compile(r"^\ufeff?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?")
_PNPM = re.compile(r"^([^\s/]+/\S*) [\w:.-]+: ")

_DUR_TOKEN = r"([0-9]+(?:\.[0-9]+)?)\s*(ms|s)"
# Vitest file summary lines:
# `✓ src/a.test.ts (5 tests) 123ms` or `❯ |proj| src/b.test.ts (1 failed) 1.2s`
_VITEST_FILE = re.compile(
    r"^\s*([✓✔√×✗✖❯↓⊘-])\s+(?:\|[^|]+\|\s+)?(\S+\.[cm]?[jt]sx?)\s+\(([^)]+)\)"
    rf"(?:\s+{_DUR_TOKEN})?\s*$"
)
_VITEST_PARENS = re.compile(r"\b(?:tests?|failed|skipped|passed)\b")
# Pytest verbose/summary & `--durations` rows
_PYTEST_DUR = re.compile(
    r"^\s*([0-9]+(?:\.[0-9]+)?)s\s+(?:call|setup|teardown)\s+([^\s:]+?\.py)(?:::|$)"
)
_PYTEST_STATUS_POST = re.compile(r"^([^\s:]+?\.py)::\S+\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL)\b")
_PYTEST_STATUS_PRE = re.compile(
    r"^(PASSED|FAILED|ERROR|SKIPPED|XFAIL)\s+(?:\[\d+\]\s+)?([^\s:]+?\.py)(?:::\S+)?(?:\s|$)"
)
# Playwright list reporter rows
_PLAYWRIGHT_ROW = re.compile(
    r"^\s*([✓✔✘✗✖×-])\s+(?:\d+\s+)?\[[^\]]+\]\s*›\s*([^\s:]+\.[cm]?[jt]sx?):\d+:\d+\s*›(.*)$"
)
_END_DUR = re.compile(rf"\({_DUR_TOKEN}\)\s*$")
# node --test file-level lines: `✔ scripts/foo.test.mjs (123.4ms)`
_NODE_FILE = re.compile(
    r"^\s*([✔✓✖✗×])\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s+"
    rf"\({_DUR_TOKEN}\)\s*$"
)
# Cargo test binary banner and summary line
_CARGO_RUNNING = re.compile(r"^\s*Running (?:unittests )?(\S+\.rs)\s+\(")
_CARGO_RESULT = re.compile(r"^test result:\s+(ok|FAILED)\.")
_CARGO_FINISHED = re.compile(r"finished in\s+([0-9]+(?:\.[0-9]+)?)s\s*$")

_OUTCOME_RANK = {"skipped": 0, "passed": 1, "failed": 2}


def _to_seconds(amount: str | None, unit: str | None) -> float | None:
    if amount is None or unit is None:
        return None
    val = float(amount)
    return round(val / 1000.0 if unit == "ms" else val, 3)


def _merge_outcome(current: str | None, incoming: str) -> str:
    if current is None:
        return incoming
    return incoming if _OUTCOME_RANK[incoming] > _OUTCOME_RANK[current] else current


def _pytest_outcome(status: str) -> str:
    if status in ("FAILED", "ERROR"):
        return "failed"
    return "skipped" if status in ("SKIPPED", "XFAIL") else "passed"


def extract_test_file_runs(log_text: str) -> list[list]:  # noqa: C901, PLR0912
    """Parse per-test-file `[path, seconds | None, outcome]` entries from a CI job log."""
    if not log_text:
        return []
    outcomes: dict[str, str] = {}
    seconds: dict[str, float] = {}
    cargo_file: str | None = None

    def _record(raw_path: str, outcome: str | None, took: float | None) -> None:
        path = normalize_repo_path(raw_path)
        if not repo_path_ok(path):
            return
        if outcome is not None:
            outcomes[path] = _merge_outcome(outcomes.get(path), outcome)
        if took is not None and 0.0 <= took < 10**6:  # noqa: PLR2004
            seconds[path] = round(seconds.get(path, 0.0) + took, 3)

    for raw in log_text.splitlines():
        line = _ANSI.sub("", _STAMP.sub("", raw)).rstrip()
        package = None
        if prefix := _PNPM.match(line):
            package, line = prefix[1], line[prefix.end() :]
        within = f"{package}/" if package else ""

        if m := _CARGO_RUNNING.match(line):
            cargo_file = f"{within}{m[1]}"
            continue
        if cargo_file is not None and (m := _CARGO_RESULT.match(line)):
            fin = _CARGO_FINISHED.search(line)
            _record(
                cargo_file,
                "passed" if m[1] == "ok" else "failed",
                float(fin[1]) if fin is not None else None,
            )
            cargo_file = None
            continue
        if (m := _VITEST_FILE.match(line)) and _VITEST_PARENS.search(m[3]):
            mark, fpath, amt, unit = m[1], m[2], m[4], m[5]
            end = (
                "passed"
                if mark in ("✓", "✔", "√")
                else ("skipped" if mark in ("↓", "⊘", "-") else "failed")
            )
            _record(f"{within}{fpath}", end, _to_seconds(amt, unit))
            continue
        if m := _PYTEST_DUR.match(line):
            _record(f"{within}{m[2]}", None, float(m[1]))
            continue
        if m := _PYTEST_STATUS_POST.match(line):
            _record(f"{within}{m[1]}", _pytest_outcome(m[2]), None)
            continue
        if m := _PYTEST_STATUS_PRE.match(line):
            _record(f"{within}{m[2]}", _pytest_outcome(m[1]), None)
            continue
        if m := _PLAYWRIGHT_ROW.match(line):
            mark, fpath, tail = m[1], m[2], m[3]
            dur = _END_DUR.search(tail)
            amt, unit = (dur[1], dur[2]) if dur is not None else (None, None)
            end = "passed" if mark in ("✓", "✔") else ("skipped" if mark == "-" else "failed")
            _record(f"{within}{fpath}", end, _to_seconds(amt, unit))
            continue
        if m := _NODE_FILE.match(line):
            mark, fpath, amt, unit = m[1], m[2], m[3], m[4]
            end = "passed" if mark in ("✔", "✓") else "failed"
            _record(f"{within}{fpath}", end, _to_seconds(amt, unit))

    files: list[list] = []
    for path in sorted(outcomes.keys() | seconds.keys()):
        if len(files) >= MAX_TEST_FILES_PER_LINE:
            break
        files.append([path, seconds.get(path), outcomes.get(path, "passed")])
    return files


def build_job_test_files_line(
    run: dict, job_name: str, log_text: str, existing: dict[str, dict], at: str
) -> dict | None:
    """Build a validated `test-files` record line from one CI job log, or None if unchanged."""
    files = extract_test_file_runs(log_text)
    if not files:
        return None
    wf_file = run["workflow"].rsplit("/", 1)[-1]
    scope = f"{wf_file} / {job_name}"
    ident = file_runs_id("ci", scope, run["event"], f"{run['run']}:{run['attempt']}")
    held = existing.get(ident)
    if held is not None and held.get("files") == files and held.get("v", 0) >= TEST_FILES_RULES:
        return None
    return checked(
        {
            "id": ident,
            "kind": "test-files",
            "v": TEST_FILES_RULES,
            "at": at,
            "source": "ci",
            "run": run["run"],
            "attempt": run["attempt"],
            "workflow": run["workflow"],
            "check": scope,
            "where": run["event"],
            "started": run.get("started") or run.get("created"),
            "files": files,
        }
    )
