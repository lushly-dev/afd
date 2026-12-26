"""Tier 2: which worktrees count as finished, removing them safely, keeps and restores."""

from __future__ import annotations

import asyncio
import json
import subprocess
from pathlib import Path

import pytest

from botcore.commands.disk import keep, reclaim, report
from botcore.commands.disk.scan import Processes
from tests.disk_repo import clone_repo_template, git_posix_path, session_repo_template
from tests.test_disk_report import age_worktree, git

DISK_TOML = """\
[disk]
regenerable = ["dist"]
copies = [".env"]
"""


def commit(cwd: Path, name: str, text: str, message: str) -> None:
    (cwd / name).write_text(text, encoding="utf-8")
    git(cwd, "add", name)
    git(cwd, "commit", "-q", "-m", message)


_TIER2_TEMPLATE = pytest.StashKey[Path]()
_TIER2_WORKTREES = ("done", "squashed", "open", "dirty", "envcopy", "kept")


def _build_tier2_template(root: Path) -> None:
    origin = root / "origin.git"
    origin.mkdir()
    git(origin, "init", "-q", "--bare", "-b", "main")
    main = root / "main"
    main.mkdir()
    git(main, "init", "-q", "-b", "main")
    (main / "botcore.toml").write_text(DISK_TOML, encoding="utf-8")
    (main / ".gitignore").write_text("dist/\n.env\n", encoding="utf-8")
    (main / ".env").write_text("TOKEN=same\n", encoding="utf-8")
    git(main, "add", "botcore.toml", ".gitignore")
    git(main, "commit", "-q", "-m", "init")
    git(main, "remote", "add", "origin", git_posix_path(origin))
    git(main, "push", "-q", "-u", "origin", "main")
    trees = root / "trees"
    paths = {}
    for name in _TIER2_WORKTREES:
        paths[name] = trees / name
        git(main, "worktree", "add", "-q", "-b", name, str(paths[name]))
        (paths[name] / "dist").mkdir()
        (paths[name] / "dist" / "out.js").write_text("x", encoding="utf-8")
    commit(paths["done"], "done.txt", "merged", "done work")
    git(main, "merge", "-q", "--ff-only", "done")
    commit(paths["squashed"], "feature.txt", "landed by squash", "squashed work")
    commit(main, "feature.txt", "landed by squash", "squash of squashed")
    commit(paths["open"], "open.txt", "not merged", "open work")
    git(main, "push", "-q", "origin", "main")
    git(main, "fetch", "-q", "origin")
    (paths["dirty"] / "notes.txt").write_text("uncommitted", encoding="utf-8")
    (paths["envcopy"] / ".env").write_text("TOKEN=edited\n", encoding="utf-8")
    git(main, "worktree", "lock", "--reason", "someone else's", str(paths["kept"]))
    for path in paths.values():
        age_worktree(main, path)


@pytest.fixture
def repo(
    tmp_path: Path,
    tmp_path_factory: pytest.TempPathFactory,
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
) -> dict[str, Path]:
    template = session_repo_template(
        request,
        tmp_path_factory,
        _TIER2_TEMPLATE,
        "disk-tier2-repo",
        _build_tier2_template,
    )
    clone_repo_template(template, tmp_path)
    main = tmp_path / "main"
    trees = tmp_path / "trees"
    paths = {name: trees / name for name in _TIER2_WORKTREES}
    settings = tmp_path / "disk.toml"
    settings.write_text(f"repos = [{json.dumps(str(main))}]\ncaches = []\n", encoding="utf-8")
    monkeypatch.setenv("BOTCORE_DISK_SETTINGS", str(settings))
    monkeypatch.setenv("BOTCORE_DISK_STATE", str(tmp_path / "state"))
    monkeypatch.setenv("BOTCORE_DISK_T3_SETTINGS", "")
    idle = lambda: Processes(method="test")  # noqa: E731
    monkeypatch.setattr(report, "running_processes", idle)
    monkeypatch.setattr(reclaim, "running_processes", idle)
    return {"main": main, "settings": settings, "tmp": tmp_path, **paths}


