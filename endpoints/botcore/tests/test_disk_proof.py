"""A worktree the test-effectiveness proof made: reported as the proof's, removed by the proof
itself or once its run was cut off, and never confused with another worktree on a commit no
branch holds."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from botcore.commands.disk import proof, reclaim, report
from botcore.commands.disk.git import GitError
from botcore.commands.disk.scan import Processes
from tests.disk_repo import clone_repo_template, session_repo_template
from tests.test_disk_report import age_worktree, git

DISK_TOML = """\
[disk]
regenerable = ["dist", "node_modules"]
"""


def gone_pid() -> int:
    """The pid of a process that has ended."""
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait()
    return child.pid


def started_of(pid: int) -> float:
    started = proof.start_time(pid)
    assert started is not None
    return started


def own_reason() -> str:
    return proof.proof_reason(os.getpid(), started_of(os.getpid()))


def cut_reason() -> str:
    return proof.proof_reason(gone_pid(), started_of(os.getpid()))


def snapshot(main: Path, text: str) -> str:
    """A commit no branch, remote or tag holds, as the proof's reviewed state is."""
    tree = git(main, "rev-parse", "HEAD^{tree}").strip()
    return git(main, "commit-tree", tree, "-p", "HEAD", "-m", text).strip()


def add_proof(main: Path, path: Path, reason: str) -> Path:
    """Check a snapshot out as the proof does, marked in the same command, then use it."""
    commit = snapshot(main, f"reviewed state for {path.name}")
    git(main, "worktree", "add", "-q", "--detach", "--lock", "--reason", reason, str(path), commit)
    (path / "added.test.ts").write_text("the check added", encoding="utf-8")  # untracked
    (path / "tracked.txt").write_text("edited", encoding="utf-8")  # a tracked file changed
    (path / "node_modules" / "pkg").mkdir(parents=True)
    (path / "node_modules" / "pkg" / "index.js").write_text("x", encoding="utf-8")
    (path / "dist").mkdir()
    (path / "dist" / "out.js").write_text("built", encoding="utf-8")
    return path


def quiet() -> proof.Listing:
    """No other process on the machine; this test is the caller."""
    return proof.Listing(Processes(method="test"), {os.getpid()})


_PROOF_TEMPLATE = pytest.StashKey[Path]()


def _build_proof_template(root: Path) -> None:
    main = root / "main"
    main.mkdir()
    git(main, "init", "-q", "-b", "main")
    (main / "botcore.toml").write_text(DISK_TOML, encoding="utf-8")
    (main / ".gitignore").write_text("dist/\nnode_modules/\n", encoding="utf-8")
    (main / "tracked.txt").write_text("as committed", encoding="utf-8")
    git(main, "add", "botcore.toml", ".gitignore", "tracked.txt")
    git(main, "commit", "-q", "-m", "init")
    git(main, "branch", "origin-main")  # a landing ref that exists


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
        _PROOF_TEMPLATE,
        "disk-proof-repo",
        _build_proof_template,
    )
    clone_repo_template(template, tmp_path)
    main = tmp_path / "main"
    proofs = tmp_path / "proofs"
    proofs.mkdir()
    settings = tmp_path / "disk.toml"
    settings.write_text(f"repos = [{json.dumps(str(main))}]\ncaches = []\n", encoding="utf-8")
    monkeypatch.setenv("BOTCORE_DISK_SETTINGS", str(settings))
    monkeypatch.setenv("BOTCORE_DISK_STATE", str(tmp_path / "state"))
    monkeypatch.setenv("BOTCORE_DISK_T3_SETTINGS", "")
    idle = lambda: Processes(method="test")  # noqa: E731
    monkeypatch.setattr(report, "running_processes", idle)
    monkeypatch.setattr(reclaim, "running_processes", idle)
    monkeypatch.setattr(proof, "listing", quiet)
    return {"main": main, "proofs": proofs, "tmp": tmp_path}


def rows(data: dict) -> dict[str, dict]:
    return {Path(w["path"]).name: w for r in data["repos"] for w in r["worktrees"]}


def ok(coro) -> dict:
    result = asyncio.run(coro)
    assert result.success, result.error
    return result.data


def failed(coro) -> tuple[str, str]:
    result = asyncio.run(coro)
    assert not result.success
    assert result.error.suggestion
    return result.error.code, result.error.message


def listed(main: Path) -> str:
    return git(main, "worktree", "list", "--porcelain")


def lock_of(path: Path) -> str:
    admin = Path(git(path, "rev-parse", "--absolute-git-dir").strip())
    return (admin / "locked").read_text(encoding="utf-8").rstrip("\n")


