"""Failing-first tests for lushly-dev/afd#5971 items 3, 4, 5 and other-repo collection:

- Item 3: only fails when edited (`tests-changed` only, never real catch or flaky).
- Item 4: when-it-runs check (every test file in exactly one group: every-merge, daily,
  or before-release; slow new test files default to daily).
- Item 5: time budget for the per-merge run (reports when a PR pushes total past budget
  and names the files that added most; missing timing records reported as `unknown`).
- Other-repo collection: a repository without Lefthook collects passing-job `test-files`
  records within its GitHub request/allowance budget and avoids re-fetching non-test jobs.
"""

from __future__ import annotations

import asyncio
import subprocess
from datetime import timedelta
from pathlib import Path

import pytest

from botcore.commands.gate_outcome import gate_outcome_collect as collect_cmd
from botcore.commands.gate_outcome import gate_outcome_report as report_cmd
from botcore.commands.gate_outcome import record
from botcore.commands.gate_outcome.per_file_schema import file_runs_id
from tests.test_gate_outcome import NOW, REPO, Bench, day, iso, ok
from tests.test_gate_outcome_test_files import _pair_line

pytest_plugins = ["tests.test_gate_outcome"]


def _git(root: Path, *args: str, env: dict[str, str] | None = None) -> None:
    import os

    run_env = {**os.environ, **env} if env else None
    subprocess.run(
        ["git", *args],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
        env=run_env,
    )


def _init_repo(bench: Bench, files: dict[str, str]) -> Path:
    root = bench.checkout
    _git(root, "config", "user.email", "test@example.com")
    _git(root, "config", "user.name", "Test")
    for rel, content in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    _git(root, "add", ".")
    base_ts = iso(NOW - timedelta(days=1.0))
    _git(
        root,
        "commit",
        "-q",
        "-m",
        "fixture commit",
        env={"GIT_AUTHOR_DATE": base_ts, "GIT_COMMITTER_DATE": base_ts},
    )
    _git(root, "branch", "-M", "main")
    _git(root, "update-ref", "refs/remotes/origin/main", "HEAD")
    return root


def _write_record(bench: Bench, lines: list[dict], repo: str = REPO) -> Path:
    folder = record.repo_folder(record.state_dir(), repo)
    record.append_lines(folder, lines)
    return folder


def _tf_line(
    run_id: int,
    started_days_ago: float,
    files: list[list],
    *,
    where: str = "pull_request",
    workflow: str = ".github/workflows/beds.yml",
    check: str = "beds.yml / test",
    attempt: int = 1,
) -> dict:
    started = iso(NOW - timedelta(days=started_days_ago))
    ident = file_runs_id("ci", check, where, f"{run_id}:{attempt}")
    line = record.checked(
        {
            "id": ident,
            "kind": "test-files",
            "v": 1,
            "at": iso(NOW),
            "source": "ci",
            "run": run_id,
            "attempt": attempt,
            "workflow": workflow,
            "check": check,
            "where": where,
            "started": started,
            "files": files,
        }
    )
    assert line is not None
    return line


# ── Item 3: Only fails when edited ───────────────────────────────────────────


