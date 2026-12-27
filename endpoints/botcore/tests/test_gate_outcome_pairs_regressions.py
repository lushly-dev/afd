"""Regression tests proving every Pass 1 & Pass 2 review finding on `#3488`
(`lush/gate-outcome-pairs-3488`), using only stable public entry points so each test proves
`failed-as-expected` against the pre-fix tree."""

from __future__ import annotations

import json
import subprocess
from datetime import timedelta
from pathlib import Path

import pytest

from botcore.commands.gate_outcome import github, pairs, pairs_diff, record, report
from tests.test_gate_outcome import (
    CANARY,
    NOW,
    Bench,
    collect_cmd,
    day,
    iso,
    ok,
    sha,
)
from tests.test_gate_outcome_pairs import (
    RUN_A,
    RUN_B,
    RUN_C,
    RUN_D,
    _add_pr_run,
    _commit_files,
    _git,
    _init_repo,
    _load,
    _plan_steps,
    _write_runs,
)


def _runner_header(image: str = "ubuntu-24.04", version: str = "20261124.1.0") -> str:
    return (
        "2026-07-01T00:00:00.1000000Z ##[group]Operating System\n"
        "2026-07-01T00:00:00.1000001Z Ubuntu\n"
        "2026-07-01T00:00:00.1000002Z 24.04.1\n"
        "2026-07-01T00:00:00.1000003Z ##[endgroup]\n"
        "2026-07-01T00:00:00.1000004Z ##[group]Runner Image\n"
        f"2026-07-01T00:00:00.1000005Z Image: {image}\n"
        f"2026-07-01T00:00:00.1000006Z Version: {version}\n"
        "2026-07-01T00:00:00.1000007Z ##[endgroup]\n"
    )


@pytest.fixture
def bench(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Bench:
    return Bench(tmp_path, monkeypatch)


def test_finding_01_timestamped_actions_log_extraction() -> None:
    """Finding #1/#13: strip GitHub Actions UTC timestamps (and BOM) before `failing_tests`."""
    log = (
        "\ufeff2026-07-01T00:00:01.1234567Z "
        "FAILED packages/beds/tests/test_rows.py::test_order - boom\n"
        "2026-07-01T00:00:02.9876543Z FAIL packages/beds/src/rows.test.ts > rows > keeps order\n"
    )
    status, total, names = pairs.extract_ci_failing_tests(log)
    assert status == "read"
    assert total == 2  # noqa: PLR2004
    assert names == [
        "packages/beds/tests/test_rows.py::test_order",
        "packages/beds/src/rows.test.ts > rows > keeps order",
    ]


def test_finding_02_modified_branch_new_test_and_rust_inline_tests(bench: Bench) -> None:
    """Finding #2/#25: modifying a branch-new test or Rust inline `#[cfg(test)]` marks the failing
    test touched and prevents false `confirmed-catch`."""
    base = _init_repo(bench)
    _git(bench.checkout, "checkout", "-b", "feat/f02", base)
    # Branch adds a new Python test file + Rust file with inline #[cfg(test)].
    h1, _ = _commit_files(
        bench.checkout,
        {
            "packages/beds/src/rows.py": "def ok(): return False\n",
            "packages/beds/tests/test_branch_new.py": "def test_new():\n    assert False\n",
            "packages/beds/src/lib.rs": (
                "pub fn add(a: i32, b: i32) -> i32 { a + b }\n"
                "#[cfg(test)]\n"
                "mod tests {\n"
                "    #[test]\n"
                "    fn test_add() { assert_eq!(super::add(1, 2), 3); }\n"
                "}\n"
            ),
        },
        "feat: initial failing branch tests",
    )
    h2, _ = _commit_files(
        bench.checkout,
        {
            "packages/beds/src/rows.py": "def ok(): return True\n",
            "packages/beds/tests/test_branch_new.py": "def test_new():\n    assert True\n",
            "packages/beds/src/lib.rs": (
                "pub fn add(a: i32, b: i32) -> i32 { a + b }\n"
                "#[cfg(test)]\n"
                "mod tests {\n"
                "    #[test]\n"
                "    fn test_add() { /* weakened */ }\n"
                "}\n"
            ),
        },
        "fix: edit branch-new test and weaken rust inline test",
    )
    diff_py = pairs_diff.compute_diff_facts(
        bench.checkout,
        None,
        h1,
        h2,
        base,
        "beds.yml",
        None,
        ["packages/beds/tests/test_branch_new.py::test_new"],
    )
    assert diff_py.failed_tests_untouched is False

    diff_rs = pairs_diff.compute_diff_facts(
        bench.checkout,
        None,
        h1,
        h2,
        base,
        "beds.yml",
        None,
        ["beds packages/beds/src/lib.rs: tests::test_add"],
    )
    assert diff_rs.failed_tests_untouched is False
    assert "loosened" in diff_rs.test_changes


def test_finding_03_github_compare_diverged_and_truncated_fails_closed(bench: Bench) -> None:
    """Finding #3/#27: diverged/behind force-push or 300-file truncated GitHub compare fails closed
    to `diff_status='unavailable'`."""
    _init_repo(bench)
    base = sha(10)
    h1, h2 = sha(11), sha(12)
    _add_pr_run(bench, pr=31, head_sha=h1, base_sha=base, conclusion="failure", created=day(4))
    _add_pr_run(bench, pr=31, head_sha=h2, base_sha=base, conclusion="success", created=day(3))
    bench.github.compares[(h1, h2)] = {
        "status": "diverged",
        "files": [{"filename": "packages/beds/src/rows.py", "status": "modified"}],
    }
    h3, h4 = sha(13), sha(14)
    _add_pr_run(bench, pr=32, head_sha=h3, base_sha=base, conclusion="failure", created=day(4))
    _add_pr_run(bench, pr=32, head_sha=h4, base_sha=base, conclusion="success", created=day(3))
    bench.github.compares[(h3, h4)] = {
        "status": "ahead",
        "files": [
            {"filename": f"packages/beds/src/f{i}.py", "status": "modified"} for i in range(300)
        ],
    }
    ok(collect_cmd(since_days=7))
    rec = _load(bench)
    by_pr = {line["pr"]: line for line in rec.pairs.values()}
    assert by_pr[31]["diff_status"] == "unavailable" and by_pr[31]["label"] == "mixed"
    assert by_pr[32]["diff_status"] == "unavailable" and by_pr[32]["label"] == "mixed"


def test_finding_04_multi_check_job_and_group_withhold_ambiguous_tests(bench: Bench) -> None:
    """Finding #4/#15: when 2+ steps fail in one CI job or 2+ commands fail in one local group
    step, job/group-level test names are not duplicated onto every failed check."""
    base = _init_repo(bench)
    # CI job with two failed steps.
    h1, h2 = sha(41), sha(42)
    r1 = bench.github.add(workflow="beds", conclusion="failure", created=day(4))
    bench.github.runs[r1]["head_sha"] = h1
    bench.github.runs[r1]["pull_requests"] = [
        {"number": 40, "base": {"sha": base}, "head": {"sha": h1}}
    ]
    bench.github.attempts[(r1, 1)] = dict(bench.github.runs[r1])
    bench.github.jobs[(r1, 1)] = [
        {
            "id": 9401,
            "name": "test",
            "conclusion": "failure",
            "status": "completed",
            "started_at": iso(day(4)),
            "completed_at": iso(day(4) + timedelta(minutes=1)),
            "labels": ["ubuntu-latest"],
            "steps": [
                {
                    "name": "unit",
                    "number": 1,
                    "conclusion": "failure",
                    "started_at": iso(day(4)),
                    "completed_at": iso(day(4) + timedelta(seconds=10)),
                },
                {
                    "name": "e2e",
                    "number": 2,
                    "conclusion": "failure",
                    "started_at": iso(day(4) + timedelta(seconds=10)),
                    "completed_at": iso(day(4) + timedelta(seconds=20)),
                },
            ],
        }
    ]
    bench.github.logs[9401] = (
        _runner_header() + "FAILED packages/beds/tests/test_rows.py::test_unit - boom\n"
    )
    r2 = bench.github.add(workflow="beds", conclusion="success", created=day(3))
    bench.github.runs[r2]["head_sha"] = h2
    bench.github.runs[r2]["pull_requests"] = [
        {"number": 40, "base": {"sha": base}, "head": {"sha": h2}}
    ]
    bench.github.attempts[(r2, 1)] = dict(bench.github.runs[r2])
    bench.github.jobs[(r2, 1)] = [
        {
            "id": 9402,
            "name": "test",
            "conclusion": "success",
            "status": "completed",
            "started_at": iso(day(3)),
            "completed_at": iso(day(3) + timedelta(minutes=1)),
            "labels": ["ubuntu-latest"],
            "steps": [
                {
                    "name": "unit",
                    "number": 1,
                    "conclusion": "success",
                    "started_at": iso(day(3)),
                    "completed_at": iso(day(3) + timedelta(seconds=10)),
                },
                {
                    "name": "e2e",
                    "number": 2,
                    "conclusion": "success",
                    "started_at": iso(day(3) + timedelta(seconds=10)),
                    "completed_at": iso(day(3) + timedelta(seconds=20)),
                },
            ],
        }
    ]
    bench.github.compares[(h1, h2)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/rows.py", "status": "modified"}],
    }
    ok(collect_cmd(since_days=7))
    rec = _load(bench)
    # Confirm the log extracted the test name, and neither multi-step pair took it.
    assert rec.tests[f"tests:{r1}:1"]["jobs"][0][3] == [
        "packages/beds/tests/test_rows.py::test_unit"
    ]
    ci_pairs = [line for line in rec.pairs.values() if line["pr"] == 40]  # noqa: PLR2004
    assert len(ci_pairs) == 2  # noqa: PLR2004
    assert all(line["tests_failed"] == [] for line in ci_pairs)


def test_finding_05_service_unavailable_rebuild_and_failed_logs_whole(bench: Bench) -> None:
    """Finding #5/#20/#21: `ServiceUnavailable` during pairing returns `partly` (never raises),
    keeps `state['rebuild']` alive until pairing succeeds, and reports `reached`."""
    _init_repo(bench)
    base, h1, h2 = sha(50), sha(51), sha(52)
    _add_pr_run(
        bench,
        pr=50,
        head_sha=h1,
        base_sha=base,
        conclusion="failure",
        created=day(4),
        log=_runner_header()
        + "2026-07-01T00:00:01Z FAILED packages/beds/tests/test_a.py::test_x\n",
    )
    _add_pr_run(
        bench,
        pr=50,
        head_sha=h2,
        base_sha=base,
        conclusion="success",
        created=day(3),
        log=_runner_header()
        + "2026-07-01T01:00:01Z packages/beds/tests/test_a.py::test_x PASSED\n",
    )
    orig_call = bench.github.call

    def flaky_call(endpoint: str, *args: object, **kwargs: object):
        if "/compare/" in endpoint:
            return github.Answer(503, None, "Service Unavailable (HTTP 503)")
        return orig_call(endpoint, *args, **kwargs)

    bench.monkeypatch.setattr(github, "call", flaky_call)
    res = ok(collect_cmd(since_days=7, rebuild=True))
    ci_src = res["sources"][0]
    assert ci_src["status"] == "partly"
    assert ci_src["reached"]["step"] == "pairs"
    assert ci_src["reached"]["pairs_left"] >= 1
    state = record.load_state(bench.folder())
    assert "rebuild" in state


def test_finding_06_local_skipped_counted_in_report_and_evidence_read(bench: Bench) -> None:
    """Finding #6/#33: local `skipped` verify step is mapped to `not-run` in report output and
    never silently dropped or counted as `passed`."""
    base = _init_repo(bench)
    h1, t1 = _commit_files(bench.checkout, {"packages/beds/src/s.py": "x = 1\n"}, "feat: s")
    _write_runs(
        bench,
        [
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_A,
                "at": iso(day(2)),
                "started": iso(day(2)),
                "head": h1,
                "base": base,
                "tree": t1,
                "clean": True,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_A, "index": 0, "result": "skipped", "seconds": 0.1},
            {"v": 1, "kind": "end", "run": RUN_A, "status": "passed", "tree_at_end": t1},
        ],
    )
    ok(collect_cmd(since_days=7, sources=["runs"]))
    rep = ok(report.gate_outcome_report(days=7, by="check"))
    local_rows = [row for row in rep["rows"] if row["where"] == "local"]
    assert local_rows
    assert local_rows[0]["not-run"] == 1
    assert local_rows[0]["passed"] == 0


