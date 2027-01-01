"""disk-reclaim's second review: each way a reclaim could delete the wrong thing or lose a run."""

# ruff: noqa: F811
from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from botcore.commands.disk import caches, reclaim, remove, schedule, setup
from botcore.commands.disk.lock import RunLock, holder
from botcore.commands.disk.remove import remove_inside
from tests.test_disk_reclaim import run_reclaim, state  # noqa: F401
from tests.test_disk_report import age, age_worktree, git, repo  # noqa: F401


def strip_action(data: dict) -> dict:
    return next(a for a in data["actions"] if a["kind"] == "strip")


def plan_then(monkeypatch: pytest.MonkeyPatch, after) -> None:
    original = reclaim.plan_strips

    def wrapped(*args, **kwargs):
        planned = original(*args, **kwargs)
        after()
        return planned

    monkeypatch.setattr(reclaim, "plan_strips", wrapped)


# ── Rechecks just before deleting ───────────────────────────────────────────


def test_a_lock_taken_after_planning_stops_the_strip(
    repo: dict[str, Path],
    state: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    age_worktree(repo["main"], repo["old"])
    plan_then(monkeypatch, lambda: git(repo["main"], "worktree", "lock", str(repo["old"])))
    action = strip_action(run_reclaim(apply=True))
    assert action["outcome"] == "skipped" and "locked" in action["detail"]
    assert (repo["old"] / "dist" / "bundle.js").exists()


def test_a_build_that_finished_after_planning_stops_the_strip(
    repo: dict[str, Path],
    state: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    age_worktree(repo["main"], repo["old"])
    plan_then(monkeypatch, lambda: (repo["old"] / "dist" / "fresh.js").write_text("x"))
    action = strip_action(run_reclaim(apply=True))
    assert action["outcome"] == "skipped" and "active" in action["detail"]


def test_a_nested_repository_is_never_stripped(
    repo: dict[str, Path],
    state: Path,
) -> None:
    nested = repo["old"] / "vendor" / "lib"
    (nested / "gen").mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(nested)], check=True)
    (nested / "gen" / "tracked.js").write_text("v1", encoding="utf-8")
    git(nested, "add", "-f", "gen/tracked.js")
    git(nested, "commit", "-q", "-m", "nested")
    (nested / "gen" / "tracked.js").write_text("edited, uncommitted", encoding="utf-8")
    age_worktree(repo["main"], repo["old"])
    run_reclaim(apply=True)
    assert (nested / "gen" / "tracked.js").read_text() == "edited, uncommitted"