def test_only_fails_when_edited_distinguishes_all_five_archetypes(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_never_failed.py": "def test_nf(): assert True\n",
            "packages/beds/tests/test_real_catch.py": "def test_rc(): assert True\n",
            "packages/beds/tests/test_edit_only.py": "def test_eo(): assert True\n",
            "packages/beds/tests/test_flaky.py": "def test_fl(): assert True\n",
            "packages/beds/tests/test_edit_with_old_catch.py": "def test_old(): assert True\n",
            "packages/beds/tests/test_missing.py": "def test_m(): assert True\n",
        },
    )
    lines: list[dict] = [
        _tf_line(
            100,
            1.0,
            [
                ["packages/beds/tests/test_never_failed.py", 12.0, "passed"],
                ["packages/beds/tests/test_real_catch.py", 12.0, "failed"],
                ["packages/beds/tests/test_edit_only.py", 12.0, "failed"],
                ["packages/beds/tests/test_flaky.py", 12.0, "failed"],
                ["packages/beds/tests/test_edit_with_old_catch.py", 12.0, "failed"],
            ],
        ),
        _pair_line(
            201,
            1.0,
            label="confirmed-catch",
            tests_failed=["packages/beds/tests/test_real_catch.py::test_rc"],
        ),
        _pair_line(
            203,
            1.2,
            label="tests-changed",
            tests_failed=["packages/beds/tests/test_edit_only.py::test_eo"],
        ),
        _pair_line(
            205,
            0.8,
            label="tests-changed",
            tests_failed=["packages/beds/tests/test_edit_only.py::test_eo"],
        ),
        _pair_line(
            207,
            1.1,
            label="repeat-passed",
            tests_failed=["packages/beds/tests/test_flaky.py::test_fl"],
        ),
        _pair_line(
            209,
            0.9,
            label="tests-changed",
            tests_failed=["packages/beds/tests/test_flaky.py::test_fl"],
        ),
        # Older real catch outside 7-day window disqualifies test_edit_with_old_catch.py.
        _pair_line(
            211,
            20.0,
            label="confirmed-catch",
            tests_failed=["packages/beds/tests/test_edit_with_old_catch.py::test_old"],
        ),
        _pair_line(
            213,
            0.7,
            label="tests-changed",
            tests_failed=["packages/beds/tests/test_edit_with_old_catch.py::test_old"],
        ),
    ]
    _write_record(bench, lines)

    data = ok(report_cmd(days=7, by="test-file"))
    rows = {r["file"]: r for r in data["rows"]}

    assert rows["packages/beds/tests/test_edit_only.py"]["only_fails_when_edited"] is True
    assert rows["packages/beds/tests/test_never_failed.py"]["only_fails_when_edited"] is False
    assert rows["packages/beds/tests/test_real_catch.py"]["only_fails_when_edited"] is False
    assert rows["packages/beds/tests/test_flaky.py"]["only_fails_when_edited"] is False
    assert (
        rows["packages/beds/tests/test_edit_with_old_catch.py"]["only_fails_when_edited"] is False
    )

    assert [item["file"] for item in data["only_fails_when_edited"]] == [
        "packages/beds/tests/test_edit_only.py"
    ]
    assert data["only_fails_when_edited"][0]["tests_changed_failures"] == 2
    assert data["totals"]["only_fails_when_edited_count"] == 1
    assert [n["file"] for n in data["not_observed"]] == ["packages/beds/tests/test_missing.py"]


def test_only_fails_when_edited_is_unknown_when_records_are_missing(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_missing.py": "def test_m(): assert True\n",
        },
    )
    data = ok(report_cmd(days=7, by="test-file"))
    assert data["only_fails_when_edited"] == []
    assert data["totals"]["only_fails_when_edited_count"] is None
    assert data["coverage"]["test_files"]["only_fails_when_edited_status"] == "unknown"


# ── Item 4: When-it-runs check ───────────────────────────────────────────────


def test_when_it_runs_checks_exact_one_group_and_slow_new_defaults_to_daily(
    bench: Bench,
) -> None:
    root = _init_repo(
        bench,
        {
            "botcore.toml": (
                "[gate_outcome]\n"
                "slow_new_test_seconds = 10.0\n"
                "[gate_outcome.test_groups]\n"
                "every-merge = [\n"
                '  "packages/beds/tests/unit/**/*.py",\n'
                '  "packages/beds/tests/overlap.py",\n'
                "]\n"
                'daily = ["packages/beds/tests/slow/**/*.py", "packages/beds/tests/overlap.py"]\n'
                'before-release = ["packages/beds/tests/release/**/*.py"]\n'
            ),
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/unit/test_fast.py": "def test_f(): assert True\n",
            "packages/beds/tests/slow/test_daily.py": "def test_d(): assert True\n",
            "packages/beds/tests/release/test_rel.py": "def test_r(): assert True\n",
            "packages/beds/tests/overlap.py": "def test_o(): assert True\n",
            "packages/beds/tests/test_ungrouped.py": "def test_u(): assert True\n",
        },
    )
    # Add two new test files on the branch: one slow (14s/run -> defaults to daily),
    # one untimed (timing unknown).
    slow_new = root / "packages/beds/tests/unit/test_new_slow.py"
    slow_new.write_text("def test_ns(): assert True\n", encoding="utf-8")
    untimed_new = root / "packages/beds/tests/unit/test_new_untimed.py"
    untimed_new.write_text("def test_nu(): assert True\n", encoding="utf-8")
    _git(root, "add", ".")
    _git(root, "commit", "-m", "add new tests")

    _write_record(
        bench,
        [
            _tf_line(
                301,
                0.2,
                [
                    ["packages/beds/tests/unit/test_fast.py", 1.2, "passed"],
                    ["packages/beds/tests/unit/test_new_slow.py", 14.0, "passed"],
                ],
            )
        ],
    )

    data = ok(report_cmd(days=7, by="test-file", base="origin/main"))
    wir = data["when_it_runs"]
    assert wir["configured"] is True
    assert wir["status"] == "issues"
    assert wir["counts"]["every-merge"] == 3  # test_fast, test_new_slow, test_new_untimed
    assert wir["counts"]["daily"] == 1
    assert wir["counts"]["before-release"] == 1
    assert [u["file"] for u in wir["ungrouped"]] == ["packages/beds/tests/test_ungrouped.py"]
    assert [m["file"] for m in wir["multiple_groups"]] == ["packages/beds/tests/overlap.py"]
    assert wir["multiple_groups"][0]["groups"] == ["every-merge", "daily"]
    assert [s["file"] for s in wir["slow_new_tests"]] == [
        "packages/beds/tests/unit/test_new_slow.py"
    ]
    assert wir["slow_new_tests"][0]["default_group"] == "daily"
    assert wir["new_files_without_timing"] == ["packages/beds/tests/unit/test_new_untimed.py"]