# ── The mark ────────────────────────────────────────────────────────────────


def test_the_mark_is_read_from_the_lock_reason_only() -> None:
    mark = proof.read_mark("botcore-proof pid=42 started=1764300000 run=abc")
    assert mark == proof.ProofMark(42, 1764300000)
    assert proof.read_mark(proof.proof_reason(7, 12.4)) == proof.ProofMark(7, 12)
    for other in (
        None,
        "",
        "botcore-keep until=2026-12-01: parked",
        "botcore-proof",
        "botcore-proof pid=x started=1",
        "botcore-proof pid=0 started=1",
        "botcore-proof started=1",
        "botcore-proofs pid=1 started=1",
        "botcore-proof pid=1 started=1 some words",
        "botcore-proof pid=1 pid=2 started=1",
        "botcore-proof pid=1 started=1 run=a run=b",
        "botcore-proof pid=1 started=inf",
        "botcore-proof pid=1 started=nan",
        "botcore-proof pid=1 started=1e9",
        "botcore-proof pid=1 started=-5",
        "botcore-proof pid=99999999999 started=1",
        "botcore-proof pid=1 started=999999999999",
    ):
        assert proof.read_mark(other) is None, other


def test_a_pid_given_to_a_later_process_is_not_the_proof() -> None:
    started = round(started_of(os.getpid()))
    assert proof.running(proof.ProofMark(os.getpid(), started))
    # the proof's own reading is later than the system's: still the same process
    assert proof.running(proof.ProofMark(os.getpid(), started + 3600))
    # a process that started an hour after the mark's is another one given the pid
    assert not proof.running(proof.ProofMark(os.getpid(), started - 3600))
    assert not proof.running(proof.ProofMark(gone_pid(), started))


def test_this_call_and_what_started_it_are_ours() -> None:
    table = {10: (1, "init"), 20: (10, "node findings.mjs prove"), 30: (20, "botcore x /p")}
    real = os.getpid
    try:
        os.getpid = lambda: 30  # type: ignore[assignment]
        assert proof._ours(table) == {30, 20, 10}  # 1 is not listed, so not followed
    finally:
        os.getpid = real  # type: ignore[assignment]
    seen = proof.listing()
    assert seen.processes.ok and os.getpid() in seen.ours


PROBE = (
    "import json, pathlib, sys\n"
    "from botcore.commands.disk import proof, scan\n"
    "seen = proof.listing()\n"
    "print(json.dumps([scan.busy_reason(pathlib.Path(sys.argv[1]), seen.processes),"
    " sorted(seen.ours)]))\n"
)
# A parent naming the path starts the call, which names it too: as the proof starts
# `uv run ... botcore disk-remove-proof <path>`
PARENT = (
    "import os, subprocess, sys\n"
    "probe = [sys.executable, '-c', sys.argv[1], sys.argv[2]]\n"
    "print(os.getpid(), flush=True)\n"
    "sys.exit(subprocess.run(probe).returncode)\n"
)


def as_called(target: Path) -> tuple[int, str | None, list[int]]:
    done = subprocess.run(
        [sys.executable, "-c", PARENT, PROBE, str(target)],
        capture_output=True,
        text=True,
        check=True,
    )
    parent, answer = done.stdout.splitlines()
    busy, ours = json.loads(answer)
    return int(parent), busy, ours


def test_the_caller_and_its_starters_are_set_apart_from_other_processes(tmp_path: Path) -> None:
    target = tmp_path / "proof-worktree"
    parent, busy, ours = as_called(target)
    assert busy is None and parent in ours and os.getpid() in ours
    sibling = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", str(target)])
    try:
        _parent, busy, ours = as_called(target)
        assert busy == "a running process names it on its command line"
        assert sibling.pid not in ours
    finally:
        sibling.kill()
        sibling.wait()


@pytest.mark.skipif(sys.platform != "win32", reason="Win32_Process listing is Windows' own")
@pytest.mark.parametrize("brk", [chr(0x0A), chr(0x2028), chr(0x85), chr(0x0C)])
def test_a_command_line_with_a_line_break_does_not_spoil_the_listing(brk: str) -> None:
    """One process whose command line holds a line break (python -c with a script of
    several lines) made every Windows listing unreadable, so every proof looked busy. A
    break that only Python reads as one must not part a process's line, nor add one."""
    # After the break, what would read as a line of its own: a pid no process can have.
    spoof = 4294967295
    script = f"x = '''{brk}{spoof}\t{os.getpid()}\tspoofed'''\nimport time\ntime.sleep(30)"
    sleeper = subprocess.Popen([sys.executable, "-c", script])
    try:
        found = proof._windows_table()
        assert found is not None
        table, _cwds = found
        assert "time.sleep(30)" in table[sleeper.pid][1] and spoof not in table
        seen = proof.listing()
        assert seen.processes.ok and os.getpid() in seen.ours
    finally:
        sleeper.kill()
        sleeper.wait()