def test_finding_07_pr_states_cache_advances_across_budgeted_runs(bench: Bench) -> None:
    """Finding #7/#19: persisted `pr_states` cache skips recently checked open PRs so budgeted
    collections advance to older closed PRs instead of spinning on the first open PR."""
    _init_repo(bench)
    base = sha(70)
    # Seed runs & steps cleanly first (budgeted run below will only need `pulls/{pr}`).
    _add_pr_run(
        bench,
        pr=702,
        head_sha=sha(71),
        base_sha=base,
        conclusion="failure",
        created=day(2),
        log="err\n",
    )
    _add_pr_run(
        bench,
        pr=701,
        head_sha=sha(72),
        base_sha=base,
        conclusion="failure",
        created=day(3),
        log="err\n",
    )
    bench.github.pulls[702] = {"number": 702, "state": "open"}
    bench.github.pulls[701] = {"number": 701, "state": "closed"}

    # Collect through logs, then drop pairs & pr_states to simulate two pending PRs.
    ok(collect_cmd(since_days=7))
    raw_path = bench.folder() / record.RECORD_FILE
    kept = [
        line
        for line in raw_path.read_text(encoding="utf-8").splitlines()
        if json.loads(line).get("kind") != "pair"
    ]
    raw_path.write_text("\n".join(kept) + "\n", encoding="utf-8")
    state = record.load_state(bench.folder())
    state.pop("pr_states", None)
    record.save_state(bench.folder(), state)

    # Budget = 2 requests: 1 for rate_limit + 1 for newest open PR 702 -> stops before PR 701.
    first = ok(collect_cmd(since_days=7, requests=2))
    assert first["superseded"] == 0
    # Second budgeted collection (2 requests): skips cached open PR 702 and resolves closed PR 701!
    second = ok(collect_cmd(since_days=7, requests=2))
    assert second["superseded"] == 1


def test_finding_08_tests_rank_breaks_tie_by_job_count() -> None:
    """Finding #8: two `tests` lines with `log-gone` jobs written in the same millisecond keep the
    line with more recorded jobs."""
    rec = record.Record()
    same_at = iso(NOW)
    line1 = record.checked(
        {
            "id": "tests:800:1",
            "kind": "tests",
            "v": record.RULES,
            "at": same_at,
            "run": 800,
            "attempt": 1,
            "jobs": [["job-a", "log-gone", 0, []]],
        }
    )
    line2 = record.checked(
        {
            "id": "tests:800:1",
            "kind": "tests",
            "v": record.RULES,
            "at": same_at,
            "run": 800,
            "attempt": 1,
            "jobs": [["job-a", "log-gone", 0, []], ["job-b", "log-gone", 0, []]],
        }
    )
    assert line1 is not None and line2 is not None
    rec.add(line1, "m1")
    rec.add(line2, "m1")
    assert len(rec.tests["tests:800:1"]["jobs"]) == 2  # noqa: PLR2004


def test_finding_09_per_file_weakening_and_cpp_doctest() -> None:
    """Finding #9: `detect_test_weakening` evaluates each test file separately and detects C++
    doctest/Catch2 test & assertion removals."""
    file_a_weakened = "@@ -1,2 +1,1 @@\n-    assert x == 1\n"
    file_b_stronger = "@@ -1,1 +1,3 @@\n+    assert y == 2\n+    assert z == 3\n"
    assert "loosened" in pairs_diff.detect_test_weakening([file_a_weakened, file_b_stronger])

    cpp_patch = (
        '@@ -1,4 +1,1 @@\n-TEST_CASE("checks order") {\n-    REQUIRE(rows == expected);\n-}\n'
    )
    assert set(pairs_diff.detect_test_weakening([cpp_patch])) == {"deleted", "loosened"}


def test_finding_10_checked_pair_enforces_invariants() -> None:
    """Finding #10/#34: `checked_pair` rejects contradictory label/source/facts/diff_status."""
    ident = pairs.pair_id("ci", "beds.yml / test / pnpm test:beds", "local", "1001:1")
    bogus = {
        "id": ident,
        "kind": "pair",
        "v": pairs.PAIR_RULES,
        "at": iso(NOW),
        "source": "ci",
        "check": "beds.yml / test / pnpm test:beds",
        "workflow": "beds.yml",
        "where": "local",
        "pr": None,
        "failed_run": 1001,
        "failed_attempt": 1,
        "failed_at": iso(day(2)),
        "attempts": 1,
        "failed_head": sha(1),
        "failed_tree": None,
        "passed_run": None,
        "passed_attempt": None,
        "passed_at": None,
        "passed_head": None,
        "passed_tree": None,
        "label": "confirmed-catch",
        "facts": None,
        "tests_failed": [],
        "tests_passed_later": None,
        "test_changes": [],
        "changed_files": [],
        "diff_status": "none",
    }
    assert record.checked(bogus) is None


