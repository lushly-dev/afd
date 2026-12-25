"""Tests for `gate-outcome-report --by test-file` (lushly-dev/afd#5971 items 1 and 2):
per-test-file cost (time per week), runs, real catches, last real catch, the costly-and-quiet
list suggesting a later run (never deletion), merge-queue undercounting caveat with never-failed
shown separately, configurable thresholds with stated defaults, and missing records reported as
unknown (never silent zeros).
"""

from __future__ import annotations

import subprocess
from datetime import timedelta
from pathlib import Path

import pytest

from botcore.commands.gate_outcome import gate_outcome_report as report_cmd
from botcore.commands.gate_outcome import pairs_schema, record
from botcore.commands.gate_outcome.per_file_schema import file_runs_id
from botcore.config import GateOutcomeConfig
from tests.test_gate_outcome import NOW, REPO, Bench, day, iso, ok, sha


def _git(repo: Path, *args: str) -> str:
    done = subprocess.run(
        ["git", *args],
        cwd=repo,
        capture_output=True,
        text=True,
        check=True,
    )
    return done.stdout.strip()


def _init_repo(bench: Bench, files: dict[str, str]) -> str:
    _git(bench.checkout, "config", "user.email", "test@example.com")
    _git(bench.checkout, "config", "user.name", "Test")
    for rel, text in files.items():
        target = bench.checkout / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
    _git(bench.checkout, "add", "-A")
    _git(bench.checkout, "commit", "-q", "-m", "init")
    _git(bench.checkout, "branch", "-M", "main")
    head = _git(bench.checkout, "rev-parse", "HEAD")
    _git(bench.checkout, "update-ref", "refs/remotes/origin/main", head)
    return head


