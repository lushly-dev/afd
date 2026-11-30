"""Regression tests proving Pass 1 & Pass 2 review findings on `#3493` fail before the fixes
and pass after them, plus edge-case coverage (real `--no-ff` merges, empty commits, missing
default branch, overlapping windows, absent period, case-insensitive repo match, T3 multi-run
model switch without skill events, and comparison-only area/check filters)."""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
from datetime import UTC, datetime
from pathlib import Path

import pytest

from botcore.commands.gate_outcome import fold, record, report, report_compare
from botcore.commands.gate_outcome import gate_outcome_collect as collect_cmd
from botcore.commands.gate_outcome import gate_outcome_report as report_cmd
from botcore.commands.gate_outcome.report_checks import MAX_RESPONSE_CHARS
from botcore.commands.skill_usage import t3
from botcore.commands.skill_usage.events import EDIT, Event
from botcore.commands.skill_usage.store import Record as SkillRecord
from botcore.commands.skill_usage.store import _merged, _shared_session
from botcore.docs import CORE_DOCS
from tests.test_gate_outcome import Bench, day, ok
from tests.test_gate_outcome_checks import FILES
from tests.test_gate_outcome_compare import (
    _add_pr_run,
    _commit,
    _session_entry,
    _write_skill_usage,
    fail,
)

# ── Finding #1: unknown-model authoring participant must not attribute to single model ──


def test_finding_01_unknown_model_participant_prevents_single_model_attribution() -> None:
    now = datetime(2026, 3, 10, 12, 0, tzinfo=UTC)
    changes = [
        report_compare.MergedChange("a" * 40, now, 1, "feat", ["a.ts"]),
        report_compare.MergedChange("b" * 40, now, 2, "feat", ["b.ts"]),
    ]
    sessions = {
        # Case 1: opener on model-a + non-reviewer authoring delegate with NO recorded model
        "s-1": _session_entry("s-1", 1, model="model-a", opened=True),
        "s-1-del": _session_entry("s-1-del", None, model=None, agent="delegate", parent="s-1"),
        # Case 2: opener with NO recorded model + authoring delegate on model-b
        "s-2": _session_entry("s-2", 2, model=None, opened=True),
        "s-2-del": _session_entry("s-2-del", None, model="model-b", agent="delegate", parent="s-2"),
    }
    res = report_compare.attribute_changes(
        changes, shared=set(), repo="bench-org/beds", skill_record=SkillRecord(sessions=sessions)
    )
    assert res["attributed_share"] == 0.0
    assert res["models"] == [{"model": "unknown", "role": "author", "changes": 2}]


# ── Finding #2: Record._rank prefers folded-check with changes over legacy folded-check ──


def test_finding_02_rank_prefers_folded_check_with_changes() -> None:
    fid = fold.check_id(
        "2025-05-01", ".github/workflows/beds.yml", "pull_request", "beds.yml / test / t"
    )
    base_line = {
        "id": fid,
        "kind": "folded-check",
        "v": record.RULES,
        "day": "2025-05-01",
        "workflow": ".github/workflows/beds.yml",
        "event": "pull_request",
        "check": "beds.yml / test / t",
        "job": "test",
        "step": "t",
        "command": None,
        "counts": {"passed": 5, "failed": 0, "cancelled": 0, "not-run": 0, "other": 0},
        "unknown": 0,
        "seconds": 50,
        "timed": 5,
        "later": {"failed": 0, "cancelled": 0, "unknown": 0},
        "examples": [],
    }
    with_changes = {**base_line, "at": "2026-01-01T00:00:00.000Z", "changes": ["pr:1", "pr:2"]}
    legacy = {**base_line, "at": "2026-03-01T00:00:00.000Z"}  # newer timestamp, lacks changes

    rec = record.Record()
    rec.add(with_changes, "machine-a")
    rec.add(legacy, "machine-b")
    assert "changes" in rec.folds[fid]
    assert rec.folds[fid]["changes"] == ["pr:1", "pr:2"]


# ── Finding #3: checked_folded rejects arbitrary text in folded-check.changes ──


