"""Experience review: before-and-after screens, run digests, holds, owner-queue and pr-preview."""

from __future__ import annotations

import os
from datetime import UTC, datetime, timedelta

import pytest

from botcore_factory import experience
from botcore_factory.fixture_world import FixtureWorld
from botcore_factory.lane import step
from botcore_factory.report import lane_report
from botcore_factory.runtime import Refusal
from botcore_factory.status import lane_status

UI_CONFIG = {
    "ui_paths": ["site/**"],
    "screens": [
        "node",
        "scripts/factory-screens.mjs",
        "--before",
        "{before}",
        "--after",
        "{after}",
        "--out",
        "{out}",
        "--changed",
        "{changed}",
    ],
    "preview": [
        "node",
        "scripts/factory-preview.mjs",
        "--worktree",
        "{worktree}",
        "--stop-after",
        "{stop_after}",
    ],
}


def run_steps(run, count: int = 1, **config) -> list[str]:
    actions: list[str] = []
    for _ in range(count):
        factory = run.factory()
        if config:
            factory.config = factory.config.model_copy(update=config)
        actions += step(factory)
    return actions


def _edit_world(run, mutate) -> None:
    fw = FixtureWorld(run.world_path)
    mutate(fw.data)
    fw.save()


def test_non_ui_branch_runs_no_screens_and_merges_even_with_experience_hold(make_run):
    run = make_run("running")
    with run.store.update("enable experience.hold") as state:
        state["dials"]["experience.hold"] = True

    run_steps(run, 1, **UI_CONFIG)  # start validation
    actions = run_steps(run, 1, **UI_CONFIG)  # validated + opened PR
    assert not any("screen" in a for a in actions)

    pr = run.world_data()["prs"]["600"]
    assert "## Experience screens" not in pr["body"]

    actions = run_steps(run, 1, **UI_CONFIG)  # ci-ok passes -> merges directly
    assert any("merged feat/export-csv (PR 600)" in a for a in actions)
    assert run.state()["held"] == []

    rep = lane_report(run.factory(), None, None)
    assert rep["experiences"] == []
    assert rep["digest"] is None


def test_ui_branch_captures_screens_lists_in_pr_body_and_writes_digest(make_run):
    run = make_run("running")
    run.change_world(
        checkouts={"1": {"changed": ["site/index.html"]}},
    )

    # FixtureGit.changed_files reads the worktree's changed list or defaults; seed via worktree
    def add_ui_change(data: dict) -> None:
        for wt in data.get("worktrees", {}).values():
            if wt.get("branch") == "feat/export-csv":
                wt["changed"] = ["site/index.html"]

    _edit_world(run, add_ui_change)

    run_steps(run, 1, **UI_CONFIG)  # start validation
    with run.store.update("mark changed ui path") as state:
        state["queue"][0]["changed"] = ["site/index.html"]

    actions = run_steps(run, 1, **UI_CONFIG)  # validated + capture screens + open PR
    assert any("captured 2 screen pair(s) for feat/export-csv" in a for a in actions)

    pr = run.world_data()["prs"]["600"]
    assert "## Experience screens" in pr["body"]
    assert "home-desktop-before.png" in pr["body"]
    assert "home-phone-after.png" in pr["body"]

    run_steps(run, 1, **UI_CONFIG)  # ci-ok passes -> merges (experience.hold default False)
    rep = lane_report(run.factory(), None, None)
    assert len(rep["experiences"]) == 1
    exp = rep["experiences"][0]
    assert exp["pr"] == 600
    assert exp["state"] == "merged"
    assert len(exp["pairs"]) == 2
    assert {p["width"] for p in exp["pairs"]} == {"desktop", "phone"}
    assert rep["digest"] and rep["digest"].endswith("experiences.html")

    digest_file = run.store.root / rep["digest"]
    assert digest_file.is_file()
    html_text = digest_file.read_text(encoding="utf-8")
    assert "PR #600" in html_text
    assert "home-desktop-before.png" in html_text
    assert "--field-deep" in html_text


def test_needs_ux_issue_triggers_screens_even_without_ui_paths(make_run):
    run = make_run("running")
    branch = run.state()["queue"][0]["branch"]
    cell = next(c for c in run.state()["cells"] if c["branch"] == branch)
    issue_num = cell["issues"][0]

    def tag_needs_ux(data: dict) -> None:
        for issue in data.get("issues", []):
            if issue["number"] == issue_num:
                issue.setdefault("labels", []).append("needs:ux")
                return
        data.setdefault("issues", []).append(
            {"number": issue_num, "title": "Export CSV UX", "labels": ["needs:ux"]}
        )

    _edit_world(run, tag_needs_ux)
    run_steps(run, 1, **UI_CONFIG)  # start validation
    actions = run_steps(run, 1, **UI_CONFIG)  # validated + capture + open PR
    assert any("captured 2 screen pair(s) for feat/export-csv" in a for a in actions)