def _tf_line(  # noqa: PLR0913 - synthetic test-files record fixture
    run_id: int,
    started_days_ago: float,
    files: list[list],
    *,
    where: str = "merge_group",
    workflow: str = ".github/workflows/beds.yml",
    check: str = "beds.yml / test / pytest",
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


def _pair_line(  # noqa: PLR0913 - synthetic failure-to-pass pair fixture
    run_id: int,
    failed_days_ago: float,
    *,
    label: str,
    tests_failed: list[str],
    where: str = "pull_request",
    workflow: str = "beds.yml",
    check: str = "beds.yml / test / pytest",
) -> dict:
    failed_at = iso(NOW - timedelta(days=failed_days_ago))
    passed_at = iso(NOW - timedelta(days=failed_days_ago) + timedelta(minutes=10))
    ident = pairs_schema.pair_id("ci", check, where, f"{run_id}:1")
    facts: dict[str, object]
    test_changes: list[str] = []
    changed_files: list[str] = []
    tests_passed_later: bool | None = True
    diff_status = "read"
    if label == "confirmed-catch":
        facts = {
            "source": 1,
            "tests": 0,
            "new_tests": 0,
            "dependencies": 0,
            "other": 0,
            "base": "same",
            "context": "same",
        }
        changed_files = ["packages/beds/src/auth.py"]
    elif label == "tests-changed":
        facts = {
            "source": 0,
            "tests": 1,
            "new_tests": 0,
            "dependencies": 0,
            "other": 0,
            "base": "same",
            "context": "same",
        }
        changed_files = ["packages/beds/tests/test_brittle.py"]
    elif label == "repeat-passed":
        facts = {
            "source": 0,
            "tests": 0,
            "new_tests": 0,
            "dependencies": 0,
            "other": 0,
            "base": "same",
            "context": "same",
        }
        diff_status = "same"
    else:
        raise AssertionError(f"unexpected label {label}")
    line = record.checked(
        {
            "id": ident,
            "kind": "pair",
            "v": pairs_schema.PAIR_RULES,
            "at": iso(NOW),
            "source": "ci",
            "check": check,
            "workflow": workflow,
            "where": where,
            "pr": run_id,
            "failed_run": run_id,
            "failed_attempt": 1,
            "failed_at": failed_at,
            "attempts": 1,
            "failed_head": sha(run_id),
            "failed_tree": sha(run_id + 1000),
            "passed_run": run_id + 1,
            "passed_attempt": 1,
            "passed_at": passed_at,
            "passed_head": sha(run_id + 1),
            "passed_tree": sha(run_id + 2000),
            "label": label,
            "facts": facts,
            "tests_failed": tests_failed,
            "tests_passed_later": tests_passed_later,
            "test_changes": test_changes,
            "changed_files": changed_files,
            "diff_status": diff_status,
        }
    )
    assert line is not None
    return line


def _write_record(bench: Bench, lines: list[dict]) -> None:
    folder = record.repo_folder(record.state_dir(), REPO)
    record.append_lines(folder, lines)
    record.save_state(
        folder,
        {
            "version": 1,
            "machine": "bench",
            "record_id": "rec-1",
            "repo": REPO,
            "collected_at": iso(NOW),
            "lists": {
                f"{iso(day(7))}/{iso(NOW)}": {
                    "at": iso(NOW),
                    "settled": False,
                    "runs": len(lines),
                    "to_now": True,
                }
            },
            "ci": {"status": "read", "at": iso(NOW), "start": iso(day(7))},
        },
    )


@pytest.fixture
def bench(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Bench:
    return Bench(tmp_path, monkeypatch)


def test_gate_outcome_config_has_stated_defaults_and_rejects_invalid() -> None:
    cfg = GateOutcomeConfig()
    assert cfg.costly_minutes_per_week == 5.0
    assert cfg.quiet_min_runs == 20

    custom = GateOutcomeConfig(costly_minutes_per_week=2.5, quiet_min_runs=10)
    assert custom.costly_minutes_per_week == 2.5
    assert custom.quiet_min_runs == 10

    with pytest.raises(ValueError):
        GateOutcomeConfig(costly_minutes_per_week=0)
    with pytest.raises(ValueError):
        GateOutcomeConfig(costly_minutes_per_week=True)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        GateOutcomeConfig(quiet_min_runs=0)
    with pytest.raises(ValueError):
        GateOutcomeConfig(quiet_min_runs=True)


def test_checked_validates_test_files_record_lines_and_strips_unknown_fields() -> None:
    ident = file_runs_id("ci", "beds.yml / test / pytest", "pull_request", "10:1")
    valid = record.checked(
        {
            "id": ident,
            "kind": "test-files",
            "v": 1,
            "at": iso(NOW),
            "source": "ci",
            "run": 10,
            "attempt": 1,
            "workflow": ".github/workflows/beds.yml",
            "check": "beds.yml / test / pytest",
            "where": "pull_request",
            "started": iso(NOW - timedelta(hours=2)),
            "files": [["tests/test_a.py", 12.5, "passed"], ["tests/test_b.py", None, "failed"]],
            "extra_prose": "should be dropped",
        }
    )
    assert valid is not None
    assert "extra_prose" not in valid
    assert valid["files"] == [
        ["tests/test_a.py", 12.5, "passed"],
        ["tests/test_b.py", None, "failed"],
    ]

    # Traversal path, duplicate path, negative seconds, boolean seconds, unknown outcome rejected.
    bad_cases = [
        [["../escape.py", 1.0, "passed"]],
        [["tests/test_a.py", 1.0, "passed"], ["tests/test_a.py", 2.0, "passed"]],
        [["tests/test_a.py", -1.0, "passed"]],
        [["tests/test_a.py", True, "passed"]],
        [["tests/test_a.py", 1.0, "flaky"]],
    ]
    for bad_files in bad_cases:
        assert (
            record.checked(
                {
                    "id": ident,
                    "kind": "test-files",
                    "v": 1,
                    "at": iso(NOW),
                    "source": "ci",
                    "run": 10,
                    "attempt": 1,
                    "workflow": ".github/workflows/beds.yml",
                    "check": "beds.yml / test / pytest",
                    "where": "pull_request",
                    "started": iso(NOW - timedelta(hours=2)),
                    "files": bad_files,
                }
            )
            is None
        )


def test_report_by_test_file_covers_all_five_cases_and_costly_quiet_list(bench: Bench) -> None:
    """Made-up run records with:
    1. a file that never failed (costly & quiet -> suggested for later run, never deletion)
    2. a file with a real catch (excluded from costly & quiet, records last_real_catch)
    3. a file fixed only by editing the test (0 real catches, never_failed=False)
    4. a flaky file (0 real catches, never_failed=False, repeat-passed)
    5. a tracked test file with missing records (reported as unknown in not_observed, never 0)
    """
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_never_failed.py": "def test_ok(): assert True\n",
            "packages/beds/tests/test_real_catch.py": "def test_auth(): assert True\n",
            "packages/beds/tests/test_brittle.py": "def test_snap(): assert True\n",
            "packages/beds/tests/test_flaky.py": "def test_race(): assert True\n",
            "packages/beds/tests/test_missing_records.py": "def test_unseen(): assert True\n",
        },
    )

    lines: list[dict] = []
    # 25 runs over 7 days (3.57 runs/day):
    # - test_never_failed: 25 * 20s = 500s (8.33 min/wk) -> costly & quiet
    # - test_real_catch: 25 * 24s = 600s (10.0 min/wk), 1 confirmed-catch -> excluded
    # - test_brittle: 25 * 18s = 450s (7.5 min/wk), 2 tests-changed -> costly, never_failed=False
    # - test_flaky: 25 * 15s = 375s (6.25 min/wk), 2 repeat-passed -> costly, never_failed=False
    for i in range(25):
        age = 0.2 + i * 0.25
        lines.append(
            _tf_line(
                100 + i,
                age,
                [
                    ["packages/beds/tests/test_never_failed.py", 20.0, "passed"],
                    [
                        "packages/beds/tests/test_real_catch.py",
                        24.0,
                        "failed" if i == 2 else "passed",
                    ],
                    [
                        "packages/beds/tests/test_brittle.py",
                        18.0,
                        "failed" if i in (4, 8) else "passed",
                    ],
                    [
                        "packages/beds/tests/test_flaky.py",
                        15.0,
                        "failed" if i in (5, 9) else "passed",
                    ],
                ],
                where="merge_group" if i % 2 == 0 else "pull_request",
            )
        )

    catch_ts = iso(NOW - timedelta(days=1.5))
    lines.extend(
        [
            _pair_line(
                501,
                1.5,
                label="confirmed-catch",
                tests_failed=["packages/beds/tests/test_real_catch.py::test_auth"],
                where="pull_request",
            ),
            _pair_line(
                502,
                2.0,
                label="tests-changed",
                tests_failed=["packages/beds/tests/test_brittle.py::test_snap"],
                where="pull_request",
            ),
            _pair_line(
                503,
                3.0,
                label="tests-changed",
                tests_failed=["packages/beds/tests/test_brittle.py::test_snap"],
                where="pull_request",
            ),
            _pair_line(
                504,
                2.5,
                label="repeat-passed",
                tests_failed=["packages/beds/tests/test_flaky.py::test_race"],
                where="merge_group",
            ),
            _pair_line(
                505,
                3.5,
                label="repeat-passed",
                tests_failed=["packages/beds/tests/test_flaky.py::test_race"],
                where="merge_group",
            ),
        ]
    )
    _write_record(bench, lines)

    data = ok(report_cmd(days=7, by="test-file"))
    rows_by_file = {row["file"]: row for row in data["rows"]}

    # 1. Never failed
    nf = rows_by_file["packages/beds/tests/test_never_failed.py"]
    assert nf["runs"] == 25
    assert nf["minutes_per_week"] == pytest.approx(8.33, abs=0.05)
    assert nf["real_catches"] == 0
    assert nf["last_real_catch"] is None
    assert nf["never_failed"] is True
    assert nf["catch_status"] == "never-failed"

    # 2. Real catch
    rc = rows_by_file["packages/beds/tests/test_real_catch.py"]
    assert rc["runs"] == 25
    assert rc["minutes_per_week"] == pytest.approx(10.0, abs=0.05)
    assert rc["real_catches"] == 1
    assert rc["catches"] == {"confirmed": 1, "likely": 0}
    assert rc["last_real_catch"] == catch_ts
    assert rc["never_failed"] is False
    assert rc["catch_status"] == "caught"

    # 3. Fixed only by editing the test
    br = rows_by_file["packages/beds/tests/test_brittle.py"]
    assert br["runs"] == 25
    assert br["real_catches"] == 0
    assert br["last_real_catch"] is None
    assert br["never_failed"] is False
    assert br["catch_status"] == "no-catch-on-record"
    assert br["labels"]["tests-changed"] == 2

    # 4. Flaky
    fl = rows_by_file["packages/beds/tests/test_flaky.py"]
    assert fl["runs"] == 25
    assert fl["real_catches"] == 0
    assert fl["last_real_catch"] is None
    assert fl["never_failed"] is False
    assert fl["catch_status"] == "no-catch-on-record"
    assert fl["labels"]["repeat-passed"] == 2

    # 5. Missing records reported as unknown, never as a row of zeros
    assert "packages/beds/tests/test_missing_records.py" not in rows_by_file
    not_obs = {item["file"]: item for item in data["not_observed"]}
    assert "packages/beds/tests/test_missing_records.py" in not_obs
    assert not_obs["packages/beds/tests/test_missing_records.py"]["status"] == "unknown"

    # Costly and quiet list: includes never_failed, brittle, flaky; excludes real_catch & missing
    cq = {item["file"]: item for item in data["costly_and_quiet"]}
    assert set(cq) == {
        "packages/beds/tests/test_never_failed.py",
        "packages/beds/tests/test_brittle.py",
        "packages/beds/tests/test_flaky.py",
    }
    assert cq["packages/beds/tests/test_never_failed.py"]["never_failed"] is True
    assert cq["packages/beds/tests/test_brittle.py"]["never_failed"] is False
    assert cq["packages/beds/tests/test_flaky.py"]["never_failed"] is False
    for item in cq.values():
        assert item["suggested_action"] == "move-to-later-run"
        assert "later" in item["suggestion"].lower() or "daily" in item["suggestion"].lower()
        assert "delete" not in item["suggested_action"].lower()

    # Merge-queue caveat is explicit in output notes
    notes_text = " ".join(data["notes"]).lower()
    assert "merge queue" in notes_text
    assert "undercount" in notes_text
    assert "never" in notes_text

    # Stated default thresholds are reported
    assert data["settings"]["costly_minutes_per_week"] == 5.0
    assert data["settings"]["quiet_min_runs"] == 20
    assert data["settings"]["source"] == "default"


