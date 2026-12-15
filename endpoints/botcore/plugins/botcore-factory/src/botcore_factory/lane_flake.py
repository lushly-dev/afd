"""Documented merge-group failures the lane can distinguish from another fault."""

from __future__ import annotations

import re
from typing import Any

from botcore_factory.world import GitHub

# https://github.com/lushly-dev/afd/issues/4647#issuecomment-7749777929
FLAKE = "#4647"
_PG = "Umbel backends (ubuntu-latest, PostgreSQL 19)"
_TEST = "state_authority::fence_retry_bounds_lock_wait_to_verify_deadline"
_TIMING = re.compile(
    r"retry lock wait must be bounded by 2s verify deadline, not 4-5s lock_timeout "
    r"\(elapsed=(\d+(?:\.\d+)?)s\)"
)
_FAILURES = {_PG, "workflow: Umbel", "ci-ok", "workflow: CI verdict"}


def _lines(log: str) -> list[str]:
    plain = re.sub(r"\x1b\[[0-9;]*m", "", log)
    return [re.sub(r"^\d{4}-\d\d-\d\dT[\d:.]+Z ", "", line).strip() for line in plain.splitlines()]


def _deadline_only(log: str) -> bool:
    lines = _lines(log)
    failures = [line for line in lines if "FAILED" in line]
    if len(failures) != 2 or failures[0] != f"test {_TEST} ... FAILED":
        return False
    if not re.fullmatch(
        r"test result: FAILED\. \d+ passed; 1 failed; \d+ ignored; \d+ measured; "
        r"\d+ filtered out; finished in [\d.]+s",
        failures[1],
    ):
        return False
    panics = [i for i, line in enumerate(lines) if "panicked at" in line]
    if len(panics) != 1 or panics[0] + 1 >= len(lines):
        return False
    i = panics[0]
    elapsed = _TIMING.fullmatch(lines[i + 1])
    errors = [line for line in lines if line.startswith(("error:", "##[error]"))]
    return bool(
        re.fullmatch(
            rf"thread '{_TEST}' \(\d+\) panicked at "
            r"store-postgres/tests/it/state_authority\.rs:\d+:\d+:",
            lines[i],
        )
        and elapsed
        and 3.3 <= float(elapsed[1]) < 4
        and lines.count(_TEST) == 1
        and lines.count(f"---- {_TEST} stdout ----") == 1
        and sum("retry lock wait must be bounded" in line for line in lines) == 1
        and errors
        == [
            "error: test failed, to rerun pass `-p umbel-store-postgres --test it`",
            "error: 1 target failed:",
            "##[error]Process completed with exit code 101.",
        ]
    )


def _job(run: dict[str, Any], group: str, name: str, step: str) -> int | None:
    jobs = run.get("jobs")
    if (
        run.get("event") != "merge_group"
        or run.get("head") != group
        or run.get("conclusion") != "failure"
        or type(run.get("id")) is not int
        or not isinstance(jobs, list)
        or len(jobs) != 1
    ):
        return None
    job = jobs[0]
    if (
        job.get("name") != name
        or job.get("conclusion") != "failure"
        or job.get("steps") != [step]
        or type(job.get("id")) is not int
    ):
        return None
    return int(job["id"])


def documented_failure(github: GitHub, group: str) -> bool:
    """Require both failed workflows. The verdict must point only at this Umbel run."""
    checks = github.commit_checks(group)
    if {k for k, v in checks.items() if v == "failure"} != _FAILURES:
        return False
    if any(v not in {"success", "skipped", "failure"} for v in checks.values()):
        return False
    if any(checks.get(_PG.replace("19", pg)) != "success" for pg in ("16", "18")):
        return False
    runs = github.failed_runs(group)
    if len(runs) != 2 or {r.get("name") for r in runs} != {"Umbel", "CI verdict"}:
        return False
    by_name = {r["name"]: r for r in runs}
    umbel = by_name["Umbel"]
    test = _job(umbel, group, _PG, "Test")
    verdict = _job(by_name["CI verdict"], group, "ci-ok", "Wait for the head commit's workflows")
    if not test or not verdict or not _deadline_only(github.job_log(test)):
        return False
    errors = [
        line for line in _lines(github.job_log(verdict)) if line.startswith(("FAILED", "##[error]"))
    ]
    return errors == [
        f"FAILED Umbel: failure https://github.com/lushly-dev/afd/actions/runs/{umbel['id']}",
        "##[error]Process completed with exit code 1.",
    ]