@pytest.mark.parametrize("outcome", ["fail: browser crashed", "bad-json", "error: spawn enoent"])
def test_failing_screens_is_reported_and_never_ejects(make_run, outcome):
    run = make_run("running")
    run.change_world(outcomes={"screens": outcome})

    run_steps(run, 1, **UI_CONFIG)
    with run.store.update("mark changed ui path") as state:
        state["queue"][0]["changed"] = ["site/css/tokens-m2.css"]

    actions = run_steps(run, 1, **UI_CONFIG)
    assert any("screens failed for feat/export-csv (non-fatal)" in a for a in actions)
    assert not any("ejected" in a for a in actions)

    pr = run.world_data()["prs"]["600"]
    assert "Screen capture failed (not an ejection)" in pr["body"]

    # Branch still merges cleanly on green check.
    actions = run_steps(run, 1, **UI_CONFIG)
    assert any("merged feat/export-csv (PR 600)" in a for a in actions)
    rep = lane_report(run.factory(), None, None)
    assert rep["experiences"][0]["pr"] == 600
    assert rep["experiences"][0]["error"]


def test_experience_hold_owner_queue_accept_and_reject(make_run):
    run = make_run("running")
    with run.store.update("enable experience.hold") as state:
        state["dials"]["experience.hold"] = True

    run_steps(run, 1, **UI_CONFIG)
    with run.store.update("mark changed ui path") as state:
        state["queue"][0]["changed"] = ["site/index.html"]

    run_steps(run, 1, **UI_CONFIG)  # validated + open PR 600
    actions = run_steps(run, 1, **UI_CONFIG)  # ci-ok passes -> held for experience review
    assert any("held feat/export-csv (PR 600) for experience review" in a for a in actions)

    held = run.state()["held"]
    assert len(held) == 1
    assert held[0]["holdReason"] == "experience"
    assert held[0]["pr"] == 600

    # Appears as `look` item in owner-queue and increments waitingOnOwner.
    oq = experience.owner_queue(run.factory())
    look_items = [item for item in oq["items"] if item["kind"] == "look"]
    assert len(look_items) == 1
    assert look_items[0]["ref"] == "600"

    status = lane_status(run.factory(), None, None)
    assert status["waitingOnOwner"] >= 1

    # Accepting releases PR 600 back to the queue to merge.
    accepted = experience.experience_accept(run.factory(), 600)
    assert accepted == {"accepted": True, "pr": 600}
    assert run.state()["held"] == []

    # Advance until PR 600 merges (may sit behind fix/retry-backoff if queued).
    actions = run_steps(run, 4, **UI_CONFIG)
    assert any("merged feat/export-csv (PR 600)" in a for a in actions)

    # Rejecting a merged experience opens a revert PR with the owner's note.
    rejected = experience.experience_reject(
        run.factory(), 600, "Button is clipped on narrow screens"
    )
    assert rejected["rejected"] is True
    assert rejected["revertPr"] >= 600
    revert = run.world_data()["prs"][str(rejected["revertPr"])]
    assert "Button is clipped on narrow screens" in revert["body"]


def test_experience_reject_on_held_pr_files_issue(make_run):
    run = make_run("running")
    with run.store.update("enable experience.hold") as state:
        state["dials"]["experience.hold"] = True

    run_steps(run, 1, **UI_CONFIG)
    with run.store.update("mark changed ui path") as state:
        state["queue"][0]["changed"] = ["site/index.html"]
    run_steps(run, 2, **UI_CONFIG)  # validate + open PR 600 + hold

    rejected = experience.experience_reject(run.factory(), 600, "Contrast is too low")
    assert rejected["rejected"] is True
    assert "issue" in rejected
    assert "revertPr" not in rejected
    assert run.state()["held"] == []
    filed = next(i for i in run.world_data()["issues"] if i["number"] == rejected["issue"])
    assert "Contrast is too low" in filed["body"]
    assert "needs:ux" in filed["labels"]


def test_pr_preview_serves_urls_and_handles_no_preview_and_not_found(make_run):
    run = make_run("finished")
    factory = run.factory()
    factory.config = factory.config.model_copy(update=UI_CONFIG)

    preview = experience.pr_preview(factory, 521)
    assert preview["pr"] == 521
    assert "localhost" in preview["before"]["url"]
    assert "localhost" in preview["after"]["url"]
    assert preview["stopAfter"]

    with pytest.raises(Refusal) as exc_not_found:
        experience.pr_preview(factory, 999)
    assert exc_not_found.value.code == "NOT_FOUND"
    assert "lane-report" in exc_not_found.value.suggestion

    no_preview_factory = run.factory()
    no_preview_factory.config = no_preview_factory.config.model_copy(update={"preview": None})
    with pytest.raises(Refusal) as exc_no_preview:
        experience.pr_preview(no_preview_factory, 521)
    assert exc_no_preview.value.code == "NO_PREVIEW"


