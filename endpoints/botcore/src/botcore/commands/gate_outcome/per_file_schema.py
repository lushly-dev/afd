"""Schema validation, ranking, tracked test-file discovery, and threshold loading for
per-test-file gate outcome reporting (`lushly-dev/afd#5971`).

Each `test-files` line records per-test-file execution outcomes and durations for one CI job/check
attempt or one local `pnpm verify` run. Only validated repo-relative paths, finite non-negative
seconds (or null when untimed), and fixed-enum outcomes are kept; unknown fields are stripped so
no log output, prose, or branch names can enter a shared record.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import tomllib
from pathlib import Path

from pydantic import ValidationError

from botcore.commands.disk.git import GitError, git_out
from botcore.commands.gate_outcome.checks import default_ref, toplevel
from botcore.commands.gate_outcome.main import GIT_SECONDS
from botcore.commands.gate_outcome.pairs_diff import normalize_repo_path
from botcore.commands.gate_outcome.record import parse_time, repo_path_ok
from botcore.commands.gate_outcome.units import SKIP, named_test
from botcore.config import (
    DEFAULT_COSTLY_MINUTES_PER_WEEK,
    DEFAULT_QUIET_MIN_RUNS,
    GateOutcomeConfig,
    config_table,
)

TEST_FILES_RULES = 1
TEST_FILE_OUTCOMES = ("passed", "failed", "skipped", "unknown")
MAX_TEST_FILES_PER_LINE = 2000

_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_DIGEST24 = re.compile(r"[0-9a-f]{24}")
_NAME_MAX = 300
_CHECK_MAX = 3 * 300 + 2 * 4000
_FIXTURE_DIRS = frozenset({"fixture", "fixtures", "__fixtures__", "__snapshots__"})
_TEST_CODE_EXTS = (
    ".py",
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".rs",
    ".c",
    ".cc",
    ".cpp",
    ".cxx",
    ".h",
    ".hpp",
)
_SUPPORT_FILE = re.compile(
    r"^(?:conftest\.py|__init__\.py|index\.[^.]+|setup\.[^.]+|helpers?\.[^.]+|utils?\.[^.]+|"
    r"types\.[^.]+|mocks?\.[^.]+|factories\.[^.]+|constants\.[^.]+)$",
    re.IGNORECASE,
)
_IGNORED_TEST_NAME = re.compile(r"\.d\.[cm]?ts$|\.stories\.[^.]+$", re.IGNORECASE)


def file_runs_id(source: str, scope: str, where: str, run_key: str) -> str:
    """Deterministic record id for one run's per-test-file timing line."""
    raw = json.dumps([source, scope, where, run_key], separators=(",", ":"), ensure_ascii=False)
    return f"test-files:{source}:{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:24]}"


def _seconds_ok(value: object) -> bool:
    if value is None:
        return True
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
        and 0 <= value < 10**6  # noqa: PLR2004
    )


def _run_ok(value: object, source: str) -> bool:
    if source == "ci":
        return type(value) is int and value >= 1
    return isinstance(value, str) and _UUID.fullmatch(value) is not None


def _text_ok(value: object, limit: int) -> bool:
    return isinstance(value, str) and 0 < len(value) <= limit and _CONTROL.search(value) is None


def checked_test_files(line: dict, base: dict) -> dict | None:  # noqa: PLR0911
    """Validate a `test-files` line, stripping unknown fields. Returns None if invalid."""
    source = line.get("source")
    if source not in ("ci", "local"):
        return None
    prefix = f"test-files:{source}:"
    ident = base["id"]
    if not ident.startswith(prefix) or not _DIGEST24.fullmatch(ident.removeprefix(prefix)):
        return None
    workflow, check, where = line.get("workflow"), line.get("check"), line.get("where")
    if not _text_ok(workflow, _NAME_MAX) or not _text_ok(where, 60):
        return None
    if check is not None and not _text_ok(check, _CHECK_MAX):
        return None
    run, attempt = line.get("run"), line.get("attempt")
    if not _run_ok(run, source):
        return None
    if source == "ci":
        if where == "local" or not (type(attempt) is int and attempt >= 1):
            return None
        run_key = f"{run}:{attempt}"
    else:
        if where != "local" or attempt is not None:
            return None
        run_key = str(run)
    assert isinstance(workflow, str) and isinstance(where, str)
    scope = check if isinstance(check, str) else workflow
    if ident != file_runs_id(source, scope, where, run_key):
        return None
    started = line.get("started")
    if parse_time(started) is None:
        return None
    raw_files = line.get("files")
    if not isinstance(raw_files, list) or len(raw_files) > MAX_TEST_FILES_PER_LINE:
        return None
    kept_files: list[list] = []
    seen_paths: set[str] = set()
    for entry in raw_files:
        if not (isinstance(entry, list) and len(entry) == 3):  # noqa: PLR2004
            return None
        path, seconds, outcome = entry
        if not repo_path_ok(path) or not _seconds_ok(seconds) or outcome not in TEST_FILE_OUTCOMES:
            return None
        assert isinstance(path, str)
        if path in seen_paths:
            return None
        seen_paths.add(path)
        kept_files.append([path, None if seconds is None else round(float(seconds), 3), outcome])
    return {
        **base,
        "source": source,
        "run": run,
        "attempt": attempt,
        "workflow": workflow,
        "check": check,
        "where": where,
        "started": started,
        "files": kept_files,
    }


