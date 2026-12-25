"""`gate-outcome-report` by test file (`lushly-dev/afd#5971` items 1 and 2):

1. Cost and catches per test file: time per week (`minutes_per_week`, `seconds_per_week`),
   runs, real catches (`confirmed-catch` + `likely-catch`) and `last_real_catch`, with
   never-having-failed shown separately and missing records reported as `unknown`.
2. Costly and quiet list: test files at or above `costly_minutes_per_week` with at least
   `quiet_min_runs` runs and zero real catches. Suggests moving to a later run (daily or
   before a release), never deletion. Report only.
"""

from __future__ import annotations

import json
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

from botcore.commands.gate_outcome.checks import default_ref
from botcore.commands.gate_outcome.main import units_at
from botcore.commands.gate_outcome.pairs import held_since, held_unpaired
from botcore.commands.gate_outcome.pairs_diff import (
    PAIR_LABELS,
    extract_test_file,
    normalize_repo_path,
)
from botcore.commands.gate_outcome.pairs_schema import dedupe_pairs
from botcore.commands.gate_outcome.per_file_schema import file_cost_thresholds, tracked_test_files
from botcore.commands.gate_outcome.record import Record, parse_time
from botcore.commands.gate_outcome.report_checks import (
    _ENVELOPE_RESERVE,
    MAX_RESPONSE_CHARS,
    _fit_json_list,
)
from botcore.commands.gate_outcome.report_pairs import ALLOWED_WHERE, CATCH_LABELS
from botcore.commands.gate_outcome.units import REPOSITORY, Units

MERGE_QUEUE_NOTE = (
    "In the merge queue, a catch is counted only on strict proof, so 'no catch on record' "
    "undercounts real catches there; never having failed is shown separately."
)
LATER_RUN_SUGGESTION = (
    "Consider moving to a later run (daily or before a release). "
    "Report only; never delete automatically."
)


def _workflow_matches(workflow: str, wanted: set[str] | None) -> bool:
    if wanted is None:
        return True
    file = workflow.rsplit("/", 1)[-1]
    return workflow in wanted or file in wanted or f".github/workflows/{file}" in wanted


def _build_suffix_index(known_files: set[str]) -> dict[str, str | None]:
    """Map path suffixes to a unique full path, or None when ambiguous."""
    index: dict[str, str | None] = {}
    for full in sorted(known_files):
        parts = full.split("/")
        for start in range(1, len(parts)):
            suffix = "/".join(parts[start:])
            if suffix not in index:
                index[suffix] = full
            elif index[suffix] != full:
                index[suffix] = None
    return index


def _resolve_file(raw: str, known_files: set[str], suffix_index: dict[str, str | None]) -> str:
    norm = normalize_repo_path(raw)
    if norm in known_files:
        return norm
    matched = suffix_index.get(norm)
    return matched if matched is not None else norm