def test_when_it_runs_unconfigured_reports_unconfigured_without_failing(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_a.py": "def test_a(): assert True\n",
        },
    )
    data = ok(report_cmd(days=7, by="test-file"))
    assert data["when_it_runs"]["configured"] is False
    assert data["when_it_runs"]["status"] == "unconfigured"


# ── Item 5: Time budget for the per-merge run ────────────────────────────────


def test_per_merge_budget_reports_over_budget_and_names_top_adders(bench: Bench) -> None:
    root = _init_repo(
        bench,
        {
            "botcore.toml": (
                "[gate_outcome]\n"
                "per_merge_budget_minutes = 1.0\n"
                "[gate_outcome.test_groups]\n"
                'every-merge = ["packages/beds/tests/merge/**/*.py"]\n'
                'daily = ["packages/beds/tests/daily/**/*.py"]\n'
            ),
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/merge/test_base.py": "def test_b(): assert True\n",
            "packages/beds/tests/merge/test_mod.py": "def test_m(): assert True\n",
            "packages/beds/tests/daily/test_huge_daily.py": "def test_d(): assert True\n",
        },
    )
    # Branch adds a new per-merge file (25s) and slows down test_mod.py (10s -> 20s).
    # Total per-merge rises from 45s (0.75 min <= 1.0) to 80s (1.33 min > 1.0).
    # Daily file (300s) must NOT count toward the per-merge budget.
    (root / "packages/beds/tests/merge/test_added.py").write_text(
        "def test_a(): assert True\n", encoding="utf-8"
    )
    (root / "packages/beds/tests/merge/test_mod.py").write_text(
        "def test_m(): assert 1 == 1\n", encoding="utf-8"
    )
    _git(root, "add", ".")
    _git(root, "commit", "-m", "add slow test")

    _write_record(
        bench,
        [
            # Pre-branch baseline run (2 days ago)
            _tf_line(
                401,
                2.0,
                [
                    ["packages/beds/tests/merge/test_base.py", 35.0, "passed"],
                    ["packages/beds/tests/merge/test_mod.py", 10.0, "passed"],
                    ["packages/beds/tests/daily/test_huge_daily.py", 300.0, "passed"],
                ],
            ),
            # Current branch run (0.05 days ago -> after base commit)
            _tf_line(
                402,
                0.05,
                [
                    ["packages/beds/tests/merge/test_base.py", 35.0, "passed"],
                    ["packages/beds/tests/merge/test_mod.py", 20.0, "passed"],
                    ["packages/beds/tests/merge/test_added.py", 25.0, "passed"],
                    ["packages/beds/tests/daily/test_huge_daily.py", 300.0, "passed"],
                ],
            ),
        ],
    )

    data = ok(report_cmd(days=7, by="test-file", base="origin/main"))
    budget = data["per_merge_budget"]
    assert budget["status"] == "measured"
    assert budget["budget_minutes"] == pytest.approx(1.0)
    assert budget["total_minutes"] == pytest.approx(80.0 / 60.0, abs=0.02)
    assert budget["over_budget"] is True
    assert budget["pushed_over_budget"] is True
    assert [a["file"] for a in budget["top_adders"][:2]] == [
        "packages/beds/tests/merge/test_added.py",
        "packages/beds/tests/merge/test_mod.py",
    ]
    assert budget["top_adders"][0]["added_seconds"] == pytest.approx(25.0, abs=0.1)
    assert budget["top_adders"][1]["added_seconds"] == pytest.approx(10.0, abs=0.1)