def test_settings_from_botcore_toml_and_overrides_change_costly_quiet_list(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "botcore.toml": (
                "[gate_outcome]\ncostly_minutes_per_week = 12.0\nquiet_min_runs = 10\n"
            ),
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_mid.py": "def test_m(): assert True\n",
        },
    )
    # 15 runs * 30s = 450s = 7.5 min/wk (below 12.0 configured, above 5.0 default)
    lines = [
        _tf_line(200 + i, 0.2 + i * 0.3, [["packages/beds/tests/test_mid.py", 30.0, "passed"]])
        for i in range(15)
    ]
    _write_record(bench, lines)

    configured = ok(report_cmd(days=7, by="test-file"))
    assert configured["settings"]["costly_minutes_per_week"] == 12.0
    assert configured["settings"]["quiet_min_runs"] == 10
    assert configured["settings"]["source"] == "botcore.toml"
    assert configured["costly_and_quiet"] == []

    overridden = ok(
        report_cmd(days=7, by="test-file", costly_minutes_per_week=6.0, quiet_min_runs=10)
    )
    assert overridden["settings"]["costly_minutes_per_week"] == 6.0
    assert overridden["settings"]["source"] == "override"
    assert [row["file"] for row in overridden["costly_and_quiet"]] == [
        "packages/beds/tests/test_mid.py"
    ]


