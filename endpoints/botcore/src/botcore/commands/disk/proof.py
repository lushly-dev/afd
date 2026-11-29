"""A worktree the test-effectiveness proof made, and `disk-remove-proof`, which removes it.

The proof (`findings.mjs prove` in lushly-dev/afd) checks the reviewed state out in a temporary
worktree on a commit no branch holds, which tier 2 treats as work to keep. It marks the worktree
as its own in the command that creates it, with git's own lock:

    git worktree add --detach --lock \\
        --reason "botcore-proof pid=<pid> started=<seconds>" <path> <commit>

`pid` is the process that runs the proof and lives until it ends, and `started` that process's
start in whole seconds since the epoch (in Node, `Math.round(Date.now() / 1000 -
process.uptime())`). Both are plain decimal integers. Other `key=value` words may follow, a
key of lower-case letters and underscores and a value without spaces; a key given twice, or
any other word, means the lock is not a proof's. Since the lock is taken as
the worktree is created there is no moment at which it stands unmarked, and while it is held git
and every other disk-* action leave the worktree alone. A worktree without this mark, on any
commit, is never removed by anything here.

The proof's run holds the worktree while its process runs. A process with that pid that started
more than START_TOLERANCE (five minutes) after `started` is a later process given the same pid,
so the run is gone; one whose start cannot be read, or any doubt about whether the pid runs,
counts as running. A marked worktree is removed:

- on request by the proof itself: the mark's process is the caller or one of the processes that
  started it (`uv run ... botcore disk-remove-proof <path>`, started by the proof);
- by anyone once the run is gone, a run that was cut off: `disk-remove-proof` with a path, or
  without one for every such worktree of a repository (never one whose run is still going, the
  caller's own included), and every applied `disk-reclaim` (including the
  one the hourly job applies once a day or when space is low) as a `proof` action.

Nothing in it is kept: the proof keeps the reviewed state itself, so its commit is not pinned
and the removal is not recorded for `disk-restore`. One removal at a time per machine (a lock
in the state folder). Immediately before deleting it reads again: the watched volumes, the
worktree git lists at that path (git's absolute path is used from then on) and its unchanged
lock reason, that the run is gone or is the caller, that the folder is a real folder and the
checkout git records, and that no process works in it and none but the caller and the processes
that started it names it on its command line (a listing that cannot be read whole counts as
busy). Then everything in the folder but its
`.git` file goes through `remove_inside`, each entry only when it is on the folder's own volume
(no link followed, no other volume crossed, a nested checkout left whole). If the folder then
holds only `.git`, is the same folder and still carries the same mark, `git worktree remove
--force --force` removes it, lock and all, in one command: the mark lasts until git's record is
gone. Anything left keeps the mark, so a later call finds the worktree and tries again.

A worktree whose folder is missing is removed from git's records only on a request naming it,
and only when its parent folder is there, the folder is certainly absent and the watched
volumes are verified: an unplugged drive can look the same.
"""

from __future__ import annotations

import contextlib
import math
import os
import re
import stat
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from afd import CommandResult, error, success

from botcore.commands.disk.git import (
    GitError,
    Worktree,
    git_out,
    list_worktrees,
    path_key,
    verify_checkout,
)
from botcore.commands.disk.lock import waited_lock
from botcore.commands.disk.remove import remove_inside
from botcore.commands.disk.scan import Processes, busy_reason, volume_state
from botcore.commands.disk.settings import (
    SettingsError,
    expand,
    load_machine_settings,
    state_path,
)
from botcore.commands.disk.steps import command, doing, run_blocking

PROOF_MARK = "botcore-proof"
# A later process given the proof's pid started after the proof ended. The proof's reading of
# its own start is a little after the system's, and Linux derives a start from its boot time,
# which a step of the wall clock moves. Too wide a margin only leaves a worktree until the
# process given the pid ends; too narrow a one would remove a running proof's worktree.
START_TOLERANCE = 300.0
MAX_PID = 2**31 - 1
MAX_STARTED = 10**11  # seconds: past the year 5000, so a bad value is refused, never compared
LOCK_FILE = "proof-remove.lock"
LOCK_WAIT = 120.0
_WORD = re.compile(r"^([a-z_]+)=(\S+)$")
_NUMBER = re.compile(r"^[0-9]{1,12}$")