def test_finding_03_checked_folded_enforces_change_key_grammar() -> None:
    fid = fold.check_id(
        "2025-05-01", ".github/workflows/beds.yml", "pull_request", "beds.yml / test / t"
    )
    line = {
        "id": fid,
        "kind": "folded-check",
        "v": record.RULES,
        "at": "2026-01-01T00:00:00.000Z",
        "day": "2025-05-01",
        "workflow": ".github/workflows/beds.yml",
        "event": "pull_request",
        "check": "beds.yml / test / t",
        "job": "test",
        "step": "t",
        "command": None,
        "counts": {"passed": 1, "failed": 0, "cancelled": 0, "not-run": 0, "other": 0},
        "unknown": 0,
        "seconds": 10,
        "timed": 1,
        "later": {"failed": 0, "cancelled": 0, "unknown": 0},
        "examples": [],
        "changes": ["SECRET_TOKEN=/home/user/.ssh/id_rsa\x00\nprose"],
    }
    assert fold.checked_folded(line) is None
    valid = {**line, "changes": ["pr:12", f"head:{'a' * 40}", "run:99"]}
    assert fold.checked_folded(valid) is not None


# ── Finding #4: editing review-code/SKILL.md (path="edit") is NOT a reviewer load ──


def test_finding_04_editing_review_code_skill_does_not_classify_delegate_as_reviewer() -> None:
    now = datetime(2026, 3, 10, 12, 0, tzinfo=UTC)
    changes = [report_compare.MergedChange("a" * 40, now, 1, "feat", ["a.ts"])]
    sessions = {
        "s-1": _session_entry("s-1", 1, model="model-a", opened=True),
        "s-1-edit": _session_entry(
            "s-1-edit", None, model="model-b", agent="delegate", parent="s-1"
        ),
    }
    events = [
        Event(
            id="t3:review-code@edit1",
            at="2026-03-10T09:30:00Z",
            skill="review-code",
            path=EDIT,
            harness="claude",
            source="t3-code",
            thread="s-1-edit",
            root="s-1",
            agent="delegate",
            project="bench-org/beds",
            machine="bench",
            model="model-b",
        )
    ]
    res = report_compare.attribute_changes(
        changes,
        shared=set(),
        repo="bench-org/beds",
        skill_record=SkillRecord(events=events, sessions=sessions),
    )
    # Delegate edited review-code (authoring), not reviewing -> two models -> mixed!
    assert res["attributed_share"] == 0.0
    assert res["models"] == [{"model": "mixed", "role": "author", "changes": 1}]


# ── Finding #5: _shared_session validates model shape and rejects paths/prose ──


def test_finding_05_shared_session_rejects_invalid_model_strings() -> None:
    bad = _shared_session(
        {
            "root": "r",
            "model": "/home/secret/path with spaces\nprose",
            "models": ["claude-opus-5-5", "bad model\x00token", "../escape"],
            "pull_requests": [],
        },
        "bench",
    )
    assert "model" not in bad
    assert bad["models"] == ["claude-opus-5-5"]


# ── Finding #6: by: check reasoning reflects post-budget row counts ──