def test_per_merge_budget_reports_unknown_when_timing_records_are_missing(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_a.py": "def test_a(): assert True\n",
        },
    )
    data = ok(report_cmd(days=7, by="test-file"))
    budget = data["per_merge_budget"]
    assert budget["status"] == "unknown"
    assert budget["total_minutes"] is None
    assert budget["over_budget"] is None


# ── Other-repo collection within GitHub allowance ────────────────────────────


def test_other_repo_without_lefthook_collects_passing_job_test_files_within_allowance(
    bench: Bench,
) -> None:
    _init_repo(
        bench,
        {
            ".github/workflows/ci.yml": (
                "name: CI\n"
                "on: [pull_request]\n"
                "jobs:\n"
                "  unit:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                "      - name: Run pytest\n"
                "        run: pytest --durations=0 -v\n"
                "  lint:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                "      - name: Lint\n"
                "        run: ruff check .\n"
            ),
            "tests/test_alpha.py": "def test_a(): assert True\n",
        },
    )
    pytest_log = (
        "2026-12-23T12:00:01Z tests/test_alpha.py::test_a PASSED\n"
        "2026-12-23T12:00:02Z 3.50s call tests/test_alpha.py::test_a\n"
    )
    lint_log = "2026-12-23T12:00:01Z All checks passed!\n"
    bench.github.make_jobs = lambda _wf, _conc, created, _mins, _att: [
        {
            "name": "unit",
            "conclusion": "success",
            "status": "completed",
            "started_at": iso(created),
            "completed_at": iso(created + timedelta(seconds=10)),
            "labels": ["ubuntu-latest"],
            "steps": [
                {
                    "name": "Run pytest",
                    "number": 1,
                    "conclusion": "success",
                    "started_at": iso(created),
                    "completed_at": iso(created + timedelta(seconds=10)),
                }
            ],
            "_log": pytest_log,
        },
        {
            "name": "lint",
            "conclusion": "success",
            "status": "completed",
            "started_at": iso(created),
            "completed_at": iso(created + timedelta(seconds=5)),
            "labels": ["ubuntu-latest"],
            "steps": [
                {
                    "name": "Lint",
                    "number": 1,
                    "conclusion": "success",
                    "started_at": iso(created),
                    "completed_at": iso(created + timedelta(seconds=5)),
                }
            ],
            "_log": lint_log,
        },
    ]
    bench.github.add(workflow="ci", event="pull_request", conclusion="success", created=day(1))
    first = ok(collect_cmd(since_days=7, sources=["ci"], requests=50))
    assert first["requests_used"] <= 50

    data = ok(report_cmd(days=7, by="test-file"))
    rows = {r["file"]: r for r in data["rows"]}
    assert data["coverage"]["test_files"]["run_records"] == 1
    assert rows["tests/test_alpha.py"]["runs"] == 1
    assert rows["tests/test_alpha.py"]["seconds_per_week"] == pytest.approx(3.5, abs=0.1)

    # Second collection must not re-fetch the lint job log that had no test-file lines.
    before_calls = len(bench.github.calls)
    ok(collect_cmd(since_days=7, sources=["ci"], requests=50))
    new_log_calls = [c for c in bench.github.calls[before_calls:] if c.endswith("/logs")]
    assert new_log_calls == []


def test_invalid_per_merge_budget_override_returns_invalid_input(bench: Bench) -> None:
    _init_repo(bench, {"packages/beds/tests/test_a.py": "def test_a(): assert True\n"})
    res = asyncio.run(report_cmd(days=7, by="test-file", per_merge_budget_minutes=-1.0))
    assert not res.success
    assert res.error is not None
    assert res.error.code == "VALIDATION_ERROR"
    assert res.error.suggestion


# ── Review regression tests (findings 1, 3, 5, 7–12, 14, 17, 20, 27) ─────────