def test_missing_timing_and_pair_only_files_report_unknown_not_zero(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_untimed.py": "def test_u(): assert True\n",
            "packages/beds/tests/test_pair_only.py": "def test_p(): assert True\n",
        },
    )
    lines = [
        *[
            _tf_line(
                300 + i,
                0.2 + i * 0.2,
                [["packages/beds/tests/test_untimed.py", None, "passed"]],
            )
            for i in range(25)
        ],
        _pair_line(
            601,
            1.0,
            label="confirmed-catch",
            tests_failed=["packages/beds/tests/test_pair_only.py::test_p"],
        ),
    ]
    _write_record(bench, lines)

    data = ok(report_cmd(days=7, by="test-file"))
    rows = {row["file"]: row for row in data["rows"]}

    untimed = rows["packages/beds/tests/test_untimed.py"]
    assert untimed["runs"] == 25
    assert untimed["minutes_per_week"] is None
    assert untimed["cost_status"] == "unknown"
    # Unknown cost must never put a file on costly_and_quiet
    assert data["costly_and_quiet"] == []

    pair_only = rows["packages/beds/tests/test_pair_only.py"]
    assert pair_only["runs"] is None
    assert pair_only["runs_status"] == "unknown"
    assert pair_only["minutes_per_week"] is None
    assert pair_only["cost_status"] == "unknown"
    assert pair_only["real_catches"] == 1
    assert pair_only["never_failed"] is False


def test_multi_week_normalization_prior_last_catch_and_filters(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_old_catch.py": "def test_o(): assert True\n",
            "packages/shed/package.json": '{"name": "shed"}\n',
            "packages/shed/tests/test_other.py": "def test_s(): assert True\n",
        },
    )
    # 20 runs spread across 14 days * 30s = 600s total = 10 min / 2 weeks = 5.0 min/week
    lines = [
        _tf_line(
            400 + i,
            0.3 + i * 0.6,
            [
                ["packages/beds/tests/test_old_catch.py", 30.0, "passed"],
                ["packages/shed/tests/test_other.py", 6.0, "passed"],
            ],
        )
        for i in range(20)
    ]
    # Real catch 20 days ago (before the 14-day window): real_catches in window is 0,
    # but last_real_catch still records the older catch date.
    old_catch_ts = iso(NOW - timedelta(days=20))
    lines.append(
        _pair_line(
            701,
            20.0,
            label="confirmed-catch",
            tests_failed=["packages/beds/tests/test_old_catch.py::test_o"],
        )
    )
    _write_record(bench, lines)

    data = ok(report_cmd(days=14, by="test-file", area="packages/beds"))
    assert [row["file"] for row in data["rows"]] == ["packages/beds/tests/test_old_catch.py"]
    row = data["rows"][0]
    assert row["runs"] == 20
    assert row["minutes"] == pytest.approx(10.0, abs=0.05)
    assert row["minutes_per_week"] == pytest.approx(5.0, abs=0.05)
    assert row["real_catches"] == 0
    assert row["last_real_catch"] == old_catch_ts
    assert row["never_failed"] is False
    assert row["catch_status"] == "no-catch-on-record"
    assert [cq["file"] for cq in data["costly_and_quiet"]] == [
        "packages/beds/tests/test_old_catch.py"
    ]
    assert data["costly_and_quiet"][0]["last_real_catch"] == old_catch_ts
    assert data["costly_and_quiet"][0]["never_failed"] is False

    # Stray filter for by="test-file" is refused with INVALID_INPUT.
    import asyncio

    bad = asyncio.run(report_cmd(days=7, by="test-file", due=True))
    assert not bad.success
    assert bad.error is not None and bad.error.code == "INVALID_INPUT"


