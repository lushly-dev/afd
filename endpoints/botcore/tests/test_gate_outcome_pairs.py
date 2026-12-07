"""Tests for Phase 3B (`lushly-dev/afd#3488`): CI failing-test extraction, local `runs.jsonl`
`failures` ingestion, changed-file diff facts, failure-to-pass streak pairing, all 10 labels,
fold preservation, canary secrecy, and `gate-outcome-collect` pair counts."""

from __future__ import annotations

import json
import subprocess
from datetime import timedelta
from pathlib import Path

import pytest

from botcore.commands.disk import steps
from botcore.commands.gate_outcome import pairs, pairs_diff, record, runs
from botcore.commands.skill_usage import store
from tests.test_gate_outcome import (
    CANARY,
    NOW,
    REPO,
    Bench,
    collect_cmd,
    day,
    iso,
    ok,
    sha,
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


RUN_A = "11111111-1111-4111-8111-111111111111"
RUN_B = "22222222-2222-4222-8222-222222222222"
RUN_C = "33333333-3333-4333-8333-333333333333"
RUN_D = "44444444-4444-4444-8444-444444444444"
RUN_E = "55555555-5555-4555-8555-555555555555"
RUN_F = "66666666-6666-4666-8666-666666666666"
RUN_G = "77777777-7777-4777-8777-777777777777"
RUN_H = "88888888-8888-4888-8888-888888888888"


def _git(repo: Path, *args: str) -> str:
    done = subprocess.run(
        ["git", *args],
        cwd=repo,
        capture_output=True,
        text=True,
        check=True,
    )
    return done.stdout.strip()


def _commit_files(
    repo: Path, files: dict[str, str], msg: str, *, delete: list[str] | None = None
) -> tuple[str, str]:
    for rel, content in files.items():
        target = repo / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    for rel in delete or []:
        (repo / rel).unlink()
    _git(repo, "add", "-A")
    _git(repo, "commit", "-m", msg)
    head = _git(repo, "rev-parse", "HEAD")
    tree = _git(repo, "rev-parse", "HEAD^{tree}")
    return head, tree


def _init_repo(bench: Bench) -> str:
    """Seed `bench.checkout` with a valid main branch and `.github/workflows/beds.yml`."""
    _git(bench.checkout, "config", "user.email", "test@example.com")
    _git(bench.checkout, "config", "user.name", "Test")
    wf = (
        "name: Beds\n"
        "on:\n"
        "  pull_request:\n"
        "    paths:\n"
        "      - 'packages/beds/**'\n"
        "jobs:\n"
        "  test:\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - run: pnpm test:beds\n"
    )
    head, _tree = _commit_files(bench.checkout, {".github/workflows/beds.yml": wf}, "init: beds")
    _git(bench.checkout, "branch", "-M", "main")
    return head


def _load(bench: Bench) -> record.Record:
    return record.load_record(record.state_dir(), REPO, store.local())


def _write_runs(bench: Bench, lines: list[dict]) -> None:
    bench.monkeypatch.setenv(runs.RUNS_ENV, str(bench.tmp / "verify-runs"))
    folder = runs.runs_dir(REPO)
    assert folder is not None
    folder.mkdir(parents=True, exist_ok=True)
    text = "".join(json.dumps(line) + "\n" for line in lines)
    (folder / runs.RUNS_FILE).write_text(text, encoding="utf-8")


def _plan_steps(name: str = "pnpm test:beds") -> list[dict]:
    return [
        {
            "name": name,
            "workflow": "beds.yml",
            "run": name,
            "cwd": None,
            "origin": {"job": "test", "leg": "test", "step": name},
            "group": None,
        }
    ]


def _add_pr_run(  # noqa: PLR0913 - test helper for PR workflow runs
    bench: Bench,
    *,
    pr: int,
    head_sha: str,
    base_sha: str,
    conclusion: str,
    created,
    step_conclusion: str | None = None,
    log: str | None = None,
    labels: list[str] | None = None,
    workflow: str = "beds",
) -> int:
    run_id = bench.github.add(workflow=workflow, conclusion=conclusion, created=created)
    run = bench.github.runs[run_id]
    run["head_sha"] = head_sha
    run["pull_requests"] = [{"number": pr, "base": {"sha": base_sha}, "head": {"sha": head_sha}}]
    bench.github.attempts[(run_id, 1)] = dict(run)
    end = created + timedelta(minutes=2)
    job_id = 9000 + run_id
    step_end = step_conclusion if step_conclusion is not None else conclusion
    bench.github.jobs[(run_id, 1)] = [
        {
            "id": job_id,
            "name": "test",
            "conclusion": conclusion,
            "status": "completed",
            "started_at": iso(created),
            "completed_at": iso(end),
            "runner_name": CANARY,
            "labels": labels if labels is not None else ["ubuntu-latest"],
            "steps": [
                {
                    "name": "Set up job",
                    "number": 1,
                    "conclusion": "success",
                    "started_at": iso(created),
                    "completed_at": iso(created + timedelta(seconds=5)),
                },
                {
                    "name": "pnpm test:beds",
                    "number": 2,
                    "conclusion": step_end,
                    "started_at": iso(created + timedelta(seconds=5)),
                    "completed_at": iso(end),
                },
            ],
        }
    ]
    if log is not None:
        # the checkout's merge line: the base the run tested, which the collector reads (#4470)
        checkout = f"2026-07-01T00:00:00.5000000Z HEAD is now at 0000000 Merge {head_sha} into "
        bench.github.logs[job_id] = f"{checkout}{base_sha}\n{log}"
    return run_id


# ── CI failing-test extraction ──────────────────────────────────────────────


def test_ci_extracts_failing_test_names_and_never_persists_raw_log_output(bench: Bench) -> None:
    _init_repo(bench)
    log_text = (
        _runner_header()
        + f"2026-07-01T00:00:01Z Running pytest with secret {CANARY}\n"
        + f"2026-07-01T00:00:02Z AssertionError: expected {CANARY} != actual\n"
        + "2026-07-01T00:00:03.1234567Z FAILED "
        + "packages/beds/tests/test_rows.py::test_rows_keep_order - boom\n"
        + "2026-07-01T00:00:04.1234567Z FAIL packages/beds/src/rows.test.ts > rows > keeps order\n"
    )
    pass_log = (
        _runner_header()
        + "2026-07-01T01:00:01Z packages/beds/tests/test_rows.py::test_rows_keep_order PASSED\n"
        + "2026-07-01T01:00:02Z ✓ packages/beds/src/rows.test.ts > rows > keeps order 12ms\n"
    )
    h1, h2, base = sha(10), sha(11), sha(1)
    r1 = _add_pr_run(
        bench, pr=12, head_sha=h1, base_sha=base, conclusion="failure", created=day(4), log=log_text
    )
    _add_pr_run(
        bench, pr=12, head_sha=h2, base_sha=base, conclusion="success", created=day(3), log=pass_log
    )
    bench.github.compares[(h1, h2)] = {
        "status": "ahead",
        "files": [
            {
                "filename": "packages/beds/src/rows.py",
                "status": "modified",
                "patch": f"@@ -1 +1 @@\n-old {CANARY}\n+new {CANARY}\n",
            }
        ],
    }

    collected = ok(collect_cmd(since_days=7))
    assert collected["pairs"] == 1
    assert collected["unresolved"] == 0
    assert collected["superseded"] == 0

    raw_bytes = (bench.folder() / record.RECORD_FILE).read_bytes()
    assert CANARY.encode() not in raw_bytes
    assert CANARY.encode() not in (bench.folder() / record.STATE_FILE).read_bytes()
    assert CANARY not in json.dumps(collected)

    rec = _load(bench)
    tests_line = rec.tests[f"tests:{r1}:1"]
    assert tests_line["jobs"] == [
        [
            "test",
            "read",
            2,
            [
                "packages/beds/tests/test_rows.py::test_rows_keep_order",
                "packages/beds/src/rows.test.ts > rows > keeps order",
            ],
        ]
    ]
    pair = next(iter(rec.pairs.values()))
    assert pair["label"] == "confirmed-catch"
    assert pair["tests_failed"] == [
        "packages/beds/tests/test_rows.py::test_rows_keep_order",
        "packages/beds/src/rows.test.ts > rows > keeps order",
    ]
    assert pair["tests_passed_later"] is True
    assert pair["facts"] == {
        "source": 1,
        "tests": 0,
        "new_tests": 0,
        "dependencies": 0,
        "other": 0,
        "base": "same",
        "context": "same",
    }
    assert pair["changed_files"] == ["packages/beds/src/rows.py"]

    # Re-collecting makes no duplicate writes and keeps the exact same counts.
    again = ok(collect_cmd(since_days=7))
    assert again["sources"][0]["added"] == 0
    assert again["pairs"] == 1


def test_ci_pairs_across_pushes_when_github_has_forgotten_the_pull_request(bench: Bench) -> None:
    """#4186: once a merged pull request's branch is gone GitHub lists its runs with no
    `pull_requests`; the number found from the branch still puts both pushes in one streak."""
    _init_repo(bench)
    h1, h2, base = sha(10), sha(11), sha(1)
    failed = _add_pr_run(
        bench, pr=12, head_sha=h1, base_sha=base, conclusion="failure", created=day(4)
    )
    passed = _add_pr_run(
        bench, pr=12, head_sha=h2, base_sha=base, conclusion="success", created=day(3)
    )
    for run in (failed, passed):
        bench.github.runs[run]["pull_requests"] = []
        bench.github.attempts[(run, 1)]["pull_requests"] = []
    bench.github.branch_pulls[f"bench-org:feature/{CANARY}"] = [
        {"number": 12, "created_at": iso(day(5)), "closed_at": iso(day(2))}
    ]
    bench.github.compares[(h1, h2)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/rows.py", "status": "modified"}],
    }

    collected = ok(collect_cmd(since_days=7))
    assert collected["pairs"] == 1
    pair = next(iter(_load(bench).pairs.values()))
    assert (pair["pr"], pair["failed_run"], pair["passed_run"]) == (12, failed, passed)
    # the base each push was tested on is not known, so this is no confirmed catch
    assert pair["facts"]["base"] == "unknown"
    assert pair["label"] == "likely-catch"


def test_reading_the_record_and_building_pairs_say_they_are_working(
    bench: Bench, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#4199: the hourly job stops counting on a collection that says nothing for a while, so
    the long stretches with no request of their own (reading a record of many lines, finding
    each run's checks, pairing them, the git each pair asks) say so as they go."""
    _init_repo(bench)
    h1, h2, base = sha(10), sha(11), sha(1)
    _add_pr_run(bench, pr=12, head_sha=h1, base_sha=base, conclusion="failure", created=day(4))
    _add_pr_run(bench, pr=12, head_sha=h2, base_sha=base, conclusion="success", created=day(3))
    ok(collect_cmd(since_days=7))
    said: list[tuple[str, str]] = []
    monkeypatch.setattr(steps, "SAID", said)
    ticks = iter(range(0, 10**9, 60))  # a minute of work between any two words
    monkeypatch.setattr(steps, "clock", lambda: next(ticks))
    assert ok(collect_cmd(since_days=7, rebuild=True))["pairs"] == 1
    words = [what for what, _path in said]
    # a record of many lines read with a minute between lines: a word for each, not one
    assert words.count("reading the gate outcome record in") > 2  # noqa: PLR2004
    for word in (
        "reading the gate outcome record in",
        "reading the checks of CI runs",
        "pairing the failures and passes of CI runs",
        "running git in",
    ):
        assert word in words, f"{word!r} is never said: {sorted(set(words))}"

    said.clear()
    monkeypatch.setattr(steps, "clock", lambda: 0.0)  # no time at all between them
    monkeypatch.setattr(steps._HERE, "beat", None, raising=False)  # noqa: SLF001 - a new stretch
    loaded = _load(bench)
    reading = [what for what, _path in said if what == "reading the gate outcome record in"]
    # the word before the read, and one for the stretch: not one for every line
    assert loaded.own_lines > 2 and len(reading) == 2  # noqa: PLR2004


def test_working_says_its_word_again_after_any_other_word(monkeypatch: pytest.MonkeyPatch) -> None:
    """A stretch's word is said again once another word (a git command, a request) replaced it,
    so the step shows what it is doing; and a clock that went back does not silence it."""
    said: list[tuple[str, str]] = []
    monkeypatch.setattr(steps, "SAID", said)
    monkeypatch.setattr(steps._HERE, "beat", None, raising=False)  # noqa: SLF001 - a new stretch
    monkeypatch.setattr(steps, "clock", lambda: 100.0)
    steps.working("pairing")
    steps.working("pairing")
    assert said == [("pairing", "")]
    with steps.command("running git in", "/checkout", 15.0):
        pass
    steps.working("pairing")
    assert said[-1] == ("pairing", ""), said
    steps.doing("reading the shared folder", "/shared")  # a word of another kind
    steps.working("pairing")
    assert said[-1] == ("pairing", ""), said
    monkeypatch.setattr(steps, "clock", lambda: 0.0)  # an earlier time than the last word's
    steps.working("pairing")
    assert said.count(("pairing", "")) == 4  # noqa: PLR2004


# ── Local runs.jsonl failures ingestion ─────────────────────────────────────


def test_runs_ingests_failures_ignores_orphan_failures_and_deduplicates_latest(
    bench: Bench,
) -> None:
    base_sha = _init_repo(bench)
    h1, t1 = _commit_files(bench.checkout, {"packages/beds/src/a.py": "x = 1\n"}, "feat: add a")
    _write_runs(
        bench,
        [
            # Orphan failures-only run (no plan): ignored silently, NOT unreadable.
            {
                "v": 1,
                "kind": "failures",
                "run": RUN_H,
                "at": iso(day(2)),
                "tests": ["tests/test_orphan.py::test_x"],
                "total": 1,
            },
            # Real run with two duplicate `failures` lines: latest wins.
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_A,
                "at": iso(day(2)),
                "started": iso(day(2)),
                "head": h1,
                "base": base_sha,
                "tree": t1,
                "clean": True,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_A, "index": 0, "result": "failed", "seconds": 5.0},
            {"v": 1, "kind": "end", "run": RUN_A, "status": "failed", "tree_at_end": t1},
            {
                "v": 1,
                "kind": "failures",
                "run": RUN_A,
                "at": iso(day(2) + timedelta(seconds=10)),
                "tests": ["packages/beds/tests/test_old.py::test_stale"],
                "total": 1,
            },
            {
                "v": 1,
                "kind": "failures",
                "run": RUN_A,
                "at": iso(day(2) + timedelta(seconds=20)),
                "tests": ["packages/beds/tests/test_a.py::test_keeps_order"],
                "total": 1,
                "by_step": {"pnpm test:beds": ["packages/beds/tests/test_a.py::test_keeps_order"]},
            },
        ],
    )
    collected = ok(collect_cmd(since_days=7, sources=["runs"]))
    src = collected["sources"][0]
    assert src["status"] == "read"
    assert src["found"] == 1
    assert src["added"] == 1
    assert "unreadable" not in src

    rec = _load(bench)
    verify = rec.verifies[f"verify:{RUN_A}"]
    assert verify["base"] == base_sha
    assert verify["failures"] == {
        "tests": ["packages/beds/tests/test_a.py::test_keeps_order"],
        "total": 1,
        "by_step": [[0, ["packages/beds/tests/test_a.py::test_keeps_order"]]],
    }


# ── Every label rule (all 10 labels) ────────────────────────────────────────


def test_all_ten_pair_labels_and_streak_attempts(bench: Bench) -> None:
    """Exercise every label rule across CI and local runs, including multi-failure streaks and
    exact Scenario 06 counts (pairs, unresolved, superseded)."""
    _init_repo(bench)
    base1 = sha(100)
    base2 = sha(101)

    # 1. PR 12: multi-failure streak (2 attempts) -> confirmed-catch
    h12a, h12b, h12c = sha(121), sha(122), sha(123)
    _add_pr_run(
        bench,
        pr=12,
        head_sha=h12a,
        base_sha=base1,
        conclusion="failure",
        created=day(5, minute=0),
        log=(
            _runner_header()
            + "2026-07-01T00:00:01Z FAILED packages/beds/tests/test_rows.py::test_order - fail 1\n"
        ),
    )
    _add_pr_run(
        bench,
        pr=12,
        head_sha=h12b,
        base_sha=base1,
        conclusion="failure",
        created=day(5, minute=10),
        log=(
            _runner_header()
            + "2026-07-01T00:10:01Z FAILED packages/beds/tests/test_rows.py::test_order - fail 2\n"
        ),
    )
    _add_pr_run(
        bench,
        pr=12,
        head_sha=h12c,
        base_sha=base1,
        conclusion="success",
        created=day(5, minute=20),
        log=(
            _runner_header()
            + "2026-07-01T00:20:01Z packages/beds/tests/test_rows.py::test_order PASSED\n"
        ),
    )
    bench.github.compares[(h12a, h12c)] = {
        "status": "ahead",
        "files": [
            {"filename": "packages/beds/src/rows.py", "status": "modified"},
            {"filename": "packages/beds/src/sort.py", "status": "modified"},
        ],
    }

    # 2. PR 13: likely-catch (source changed, no named failing tests in log)
    h13a, h13b = sha(131), sha(132)
    _add_pr_run(
        bench,
        pr=13,
        head_sha=h13a,
        base_sha=base1,
        conclusion="failure",
        created=day(4, minute=0),
        log=_runner_header() + "2026-07-01T00:00:01Z exit 1\n",
    )
    _add_pr_run(
        bench,
        pr=13,
        head_sha=h13b,
        base_sha=base1,
        conclusion="success",
        created=day(4, minute=10),
        log=_runner_header(),
    )
    bench.github.compares[(h13a, h13b)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/rows.py", "status": "modified"}],
    }

    # 3. PR 14: tests-changed (no source changed, test updated without weakening)
    h14a, h14b = sha(141), sha(142)
    _add_pr_run(
        bench, pr=14, head_sha=h14a, base_sha=base1, conclusion="failure", created=day(4, minute=20)
    )
    _add_pr_run(
        bench, pr=14, head_sha=h14b, base_sha=base1, conclusion="success", created=day(4, minute=30)
    )
    bench.github.compares[(h14a, h14b)] = {
        "status": "ahead",
        "files": [
            {
                "filename": "packages/beds/tests/test_rows.py",
                "status": "modified",
                "patch": (
                    "@@ -1,2 +1,3 @@\n"
                    "-    assert rows() == [1]\n"
                    "+    assert rows() == [1, 2]\n"
                    "+    assert len(rows()) == 2\n"
                ),
            }
        ],
    }

    # 4. PR 15: tests-weakened (no source changed, test skipped/deleted/loosened)
    h15a, h15b = sha(151), sha(152)
    _add_pr_run(
        bench, pr=15, head_sha=h15a, base_sha=base1, conclusion="failure", created=day(4, minute=40)
    )
    _add_pr_run(
        bench, pr=15, head_sha=h15b, base_sha=base1, conclusion="success", created=day(4, minute=50)
    )
    bench.github.compares[(h15a, h15b)] = {
        "status": "ahead",
        "files": [
            {
                "filename": "packages/beds/tests/test_rows.py",
                "status": "modified",
                "patch": (
                    "@@ -1,3 +1,2 @@\n"
                    "+@pytest.mark.skip(reason='flaky')\n"
                    " def test_order():\n"
                    "-    assert rows() == [1, 2]\n"
                ),
            }
        ],
    }

    # 5. PR 16: repeat-passed (identical head, base, observed runner image)
    h16 = sha(161)
    _add_pr_run(
        bench,
        pr=16,
        head_sha=h16,
        base_sha=base1,
        conclusion="failure",
        created=day(3, minute=0),
        log=_runner_header() + "2026-07-01T00:00:01Z exit 1\n",
    )
    _add_pr_run(
        bench,
        pr=16,
        head_sha=h16,
        base_sha=base1,
        conclusion="success",
        created=day(3, minute=10),
        log=_runner_header(),
    )

    # 6. PR 17: base-moved (base SHA changed between failure and pass)
    h17a, h17b = sha(171), sha(172)
    # each with a log, whose checkout names the base the run tested (#4470)
    _add_pr_run(
        bench, pr=17, head_sha=h17a, base_sha=base1, conclusion="failure",
        created=day(3, minute=20), log="",
    )  # fmt: skip
    _add_pr_run(
        bench, pr=17, head_sha=h17b, base_sha=base2, conclusion="success",
        created=day(3, minute=30), log="",
    )  # fmt: skip
    bench.github.compares[(h17a, h17b)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/rows.py", "status": "modified"}],
    }

    # 7. PR 18: mixed (both source and existing test changed)
    h18a, h18b = sha(181), sha(182)
    _add_pr_run(
        bench, pr=18, head_sha=h18a, base_sha=base1, conclusion="failure", created=day(3, minute=40)
    )
    _add_pr_run(
        bench, pr=18, head_sha=h18b, base_sha=base1, conclusion="success", created=day(3, minute=50)
    )
    bench.github.compares[(h18a, h18b)] = {
        "status": "ahead",
        "files": [
            {"filename": "packages/beds/src/rows.py", "status": "modified"},
            {"filename": "packages/beds/tests/test_rows.py", "status": "modified"},
        ],
    }

    # 8. PR 19: skipped (later workflow passed, but check step was skipped)
    h19a, h19b = sha(191), sha(192)
    _add_pr_run(
        bench, pr=19, head_sha=h19a, base_sha=base1, conclusion="failure", created=day(2, minute=0)
    )
    _add_pr_run(
        bench,
        pr=19,
        head_sha=h19b,
        base_sha=base1,
        conclusion="success",
        step_conclusion="skipped",
        created=day(2, minute=10),
    )

    # 9. PR 20: superseded (PR closed without a pass)
    h20 = sha(201)
    _add_pr_run(
        bench, pr=20, head_sha=h20, base_sha=base1, conclusion="failure", created=day(2, minute=20)
    )
    bench.github.pulls[20] = {"number": 20, "state": "closed"}

    # 10. PR 21: unresolved (15 days old with no pass, PR still open)
    h21 = sha(211)
    _add_pr_run(bench, pr=21, head_sha=h21, base_sha=base1, conclusion="failure", created=day(15))
    bench.github.pulls[21] = {"number": 21, "state": "open"}

    collected = ok(collect_cmd(since_days=30))
    # 8 resolved (confirmed-catch, likely-catch, tests-changed, tests-weakened, repeat-passed,
    # base-moved, mixed, skipped), 1 unresolved, 1 superseded.
    assert collected["pairs"] == 8  # noqa: PLR2004
    assert collected["unresolved"] == 1
    assert collected["superseded"] == 1

    rec = _load(bench)
    by_pr = {line["pr"]: line for line in rec.pairs.values()}
    assert by_pr[12]["label"] == "confirmed-catch" and by_pr[12]["attempts"] == 2  # noqa: PLR2004
    assert by_pr[13]["label"] == "likely-catch"
    assert by_pr[14]["label"] == "tests-changed" and by_pr[14]["test_changes"] == []
    assert by_pr[15]["label"] == "tests-weakened"
    assert set(by_pr[15]["test_changes"]) == {"skipped", "loosened"}
    assert by_pr[16]["label"] == "repeat-passed"
    assert by_pr[17]["label"] == "base-moved"
    assert by_pr[18]["label"] == "mixed"
    assert by_pr[19]["label"] == "skipped" and by_pr[19]["tests_passed_later"] is None
    assert by_pr[20]["label"] == "superseded" and by_pr[20]["passed_run"] is None
    assert by_pr[21]["label"] == "unresolved" and by_pr[21]["passed_run"] is None


def test_local_ancestry_pairing_keeps_separate_branches_apart_and_classifies_all_cases(
    bench: Bench,
) -> None:
    """Local pairing uses commit ancestry so separate branches never cross-pair, while same-branch
    commits and base:sync merges pair accurately via git diff-tree."""
    base_sha = _init_repo(bench)

    # Branch 1 (confirmed-catch with lane failures): base -> c1 -> c2 (source fix)
    _git(bench.checkout, "checkout", "-b", "branch-confirmed", base_sha)
    h1_fail, t1_fail = _commit_files(
        bench.checkout,
        {
            "packages/beds/src/calc.py": "def add(a, b): return a - b\n",
            "packages/beds/tests/test_calc.py": "def test_add():\n    assert add(1, 2) == 3\n",
        },
        "feat: buggy add",
    )
    h1_pass, t1_pass = _commit_files(
        bench.checkout, {"packages/beds/src/calc.py": "def add(a, b): return a + b\n"}, "fix: add"
    )

    # Branch 2 (likely-catch without lane failures): base -> c3 -> c4 (source fix)
    _git(bench.checkout, "checkout", "-b", "branch-likely", base_sha)
    h2_fail, t2_fail = _commit_files(
        bench.checkout, {"packages/beds/src/other.py": "def f(): return 0\n"}, "feat: other"
    )
    h2_pass, t2_pass = _commit_files(
        bench.checkout, {"packages/beds/src/other.py": "def f(): return 1\n"}, "fix: other"
    )

    # Branch 3 (unresolved 16 days ago): must NOT pair with branch-confirmed or branch-likely!
    _git(bench.checkout, "checkout", "-b", "branch-unresolved", base_sha)
    h3_fail, t3_fail = _commit_files(
        bench.checkout, {"packages/beds/src/abandoned.py": "x = 0\n"}, "wip: abandoned"
    )
    _git(bench.checkout, "checkout", "main")

    def verify_entry(
        run_id: str, when, head: str, tree: str, result: str, failures: list[str] | None = None
    ) -> list[dict]:
        rows = [
            {
                "v": 1,
                "kind": "plan",
                "run": run_id,
                "at": iso(when),
                "started": iso(when),
                "head": head,
                "base": base_sha,
                "tree": tree,
                "clean": True,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": run_id, "index": 0, "result": result, "seconds": 2.0},
            {"v": 1, "kind": "end", "run": run_id, "status": result, "tree_at_end": tree},
        ]
        if failures:
            rows.append(
                {
                    "v": 1,
                    "kind": "failures",
                    "run": run_id,
                    "at": iso(when + timedelta(seconds=5)),
                    "tests": failures,
                    "total": len(failures),
                    "by_step": {"pnpm test:beds": failures},
                }
            )
        return rows

    _write_runs(
        bench,
        [
            *verify_entry(RUN_E, day(16), h3_fail, t3_fail, "failed"),
            *verify_entry(
                RUN_A,
                day(4),
                h1_fail,
                t1_fail,
                "failed",
                failures=["packages/beds/tests/test_calc.py::test_add"],
            ),
            *verify_entry(RUN_B, day(3), h1_pass, t1_pass, "passed"),
            *verify_entry(RUN_C, day(2), h2_fail, t2_fail, "failed"),
            *verify_entry(RUN_D, day(1), h2_pass, t2_pass, "passed"),
        ],
    )
    collected = ok(collect_cmd(since_days=30, sources=["runs"]))
    assert collected["pairs"] == 2  # noqa: PLR2004
    assert collected["unresolved"] == 1
    assert collected["superseded"] == 0

    rec = _load(bench)
    by_failed = {line["failed_run"]: line for line in rec.pairs.values()}
    assert by_failed[RUN_A]["label"] == "confirmed-catch"
    assert by_failed[RUN_A]["tests_passed_later"] is True
    assert by_failed[RUN_A]["facts"]["source"] == 1
    assert by_failed[RUN_C]["label"] == "likely-catch"
    assert by_failed[RUN_C]["tests_failed"] == []
    assert by_failed[RUN_E]["label"] == "unresolved"


def test_pair_lines_are_never_folded_while_tests_lines_fold_with_raw_runs(bench: Bench) -> None:
    """`pair` lines survive folding past 180 days; `tests` lines are folded with raw CI runs."""
    _init_repo(bench)
    old_day = NOW - timedelta(days=200)
    h1, h2, base = sha(301), sha(302), sha(300)
    r1 = _add_pr_run(
        bench,
        pr=30,
        head_sha=h1,
        base_sha=base,
        conclusion="failure",
        created=old_day,
        log=_runner_header()
        + "2025-12-01T00:00:01Z FAILED packages/beds/tests/test_old.py::test_old - boom\n",
    )
    _add_pr_run(
        bench,
        pr=30,
        head_sha=h2,
        base_sha=base,
        conclusion="success",
        created=old_day + timedelta(minutes=10),
        log=_runner_header()
        + "2025-12-01T00:10:01Z packages/beds/tests/test_old.py::test_old PASSED\n",
    )
    bench.github.compares[(h1, h2)] = {
        "status": "ahead",
        "files": [{"filename": "packages/beds/src/old.py", "status": "modified"}],
    }

    ok(collect_cmd(since_days=210))
    raw_lines, unreadable = record.parse_lines((bench.folder() / record.RECORD_FILE).read_bytes())
    assert unreadable == 0
    kinds = {line["kind"] for line in raw_lines}
    assert "pair" in kinds
    assert "tests" not in kinds, "tests lines of a folded day are dropped with RAW"
    assert f"tests:{r1}:1" not in {line["id"] for line in raw_lines}
    assert any(line["kind"] == "pair" and line["label"] == "confirmed-catch" for line in raw_lines)


def test_checked_pair_drops_unknown_fields_and_rejects_mismatched_id() -> None:
    ident = pairs.pair_id("ci", "beds.yml / test / pnpm test:beds", "pull_request", "1001:1")
    valid = {
        "id": ident,
        "kind": "pair",
        "v": pairs.PAIR_RULES,
        "at": iso(NOW),
        "source": "ci",
        "check": "beds.yml / test / pnpm test:beds",
        "workflow": "beds.yml",
        "where": "pull_request",
        "pr": 12,
        "failed_run": 1001,
        "failed_attempt": 1,
        "failed_at": iso(day(2)),
        "attempts": 1,
        "failed_head": sha(1),
        "failed_tree": None,
        "passed_run": 1002,
        "passed_attempt": 1,
        "passed_at": iso(day(1)),
        "passed_head": sha(2),
        "passed_tree": None,
        "label": "confirmed-catch",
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
        "tests_passed_later": True,
        "test_changes": [],
        "changed_files": ["packages/beds/src/a.py"],
        "diff_status": "read",
        "raw_log": CANARY,
        "patch": CANARY,
    }
    cleaned = record.checked(valid)
    assert cleaned is not None
    assert "raw_log" not in cleaned and "patch" not in cleaned
    assert CANARY not in json.dumps(cleaned)

    # Forged ID is rejected.
    bad_id = {**valid, "id": f"pair:ci:{'0' * 24}"}
    assert record.checked(bad_id) is None

    # Control characters or invalid paths in changed_files are rejected.
    bad_path = {**valid, "changed_files": ["../escape.py"]}
    assert record.checked(bad_path) is None


def test_context_differs_prevents_repeat_passed_and_confirmed_catch() -> None:
    same_facts = {
        "source": 0,
        "tests": 0,
        "new_tests": 0,
        "dependencies": 0,
        "other": 0,
        "base": "same",
        "context": "differs",
    }
    assert pairs_diff.classify_pair(same_facts, [], None, [], False, None, "same") == "mixed"
    src_facts = {**same_facts, "source": 1}
    assert (
        pairs_diff.classify_pair(
            src_facts, ["tests/test_a.py::test_x"], True, [], True, True, "read"
        )
        == "mixed"
    )
    # Deleting a test file triggers `deleted` in detect_test_weakening.
    assert pairs_diff.detect_test_weakening([], removed_test_files=1) == ["deleted"]
    assert pairs_diff.detect_test_weakening(["-def test_a():\n-    assert x == 1\n"]) == [
        "deleted",
        "loosened",
    ]


def test_extract_test_file_across_runners_and_new_tests_allowed() -> None:
    assert (
        pairs_diff.extract_test_file("endpoints/botcore/tests/test_a.py::TestX::test_y")
        == "endpoints/botcore/tests/test_a.py"
    )
    assert (
        pairs_diff.extract_test_file("packages/core/src/a.test.ts > suite > case")
        == "packages/core/src/a.test.ts"
    )
    assert (
        pairs_diff.extract_test_file("scripts/gate-decisions.test.mjs:12:3: checks format")
        == "scripts/gate-decisions.test.mjs"
    )
    assert (
        pairs_diff.extract_test_file("[chromium] › tests/e2e/app.spec.ts:10:5 › loads")
        == "tests/e2e/app.spec.ts"
    )
    assert pairs_diff.extract_test_file("afd src/lib.rs: tests::works") == "src/lib.rs"
    assert pairs_diff.extract_test_file("ctest: plain_name") is None

    # Adding a brand-new regression test alongside a source fix keeps confirmed-catch
    # when existing failing test files did not change.
    facts = {
        "source": 1,
        "tests": 0,
        "new_tests": 1,
        "dependencies": 0,
        "other": 0,
        "base": "same",
        "context": "same",
    }
    assert (
        pairs_diff.classify_pair(
            facts, ["packages/beds/tests/test_rows.py::test_order"], True, [], True, True, "read"
        )
        == "confirmed-catch"
    )


def test_local_base_moved_and_skipped_labels(bench: Bench) -> None:
    """Merging newer main produces base-moved; a skipped check on a passed verify run yields
    `skipped` rather than passing."""
    base1 = _init_repo(bench)
    _git(bench.checkout, "checkout", "-b", "feat/work", base1)
    h_fail, t_fail = _commit_files(bench.checkout, {"packages/beds/src/x.py": "x = 1\n"}, "feat: x")
    # Advance main and merge it into feat/work (like pnpm base:sync).
    _git(bench.checkout, "checkout", "main")
    base2, _ = _commit_files(bench.checkout, {"README.md": "updated\n"}, "docs: update readme")
    _git(bench.checkout, "checkout", "feat/work")
    _git(bench.checkout, "merge", "--no-ff", "main", "-m", "merge main")
    h_merged = _git(bench.checkout, "rev-parse", "HEAD")
    t_merged = _git(bench.checkout, "rev-parse", "HEAD^{tree}")

    # Second branch: fails then skips on a passed run.
    _git(bench.checkout, "checkout", "-b", "feat/skip", base1)
    hs_fail, ts_fail = _commit_files(
        bench.checkout, {"packages/beds/src/y.py": "y = 1\n"}, "feat: y"
    )
    _git(bench.checkout, "checkout", "main")

    _write_runs(
        bench,
        [
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_A,
                "at": iso(day(3)),
                "started": iso(day(3)),
                "head": h_fail,
                "base": base1,
                "tree": t_fail,
                "clean": True,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_A, "index": 0, "result": "failed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_A, "status": "failed", "tree_at_end": t_fail},
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_B,
                "at": iso(day(2)),
                "started": iso(day(2)),
                "head": h_merged,
                "base": base2,
                "tree": t_merged,
                "clean": True,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_B, "index": 0, "result": "passed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_B, "status": "passed", "tree_at_end": t_merged},
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_C,
                "at": iso(day(2)),
                "started": iso(day(2)),
                "head": hs_fail,
                "base": base1,
                "tree": ts_fail,
                "clean": True,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_C, "index": 0, "result": "failed", "seconds": 1.0},
            {"v": 1, "kind": "end", "run": RUN_C, "status": "failed", "tree_at_end": ts_fail},
            {
                "v": 1,
                "kind": "plan",
                "run": RUN_D,
                "at": iso(day(1)),
                "started": iso(day(1)),
                "head": hs_fail,
                "base": base1,
                "tree": ts_fail,
                "clean": True,
                "steps": _plan_steps("pnpm test:beds"),
            },
            {"v": 1, "kind": "step", "run": RUN_D, "index": 0, "result": "skipped", "seconds": 0.1},
            {"v": 1, "kind": "end", "run": RUN_D, "status": "passed", "tree_at_end": ts_fail},
        ],
    )
    collected = ok(collect_cmd(since_days=7, sources=["runs"]))
    assert collected["pairs"] == 2  # noqa: PLR2004
    rec = _load(bench)
    by_failed = {line["failed_run"]: line for line in rec.pairs.values()}
    assert by_failed[RUN_A]["label"] == "base-moved"
    assert by_failed[RUN_C]["label"] == "skipped"