@dataclass(frozen=True)
class ProofMark:
    """What a proof's lock reason says: the process running the proof."""

    pid: int
    started: int


def proof_reason(pid: int, started: float) -> str:
    """The lock reason the proof writes (for tests, and for any Python caller)."""
    return f"{PROOF_MARK} pid={pid} started={math.floor(started + 0.5)}"


def read_mark(lock_reason: str | None) -> ProofMark | None:
    """The proof's mark in a worktree's lock reason, or None for any other lock or none."""
    if not lock_reason:
        return None
    words = lock_reason.strip().split()
    if not words or words[0] != PROOF_MARK:
        return None
    values: dict[str, str] = {}
    for word in words[1:]:
        found = _WORD.match(word)
        if found is None or found.group(1) in values:
            return None
        values[found.group(1)] = found.group(2)
    pid, started = values.get("pid", ""), values.get("started", "")
    if not (_NUMBER.match(pid) and _NUMBER.match(started)):
        return None
    mark = ProofMark(int(pid), int(started))
    if not (0 < mark.pid <= MAX_PID and mark.started <= MAX_STARTED):
        return None
    return mark


# ── Whether the proof's process is still running ────────────────────────────


def _kernel32() -> Any:
    if sys.platform != "win32":
        raise OSError("kernel32 is only on Windows")
    import ctypes

    return ctypes.WinDLL("kernel32", use_last_error=True)


def _output(
    args: list[str], env: dict[str, str] | None = None, ok: tuple[int, ...] = (0,)
) -> str | None:
    """A command's output, or None when it could not run or exited with another code."""
    try:
        with command(f"running {args[0]}", allow=30):
            done = subprocess.run(
                args,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
                check=False,
                env=env,
            )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return done.stdout if done.returncode in ok else None


def _exists(pid: int) -> bool:
    """Whether a process with this pid runs (a zombie does not). Any doubt counts as yes."""
    if sys.platform == "win32":
        import ctypes

        kernel32 = _kernel32()
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return bool(ctypes.get_last_error() != 87)  # only "no such process" says gone
        try:
            code = ctypes.c_ulong()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return True
            return bool(code.value == 259)  # STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except (PermissionError, OverflowError):
        return True
    return not _zombie(pid)


def _zombie(pid: int) -> bool:
    if sys.platform.startswith("linux"):
        try:
            return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] == "Z"
        except FileNotFoundError:
            return True  # gone between the two reads
        except (OSError, IndexError):
            return False
    out = _output(["ps", "-o", "stat=", "-p", str(pid)])
    return out is not None and out.strip().startswith("Z")


def start_time(pid: int) -> float | None:
    """When the process started, in seconds since the epoch, or None when it cannot be read."""
    with contextlib.suppress(OSError, ValueError, IndexError, AttributeError, StopIteration):
        if sys.platform == "win32":
            return _windows_start_time(pid)
        if sys.platform.startswith("linux"):
            fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
            boot = next(
                float(line.split()[1])
                for line in Path("/proc/stat").read_text().splitlines()
                if line.startswith("btime")
            )
            return boot + int(fields[19]) / os.sysconf("SC_CLK_TCK")
        return _ps_start_time(pid)
    return None


def _ps_start_time(pid: int) -> float | None:
    import calendar
    import time

    env = {**os.environ, "TZ": "UTC", "LC_ALL": "C"}
    out = (_output(["ps", "-o", "lstart=", "-p", str(pid)], env) or "").strip()
    if not out:
        return None
    return float(calendar.timegm(time.strptime(" ".join(out.split()), "%a %b %d %H:%M:%S %Y")))


def _windows_start_time(pid: int) -> float | None:
    import ctypes

    kernel32 = _kernel32()
    handle = kernel32.OpenProcess(0x1000, False, pid)
    if not handle:
        return None
    try:
        times = [ctypes.c_ulonglong() for _ in range(4)]
        if not kernel32.GetProcessTimes(handle, *map(ctypes.byref, times)):
            return None
        return float(times[0].value / 1e7 - 11644473600)  # FILETIME to the epoch
    finally:
        kernel32.CloseHandle(handle)


def running(mark: ProofMark) -> bool:
    """Whether the proof's run still holds its worktree: the pid runs and is not a process that
    started after the proof did. A start that cannot be read counts as running."""
    if not _exists(mark.pid):
        return False
    actual = start_time(mark.pid)
    return actual is None or actual <= mark.started + START_TOLERANCE


