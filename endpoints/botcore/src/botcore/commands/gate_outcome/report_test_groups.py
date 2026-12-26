"""When-it-runs check (item 4) and per-merge time budget (item 5) for `lushly-dev/afd#5971`.

Report only: nothing blocks a pull request, moves a test, or deletes one.
- Item 4: checks that every test file belongs to exactly one configured group
  (`every-merge`, `daily`, or `before-release`), and that slow new test files
  (at or above `slow_new_test_seconds`) default to `daily` when ungrouped or in `every-merge`.
- Item 5: evaluates the per-merge test run time against `per_merge_budget_minutes`,
  reports when a pull request pushes the total past the budget, and names the files
  that added the most time. Missing timing records are reported as `unknown`.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime

from botcore.commands.gate_outcome.per_file_schema import BranchTestChanges, TestFileSettings
from botcore.config import TEST_GROUPS

SLOW_NEW_SUGGESTION = (
    "Slow new test defaults to the daily group rather than every-merge (report only)."
)
MULTI_GROUP_SUGGESTION = (
    "Keep each test file in exactly one group: every-merge, daily, or before-release."
)


def _match_segment(text: str, pattern: str) -> bool:
    """Linear-time wildcard segment matcher (`*` and `?`; `[...]` treated literally)."""
    ti = pi = 0
    star = -1
    match = 0
    while ti < len(text):
        if pi < len(pattern) and (pattern[pi] == "?" or pattern[pi] == text[ti]):
            ti += 1
            pi += 1
        elif pi < len(pattern) and pattern[pi] == "*":
            star = pi
            pi += 1
            match = ti
        elif star != -1:
            pi = star + 1
            match += 1
            ti = match
        else:
            return False
    while pi < len(pattern) and pattern[pi] == "*":
        pi += 1
    return pi == len(pattern)


def match_glob(path: str, pattern: str) -> bool:
    """Linear-time POSIX path glob matching with `**` zero-or-more segment support."""
    path_parts = [p for p in path.split("/") if p]
    pat_parts = [p for p in pattern.split("/") if p]
    memo: dict[tuple[int, int], bool] = {}

    def _match(pi: int, gi: int) -> bool:
        key = (pi, gi)
        if key in memo:
            return memo[key]
        if gi == len(pat_parts):
            res = pi == len(path_parts)
        elif pat_parts[gi] == "**":
            res = _match(pi, gi + 1) or (pi < len(path_parts) and _match(pi + 1, gi))
        elif pi < len(path_parts) and _match_segment(path_parts[pi], pat_parts[gi]):
            res = _match(pi + 1, gi + 1)
        else:
            res = False
        memo[key] = res
        return res

    return _match(0, 0)


def groups_for_file(path: str, test_groups: dict[str, list[str]]) -> list[str]:
    """Return every configured group in `TEST_GROUPS` order whose patterns match `path`."""
    return [
        group
        for group in TEST_GROUPS
        if any(match_glob(path, pat) for pat in test_groups.get(group, ()))
    ]


@dataclass(frozen=True)
class FileRunStats:
    """Per-run duration summary for one test file (summed per run attempt, then averaged)."""

    avg_seconds: float | None
    baseline_seconds: float | None
    current_seconds: float | None
    timed_runs: int


def build_file_run_stats(
    samples_by_file: dict[str, dict[str, tuple[datetime, float]]],
    base_time: datetime | None,
) -> dict[str, FileRunStats]:
    """Summarize average, pre-base baseline, and post-base current seconds per run attempt."""
    stats: dict[str, FileRunStats] = {}
    for path, by_run in samples_by_file.items():
        if not by_run:
            continue
        ordered = sorted(by_run.values(), key=lambda item: item[0])
        all_vals = [val for _, val in ordered]
        avg = sum(all_vals) / len(all_vals)
        baseline: float | None = None
        current: float | None = None
        if base_time is not None:
            before = [val for ts, val in ordered if ts <= base_time]
            after = [val for ts, val in ordered if ts > base_time]
            if before:
                baseline = sum(before) / len(before)
            if after:
                current = sum(after) / len(after)
        stats[path] = FileRunStats(
            avg_seconds=avg,
            baseline_seconds=baseline,
            current_seconds=current if current is not None else avg,
            timed_runs=len(all_vals),
        )
    return stats


def evaluate_when_it_runs(  # noqa: C901, PLR0912, PLR0913 - item 4 report builder
    all_files: list[str],
    branch: BranchTestChanges,
    run_stats: dict[str, FileRunStats],
    settings: TestFileSettings,
    area_of: Callable[[str], str],
    limit: int,
) -> tuple[dict, dict[str, list[str]]]:
    """Evaluate Item 4 (when-it-runs check) and return `(report_dict, file_to_groups)`."""
    configured = any(bool(settings.test_groups.get(g)) for g in TEST_GROUPS)
    branch_ok = branch.error is None
    file_groups: dict[str, list[str]] = {}
    counts = {g: 0 for g in TEST_GROUPS}
    ungrouped: list[dict] = []
    multiple: list[dict] = []
    slow_new: list[dict] = []
    new_untimed: list[str] = []
    added_set = set(branch.added) if branch_ok else set()

    for path in all_files:
        matched = groups_for_file(path, settings.test_groups) if configured else []
        file_groups[path] = matched
        stat = run_stats.get(path)
        sec = round(stat.current_seconds, 2) if stat and stat.current_seconds is not None else None
        is_new = path in added_set

        if is_new:
            if stat is None or stat.current_seconds is None:
                new_untimed.append(path)
            elif stat.current_seconds >= settings.slow_new_test_seconds:
                # Only flag slow new files that are ungrouped or placed in every-merge;
                # daily and before-release are both non-per-merge groups.
                if not matched or "every-merge" in matched:
                    slow_new.append(
                        {
                            "file": path,
                            "area": area_of(path),
                            "seconds_per_run": sec,
                            "threshold_seconds": settings.slow_new_test_seconds,
                            "current_groups": matched,
                            "default_group": "daily",
                            "suggestion": SLOW_NEW_SUGGESTION,
                        }
                    )

        if not configured:
            continue
        if len(matched) == 1:
            counts[matched[0]] += 1
        elif len(matched) == 0:
            suggested = (
                "daily"
                if (
                    is_new
                    and stat is not None
                    and stat.current_seconds is not None
                    and stat.current_seconds >= settings.slow_new_test_seconds
                )
                else "every-merge"
            )
            ungrouped.append(
                {
                    "file": path,
                    "area": area_of(path),
                    "seconds_per_run": sec,
                    "suggested_group": suggested,
                    "reason": "matches no configured [gate_outcome.test_groups] pattern",
                }
            )
        else:
            multiple.append(
                {
                    "file": path,
                    "area": area_of(path),
                    "groups": matched,
                    "suggestion": MULTI_GROUP_SUGGESTION,
                }
            )

    slow_new.sort(key=lambda r: (-(r["seconds_per_run"] or 0.0), r["file"]))
    counts["ungrouped"] = len(ungrouped) if configured else len(all_files)
    counts["multiple_groups"] = len(multiple)
    if not configured:
        status = "unconfigured"
        note = (
            "No [gate_outcome.test_groups] patterns configured in botcore.toml; "
            "every test file is currently ungrouped."
        )
    elif ungrouped or multiple or slow_new:
        status = "issues"
        note = (
            f"{len(ungrouped)} ungrouped, {len(multiple)} in multiple groups, "
            f"{len(slow_new)} slow new test(s) defaulting to daily."
        )
    elif not branch_ok:
        status = "unknown"
        note = f"Branch diff unknown ({branch.error}); group membership checked on tracked files."
    else:
        status = "ok"
        note = (
            "Every test file belongs to exactly one group and no slow new tests are in every-merge."
        )

    report = {
        "configured": configured,
        "status": status,
        "branch_status": "read" if branch_ok else "unknown",
        "groups": list(TEST_GROUPS),
        "counts": counts,
        "ungrouped": ungrouped[:limit],
        "multiple_groups": multiple[:limit],
        "slow_new_tests": slow_new[:limit],
        "new_files_without_timing": new_untimed[:limit],
        "more": {
            "ungrouped": max(0, len(ungrouped) - limit),
            "multiple_groups": max(0, len(multiple) - limit),
            "slow_new_tests": max(0, len(slow_new) - limit),
            "new_files_without_timing": max(0, len(new_untimed) - limit),
        },
        "settings": {
            "slow_new_test_seconds": settings.slow_new_test_seconds,
            "source": settings.source,
        },
        "note": note,
        "base": branch.base_ref,
    }
    return report, file_groups


def evaluate_per_merge_budget(  # noqa: C901, PLR0912, PLR0913, PLR0915 - item 5 report builder
    all_files: list[str],
    file_groups: dict[str, list[str]],
    branch: BranchTestChanges,
    run_stats: dict[str, FileRunStats],
    settings: TestFileSettings,
    area_of: Callable[[str], str],
    limit: int,
) -> dict:
    """Evaluate Item 5 (per-merge run time budget and files that added most)."""
    configured = any(bool(settings.test_groups.get(g)) for g in TEST_GROUPS)
    branch_ok = branch.error is None
    if configured:
        per_merge_files = [p for p in all_files if "every-merge" in file_groups.get(p, ())]
        deleted_per_merge = [
            p for p in branch.deleted if "every-merge" in groups_for_file(p, settings.test_groups)
        ]
    else:
        per_merge_files = list(all_files)
        deleted_per_merge = list(branch.deleted)

    added_set = set(branch.added) if branch_ok else set()
    modified_set = set(branch.modified) if branch_ok else set()
    budget_seconds = settings.per_merge_budget_minutes * 60.0

    total_seconds = 0.0
    base_total_seconds = 0.0
    measured_files = 0
    unknown_files = 0
    branch_adders: list[dict] = []
    all_measured: list[dict] = []

    for path in per_merge_files:
        stat = run_stats.get(path)
        is_added = path in added_set
        is_modified = path in modified_set
        if stat is None or stat.current_seconds is None:
            unknown_files += 1
            if is_added or is_modified:
                branch_adders.append(
                    {
                        "file": path,
                        "area": area_of(path),
                        "change": "added" if is_added else "modified",
                        "added_seconds": None,
                        "current_seconds": None,
                        "baseline_seconds": None,
                        "timing_status": "unknown",
                    }
                )
            continue

        measured_files += 1
        cur = stat.current_seconds
        total_seconds += cur
        if is_added:
            base_sec = 0.0
            delta = cur
            timing_status = "measured"
        elif is_modified:
            if stat.baseline_seconds is not None:
                base_sec = stat.baseline_seconds
                delta = cur - base_sec
                timing_status = "measured"
            else:
                base_sec = cur
                delta = 0.0
                timing_status = "no-baseline"
        else:
            # Unchanged files contribute zero branch delta (avoid blaming CI timing noise).
            base_sec = cur
            delta = 0.0
            timing_status = "measured"
        base_total_seconds += base_sec

        entry = {
            "file": path,
            "area": area_of(path),
            "change": "added" if is_added else ("modified" if is_modified else "unchanged"),
            "added_seconds": round(delta, 2) if timing_status == "measured" else None,
            "current_seconds": round(cur, 2),
            "baseline_seconds": round(base_sec, 2) if timing_status == "measured" else None,
            "timing_status": timing_status,
        }
        if is_added or is_modified:
            branch_adders.append(entry)
        all_measured.append(entry)

    # Deleted per-merge files (e.g. renames/removals) belong to the base total.
    if branch_ok:
        for path in deleted_per_merge:
            stat = run_stats.get(path)
            if stat is not None and stat.avg_seconds is not None:
                base_total_seconds += stat.avg_seconds

    if measured_files == 0:
        return {
            "status": "unknown",
            "branch_status": "read" if branch_ok else "unknown",
            "groups_configured": configured,
            "budget_minutes": settings.per_merge_budget_minutes,
            "total_minutes": None,
            "base_total_minutes": None,
            "added_minutes": None,
            "over_budget": None,
            "pushed_over_budget": None,
            "per_merge_files": len(per_merge_files),
            "measured_files": 0,
            "unknown_files": unknown_files,
            "top_adders": branch_adders[:limit],
            "more": {"top_adders": max(0, len(branch_adders) - limit)},
            "base": branch.base_ref,
            "settings_source": settings.source,
            "message": "unknown: no per-test-file timing records available for the per-merge run",
        }

    added_total_seconds = total_seconds - base_total_seconds
    total_min = round(total_seconds / 60.0, 2)
    base_min = round(base_total_seconds / 60.0, 2)
    added_min = round(added_total_seconds / 60.0, 2)
    status = "measured" if unknown_files == 0 else "partial"

    ranked_adders = branch_adders if branch_adders else all_measured
    ranked_adders.sort(
        key=lambda r: (
            r["added_seconds"] is None,
            -(r["added_seconds"] if r["added_seconds"] is not None else 0.0),
            r["current_seconds"] is None,
            -(r["current_seconds"] if r["current_seconds"] is not None else 0.0),
            r["file"],
        )
    )
    positive_adders = [
        r for r in ranked_adders if r["added_seconds"] is not None and r["added_seconds"] > 0.0
    ]

    over_budget: bool | None
    pushed_over_budget: bool | None
    if total_seconds > budget_seconds:
        over_budget = True
        pushed_over_budget = (
            None
            if not branch_ok
            else (
                added_total_seconds > 0.0
                and base_total_seconds <= budget_seconds
                and bool(positive_adders)
            )
        )
    elif unknown_files > 0:
        over_budget = None
        pushed_over_budget = None
    else:
        over_budget = False
        pushed_over_budget = False if branch_ok else None

    if over_budget is True and pushed_over_budget is True:
        names = ", ".join(r["file"] for r in positive_adders[:3])
        msg = (
            f"Per-merge run exceeds the {settings.per_merge_budget_minutes:.2f} min budget "
            f"({total_min:.2f} min; {added_min:+.2f} min vs {branch.base_ref or 'base'}). "
            f"Added most: {names}. Report only; never blocks."
        )
    elif over_budget is True:
        msg = (
            f"Per-merge run is over the {settings.per_merge_budget_minutes:.2f} min budget "
            f"({total_min:.2f} min; {added_min:+.2f} min vs {branch.base_ref or 'base'}). "
            "Report only; never blocks."
        )
    elif over_budget is None:
        msg = (
            f"unknown: {unknown_files} per-merge test file(s) lack timing records "
            f"(measured {measured_files} file(s) total {total_min:.2f} min vs "
            f"{settings.per_merge_budget_minutes:.2f} min budget)."
        )
    else:
        msg = (
            f"Per-merge run is within the {settings.per_merge_budget_minutes:.2f} min budget "
            f"({total_min:.2f} min; {added_min:+.2f} min vs {branch.base_ref or 'base'})."
        )

    return {
        "status": status,
        "branch_status": "read" if branch_ok else "unknown",
        "groups_configured": configured,
        "budget_minutes": settings.per_merge_budget_minutes,
        "total_minutes": total_min,
        "base_total_minutes": base_min if branch_ok else None,
        "added_minutes": added_min if branch_ok else None,
        "over_budget": over_budget,
        "pushed_over_budget": pushed_over_budget,
        "per_merge_files": len(per_merge_files),
        "measured_files": measured_files,
        "unknown_files": unknown_files,
        "top_adders": ranked_adders[:limit],
        "more": {"top_adders": max(0, len(ranked_adders) - limit)},
        "base": branch.base_ref,
        "settings_source": settings.source,
        "message": msg,
    }