@dataclass
class TestFileRow:
    file: str
    area: str
    has_run_records: bool = False
    counts: Counter = field(default_factory=Counter)
    seconds: float = 0.0
    timed: int = 0
    untimed: int = 0
    merge_queue_runs: int = 0
    events: set[str] = field(default_factory=set)
    pair_failures: int = 0
    ever_failed: bool = False
    labels: Counter = field(default_factory=Counter)
    catches: Counter = field(default_factory=Counter)
    last_real_catch: str | None = None
    _last_real_catch_dt: datetime | None = None

    @property
    def runs(self) -> int | None:
        if not self.has_run_records:
            return None
        return self.counts["passed"] + self.counts["failed"] + self.counts["unknown"]

    @property
    def real_catches(self) -> int:
        return self.catches["confirmed-catch"] + self.catches["likely-catch"]

    def record_last_catch(self, failed_at_iso: str, failed_at_dt: datetime) -> None:
        if self._last_real_catch_dt is None or failed_at_dt > self._last_real_catch_dt:
            self._last_real_catch_dt = failed_at_dt
            self.last_real_catch = failed_at_iso

    def raw_minutes_per_week(self, weeks: float) -> float | None:
        if not self.has_run_records:
            return None
        if self.runs == 0:
            return 0.0
        if self.timed == 0:
            return None
        return (self.seconds / 60.0) / weeks

    def cost_metrics(self, weeks: float) -> tuple[float | None, float | None, float | None, str]:
        raw = self.raw_minutes_per_week(weeks)
        if raw is None:
            return None, None, None, "unknown"
        if self.runs == 0:
            return 0.0, 0.0, 0.0, "measured"
        total_min = round(self.seconds / 60.0, 2)
        sec_per_wk = round(self.seconds / weeks, 1)
        min_per_wk = round(raw, 2)
        return total_min, min_per_wk, sec_per_wk, "measured" if self.untimed == 0 else "partial"

    def failure_status(self) -> tuple[bool | None, str]:
        has_failed = self.ever_failed or self.counts["failed"] > 0 or self.pair_failures > 0
        if self.real_catches > 0:
            return False, "caught"
        if has_failed:
            return False, "no-catch-on-record"
        if not self.has_run_records:
            return None, "unknown"
        if self.runs == 0:
            return None, "not-run"
        if self.counts["unknown"] > 0:
            return None, "unknown"
        return True, "never-failed"

    def to_json(self, weeks: float) -> dict:
        minutes, min_per_wk, sec_per_wk, cost_status = self.cost_metrics(weeks)
        never_failed, catch_status = self.failure_status()
        labels = {label: self.labels[label] for label in PAIR_LABELS} if self.pair_failures else {}
        return {
            "file": self.file,
            "area": self.area,
            "runs": self.runs,
            "runs_status": "observed" if self.has_run_records else "unknown",
            "passed": self.counts["passed"] if self.has_run_records else None,
            "failed": self.counts["failed"] if self.has_run_records else None,
            "skipped": self.counts["skipped"] if self.has_run_records else None,
            "minutes": minutes,
            "minutes_per_week": min_per_wk,
            "seconds_per_week": sec_per_wk,
            "timed": self.timed,
            "untimed": self.untimed,
            "cost_status": cost_status,
            "real_catches": self.real_catches,
            "catches": {
                "confirmed": self.catches["confirmed-catch"],
                "likely": self.catches["likely-catch"],
            },
            "last_real_catch": self.last_real_catch,
            "failures": self.pair_failures,
            "labels": labels,
            "never_failed": never_failed,
            "catch_status": catch_status,
            "merge_queue_runs": self.merge_queue_runs,
            "events": sorted(self.events),
        }

    def costly_quiet_entry(self, weeks: float) -> dict:
        _, min_per_wk, sec_per_wk, _ = self.cost_metrics(weeks)
        never_failed, catch_status = self.failure_status()
        labels = {label: self.labels[label] for label in PAIR_LABELS} if self.pair_failures else {}
        return {
            "file": self.file,
            "area": self.area,
            "minutes_per_week": min_per_wk,
            "seconds_per_week": sec_per_wk,
            "runs": self.runs,
            "real_catches": 0,
            "last_real_catch": self.last_real_catch,
            "failures": self.pair_failures,
            "labels": labels,
            "never_failed": never_failed,
            "catch_status": catch_status,
            "merge_queue_runs": self.merge_queue_runs,
            "suggested_action": "move-to-later-run",
            "suggestion": LATER_RUN_SUGGESTION,
        }


