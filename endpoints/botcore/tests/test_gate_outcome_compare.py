"""Tests for Phase 5A (`lushly-dev/afd#3493`): two-period comparison (`compare_ending_days_ago`),
work mix (`compare.mix`), authoring-model attribution from skill-usage, per-check `changes` and
`catches_per_100_changes` (including 180-day fold invariance), and combined response budgeting."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
from datetime import UTC, datetime
from pathlib import Path

import pytest

from botcore.cli import cli as cli_main
from botcore.commands.gate_outcome import fold, report_compare
from botcore.commands.gate_outcome import gate_outcome_collect as collect_cmd
from botcore.commands.gate_outcome import gate_outcome_report as report_cmd
from botcore.commands.gate_outcome.report_checks import MAX_RESPONSE_CHARS
from botcore.commands.skill_usage.events import Event
from botcore.commands.skill_usage.store import Record as SkillRecord
from botcore.commands.skill_usage.store import _shared_session
from botcore.commands.skill_usage.triggers import session_tag
from botcore.docs import CORE_DOCS
from tests.test_gate_outcome import Bench, day, ok
from tests.test_gate_outcome_checks import FILES, job, lefthook_log


def fail(coro):  # noqa: ANN001, ANN201
    result = asyncio.run(coro)
    assert not result.success and result.error is not None
    return result.error


def _at(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%S+0000")


def _iso(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def _commit(
    root: Path,
    files: dict[str, str],
    message: str,
    when: datetime,
    *,
    update_origin: bool = True,
) -> tuple[str, str]:
    git = [
        "git",
        "-C",
        str(root),
        "-c",
        "user.name=Bench",
        "-c",
        "user.email=bench@example.invalid",
        "-c",
        "commit.gpgsign=false",
    ]
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    subprocess.run([*git, "add", "-A"], check=True, capture_output=True)
    stamped = _at(when)
    subprocess.run(
        [*git, "commit", "-q", "--allow-empty", "-F", "-"],
        input=message,
        text=True,
        check=True,
        capture_output=True,
        env={**os.environ, "GIT_AUTHOR_DATE": stamped, "GIT_COMMITTER_DATE": stamped},
    )
    if update_origin:
        subprocess.run(
            [*git, "update-ref", "refs/remotes/origin/main", "HEAD"],
            check=True,
            capture_output=True,
        )
    sha = subprocess.run(
        [*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True
    ).stdout.strip()
    tree = subprocess.run(
        [*git, "rev-parse", "HEAD^{tree}"], check=True, capture_output=True, text=True
    ).stdout.strip()
    return sha, tree


def _write_skill_usage(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    sessions: dict[str, dict],
    events: list[dict] | None = None,
) -> Path:
    su_dir = tmp_path / "skill-usage"
    su_dir.mkdir(parents=True, exist_ok=True)
    (su_dir / "sessions.json").write_text(
        json.dumps(sessions, indent=1, sort_keys=True) + "\n", encoding="utf-8"
    )
    if events is not None:
        (su_dir / "events.jsonl").write_text(
            "".join(json.dumps(ev, sort_keys=True) + "\n" for ev in events),
            encoding="utf-8",
        )
    (su_dir / "state.json").write_text(
        json.dumps({"version": 1, "machine": "bench"}) + "\n", encoding="utf-8"
    )
    monkeypatch.setenv("BOTCORE_SKILL_USAGE_STATE", str(su_dir))
    return su_dir


def _session_entry(
    sid: str,
    pr: int | None,
    *,
    model: str | None = None,
    models: list[str] | None = None,
    opened: bool | None = True,
    agent: str = "main",
    parent: str | None = None,
) -> dict:
    prs = (
        [{"ref": f"bench-org/beds#{pr}", "linked_at": "2026-03-10T10:00:00Z", "opened": opened}]
        if pr is not None
        else []
    )
    entry: dict = {
        "root": sid,
        "parent": parent,
        "agent": agent,
        "harness": "claude",
        "project": "bench-org/beds",
        "created_at": "2026-03-10T09:00:00Z",
        "updated_at": "2026-03-10T10:00:00Z",
        "pull_requests": prs,
        "machine": "bench",
    }
    if models is not None:
        entry["models"] = models
    elif model is not None:
        entry["model"] = model
    return entry


# ── Validation, CLI & docs ──────────────────────────────────────────────────


@pytest.mark.parametrize("bad", [-1, 366, True, "14", 1.5])
def test_compare_ending_days_ago_validation(bad: object) -> None:
    err = fail(report_cmd(days=7, compare_ending_days_ago=bad))  # type: ignore[arg-type]
    assert err.code == "VALIDATION_ERROR"
    assert "compare_ending_days_ago" in err.message


def test_cli_and_docs_expose_compare_ending_days_ago() -> None:
    from click.testing import CliRunner

    result = CliRunner().invoke(cli_main, ["gate-outcome-report", "--help"])
    assert result.exit_code == 0
    assert "--compare-ending-days-ago" in result.output

    text = CORE_DOCS["gate-outcome"]
    assert "compare_ending_days_ago" in text
    assert "catches_per_100_changes" in text
    assert "attributed_share" in text


# ── Work mix & commit type parsing ──────────────────────────────────────────


def test_commit_type_classification() -> None:
    assert report_compare.commit_type_of("feat(beds): add rows (#1)") == "feat"
    assert report_compare.commit_type_of("FIX!: urgent patch (#2)") == "fix"
    assert report_compare.commit_type_of("docs: update readme (#3)") == "docs"
    assert report_compare.commit_type_of('Revert "feat: add rows (#1)"') == "revert"
    assert report_compare.commit_type_of("Merge pull request #4 from org/branch") == "other"
    assert report_compare.commit_type_of("random commit subject") == "other"


def _add_pr_run(
    bench: Bench,
    *,
    pr: int,
    created: datetime,
    conclusion: str = "success",
    head: int | None = None,
) -> int:
    run_id = bench.github.add(conclusion=conclusion, created=created, head=head)
    prs = [{"number": pr, "base": {"sha": "0" * 40}}]
    bench.github.runs[run_id]["pull_requests"] = prs
    for (rid, _att), entry in bench.github.attempts.items():
        if rid == run_id:
            entry["pull_requests"] = prs
    return run_id


def test_work_mix_and_merge_commits(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    bench = Bench(tmp_path, monkeypatch)
    arch = json.dumps(
        {
            "schemaVersion": 1,
            "discoveryRoots": ["packages", "endpoints"],
            "exclude": [],
            "quarantine": [],
            "units": [{"manifest": "packages/beds/package.json"}],
        }
    )
    _commit(
        bench.checkout,
        {
            **FILES,
            "architecture.json": arch,
            "packages/beds/package.json": '{"name": "beds"}\n',
            "endpoints/shed/package.json": '{"name": "shed"}\n',
        },
        "chore: init",
        day(40, 10),
    )
    # Previous window (days=7, ending_days_ago=7 -> days 7..13 ago)
    _commit(
        bench.checkout,
        {"packages/beds/src/a.ts": "export const a = 1;\n"},
        "fix(beds): a (#10)",
        day(10, 12),
    )
    _commit(
        bench.checkout,
        {
            "packages/beds/src/b.ts": "export const b = 1;\n",
            "endpoints/shed/src/c.ts": "export const c = 1;\n",
        },
        "feat: multi unit (#11)",
        day(9, 12),
    )
    # Current window (days=7, ending_days_ago=0 -> days 0..6 ago)
    _commit(bench.checkout, {"docs/guide.md": "# Guide\n"}, "docs: notes (#20)", day(3, 12))
    _commit(
        bench.checkout,
        {"packages/beds/src/a.ts": "export const a = 2;\n"},
        'Revert "fix(beds): a (#10)"',
        day(2, 12),
    )
    _commit(bench.checkout, {"README.md": "# Repo\n"}, "unconventional subject (#21)", day(1, 12))

    # Collect so record is not empty
    bench.github.add(conclusion="success", created=day(2, 10))
    ok(collect_cmd(since_days=14))
    _write_skill_usage(tmp_path, monkeypatch, sessions={})

    data = ok(report_cmd(days=7, compare_ending_days_ago=7, by="workflow"))
    assert "compare" in data
    mix = data["compare"]["mix"]
    assert mix["now"]["changes"] == 3
    assert mix["now"]["by_type"] == {"docs": 1, "other": 1, "revert": 1}
    assert mix["now"]["by_unit"] == {"repository": 2, "packages/beds": 1}
    assert mix["before"]["changes"] == 2
    assert mix["before"]["by_type"] == {"feat": 1, "fix": 1}
    # #11 touches both packages/beds and endpoints/shed; #10 touches packages/beds
    assert mix["before"]["by_unit"] == {"packages/beds": 2, "endpoints/shed": 1}
    assert data["window"]["ending_days_ago"] == 0
    assert data["compare"]["window"]["ending_days_ago"] == 7


# ── Single-session authoring attribution rules ──────────────────────────────


def test_authoring_attribution_rules() -> None:
    now = datetime(2026, 3, 10, 12, 0, tzinfo=UTC)
    t_cell_a = session_tag("s-cell-a")
    t_cell_b = session_tag("s-cell-b")
    t_missing = session_tag("s-not-in-record")

    changes = [
        # PR #1: single opened session with model-b (repair session opened=False ignored)
        report_compare.MergedChange("a" * 40, now, 1, "feat", ["a.ts"]),
        # PR #2: model from non-subagent event (subagent on other model ignored)
        report_compare.MergedChange("b" * 40, now, 2, "feat", ["b.ts"]),
        # PR #3: single opened session + reviewer delegate on another model -> model-a
        report_compare.MergedChange("c" * 40, now, 3, "fix", ["c.ts"]),
        # PR #4: single opened session + authoring delegate on another model -> mixed
        report_compare.MergedChange("d" * 40, now, 4, "fix", ["d.ts"]),
        # PR #5: two opened sessions -> mixed
        report_compare.MergedChange("e" * 40, now, 5, "feat", ["e.ts"]),
        # PR #6: single opened session that switched models across events -> mixed
        report_compare.MergedChange("f" * 40, now, 6, "feat", ["f.ts"]),
        # PR #7: only a repair session (opened=False) or reviewer delegate -> unknown
        report_compare.MergedChange("1" * 40, now, 7, "fix", ["g.ts"]),
        # PR #8: shared PR number (>1 commit on branch) -> unknown
        report_compare.MergedChange("2" * 40, now, 8, "fix", ["h.ts"]),
        # Factory-session single resolved trailer -> attributed to model-a
        report_compare.MergedChange("3" * 40, now, 9, "feat", ["i.ts"], sessions=(t_cell_a,)),
        # Factory-session two trailers (one resolved, one missing) -> mixed
        report_compare.MergedChange(
            "4" * 40, now, 10, "feat", ["j.ts"], sessions=(t_cell_a, t_missing)
        ),
        # Factory-session single missing trailer -> unknown
        report_compare.MergedChange("5" * 40, now, None, "feat", ["k.ts"], sessions=(t_missing,)),
        # Factory-session two resolved trailers -> mixed
        report_compare.MergedChange(
            "6" * 40, now, 11, "feat", ["l.ts"], sessions=(t_cell_a, t_cell_b)
        ),
    ]

    sessions = {
        "s-1": _session_entry("s-1", 1, model="model-b", opened=True),
        "s-1-repair": _session_entry("s-1-repair", 1, model="model-a", opened=False),
        "s-2": _session_entry("s-2", 2, model=None, opened=True),
        "s-3": _session_entry("s-3", 3, model="model-a", opened=True),
        "s-3-rev": _session_entry("s-3-rev", None, model="model-b", agent="delegate", parent="s-3"),
        "s-4": _session_entry("s-4", 4, model="model-a", opened=True),
        "s-4-impl": _session_entry(
            "s-4-impl", None, model="model-b", agent="delegate", parent="s-4"
        ),
        "s-5a": _session_entry("s-5a", 5, model="model-a", opened=True),
        "s-5b": _session_entry("s-5b", 5, model="model-a", opened=True),
        "s-6": _session_entry("s-6", 6, model="model-a", opened=True),
        "s-7-rep": _session_entry("s-7-rep", 7, model="model-a", opened=False),
        "s-7-rev": _session_entry("s-7-rev", 7, model="model-a", opened=True, agent="delegate"),
        "s-8": _session_entry("s-8", 8, model="model-a", opened=True),
        "s-cell-a": _session_entry("s-cell-a", None, model="model-a", opened=None),
        "s-cell-b": _session_entry("s-cell-b", None, model="model-b", opened=None),
    }

    def ev(eid: str, thread: str, skill: str, agent: str, model: str) -> Event:
        return Event(
            id=eid,
            at="2026-03-10T09:30:00Z",
            skill=skill,
            path="skill_tool",
            harness="claude",
            source="t3-code",
            thread=thread,
            root=thread,
            agent=agent,
            project="bench-org/beds",
            machine="bench",
            model=model,
        )

    events = [
        ev("e1", "s-2", "afd", "main", "model-b"),
        ev("e2", "s-2", "review-code", "subagent", "model-cheap"),  # subagent ignored
        ev("e3", "s-3-rev", "review-code", "delegate", "model-b"),  # reviewer delegate ignored
        ev("e4", "s-6", "afd", "main", "model-b"),  # model switch -> mixed
        ev("e5", "s-7-rev", "review-code", "delegate", "model-a"),  # reviewer delegate excluded
    ]
    skill_record = SkillRecord(events=events, sessions=sessions)

    result = report_compare.attribute_changes(
        changes, shared={8}, repo="bench-org/beds", skill_record=skill_record
    )
    # Attributed: #1 (model-b), #2 (model-b), #3 (model-a), #9 (model-a) -> 4 of 12
    # Mixed: #4, #5, #6, #10, #11 -> 5
    # Unknown: #7, #8, None(#missing) -> 3
    assert result["attributed_share"] == round(4 / 12, 3)
    assert result["models"] == [
        {"model": "model-a", "role": "author", "changes": 2},
        {"model": "model-b", "role": "author", "changes": 2},
        {"model": "mixed", "role": "author", "changes": 5},
        {"model": "unknown", "role": "author", "changes": 3},
    ]


def test_shared_session_preserves_model() -> None:
    shared = _shared_session(
        {"root": "r", "model": "claude-opus-5-5", "pull_requests": []}, "bench"
    )
    assert shared["model"] == "claude-opus-5-5"
    without = _shared_session({"root": "r", "pull_requests": []}, "bench")
    assert "model" not in without


# ── Per-check `changes`, `catches_per_100_changes`, and fold invariance ─────


def test_check_changes_and_catches_per_100_changes_and_fold_invariance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bench = Bench(tmp_path, monkeypatch)
    bench.tip(FILES)

    def make_jobs(workflow: str, conclusion: str | None, created: datetime, *_args: object) -> list:
        end = "failure" if conclusion == "failure" else "success"
        return [
            job("test", [("Run pnpm test:beds", end)], created),
            job(
                "gate",
                [("Quality gate", "success")],
                created,
                log=lefthook_log(("boundaries", "passed", 1.0)),
            ),
        ]

    bench.github.make_jobs = make_jobs
    # 20 distinct PRs across folded days (200 and 201 days ago); PR #1 runs on BOTH days!
    for pr in range(1, 21):
        created = day(200 if pr <= 10 else 201, 1 + (pr % 10))
        _add_pr_run(bench, pr=pr, created=created, head=pr)
    # Extra run for PR #1 on day 201 (cross-day duplicate PR!) -> 21 runs, still 20 changes!
    _add_pr_run(bench, pr=1, created=day(201, 15), head=1001)

    monkeypatch.setattr(fold, "FOLD_AFTER_DAYS", 400)
    ok(collect_cmd(since_days=365, requests=5000))
    before_fold = ok(report_cmd(days=10, ending_days_ago=195, by="check", where="pull_request"))
    beds_before = next(
        r for r in before_fold["rows"] if r["check"] == "beds.yml / test / pnpm test:beds"
    )
    assert beds_before["runs"] == 21
    assert beds_before["changes"] == 20
    assert beds_before["catches_per_100_changes"] == 0.0

    # Fold those days and confirm exact invariance of `changes` and `catches_per_100_changes`!
    monkeypatch.setattr(fold, "FOLD_AFTER_DAYS", 180)
    ok(collect_cmd(since_days=365, requests=5000))
    after_fold = ok(report_cmd(days=10, ending_days_ago=195, by="check", where="pull_request"))
    assert after_fold["coverage"]["folded"]
    beds_after = next(
        r for r in after_fold["rows"] if r["check"] == "beds.yml / test / pnpm test:beds"
    )
    assert beds_after["runs"] == 21
    assert beds_after["changes"] == 20
    assert beds_after["catches_per_100_changes"] == 0.0


def test_changes_under_min_rate_omits_catches_per_100_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bench = Bench(tmp_path, monkeypatch)
    bench.tip(FILES)
    bench.github.make_jobs = lambda _wf, _end, created, *_a: [
        job("test", [("Run pnpm test:beds", "success")], created)
    ]
    for k in range(5):
        _add_pr_run(bench, pr=1, created=day(2, k + 1), head=k + 1)
    ok(collect_cmd(since_days=7))
    data = ok(report_cmd(days=7, by="check", where="pull_request"))
    row = next(r for r in data["rows"] if r["check"] == "beds.yml / test / pnpm test:beds")
    assert row["runs"] == 5
    assert row["changes"] == 1
    assert "catches_per_100_changes" not in row


def test_legacy_folded_check_without_changes_emits_null_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bench = Bench(tmp_path, monkeypatch)
    bench.tip(FILES)
    bench.github.make_jobs = lambda _wf, _end, created, *_a: [
        job("test", [("Run pnpm test:beds", "success")], created)
    ]
    _add_pr_run(bench, pr=1, created=day(200, 5), head=1)
    ok(collect_cmd(since_days=365, requests=5000))

    # Strip "changes" from folded-check lines to simulate a legacy folded record.
    rec_path = bench.folder() / "record.jsonl"
    rewritten = []
    for raw in rec_path.read_text(encoding="utf-8").splitlines():
        obj = json.loads(raw)
        if obj.get("kind") == "folded-check":
            obj.pop("changes", None)
        rewritten.append(json.dumps(obj, sort_keys=True, separators=(",", ":")))
    rec_path.write_text("\n".join(rewritten) + "\n", encoding="utf-8")

    data = ok(report_cmd(days=10, ending_days_ago=195, by="check", where="pull_request"))
    row = next(r for r in data["rows"] if r["check"] == "beds.yml / test / pnpm test:beds")
    assert row["runs"] == 1
    assert row["changes"] is None
    assert "catches_per_100_changes" not in row


# ── All 5 groupings & damaged skill-usage fallback ──────────────────────────


@pytest.mark.parametrize("by", ["workflow", "check", "area", "class", "decision"])
def test_compare_works_across_all_groupings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, by: str
) -> None:
    bench = Bench(tmp_path, monkeypatch)
    _commit(bench.checkout, FILES, "chore: seed", day(40, 10))
    _commit(
        bench.checkout,
        {"packages/beds/src/a.ts": "export const a = 1;\n"},
        "fix(beds): old (#1)",
        day(10, 10),
    )
    _commit(
        bench.checkout,
        {"packages/beds/src/a.ts": "export const a = 2;\n"},
        "feat(beds): new (#2)",
        day(2, 10),
    )
    _add_pr_run(bench, pr=1, created=day(10, 9), head=1)
    _add_pr_run(bench, pr=2, created=day(2, 9), head=2)
    ok(collect_cmd(sources=["ci"], since_days=20))
    _write_skill_usage(
        tmp_path,
        monkeypatch,
        sessions={
            "s-1": _session_entry("s-1", 1, model="model-a"),
            "s-2": _session_entry("s-2", 2, model="model-b"),
        },
    )

    data = ok(report_cmd(days=7, compare_ending_days_ago=7, by=by))
    assert "compare" in data
    assert data["compare"]["window"]["ending_days_ago"] == 7
    assert data["compare"]["mix"]["now"]["changes"] == 1
    assert data["compare"]["mix"]["before"]["changes"] == 1
    assert data["coverage"]["attributed_share"] == 1.0
    assert data["compare"]["coverage"]["attributed_share"] == 1.0
    assert data["coverage"]["models"] == [{"model": "model-b", "role": "author", "changes": 1}]
    assert data["compare"]["coverage"]["models"] == [
        {"model": "model-a", "role": "author", "changes": 1}
    ]


def test_damaged_skill_usage_degrades_gracefully(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bench = Bench(tmp_path, monkeypatch)
    _commit(bench.checkout, FILES, "chore: seed", day(40, 10))
    _commit(bench.checkout, {"docs/a.md": "# A\n"}, "docs: a (#1)", day(2, 10))
    _add_pr_run(bench, pr=1, created=day(2, 9), head=1)
    ok(collect_cmd(since_days=14))

    su_dir = tmp_path / "broken-su"
    su_dir.mkdir()
    (su_dir / "sessions.json").write_text("{not valid json", encoding="utf-8")
    monkeypatch.setenv("BOTCORE_SKILL_USAGE_STATE", str(su_dir))

    data = ok(report_cmd(days=7, compare_ending_days_ago=7, by="workflow"))
    assert data["coverage"]["attributed_share"] == 0.0
    assert data["coverage"]["models"] == [{"model": "unknown", "role": "author", "changes": 1}]
    assert any("skill-usage record could not be read" in w for w in data["warnings"])


# ── Combined 100k response budget ───────────────────────────────────────────


def test_fit_compare_response_budget_stays_under_100k() -> None:
    big_row = {"check": "c" * 80, "payload": "x" * 1800}
    data: dict = {
        "rows": [dict(big_row, id=i) for i in range(40)],
        "not_observed": [{"check": f"n-{i}", "why": "y" * 200} for i in range(40)],
        "more": {"rows": 0, "not_observed": 0},
        "warnings": [],
        "compare": {
            "rows": [dict(big_row, id=i) for i in range(40)],
            "not_observed": [{"check": f"n-{i}", "why": "y" * 200} for i in range(40)],
            "more": {"rows": 0, "not_observed": 0},
            "warnings": [],
        },
    }
    report_compare.fit_compare_response_budget(data)
    serialized = json.dumps({"success": True, "data": data}, indent=2)
    assert len(serialized) < MAX_RESPONSE_CHARS
    assert len(data["rows"]) >= 1 and len(data["compare"]["rows"]) >= 1
    assert len(data["rows"]) + data["more"]["rows"] == 40
    assert len(data["compare"]["rows"]) + data["compare"]["more"]["rows"] == 40
    assert len(data["not_observed"]) + data["more"]["not_observed"] == 40
    assert len(data["compare"]["not_observed"]) + data["compare"]["more"]["not_observed"] == 40