def test_prune_old_runs_respects_keep_days_and_protects_active_and_held(tmp_path):
    now = datetime(2026, 11, 29, 12, 0, tzinfo=UTC)
    old_ts = (now - timedelta(days=45)).isoformat().replace("+00:00", "Z")
    recent_ts = (now - timedelta(days=5)).isoformat().replace("+00:00", "Z")

    for name in ("run-old", "run-held", "run-recent", "run-active"):
        d = tmp_path / "runs" / name
        d.mkdir(parents=True)
        (d / "experiences.html").write_text("<html></html>", encoding="utf-8")

    attempts = tmp_path / "attempts"
    attempts.mkdir()
    old_log = attempts / "old.log"
    old_log.write_text("old", encoding="utf-8")
    old_epoch = (now - timedelta(days=45)).timestamp()
    os.utime(old_log, (old_epoch, old_epoch))

    state = {
        "lane": {"runId": "run-active"},
        "runs": [
            {"id": "run-old", "stoppedAt": old_ts, "experiences": [{"pr": 1, "state": "merged"}]},
            {"id": "run-held", "stoppedAt": old_ts, "experiences": [{"pr": 2, "state": "held"}]},
            {"id": "run-recent", "stoppedAt": recent_ts, "experiences": []},
            {"id": "run-active", "experiences": []},
        ],
    }

    removed = experience.prune_old_runs(tmp_path, state, keep_days=30, now=now)
    assert "runs/run-old" in removed
    assert "attempts/old.log" in removed
    assert not (tmp_path / "runs" / "run-old").exists()
    assert (tmp_path / "runs" / "run-held").exists()
    assert (tmp_path / "runs" / "run-recent").exists()
    assert (tmp_path / "runs" / "run-active").exists()
    # Digest cleared on pruned run so lane-report never returns a dead path.
    assert state["runs"][0]["digest"] is None


def test_prepare_slot_uses_empty_branch_for_base_and_preview_commits(make_run):
    run = make_run("running")
    run_steps(run, 1, **UI_CONFIG)
    with run.store.update("mark ui path") as state:
        state["queue"][0]["changed"] = ["site/index.html"]
    run_steps(run, 1, **UI_CONFIG)
    # CliGit.prepare_slot fetches refs/factory/queue/<branch> when branch is non-empty;
    # screens-before must pass branch="" for the already-fetched base commit.
    slots = run.world_data().get("checkouts", {})
    assert slots[experience.SCREENS_SLOT]["branch"] == ""


def test_screens_whitespace_stderr_and_unsafe_paths_are_handled_safely(tmp_path):
    pairs, err = experience._parse_pairs(
        '{"pairs":[{"story":"x","width":"desktop","before":"https://evil.test/a.png","after":"runs/r/a.png"}]}',
        tmp_path,
    )
    assert pairs == []
    assert err and "inside the factory data directory" in err

    pairs2, err2 = experience._parse_pairs(
        '{"pairs":[{"story":"x","width":"desktop","before":"../escape.png","after":"runs/r/a.png"}]}',
        tmp_path,
    )
    assert pairs2 == []
    assert err2


def test_experience_reject_on_held_pr_drops_cell_and_is_idempotent(make_run):
    run = make_run("running")
    with run.store.update("enable experience.hold") as state:
        state["dials"]["experience.hold"] = True

    run_steps(run, 1, **UI_CONFIG)
    with run.store.update("mark changed ui path") as state:
        state["queue"][0]["changed"] = ["site/index.html"]
    run_steps(run, 2, **UI_CONFIG)  # validate + open PR 600 + hold

    first = experience.experience_reject(run.factory(), 600, "Contrast is too low")
    second = experience.experience_reject(run.factory(), 600, "Contrast is too low")
    assert first == second
    # Cell was dropped cleanly (not silently deleted) and no duplicate issue was filed.
    assert not any(c["branch"] == "feat/export-csv" for c in run.state()["cells"])
    matching_issues = [
        i for i in run.world_data()["issues"] if "Contrast is too low" in i.get("body", "")
    ]
    assert len(matching_issues) == 1


def test_prune_old_runs_protects_attempt_logs_for_active_and_held_branches(tmp_path):
    now = datetime(2026, 11, 29, 12, 0, tzinfo=UTC)
    attempts = tmp_path / "attempts"
    attempts.mkdir()
    held_log = attempts / "feat-ui-1.log"
    stale_log = attempts / "old-branch-1.log"
    for f in (held_log, stale_log):
        f.write_text("log", encoding="utf-8")
        old_epoch = (now - timedelta(days=45)).timestamp()
        os.utime(f, (old_epoch, old_epoch))

    state = {
        "lane": {"runId": "run-1"},
        "queue": [],
        "held": [{"branch": "feat/ui", "holdReason": "experience"}],
        "cells": [],
        "runs": [],
    }
    removed = experience.prune_old_runs(tmp_path, state, keep_days=30, now=now)
    assert "attempts/old-branch-1.log" in removed
    assert held_log.exists()
    assert not stale_log.exists()