def test_a_git_failure_skips_the_action_and_still_writes_the_receipt(
    repo: dict[str, Path],
    state: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    age_worktree(repo["main"], repo["old"])

    def vanish():
        os.rename(repo["old"], repo["tmp"] / "moved-away")

    plan_then(monkeypatch, vanish)
    data = run_reclaim(apply=True)
    assert strip_action(data)["outcome"] == "skipped"
    assert Path(data["receipt"]).exists()
    assert "last_apply" in json.loads((state / "status.json").read_text())


def test_forced_pressure_runs_every_step_it_previews(
    repo: dict[str, Path],
    state: Path,
) -> None:
    fresh = repo["fresh"]
    admin = Path(git(fresh, "rev-parse", "--absolute-git-dir").strip())
    eight_hours = time.time() - 8 * 3600
    for name in ("HEAD", "index", "logs/HEAD", "ORIG_HEAD", "FETCH_HEAD"):
        age(admin / name, eight_hours)
    for folder, dirs, files in os.walk(fresh):
        dirs[:] = [d for d in dirs if d != ".git"]
        for name in files + dirs:
            age(Path(folder) / name, eight_hours)
    preview = run_reclaim(pressure=True)
    planned = {a["target"] for a in preview["actions"] if a["kind"] == "strip"}
    assert str(fresh / "dist") in planned
    applied = run_reclaim(apply=True, pressure=True)
    assert {a["target"] for a in applied["actions"] if a["outcome"] == "done"} >= planned


# ── Aged folders ────────────────────────────────────────────────────────────


def test_an_aged_folder_refreshed_after_planning_is_kept(
    repo: dict[str, Path],
    state: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache = repo["tmp"] / "cache" / "slot"
    cache.mkdir(parents=True)
    (cache / "old.bin").write_bytes(b"r")
    age(cache / "old.bin")
    age(cache)
    repo["settings"].write_text(
        repo["settings"].read_text()
        + (f"\n[[aged]]\npath = {json.dumps(str(cache.parent) + '/*')}\nmax_age_days = 7\n")
    )
    original = reclaim.plan_tier0

    def plan_then_refresh(data):
        planned = original(data)
        (cache / "new.bin").write_bytes(b"n")
        return planned

    monkeypatch.setattr(reclaim, "plan_tier0", plan_then_refresh)
    action = next(a for a in run_reclaim(apply=True, tier=0)["actions"] if a["kind"] == "aged")
    assert action["outcome"] == "skipped" and "changed" in action["detail"]
    assert (cache / "old.bin").exists()


def test_an_aged_pattern_over_the_home_folder_deletes_nothing(
    repo: dict[str, Path],
    state: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    home = repo["tmp"] / "home"
    (home / "Documents").mkdir(parents=True)
    (home / "Documents" / "thesis.docx").write_text("years of work", encoding="utf-8")
    age(home / "Documents" / "thesis.docx")
    age(home / "Documents")
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    repo["settings"].write_text(
        repo["settings"].read_text() + '\n[[aged]]\npath = "~/*"\nmax_age_days = 1\n'
    )
    data = run_reclaim(apply=True, tier=0)
    assert not [a for a in data["actions"] if a["kind"] == "aged"]
    assert (home / "Documents" / "thesis.docx").exists()


# ── pnpm ────────────────────────────────────────────────────────────────────


def test_hard_link_evidence_must_come_from_the_store_being_pruned(tmp_path: Path) -> None:
    def install(name: str, store: str, linked: bool) -> Path:
        checkout = tmp_path / name
        pkg = checkout / "node_modules" / ".pnpm" / "x@1" / "node_modules" / "x"
        pkg.mkdir(parents=True)
        (pkg / "package.json").write_text("{}")
        if linked:
            os.link(pkg / "package.json", tmp_path / f"{name}-store-copy")
        (checkout / "node_modules" / ".modules.yaml").write_text(f"storeDir: {store}\n")
        return checkout

    linked = install("a", "/stores/one", True)
    cloned = install("b", "/stores/two", False)
    rows = {r["path"]: r for r in caches._pnpm([linked, cloned], 1e18)}
    assert rows["/stores/one"]["action"] == "pnpm store prune"
    assert rows["/stores/one"]["cwd"] == str(linked)
    assert rows["/stores/two"]["action"] is None
    mixed = install("c", "/stores/one", False)
    assert caches._pnpm([linked, mixed], 1e18)[0]["action"] is None


# ── Lock, receipts and status ───────────────────────────────────────────────


def test_the_lock_survives_a_reader_and_frees_on_exit(state: Path) -> None:
    lock_path = state / "run.lock"
    with RunLock(lock_path):
        assert holder(lock_path)["pid"] == os.getpid()
    with RunLock(lock_path) as again:
        assert again.held
    assert lock_path.exists()  # never deleted: the kernel, not the file, is the lock


def test_receipts_have_unique_names_and_the_newest_is_kept(state: Path) -> None:
    payload = {"apply": False, "actions": [], "failures": []}
    first, second = reclaim.write_receipt(payload), reclaim.write_receipt(payload)
    assert first != second and first.exists() and second.exists()


@pytest.mark.parametrize(("free_gb", "expected"), [(10, True), (8.5, True), (25, False)])
def test_the_job_retries_each_hour_while_space_stays_low(
    state: Path, monkeypatch: pytest.MonkeyPatch, free_gb: float, expected: bool
) -> None:
    calls = []

    async def fake_reclaim(**kwargs):
        calls.append(kwargs["trigger"])
        return SimpleNamespace(success=True, data={"still_low": []})

    monkeypatch.setattr(reclaim, "run_reclaim", fake_reclaim)
    monkeypatch.setattr(setup, "REACH", False)
    volume = {"mount": "/V", "below_threshold": free_gb < 20, "free_gb": free_gb}
    monkeypatch.setattr(setup, "_volumes_now", lambda settings: [volume])
    last = {
        "at": setup.datetime.fromtimestamp(time.time() - 3600, setup.UTC).isoformat(),
        "still_low": ["/V"],
        "free_after": {"/V": 10 * 1024**3},
    }
    state.mkdir()
    (state / "status.json").write_text(json.dumps({"last_apply": last}))
    result = asyncio.run(setup._disk_work(setup.MachineSettings(), force=False))
    assert result.success and result.data["ran"] is expected
    assert calls == (["low"] if expected else [])


def test_the_job_reports_a_refused_reclaim(
    repo: dict[str, Path],
    state: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def refused(**_kwargs):
        return SimpleNamespace(
            success=False,
            data=None,
            error=SimpleNamespace(code="DISK_RUN_IN_PROGRESS", message="busy"),
        )

    monkeypatch.setattr(reclaim, "run_reclaim", refused)
    result = asyncio.run(setup.disk_run(force=True))
    assert not result.success and result.error.code == "DISK_RUN_IN_PROGRESS"


# ── Setup and schedulers ────────────────────────────────────────────────────


def test_setup_refuses_a_botcore_inside_a_checkout(
    repo: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    exe = repo["old"] / ".venv" / "bin" / "botcore"
    exe.parent.mkdir(parents=True)
    exe.write_text("#!/bin/sh\n")
    monkeypatch.setattr(setup.shutil, "which", lambda name: str(exe))
    monkeypatch.setattr(setup, "uv_cache_dir", lambda: None)
    found, why = setup._persistent_exe([repo["old"]])
    assert found is None and "inside" in why


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
def test_tools_are_recorded_by_paths_that_last(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(setup, "_session_path", lambda path: "/session" in path)
    # fnm: the session folder links to the Node version's folder, and pnpm there links to
    # corepack's pnpm.js
    version_bin = tmp_path / "versions" / "v24" / "bin"
    (tmp_path / "versions" / "v24" / "lib").mkdir(parents=True)
    version_bin.mkdir()
    (tmp_path / "versions" / "v24" / "lib" / "pnpm.js").write_text("")
    (version_bin / "pnpm").symlink_to("../lib/pnpm.js")
    (tmp_path / "session").symlink_to(tmp_path / "versions" / "v24", target_is_directory=True)
    found = str(tmp_path / "session" / "bin" / "pnpm")
    assert setup.stable_tool_path("pnpm", found) == os.path.join(
        os.path.realpath(version_bin), "pnpm"
    )
    # Homebrew: a link into a versioned Cellar folder is kept as the link
    brew = tmp_path / "brew" / "bin"
    (tmp_path / "brew" / "Cellar" / "uv" / "0.12" / "bin").mkdir(parents=True)
    brew.mkdir()
    real_uv = tmp_path / "brew" / "Cellar" / "uv" / "0.12" / "bin" / "uv"
    real_uv.write_text("")
    (brew / "uv").symlink_to(real_uv)
    assert setup.stable_tool_path("uv", str(brew / "uv")) == str(brew / "uv")
    # A tool that only exists in the session is left out
    (tmp_path / "session-only").mkdir()
    (tmp_path / "session-only" / "gh").write_text("")
    assert setup.stable_tool_path("gh", str(tmp_path / "session-only" / "gh")) is None
    monkeypatch.setattr(
        setup.shutil, "which", lambda name: {"pnpm": found, "uv": str(brew / "uv")}.get(name)
    )
    settings = setup.MachineSettings(tools={"gh": "/old/gh"})
    assert set(setup.record_tools(settings)) == {"pnpm", "uv"}
    assert setup.job_path(settings).split(os.pathsep)[:2] == [
        os.path.realpath(version_bin),
        str(brew),
    ]


def test_an_unreadable_crontab_is_never_overwritten(monkeypatch: pytest.MonkeyPatch) -> None:
    writes = []

    def fake_run(args, stdin=None):
        if args[:2] == ["crontab", "-l"]:
            return subprocess.CompletedProcess(args, 1, "", "crontab: permission denied")
        writes.append(stdin)
        return subprocess.CompletedProcess(args, 0, "", "")

    monkeypatch.setattr(schedule, "_run", fake_run)
    monkeypatch.setattr(
        schedule.shutil, "which", lambda name: None if name == "systemctl" else name
    )
    state_ = schedule._linux_install("/x/botcore", "/usr/bin")
    assert not state_.installed and writes == []
    assert schedule.read_crontab() is None


def test_an_absent_crontab_reads_as_empty(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        schedule,
        "_run",
        lambda args, stdin=None: subprocess.CompletedProcess(args, 1, "", "no crontab for jason"),
    )
    monkeypatch.setattr(schedule.shutil, "which", lambda name: name)
    assert schedule.read_crontab() == ""


# ── Deletion: the path-based walker Windows uses ────────────────────────────


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need privileges on Windows")
def test_the_path_walker_also_never_follows_links_or_enters_checkouts(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(remove, "HANDLES", False)
    root = tmp_path / "wt"
    (root / "dist" / "inner").mkdir(parents=True)
    (root / "dist" / "inner" / ".git").write_text("gitdir: /x\n")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "precious").write_text("keep")
    (root / "dist" / "link").symlink_to(outside, target_is_directory=True)
    (root / "dist" / "built.js").write_text("x")
    removal = remove_inside(root / "dist", root)
    assert (outside / "precious").exists()
    assert (root / "dist" / "inner" / ".git").exists()
    assert not (root / "dist" / "built.js").exists() and not removal.complete


# ── Single-repo flag still protects every registered repository ─────────────


def _init_git_repo(repo_path: Path) -> None:
    repo_path.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo_path, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo_path, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo_path, check=True)
    (repo_path / "README.md").write_text("hi\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=repo_path, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=repo_path, check=True)


async def test_disk_reclaim_repo_flag_must_not_delete_aged_inside_other_registered_repo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fault 1: disk_reclaim(repo=repo_a) must still protect other registered repos."""
    from botcore.commands.disk.settings import AgedFolder, MachineSettings

    repo_a = tmp_path / "repo_a"
    repo_b = tmp_path / "repo_b"
    _init_git_repo(repo_a)
    _init_git_repo(repo_b)

    scratch = repo_b / "scratch"
    scratch.mkdir()
    precious = scratch / "item"
    precious.write_text("keep", encoding="utf-8")

    # Also verify a linked worktree of repo_b located outside repo_b is protected.
    wt_b = tmp_path / "linked-wt-b"
    subprocess.run(
        ["git", "worktree", "add", "-q", "-b", "feat", str(wt_b)], cwd=repo_b, check=True
    )
    wt_scratch = wt_b / "scratch"
    wt_scratch.mkdir()
    wt_precious = wt_scratch / "item"
    wt_precious.write_text("keep-wt", encoding="utf-8")

    old = time.time() - 30 * 86400
    for p in (precious, scratch, wt_precious, wt_scratch):
        os.utime(p, (old, old))

    settings = MachineSettings(
        repos=[str(repo_a), str(repo_b)],
        caches=[],
        t3_settings="",
        aged=[
            AgedFolder(path=str(scratch), max_age_days=0),
            AgedFolder(path=str(wt_scratch), max_age_days=0),
        ],
    )
    monkeypatch.setattr(
        reclaim, "load_machine_settings", lambda: (settings, tmp_path / "disk.toml", True)
    )
    monkeypatch.setenv("BOTCORE_DISK_STATE", str(tmp_path / "state"))

    res = await reclaim.disk_reclaim(tier=0, apply=True, repo=str(repo_a))
    assert res.success
    assert precious.exists(), "aged rule inside another registered repo was deleted"
    assert wt_precious.exists(), "aged rule inside another repo's linked worktree was deleted"


async def test_disk_reclaim_repo_flag_must_not_prune_pnpm_store_shared_with_other_repo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fault 1: a shared pnpm store with clone-or-copy in repo_b must not be pruned via repo_a."""
    from botcore.commands.disk.settings import MachineSettings

    repo_a = tmp_path / "repo_a"
    repo_b = tmp_path / "repo_b"
    _init_git_repo(repo_a)
    _init_git_repo(repo_b)

    store = tmp_path / "shared-store"
    store_file = store / "files" / "package.json"
    store_file.parent.mkdir(parents=True)
    store_file.write_text('{"name": "pkg"}\n', encoding="utf-8")

    # repo_a hard-links into the shared store; repo_b copies from it (single link).
    pkg_a = repo_a / "node_modules" / ".pnpm" / "pkg@1.0.0" / "node_modules" / "pkg"
    pkg_a.mkdir(parents=True)
    os.link(store_file, pkg_a / "package.json")
    (repo_a / "node_modules" / ".modules.yaml").write_text(f"storeDir: {store}\n", encoding="utf-8")

    pkg_b = repo_b / "node_modules" / ".pnpm" / "pkg@1.0.0" / "node_modules" / "pkg"
    pkg_b.mkdir(parents=True)
    (pkg_b / "package.json").write_text('{"name": "pkg"}\n', encoding="utf-8")
    (repo_b / "node_modules" / ".modules.yaml").write_text(f"storeDir: {store}\n", encoding="utf-8")

    settings = MachineSettings(repos=[str(repo_a), str(repo_b)], caches=["pnpm"], t3_settings="")
    monkeypatch.setattr(
        reclaim, "load_machine_settings", lambda: (settings, tmp_path / "disk.toml", True)
    )
    monkeypatch.setenv("BOTCORE_DISK_STATE", str(tmp_path / "state"))

    res = await reclaim.disk_reclaim(tier=0, apply=False, repo=str(repo_a))
    assert res.success
    pnpm_actions = [
        a for a in res.data["actions"] if a["kind"] == "cache" and a["target"] == "pnpm"
    ]
    assert pnpm_actions == [], f"shared pnpm store was planned for prune: {pnpm_actions}"


async def test_disk_report_repo_flag_must_not_list_other_registered_repo_worktrees_as_orphans(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fault 1: disk_report(repo=repo_a) must not report repo_b's worktrees as orphans."""
    from botcore.commands.disk import report
    from botcore.commands.disk.settings import MachineSettings

    repo_a = tmp_path / "repo_a"
    repo_b = tmp_path / "repo_b"
    _init_git_repo(repo_a)
    _init_git_repo(repo_b)

    wt_root = tmp_path / "worktrees"
    wt_b = wt_root / "repo_b" / "feat"
    wt_b.parent.mkdir(parents=True)
    subprocess.run(
        ["git", "worktree", "add", "-q", "-b", "feat", str(wt_b)], cwd=repo_b, check=True
    )

    settings = MachineSettings(
        repos=[str(repo_a), str(repo_b)],
        worktree_roots=[str(wt_root)],
        caches=[],
        t3_settings="",
    )
    monkeypatch.setattr(
        report, "load_machine_settings", lambda: (settings, tmp_path / "disk.toml", True)
    )

    res = await report.disk_report(repo=str(repo_a))
    assert res.success
    assert res.data["orphans"] == [], f"repo_b worktree reported as orphan: {res.data['orphans']}"


async def test_disk_reclaim_plans_both_hardlinked_pnpm_stores(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fault 3: Run.add must not deduplicate distinct pnpm stores onto one 'cache:pnpm' key."""
    from botcore.commands.disk.settings import MachineSettings

    repo_a = tmp_path / "repo_a"
    repo_b = tmp_path / "repo_b"
    _init_git_repo(repo_a)
    _init_git_repo(repo_b)

    for repo_path, store_name in ((repo_a, "store1"), (repo_b, "store2")):
        store = tmp_path / store_name
        store_file = store / "files" / "package.json"
        store_file.parent.mkdir(parents=True)
        store_file.write_text('{"name": "pkg"}\n', encoding="utf-8")

        nm = repo_path / "node_modules"
        pkg = nm / ".pnpm" / "pkg@1.0.0" / "node_modules" / "pkg"
        pkg.mkdir(parents=True)
        os.link(store_file, pkg / "package.json")
        (nm / ".modules.yaml").write_text(f"storeDir: {store}\n", encoding="utf-8")

    settings = MachineSettings(repos=[str(repo_a), str(repo_b)], caches=["pnpm"], t3_settings="")
    monkeypatch.setattr(
        reclaim, "load_machine_settings", lambda: (settings, tmp_path / "disk.toml", True)
    )
    monkeypatch.setenv("BOTCORE_DISK_STATE", str(tmp_path / "state"))

    res = await reclaim.disk_reclaim(tier=0, apply=False)
    assert res.success
    pnpm_actions = [
        a for a in res.data["actions"] if a["kind"] == "cache" and a["target"] == "pnpm"
    ]
    assert len(pnpm_actions) == 2, f"expected 2 pnpm stores planned, got {pnpm_actions}"


async def test_disk_reclaim_no_registered_repos_still_cleans_aged_under_cwd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When settings.repos is empty, a non-git cwd fallback must not block aged folders."""
    from botcore.commands.disk.settings import AgedFolder, MachineSettings

    aged_dir = tmp_path / "cache-dir"
    aged_dir.mkdir()
    old_file = aged_dir / "old.txt"
    old_file.write_text("old", encoding="utf-8")
    old = time.time() - 10 * 86400
    os.utime(old_file, (old, old))
    os.utime(aged_dir, (old, old))

    settings = MachineSettings(
        repos=[],
        caches=[],
        t3_settings="",
        aged=[AgedFolder(path=str(aged_dir), max_age_days=0)],
    )
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(
        reclaim, "load_machine_settings", lambda: (settings, tmp_path / "disk.toml", True)
    )
    monkeypatch.setenv("BOTCORE_DISK_STATE", str(tmp_path / "state"))

    res = await reclaim.disk_reclaim(tier=0, apply=False)
    assert res.success
    aged_actions = [a for a in res.data["actions"] if a["kind"] == "aged"]
    assert len(aged_actions) == 1, (
        f"expected aged folder under non-git cwd to be planned: {res.data}"
    )


async def test_disk_reclaim_repo_flag_warns_and_skips_aged_when_other_repo_cannot_be_listed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If another registered repo cannot be listed, --repo warns and skips aged/pnpm actions."""
    from botcore.commands.disk import report
    from botcore.commands.disk.settings import AgedFolder, MachineSettings

    repo_a = tmp_path / "repo_a"
    _init_git_repo(repo_a)
    broken_repo_b = tmp_path / "broken_repo_b"
    broken_repo_b.mkdir()  # registered, but not a readable git repo

    # Give repo_a a hard-linked pnpm store so pnpm pruning would run unless blocked.
    store = tmp_path / "store"
    store_file = store / "files" / "package.json"
    store_file.parent.mkdir(parents=True)
    store_file.write_text('{"name": "pkg"}\n', encoding="utf-8")
    pkg_a = repo_a / "node_modules" / ".pnpm" / "pkg@1.0.0" / "node_modules" / "pkg"
    pkg_a.mkdir(parents=True)
    os.link(store_file, pkg_a / "package.json")
    (repo_a / "node_modules" / ".modules.yaml").write_text(f"storeDir: {store}\n", encoding="utf-8")

    aged_dir = tmp_path / "linked-wt-b-scratch"
    aged_dir.mkdir()
    old_file = aged_dir / "item"
    old_file.write_text("keep", encoding="utf-8")
    old = time.time() - 10 * 86400
    os.utime(old_file, (old, old))
    os.utime(aged_dir, (old, old))

    settings = MachineSettings(
        repos=[str(repo_a), str(broken_repo_b)],
        caches=["pnpm"],
        t3_settings="",
        aged=[AgedFolder(path=str(aged_dir), max_age_days=0)],
    )
    monkeypatch.setattr(
        report, "load_machine_settings", lambda: (settings, tmp_path / "disk.toml", True)
    )
    monkeypatch.setattr(
        reclaim, "load_machine_settings", lambda: (settings, tmp_path / "disk.toml", True)
    )
    monkeypatch.setenv("BOTCORE_DISK_STATE", str(tmp_path / "state"))

    rep = await report.disk_report(repo=str(repo_a))
    assert rep.success
    assert any(str(broken_repo_b) in w for w in rep.data["warnings"]), rep.data["warnings"]
    assert rep.data["aged"][0]["refused"] is not None
    assert rep.data["caches"][0]["action"] is None
    assert str(broken_repo_b) in (rep.data["caches"][0].get("note") or "")

    plan = await reclaim.disk_reclaim(tier=0, apply=False, repo=str(repo_a))
    assert plan.success
    assert any(str(broken_repo_b) in w for w in plan.data["warnings"]), plan.data["warnings"]
    aged_actions = [a for a in plan.data["actions"] if a["kind"] == "aged"]
    pnpm_actions = [
        a for a in plan.data["actions"] if a["kind"] == "cache" and a["target"] == "pnpm"
    ]
    assert aged_actions == [], (
        f"aged action planned despite unlisted registered repo: {aged_actions}"
    )
    assert pnpm_actions == [], (
        f"pnpm prune planned despite unlisted registered repo: {pnpm_actions}"
    )