def test_passing_job_logs_run_after_pairs_bounded_and_skip_non_test_scopes(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            ".github/workflows/ci.yml": (
                "name: CI\non: [pull_request]\njobs:\n"
                "  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ruff check .\n"
            ),
            "tests/test_a.py": "def test_a(): assert True\n",
        },
    )
    bench.github.make_jobs = lambda _wf, _conc, created, _mins, _att: [
        {
            "name": "lint",
            "conclusion": "success",
            "status": "completed",
            "started_at": iso(created),
            "completed_at": iso(created + timedelta(seconds=5)),
            "labels": ["ubuntu-latest"],
            "steps": [
                {
                    "name": "Lint",
                    "number": 1,
                    "conclusion": "success",
                    "started_at": iso(created),
                    "completed_at": iso(created + timedelta(seconds=5)),
                }
            ],
            "_log": "2026-12-23T12:00:01Z All checks passed!\n",
        }
    ]
    for offset in range(1, 6):
        bench.github.add(
            workflow="ci", event="pull_request", conclusion="success", created=day(offset)
        )
    ok(collect_cmd(since_days=7, sources=["ci"], requests=80))
    log_calls = [c for c in bench.github.calls if c.endswith("/logs")]
    # Non-test job scope is sampled at most NON_TEST_SAMPLE_LIMIT (2) times, not all 5 runs.
    assert len(log_calls) == 2


def test_partial_per_merge_timing_reports_unknown_not_within_budget(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "botcore.toml": (
                "[gate_outcome]\nper_merge_budget_minutes = 15.0\n"
                '[gate_outcome.test_groups]\nevery-merge = ["tests/**/*.py"]\n'
            ),
            "tests/test_timed.py": "def test_t(): assert True\n",
            "tests/test_untimed.py": "def test_u(): assert True\n",
        },
    )
    _write_record(bench, [_tf_line(501, 0.5, [["tests/test_timed.py", 1.2, "passed"]])])
    data = ok(report_cmd(days=7, by="test-file"))
    budget = data["per_merge_budget"]
    assert budget["status"] == "partial"
    assert budget["over_budget"] is None
    assert budget["pushed_over_budget"] is None
    assert "unknown:" in budget["message"]
    assert "within" not in budget["message"]


def test_response_budget_trims_when_it_runs_and_per_merge_budget_in_single_and_compare(
    bench: Bench,
) -> None:
    import json

    from botcore.commands.gate_outcome.report_compare import MAX_RESPONSE_CHARS

    root = _init_repo(
        bench,
        {
            "botcore.toml": (
                "[gate_outcome]\n"
                '[gate_outcome.test_groups]\nevery-merge = ["packages/alpha/tests/**/*.py"]\n'
            ),
            "packages/alpha/tests/test_seed.py": "def test_seed(): assert True\n",
        },
    )
    tf_entries = []
    for i in range(400):
        rel = (
            f"packages/very-long-package-name-segment-for-budget-check/tests/"
            f"sub_{i:03d}/test_very_long_file_name_for_response_budget_{i:03d}.py"
        )
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("def test_x(): assert True\n", encoding="utf-8")
        if i < 80:
            tf_entries.append([rel, 400.0, "passed"])
    _git(root, "add", ".")
    _git(root, "commit", "-q", "-m", "add many test files")
    _write_record(bench, [_tf_line(510, 1.0, tf_entries), _tf_line(511, 9.0, tf_entries)])

    single = ok(report_cmd(days=7, by="test-file", limit=75, base="origin/main"))
    assert len(json.dumps(single, indent=2)) <= MAX_RESPONSE_CHARS
    assert single["when_it_runs"]["more"]["ungrouped"] > 0
    assert len(single["rows"]) > 1

    compared = ok(
        report_cmd(days=7, by="test-file", limit=75, base="origin/main", compare_ending_days_ago=7)
    )
    assert len(json.dumps(compared, indent=2)) <= MAX_RESPONSE_CHARS
    assert len(compared["rows"]) > 1


def test_unresolved_explicit_base_returns_invalid_input_and_missing_default_marks_unknown(
    bench: Bench,
) -> None:
    root = _init_repo(
        bench,
        {
            "botcore.toml": '[gate_outcome.test_groups]\nevery-merge = ["tests/**/*.py"]\n',
            "tests/test_a.py": "def test_a(): assert True\n",
        },
    )
    res = asyncio.run(report_cmd(days=7, by="test-file", base="typo-ref-does-not-exist"))
    assert not res.success
    assert res.error is not None
    assert res.error.code == "INVALID_INPUT"
    assert res.error.suggestion

    # Remove default refs so omitted base cannot resolve.
    _git(root, "checkout", "-q", "-b", "topic")
    _git(root, "branch", "-D", "main")
    _git(root, "update-ref", "-d", "refs/remotes/origin/main")
    data = ok(report_cmd(days=7, by="test-file"))
    assert data["when_it_runs"]["branch_status"] == "unknown"
    assert data["per_merge_budget"]["branch_status"] == "unknown"
    assert any("default branch" in w for w in data.get("warnings", []))