def test_finding_06_check_reasoning_matches_post_budget_row_count(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import asyncio

    from tests.test_gate_outcome_checks import job, lefthook_log

    bench = Bench(tmp_path, monkeypatch)
    _commit(bench.checkout, FILES, "chore: seed", day(40, 10))
    bench.github.make_jobs = lambda _wf, _end, created, *_a: [
        job(
            "test", [("Run pnpm lint:beds", "success"), ("Run pnpm test:beds", "success")], created
        ),
        job(
            "gate",
            [("Quality gate", "success")],
            created,
            log=lefthook_log(("boundaries", "passed", 1.0), ("lint", "passed", 1.0)),
        ),
    ]
    _add_pr_run(bench, pr=1, created=day(2, 9), head=1)
    _add_pr_run(bench, pr=2, created=day(10, 9), head=2)
    ok(collect_cmd(since_days=20))
    _write_skill_usage(tmp_path, monkeypatch, sessions={})

    # Force budget trim so multiple primary rows get trimmed down to 1.
    monkeypatch.setattr(report_compare, "MAX_RESPONSE_CHARS", 1200)
    done = asyncio.run(report.gate_outcome_report(days=7, compare_ending_days_ago=7, by="check"))
    assert done.success and done.data is not None and done.reasoning is not None
    shown = len(done.data["rows"])
    total = shown + done.data["more"]["rows"]
    assert shown < total
    assert f"{shown} of {total} check rows" in done.reasoning


# ── Finding #7 & #8: evidence compare caps warnings at limit and warns on by: decision ──


def test_finding_07_and_08_decision_compare_warning_and_warnings_limit_cap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bench = Bench(tmp_path, monkeypatch)
    _commit(bench.checkout, FILES, "chore: seed", day(40, 10))
    _add_pr_run(bench, pr=1, created=day(2, 9), head=1)
    ok(collect_cmd(since_days=14))
    _write_skill_usage(tmp_path, monkeypatch, sessions={})

    # With limit=1 on by="decision", warnings must never exceed limit=1.
    capped = ok(report_cmd(days=7, compare_ending_days_ago=7, by="decision", limit=1))
    assert len(capped["warnings"]) <= 1
    assert capped["more"].get("warnings", 0) >= 1

    # With default limit, the standing-tip warning is visible.
    full = ok(report_cmd(days=7, compare_ending_days_ago=7, by="decision"))
    assert any("standing decision files" in w for w in full["warnings"])


# ── Finding #10: budget fitter avoids O(N^2) full-JSON serialization ──


def test_finding_10_budget_fitter_avoids_per_item_full_reserialization(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = 0
    real_measure = report_compare._response_chars

    def counting_measure(payload: dict) -> int:
        nonlocal calls
        calls += 1
        return real_measure(payload)

    monkeypatch.setattr(report_compare, "_response_chars", counting_measure)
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
    assert calls <= 4
    assert len(json.dumps({"success": True, "data": data}, indent=2)) < MAX_RESPONSE_CHARS


# ── Finding #15: read_merged_changes logs immutable tip_commit, not mutable ref ──


def test_finding_15_read_merged_changes_logs_tip_commit_sha(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen_args: list[tuple[str, ...]] = []
    commit_sha = "a" * 40
    monkeypatch.setattr(
        report_compare, "default_ref", lambda _root: ("refs/remotes/origin/main", commit_sha)
    )

    def fake_git_out(_root: Path, *args: str, **_kwargs: object) -> str:
        seen_args.append(args)
        return ""

    monkeypatch.setattr(report_compare, "git_out", fake_git_out)
    now = datetime(2026, 3, 10, 12, 0, tzinfo=UTC)
    report_compare.read_merged_changes(tmp_path, now, now)
    assert len(seen_args) == 2
    assert all(commit_sha in call and "refs/remotes/origin/main" not in call for call in seen_args)


# ── Finding #11: changeset fragment names lushly-botcore: minor ──


def test_finding_11_changeset_targets_lushly_botcore() -> None:
    root = Path(__file__).resolve().parents[3]
    text = (root / ".changeset" / "botcore-gate-outcome-compare.md").read_text(encoding="utf-8")
    assert '"lushly-botcore": minor' in text
    assert "### Added" in text


# ── Finding #12: T3 session collects all models from RUNS even with zero skill events ──


def test_finding_12_t3_session_captures_model_switch_across_runs_without_events(
    tmp_path: Path,
) -> None:
    db = tmp_path / "statev2.sqlite"
    conn = sqlite3.connect(db)
    conn.execute(f"create table {t3.PROJECTS} (project_id text, workspace_root text)")
    conn.execute(
        f"create table {t3.THREADS} "
        "(thread_id text, project_id text, default_provider text, payload_json text)"
    )
    conn.execute(
        f"create table {t3.ITEMS} "
        "(turn_item_id text, thread_id text, type text, updated_at text, "
        "run_id text, payload_json text)"
    )
    conn.execute(f"create table {t3.RUNS} (run_id text, thread_id text, payload_json text)")
    conn.execute(f"insert into {t3.PROJECTS} values ('p1', '/tmp/proj')")
    conn.execute(
        f"insert into {t3.THREADS} values (?, ?, ?, ?)",
        (
            "t-switch",
            "p1",
            "claudeAgent",
            json.dumps(
                {
                    "modelSelection": {"model": "model-b"},
                    "pullRequests": [
                        {"repository": "bench-org/beds", "number": 42, "source": "created"}
                    ],
                }
            ),
        ),
    )
    conn.execute(
        f"insert into {t3.RUNS} values (?, ?, ?)",
        ("r1", "t-switch", json.dumps({"modelSelection": {"model": "model-a"}})),
    )
    conn.execute(
        f"insert into {t3.RUNS} values (?, ?, ?)",
        ("r2", "t-switch", json.dumps({"modelSelection": {"model": "model-b"}})),
    )
    conn.commit()
    conn.close()

    read_conn = t3.open_store(db)
    try:
        res = t3.read(read_conn, since=None)
    finally:
        read_conn.close()

    assert len(res.sessions) == 1
    assert res.sessions[0].models == ("model-a", "model-b")

    # Multi-machine merge preserves union of models.
    merged = _merged(
        {"models": ["model-a"], "updated_at": "2026-03-01T00:00:00Z"},
        {"models": ["model-b"], "updated_at": "2026-03-02T00:00:00Z"},
    )
    assert merged["models"] == ["model-a", "model-b"]

    # Attribution classifies the switched session as mixed even with zero skill events!
    now = datetime(2026, 3, 10, 12, 0, tzinfo=UTC)
    attr = report_compare.attribute_changes(
        [report_compare.MergedChange("a" * 40, now, 42, "feat", ["a.ts"])],
        shared=set(),
        repo="bench-org/beds",
        skill_record=SkillRecord(
            sessions={
                "t-switch": _session_entry("t-switch", 42, models=list(res.sessions[0].models))
            }
        ),
    )
    assert attr["models"] == [{"model": "mixed", "role": "author", "changes": 1}]


# ── Finding #13: dead role field is removed; opened: true + delegate review-code govern ──


def test_finding_13_dead_role_field_is_ignored() -> None:
    now = datetime(2026, 3, 10, 12, 0, tzinfo=UTC)
    entry = _session_entry("s-1", 1, model="model-a", opened=True)
    entry["role"] = "reviewer"  # uncollected/dead key must not silently drop a real session
    res = report_compare.attribute_changes(
        [report_compare.MergedChange("a" * 40, now, 1, "feat", ["a.ts"])],
        shared=set(),
        repo="bench-org/beds",
        skill_record=SkillRecord(sessions={"s-1": entry}),
    )
    assert res["attributed_share"] == 1.0
    assert res["models"] == [{"model": "model-a", "role": "author", "changes": 1}]


# ── Finding #14: overlapping windows emit warning & suggestion uses ending_days_ago + days ──


def test_finding_14_overlapping_windows_warn_and_suggestion_uses_offset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    err = fail(report_cmd(days=14, ending_days_ago=7, compare_ending_days_ago=-1))
    assert err.suggestion and "21" in err.suggestion

    bench = Bench(tmp_path, monkeypatch)
    _commit(bench.checkout, FILES, "chore: seed", day(40, 10))
    _add_pr_run(bench, pr=1, created=day(2, 9), head=1)
    ok(collect_cmd(since_days=14))
    _write_skill_usage(tmp_path, monkeypatch, sessions={})

    data = ok(report_cmd(days=14, ending_days_ago=0, compare_ending_days_ago=7, by="workflow"))
    assert any("overlap" in w.lower() for w in data["warnings"])


# ── Finding #19: docs cover by_unit multi-counting, merge-commit type, null share ──


def test_finding_19_docs_cover_compare_edge_cases() -> None:
    text = CORE_DOCS["gate-outcome"]
    assert "more than `changes`" in text
    assert "Merge pull request #N" in text
    assert (
        "`null` when a\nwindow has no changes" in text
        or "`null` when a window has no changes" in text
    )
    assert "standing decision files" in text


# ── Finding #20: budget fitter preserves attribution warnings (trims compare rows to 0 first) ──


def test_finding_20_budget_fitter_preserves_warnings() -> None:
    # Two giant rows (55k each -> 110k combined > 95k) force trimming compare.rows to 0
    # rather than ever dropping warnings.
    huge_row = {"check": "c" * 80, "payload": "x" * 55_000}
    data: dict = {
        "rows": [dict(huge_row, id=1)],
        "not_observed": [],
        "more": {"rows": 0, "not_observed": 0},
        "warnings": ["Important attribution warning that must not be dropped"],
        "compare": {
            "rows": [dict(huge_row, id=1)],
            "not_observed": [],
            "more": {"rows": 0, "not_observed": 0},
            "warnings": [],
        },
    }
    report_compare.fit_compare_response_budget(data)
    serialized = json.dumps({"success": True, "data": data}, indent=2)
    assert len(serialized) < MAX_RESPONSE_CHARS
    assert data["warnings"] == ["Important attribution warning that must not be dropped"]
    assert data["compare"]["rows"] == []
    assert data["compare"]["more"]["rows"] == 1


# ── Finding #9: edge-case suite (real --no-ff merge, empty commit, missing default branch,
#    absent comparison period, case-insensitive repo match, comparison-only filter) ──


def test_finding_09_real_merge_commit_empty_commit_and_case_insensitive_repo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bench = Bench(tmp_path, monkeypatch)
    arch = json.dumps(
        {
            "schemaVersion": 1,
            "discoveryRoots": ["packages"],
            "exclude": [],
            "quarantine": [],
            "units": [{"manifest": "packages/beds/package.json"}],
        }
    )
    base_sha, _ = _commit(
        bench.checkout,
        {**FILES, "architecture.json": arch, "packages/beds/package.json": '{"name": "beds"}\n'},
        "chore: init",
        day(40, 10),
    )
    git = [
        "git",
        "-C",
        str(bench.checkout),
        "-c",
        "user.name=Bench",
        "-c",
        "user.email=bench@example.invalid",
        "-c",
        "commit.gpgsign=false",
    ]
    # Create a real feature branch and merge with --no-ff.
    subprocess.run([*git, "checkout", "-q", "-b", "feat/merge-test", base_sha], check=True)
    _commit(
        bench.checkout,
        {"packages/beds/src/merged.ts": "export const merged = 1;\n"},
        "feat(beds): branch work",
        day(3, 9),
        update_origin=False,
    )
    subprocess.run([*git, "checkout", "-q", "-"], check=True)
    merge_stamp = day(3, 12).strftime("%Y-%m-%dT%H:%M:%S+0000")
    subprocess.run(
        [
            *git,
            "merge",
            "--no-ff",
            "-q",
            "-m",
            "Merge pull request #55 from bench/feat",
            "feat/merge-test",
        ],
        check=True,
        capture_output=True,
        env={**os.environ, "GIT_AUTHOR_DATE": merge_stamp, "GIT_COMMITTER_DATE": merge_stamp},
    )
    # Also add an empty commit on main.
    _commit(bench.checkout, {}, "docs: empty release note (#56)", day(2, 12))

    _add_pr_run(bench, pr=55, created=day(3, 10), head=55)
    ok(collect_cmd(since_days=7))  # Note: comparison window (days 7..13 ago) is absent!

    # Case-insensitive repo ref ("BENCH-ORG/BEDS#55") in skill-usage.
    s55 = _session_entry("s-55", 55, models=["model-b"])
    s55["pull_requests"][0]["ref"] = "BENCH-ORG/BEDS#55"
    _write_skill_usage(tmp_path, monkeypatch, sessions={"s-55": s55})

    data = ok(report_cmd(days=7, compare_ending_days_ago=7, by="workflow"))
    mix = data["compare"]["mix"]
    assert mix["now"]["changes"] == 2
    assert mix["now"]["by_type"] == {"docs": 1, "other": 1}
    assert mix["now"]["by_unit"] == {"packages/beds": 1, "repository": 1}
    assert data["coverage"]["attributed_share"] == 0.5
    assert data["coverage"]["models"] == [
        {"model": "model-b", "role": "author", "changes": 1},
        {"model": "unknown", "role": "author", "changes": 1},
    ]
    # Comparison window had no CI collected -> totals is None, ci absent, attributed_share None.
    assert data["compare"]["totals"] is None
    assert data["compare"]["coverage"]["sources"]["ci"] == "absent"
    assert data["compare"]["coverage"]["attributed_share"] is None


def test_finding_09_missing_default_branch_degrades_with_warning(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bench = Bench(tmp_path, monkeypatch)
    _commit(bench.checkout, FILES, "chore: seed", day(40, 10))
    _add_pr_run(bench, pr=1, created=day(2, 9), head=1)
    ok(collect_cmd(since_days=14))
    _write_skill_usage(tmp_path, monkeypatch, sessions={})

    # Delete origin/main and rename current branch away from main/master so default_ref() is None.
    git = ["git", "-C", str(bench.checkout)]
    subprocess.run([*git, "update-ref", "-d", "refs/remotes/origin/main"], check=True)
    subprocess.run([*git, "branch", "-m", "detached-topic"], check=True)

    data = ok(report_cmd(days=7, compare_ending_days_ago=7, by="workflow"))
    assert data["compare"]["mix"]["now"]["changes"] == 0
    assert data["coverage"]["attributed_share"] is None
    assert any("no default branch" in w for w in data["warnings"])


# ── Pass 3 Findings (#21, #22, #23) ─────────────────────────────────────────


def test_finding_21_merged_preserves_distinct_legacy_scalar_models() -> None:
    merged = _merged(
        {"model": "model-a", "updated_at": "2026-03-01T00:00:00Z"},
        {"model": "model-b", "updated_at": "2026-03-02T00:00:00Z"},
    )
    assert merged["models"] == ["model-a", "model-b"]


def test_finding_22_t3_models_skips_items_scan_when_runs_carry_owner(tmp_path: Path) -> None:
    db = tmp_path / "statev2.sqlite"
    conn = sqlite3.connect(db)
    conn.execute(f"create table {t3.RUNS} (run_id text, thread_id text, payload_json text)")
    conn.execute(
        f"create table {t3.ITEMS} "
        "(turn_item_id text, thread_id text, type text, updated_at text, "
        "run_id text, payload_json text)"
    )
    conn.execute(
        f"insert into {t3.RUNS} values (?, ?, ?)",
        ("r1", "t1", json.dumps({"modelSelection": {"model": "model-a"}})),
    )
    conn.commit()

    queries: list[str] = []
    conn.set_trace_callback(queries.append)
    models, thread_models = t3._models(conn)
    conn.close()

    assert models == {"r1": "model-a"}
    assert thread_models == {"t1": {"model-a"}}
    assert not any(f"from {t3.ITEMS}" in q for q in queries)


def test_finding_23_checked_folded_rejects_non_ascii_digits_in_changes() -> None:
    fid = fold.check_id(
        "2025-05-01", ".github/workflows/beds.yml", "pull_request", "beds.yml / test / t"
    )
    line = {
        "id": fid,
        "kind": "folded-check",
        "v": record.RULES,
        "at": "2026-01-01T00:00:00.000Z",
        "day": "2025-05-01",
        "workflow": ".github/workflows/beds.yml",
        "event": "pull_request",
        "check": "beds.yml / test / t",
        "job": "test",
        "step": "t",
        "command": None,
        "counts": {"passed": 1, "failed": 0, "cancelled": 0, "not-run": 0, "other": 0},
        "unknown": 0,
        "seconds": 10,
        "timed": 1,
        "later": {"failed": 0, "cancelled": 0, "unknown": 0},
        "examples": [],
        "changes": ["pr:\u0661\u0662\u0663"],  # Arabic-Indic digits must be rejected
    }
    assert fold.checked_folded(line) is None