def file_runs_rank(line: dict) -> tuple[int, int]:
    """More timed files outranks fewer; ties break on total files recorded."""
    files = line.get("files") or []
    timed = sum(1 for entry in files if entry[1] is not None)
    return (timed, len(files))


def _is_tracked_test_file(path: str) -> bool:
    norm = normalize_repo_path(path)
    parts = norm.split("/")
    name = parts[-1]
    if not name.lower().endswith(_TEST_CODE_EXTS):
        return False
    if _IGNORED_TEST_NAME.search(name) or _SUPPORT_FILE.match(name):
        return False
    if any(seg in SKIP or seg in _FIXTURE_DIRS for seg in parts[:-1]):
        return False
    return named_test(norm)


def tracked_test_files(root: Path, commit: str | None = None) -> tuple[list[str], str | None]:
    """Tracked test files at `commit` (default: default branch tip), or an error message."""
    if commit is None:
        found = default_ref(root)
        if found is None:
            return [], "the checkout has no default branch (origin's HEAD, origin/main or main)"
        commit = found[1]
    try:
        listed = git_out(root, "ls-tree", "-r", "-z", "--name-only", commit, timeout=GIT_SECONDS)
    except GitError as exc:
        return [], f"the tracked test files could not be listed: {exc}"
    paths = sorted(
        normalize_repo_path(p) for p in listed.split("\0") if p and _is_tracked_test_file(p)
    )
    return paths, None


def _config_unparsed(top: Path) -> str | None:
    for name in ("pyproject.toml", "botcore.toml"):
        path = top / name
        try:
            data = tomllib.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            continue
        except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError):
            return name
        if name == "pyproject.toml" and "botcore" not in data.get("tool", {}):
            continue
        return None
    return None


def file_cost_thresholds(
    root: Path,
    *,
    costly_minutes_per_week: float | None = None,
    quiet_min_runs: int | None = None,
) -> tuple[float, int, str, list[str]]:
    """Resolve costly-and-quiet limits from overrides, `[gate_outcome]` config, or defaults."""
    top = toplevel(root)
    warnings: list[str] = []
    cfg_cost, cfg_runs, from_config = DEFAULT_COSTLY_MINUTES_PER_WEEK, DEFAULT_QUIET_MIN_RUNS, False
    broken = _config_unparsed(top)
    if broken:
        warnings.append(
            f"{broken} does not parse: using stated defaults for costly-and-quiet limits "
            f"({cfg_cost} min/week, {cfg_runs} runs)"
        )
    else:
        raw_cfg = config_table(top)
        if "gate_outcome" in raw_cfg:
            table = raw_cfg["gate_outcome"]
            try:
                cfg = GateOutcomeConfig.model_validate(table)
                cfg_cost, cfg_runs = cfg.costly_minutes_per_week, cfg.quiet_min_runs
                from_config = isinstance(table, dict) and (
                    "costly_minutes_per_week" in table or "quiet_min_runs" in table
                )
            except ValidationError as exc:
                first = exc.errors()[0]
                warnings.append(
                    f"botcore.toml's [gate_outcome] is not valid ({first['msg']}): using stated "
                    f"defaults ({cfg_cost} min/week, {cfg_runs} runs)"
                )
    if costly_minutes_per_week is not None or quiet_min_runs is not None:
        source = "override"
    elif from_config:
        source = "botcore.toml"
    else:
        source = "default"
    final_cost = float(costly_minutes_per_week) if costly_minutes_per_week is not None else cfg_cost
    final_runs = quiet_min_runs if quiet_min_runs is not None else cfg_runs
    return final_cost, final_runs, source, warnings