def test_publish_and_load_record_preserve_test_files_lines(bench: Bench, tmp_path: Path) -> None:
    from botcore.commands.skill_usage.store import Local

    folder = record.repo_folder(record.state_dir(), REPO)
    line = _tf_line(801, 1.0, [["packages/beds/tests/test_pub.py", 12.0, "passed"]])
    _write_record(bench, [line])
    shared = tmp_path / "shared"
    shared.mkdir()
    assert record.publish(folder, shared, "bench", REPO) is True

    other_state = tmp_path / "other-state"
    loaded = record.load_record(other_state, REPO, Local(machine="reader", shared=shared))
    assert line["id"] in loaded.test_files
    assert loaded.test_files[line["id"]]["files"] == [
        ["packages/beds/tests/test_pub.py", 12.0, "passed"]
    ]


def test_collect_extracts_test_files_from_ci_logs_and_feeds_report(bench: Bench) -> None:
    from botcore.commands.gate_outcome import gate_outcome_collect as collect_cmd

    _init_repo(
        bench,
        {
            "package.json": '{"scripts": {"check": "lefthook run check"}}\n',
            "lefthook.yml": "check:\n  commands:\n    test:\n      run: vitest run\n",
            ".github/workflows/beds.yml": (
                "name: Beds\n"
                "on: [pull_request]\n"
                "jobs:\n"
                "  quality:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                "      - name: Quality gate\n"
                "        run: pnpm check\n"
            ),
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/src/a.test.ts": "it('a', () => {});\n",
            "packages/beds/src/b.test.ts": "it('b', () => {});\n",
        },
    )
    vitest_log = (
        "2026-12-23T12:00:01Z ✓ packages/beds/src/a.test.ts (4 tests) 15.0s\n"
        "2026-12-23T12:00:02Z ✓ packages/beds/src/b.test.ts (2 tests) 500ms\n"
        "2026-12-23T12:00:03Z summary: (done in 15.50 seconds)\n"
        "2026-12-23T12:00:03Z ✔️ test (15.50 seconds)\n"
    )
    bench.github.make_jobs = lambda _wf, _conc, created, _mins, _att: [
        {
            "name": "quality",
            "conclusion": "success",
            "status": "completed",
            "started_at": iso(created),
            "completed_at": iso(created + timedelta(seconds=20)),
            "labels": ["ubuntu-latest"],
            "steps": [
                {
                    "name": "Quality gate",
                    "number": 1,
                    "conclusion": "success",
                    "started_at": iso(created),
                    "completed_at": iso(created + timedelta(seconds=20)),
                }
            ],
            "_log": vitest_log,
        }
    ]
    bench.github.add(workflow="beds", event="pull_request", conclusion="success", created=day(2))
    ok(collect_cmd(since_days=7, sources=["ci"]))

    data = ok(report_cmd(days=7, by="test-file"))
    rows = {row["file"]: row for row in data["rows"]}
    assert data["coverage"]["test_files"]["run_records"] == 1
    assert rows["packages/beds/src/a.test.ts"]["runs"] == 1
    assert rows["packages/beds/src/a.test.ts"]["seconds_per_week"] == pytest.approx(15.0, abs=0.1)
    assert rows["packages/beds/src/b.test.ts"]["seconds_per_week"] == pytest.approx(0.5, abs=0.1)


def test_prior_failure_outside_window_clears_never_failed(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_old_flake.py": "def test_f(): assert True\n",
        },
    )
    lines = [
        _pair_line(
            903,
            20.0,
            label="repeat-passed",
            tests_failed=["packages/beds/tests/test_old_flake.py::test_f"],
        ),
        *[
            _tf_line(
                1000 + i,
                0.2 + i * 0.25,
                [["packages/beds/tests/test_old_flake.py", 20.0, "passed"]],
            )
            for i in range(20)
        ],
    ]
    _write_record(bench, lines)
    data = ok(report_cmd(days=7, by="test-file"))
    row = data["rows"][0]
    assert row["never_failed"] is False
    assert row["catch_status"] == "no-catch-on-record"


