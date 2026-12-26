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
from dataclasses import dataclass
from datetime import datetime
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
    DEFAULT_PER_MERGE_BUDGET_MINUTES,
    DEFAULT_QUIET_MIN_RUNS,
    DEFAULT_SLOW_NEW_TEST_SECONDS,
    TEST_GROUPS,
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


@dataclass(frozen=True)
class TestFileSettings:
    """Resolved `[gate_outcome]` settings for items 1–5 (`#5971`)."""

    costly_minutes_per_week: float
    quiet_min_runs: int
    per_merge_budget_minutes: float
    slow_new_test_seconds: float
    test_groups: dict[str, list[str]]
    source: str
    warnings: list[str]


def test_file_settings(  # noqa: PLR0913 - settings resolution with optional overrides
    root: Path,
    *,
    costly_minutes_per_week: float | None = None,
    quiet_min_runs: int | None = None,
    per_merge_budget_minutes: float | None = None,
    slow_new_test_seconds: float | None = None,
) -> TestFileSettings:
    """Resolve all per-test-file report settings from overrides, `[gate_outcome]`, or defaults."""
    top = toplevel(root)
    warnings: list[str] = []
    cfg_cost = DEFAULT_COSTLY_MINUTES_PER_WEEK
    cfg_runs = DEFAULT_QUIET_MIN_RUNS
    cfg_budget = DEFAULT_PER_MERGE_BUDGET_MINUTES
    cfg_slow_new = DEFAULT_SLOW_NEW_TEST_SECONDS
    cfg_groups: dict[str, list[str]] = {}
    from_config = False
    broken = _config_unparsed(top)
    if broken:
        warnings.append(
            f"{broken} does not parse: using stated defaults for [gate_outcome] limits "
            f"({cfg_cost} min/week, {cfg_runs} runs, {cfg_budget} min budget, "
            f"{cfg_slow_new}s slow-new)"
        )
    else:
        raw_cfg = config_table(top)
        if "gate_outcome" in raw_cfg:
            table = raw_cfg["gate_outcome"]
            try:
                cfg = GateOutcomeConfig.model_validate(table)
                cfg_cost = cfg.costly_minutes_per_week
                cfg_runs = cfg.quiet_min_runs
                cfg_budget = cfg.per_merge_budget_minutes
                cfg_slow_new = cfg.slow_new_test_seconds
                cfg_groups = {
                    g: list(cfg.test_groups[g]) for g in TEST_GROUPS if g in cfg.test_groups
                }
                from_config = isinstance(table, dict) and any(
                    k in table
                    for k in (
                        "costly_minutes_per_week",
                        "quiet_min_runs",
                        "per_merge_budget_minutes",
                        "slow_new_test_seconds",
                        "test_groups",
                    )
                )
            except ValidationError as exc:
                first = exc.errors()[0]
                warnings.append(
                    f"botcore.toml's [gate_outcome] is not valid ({first['msg']}): using stated "
                    f"defaults ({cfg_cost} min/week, {cfg_runs} runs, {cfg_budget} min budget, "
                    f"{cfg_slow_new}s slow-new)"
                )
    has_override = any(
        v is not None
        for v in (
            costly_minutes_per_week,
            quiet_min_runs,
            per_merge_budget_minutes,
            slow_new_test_seconds,
        )
    )
    source = "override" if has_override else ("botcore.toml" if from_config else "default")
    return TestFileSettings(
        costly_minutes_per_week=(
            float(costly_minutes_per_week) if costly_minutes_per_week is not None else cfg_cost
        ),
        quiet_min_runs=quiet_min_runs if quiet_min_runs is not None else cfg_runs,
        per_merge_budget_minutes=(
            float(per_merge_budget_minutes) if per_merge_budget_minutes is not None else cfg_budget
        ),
        slow_new_test_seconds=(
            float(slow_new_test_seconds) if slow_new_test_seconds is not None else cfg_slow_new
        ),
        test_groups=cfg_groups,
        source=source,
        warnings=warnings,
    )