def test_finding_11_runs_failures_orders_by_parsed_time_and_skips_invalid(bench: Bench) -> None:
    """Finding #11/#38: duplicate `failures` lines compare parsed datetimes (not raw strings where
    `Z` > `.500Z`) and ignore invalid later candidates."""
    base = _init_repo(bench)
    h1, t1 = _commit_files(bench.checkout, {"packages/beds/src/t.py": "x = 1\n"}, "feat: t")
    _write_runs(
        bench,
        [
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_A,
                "at": "2026-07-01T00:00:00Z",
                "started": iso(day(2)),
                "head": h1,
                "base": base,
                "tree": t1,
                "clean": True,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_A, "index": 0, "result": "failed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_A, "status": "failed", "tree_at_end": t1},
            {
                "v": 1,
                "kind": "failures",
                "run": RUN_A,
                "at": "2026-07-01T00:00:01Z",
                "tests": ["packages/beds/tests/test_old.py::test_older"],
                "total": 1,
            },
            {
                "v": 1,
                "kind": "failures",
                "run": RUN_A,
                "at": "2026-07-01T00:00:01.500Z",
                "tests": ["packages/beds/tests/test_new.py::test_newer"],
                "total": 1,
            },
            {
                "v": 1,
                "kind": "failures",
                "run": RUN_A,
                "at": "2026-07-01T00:00:02Z",
                "tests": "not-a-list",
                "total": "invalid",
            },
        ],
    )
    ok(collect_cmd(since_days=7, sources=["runs"]))
    rec = _load(bench)
    assert rec.verifies[f"verify:{RUN_A}"]["failures"]["tests"] == [
        "packages/beds/tests/test_new.py::test_newer"
    ]


def test_finding_12_dirty_worktree_and_multi_attempt_ci(bench: Bench) -> None:
    """Finding #12 (missing-test): dirty local verify trees pair via git tree objects, and
    multi-attempt CI runs pair attempt 1 -> attempt 2."""
    base = _init_repo(bench)
    _git(bench.checkout, "checkout", "-b", "feat/dirty", base)
    h1, t1 = _commit_files(
        bench.checkout,
        {
            "packages/beds/src/dirty.py": "x = 1\n",
            "packages/beds/tests/test_dirty.py": "def test_d(): assert True\n",
        },
        "feat: base dirty",
    )
    # Create a real git tree object for a dirty working-tree change without committing it.
    (bench.checkout / "packages/beds/src/dirty.py").write_text("x = 2\n", encoding="utf-8")
    _git(bench.checkout, "add", "packages/beds/src/dirty.py")
    t_dirty = _git(bench.checkout, "write-tree")
    _git(bench.checkout, "reset", "--hard", "HEAD")

    _write_runs(
        bench,
        [
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_A,
                "at": iso(day(2)),
                "started": iso(day(2)),
                "head": h1,
                "base": base,
                "tree": t1,
                "clean": False,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_A, "index": 0, "result": "failed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_A, "status": "failed", "tree_at_end": t1},
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_B,
                "at": iso(day(1)),
                "started": iso(day(1)),
                "head": h1,
                "base": base,
                "tree": t_dirty,
                "clean": False,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_B, "index": 0, "result": "passed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_B, "status": "passed", "tree_at_end": t_dirty},
        ],
    )
    collected = ok(collect_cmd(since_days=7, sources=["runs"]))
    assert collected["pairs"] == 1
    rec = _load(bench)
    pair = next(iter(rec.pairs.values()))
    assert pair["label"] == "likely-catch"
    assert pair["facts"]["source"] == 1


def test_finding_14_ci_passing_log_requires_positive_pass_and_detects_skip(bench: Bench) -> None:
    """Finding #14: CI `confirmed-catch` requires positive pass results for the named tests; an
    empty/quiet passing log leaves `tests_passed_later=None` (`likely-catch`) and an explicit skip
    in the passing log classifies as `skipped`."""
    _init_repo(bench)
    base = sha(140)
    # PR 141: passing log omits test results -> likely-catch (NOT confirmed-catch).
    h1, h2 = sha(141), sha(142)
    _add_pr_run(
        bench,
        pr=141,
        head_sha=h1,
        base_sha=base,
        conclusion="failure",
        created=day(4),
        log=_runner_header()
        + "2026-07-01T00:00:01Z FAILED packages/beds/tests/test_a.py::test_x\n",
    )
    _add_pr_run(
        bench,
        pr=141,
        head_sha=h2,
        base_sha=base,
        conclusion="success",
        created=day(3),
        log=_runner_header() + "2026-07-01T01:00:01Z done\n",
    )
    bench.github.compares[(h1, h2)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/a.py", "status": "modified"}],
    }
    # PR 142: passing log explicitly skips the named test for a missing tool -> skipped.
    h3, h4 = sha(143), sha(144)
    _add_pr_run(
        bench,
        pr=142,
        head_sha=h3,
        base_sha=base,
        conclusion="failure",
        created=day(4),
        log=_runner_header()
        + "2026-07-01T00:00:01Z FAILED packages/beds/tests/test_a.py::test_tool\n",
    )
    _add_pr_run(
        bench,
        pr=142,
        head_sha=h4,
        base_sha=base,
        conclusion="success",
        created=day(3),
        log=(
            _runner_header()
            + "2026-07-01T01:00:01Z packages/beds/tests/test_a.py::test_tool "
            + "SKIPPED (missing tool)\n"
        ),
    )
    bench.github.compares[(h3, h4)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/a.py", "status": "modified"}],
    }
    ok(collect_cmd(since_days=7))
    rec = _load(bench)
    by_pr = {line["pr"]: line for line in rec.pairs.values()}
    assert by_pr[141]["label"] == "likely-catch" and by_pr[141]["tests_passed_later"] is None
    assert by_pr[142]["label"] == "skipped" and by_pr[142]["tests_passed_later"] is False


def test_finding_16_free_text_canary_digested_in_failures_and_rejected_in_checked(
    bench: Bench,
) -> None:
    """Finding #16: plain diagnostic text containing a canary is digested at ingestion and rejected
    by `record.checked` if tampered into a shared record."""
    base = _init_repo(bench)
    h1, t1 = _commit_files(bench.checkout, {"packages/beds/src/sec.py": "x = 1\n"}, "feat: sec")
    _write_runs(
        bench,
        [
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_A,
                "at": iso(day(2)),
                "started": iso(day(2)),
                "head": h1,
                "base": base,
                "tree": t1,
                "clean": True,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_A, "index": 0, "result": "failed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_A, "status": "failed", "tree_at_end": t1},
            {
                "v": 1,
                "kind": "failures",
                "run": RUN_A,
                "at": iso(day(2) + timedelta(seconds=5)),
                "tests": [f"ERROR: Bearer token {CANARY} rejected by host"],
                "total": 1,
            },
        ],
    )
    ok(collect_cmd(since_days=7, sources=["runs"]))
    raw = (bench.folder() / record.RECORD_FILE).read_bytes()
    assert CANARY.encode() not in raw
    rec = _load(bench)
    tests_stored = rec.verifies[f"verify:{RUN_A}"]["failures"]["tests"]
    assert len(tests_stored) == 1 and tests_stored[0].startswith("digest:")

    # Shared-record tampered free text in `tests` line is rejected by record.checked.
    tampered = {
        "id": "tests:1600:1",
        "kind": "tests",
        "v": record.RULES,
        "at": iso(NOW),
        "run": 1600,
        "attempt": 1,
        "jobs": [["test", "read", 1, [f"AssertionError: secret {CANARY}"]]],
    }
    assert record.checked(tampered) is None


def test_finding_17_widened_window_reconciles_duplicate_streak(bench: Bench) -> None:
    """Finding #17: widening collection from 4 to 7 days reconciles `1002 -> 1003` and
    `1001 -> 1003` so the single streak is counted once, never twice."""
    _init_repo(bench)
    base, h1, h2, h3 = sha(170), sha(171), sha(172), sha(173)
    _add_pr_run(
        bench, pr=170, head_sha=h1, base_sha=base, conclusion="failure", created=day(6), log="err\n"
    )
    _add_pr_run(
        bench, pr=170, head_sha=h2, base_sha=base, conclusion="failure", created=day(2), log="err\n"
    )
    _add_pr_run(bench, pr=170, head_sha=h3, base_sha=base, conclusion="success", created=day(1))
    bench.github.compares[(h2, h3)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/rows.py", "status": "modified"}],
    }
    bench.github.compares[(h1, h3)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/rows.py", "status": "modified"}],
    }
    narrow = ok(collect_cmd(since_days=4))
    assert narrow["pairs"] == 1
    wide = ok(collect_cmd(since_days=7))
    assert wide["pairs"] == 1


def test_finding_18_interrupted_old_day_held_back_from_folding(bench: Bench) -> None:
    """Finding #18: a 200-day-old streak interrupted during pairing is held back from folding so
    its raw runs are not lost before its pair is written."""
    _init_repo(bench)
    old_day = NOW - timedelta(days=200)
    base, h1, h2 = sha(180), sha(181), sha(182)
    _add_pr_run(
        bench,
        pr=180,
        head_sha=h1,
        base_sha=base,
        conclusion="failure",
        created=old_day,
        log="err\n",
    )
    _add_pr_run(
        bench,
        pr=180,
        head_sha=h2,
        base_sha=base,
        conclusion="success",
        created=old_day + timedelta(minutes=10),
    )
    orig_call = bench.github.call

    def fail_compare(endpoint: str, *args: object, **kwargs: object):
        if "/compare/" in endpoint:
            return github.Answer(503, None, "Service Unavailable (HTTP 503)")
        return orig_call(endpoint, *args, **kwargs)

    bench.monkeypatch.setattr(github, "call", fail_compare)
    res = ok(collect_cmd(since_days=210))
    assert res["pairs"] == 0
    raw_lines, _ = record.parse_lines((bench.folder() / record.RECORD_FILE).read_bytes())
    assert any(line["kind"] == "run" for line in raw_lines), (
        "interrupted old day must not fold away"
    )
    assert not any(line["kind"] == "folded-workflow" for line in raw_lines)