def test_pushed_over_budget_ignores_unchanged_drift_renames_and_already_over_budget_base(
    bench: Bench,
) -> None:
    root = _init_repo(
        bench,
        {
            "botcore.toml": (
                "[gate_outcome]\nper_merge_budget_minutes = 1.0\n"
                '[gate_outcome.test_groups]\nevery-merge = ["tests/**/*.py"]\n'
            ),
            "tests/test_unchanged.py": "def test_u(): assert True\n",
            "tests/test_old.py": "def test_o(): assert True\n",
        },
    )
    # Pure rename of test_old.py -> test_new.py, while test_unchanged.py drifts from 30s to 35s.
    (root / "tests/test_old.py").unlink()
    (root / "tests/test_new.py").write_text("def test_o(): assert True\n", encoding="utf-8")
    _git(root, "add", "-A")
    _git(root, "commit", "-q", "-m", "rename test")

    _write_record(
        bench,
        [
            _tf_line(
                520,
                2.0,
                [
                    ["tests/test_unchanged.py", 30.0, "passed"],
                    ["tests/test_old.py", 35.0, "passed"],
                ],
            ),
            _tf_line(
                521,
                0.05,
                [
                    ["tests/test_unchanged.py", 35.0, "passed"],
                    ["tests/test_new.py", 35.0, "passed"],
                ],
            ),
        ],
    )
    data = ok(report_cmd(days=7, by="test-file", base="origin/main"))
    budget = data["per_merge_budget"]
    assert budget["over_budget"] is True
    # Base was 35s (unchanged current) + 35s (deleted test_old) = 70s, added = 0s -> not pushed!
    assert budget["pushed_over_budget"] is False
    assert budget["added_minutes"] == pytest.approx(0.0, abs=0.02)

    # Also verify adding 5s on top of an already-over-budget base does not claim pushed_over_budget.
    (root / "tests/test_extra.py").write_text("def test_e(): assert True\n", encoding="utf-8")
    _git(root, "add", "-A")
    _git(root, "commit", "-q", "-m", "add small test")
    _write_record(
        bench,
        [
            _tf_line(
                522,
                0.01,
                [
                    ["tests/test_unchanged.py", 35.0, "passed"],
                    ["tests/test_new.py", 35.0, "passed"],
                    ["tests/test_extra.py", 5.0, "passed"],
                ],
            )
        ],
    )
    data2 = ok(report_cmd(days=7, by="test-file", base="origin/main"))
    assert data2["per_merge_budget"]["over_budget"] is True
    assert data2["per_merge_budget"]["pushed_over_budget"] is False


def test_multi_job_file_in_same_run_sums_seconds_before_averaging(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "botcore.toml": (
                "[gate_outcome]\nper_merge_budget_minutes = 1.0\n"
                '[gate_outcome.test_groups]\nevery-merge = ["tests/**/*.py"]\n'
            ),
            "tests/test_shared.py": "def test_s(): assert True\n",
        },
    )
    _write_record(
        bench,
        [
            _tf_line(530, 0.5, [["tests/test_shared.py", 30.0, "passed"]], check="ci.yml / job-1"),
            _tf_line(530, 0.5, [["tests/test_shared.py", 30.0, "passed"]], check="ci.yml / job-2"),
            _tf_line(530, 0.5, [["tests/test_shared.py", 30.0, "passed"]], check="ci.yml / job-3"),
        ],
    )
    data = ok(report_cmd(days=7, by="test-file"))
    budget = data["per_merge_budget"]
    assert budget["total_minutes"] == pytest.approx(1.5, abs=0.02)
    assert budget["over_budget"] is True