def file_cost_thresholds(
    root: Path,
    *,
    costly_minutes_per_week: float | None = None,
    quiet_min_runs: int | None = None,
) -> tuple[float, int, str, list[str]]:
    """Resolve costly-and-quiet limits from overrides, `[gate_outcome]` config, or defaults."""
    resolved = test_file_settings(
        root, costly_minutes_per_week=costly_minutes_per_week, quiet_min_runs=quiet_min_runs
    )
    return (
        resolved.costly_minutes_per_week,
        resolved.quiet_min_runs,
        resolved.source,
        resolved.warnings,
    )


@dataclass(frozen=True)
class BranchTestChanges:
    """Added and modified test files on the current checkout relative to a base ref."""

    base_ref: str | None
    base_commit: str | None
    base_time: datetime | None
    added: list[str]
    modified: list[str]
    deleted: list[str]
    all_current_files: list[str]
    error: str | None = None


def _resolve_base_commit(
    root: Path, base_ref: str | None
) -> tuple[str | None, str | None, str | None]:
    if base_ref is not None:
        if not base_ref.strip() or base_ref.startswith("-"):
            return base_ref, None, f"base ref '{base_ref}' is not a valid git revision"
        try:
            commit = git_out(
                root,
                "rev-parse",
                "--verify",
                "--end-of-options",
                f"{base_ref}^{{commit}}",
                timeout=GIT_SECONDS,
            ).strip()
            return base_ref, commit, None
        except GitError as exc:
            return base_ref, None, f"base ref '{base_ref}' not found: {exc}"
    found = default_ref(root)
    if found is None:
        return None, None, "the checkout has no default branch"
    return found[0], found[1], None


def branch_test_file_changes(root: Path, base_ref: str | None = None) -> BranchTestChanges:
    """List test files added/modified/deleted against `base_ref` (or the default landing ref)."""
    resolved_ref, commit, ref_err = _resolve_base_commit(root, base_ref)
    if ref_err is not None or commit is None:
        return BranchTestChanges(resolved_ref, None, None, [], [], [], [], ref_err)
    try:
        merge_base = git_out(root, "merge-base", commit, "HEAD", timeout=GIT_SECONDS).strip()
    except GitError:
        merge_base = commit
    base_time: datetime | None = None
    try:
        stamp_text = git_out(
            root, "show", "-s", "--format=%cI", merge_base, timeout=GIT_SECONDS
        ).strip()
        base_time = parse_time(stamp_text)
    except GitError:
        base_time = None

    added: set[str] = set()
    modified: set[str] = set()
    deleted: set[str] = set()
    try:
        diff_out = git_out(
            root, "diff", "--name-status", "-z", "--no-renames", merge_base, timeout=GIT_SECONDS
        )
        fields = [f for f in diff_out.split("\0") if f]
        idx = 0
        while idx + 1 < len(fields):
            status, raw_path = fields[idx], fields[idx + 1]
            idx += 2
            norm = normalize_repo_path(raw_path)
            if not _is_tracked_test_file(norm):
                continue
            code = status[:1]
            if code == "A":
                added.add(norm)
            elif code == "D":
                deleted.add(norm)
            else:
                modified.add(norm)
    except GitError as exc:
        return BranchTestChanges(
            resolved_ref, merge_base, base_time, [], [], [], [], f"git diff failed: {exc}"
        )

    try:
        untracked_out = git_out(
            root, "ls-files", "--others", "--exclude-standard", "-z", timeout=GIT_SECONDS
        )
        for raw_path in untracked_out.split("\0"):
            if raw_path:
                norm = normalize_repo_path(raw_path)
                if _is_tracked_test_file(norm):
                    added.add(norm)
    except GitError:
        pass

    current_set: set[str] = set()
    try:
        ls_out = git_out(root, "ls-files", "-z", timeout=GIT_SECONDS)
        for raw_path in ls_out.split("\0"):
            if raw_path:
                norm = normalize_repo_path(raw_path)
                if _is_tracked_test_file(norm) and (root / norm).exists():
                    current_set.add(norm)
    except GitError:
        pass
    current_set.update(added)
    current_set.difference_update(deleted)
    return BranchTestChanges(
        base_ref=resolved_ref,
        base_commit=merge_base,
        base_time=base_time,
        added=sorted(added),
        modified=sorted(modified),
        deleted=sorted(deleted),
        all_current_files=sorted(current_set),
    )