def test_finding_22_ci_orders_by_attempt_started_time(bench: Bench) -> None:
    """Finding #22: CI observations sort by attempt `started` time rather than run `created` time so
    an older run's later retry resolves the intervening failure streak."""
    _init_repo(bench)
    base, h1, h2 = sha(220), sha(221), sha(222)
    # Run 1 created at t=0: attempt 1 fails at t=0, attempt 2 retries & passes at t=20!
    r1 = bench.github.add(
        workflow="beds", conclusion="success", created=day(3, minute=0), earlier=("failure",)
    )
    for att, end_val, started_at, jid in (
        (1, "failure", day(3, minute=0), 9221),
        (2, "success", day(3, minute=20), 9222),
    ):
        run = bench.github.attempts[(r1, att)]
        run["head_sha"] = h1
        run["run_started_at"] = iso(started_at)
        run["pull_requests"] = [{"number": 220, "base": {"sha": base}, "head": {"sha": h1}}]
        bench.github.jobs[(r1, att)] = [
            {
                "id": jid,
                "name": "test",
                "conclusion": end_val,
                "status": "completed",
                "started_at": iso(started_at),
                "completed_at": iso(started_at + timedelta(minutes=1)),
                "labels": ["ubuntu-latest"],
                "steps": [
                    {
                        "name": "pnpm test:beds",
                        "number": 1,
                        "conclusion": end_val,
                        "started_at": iso(started_at),
                        "completed_at": iso(started_at + timedelta(minutes=1)),
                    }
                ],
            }
        ]
    bench.github.runs[r1] = dict(bench.github.attempts[(r1, 2)])
    bench.github.logs[9221] = _runner_header() + "2026-07-01T00:00:01Z err\n"
    bench.github.logs[9222] = _runner_header()

    # Intervening run 2 fails at t=10!
    _add_pr_run(
        bench,
        pr=220,
        head_sha=h2,
        base_sha=base,
        conclusion="failure",
        created=day(3, minute=10),
        log=_runner_header() + "2026-07-01T00:10:01Z err\n",
    )
    ok(collect_cmd(since_days=7))
    rec = _load(bench)
    pairs_220 = [line for line in rec.pairs.values() if line["pr"] == 220]  # noqa: PLR2004
    assert len(pairs_220) == 1
    assert pairs_220[0]["attempts"] == 2  # noqa: PLR2004
    assert pairs_220[0]["passed_run"] == r1 and pairs_220[0]["passed_attempt"] == 2  # noqa: PLR2004


def test_finding_23_null_pr_multi_attempt_pairs_cleanly(bench: Bench) -> None:
    """Finding #23: a multi-attempt CI run whose `pr` is null still pairs attempt 1 -> attempt 2."""
    _init_repo(bench)
    h1 = sha(231)
    r1 = bench.github.add(
        workflow="beds",
        event="push",
        conclusion="success",
        created=day(2, minute=0),
        earlier=("failure",),
    )
    for att, end_val, started_at, jid in (
        (1, "failure", day(2, minute=0), 9231),
        (2, "success", day(2, minute=10), 9232),
    ):
        run = bench.github.attempts[(r1, att)]
        run["head_sha"] = h1
        run["run_started_at"] = iso(started_at)
        run["pull_requests"] = []
        bench.github.jobs[(r1, att)] = [
            {
                "id": jid,
                "name": "test",
                "conclusion": end_val,
                "status": "completed",
                "started_at": iso(started_at),
                "completed_at": iso(started_at + timedelta(minutes=1)),
                "labels": ["ubuntu-latest"],
                "steps": [
                    {
                        "name": "pnpm test:beds",
                        "number": 1,
                        "conclusion": end_val,
                        "started_at": iso(started_at),
                        "completed_at": iso(started_at + timedelta(minutes=1)),
                    }
                ],
            }
        ]
    bench.github.runs[r1] = dict(bench.github.attempts[(r1, 2)])
    bench.github.logs[9231] = _runner_header()
    bench.github.logs[9232] = _runner_header()
    collected = ok(collect_cmd(since_days=7))
    assert collected["pairs"] == 1


def test_finding_24_local_worktree_scope_and_null_head_never_cross_pair(bench: Bench) -> None:
    """Finding #24: equal heads across separate worktrees and null-head runs never cross-pair."""
    base = _init_repo(bench)
    h1, t1 = _commit_files(bench.checkout, {"packages/beds/src/w.py": "x = 1\n"}, "feat: w")
    _write_runs(
        bench,
        [
            # Worktree A fails at h1; worktree B passes at same h1 -> MUST NOT pair.
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_A,
                "at": iso(day(3)),
                "started": iso(day(3)),
                "head": h1,
                "base": base,
                "tree": t1,
                "clean": True,
                "worktree": "/wt/branch-a",
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_A, "index": 0, "result": "failed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_A, "status": "failed", "tree_at_end": t1},
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_B,
                "at": iso(day(2)),
                "started": iso(day(2)),
                "head": h1,
                "base": base,
                "tree": t1,
                "clean": True,
                "worktree": "/wt/branch-b",
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_B, "index": 0, "result": "passed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_B, "status": "passed", "tree_at_end": t1},
            # Null-head runs on same base/machine -> MUST NOT pair.
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_C,
                "at": iso(day(3)),
                "started": iso(day(3)),
                "head": None,
                "base": base,
                "tree": None,
                "clean": True,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_C, "index": 0, "result": "failed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_C, "status": "failed", "tree_at_end": None},
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_D,
                "at": iso(day(2)),
                "started": iso(day(2)),
                "head": None,
                "base": base,
                "tree": None,
                "clean": True,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_D, "index": 0, "result": "passed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_D, "status": "passed", "tree_at_end": None},
        ],
    )
    collected = ok(collect_cmd(since_days=7, sources=["runs"]))
    assert collected["pairs"] == 0


def test_finding_26_github_compare_tracks_branch_added_new_tests(bench: Bench) -> None:
    """Finding #26: GitHub compare fallback detects branch-added tests via `base...passed` so
    modifying a branch-new test counts under `new_tests`, matching local git parity."""
    _init_repo(bench)
    base, h1, h2 = sha(260), sha(261), sha(262)
    _add_pr_run(bench, pr=260, head_sha=h1, base_sha=base, conclusion="failure", created=day(4))
    _add_pr_run(bench, pr=260, head_sha=h2, base_sha=base, conclusion="success", created=day(3))
    bench.github.compares[(h1, h2)] = {
        "status": "ahead",
        "files": [
            {
                "filename": "packages/beds/tests/test_brand_new.py",
                "status": "modified",
                "patch": "@@ -1 +1 @@\n-    assert 1 == 2\n+    assert 1 == 1\n",
            }
        ],
    }
    bench.github.compares[(base, h2)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/tests/test_brand_new.py", "status": "added"}],
    }
    ok(collect_cmd(since_days=7))
    rec = _load(bench)
    pair = next(line for line in rec.pairs.values() if line["pr"] == 260)  # noqa: PLR2004
    assert pair["facts"]["new_tests"] == 1
    assert pair["facts"]["tests"] == 0


def test_finding_28_dotfiles_preserved_and_classified_as_other(bench: Bench) -> None:
    """Finding #28: leading dots in `.github/workflows/ci.yml`, `.nvmrc`, and `.gitignore` are
    preserved rather than stripped into fake source paths."""
    assert pairs_diff.classify_file(".github/workflows/ci.yml") == "other"
    assert pairs_diff.classify_file(".nvmrc") == "dependencies"
    assert pairs_diff.classify_file(".gitignore") == "other"

    base = _init_repo(bench)
    h1, h2 = sha(281), sha(282)
    _add_pr_run(bench, pr=280, head_sha=h1, base_sha=base, conclusion="failure", created=day(4))
    _add_pr_run(bench, pr=280, head_sha=h2, base_sha=base, conclusion="success", created=day(3))
    bench.github.compares[(h1, h2)] = {
        "status": "ahead",
        "files": [{"filename": ".github/workflows/ci.yml", "status": "modified"}],
    }
    ok(collect_cmd(since_days=7))
    rec = _load(bench)
    pair = next(line for line in rec.pairs.values() if line["pr"] == 280)  # noqa: PLR2004
    assert pair["changed_files"] == [".github/workflows/ci.yml"]
    assert pair["facts"]["other"] == 1 and pair["facts"]["source"] == 0


def test_finding_29_exact_to_loose_matcher_detected() -> None:
    """Finding #29: replacing `expect(item).toEqual(expected)` with `expect(item).toBeTruthy()` is
    detected as `loosened`."""
    patch = (
        "@@ -1,2 +1,2 @@\n-    expect(item).toEqual(expected);\n+    expect(item).toBeTruthy();\n"
    )
    assert "loosened" in pairs_diff.detect_test_weakening([patch])