def rows(data: dict) -> dict[str, dict]:
    return {Path(w["path"]).name: w for r in data["repos"] for w in r["worktrees"]}


def run(coro) -> dict:
    result = asyncio.run(coro)
    assert result.success, result.error
    return result.data


def removed(data: dict) -> set[str]:
    return {
        Path(a["target"]).name
        for a in data["actions"]
        if a["kind"] == "remove" and a["outcome"] == "done"
    }


# ── What counts as finished ─────────────────────────────────────────────────


def test_only_landed_worktrees_with_nothing_unique_are_tier_2(repo: dict[str, Path]) -> None:
    by = rows(run(report.disk_report()))
    assert by["done"]["tier"] == 2 and "is in origin/main" in by["done"]["finished"]["landed"]
    assert by["squashed"]["tier"] == 2
    assert "matches origin/main" in by["squashed"]["finished"]["landed"]
    assert by["open"]["tier"] != 2 and by["open"]["finished"]["restorable"]
    assert by["dirty"]["tier"] != 2 and by["dirty"]["finished"]["unique"]
    assert "changed declared copy: .env" in " ".join(by["envcopy"]["finished"]["unique"])
    assert by["kept"]["tier"] != 2 and "finished" not in by["kept"]
    assert by["main"]["tier"] != 2


def test_a_commit_on_no_branch_is_unique(repo: dict[str, Path]) -> None:
    done = repo["done"]
    git(done, "checkout", "-q", "--detach")
    commit(done, "lost.txt", "only here", "detached work")
    age_worktree(repo["main"], done)
    verdict = rows(run(report.disk_report()))["done"]["finished"]
    assert "on no branch, remote or tag" in " ".join(verdict["unique"])