def _apply_budget(  # noqa: PLR0913 - budgets rows, costly_and_quiet, not_observed
    data: dict,
    candidate_rows: list[dict],
    total_rows: int,
    candidate_cq: list[dict],
    total_cq: int,
    candidate_not_obs: list[dict],
    total_not_obs: int,
) -> None:
    data["rows"] = []
    data["costly_and_quiet"] = []
    data["not_observed"] = []
    data["more"] = {
        "rows": total_rows,
        "costly_and_quiet": total_cq,
        "not_observed": total_not_obs,
    }
    envelope_chars = len(json.dumps({"success": True, "data": data}, indent=2)) + _ENVELOPE_RESERVE
    remaining = max(0, MAX_RESPONSE_CHARS - envelope_chars)
    _, cq_reserve = _fit_json_list(candidate_cq, remaining // 3, keep_one=False)
    _, not_obs_reserve = _fit_json_list(candidate_not_obs, remaining // 6, keep_one=False)
    rendered_rows, used_rows = _fit_json_list(
        candidate_rows, max(0, remaining - cq_reserve - not_obs_reserve), keep_one=True
    )
    rem = max(0, remaining - used_rows)
    rendered_cq, used_cq = _fit_json_list(candidate_cq, rem, keep_one=False)
    rendered_not_obs, _ = _fit_json_list(candidate_not_obs, max(0, rem - used_cq), keep_one=False)
    data["rows"] = rendered_rows
    data["costly_and_quiet"] = rendered_cq
    data["not_observed"] = rendered_not_obs
    data["more"] = {
        "rows": max(0, total_rows - len(rendered_rows)),
        "costly_and_quiet": max(0, total_cq - len(rendered_cq)),
        "not_observed": max(0, total_not_obs - len(rendered_not_obs)),
    }


def _area_of(units: Units, path: str) -> str:
    return units.of(path) or REPOSITORY


def by_test_file(  # noqa: C901, PLR0912, PLR0913, PLR0915 - items 1 and 2 report builder
    data: dict,
    record: Record,
    root: Path,
    window,  # noqa: ANN001 - Window
    *,
    where: str | None,
    wanted: set[str] | None,
    check: str | None,
    area: str | None,
    test_file: str | None,
    sort: str,
    limit: int,
    costly_minutes_per_week: float | None = None,
    quiet_min_runs: int | None = None,
) -> str:
    """Populate `data` with per-test-file cost/catches (item 1) and the costly-and-quiet list
    (item 2), and return the reasoning summary."""
    cost_limit, min_runs, settings_source, cfg_warnings = file_cost_thresholds(
        root, costly_minutes_per_week=costly_minutes_per_week, quiet_min_runs=quiet_min_runs
    )
    data["warnings"].extend(cfg_warnings)

    found_ref = default_ref(root)
    if found_ref is not None:
        units = units_at(root, found_ref[1])
        tracked, tracked_err = tracked_test_files(root, found_ref[1])
    else:
        units = Units(source="none")
        tracked, tracked_err = [], "the checkout has no default branch"
    if units.problem:
        data["warnings"].append(units.problem)
    if tracked_err:
        data["warnings"].append(
            f"Tracked test files could not be listed ({tracked_err}), so missing files cannot be "
            "named in not_observed"
        )

    weeks = int(data["window"]["days"]) / 7.0
    norm_filter = normalize_repo_path(test_file) if test_file is not None else None
    norm_area = area.rstrip("/") if area is not None else None
    known_files = set(tracked) | {
        normalize_repo_path(entry[0])
        for line in record.test_files.values()
        for entry in line["files"]
    }
    suffix_index = _build_suffix_index(known_files)
    rows: dict[str, TestFileRow] = {}

    def _row_for(path: str) -> TestFileRow:
        row = rows.get(path)
        if row is None:
            row = rows[path] = TestFileRow(file=path, area=_area_of(units, path))
        return row

    def _in_scope(path: str) -> bool:
        if norm_filter is not None and path != norm_filter:
            return False
        return norm_area is None or _area_of(units, path) == norm_area

    matched_tf_lines = 0
    ever_failed: set[str] = set()
    for line in record.test_files.values():
        started = parse_time(line.get("started"))
        if started is None or started >= window.until:
            continue
        if where is not None and line["where"] != where:
            continue
        if where is None and line["where"] not in ALLOWED_WHERE:
            continue
        if not _workflow_matches(line["workflow"], wanted):
            continue
        if check is not None:
            line_check = line.get("check") or ""
            if not line_check or not (
                line_check == check
                or line_check.startswith(f"{check} / ")
                or check.startswith(f"{line_check} / ")
            ):
                continue
        in_win = started >= window.since
        if in_win:
            matched_tf_lines += 1
        for raw_path, seconds, outcome in line["files"]:
            path = _resolve_file(raw_path, known_files, suffix_index)
            if not _in_scope(path):
                continue
            if outcome == "failed":
                ever_failed.add(path)
            if not in_win:
                continue
            row = _row_for(path)
            row.has_run_records = True
            row.counts[outcome] += 1
            if outcome != "skipped":
                row.events.add(line["where"])
                if line["where"] == "merge_group":
                    row.merge_queue_runs += 1
                if seconds is not None:
                    row.seconds += float(seconds)
                    row.timed += 1
                else:
                    row.untimed += 1

    since_held = held_since(record)
    held = held_unpaired(record, since_held) if since_held is not None else set()
    unattributed_pairs = unattributed_catches = 0
    latest_catches: dict[str, tuple[datetime, str]] = {}

    for pair in dedupe_pairs(record.pairs).values():
        if pair["id"] in held:
            continue
        failed_dt = parse_time(pair.get("failed_at"))
        if failed_dt is None or failed_dt >= window.until:
            continue
        if where is not None and pair["where"] != where:
            continue
        if where is None and pair["where"] not in ALLOWED_WHERE:
            continue
        if not _workflow_matches(pair["workflow"], wanted):
            continue
        if check is not None:
            pair_check = pair["check"]
            if not (pair_check == check or pair_check.startswith(f"{check} / ")):
                continue
        extracted_files = {
            _resolve_file(ext, known_files, suffix_index)
            for name in pair.get("tests_failed") or []
            if (ext := extract_test_file(name)) is not None
        }
        in_win = failed_dt >= window.since
        if not extracted_files:
            if in_win:
                unattributed_pairs += 1
                unattributed_catches += int(pair["label"] in CATCH_LABELS)
            continue
        for path in sorted(extracted_files):
            if not _in_scope(path):
                continue
            ever_failed.add(path)
            if pair["label"] in CATCH_LABELS:
                prev = latest_catches.get(path)
                if prev is None or failed_dt > prev[0]:
                    latest_catches[path] = (failed_dt, pair["failed_at"])
            if in_win:
                row = _row_for(path)
                row.pair_failures += 1
                row.labels[pair["label"]] += 1
                row.events.add(pair["where"])
                if pair["label"] in CATCH_LABELS:
                    row.catches[pair["label"]] += 1

    for path, row in rows.items():
        if path in ever_failed:
            row.ever_failed = True
        if path in latest_catches:
            dt, iso_ts = latest_catches[path]
            row.record_last_catch(iso_ts, dt)

    if matched_tf_lines == 0:
        data["warnings"].append(
            "No per-test-file run records (test-files lines) exist for this window: per-file "
            "cost, runs, and the costly-and-quiet list are unknown"
        )
    if unattributed_pairs:
        data["warnings"].append(
            f"{unattributed_pairs} failure streak(s) ({unattributed_catches} real catch(es)) "
            "named no test file and could not be attributed per file"
        )

    def _sort_key(row: TestFileRow) -> tuple:
        raw_cost = row.raw_minutes_per_week(weeks)
        c = raw_cost if raw_cost is not None else -1.0
        r = row.runs if row.runs is not None else -1
        if sort == "failed":
            return (-(row.pair_failures or row.counts["failed"]), -c, -r, row.file)
        if sort == "runs":
            return (-r, -c, row.file)
        return (-c, -r, row.file)

    ordered = sorted(rows.values(), key=_sort_key)
    costly_quiet = [
        row
        for row in ordered
        if (raw_cost := row.raw_minutes_per_week(weeks)) is not None
        and raw_cost >= cost_limit
        and row.runs is not None
        and row.runs >= min_runs
        and row.real_catches == 0
    ]
    costly_quiet.sort(
        key=lambda row: (
            -(row.raw_minutes_per_week(weeks) or 0.0),
            row.failure_status()[0] is not True,
            -(row.runs or 0),
            row.file,
        )
    )

    no_record_reason = (
        "no per-test-file run record in the window"
        if matched_tf_lines > 0
        else "record holds no test-files lines for this window (missing records are unknown)"
    )
    not_observed = [
        {"file": path, "area": _area_of(units, path), "status": "unknown", "why": no_record_reason}
        for path in tracked
        if path not in rows and _in_scope(path)
    ]

    never_failed_files = sum(1 for r in ordered if r.failure_status()[0] is True)
    no_catch_with_failures = sum(
        1 for r in ordered if r.real_catches == 0 and r.failure_status()[0] is False
    )
    known_costs = [c for r in ordered if (c := r.cost_metrics(weeks)[1]) is not None]
    known_runs = [r.runs for r in ordered if r.runs is not None]
    cq_evaluated = matched_tf_lines > 0
    cq_never_failed = sum(1 for r in costly_quiet if r.failure_status()[0] is True)
    cq_had_failures = sum(1 for r in costly_quiet if r.failure_status()[0] is False)

    data["totals"] = {
        "observed_files": len(ordered),
        "unknown_files": len(not_observed),
        "runs": sum(known_runs) if known_runs else (0 if matched_tf_lines else None),
        "minutes_per_week": round(sum(known_costs), 2) if known_costs else None,
        "real_catches": sum(r.real_catches for r in ordered),
        "never_failed_files": never_failed_files,
        "no_catch_with_failures_files": no_catch_with_failures,
        "files_with_real_catch": sum(1 for r in ordered if r.real_catches > 0),
        "costly_and_quiet_count": len(costly_quiet) if cq_evaluated else None,
        "costly_and_quiet_never_failed": cq_never_failed if cq_evaluated else None,
        "costly_and_quiet_had_failures": cq_had_failures if cq_evaluated else None,
    }
    data["settings"] = {
        "costly_minutes_per_week": cost_limit,
        "quiet_min_runs": min_runs,
        "source": settings_source,
    }
    notes: list[str] = [MERGE_QUEUE_NOTE] if where in (None, "merge_group") else []
    notes.append("Report only: nothing blocks a pull request, moves a test, or deletes one.")
    data["notes"] = notes
    data["coverage"]["test_files"] = {
        "status": "unknown" if not ordered else ("read" if not not_observed else "partly"),
        "costly_and_quiet_status": "evaluated" if cq_evaluated else "unknown",
        "run_records": matched_tf_lines,
        "tracked_files": len(tracked),
        "observed_files": len(ordered),
        "unknown_files": len(not_observed),
        "unattributed_failures": unattributed_pairs,
        "unattributed_catches": unattributed_catches,
    }
    if where is None:
        data["coverage"]["events"] = [*data["coverage"]["events"], "local"]

    _apply_budget(
        data,
        [row.to_json(weeks) for row in ordered[:limit]],
        len(ordered),
        [row.costly_quiet_entry(weeks) for row in costly_quiet[:limit]],
        len(costly_quiet),
        not_observed[:limit],
        len(not_observed),
    )
    cq_summary = (
        f"{len(costly_quiet)} costly and quiet" if cq_evaluated else "costly and quiet unknown"
    )
    return (
        f"{len(ordered)} observed test file(s), {cq_summary}, "
        f"{len(not_observed)} unknown (missing records), {window.first} to {window.last}"
    )