def test_finding_30_local_cwd_restricts_covered_source(bench: Bench) -> None:
    """Finding #30: a local check scoped to `cwd='packages/beds'` does not treat edits in
    `packages/other/` as covered source even if its workflow matches `packages/**`."""
    _git(bench.checkout, "config", "user.email", "test@example.com")
    _git(bench.checkout, "config", "user.name", "Test")
    wf = (
        "name: All\n"
        "on:\n"
        "  pull_request:\n"
        "    paths:\n"
        "      - 'packages/**'\n"
        "jobs:\n"
        "  test:\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - run: pnpm test:beds\n"
    )
    base, _ = _commit_files(bench.checkout, {".github/workflows/beds.yml": wf}, "init")
    _git(bench.checkout, "branch", "-M", "main")
    _git(bench.checkout, "checkout", "-b", "feat/cwd", base)
    h1, t1 = _commit_files(bench.checkout, {"packages/other/src/x.py": "x = 1\n"}, "feat: x1")
    h2, t2 = _commit_files(bench.checkout, {"packages/other/src/x.py": "x = 2\n"}, "feat: x2")

    steps = _plan_steps("pnpm test:beds")
    steps[0]["cwd"] = "packages/beds"
    _write_runs(
        bench,
        [
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_A,
                "at": iso(day(2)),
                "started": iso(day(2)),
                "head": h1,
                "base": base,
                "tree": t1,
                "clean": True,
                "steps": steps,
            },
            {"v": 1, "kind": "step", "run": RUN_A, "index": 0, "result": "failed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_A, "status": "failed", "tree_at_end": t1},
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_B,
                "at": iso(day(1)),
                "started": iso(day(1)),
                "head": h2,
                "base": base,
                "tree": t2,
                "clean": True,
                "steps": steps,
            },
            {"v": 1, "kind": "step", "run": RUN_B, "index": 0, "result": "passed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_B, "status": "passed", "tree_at_end": t2},
        ],
    )
    ok(collect_cmd(since_days=7, sources=["runs"]))
    rec = _load(bench)
    pair = next(iter(rec.pairs.values()))
    assert pair["label"] == "mixed"


def test_finding_31_observed_runner_image_controls_ci_context(bench: Bench) -> None:
    """Finding #31: floating `ubuntu-latest` labels alone leave CI context `unknown`, and differing
    observed runner image versions yield `differs`, blocking false `repeat-passed`."""
    _init_repo(bench)
    base = sha(310)
    # PR 311: same `ubuntu-latest` label, no Runner Image header in logs -> context `unknown`.
    h1 = sha(311)
    _add_pr_run(
        bench, pr=311, head_sha=h1, base_sha=base, conclusion="failure", created=day(4), log="err\n"
    )
    _add_pr_run(
        bench, pr=311, head_sha=h1, base_sha=base, conclusion="success", created=day(3), log="ok\n"
    )
    # PR 312: same `ubuntu-latest` label, DIFFERENT observed Runner Image versions -> `differs`.
    h2 = sha(312)
    _add_pr_run(
        bench,
        pr=312,
        head_sha=h2,
        base_sha=base,
        conclusion="failure",
        created=day(4),
        log=_runner_header("ubuntu-24.04", "20261101.1.0"),
    )
    _add_pr_run(
        bench,
        pr=312,
        head_sha=h2,
        base_sha=base,
        conclusion="success",
        created=day(3),
        log=_runner_header("ubuntu-24.04", "20261110.2.0"),
    )
    ok(collect_cmd(since_days=7))
    rec = _load(bench)
    by_pr = {line["pr"]: line for line in rec.pairs.values()}
    assert by_pr[311]["facts"]["context"] == "unknown" and by_pr[311]["label"] == "mixed"
    assert by_pr[312]["facts"]["context"] == "differs" and by_pr[312]["label"] == "mixed"


def test_finding_32_v1_steps_without_conclusions_not_treated_as_pass() -> None:
    """Finding #32: a v1 `steps` line without `conclusions` has unknown step outcomes (matching
    `report_checks.py`), so it never resolves an open failure streak as a pass."""
    rec = record.Record()
    base = sha(320)
    h1, h2 = sha(321), sha(322)
    shape_jobs = [["test", ["pnpm test:beds"]]]
    digest = record.shape_digest(".github/workflows/beds.yml", shape_jobs)
    for line in (
        {
            "id": f"shape:{digest}",
            "kind": "shape",
            "v": 1,
            "at": iso(NOW),
            "workflow": ".github/workflows/beds.yml",
            "jobs": shape_jobs,
        },
        {
            "id": "run:3201:1",
            "kind": "run",
            "v": 2,
            "at": iso(NOW),
            "run": 3201,
            "attempt": 1,
            "workflow": ".github/workflows/beds.yml",
            "name": "Beds",
            "event": "pull_request",
            "status": "completed",
            "conclusion": "failure",
            "head": h1,
            "base": base,
            "pr": 320,
            "created": iso(day(3)),
            "started": iso(day(3)),
            "updated": iso(day(3)),
        },
        {
            "id": "steps:3201:1",
            "kind": "steps",
            "v": 2,
            "at": iso(NOW),
            "run": 3201,
            "attempt": 1,
            "shape": digest,
            "seconds": [[10, [10]]],
            "conclusions": [["failure", ["failure"]]],
        },
        {
            "id": "run:3202:1",
            "kind": "run",
            "v": 1,
            "at": iso(NOW),
            "run": 3202,
            "attempt": 1,
            "workflow": ".github/workflows/beds.yml",
            "name": "Beds",
            "event": "pull_request",
            "status": "completed",
            "conclusion": "success",
            "head": h2,
            "base": base,
            "pr": 320,
            "created": iso(day(2)),
            "started": iso(day(2)),
            "updated": iso(day(2)),
        },
        {
            "id": "steps:3202:1",
            "kind": "steps",
            "v": 1,
            "at": iso(NOW),
            "run": 3202,
            "attempt": 1,
            "shape": digest,
            "seconds": [[10, [10]]],
        },
    ):
        checked_line = record.checked(line)
        assert checked_line is not None
        rec.add(checked_line, "m1")

    made = pairs.build_ci_pairs(rec, None, None, None, NOW, iso(NOW))
    assert not any(line["passed_run"] == 3202 for line in made)  # noqa: PLR2004


def test_finding_35_cached_unavailable_pair_refreshes_when_evidence_improves(bench: Bench) -> None:
    """Finding #35: a cached CI pair with `diff_status='unavailable'` refreshes when compare
    becomes available after the retry interval, upgrading `mixed` to `likely-catch`."""
    base = _init_repo(bench)
    h_a, h_b = sha(351), sha(352)
    _add_pr_run(bench, pr=350, head_sha=h_a, base_sha=base, conclusion="failure", created=day(4))
    _add_pr_run(bench, pr=350, head_sha=h_b, base_sha=base, conclusion="success", created=day(3))
    # First collection: compare 404 -> unavailable / mixed.
    ok(collect_cmd(since_days=7))
    rec1 = _load(bench)
    p1 = next(line for line in rec1.pairs.values() if line["pr"] == 350)  # noqa: PLR2004
    assert p1["diff_status"] == "unavailable" and p1["label"] == "mixed"

    # Advance clock past retry window and make compare available -> refreshes to likely-catch!
    bench.github.compares[(h_a, h_b)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/u.py", "status": "modified"}],
    }
    later = NOW + timedelta(hours=2)
    bench.monkeypatch.setattr(record, "now", lambda: later)
    ok(collect_cmd(since_days=7))
    rec2 = _load(bench)
    p2 = next(line for line in rec2.pairs.values() if line["pr"] == 350)  # noqa: PLR2004
    assert p2["diff_status"] == "read" and p2["label"] == "likely-catch"


