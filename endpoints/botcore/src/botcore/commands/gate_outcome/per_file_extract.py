"""Extract per-test-file execution outcomes and durations from CI job logs (`lushly-dev/afd#5971`).

Reads standard runner lines from Vitest, pytest (verbose/summary and `--durations`), Playwright,
`node --test`, and `cargo test` after stripping GitHub Actions timestamps and ANSI escapes.
Returns only validated repo-relative paths, non-negative finite seconds (or None when untimed),
and fixed-enum outcomes (`passed`, `failed`, `skipped`). Never returns raw log text.
"""

from __future__ import annotations

import re
from datetime import timedelta

from botcore.commands.gate_outcome.pairs_diff import normalize_repo_path
from botcore.commands.gate_outcome.per_file_schema import (
    MAX_TEST_FILES_PER_LINE,
    TEST_FILES_RULES,
    file_runs_id,
)
from botcore.commands.gate_outcome.record import checked, repo_path_ok, stamp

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


PASSING_LOG_BUDGET = 25
NON_TEST_SAMPLE_LIMIT = 2
NON_TEST_TTL_DAYS = 7


def _all_seen_maps(record: object, state: dict, key: str) -> dict[str, object]:
    """Union a state dict across this machine and every published machine in `record.states`."""
    merged: dict[str, object] = {}
    states = getattr(record, "states", {})
    if isinstance(states, dict):
        for st in states.values():
            if isinstance(st, dict) and isinstance(st.get(key), dict):
                merged.update(st[key])
    local = state.get(key)
    if isinstance(local, dict):
        merged.update(local)
    return merged


def _merge_non_test_scopes(record: object, state: dict, cutoff: str) -> dict[str, dict]:
    """Union `non_test_job_names` across machines, keeping the highest valid `empty` count."""
    merged: dict[str, dict] = {}
    sources: list[dict] = []
    states = getattr(record, "states", {})
    if isinstance(states, dict):
        sources.extend(st for st in states.values() if isinstance(st, dict))
    sources.append(state)
    for st in sources:
        table = st.get("non_test_job_names")
        if not isinstance(table, dict):
            continue
        for scope, entry in table.items():
            if not isinstance(entry, dict):
                continue
            count = entry.get("empty")
            at = str(entry.get("at") or "")
            if not (isinstance(count, int) and count > 0 and at >= cutoff):
                continue
            prev = merged.get(scope)
            if prev is None or (count, at) > (int(prev["empty"]), str(prev["at"])):
                merged[scope] = {"empty": count, "at": at}
    return merged


def _passing_cutoffs(collection: object) -> tuple[str, str]:
    """Return `(checked_cutoff, non_test_cutoff)` using a fixed 7-day TTL for non-test scopes."""
    now = getattr(collection, "now")
    start = getattr(collection, "start")
    seven_days = now - timedelta(days=NON_TEST_TTL_DAYS)
    checked_cutoff = stamp(min(start - timedelta(days=1), seven_days))
    non_test_cutoff = stamp(seven_days)
    return checked_cutoff, non_test_cutoff


def _is_non_test_scope(entry: object, cutoff: str) -> bool:
    if not isinstance(entry, dict):
        return False
    count = entry.get("empty")
    at = str(entry.get("at") or "")
    return isinstance(count, int) and count >= NON_TEST_SAMPLE_LIMIT and at >= cutoff


def passing_test_file_jobs_left(
    record: object,
    state: dict,
    in_window: object,
    *,
    cutoff: str = "",
    retry_ready: object = None,
) -> list[tuple[dict, int, str]]:
    """Completed passing CI jobs in the window not yet checked for `test-files` lines.

    Unions `test_file_logs_checked` and `non_test_job_names` across all machines in
    `record.states`, skips non-success jobs (`skipped`/`cancelled`/failed), and respects
    exponential backoff on transient `unreadable` log errors.
    """
    seen_ids = _all_seen_maps(record, state, "test_file_logs_checked")
    non_test_scopes = _merge_non_test_scopes(record, state, cutoff)
    raw_retries = state.get("log_retries")
    retries: dict = raw_retries if isinstance(raw_retries, dict) else {}
    runs = getattr(record, "runs", {})
    steps_map = getattr(record, "steps", {})
    shapes = getattr(record, "shapes", {})
    test_files = getattr(record, "test_files", {})

    left: list[tuple[dict, int, str]] = []
    for run in runs.values():
        if not (callable(in_window) and in_window(run) and run["status"] == "completed"):
            continue
        steps = steps_map.get(f"steps:{run['run']}:{run['attempt']}")
        if steps is None or not steps.get("job_ids"):
            continue
        shape = shapes.get(steps.get("shape") or "")
        if shape is None:
            continue
        failed_places = {place for place, _ in steps.get("failed_jobs") or []}
        conclusions = steps.get("conclusions")
        wf_file = run["workflow"].rsplit("/", 1)[-1]
        for place, job_id in enumerate(steps["job_ids"]):
            if type(job_id) is not int or place >= len(shape["jobs"]) or place in failed_places:
                continue
            if isinstance(conclusions, list) and place < len(conclusions):
                job_end = conclusions[place][0] if isinstance(conclusions[place], list) else None
                if job_end != "success":
                    continue
            if str(job_id) in seen_ids:
                continue
            retry_entry = retries.get(str(job_id))
            if (
                isinstance(retry_entry, dict)
                and callable(retry_ready)
                and retry_ready(retry_entry, str(retry_entry.get("at") or "")) is None
            ):
                continue
            job_name = shape["jobs"][place][0]
            scope = f"{wf_file} / {job_name}"
            if _is_non_test_scope(non_test_scopes.get(scope), cutoff):
                continue
            ident = file_runs_id("ci", scope, run["event"], f"{run['run']}:{run['attempt']}")
            held = test_files.get(ident)
            if held is not None and held.get("v", 0) >= TEST_FILES_RULES:
                continue
            left.append((run, job_id, job_name))
    left.sort(
        key=lambda item: (item[0]["created"], item[0]["run"], item[0]["attempt"], item[1]),
        reverse=True,
    )
    return left