@pytest.mark.parametrize(
    "out",
    [
        "5\t1\ta\n5\t1\tb\n",  # a pid twice: some line is not one process's own
        "²\t1\tx\n",  # a digit int() refuses
        "5\t١\tx\n",  # a non-ASCII parent pid
    ],
)
def test_a_windows_listing_that_cannot_be_trusted_is_unreadable(
    monkeypatch: pytest.MonkeyPatch, out: str
) -> None:
    monkeypatch.setattr(proof, "_output", lambda *args, **kwargs: out)
    assert proof._windows_table() is None


def test_a_listing_that_cannot_be_read_whole_is_busy(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("_darwin_table", "_linux_table", "_windows_table"):
        monkeypatch.setattr(proof, name, lambda: None)
    seen = proof.listing()
    assert not seen.processes.ok and not seen.ours
    for name in ("_darwin_table", "_linux_table", "_windows_table"):
        monkeypatch.setattr(proof, name, lambda: ({1: (0, "init")}, {}))  # this process absent
    assert not proof.listing().processes.ok


# ── Reporting ───────────────────────────────────────────────────────────────


def test_a_running_proofs_worktree_is_the_proofs_and_never_tier_2(repo: dict[str, Path]) -> None:
    path = add_proof(repo["main"], repo["proofs"] / "running", own_reason())
    age_worktree(repo["main"], path)
    row = rows(ok(report.disk_report()))["running"]
    assert row["managed_by"] == "proof" and row["tier"] != 2
    assert row["proof"]["pid"] == os.getpid() and row["proof"]["running"] is True
    preview = ok(reclaim.disk_reclaim(tier=2, include_restorable=True))
    assert all(Path(a["target"]).name != "running" for a in preview["actions"])


# ── Removing ────────────────────────────────────────────────────────────────


def test_the_proof_removes_its_own_worktree(repo: dict[str, Path]) -> None:
    path = add_proof(repo["main"], repo["proofs"] / "mine", own_reason())
    head = git(path, "rev-parse", "HEAD").strip()
    data = ok(proof.disk_remove_proof(str(path)))
    assert [Path(r["path"]).name for r in data["removed"]] == ["mine"]
    assert data["removed"][0]["freed_bytes"] > 0
    assert not path.exists() and path.as_posix() not in listed(repo["main"])
    assert "refs/botcore/removed" not in git(repo["main"], "for-each-ref")
    assert git(repo["main"], "cat-file", "-t", head).strip() == "commit"  # git's, not deleted


def test_a_relative_path_is_read_from_the_working_directory(
    repo: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    path = add_proof(repo["main"], repo["proofs"] / "rel", own_reason())
    monkeypatch.chdir(repo["proofs"])
    data = ok(proof.disk_remove_proof("rel"))
    assert [Path(r["path"]).name for r in data["removed"]] == ["rel"]
    assert not path.exists() and path.as_posix() not in listed(repo["main"])


def test_another_caller_cannot_remove_a_running_proof(repo: dict[str, Path]) -> None:
    sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        reason = proof.proof_reason(sleeper.pid, started_of(sleeper.pid))
        path = add_proof(repo["main"], repo["proofs"] / "theirs", reason)
        assert failed(proof.disk_remove_proof(str(path)))[0] == "DISK_PROOF_RUNNING"
        swept = ok(proof.disk_remove_proof(repo=str(repo["main"])))
        assert swept["removed"] == [] and "still running" in swept["kept"][0]["why"]
        assert path.exists() and (path / "added.test.ts").exists()
        assert lock_of(path) == reason
    finally:
        sleeper.kill()
        sleeper.wait()


def test_a_cut_off_proof_is_found_and_removed_by_reclaim(repo: dict[str, Path]) -> None:
    path = add_proof(repo["main"], repo["proofs"] / "cut", cut_reason())
    row = rows(ok(report.disk_report()))["cut"]
    assert row["managed_by"] == "proof" and row["proof"]["running"] is False
    assert any("cut off" in r for r in row["reasons"])
    preview = ok(reclaim.disk_reclaim(tier=0))
    planned = [a for a in preview["actions"] if a["kind"] == "proof"]
    assert [Path(a["target"]).name for a in planned] == ["cut"]
    assert planned[0]["outcome"] == "planned" and path.exists()
    data = ok(reclaim.disk_reclaim(tier=0, apply=True))
    done = [a for a in data["actions"] if a["kind"] == "proof"]
    assert done[0]["outcome"] == "done", done
    assert not path.exists() and path.as_posix() not in listed(repo["main"])


def test_a_cut_off_proof_is_found_and_removed_by_the_sweep(repo: dict[str, Path]) -> None:
    cut = add_proof(repo["main"], repo["proofs"] / "cut", cut_reason())
    sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        live = add_proof(
            repo["main"],
            repo["proofs"] / "live",
            proof.proof_reason(sleeper.pid, started_of(sleeper.pid)),
        )
        data = ok(proof.disk_remove_proof(repo=str(repo["main"])))
    finally:
        sleeper.kill()
        sleeper.wait()
    assert [Path(r["path"]).name for r in data["removed"]] == ["cut"]
    assert [Path(r["path"]).name for r in data["kept"]] == ["live"]
    assert not cut.exists() and live.exists()


def test_the_sweep_never_takes_a_running_proof_not_even_the_callers(
    repo: dict[str, Path],
) -> None:
    path = add_proof(repo["main"], repo["proofs"] / "own", own_reason())
    swept = ok(proof.disk_remove_proof(repo=str(repo["main"])))
    assert swept["removed"] == [] and "still running" in swept["kept"][0]["why"]
    assert path.exists() and lock_of(path) == own_reason()


def test_an_unmarked_worktree_on_a_commit_no_branch_holds_is_kept(repo: dict[str, Path]) -> None:
    main = repo["main"]
    plain = repo["proofs"] / "plain"
    git(main, "worktree", "add", "-q", "--detach", str(plain), snapshot(main, "someone's work"))
    other = repo["proofs"] / "other"
    git(main, "worktree", "add", "-q", "--detach", str(other), snapshot(main, "more work"))
    git(main, "worktree", "lock", "--reason", "botcore-proof is what I call it", str(other))
    for path in (plain, other):
        age_worktree(main, path)
    assert failed(proof.disk_remove_proof(str(plain)))[0] == "DISK_NOT_A_PROOF"
    assert failed(proof.disk_remove_proof(str(other)))[0] == "DISK_NOT_A_PROOF"
    assert ok(proof.disk_remove_proof(repo=str(main))) == {"removed": [], "kept": []}
    by = rows(ok(report.disk_report()))
    assert by["plain"]["managed_by"] is None and "proof" not in by["plain"]
    assert "on no branch" in " ".join(by["plain"]["finished"]["unique"])
    data = ok(reclaim.disk_reclaim(tier=2, apply=True, include_restorable=True))
    assert not [a for a in data["actions"] if a["kind"] in ("proof", "remove")]
    assert plain.exists() and other.exists()


def test_a_process_working_in_it_stops_the_removal(
    repo: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    reason = own_reason()
    path = add_proof(repo["main"], repo["proofs"] / "busy", reason)
    busy = proof.Listing(Processes(cwds=[str(path / "dist")]), {os.getpid()})
    monkeypatch.setattr(proof, "listing", lambda: busy)
    code, message = failed(proof.disk_remove_proof(str(path)))
    assert code == "DISK_PROOF_NOT_REMOVED" and "busy" in message
    assert (path / "added.test.ts").exists() and lock_of(path) == reason


def test_a_nested_checkout_is_left_and_the_worktree_stays_marked(repo: dict[str, Path]) -> None:
    reason = own_reason()
    path = add_proof(repo["main"], repo["proofs"] / "nested", reason)
    inner = path / "vendor" / "lib"
    inner.mkdir(parents=True)
    git(inner, "init", "-q")
    assert failed(proof.disk_remove_proof(str(path)))[0] == "DISK_PROOF_NOT_REMOVED"
    assert (inner / ".git").exists() and not (path / "added.test.ts").exists()
    assert lock_of(path) == reason


def test_nothing_on_another_volume_is_entered(repo: dict[str, Path]) -> None:
    path = add_proof(repo["main"], repo["proofs"] / "mounted", own_reason())
    out = proof.Outcome(str(path))
    proof._empty(out, path, device=-1)  # as if every folder in it were a mount
    assert out.left and all("another volume is mounted here" in line for line in out.left)
    assert (path / "dist" / "out.js").exists() and (path / "added.test.ts").exists()


def test_something_added_while_it_is_emptied_keeps_it(
    repo: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    reason = own_reason()
    path = add_proof(repo["main"], repo["proofs"] / "late", reason)
    real = proof._empty

    def empty_then_add(out, folder, device):
        real(out, folder, device)
        (folder / "late").mkdir()
        git(folder / "late", "init", "-q")  # a checkout made meanwhile

    monkeypatch.setattr(proof, "_empty", empty_then_add)
    code, message = failed(proof.disk_remove_proof(str(path)))
    assert code == "DISK_PROOF_NOT_REMOVED" and "something new" in message
    assert (path / "late" / ".git").exists() and lock_of(path) == reason


def test_git_failing_at_the_end_leaves_it_marked(
    repo: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    reason = own_reason()
    path = add_proof(repo["main"], repo["proofs"] / "stuck", reason)
    real = proof.git_out

    def refuse_remove(cwd, *args, **kwargs):
        if args[:2] == ("worktree", "remove"):
            raise GitError("git worktree remove: cut off")
        return real(cwd, *args, **kwargs)

    monkeypatch.setattr(proof, "git_out", refuse_remove)
    assert failed(proof.disk_remove_proof(str(path)))[0] == "DISK_PROOF_NOT_REMOVED"
    assert lock_of(path) == reason and path.as_posix() in listed(repo["main"])
    assert [m for e, m in proof.proof_worktrees(repo["main"]) if e.path.name == "stuck"]
    monkeypatch.setattr(proof, "git_out", real)
    assert ok(proof.disk_remove_proof(str(path)))["removed"]  # the next call finishes it


def test_git_dropping_its_record_but_not_the_folder_is_said(
    repo: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    path = add_proof(repo["main"], repo["proofs"] / "half", own_reason())
    real = proof.git_out

    def remove_then_fail(cwd, *args, **kwargs):
        if args[:2] == ("worktree", "remove"):
            real(cwd, *args, **kwargs)
            raise GitError("git worktree remove: failed to delete the folder")
        return real(cwd, *args, **kwargs)

    monkeypatch.setattr(proof, "git_out", remove_then_fail)
    code, message = failed(proof.disk_remove_proof(str(path)))
    assert code == "DISK_PROOF_NOT_REMOVED" and "removed its record but not the folder" in message


def test_a_mark_changed_since_planning_stops_reclaim(
    repo: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    path = add_proof(repo["main"], repo["proofs"] / "cut", cut_reason())
    original = reclaim.plan_proofs

    def plan_then_change(data):
        planned = original(data)
        admin = Path(git(path, "rev-parse", "--absolute-git-dir").strip())
        (admin / "locked").write_text(own_reason(), encoding="utf-8")  # a new run took it
        return planned

    monkeypatch.setattr(reclaim, "plan_proofs", plan_then_change)
    data = ok(reclaim.disk_reclaim(tier=0, apply=True))
    action = next(a for a in data["actions"] if a["kind"] == "proof")
    assert action["outcome"] == "skipped" and "mark changed" in action["detail"]
    assert (path / "added.test.ts").exists()


def test_a_missing_folder_is_forgotten_only_on_a_request_naming_it(repo: dict[str, Path]) -> None:
    path = add_proof(repo["main"], repo["proofs"] / "moved", cut_reason())
    away = repo["tmp"] / "moved-away"
    os.rename(path, away)  # as if something deleted it, or its drive were unplugged
    swept = ok(proof.disk_remove_proof(repo=str(repo["main"])))
    assert swept["removed"] == [] and "missing" in swept["kept"][0]["why"]
    data = ok(reclaim.disk_reclaim(tier=0, apply=True))
    assert not [a for a in data["actions"] if a["kind"] == "proof"]
    assert failed(proof.disk_remove_proof(str(path)))[0] == "DISK_NOT_A_WORKTREE"
    assert ok(proof.disk_remove_proof(str(path), repo=str(repo["main"])))["removed"]
    assert path.as_posix() not in listed(repo["main"])
    assert (away / "added.test.ts").exists()  # nothing elsewhere touched


def test_a_missing_folder_on_a_volume_that_is_not_verified_is_kept(
    repo: dict[str, Path],
) -> None:
    path = add_proof(repo["main"], repo["proofs"] / "unplugged", cut_reason())
    os.rename(path, repo["tmp"] / "unplugged-away")
    settings = repo["tmp"] / "disk.toml"
    settings.write_text(
        settings.read_text(encoding="utf-8")
        + f'\n[[volume]]\nmount = {json.dumps(str(repo["proofs"]))}\nid = "not-this-one"\n',
        encoding="utf-8",
    )
    code, message = failed(proof.disk_remove_proof(str(path), repo=str(repo["main"])))
    assert code == "DISK_PROOF_NOT_REMOVED" and "not the verified volume" in message
    assert path.as_posix() in listed(repo["main"])