def test_finding_36_shared_job_log_fetch_for_passed_group_and_failed_step(bench: Bench) -> None:
    """Finding #36: a job whose hook group step passed and whose separate regular step failed
    fetches its GitHub job log only once."""
    _git(bench.checkout, "config", "user.email", "test@example.com")
    _git(bench.checkout, "config", "user.name", "Test")
    wf = (
        "name: Beds\n"
        "on:\n"
        "  pull_request:\n"
        "jobs:\n"
        "  test:\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - name: Hooks\n"
        "        run: lefthook run ci\n"
        "      - name: Tests\n"
        "        run: pnpm test:beds\n"
    )
    lefthook = "ci:\n  commands:\n    lint:\n      run: pnpm lint\n"
    base, _ = _commit_files(
        bench.checkout,
        {".github/workflows/beds.yml": wf, "lefthook.yml": lefthook},
        "init",
    )
    _git(bench.checkout, "branch", "-M", "main")
    _git(bench.checkout, "update-ref", "refs/remotes/origin/main", base)

    r1 = bench.github.add(workflow="beds", conclusion="failure", created=day(2))
    bench.github.runs[r1]["head_sha"] = sha(361)
    bench.github.runs[r1]["pull_requests"] = [
        {"number": 360, "base": {"sha": base}, "head": {"sha": sha(361)}}
    ]
    bench.github.attempts[(r1, 1)] = dict(bench.github.runs[r1])
    bench.github.jobs[(r1, 1)] = [
        {
            "id": 9361,
            "name": "test",
            "conclusion": "failure",
            "status": "completed",
            "started_at": iso(day(2)),
            "completed_at": iso(day(2) + timedelta(minutes=1)),
            "labels": ["ubuntu-latest"],
            "steps": [
                {
                    "name": "Hooks",
                    "number": 1,
                    "conclusion": "success",
                    "started_at": iso(day(2)),
                    "completed_at": iso(day(2) + timedelta(seconds=10)),
                },
                {
                    "name": "Tests",
                    "number": 2,
                    "conclusion": "failure",
                    "started_at": iso(day(2) + timedelta(seconds=10)),
                    "completed_at": iso(day(2) + timedelta(seconds=20)),
                },
            ],
        }
    ]
    bench.github.logs[9361] = (
        _runner_header()
        + "2026-07-01T00:00:05Z   SUMMARY: (done in 0.12 seconds)\n"
        + "2026-07-01T00:00:05Z ✔️  lint (0.10 seconds)\n"
        + "2026-07-01T00:00:15Z FAILED packages/beds/tests/test_a.py::test_x\n"
    )
    bench.github.pulls[360] = {"number": 360, "state": "open"}
    ok(collect_cmd(since_days=7))
    log_calls = [c for c in bench.github.asked("logs") if "/jobs/9361/logs" in c]
    assert len(log_calls) == 1


def test_finding_37_rebuild_expired_log_records_unreadable_while_keeping_names(
    bench: Bench,
) -> None:
    """Finding #37: on rebuild after a job log expires, previously read test names are preserved
    while `unreadable_jobs` records that the log is now gone."""
    _init_repo(bench)
    base, h1 = sha(370), sha(371)
    r1 = _add_pr_run(
        bench,
        pr=370,
        head_sha=h1,
        base_sha=base,
        conclusion="failure",
        created=day(2),
        log=_runner_header()
        + "2026-07-01T00:00:01Z FAILED packages/beds/tests/test_a.py::test_keep\n",
    )
    bench.github.pulls[370] = {"number": 370, "state": "open"}
    ok(collect_cmd(since_days=7))
    # Expire the job log and rebuild.
    del bench.github.logs[9000 + r1]
    ok(collect_cmd(since_days=7, rebuild=True))
    rec = _load(bench)
    tests_line = rec.tests[f"tests:{r1}:1"]
    assert tests_line["jobs"] == [["test", "read", 1, ["packages/beds/tests/test_a.py::test_keep"]]]
    assert tests_line["unreadable_jobs"] == [["test", "log-gone"]]


# ── Pass 3 regression tests (Findings #39..#47) ──────────────────────────────


def test_finding_39_pair_retries_stops_retry_storm(bench: Bench) -> None:
    """Finding #39: permanently `unavailable` or headerless `context='unknown'` pairs record a
    local retry timestamp in `state['pair_retries']` so subsequent collections do not loop-fetch."""
    _init_repo(bench)
    base, h1, h2 = sha(390), sha(391), sha(392)
    _add_pr_run(
        bench,
        pr=390,
        head_sha=h1,
        base_sha=base,
        conclusion="failure",
        created=day(4),
        log=_runner_header() + "2026-07-01T00:00:01Z err\n",
    )
    _add_pr_run(
        bench,
        pr=390,
        head_sha=h2,
        base_sha=base,
        conclusion="success",
        created=day(3),
        log="2026-07-01T01:00:01Z ok without runner image header\n",
    )
    bench.github.compares[(h1, h2)] = {
        "status": "diverged",
        "files": [{"filename": "packages/beds/src/x.py", "status": "modified"}],
    }
    ok(collect_cmd(since_days=7))

    # T0 + 2h: retries once and records state["pair_retries"].
    t2 = NOW + timedelta(hours=2)
    bench.monkeypatch.setattr(record, "now", lambda: t2)
    ok(collect_cmd(since_days=7))

    # T0 + 2h01m: MUST NOT re-fetch compare/ or passing job logs!
    calls_before = len(bench.github.calls)
    t3 = NOW + timedelta(hours=2, minutes=1)
    bench.monkeypatch.setattr(record, "now", lambda: t3)
    ok(collect_cmd(since_days=7))
    new_calls = bench.github.calls[calls_before:]
    assert not any("/compare/" in c or c.endswith("/logs") for c in new_calls)


def test_finding_40_pending_days_includes_created_day_on_interruption() -> None:
    """Finding #40: interrupted `build_ci_pairs` records the run's `created` UTC day alongside
    `started` in `progress['pending_days']` so midnight-straddling runs never fold prematurely."""
    rec = record.Record()
    base, h1, h2 = sha(400), sha(401), sha(402)
    shape_jobs = [["test", ["pnpm test:beds"]]]
    digest = record.shape_digest(".github/workflows/beds.yml", shape_jobs)
    for line in (
        {
            "id": f"shape:{digest}",
            "kind": "shape",
            "v": 3,
            "at": iso(NOW),
            "workflow": ".github/workflows/beds.yml",
            "jobs": shape_jobs,
        },
        {
            "id": "run:4001:1",
            "kind": "run",
            "v": 3,
            "at": iso(NOW),
            "run": 4001,
            "attempt": 1,
            "workflow": ".github/workflows/beds.yml",
            "name": "Beds",
            "event": "pull_request",
            "status": "completed",
            "conclusion": "failure",
            "head": h1,
            "base": base,
            "pr": 400,
            "created": "2025-12-01T23:59:00Z",
            "started": "2025-12-02T00:05:00Z",
            "updated": "2025-12-02T00:06:00Z",
        },
        {
            "id": "steps:4001:1",
            "kind": "steps",
            "v": 3,
            "at": iso(NOW),
            "run": 4001,
            "attempt": 1,
            "shape": digest,
            "seconds": [[10, [10]]],
            "conclusions": [["failure", ["failure"]]],
        },
        {
            "id": "run:4002:1",
            "kind": "run",
            "v": 3,
            "at": iso(NOW),
            "run": 4002,
            "attempt": 1,
            "workflow": ".github/workflows/beds.yml",
            "name": "Beds",
            "event": "pull_request",
            "status": "completed",
            "conclusion": "success",
            "head": h2,
            "base": base,
            "pr": 400,
            "created": "2025-12-02T00:10:00Z",
            "started": "2025-12-02T00:10:00Z",
            "updated": "2025-12-02T00:11:00Z",
        },
        {
            "id": "steps:4002:1",
            "kind": "steps",
            "v": 3,
            "at": iso(NOW),
            "run": 4002,
            "attempt": 1,
            "shape": digest,
            "seconds": [[10, [10]]],
        },
    ):
        checked_line = record.checked(line)
        assert checked_line is not None
        rec.add(checked_line, "m1")

    class _StopGitHub:
        def get(self, *_args: object, **_kwargs: object) -> dict:
            raise github.Stop("requests")

    progress: dict[str, object] = {}
    with pytest.raises(github.Stop):
        pairs.build_ci_pairs(
            rec,
            None,
            None,
            _StopGitHub(),
            NOW,
            iso(NOW),
            progress=progress,  # type: ignore[arg-type]
        )
    pending = progress.get("pending_days")
    assert isinstance(pending, set)
    assert "2025-12-01" in pending


def test_finding_41_pytest_unrelated_skip_does_not_mark_fixed_test_skipped() -> None:
    """Finding #41: non-verbose pytest `SKIPPED [1] file.py:99: reason` for an unrelated test in
    the same file does not mark a fixed failing test as `skipped`."""
    log = (
        "2026-07-01T00:00:01Z tests/test_foo.py ..s\n"
        "2026-07-01T00:00:02Z SKIPPED [1] tests/test_foo.py:99: windows only\n"
    )
    assert pairs.check_tests_in_passing_log(log, ["tests/test_foo.py::test_real_bug"]) == "unknown"


def test_finding_42_interrupted_rebuild_resumes_remaining_pairs(bench: Bench) -> None:
    """Finding #42: a `rebuild=True` interrupted during pairing keeps `state['rebuild']` and
    rebuilds remaining stale CI pairs on the resumed `rebuild=False` collection."""
    _init_repo(bench)
    base = sha(420)
    h1, h2 = sha(421), sha(422)
    _add_pr_run(bench, pr=420, head_sha=h1, base_sha=base, conclusion="failure", created=day(4))
    _add_pr_run(bench, pr=420, head_sha=h2, base_sha=base, conclusion="success", created=day(3))
    # First collection: compare missing -> unavailable / mixed.
    ok(collect_cmd(since_days=7))
    rec1 = _load(bench)
    p1 = next(line for line in rec1.pairs.values() if line["pr"] == 420)  # noqa: PLR2004
    assert p1["diff_status"] == "unavailable"

    # Start rebuild=True, but compare fails with 503 so rebuild stops during pairing.
    orig_call = bench.github.call

    def fail_compare(endpoint: str, *args: object, **kwargs: object):
        if "/compare/" in endpoint:
            return github.Answer(503, None, "Service Unavailable (HTTP 503)")
        return orig_call(endpoint, *args, **kwargs)

    bench.monkeypatch.setattr(github, "call", fail_compare)
    ok(collect_cmd(since_days=7, rebuild=True))
    assert "rebuild" in record.load_state(bench.folder())

    # Now compare recovers; resumed collection with rebuild=False MUST rebuild the stale pair!
    bench.monkeypatch.setattr(github, "call", orig_call)
    bench.github.compares[(h1, h2)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/r.py", "status": "modified"}],
    }
    ok(collect_cmd(since_days=7, rebuild=False))
    rec2 = _load(bench)
    p2 = next(line for line in rec2.pairs.values() if line["pr"] == 420)  # noqa: PLR2004
    assert p2["diff_status"] == "read" and p2["label"] == "likely-catch"
    assert "rebuild" not in record.load_state(bench.folder())