def passing_test_logs_left_count(collection: object, cutoff: str | None = None) -> int:
    """Count passing CI jobs in the window not yet checked for `test-files` lines."""
    non_test_cutoff = cutoff if cutoff is not None else _passing_cutoffs(collection)[1]
    return len(
        passing_test_file_jobs_left(
            getattr(collection, "record"),
            getattr(collection, "state"),
            getattr(collection, "in_window"),
            cutoff=non_test_cutoff,
            retry_ready=getattr(collection, "_asked_at"),
        )
    )


def collect_passing_test_file_logs(
    collection: object, cutoff: str | None = None, *, budget: int = PASSING_LOG_BUDGET
) -> int:
    """Best-effort bounded pass after CI pairing/paths to extract `test-files` from passing jobs."""
    from botcore.commands.gate_outcome.github import (
        NotFound,
        ServiceUnavailable,
        SourceUnreadable,
        Stop,
    )

    checked_cutoff, non_test_cutoff = (
        (cutoff, cutoff) if cutoff is not None else _passing_cutoffs(collection)
    )
    state: dict = getattr(collection, "state")
    checked_jobs = state.get("test_file_logs_checked")
    if not isinstance(checked_jobs, dict):
        checked_jobs = state["test_file_logs_checked"] = {}
    for key in [k for k, at in checked_jobs.items() if str(at) < checked_cutoff]:
        checked_jobs.pop(key, None)

    non_test = state.get("non_test_job_names")
    if not isinstance(non_test, dict):
        non_test = state["non_test_job_names"] = {}
    for key in [
        k
        for k, entry in non_test.items()
        if not isinstance(entry, dict) or str(entry.get("at") or "") < non_test_cutoff
    ]:
        non_test.pop(key, None)

    retries: dict = getattr(collection, "_log_retries")()
    record = getattr(collection, "record")
    in_window = getattr(collection, "in_window")
    asked_at = getattr(collection, "_asked_at")
    get_job_log = getattr(collection, "get_job_log")
    at_fn = getattr(collection, "_at")
    write_fn = getattr(collection, "_write")
    gh = getattr(collection, "gh")

    added_before: int = getattr(collection, "added")
    candidates = passing_test_file_jobs_left(
        record, state, in_window, cutoff=non_test_cutoff, retry_ready=asked_at
    )
    if not candidates or budget <= 0:
        return 0

    try:
        with gh.share(budget):
            for run, job_id, job_name in candidates:
                wf_file = run["workflow"].rsplit("/", 1)[-1]
                scope = f"{wf_file} / {job_name}"
                if _is_non_test_scope(non_test.get(scope), non_test_cutoff):
                    continue
                log_text, log_err = get_job_log(job_id)
                now_at = at_fn()
                if log_text is not None:
                    tf_line = build_job_test_files_line(
                        run, job_name, log_text, record.test_files, now_at
                    )
                    if tf_line is not None:
                        write_fn([tf_line])
                        non_test.pop(scope, None)
                    else:
                        prev = non_test.get(scope)
                        prev_empty = prev.get("empty", 0) if isinstance(prev, dict) else 0
                        non_test[scope] = {
                            "empty": (prev_empty if isinstance(prev_empty, int) else 0) + 1,
                            "at": now_at,
                        }
                    checked_jobs[str(job_id)] = now_at
                    retries.pop(str(job_id), None)
                elif log_err == "log-gone":
                    checked_jobs[str(job_id)] = now_at
                    retries.pop(str(job_id), None)
                elif log_err == "unreadable":
                    held_retry = retries.get(str(job_id))
                    tries = held_retry.get("tries") if isinstance(held_retry, dict) else 0
                    retries[str(job_id)] = {
                        "at": now_at,
                        "tries": (tries if type(tries) is int else 0) + 1,
                    }
    except (Stop, ServiceUnavailable, SourceUnreadable, NotFound):
        pass
    return int(getattr(collection, "added")) - added_before