def test_unreadable_passing_job_log_retries_instead_of_marking_checked(bench: Bench) -> None:
    from botcore.commands.gate_outcome import github

    _init_repo(
        bench,
        {
            ".github/workflows/ci.yml": (
                "name: CI\non: [pull_request]\njobs:\n  unit:\n"
                "    runs-on: ubuntu-latest\n    steps:\n      - run: pytest\n"
            ),
            "tests/test_a.py": "def test_a(): assert True\n",
        },
    )
    bench.github.make_jobs = lambda _wf, _conc, created, _mins, _att: [
        {
            "name": "unit",
            "conclusion": "success",
            "status": "completed",
            "started_at": iso(created),
            "completed_at": iso(created + timedelta(seconds=5)),
            "labels": ["ubuntu-latest"],
            "steps": [
                {
                    "name": "Run",
                    "number": 1,
                    "conclusion": "success",
                    "started_at": iso(created),
                    "completed_at": iso(created + timedelta(seconds=5)),
                }
            ],
            "_log": (
                "2026-12-23T12:00:01Z tests/test_a.py::test_a PASSED\n"
                "2026-12-23T12:00:02Z 2.00s call tests/test_a.py::test_a\n"
            ),
        }
    ]
    bench.github.add(workflow="ci", event="pull_request", conclusion="success", created=day(1))

    orig_call = bench.github.call
    fail_once = {"fail": True}

    def flaky_call(endpoint: str, query: str | None = None) -> github.Answer:
        if fail_once["fail"] and endpoint.endswith("/logs"):
            return github.Answer(400, "bad request", None)
        return orig_call(endpoint, query)

    bench.monkeypatch.setattr(github, "call", flaky_call)
    ok(collect_cmd(since_days=7, sources=["ci"], requests=50))
    folder = record.repo_folder(record.state_dir(), REPO)
    st = record.load_state(folder)
    assert not st.get("test_file_logs_checked")
    assert st.get("log_retries")

    # Retry succeeds once log is readable again after clearing backoff window.
    fail_once["fail"] = False
    for entry in st["log_retries"].values():
        entry["at"] = iso(NOW - timedelta(days=2))
    record.save_state(folder, st)
    ok(collect_cmd(since_days=7, sources=["ci"], requests=50))
    data = ok(report_cmd(days=7, by="test-file"))
    assert data["coverage"]["test_files"]["run_records"] == 1


def test_reached_reports_passing_test_logs_left(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            ".github/workflows/ci.yml": (
                "name: CI\non: [pull_request]\njobs:\n  unit:\n"
                "    runs-on: ubuntu-latest\n    steps:\n      - run: pytest\n"
            ),
            "tests/test_a.py": "def test_a(): assert True\n",
        },
    )
    bench.github.add(workflow="ci", event="pull_request", conclusion="success", created=day(1))
    bench.github.add(workflow="ci", event="pull_request", conclusion="failure", created=day(2))
    # Tiny request cap stops before passing logs run; reached() must expose passing_test_logs_left.
    res = ok(collect_cmd(since_days=7, sources=["ci"], requests=2))
    ci_source = next(s for s in res["sources"] if s["source"] == "ci")
    assert "passing_test_logs_left" in ci_source["reached"]


def test_only_fails_when_edited_excludes_unexplained_failed_runs(bench: Bench) -> None:
    _init_repo(bench, {"tests/test_unpaired.py": "def test_u(): assert True\n"})
    _write_record(
        bench,
        [
            _tf_line(540, 2.0, [["tests/test_unpaired.py", 2.0, "failed"]]),
            _tf_line(541, 1.5, [["tests/test_unpaired.py", 2.0, "failed"]]),
            _tf_line(542, 1.0, [["tests/test_unpaired.py", 2.0, "failed"]]),
            _pair_line(
                542,
                1.0,
                label="tests-changed",
                tests_failed=["tests/test_unpaired.py::test_u"],
            ),
        ],
    )
    data = ok(report_cmd(days=7, by="test-file"))
    assert data["only_fails_when_edited"] == []
    assert data["rows"][0]["only_fails_when_edited"] is False


def test_glob_matching_treats_brackets_literally_matching_js() -> None:
    from botcore.commands.gate_outcome.report_test_groups import match_glob

    assert match_glob("app/[slug]/page.test.ts", "app/[slug]/*.test.ts") is True
    assert match_glob("tests/a/x.py", "tests/[ab]/*.py") is False


def test_slow_new_test_in_before_release_is_not_flagged(bench: Bench) -> None:
    root = _init_repo(
        bench,
        {
            "botcore.toml": (
                "[gate_outcome]\nslow_new_test_seconds = 10.0\n"
                '[gate_outcome.test_groups]\nevery-merge = ["tests/unit/**/*.py"]\n'
                'before-release = ["tests/release/**/*.py"]\n'
            ),
            "tests/unit/test_fast.py": "def test_f(): assert True\n",
        },
    )
    rel = root / "tests/release/test_new_release.py"
    rel.parent.mkdir(parents=True, exist_ok=True)
    rel.write_text("def test_r(): assert True\n", encoding="utf-8")
    _git(root, "add", ".")
    _git(root, "commit", "-q", "-m", "add release test")
    _write_record(
        bench, [_tf_line(550, 0.05, [["tests/release/test_new_release.py", 25.0, "passed"]])]
    )

    data = ok(report_cmd(days=7, by="test-file", base="origin/main"))
    assert data["when_it_runs"]["slow_new_tests"] == []
    assert data["when_it_runs"]["status"] == "ok"