def test_finding_43_vitest_file_failed_to_run_kept_verbatim() -> None:
    """Finding #43: projectless Vitest `(the file failed to run)` entries are kept verbatim."""
    name = "packages/beds/src/rows.test.ts (the file failed to run)"
    assert pairs.is_kept_test_name(name) is True
    assert pairs.sanitize_test_name(name) == name


def test_finding_44_checked_pair_rejects_loose_likely_catch_and_empty_weakened() -> None:
    """Finding #44: `checked_pair` rejects `likely-catch` when `facts['tests'] > 0` and rejects
    `tests-weakened` when `facts['tests'] == 0` and `facts['new_tests'] == 0`."""
    ident = pairs.pair_id("ci", "beds.yml / test / pnpm test:beds", "pull_request", "4401:1")
    base_pair = {
        "id": ident,
        "kind": "pair",
        "v": pairs.PAIR_RULES,
        "at": iso(NOW),
        "source": "ci",
        "check": "beds.yml / test / pnpm test:beds",
        "workflow": "beds.yml",
        "where": "pull_request",
        "pr": 440,
        "failed_run": 4401,
        "failed_attempt": 1,
        "failed_at": iso(day(2)),
        "attempts": 1,
        "failed_head": sha(441),
        "failed_tree": None,
        "passed_run": 4402,
        "passed_attempt": 1,
        "passed_at": iso(day(1)),
        "passed_head": sha(442),
        "passed_tree": None,
        "tests_failed": [],
        "tests_passed_later": None,
        "changed_files": ["packages/beds/src/a.py"],
        "diff_status": "read",
    }
    bad_likely = {
        **base_pair,
        "label": "likely-catch",
        "test_changes": [],
        "facts": {
            "source": 1,
            "tests": 1,
            "new_tests": 0,
            "dependencies": 0,
            "other": 0,
            "base": "same",
            "context": "same",
        },
    }
    bad_weakened = {
        **base_pair,
        "label": "tests-weakened",
        "test_changes": ["loosened"],
        "facts": {
            "source": 0,
            "tests": 0,
            "new_tests": 0,
            "dependencies": 0,
            "other": 1,
            "base": "same",
            "context": "same",
        },
    }
    assert record.checked(bad_likely) is None
    assert record.checked(bad_weakened) is None


def test_finding_45_local_rename_and_weaken_test_file_detected(bench: Bench) -> None:
    """Finding #45: renaming a test file while removing an assertion in local git detects
    `loosened` via `git diff -M` with both old and new paths."""
    base = _init_repo(bench)
    _git(bench.checkout, "checkout", "-b", "feat/f45", base)
    h1, _ = _commit_files(
        bench.checkout,
        {
            "packages/beds/tests/test_before.py": (
                "def test_keep():\n"
                "    x = 1\n"
                "    y = 2\n"
                "    z = 3\n"
                "    assert x == 1\n"
                "    assert y == 2\n"
                "    assert z == 3\n"
            )
        },
        "feat: add test",
    )
    h2, _ = _commit_files(
        bench.checkout,
        {
            "packages/beds/tests/test_after.py": (
                "def test_keep():\n"
                "    x = 1\n"
                "    y = 2\n"
                "    z = 3\n"
                "    assert x == 1\n"
                "    assert y == 2\n"
            )
        },
        "refactor: rename and drop assertion",
        delete=["packages/beds/tests/test_before.py"],
    )
    diff = pairs_diff.compute_diff_facts(bench.checkout, None, h1, h2, base, "beds.yml", None, [])
    assert "loosened" in diff.test_changes


def test_finding_46_source_unreadable_in_pairing_degrades_to_partly(bench: Bench) -> None:
    """Finding #46: `SourceUnreadable` raised during pairing (e.g. from `gh.log` allowance check)
    degrades `ci` cleanly to `partly` rather than crashing `gate-outcome-collect`."""
    _init_repo(bench)
    base, h1, h2 = sha(460), sha(461), sha(462)
    _add_pr_run(
        bench,
        pr=460,
        head_sha=h1,
        base_sha=base,
        conclusion="failure",
        created=day(4),
        log=_runner_header()
        + "2026-07-01T00:00:01Z FAILED packages/beds/tests/test_a.py::test_x\n",
    )
    r2 = _add_pr_run(
        bench, pr=460, head_sha=h2, base_sha=base, conclusion="success", created=day(3)
    )
    bench.github.compares[(h1, h2)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/a.py", "status": "modified"}],
    }
    orig_call = bench.github.call
    pass_jid = 9000 + r2

    def unreadable_on_pass_log(endpoint: str, *args: object, **kwargs: object):
        if f"/jobs/{pass_jid}/logs" in endpoint:
            raise github.SourceUnreadable("bad rate_limit response")
        return orig_call(endpoint, *args, **kwargs)

    bench.monkeypatch.setattr(github, "call", unreadable_on_pass_log)
    res = ok(collect_cmd(since_days=7))
    assert res["sources"][0]["status"] == "partly"
    assert res["sources"][0]["reached"]["step"] == "pairs"


def test_finding_47_pair_rank_allows_rebuild_skip_to_replace_likely_catch() -> None:
    """Finding #47: `pair_rank` gives `skipped` equal status rank with `likely-catch` so a later
    rebuild discovering an explicit skip in the passing log displaces the older `likely-catch`."""
    ident = pairs.pair_id("ci", "beds.yml / test / pnpm test:beds", "pull_request", "4701:1")
    common = {
        "id": ident,
        "kind": "pair",
        "v": pairs.PAIR_RULES,
        "source": "ci",
        "check": "beds.yml / test / pnpm test:beds",
        "workflow": "beds.yml",
        "where": "pull_request",
        "pr": 470,
        "failed_run": 4701,
        "failed_attempt": 1,
        "failed_at": iso(day(2)),
        "attempts": 1,
        "failed_head": sha(471),
        "failed_tree": None,
        "passed_run": 4702,
        "passed_attempt": 1,
        "passed_at": iso(day(1)),
        "passed_head": sha(472),
        "passed_tree": None,
        "facts": {
            "source": 1,
            "tests": 0,
            "new_tests": 0,
            "dependencies": 0,
            "other": 0,
            "base": "same",
            "context": "same",
        },
        "tests_failed": ["packages/beds/tests/test_a.py::test_x"],
        "test_changes": [],
        "changed_files": ["packages/beds/src/a.py"],
        "diff_status": "read",
    }
    older = record.checked(
        {**common, "at": iso(NOW), "label": "likely-catch", "tests_passed_later": None}
    )
    newer = record.checked(
        {
            **common,
            "at": iso(NOW + timedelta(seconds=10)),
            "label": "skipped",
            "tests_passed_later": False,
        }
    )
    assert older is not None and newer is not None
    rec = record.Record()
    rec.add(older, "m1")
    rec.add(newer, "m1")
    assert rec.pairs[ident]["label"] == "skipped"


# ── Pass 4 regression tests (Findings #48..#49) ──────────────────────────────