# ── The processes on the machine, and which of them are this call ───────────


@dataclass
class Listing:
    """Running processes, the command lines of this call and those that started it left out
    (they name the worktree), and those processes' pids."""

    processes: Processes
    ours: set[int] = field(default_factory=set)


Table = tuple[dict[int, tuple[int, str]], dict[int, list[str]]]


def _darwin_table() -> Table | None:
    listed = _output(["ps", "-axww", "-o", "pid=,ppid=,command="])
    # lsof exits 1 when some processes cannot be inspected; its list is still whole for ours
    lsof = _output(["lsof", "-a", "-d", "cwd", "-Fpn", "-w"], ok=(0, 1))
    if not listed or not lsof:
        return None
    table: dict[int, tuple[int, str]] = {}
    for line in listed.splitlines():
        parts = line.split(None, 2)
        if len(parts) < 2 or not (parts[0].isdigit() and parts[1].isdigit()):
            return None
        table[int(parts[0])] = (int(parts[1]), parts[2] if len(parts) > 2 else "")
    cwds: dict[int, list[str]] = {}
    current = -1
    for line in lsof.splitlines():
        if line.startswith("p") and line[1:].isdigit():
            current = int(line[1:])
        elif line.startswith("n"):
            cwds.setdefault(current, []).append(line[1:])
    return table, cwds


def _linux_table() -> Table | None:
    """Every process's parent and command line, and the working directories this user can
    read. Another user's working directory is not readable, as for tier 1; a process that ends
    while it is read is left out; any other read that fails makes the listing incomplete."""
    if not Path("/proc/self/cwd").exists():
        return None
    table: dict[int, tuple[int, str]] = {}
    cwds: dict[int, list[str]] = {}
    for entry in Path("/proc").glob("[0-9]*"):
        pid = int(entry.name)
        try:
            ppid = int((entry / "stat").read_text().rsplit(")", 1)[1].split()[1])
            raw = (entry / "cmdline").read_bytes()
        except (FileNotFoundError, ProcessLookupError):
            continue
        except (OSError, IndexError, ValueError):
            return None
        table[pid] = (ppid, raw.replace(b"\0", b" ").decode(errors="replace"))
        try:
            cwds[pid] = [os.readlink(entry / "cwd")]
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
        except OSError:
            return None
    return table, cwds


def _windows_table() -> Table | None:
    script = (
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8;"
        "Get-CimInstance Win32_Process | ForEach-Object "
        # A command line may hold line breaks (python -c with a multi-line script); one such
        # process must not make the whole listing unreadable, so they become spaces.
        '{ "$($_.ProcessId)`t$($_.ParentProcessId)`t'
        "$($_.CommandLine -replace '[\\r\\n]+', ' ')\" }"
    )
    out = _output(["powershell", "-NoProfile", "-NonInteractive", "-Command", script])
    if not out:
        return None
    table: dict[int, tuple[int, str]] = {}
    # Only PowerShell's own line ends part the processes: text mode turned \r\n into \n, and
    # splitlines() would also part a command line at \v, \f, \x1c-\x1e, \x85 or U+2028.
    for line in out.split("\n"):
        if not line:
            continue
        parts = line.split("\t", 2)
        # isdigit() alone admits digits such as "²" that int() refuses.
        if len(parts) != 3 or not all(p.isascii() and p.isdigit() for p in parts[:2]):
            return None
        if int(parts[0]) in table:
            return None  # a pid twice: some line was not one process's own
        table[int(parts[0])] = (int(parts[1]), parts[2])
    # Windows does not expose another process's working directory without native calls; a
    # folder in use as one cannot be deleted there, which leaves the removal incomplete
    return table, {}


def _ours(table: dict[int, tuple[int, str]]) -> set[int]:
    """This process and the ones that started it: their command lines name the worktree."""
    ours: set[int] = set()
    pid = os.getpid()
    while pid > 0 and pid not in ours and pid in table:
        ours.add(pid)
        pid = table[pid][0]
    return ours