def test_t3_codes_worktrees_are_never_tier_2(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    t3 = repo["tmp"] / "t3.json"
    t3.write_text(json.dumps({"worktreesDirectory": str(repo["done"].parent)}))
    monkeypatch.setenv("BOTCORE_DISK_T3_SETTINGS", str(t3))
    by = rows(run(report.disk_report()))
    assert by["done"]["managed_by"] == "t3-code" and by["done"]["tier"] != 2


def t3_code_with_threads(
    repo: dict[str, Path], monkeypatch: pytest.MonkeyPatch, payloads: list[dict | str]
) -> None:
    """T3 Code's settings naming the worktrees' folder, with its store beside them holding
    these thread payloads (a string is stored as it is)."""
    import sqlite3

    folder = repo["tmp"] / "t3"
    folder.mkdir()
    (folder / "settings.json").write_text(
        json.dumps({"worktreesDirectory": str(repo["done"].parent)})
    )
    store = sqlite3.connect(folder / "statev2.sqlite")
    store.execute(
        "create table orchestration_v2_projection_threads (thread_id text, payload_json text)"
    )
    store.executemany(
        "insert into orchestration_v2_projection_threads values (?, ?)",
        [
            (f"thread-{i}", payload if isinstance(payload, str) else json.dumps(payload))
            for i, payload in enumerate(payloads)
        ],
    )
    store.commit()
    store.close()
    monkeypatch.setenv("BOTCORE_DISK_T3_SETTINGS", str(folder / "settings.json"))


def test_a_worktree_no_t3_code_thread_names_is_not_t3_codes(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """lushly-dev/afd#3065: under T3 Code's folder, only the worktrees its threads record are
    its own; one added there by hand is removed once it has landed."""
    t3_code_with_threads(
        repo, monkeypatch, [{"worktreePath": str(repo["squashed"])}, {"worktreePath": None}]
    )
    data = run(report.disk_report())
    assert data["t3_code_threads_read"] is True
    by = rows(data)
    assert by["squashed"]["managed_by"] == "t3-code" and by["squashed"]["tier"] != 2
    assert by["done"]["managed_by"] is None and by["done"]["tier"] == 2
    assert removed(run(reclaim.disk_reclaim(tier=2, apply=True))) == {"done"}
    assert repo["squashed"].exists() and not repo["done"].exists()


def test_a_thread_that_takes_a_worktree_before_its_removal_stops_it(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """lushly-dev/afd#3065: the removal reads T3 Code's threads again just before it acts."""
    from botcore.commands.disk.git import path_key

    t3_code_with_threads(repo, monkeypatch, [{"worktreePath": str(repo["open"])}])
    monkeypatch.setattr(reclaim, "t3_worktrees", lambda settings: {path_key(repo["done"])})
    data = run(reclaim.disk_reclaim(tier=2, apply=True))
    outcomes = {
        Path(a["target"]).name: a["detail"] for a in data["actions"] if a["kind"] == "remove"
    }
    assert "T3 Code removes this worktree" in outcomes["done"] and repo["done"].exists()
    assert "squashed" in removed(data)


def test_a_thread_that_takes_a_worktree_while_its_commits_are_pinned_stops_it(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """lushly-dev/afd#3065: ownership is read once more after the pins, just before the
    removal, and a worktree T3 Code took meanwhile is left with its pins undone."""
    from botcore.commands.disk.git import path_key

    t3_code_with_threads(repo, monkeypatch, [{"worktreePath": str(repo["open"])}])
    taken: set[str] = set()
    monkeypatch.setattr(reclaim, "t3_worktrees", lambda settings: set(taken))
    real_pin = reclaim.pin_commits

    def pin_then_taken(target, main, head):
        refs = real_pin(target, main, head)
        if Path(target).name == "done":
            taken.add(path_key(repo["done"]))
        return refs

    monkeypatch.setattr(reclaim, "pin_commits", pin_then_taken)
    data = run(reclaim.disk_reclaim(tier=2, apply=True))
    outcomes = {
        Path(a["target"]).name: (a["outcome"], a["detail"])
        for a in data["actions"]
        if a["kind"] == "remove"
    }
    assert outcomes["done"][0] == "skipped" and "T3 Code removes" in outcomes["done"][1]
    assert repo["done"].exists() and "squashed" in removed(data)
    pins = git(repo["main"], "for-each-ref", "--format=%(refname)", "refs/botcore/removed")
    assert "done" not in pins


@pytest.mark.parametrize(
    "payloads",
    [
        [{"title": "a thread"}],
        [{"worktreePath": None}],
        [],
        [{"worktreePath": "/elsewhere"}, "{not json"],
        None,
    ],
)
def test_t3_codes_folder_is_all_its_own_when_its_threads_cannot_tell(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
    payloads: list[dict | str] | None,
) -> None:
    """lushly-dev/afd#3065: no thread naming a worktree (an empty table, a renamed field), a
    thread that cannot be read, or a store that cannot be read leave every worktree under T3
    Code's folder its own, as before."""
    t3_code_with_threads(repo, monkeypatch, payloads or [])
    if payloads is None:
        (repo["tmp"] / "t3" / "statev2.sqlite").write_bytes(b"not a database")
    data = run(report.disk_report())
    assert data["t3_code_threads_read"] is False
    assert rows(data)["done"]["managed_by"] == "t3-code" and rows(data)["done"]["tier"] != 2
    assert not removed(run(reclaim.disk_reclaim(tier=2, apply=True)))


def test_a_recent_worktree_is_not_finished(repo: dict[str, Path]) -> None:
    import os

    admin = Path(git(repo["done"], "rev-parse", "--absolute-git-dir").strip())
    os.utime(admin / "HEAD")  # checked out a moment ago
    assert rows(run(report.disk_report()))["done"]["tier"] != 2


# ── Removing ────────────────────────────────────────────────────────────────


def test_tier_2_removes_finished_worktrees_and_keeps_their_branches(
    repo: dict[str, Path],
) -> None:
    preview = run(reclaim.disk_reclaim(tier=2))
    assert {Path(a["target"]).name for a in preview["actions"] if a["kind"] == "remove"} == {
        "done",
        "squashed",
    }
    assert repo["done"].exists()
    data = run(reclaim.disk_reclaim(tier=2, apply=True))
    assert removed(data) == {"done", "squashed"}
    assert not repo["done"].exists() and not repo["squashed"].exists()
    for name in ("open", "dirty", "envcopy", "kept"):
        assert repo[name].exists()
    branches = git(repo["main"], "branch", "--format=%(refname:short)").split()
    assert {"done", "squashed"} <= set(branches)
    worktrees = git(repo["main"], "worktree", "list", "--porcelain")
    assert str(repo["done"]) not in worktrees


def test_include_restorable_also_removes_unlanded_work_and_restore_brings_it_back(
    repo: dict[str, Path],
) -> None:
    head = git(repo["open"], "rev-parse", "HEAD").strip()
    data = run(reclaim.disk_reclaim(tier=2, apply=True, include_restorable=True))
    assert "open" in removed(data) and not repo["open"].exists()
    assert {"dirty", "envcopy"}.isdisjoint(removed(data))
    back = run(keep.disk_restore(str(repo["open"])))
    assert "on open at" in back["how"]
    assert git(repo["open"], "rev-parse", "HEAD").strip() == head
    assert (repo["open"] / "open.txt").read_text() == "not merged"


def test_restore_recreates_a_deleted_branch(repo: dict[str, Path]) -> None:
    head = git(repo["done"], "rev-parse", "HEAD").strip()
    run(reclaim.disk_reclaim(tier=2, apply=True))
    git(repo["main"], "branch", "-q", "-D", "done")
    back = run(keep.disk_restore(str(repo["done"])))
    assert "recreated" in back["how"]
    assert git(repo["done"], "rev-parse", "HEAD").strip() == head


def test_changes_after_planning_stop_a_removal(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original = reclaim.plan_tier2

    def plan_then_change(data, run_, include_restorable):
        planned = original(data, run_, include_restorable)
        (repo["done"] / "new.txt").write_text("typed just now", encoding="utf-8")
        git(repo["main"], "worktree", "lock", str(repo["squashed"]))
        return planned

    monkeypatch.setattr(reclaim, "plan_tier2", plan_then_change)
    data = run(reclaim.disk_reclaim(tier=2, apply=True))
    outcomes = {
        Path(a["target"]).name: (a["outcome"], a["detail"])
        for a in data["actions"]
        if a["kind"] == "remove"
    }
    assert outcomes["done"][0] == "skipped"
    assert outcomes["squashed"][0] == "skipped" and "locked" in outcomes["squashed"][1]
    assert repo["done"].exists() and repo["squashed"].exists()


def test_a_busy_worktree_is_not_removed(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    busy = Processes(cwds=[str(repo["done"])], method="test", sees_cwds=True)
    monkeypatch.setattr(reclaim, "running_processes", lambda: busy)
    data = run(reclaim.disk_reclaim(tier=2, apply=True))
    assert "done" not in removed(data) and repo["done"].exists()


def test_include_restorable_needs_tier_2(repo: dict[str, Path]) -> None:
    result = asyncio.run(reclaim.disk_reclaim(tier=1, include_restorable=True))
    assert not result.success and result.error.code == "DISK_TIER_INVALID"


# ── Keeps ───────────────────────────────────────────────────────────────────


def test_a_keep_protects_and_expires_visibly(repo: dict[str, Path]) -> None:
    run(keep.disk_keep(str(repo["done"]), until="2999-01-01", reason="parked for review"))
    reason = git(repo["main"], "worktree", "list", "--porcelain")
    assert "botcore-keep until=2999-01-01: parked for review" in reason
    assert rows(run(report.disk_report()))["done"]["tier"] != 2
    lock = repo["main"] / ".git" / "worktrees" / "done" / "locked"
    lock.write_text("botcore-keep until=2000-01-01: old", encoding="utf-8")
    row = rows(run(report.disk_report()))["done"]
    assert row["keep_expired"] == "2000-01-01" and row["tier"] != 2
    run(keep.disk_unkeep(str(repo["done"])))
    assert rows(run(report.disk_report()))["done"]["tier"] == 2


def test_unkeep_never_releases_another_tools_lock(repo: dict[str, Path]) -> None:
    result = asyncio.run(keep.disk_unkeep(str(repo["kept"])))
    assert not result.success and result.error.code == "DISK_LOCKED_ELSEWHERE"
    result = asyncio.run(keep.disk_keep(str(repo["kept"])))
    assert not result.success and result.error.code == "DISK_LOCKED_ELSEWHERE"
    assert "someone else's" in git(repo["main"], "worktree", "list", "--porcelain")


def test_the_main_checkout_cannot_be_kept_and_a_past_date_is_refused(
    repo: dict[str, Path],
) -> None:
    assert asyncio.run(keep.disk_keep(str(repo["main"]))).error.code == "DISK_NOT_A_WORKTREE"
    assert (
        asyncio.run(keep.disk_keep(str(repo["done"]), until="2001-01-01")).error.code
        == "DISK_KEEP_INVALID"
    )


def test_restore_without_a_record_says_so(repo: dict[str, Path]) -> None:
    result = asyncio.run(keep.disk_restore(str(repo["tmp"] / "never-removed")))
    assert not result.success and result.error.code == "DISK_NOT_REMOVED"


# ── The scheduled job ───────────────────────────────────────────────────────


def test_the_job_removes_worktrees_only_when_setup_said_so(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from botcore.commands.disk import setup

    tiers = []

    async def fake_reclaim(**kwargs):
        tiers.append(kwargs["tier"])
        from types import SimpleNamespace

        return SimpleNamespace(success=True, data={"still_low": [], "failures": []})

    monkeypatch.setattr(reclaim, "run_reclaim", fake_reclaim)
    run(setup.disk_run(force=True))
    repo["settings"].write_text(repo["settings"].read_text() + "remove_landed = true\n")
    run(setup.disk_run(force=True))
    assert tiers == [1, 2]


# ── Second review: what else removal could lose ─────────────────────────────


def test_an_edit_hidden_by_skip_worktree_or_assume_unchanged_is_unique(
    repo: dict[str, Path],
) -> None:
    for flag, name in (("--skip-worktree", "done"), ("--assume-unchanged", "squashed")):
        path = repo[name]
        tracked = "done.txt" if name == "done" else "feature.txt"
        git(path, "update-index", flag, tracked)
        (path / tracked).write_text("edited behind git's back", encoding="utf-8")
        age_worktree(repo["main"], path)
    by = rows(run(report.disk_report()))
    for name in ("done", "squashed"):
        assert by[name]["tier"] != 2
        assert "behind skip-worktree or assume-unchanged" in " ".join(
            by[name]["finished"]["unique"]
        )
    data = run(reclaim.disk_reclaim(tier=2, apply=True, include_restorable=True))
    assert {"done", "squashed"}.isdisjoint(removed(data))


def test_per_worktree_refs_and_config_are_unique(repo: dict[str, Path]) -> None:
    git(repo["done"], "update-ref", "refs/worktree/mark", "HEAD")
    admin = Path(git(repo["squashed"], "rev-parse", "--absolute-git-dir").strip())
    (admin / "config.worktree").write_text("[core]\n\tbare = false\n", encoding="utf-8")
    for name in ("done", "squashed"):
        age_worktree(repo["main"], repo[name])
    by = rows(run(report.disk_report()))
    assert "refs/worktree/mark" in " ".join(by["done"]["finished"]["unique"])
    assert "own git config" in " ".join(by["squashed"]["finished"]["unique"])


def test_a_repository_or_changed_copy_inside_a_build_folder_is_unique(
    repo: dict[str, Path],
) -> None:
    hidden = repo["done"] / "dist" / "vendor"
    hidden.mkdir()
    subprocess.run(["git", "init", "-q", str(hidden)], check=True)
    (repo["main"] / "botcore.toml").write_text(
        DISK_TOML.replace('copies = [".env"]', 'copies = [".env", "dist/.env"]'), encoding="utf-8"
    )
    commit(repo["main"], "botcore.toml", (repo["main"] / "botcore.toml").read_text(), "copies")
    git(repo["main"], "push", "-q", "origin", "main")
    git(repo["main"], "fetch", "-q", "origin")
    (repo["squashed"] / "dist" / ".env").write_text("TOKEN=only here\n", encoding="utf-8")
    for name in ("done", "squashed"):
        age_worktree(repo["main"], repo[name])
    by = rows(run(report.disk_report()))
    assert "git checkout inside dist" in " ".join(by["done"]["finished"]["unique"])
    assert "changed declared copy: dist/.env" in " ".join(by["squashed"]["finished"]["unique"])


def test_reflog_only_commits_and_the_head_are_pinned_before_removal(
    repo: dict[str, Path],
) -> None:
    done = repo["done"]
    git(done, "checkout", "-q", "--detach")
    commit(done, "experiment.txt", "tried and dropped", "experiment")
    lost = git(done, "rev-parse", "HEAD").strip()
    git(done, "checkout", "-q", "done")
    age_worktree(repo["main"], done)
    data = run(reclaim.disk_reclaim(tier=2, apply=True))
    assert "done" in removed(data)
    pinned = git(repo["main"], "for-each-ref", "--format=%(objectname)", "refs/botcore/removed")
    assert lost in pinned.split()
    head = git(repo["main"], "rev-parse", "done").strip()
    assert head in pinned.split()


def test_a_head_only_a_remote_reached_survives_a_prune_and_restores(
    repo: dict[str, Path],
) -> None:
    open_ = repo["open"]
    head = git(open_, "rev-parse", "HEAD").strip()
    run(reclaim.disk_reclaim(tier=2, apply=True, include_restorable=True))
    git(repo["main"], "branch", "-q", "-D", "open")
    git(repo["main"], "gc", "-q", "--prune=now")
    back = run(keep.disk_restore(str(open_)))
    assert git(open_, "rev-parse", "HEAD").strip() == head and "recreated" in back["how"]


def test_unreadable_t3_settings_turn_tier_2_off(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broken = repo["tmp"] / "t3.json"
    broken.write_text("{not json", encoding="utf-8")
    monkeypatch.setenv("BOTCORE_DISK_T3_SETTINGS", str(broken))
    data = run(report.disk_report())
    assert all(w["tier"] != 2 for w in rows(data).values())
    assert "tier 2 is off" in " ".join(rows(data)["done"]["reasons"])
    assert not removed(run(reclaim.disk_reclaim(tier=2, apply=True)))


def test_a_volume_that_changes_before_removal_stops_it(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(reclaim, "_volume_problem", lambda path, ctx: "volume unplugged")
    data = run(reclaim.disk_reclaim(tier=2, apply=True))
    outcomes = {
        Path(a["target"]).name: a["detail"] for a in data["actions"] if a["kind"] == "remove"
    }
    assert outcomes["done"] == "volume unplugged" and repo["done"].exists()


def test_a_branch_that_reverted_a_landed_path_is_not_landed(repo: dict[str, Path]) -> None:
    sq = repo["squashed"]
    commit(sq, "feature.txt", "", "revert the landed change")
    age_worktree(repo["main"], sq)
    assert rows(run(report.disk_report()))["squashed"]["tier"] != 2


def test_keep_ownership_needs_the_exact_marker_and_renewal_never_unlocks(
    repo: dict[str, Path],
) -> None:
    git(repo["main"], "worktree", "lock", "--reason", "botcore-keeper owns this", str(repo["done"]))
    assert asyncio.run(keep.disk_unkeep(str(repo["done"]))).error.code == "DISK_LOCKED_ELSEWHERE"
    run(keep.disk_keep(str(repo["squashed"]), until="2999-01-01"))
    run(keep.disk_keep(str(repo["squashed"]), until="29991231"[:4] + "-12-31"))
    listing = git(repo["main"], "worktree", "list", "--porcelain")
    assert "botcore-keep until=2999-12-31" in listing


def test_restore_refuses_a_missing_parent_folder(repo: dict[str, Path]) -> None:
    import shutil

    run(reclaim.disk_reclaim(tier=2, apply=True))
    shutil.rmtree(repo["done"].parent)
    result = asyncio.run(keep.disk_restore(str(repo["done"])))
    assert not result.success and "missing" in result.error.message


# ── Verification pass ───────────────────────────────────────────────────────


def test_an_edit_made_only_in_a_merge_commit_is_not_landed(repo: dict[str, Path]) -> None:
    sq = repo["squashed"]
    git(sq, "merge", "-q", "--no-commit", "--no-ff", "origin/main")
    (sq / "merge-only.txt").write_text("written while merging", encoding="utf-8")
    git(sq, "add", "merge-only.txt")
    git(sq, "commit", "-q", "-m", "merge main, with an extra file")
    age_worktree(repo["main"], sq)
    assert rows(run(report.disk_report()))["squashed"]["tier"] != 2


def test_a_reflog_too_long_to_pin_is_unique(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from botcore.commands.disk import finished

    monkeypatch.setattr(finished, "REFLOG_LIMIT", 1)
    done = repo["done"]
    for name in ("one", "two"):  # two detached experiments, each dropped
        git(done, "checkout", "-q", "--detach")
        commit(done, f"{name}.txt", name, f"experiment {name}")
        git(done, "checkout", "-q", "done")
    age_worktree(repo["main"], done)
    verdict = rows(run(report.disk_report()))["done"]["finished"]
    assert "more than removal pins" in " ".join(verdict["unique"])


def test_a_failed_record_releases_its_pins_and_keeps_the_worktree(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def full_disk(*_args, **_kwargs):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(reclaim, "begin_record", full_disk)
    data = run(reclaim.disk_reclaim(tier=2, apply=True))
    assert not removed(data) and repo["done"].exists()
    assert git(repo["main"], "for-each-ref", "refs/botcore/removed").strip() == ""


def test_a_full_remote_ref_name_is_fetched(repo: dict[str, Path]) -> None:
    other = repo["tmp"] / "other"
    subprocess.run(["git", "clone", "-q", str(repo["tmp"] / "origin.git"), str(other)], check=True)
    commit(other, "upstream.txt", "new", "upstream work")
    git(other, "push", "-q", "origin", "main")
    before = git(repo["main"], "rev-parse", "origin/main").strip()
    assert reclaim.refresh_landing(repo["main"], "refs/remotes/origin/main") is None
    assert git(repo["main"], "rev-parse", "origin/main").strip() != before


def test_folder_holding_only_covered_node_modules_allows_tier_2(repo: dict[str, Path]) -> None:
    main = repo["main"]
    (main / "botcore.toml").write_text(
        '[disk]\nregenerable = ["dist", "**/node_modules"]\ncopies = [".env", "**/.env"]\n',
        encoding="utf-8",
    )
    (main / ".gitignore").write_text(
        "dist/\n.env\nnode_modules/\nnotes.local\n",
        encoding="utf-8",
    )
    git(main, "add", "botcore.toml", ".gitignore")
    git(main, "commit", "-q", "-m", "add recursive node_modules rule")
    git(main, "push", "-q", "origin", "main")
    git(main, "fetch", "-q", "origin")

    # Landed worktree with a collapsed folder holding ONLY node_modules -> still tier 2.
    done = repo["done"]
    git(done, "merge", "-q", "main")
    nm = done / "packages" / "examples" / "vanilla" / "node_modules" / "pkg"
    nm.mkdir(parents=True)
    (nm / "index.js").write_text("export {};\n", encoding="utf-8")
    age_worktree(main, done)

    by = rows(run(report.disk_report(unclassified=True)))
    assert by["done"]["tier"] == 2
    assert by["done"]["finished"]["unique"] == []
    assert by["done"]["unclassified"] == []

    # Adding an uncovered ignored file inside that collapsed folder blocks tier 2.
    (done / "packages" / "examples" / "vanilla" / "notes.local").write_text("precious")
    age_worktree(main, done)
    by = rows(run(report.disk_report(unclassified=True)))
    assert by["done"]["tier"] != 2
    assert "an ignored file that may be unique" in " ".join(by["done"]["finished"]["unique"])
    assert by["done"]["unclassified"]

    # Removing the uncovered file restores tier 2; a nested git repo inside node_modules blocks it.
    (done / "packages" / "examples" / "vanilla" / "notes.local").unlink()
    nested_repo = nm / "vendor"
    nested_repo.mkdir()
    subprocess.run(["git", "init", "-q", str(nested_repo)], check=True)
    age_worktree(main, done)
    by = rows(run(report.disk_report()))
    assert by["done"]["tier"] != 2
    assert "git checkout inside" in " ".join(by["done"]["finished"]["unique"])


def test_collapsed_ignored_folder_enforces_entry_budget_and_refuses_symlinks(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sys

    from botcore.commands.disk import finished

    main, done = repo["main"], repo["done"]
    (main / "botcore.toml").write_text(
        '[disk]\nregenerable = ["dist", "**/node_modules"]\ncopies = [".env"]\n',
        encoding="utf-8",
    )
    (main / ".gitignore").write_text("dist/\n.env\nnode_modules/\n", encoding="utf-8")
    git(main, "add", "botcore.toml", ".gitignore")
    git(main, "commit", "-q", "-m", "node_modules rule")
    git(main, "push", "-q", "origin", "main")
    git(main, "fetch", "-q", "origin")
    git(done, "merge", "-q", "main")

    nm = done / "only_nm" / "node_modules" / "pkg"
    nm.mkdir(parents=True)
    for i in range(4):
        (nm / f"f{i}.js").write_text("x", encoding="utf-8")
    age_worktree(main, done)

    # Enforced while consuming scandir: a single folder over WALK_ENTRIES fails safe.
    with monkeypatch.context() as mp:
        mp.setattr(finished, "WALK_ENTRIES", 2)
        by = rows(run(report.disk_report()))
    assert by["done"]["tier"] != 2
    assert "too large to check in time" in " ".join(by["done"]["finished"]["unique"])

    # A symlink named node_modules inside a collapsed folder must not be cleared for tier 2.
    if sys.platform != "win32":
        import shutil

        shutil.rmtree(done / "only_nm")
        outside = repo["tmp"] / "symlink_target"
        outside.mkdir()
        (outside / "file.txt").write_text("x", encoding="utf-8")
        (done / "linked_nm").mkdir()
        (done / "linked_nm" / "node_modules").symlink_to(outside, target_is_directory=True)
        with (main / ".git" / "info" / "exclude").open("a", encoding="utf-8") as exclude:
            exclude.write("linked_nm/node_modules\n")
        age_worktree(main, done)
        by = rows(run(report.disk_report()))
        assert by["done"]["tier"] != 2
        assert "an ignored file that may be unique" in " ".join(by["done"]["finished"]["unique"])


def test_disk_pin_name_is_valid_git_ref_for_double_dot_folder() -> None:
    """Fault 5: pin_name must not leave '..' in folder names, which git check-ref-format refuses."""
    from botcore.commands.disk.removal import pin_name

    for name in ("feat..v2", "a...b", "..", ".hidden..v2."):
        ref = f"{pin_name(Path('/tmp') / name)}/head"
        proc = subprocess.run(["git", "check-ref-format", ref], capture_output=True, text=True)
        assert proc.returncode == 0, f"invalid git ref produced by pin_name for {name!r}: {ref}"