def test_passing_job_logs_dedupe_across_machines_and_skip_non_success_conclusions() -> None:
    from types import SimpleNamespace

    from botcore.commands.gate_outcome.per_file_extract import passing_test_file_jobs_left

    rec = SimpleNamespace(
        runs={
            "run:10:1": {
                "run": 10,
                "attempt": 1,
                "status": "completed",
                "workflow": ".github/workflows/ci.yml",
                "event": "pull_request",
                "created": "2026-12-23T10:00:00Z",
            }
        },
        steps={
            "steps:10:1": {
                "shape": "s1",
                "job_ids": [1001, 1002, 1003],
                "failed_jobs": [],
                "conclusions": [["success", []], ["skipped", []], ["success", []]],
            }
        },
        shapes={"s1": {"jobs": [["job-a", []], ["job-b", []], ["job-c", []]]}},
        test_files={},
        states={"other-machine": {"test_file_logs_checked": {"1001": "2026-12-23T11:00:00Z"}}},
    )
    left = passing_test_file_jobs_left(rec, {}, lambda _r: True, cutoff="2026-12-20T00:00:00Z")
    # 1001 checked by other-machine, 1002 skipped -> only 1003 remains.
    assert [job_id for _, job_id, _ in left] == [1003]


def test_option_like_base_ref_is_rejected_with_end_of_options(bench: Bench) -> None:
    _init_repo(bench, {"tests/test_a.py": "def test_a(): assert True\n"})
    res = asyncio.run(report_cmd(days=7, by="test-file", base="--help"))
    assert not res.success
    assert res.error is not None
    assert res.error.code in ("VALIDATION_ERROR", "INVALID_INPUT")
    assert res.error.suggestion


def test_short_since_days_keeps_seven_day_non_test_ttl_and_checked_cache(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            ".github/workflows/ci.yml": (
                "name: CI\non: [pull_request]\njobs:\n  lint:\n"
                "    runs-on: ubuntu-latest\n    steps:\n      - run: ruff check .\n"
            ),
            "tests/test_a.py": "def test_a(): assert True\n",
        },
    )
    folder = record.repo_folder(record.state_dir(), REPO)
    four_days_ago = iso(NOW - timedelta(days=4))
    record.save_state(
        folder,
        {
            "version": 1,
            "machine": "bench",
            "repo": REPO,
            "test_file_logs_checked": {"9999": four_days_ago},
            "non_test_job_names": {"ci.yml / lint": {"empty": 2, "at": four_days_ago}},
        },
    )
    ok(collect_cmd(since_days=1, sources=["ci"], requests=50))
    st = record.load_state(folder)
    assert "9999" in st.get("test_file_logs_checked", {})
    assert "ci.yml / lint" in st.get("non_test_job_names", {})


def test_non_test_job_names_merge_keeps_higher_empty_count_across_machines() -> None:
    from types import SimpleNamespace

    from botcore.commands.gate_outcome.per_file_extract import passing_test_file_jobs_left

    rec = SimpleNamespace(
        runs={
            "run:11:1": {
                "run": 11,
                "attempt": 1,
                "status": "completed",
                "workflow": ".github/workflows/ci.yml",
                "event": "pull_request",
                "created": "2026-12-23T10:00:00Z",
            }
        },
        steps={
            "steps:11:1": {
                "shape": "s1",
                "job_ids": [2001],
                "failed_jobs": [],
                "conclusions": [["success", []]],
            }
        },
        shapes={"s1": {"jobs": [["lint", []]]}},
        test_files={},
        states={
            "machine-a": {
                "non_test_job_names": {"ci.yml / lint": {"empty": 2, "at": "2026-12-23T11:00:00Z"}}
            }
        },
    )
    local_state = {
        "non_test_job_names": {"ci.yml / lint": {"empty": 1, "at": "2026-12-23T11:05:00Z"}}
    }
    left = passing_test_file_jobs_left(
        rec, local_state, lambda _r: True, cutoff="2026-12-20T00:00:00Z"
    )
    assert left == []