def test_zero_run_records_reports_unknown_costly_and_quiet(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_only_pair.py": "def test_p(): assert True\n",
        },
    )
    _write_record(
        bench,
        [
            _pair_line(
                904,
                1.0,
                label="repeat-passed",
                tests_failed=["packages/beds/tests/test_only_pair.py::test_p"],
            )
        ],
    )
    data = ok(report_cmd(days=7, by="test-file"))
    assert data["totals"]["costly_and_quiet_count"] is None
    assert data["coverage"]["test_files"]["costly_and_quiet_status"] == "unknown"
    assert any("test-files" in w for w in data["warnings"])


def test_prior_catch_pair_order_preserves_last_real_catch(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_pair_order.py": "def test_o(): assert True\n",
        },
    )
    old_catch_ts = iso(NOW - timedelta(days=20))
    _write_record(
        bench,
        [
            _pair_line(
                901,
                20.0,
                label="confirmed-catch",
                tests_failed=["packages/beds/tests/test_pair_order.py::test_o"],
            ),
            _pair_line(
                902,
                1.0,
                label="repeat-passed",
                tests_failed=["packages/beds/tests/test_pair_order.py::test_o"],
            ),
        ],
    )
    data = ok(report_cmd(days=7, by="test-file"))
    row = {r["file"]: r for r in data["rows"]}["packages/beds/tests/test_pair_order.py"]
    assert row["last_real_catch"] == old_catch_ts


def test_missing_days_warning_kept_for_test_file_grouping(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_partial.py": "def test_p(): assert True\n",
        },
    )
    _write_record(
        bench,
        [_tf_line(1101, 1.0, [["packages/beds/tests/test_partial.py", 12.0, "passed"]])],
    )
    data = ok(report_cmd(days=30, by="test-file"))
    assert any("does not hold every run" in w for w in data["warnings"])


def test_cost_threshold_uses_unrounded_minutes_per_week(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_boundary.py": "def test_b(): assert True\n",
        },
    )
    # 20 * 14.99s = 299.8s = 4.9967 min/wk (< 5.0 threshold even though rounded is 5.00).
    _write_record(
        bench,
        [
            _tf_line(
                1200 + i,
                0.2 + i * 0.25,
                [["packages/beds/tests/test_boundary.py", 14.99, "passed"]],
            )
            for i in range(20)
        ],
    )
    data = ok(report_cmd(days=7, by="test-file"))
    assert data["costly_and_quiet"] == []


def test_costly_and_quiet_had_failures_excludes_unknown_status(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_unknown_out.py": "def test_u(): assert True\n",
        },
    )
    _write_record(
        bench,
        [
            _tf_line(
                1300 + i,
                0.2 + i * 0.25,
                [
                    [
                        "packages/beds/tests/test_unknown_out.py",
                        20.0,
                        "unknown" if i == 0 else "passed",
                    ]
                ],
            )
            for i in range(20)
        ],
    )
    data = ok(report_cmd(days=7, by="test-file"))
    assert [c["file"] for c in data["costly_and_quiet"]] == [
        "packages/beds/tests/test_unknown_out.py"
    ]
    assert data["totals"]["costly_and_quiet_had_failures"] == 0


def test_malformed_gate_outcome_config_emits_warning(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "botcore.toml": 'gate_outcome = "malformed"\n',
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_cfg.py": "def test_c(): assert True\n",
        },
    )
    _write_record(
        bench,
        [_tf_line(1401, 1.0, [["packages/beds/tests/test_cfg.py", 10.0, "passed"]])],
    )
    data = ok(report_cmd(days=7, by="test-file"))
    assert any("gate_outcome" in w for w in data["warnings"])