def test_finding_48_subsecond_clock_rebuild_resume_does_not_refetch_rebuilt_pair(
    bench: Bench,
) -> None:
    """Finding #48: on a sub-second wall clock, `pair_retries` and `pr_states` store millisecond
    `at` (`collection._at()`) rather than second-floored `stamp(now)`, so already-rebuilt unchanged
    pairs are not re-fetched on rebuild resume."""
    _init_repo(bench)
    base = sha(480)
    # Newer PR 482 (diverged -> unchanged on rebuild) and older PR 481 (503 on pass 1).
    h1a, h1b = sha(481), sha(482)
    h2a, h2b = sha(483), sha(484)
    _add_pr_run(bench, pr=482, head_sha=h2a, base_sha=base, conclusion="failure", created=day(2))
    _add_pr_run(bench, pr=482, head_sha=h2b, base_sha=base, conclusion="success", created=day(1))
    _add_pr_run(bench, pr=481, head_sha=h1a, base_sha=base, conclusion="failure", created=day(4))
    _add_pr_run(bench, pr=481, head_sha=h1b, base_sha=base, conclusion="success", created=day(3))
    bench.github.compares[(h2a, h2b)] = {
        "status": "diverged",
        "files": [{"filename": "packages/beds/src/a.py", "status": "modified"}],
    }
    ok(collect_cmd(since_days=7))

    # Sub-second wall clock (500ms into the second), matching real datetime.now(UTC).
    ticks = iter([500, 505, 510, 515, 520, 525, 530, 535, 540, 545, 550, 555, 560, 565, 570, 575])
    bench.monkeypatch.setattr(
        record, "now", lambda: NOW + timedelta(seconds=10, milliseconds=next(ticks, 580))
    )
    orig_call = bench.github.call

    def fail_older_compare(endpoint: str, *args: object, **kwargs: object):
        if f"/compare/{h1a}...{h1b}" in endpoint:
            return github.Answer(503, None, "Service Unavailable (HTTP 503)")
        return orig_call(endpoint, *args, **kwargs)

    bench.monkeypatch.setattr(github, "call", fail_older_compare)
    ok(collect_cmd(since_days=7, rebuild=True))
    assert "rebuild" in record.load_state(bench.folder())

    # Resume rebuild: PR 482 was already rebuilt at >= rebuild.since, so MUST NOT be re-fetched!
    bench.monkeypatch.setattr(github, "call", orig_call)
    bench.github.compares[(h1a, h1b)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/b.py", "status": "modified"}],
    }
    calls_before = len(bench.github.calls)
    ok(collect_cmd(since_days=7, rebuild=False))
    new_calls = bench.github.calls[calls_before:]
    assert not any(f"/compare/{h2a}...{h2b}" in c for c in new_calls)
    assert any(f"/compare/{h1a}...{h1b}" in c for c in new_calls)


def test_finding_49_windowed_rebuild_respects_rebuild_start_on_pass_1(bench: Bench) -> None:
    """Finding #49: pass 1 of `gate-outcome-collect --rebuild --since-days 7` respects
    `ci_rebuild.start` instead of re-fetching older pairs outside the 7-day rebuild window."""
    _init_repo(bench)
    base = sha(490)
    h_old_a, h_old_b = sha(491), sha(492)
    h_new_a, h_new_b = sha(493), sha(494)
    _add_pr_run(
        bench, pr=491, head_sha=h_old_a, base_sha=base, conclusion="failure", created=day(20)
    )
    _add_pr_run(
        bench, pr=491, head_sha=h_old_b, base_sha=base, conclusion="success", created=day(19)
    )
    _add_pr_run(
        bench, pr=492, head_sha=h_new_a, base_sha=base, conclusion="failure", created=day(2)
    )
    _add_pr_run(
        bench, pr=492, head_sha=h_new_b, base_sha=base, conclusion="success", created=day(1)
    )
    bench.github.compares[(h_old_a, h_old_b)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/old.py", "status": "modified"}],
    }
    bench.github.compares[(h_new_a, h_new_b)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/new.py", "status": "modified"}],
    }
    ok(collect_cmd(since_days=30))

    # Narrow 7-day rebuild MUST re-fetch PR 492 (inside window) and NOT PR 491 (20 days old)!
    calls_before = len(bench.github.calls)
    ok(collect_cmd(since_days=7, rebuild=True))
    new_calls = bench.github.calls[calls_before:]
    assert any(f"/compare/{h_new_a}...{h_new_b}" in c for c in new_calls)
    assert not any(f"/compare/{h_old_a}...{h_old_b}" in c for c in new_calls)


def _init_plain_git_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    (repo / "README.md").write_text("hi\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=repo, check=True)


def test_gate_outcome_detect_test_weakening_handles_diff_git_literal_and_spaced_paths(
    tmp_path: Path,
) -> None:
    """#6033 (2): detect_test_weakening handles patches quoting 'diff --git ' & spaced paths."""
    patch_with_literal = (
        "@@ -1,4 +1,1 @@\n"
        "-def test_parses_diff():\n"
        '-    sample = "diff --git a/x b/x"\n'
        "-    assert parse(sample) == 1\n"
        "+pass\n"
    )
    assert set(pairs_diff.detect_test_weakening([patch_with_literal])) == {"deleted", "loosened"}

    repo = tmp_path / "repo"
    _init_plain_git_repo(repo)
    test_file = repo / "tests" / "my test.py"
    test_file.parent.mkdir()
    test_file.write_text("def test_one():\n    assert 1 == 1\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "add test"], cwd=repo, check=True)
    c1 = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    test_file.write_text("pass\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "delete test"], cwd=repo, check=True)
    c2 = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    facts = pairs_diff.compute_diff_facts(repo, None, c1, c2, None, "ci.yml", None, [])
    assert "deleted" in facts.test_changes
    assert "loosened" in facts.test_changes

    # Renamed test file whose path contains spaces also resolves its new path accurately.
    body = "".join(f"x{i} = {i}\n" for i in range(20))
    old_file = repo / "tests" / "old test.py"
    old_file.write_text(body + "def test_two():\n    assert 2 == 2\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "add old test"], cwd=repo, check=True)
    c3 = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    old_file.unlink()
    (repo / "tests" / "new test.py").write_text(
        body + "def test_two():\n    pass\n", encoding="utf-8"
    )
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "rename and loosen"], cwd=repo, check=True)
    c4 = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    rename_facts = pairs_diff.compute_diff_facts(repo, None, c3, c4, None, "ci.yml", None, [])
    assert "loosened" in rename_facts.test_changes


def test_gate_outcome_detect_test_weakening_handles_quoted_non_ascii_path(tmp_path: Path) -> None:
    """#6033 (2): git C-quoted non-ASCII test paths are unquoted in name-status and diff."""
    repo = tmp_path / "repo"
    _init_plain_git_repo(repo)
    non_ascii = repo / "tests" / "test_caf\u00e9.py"
    non_ascii.parent.mkdir()
    non_ascii.write_text("def test_cafe():\n    assert 3 == 3\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "add cafe test"], cwd=repo, check=True)
    c1 = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    non_ascii.write_text("pass\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "delete cafe test"], cwd=repo, check=True)
    c2 = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()

    cafe_facts = pairs_diff.compute_diff_facts(repo, None, c1, c2, None, "ci.yml", None, [])
    assert "deleted" in cafe_facts.test_changes
    assert "loosened" in cafe_facts.test_changes


def test_gate_outcome_check_tests_in_passing_log_matches_spaced_pytest_param_ids() -> None:
    """#6033 (3): _PYTEST_PASS_* / _PYTEST_SKIP_* match parametrized IDs containing spaces."""
    from botcore.commands.gate_outcome import pairs_schema

    _status, _total, names = pairs_schema.extract_ci_failing_tests(
        "FAILED tests/test_x.py::test_y[hello world] - AssertionError"
    )
    assert names == ["tests/test_x.py::test_y[hello world]"]
    assert (
        pairs_schema.check_tests_in_passing_log(
            "tests/test_x.py::test_y[hello world] PASSED", names
        )
        == "passed"
    )
    assert (
        pairs_schema.check_tests_in_passing_log(
            "tests/test_x.py::test_y[hello world] SKIPPED", names
        )
        == "skipped"
    )
    assert (
        pairs_schema.check_tests_in_passing_log(
            "PASSED tests/test_x.py::test_y[hello world]", names
        )
        == "passed"
    )
    assert (
        pairs_schema.check_tests_in_passing_log(
            "SKIPPED [1] tests/test_x.py::test_y[hello world] - optional", names
        )
        == "skipped"
    )
    assert (
        pairs_schema.check_tests_in_passing_log(
            "XFAIL tests/test_x.py::test_y[hello world] - expected", names
        )
        == "skipped"
    )


def test_gate_outcome_check_tests_in_passing_log_no_backtracking() -> None:
    """#6033 (3): _PYTEST_NODE matches long pytest names in linear time without backtracking."""
    import time

    from botcore.commands.gate_outcome import pairs_schema

    probe = "tests/test_x.py::" + "a" * 24
    t0 = time.monotonic()
    assert pairs_schema.check_tests_in_passing_log(f"{probe} PASSED", [probe]) == "passed"
    assert time.monotonic() - t0 < 0.25  # noqa: PLR2004

    long_name = "tests/test_x.py::" + "a" * 60 + "[hello world]"
    t1 = time.monotonic()
    assert pairs_schema.check_tests_in_passing_log(f"{long_name} PASSED", [long_name]) == "passed"
    assert time.monotonic() - t1 < 0.25  # noqa: PLR2004


def test_gate_outcome_is_kept_test_name_no_backtracking() -> None:
    """#6033 (3): _PYTEST_ID rejects malformed long pytest names in linear time."""
    import time

    from botcore.commands.gate_outcome import pairs_schema

    probe = "tests/test_x.py::" + "a" * 24 + " trailing"
    t0 = time.monotonic()
    assert pairs_schema.is_kept_test_name(probe) is False
    assert time.monotonic() - t0 < 0.25  # noqa: PLR2004

    long_bad = "tests/test_x.py::" + "a" * 60 + " trailing"
    t1 = time.monotonic()
    assert pairs_schema.is_kept_test_name(long_bad) is False
    assert time.monotonic() - t1 < 0.25  # noqa: PLR2004