def listing() -> Listing:
    """The machine's processes, with the command lines of this call and the processes that
    started it left out; their working directories count, since a caller working inside the
    worktree is using it. A listing that cannot be read whole, or does not hold this process,
    is not ok."""
    if sys.platform == "darwin":
        found = _darwin_table()
    elif sys.platform == "win32":
        found = _windows_table()
    else:
        found = _linux_table()
    if found is None or os.getpid() not in found[0]:
        return Listing(Processes(method="pids", ok=False))
    table, cwds = found
    ours = _ours(table)
    return Listing(
        Processes(
            cwds=[c for paths in cwds.values() for c in paths],
            cmdlines=[cmd for pid, (_ppid, cmd) in table.items() if pid not in ours],
            method="pids",
            sees_cwds=bool(cwds),
        ),
        ours,
    )


def strangers() -> Listing:
    """The listing with no process counted as the caller: only a run that is gone may go."""
    return Listing(listing().processes)


def others() -> Processes:
    """Running processes, the command lines of this call and its starters left out."""
    return listing().processes


# ── Removing one ────────────────────────────────────────────────────────────


@dataclass
class Outcome:
    """What one removal did: `removed`, else why not, and what was freed."""

    path: str
    removed: bool = False
    why: str | None = None
    freed_bytes: int = 0
    left: list[str] = field(default_factory=list)


def _entry(main: Path, target: Path) -> tuple[Path, Worktree | None]:
    common, worktrees = list_worktrees(main)
    for entry in worktrees:
        if not entry.is_main and path_key(entry.path) == path_key(target):
            return common, entry
    return common, None


def held_by(mark: ProofMark, ours: set[int]) -> str | None:
    """Why the proof's run still holds its worktree, or None when it may go: the run is gone,
    or its process is this call or one of the processes that started it."""
    if mark.pid in ours:
        return None
    if running(mark):
        return f"its proof is still running (process {mark.pid})"
    return None


def watched_volumes(path: str) -> str | None:
    """Why a watched volume holding path cannot be trusted now, from the machine settings."""
    try:
        settings, _path, _found = load_machine_settings()
    except SettingsError as exc:
        return f"the machine's disk settings cannot be read: {exc}"
    for vol in settings.volume:
        mount = expand(vol.mount)
        key, inner = path_key(mount), path_key(path)
        if inner != key and not inner.startswith(key.rstrip(os.sep) + os.sep):
            continue
        if not volume_state(mount, vol.id, vol.low_space_gb).verified:
            return f"volume {mount} is not the verified volume"
    return None


def remove_proof(  # noqa: PLR0913 - the facts the caller already holds
    target: Path,
    main: Path,
    reason: str,
    processes: Callable[[], Listing],
    *,
    forget_missing: bool = False,
    volume_problem: Callable[[str], str | None] = watched_volumes,
) -> Outcome:
    """Remove the proof's worktree at target if it still carries the lock reason planned."""
    out = Outcome(str(target))
    try:
        with waited_lock(state_path() / LOCK_FILE, LOCK_WAIT) as held:
            if not held:
                out.why = "another removal of a proof's worktree is under way"
                return out
            return _remove(out, target, main, reason, processes, forget_missing, volume_problem)
    except (GitError, OSError) as exc:
        out.why = f"it could not be checked: {exc}"
        return out


def _remove(  # noqa: PLR0911, PLR0913 - each is a fact read again before deleting
    out: Outcome,
    target: Path,
    main: Path,
    reason: str,
    processes: Callable[[], Listing],
    forget_missing: bool,
    volume_problem: Callable[[str], str | None],
) -> Outcome:
    for place in (target, main):
        problem = volume_problem(str(place))
        if problem:
            out.why = problem
            return out
    common, entry = _entry(main, target)
    if entry is None:
        out.why = "it is no longer a worktree git lists"
        return out
    path = entry.path  # git's own absolute path from here on
    out.path = str(path)
    mark = read_mark(entry.locked)
    if mark is None or entry.locked != reason:
        out.why = "its proof mark changed since it was read"
        return out
    seen = processes()
    held = held_by(mark, seen.ours)
    if held:
        out.why = held
        return out
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return _forget_missing(out, main, path, reason) if forget_missing else _missing(out, path)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        out.why = "the registered folder is not a folder (a link?)"
        return out
    mismatch = verify_checkout(entry, common)
    if mismatch:
        out.why = mismatch
        return out
    busy = busy_reason(path, seen.processes)
    if busy:
        out.why = f"busy: {busy}"
        return out
    _empty(out, path, info.st_dev)
    if out.left:
        out.why = f"{len(out.left)} path(s) could not be removed; it stays marked"
        return out
    return _finish(out, main, path, reason, (info.st_dev, info.st_ino))