def test_compare_response_budget_trims_costly_and_quiet(bench: Bench) -> None:
    import json

    from botcore.commands.gate_outcome.report_checks import MAX_RESPONSE_CHARS
    from botcore.commands.gate_outcome.report_compare import fit_compare_response_budget

    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_many_000.py": "def test_0(): assert True\n",
        },
    )
    many_files = [
        [
            f"packages/beds/src/features/verification/suites/test_many_costly_quiet_file_{n:03d}.py",
            20.0,
            "passed",
        ]
        for n in range(75)
    ]
    many_lines = [
        *[_tf_line(2000 + i, 0.2 + i * 0.25, many_files) for i in range(20)],
        *[_tf_line(2100 + i, 7.2 + i * 0.25, many_files) for i in range(20)],
    ]
    _write_record(bench, many_lines)
    compared = ok(report_cmd(days=7, compare_ending_days_ago=7, by="test-file", limit=75))
    encoded = json.dumps({"success": True, "data": compared}, indent=2)
    assert len(encoded) <= MAX_RESPONSE_CHARS
    # Trimming costly_and_quiet before rows preserves multiple rows in the compare response.
    assert len(compared["rows"]) > 1

    # Even when both sides' costly_and_quiet lists alone exceed MAX_RESPONSE_CHARS,
    # fit_compare_response_budget trims them back under budget.
    cq_entry = {
        "file": "packages/beds/src/features/verification/suites/test_many_costly_quiet_000.py",
        "area": "packages/beds",
        "minutes_per_week": 10.0,
        "seconds_per_week": 600.0,
        "runs": 20,
        "real_catches": 0,
        "last_real_catch": None,
        "failures": 1,
        "labels": {
            "confirmed-catch": 0,
            "likely-catch": 0,
            "tests-changed": 0,
            "repeat-passed": 1,
            "repeat-failed": 0,
            "superseded": 0,
            "unresolved": 0,
            "no-diff": 0,
        },
        "never_failed": False,
        "catch_status": "no-catch-on-record",
        "merge_queue_runs": 10,
        "suggested_action": "move-to-later-run",
        "suggestion": "Consider moving to a slower or less frequent suite.",
    }
    payload = {
        "rows": [{"file": "packages/beds/tests/test_a.py"}],
        "costly_and_quiet": [dict(cq_entry, file=f"{cq_entry['file']}.{i}") for i in range(75)],
        "not_observed": [],
        "more": {"rows": 0, "costly_and_quiet": 0, "not_observed": 0},
        "compare": {
            "rows": [{"file": "packages/beds/tests/test_a.py"}],
            "costly_and_quiet": [dict(cq_entry, file=f"{cq_entry['file']}.{i}") for i in range(75)],
            "not_observed": [],
            "more": {"rows": 0, "costly_and_quiet": 0, "not_observed": 0},
        },
    }
    fit_compare_response_budget(payload)
    assert len(json.dumps({"success": True, "data": payload}, indent=2)) <= MAX_RESPONSE_CHARS
    assert (
        payload["more"]["costly_and_quiet"] > 0
        or payload["compare"]["more"]["costly_and_quiet"] > 0
    )


def test_extract_test_file_runs_handles_adversarial_lines_in_linear_time() -> None:
    import time

    from botcore.commands.gate_outcome.per_file_extract import extract_test_file_runs

    adversarial = "\n".join(
        [
            "a/" * 25_000 + "nospace",
            "✓ a.test.ts (" + "test" * 10_000,
            "✓ [chromium] › a.test.ts:1:1 › " + "x" * 25_000,
        ]
    )
    started = time.monotonic()
    assert extract_test_file_runs(adversarial) == [["a.test.ts", None, "passed"]]
    assert time.monotonic() - started < 0.5


def test_extract_test_file_runs_all_runners_and_rejects_bad_paths() -> None:
    from botcore.commands.gate_outcome.per_file_extract import extract_test_file_runs

    log = "\n".join(
        [
            "✓ packages/beds/src/a.test.ts (5 tests) 250ms",
            "❯ |proj| packages/beds/src/b.test.ts (1 failed) 1.2s",
            "0.42s call packages/beds/tests/test_py.py::test_one",
            "packages/beds/tests/test_py.py::test_one PASSED",
            "FAILED packages/beds/tests/test_py_fail.py::test_two",
            "  ✓  1 [chromium] › e2e/home.spec.ts:10:5 › loads (1.5s)",
            "  ×  2 [chromium] › e2e/fail.spec.ts:20:5 › crashes (250ms)",
            "✔ scripts/check.test.mjs (300ms)",
            "     Running tests/integration.rs (target/debug/deps/integration-abc)",
            "test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; finished in 2.40s",
            "✓ ../outside.test.ts (1 test) 10ms",
            "✓ /etc/passwd.test.ts (1 test) 10ms",
            "✓ https://example.com/a.test.ts (1 test) 10ms",
        ]
    )
    got = {row[0]: (row[1], row[2]) for row in extract_test_file_runs(log)}
    assert got["packages/beds/src/a.test.ts"] == (0.25, "passed")
    assert got["packages/beds/src/b.test.ts"] == (1.2, "failed")
    assert got["packages/beds/tests/test_py.py"] == (0.42, "passed")
    assert got["packages/beds/tests/test_py_fail.py"] == (None, "failed")
    assert got["e2e/home.spec.ts"] == (1.5, "passed")
    assert got["e2e/fail.spec.ts"] == (0.25, "failed")
    assert got["scripts/check.test.mjs"] == (0.3, "passed")
    assert got["tests/integration.rs"] == (2.4, "passed")
    assert not any(
        bad in got
        for bad in ("../outside.test.ts", "/etc/passwd.test.ts", "https://example.com/a.test.ts")
    )