def _missing(out: Outcome, path: Path) -> Outcome:
    out.why = (
        "its folder is missing; if its drive is attached and the folder is gone, "
        f"disk-remove-proof {path} --repo <repository> removes git's record of it"
    )
    return out


def _empty(out: Outcome, path: Path, device: int) -> None:
    """Delete everything in the worktree's folder but the `.git` file that ties it to git, and
    nothing on another volume: a folder mounted there is left, and so the worktree."""
    doing("emptying", path)
    try:
        with os.scandir(path) as entries:
            names = [entry.name for entry in entries if entry.name != ".git"]
    except OSError as exc:
        out.left.append(f"{path}: {exc.strerror or exc}")
        return
    for name in names:
        child = path / name
        try:
            info = os.lstat(child)
        except FileNotFoundError:
            continue
        except OSError as exc:
            out.left.append(f"{child}: {exc.strerror or exc}")
            continue
        if not stat.S_ISLNK(info.st_mode) and info.st_dev != device:
            out.left.append(f"{child}: another volume is mounted here; left in place")
            continue
        done = remove_inside(child, path)
        out.freed_bytes += done.removed_bytes
        out.left += done.errors + done.kept


def _finish(
    out: Outcome, main: Path, path: Path, reason: str, identity: tuple[int, int]
) -> Outcome:
    """Remove git's record and the `.git` file in one command, once nothing else is there."""
    try:
        info = os.lstat(path)
        with os.scandir(path) as entries:
            names = sorted(entry.name for entry in entries)
    except OSError as exc:
        out.why = f"it could not be read again: {exc.strerror or exc}"
        return out
    if (info.st_dev, info.st_ino) != identity or stat.S_ISLNK(info.st_mode):
        out.why = "the folder was replaced while it was emptied; it stays marked"
        return out
    if names != [".git"]:
        out.why = f"something new is in it ({names[0] if names else 'no .git'}); it stays marked"
        return out
    _common, entry = _entry(main, path)
    if entry is None or entry.locked != reason:
        out.why = "its proof mark changed while it was emptied"
        return out
    return _git_remove(out, main, path)


def _forget_missing(out: Outcome, main: Path, path: Path, reason: str) -> Outcome:
    """The folder is gone: remove git's record of it, if its parent is certainly there."""
    try:
        parent = os.lstat(path.parent)
    except OSError as exc:
        out.why = f"{path.parent} cannot be read (an unplugged drive?): {exc.strerror or exc}"
        return out
    if not stat.S_ISDIR(parent.st_mode):
        out.why = f"{path.parent} is not a folder"
        return out
    _common, entry = _entry(main, path)
    if entry is None or entry.locked != reason:
        out.why = "its proof mark changed since it was read"
        return out
    return _git_remove(out, main, path)


def _git_remove(out: Outcome, main: Path, path: Path) -> Outcome:
    """`--force` twice removes a locked worktree: the lock goes with git's record, in one step."""
    try:
        git_out(main, "worktree", "remove", "--force", "--force", str(path), timeout=600)
    except GitError as exc:
        out.why = f"git did not remove it; it stays marked: {exc}"
        try:
            _common, entry = _entry(main, path)
        except GitError:
            return out
        if entry is None:  # git drops its record even when it cannot delete the folder
            out.why = (
                f"git removed its record but not the folder ({exc}); what is left at {path} "
                "is no longer a worktree; disk-report may list it as an orphan folder"
            )
        return out
    out.removed = True
    return out


# ── The command ─────────────────────────────────────────────────────────────


def proof_worktrees(main: Path) -> list[tuple[Worktree, ProofMark]]:
    """Every worktree of the repository holding main that a proof marked."""
    _common, worktrees = list_worktrees(main)
    found = []
    for entry in worktrees:
        mark = None if entry.is_main else read_mark(entry.locked)
        if mark is not None:
            found.append((entry, mark))
    return found


def _absolute(path: str) -> Path:
    return Path(os.path.abspath(expand(path)))


def _main_of(path: Path) -> tuple[Path | None, CommandResult[Any] | None]:
    try:
        _common, worktrees = list_worktrees(path)
    except GitError as exc:
        return None, error(
            "DISK_NOT_A_WORKTREE",
            f"{path} is not in a git repository: {exc}",
            suggestion="Pass a proof's worktree, or run it inside the repository",
        )
    return worktrees[0].path, None


def _row(done: Outcome, mark: ProofMark) -> dict[str, Any]:
    row: dict[str, Any] = {"path": done.path, "pid": mark.pid, "freed_bytes": done.freed_bytes}
    if not done.removed:
        row["why"] = done.why
        if done.left:
            row["left"] = done.left[:20]
    return row


def _one(target: Path, repo: Path | None) -> CommandResult[dict[str, Any]]:
    if repo is None and not os.path.lexists(target):
        return error(
            "DISK_NOT_A_WORKTREE",
            f"{target} does not exist",
            suggestion="Pass repo as well: the repository holds a gone folder's record",
        )
    main, failure = _main_of(repo or target)
    if failure is not None or main is None:
        return failure or error(
            "DISK_NOT_A_WORKTREE", f"{target} has no repository", suggestion="Pass repo"
        )
    try:
        _common, entry = _entry(main, target)
    except GitError as exc:
        return error("DISK_NOT_A_WORKTREE", str(exc), suggestion="Pass a proof's worktree")
    if entry is None:
        return error(
            "DISK_NOT_A_WORKTREE",
            f"{target} is not a linked worktree git lists",
            suggestion="Pass the top folder of the worktree the proof made",
        )
    mark = read_mark(entry.locked)
    if mark is None:
        return error(
            "DISK_NOT_A_PROOF",
            f"{target} carries no proof mark (lock reason: {entry.locked!r})",
            suggestion="Only a worktree the proof marked goes this way; "
            "disk-reclaim judges every other",
        )
    done = remove_proof(entry.path, main, entry.locked or "", listing, forget_missing=True)
    if done.removed:
        return success(data={"removed": [_row(done, mark)], "kept": []})
    if done.why and done.why.startswith("its proof is still running"):
        return error(
            "DISK_PROOF_RUNNING",
            f"{target}: {done.why}",
            suggestion="The proof removes it when it ends; if it was cut off, ask again once "
            "that process is gone",
        )
    return error(
        "DISK_PROOF_NOT_REMOVED",
        f"{target}: {done.why}",
        suggestion="It stays marked; run disk-remove-proof again once that is resolved",
        details={"left": done.left[:20]},
    )


def _sweep(repo: Path) -> CommandResult[dict[str, Any]]:
    main, failure = _main_of(repo)
    if failure is not None or main is None:
        return failure or error(
            "DISK_NOT_A_WORKTREE", f"{repo} has no repository", suggestion="Pass repo"
        )
    try:
        marked = proof_worktrees(main)
    except GitError as exc:
        return error("DISK_NOT_A_WORKTREE", str(exc), suggestion="Run it inside the repository")
    removed: list[dict[str, Any]] = []
    kept: list[dict[str, Any]] = []
    for entry, mark in marked:
        # Only runs that are gone: a proof still running is never swept, not even by itself
        done = remove_proof(entry.path, main, entry.locked or "", strangers)
        (removed if done.removed else kept).append(_row(done, mark))
    suggestions = ["Each kept worktree says why; a running proof removes its own"] if kept else []
    return success(data={"removed": removed, "kept": kept}, suggestions=suggestions)


def _disk_remove_proof_sync(path: str | None, repo: str | None) -> CommandResult[dict[str, Any]]:
    if path:
        return _one(_absolute(path), _absolute(repo) if repo else None)
    return _sweep(_absolute(repo) if repo else Path.cwd())


async def disk_remove_proof(
    path: str | None = None, repo: str | None = None
) -> CommandResult[dict[str, Any]]:
    """Remove a worktree the test-effectiveness proof made and marked with its lock.

    With path: that worktree, when its proof's run is gone or is this call (the proof asking,
    directly or through the processes it started); repo names the repository when the folder
    is already gone. Without: every marked worktree of the repository (repo, else the current
    folder's) whose run is gone, a run that was cut off. Another worktree is never touched.
    """
    return await run_blocking(_disk_remove_proof_sync, path, repo)


__all__ = [
    "PROOF_MARK",
    "Listing",
    "ProofMark",
    "disk_remove_proof",
    "listing",
    "proof_reason",
    "proof_worktrees",
    "read_mark",
    "remove_proof",
    "running",
]