def test_collect_and_report_by_test_file_matches_step_and_job_check_filters(bench: Bench) -> None:
    from botcore.commands.gate_outcome import gate_outcome_collect as collect_cmd

    _init_repo(
        bench,
        {
            "package.json": '{"scripts": {"check": "lefthook run check"}}\n',
            "lefthook.yml": "check:\n  commands:\n    test:\n      run: vitest run\n",
            ".github/workflows/beds.yml": (
                "name: Beds\n"
                "on: [pull_request]\n"
                "jobs:\n"
                "  quality:\n"
                "    runs-on: ubuntu-latest\n"
                "    steps:\n"
                "      - name: Quality gate\n"
                "        run: pnpm check\n"
            ),
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/src/a.test.ts": "it('a', () => {});\n",
        },
    )
    vitest_log = (
        "2026-12-23T12:00:01Z ✓ packages/beds/src/a.test.ts (4 tests) 15.0s\n"
        "2026-12-23T12:00:02Z summary: (done in 15.00 seconds)\n"
        "2026-12-23T12:00:02Z ✔️ test (15.00 seconds)\n"
    )
    bench.github.make_jobs = lambda _wf, _conc, created, _mins, _att: [
        {
            "name": "quality",
            "conclusion": "success",
            "status": "completed",
            "started_at": iso(created),
            "completed_at": iso(created + timedelta(seconds=20)),
            "labels": ["ubuntu-latest"],
            "steps": [
                {
                    "name": "Quality gate",
                    "number": 1,
                    "conclusion": "success",
                    "started_at": iso(created),
                    "completed_at": iso(created + timedelta(seconds=20)),
                }
            ],
            "_log": vitest_log,
        }
    ]
    bench.github.add(workflow="beds", event="pull_request", conclusion="success", created=day(2))
    ok(collect_cmd(since_days=7, sources=["ci"]))
    _write_record(
        bench,
        [
            _pair_line(
                3001,
                1.0,
                label="confirmed-catch",
                check="beds.yml / quality / Quality gate / test",
                workflow=".github/workflows/beds.yml",
                tests_failed=["packages/beds/src/a.test.ts > a"],
            )
        ],
    )

    step_data = ok(
        report_cmd(days=7, by="test-file", check="beds.yml / quality / Quality gate / test")
    )
    step_row = {r["file"]: r for r in step_data["rows"]}["packages/beds/src/a.test.ts"]
    assert step_row["runs"] == 1
    assert step_row["real_catches"] == 1

    job_data = ok(report_cmd(days=7, by="test-file", check="beds.yml / quality"))
    job_row = {r["file"]: r for r in job_data["rows"]}["packages/beds/src/a.test.ts"]
    assert job_row["runs"] == 1
    assert job_row["real_catches"] == 1


def test_local_where_filter_omits_ci_missing_days_warning(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_local.py": "def test_l(): assert True\n",
        },
    )
    local_started = iso(NOW - timedelta(days=1.0))
    local_run = "00000000-0000-4000-8000-000000000001"
    local_line = record.checked(
        {
            "id": file_runs_id("local", "local / test", "local", local_run),
            "kind": "test-files",
            "v": 1,
            "at": iso(NOW),
            "source": "local",
            "run": local_run,
            "attempt": None,
            "workflow": "local",
            "check": "local / test",
            "where": "local",
            "started": local_started,
            "files": [["packages/beds/tests/test_local.py", 12.0, "passed"]],
        }
    )
    assert local_line is not None
    _write_record(bench, [local_line])
    data = ok(report_cmd(days=30, by="test-file", where="local"))
    assert not any("does not hold every run" in w for w in data["warnings"])


def test_zero_run_records_reasoning_says_costly_and_quiet_unknown(bench: Bench) -> None:
    import asyncio

    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_only_pair.py": "def test_p(): assert True\n",
        },
    )
    _write_record(
        bench,
        [
            _pair_line(
                3201,
                1.0,
                label="repeat-passed",
                tests_failed=["packages/beds/tests/test_only_pair.py::test_p"],
            )
        ],
    )
    res = asyncio.run(report_cmd(days=7, by="test-file"))
    assert res.success
    assert res.reasoning is not None
    assert "costly and quiet unknown" in res.reasoning


def test_null_check_test_files_line_does_not_match_leading_slash_check(bench: Bench) -> None:
    _init_repo(
        bench,
        {
            "packages/beds/package.json": '{"name": "beds"}\n',
            "packages/beds/tests/test_null_chk.py": "def test_n(): assert True\n",
        },
    )
    started = iso(NOW - timedelta(days=1.0))
    line = record.checked(
        {
            "id": file_runs_id("ci", ".github/workflows/beds.yml", "pull_request", "4001:1"),
            "kind": "test-files",
            "v": 1,
            "at": iso(NOW),
            "source": "ci",
            "run": 4001,
            "attempt": 1,
            "workflow": ".github/workflows/beds.yml",
            "check": None,
            "where": "pull_request",
            "started": started,
            "files": [["packages/beds/tests/test_null_chk.py", 10.0, "passed"]],
        }
    )
    assert line is not None
    _write_record(bench, [line])
    data = ok(report_cmd(days=7, by="test-file", check=" / bogus"))
    assert data["coverage"]["test_files"]["run_records"] == 0
