"""The host-wide lane lock and durable file-locking primitives.

An exclusively created file (``lane.lock`` in the data directory, above every repository's
state) names the lane process: its pid, its start time and the repository it serves. A holder
that is no longer alive (checked through the world's processes, start time included where the
platform reports it) has died, and its lock is broken by the next taker only if its inode and
content are unchanged since inspection; a lock being written this instant (empty, under five
seconds old) is not. The file's existence is the lock, never a kernel lock, so any process on
any platform can read who holds it. ``claim_in_place`` alone takes a kernel lock, for the
moment it writes a new or abandoned file. ``lane-start`` takes the lock and hands it to the
detached process it starts; that process adopts it.
"""

from __future__ import annotations

import contextlib
import errno
import json
import os
import stat
import sys
import time
import uuid
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from botcore_factory.world import Processes

if sys.platform == "win32":
    import msvcrt
else:
    import fcntl

#: How long an empty or unreadable lock counts as being written rather than abandoned.
WRITING_GRACE_SECONDS = 5
_WINDOWS = os.name == "nt"
_WINDOWS_UNLINK_ATTEMPTS = 20
_BREAK_GUARD_TIMEOUT = 5.0
_KERNEL_LOCK_POLL_SECONDS = 0.01
#: The byte Windows locks, far past any lock file's end: its locks refuse reads of what they cover.
_KERNEL_LOCK_OFFSET = 1 << 30


@dataclass(frozen=True)
class LockSnapshot:
    """Identity and exact bytes read from a lock file via one file descriptor."""

    dev: int
    ino: int
    mtime: float
    raw: bytes

    def holder(self) -> dict[str, Any] | None:
        try:
            data = json.loads(self.raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None
        return data if isinstance(data, dict) else None


def fsync_dir(directory: Path) -> None:
    """Flush directory metadata to disk on POSIX; Windows has no directory fsync."""
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    try:
        descriptor = os.open(directory, flags)
    except OSError:
        if os.name == "nt":
            return
        raise
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def replace_file(source: Path, target: Path, attempts: int = 20) -> None:
    """``os.replace``, retried briefly: Windows refuses while another process reads the target."""
    for attempt in range(attempts):
        try:
            os.replace(source, target)
            return
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(0.05)


def atomic_write_text(target: Path, content: str) -> None:
    """Write ``content`` to a temp file, fsync it and its directory, replace, and fsync again."""
    directory = target.parent
    directory.mkdir(parents=True, exist_ok=True)
    temporary = (
        directory / f"{target.name}.{os.getpid()}.{time.monotonic_ns()}.{uuid.uuid4().hex[:8]}.tmp"
    )
    try:
        with temporary.open("w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        fsync_dir(directory)
        replace_file(temporary, target)
        fsync_dir(directory)
    except BaseException:
        with contextlib.suppress(OSError):
            temporary.unlink()
        raise


def read_atomic_text(target: Path, *, attempts: int = _WINDOWS_UNLINK_ATTEMPTS) -> str:
    """Read UTF-8 text from a file replaced by ``atomic_write_text``.

    Windows briefly refuses ``open`` with ``PermissionError`` while another thread or process
    is replacing ``target`` via ``os.replace``. Retry briefly on Windows; persistent access
    denial or any non-Windows ``PermissionError`` still raises.
    """
    total = max(1, attempts)
    for attempt in range(total):
        try:
            return target.read_text(encoding="utf-8")
        except PermissionError:
            if not _WINDOWS or attempt == total - 1:
                raise
            time.sleep(0.05)
    raise AssertionError("unreachable")  # pragma: no cover


def read_lock_snapshot(path: Path) -> LockSnapshot | None:
    """Read a lock file's ``(dev, ino, mtime, bytes)`` from a single open descriptor.

    Returns ``None`` only when ``path`` does not exist. Raises ``OSError`` if ``path`` exists
    but cannot be opened or read, so callers never confuse an unreadable lock with a missing one.
    """
    try:
        descriptor = os.open(path, os.O_RDONLY)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as handle:
        st = os.fstat(handle.fileno())
        raw = handle.read()
    return LockSnapshot(dev=st.st_dev, ino=st.st_ino, mtime=st.st_mtime, raw=raw)


def _unlink_same_inode(path: Path, expected_dev: int, expected_ino: int) -> bool:
    """Remove ``path`` only while its ``(st_dev, st_ino)`` matches, retrying Windows locks."""
    for attempt in range(_WINDOWS_UNLINK_ATTEMPTS):
        try:
            st = path.stat()
        except FileNotFoundError:
            return False
        except OSError:
            if os.name == "nt" and attempt < _WINDOWS_UNLINK_ATTEMPTS - 1:
                time.sleep(0.05)
                continue
            return False
        if (st.st_dev, st.st_ino) != (expected_dev, expected_ino):
            return False
        try:
            path.unlink()
            return True
        except FileNotFoundError:
            return False
        except PermissionError:
            if os.name == "nt" and attempt < _WINDOWS_UNLINK_ATTEMPTS - 1:
                time.sleep(0.05)
                continue
            return False
    return False


def unlink_if_unchanged(path: Path, expected: LockSnapshot) -> bool:
    """Remove ``path`` only if its device/inode and exact bytes still match ``expected``."""
    for attempt in range(_WINDOWS_UNLINK_ATTEMPTS):
        try:
            current = read_lock_snapshot(path)
        except OSError:
            if os.name == "nt" and attempt < _WINDOWS_UNLINK_ATTEMPTS - 1:
                time.sleep(0.05)
                continue
            return False
        if current is None:
            return False
        if (current.dev, current.ino) != (expected.dev, expected.ino) or (
            current.raw != expected.raw
        ):
            return False
        try:
            path.unlink()
            return True
        except FileNotFoundError:
            return False
        except PermissionError:
            if os.name == "nt" and attempt < _WINDOWS_UNLINK_ATTEMPTS - 1:
                time.sleep(0.05)
                continue
            return False
    return False


def _name_exists(path: Path) -> bool:
    """Whether ``path`` names anything, a file being deleted on Windows included (CPython's
    ``lstat`` falls back to the directory listing when the file itself refuses access)."""
    return os.path.lexists(path)


def _create_exclusive(path: Path, mode: int = 0o777) -> int:
    """``os.open`` with ``O_CREAT | O_EXCL``, raising ``FileExistsError`` while ``path`` exists.

    Windows refuses to create a name whose previous file is still being deleted (delete
    pending) with access denied. While the name is still there the lock counts as held; once it
    is gone the create is retried, and access still denied then is a real permission problem,
    raised as it is.
    """
    flags = os.O_CREAT | os.O_EXCL | os.O_RDWR | getattr(os, "O_BINARY", 0)
    for attempt in range(_WINDOWS_UNLINK_ATTEMPTS):
        try:
            return os.open(path, flags, mode)
        except PermissionError as exc:
            if not _WINDOWS:
                raise
            if _name_exists(path):
                raise FileExistsError(
                    errno.EEXIST, "a lock file is being deleted", str(path)
                ) from exc
            if attempt == _WINDOWS_UNLINK_ATTEMPTS - 1:
                raise
            time.sleep(0.05)
    raise AssertionError("unreachable")  # pragma: no cover


def write_exclusive_lock(path: Path, raw: bytes) -> LockSnapshot:
    """Create ``path`` exclusively, write and fsync ``raw`` and parent dir, clean up on error.

    Raises ``FileExistsError`` while ``path`` exists, a Windows file still being deleted
    included (``_create_exclusive``): callers wait or retry as for any held lock.
    """
    descriptor = _create_exclusive(path)
    created_dev: int | None = None
    created_ino: int | None = None
    try:
        with os.fdopen(descriptor, "wb") as handle:
            st = os.fstat(handle.fileno())
            created_dev, created_ino = st.st_dev, st.st_ino
            handle.write(raw)
            handle.flush()
            os.fsync(handle.fileno())
            st = os.fstat(handle.fileno())
            snapshot = LockSnapshot(dev=st.st_dev, ino=st.st_ino, mtime=st.st_mtime, raw=raw)
        fsync_dir(path.parent)
        return snapshot
    except BaseException:
        if created_dev is not None and created_ino is not None:
            _unlink_same_inode(path, created_dev, created_ino)
        raise


def _kernel_lock(descriptor: int, *, take: bool) -> bool:
    """Take or drop the kernel's exclusive lock on an open file, without waiting. The kernel
    drops it when the process dies, so nothing has to judge whether its holder is alive."""
    if sys.platform == "win32":
        os.lseek(descriptor, _KERNEL_LOCK_OFFSET, os.SEEK_SET)
        try:
            msvcrt.locking(descriptor, msvcrt.LK_NBLCK if take else msvcrt.LK_UNLCK, 1)
        except PermissionError:
            return False
    else:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB if take else fcntl.LOCK_UN)
        except BlockingIOError:
            return False
    return True


def _snapshot_of(descriptor: int) -> LockSnapshot:
    st = os.fstat(descriptor)
    os.lseek(descriptor, 0, os.SEEK_SET)
    raw = b""
    while chunk := os.read(descriptor, 65536):
        raw += chunk
    return LockSnapshot(dev=st.st_dev, ino=st.st_ino, mtime=st.st_mtime, raw=raw)


def _names_only(path: Path, descriptor: int) -> bool:
    """Whether ``path`` still names the open file, itself rather than through a link, and is its
    only name: what is about to be rewritten is then the lock file and nothing else."""
    try:
        linked = not stat.S_ISREG(os.lstat(path).st_mode)
        named = None if linked else read_lock_snapshot(path)
    except FileNotFoundError:
        return False
    opened = os.fstat(descriptor)
    return (
        named is not None
        and (named.dev, named.ino) == (opened.st_dev, opened.st_ino)
        and opened.st_nlink <= 1
    )


def claim_in_place(
    path: Path,
    descriptor: int,
    raw: bytes,
    claimable: Callable[[LockSnapshot], bool],
    *,
    wait: float = 0.0,
) -> LockSnapshot | None:
    """Make the open lock file name its new holder by rewriting it, and close ``descriptor``.

    Checking a stale lock and then moving or deleting it by name can hit the live lock that
    replaced it in between. A write goes to the file that was checked, whatever its name does
    meanwhile. ``claimable`` judges that file under a kernel lock every claimant takes, so one
    of them wins; ``None`` means the lock is not ours: another claimant kept the kernel lock
    for ``wait`` seconds, the file was not claimable, or ``path`` is a link or names another
    file by now (a peer without this kernel lock moved it). Anything written is then blanked,
    never left naming a live process that does not hold the lock.
    """
    deadline = time.monotonic() + wait
    try:
        while not _kernel_lock(descriptor, take=True):
            if time.monotonic() >= deadline:
                return None
            time.sleep(_KERNEL_LOCK_POLL_SECONDS)
        wrote = held = False
        try:
            if not claimable(_snapshot_of(descriptor)) or not _names_only(path, descriptor):
                return None
            wrote = True
            # Emptied first: a reader sees nothing (a lock being written) or all of ``raw``.
            os.ftruncate(descriptor, 0)
            os.lseek(descriptor, 0, os.SEEK_SET)
            if os.write(descriptor, raw) != len(raw):
                raise OSError(errno.EIO, "a lock file was written only in part", str(path))
            mine = _snapshot_of(descriptor)
            held = _names_only(path, descriptor)
            return mine if held else None
        finally:
            if wrote and not held:
                with contextlib.suppress(OSError):
                    os.ftruncate(descriptor, 0)
            _kernel_lock(descriptor, take=False)
    finally:
        os.close(descriptor)


def take_over_stale(
    path: Path, raw: bytes, stale: Callable[[LockSnapshot], bool]
) -> LockSnapshot | None:
    """Claim the existing lock file at ``path`` if ``stale`` says so, or return ``None``.

    Judged once before the file is opened for writing, so waiting on a live lock only reads it,
    and again on the file that was opened. Raises ``PermissionError`` when it may not be opened
    (Windows: also while it is being deleted)."""
    try:
        seen = read_lock_snapshot(path)
        if seen is None or not stale(seen):
            return None
        descriptor = os.open(path, os.O_RDWR | getattr(os, "O_BINARY", 0))
    except FileNotFoundError:
        return None  # Released meanwhile.
    return claim_in_place(path, descriptor, raw, stale)


@contextlib.contextmanager
def stale_break_guard(lock_path: Path, processes: Processes) -> Iterator[bool]:
    """Serialize stale-lock replacement across contenders via a short-lived ``.break`` mutex.

    Yields ``True`` when this contender holds the guard and may verify-and-replace the stale lock,
    or ``False`` when another live contender holds the guard.
    """
    guard_path = lock_path.with_name(f"{lock_path.name}.break")
    guard_raw = json.dumps(
        {"pid": os.getpid(), "startedAt": processes.start_time(os.getpid())}
    ).encode("utf-8")

    def abandoned(guard: LockSnapshot) -> bool:
        holder = guard.holder()
        if holder is None:
            return time.time() - guard.mtime >= _BREAK_GUARD_TIMEOUT
        pid, started = holder.get("pid"), holder.get("startedAt")
        return not (isinstance(pid, int) and processes.alive(pid, started))

    mine: LockSnapshot | None = None
    for _ in range(3):
        try:
            # No other user may open it: that is enough to hold its kernel lock.
            descriptor = _create_exclusive(guard_path, 0o600)
        except FileExistsError:
            with contextlib.suppress(OSError):
                mine = take_over_stale(guard_path, guard_raw, abandoned)
            if mine is None and not _name_exists(guard_path):
                continue
            break
        mine = claim_in_place(
            guard_path,
            descriptor,
            guard_raw,
            lambda guard: not guard.raw,
            wait=_BREAK_GUARD_TIMEOUT,
        )
        break
    if mine is None:
        yield False
        return
    try:
        yield True
    finally:
        unlink_if_unchanged(guard_path, mine)


def replace_stale_lock(
    path: Path,
    expected: LockSnapshot,
    new_raw: bytes,
    processes: Processes,
) -> LockSnapshot | None:
    """Atomically replace a stale lock with ``new_raw`` only if inode and bytes are unchanged.

    Serialized across stale-lock contenders by ``stale_break_guard`` and swapped via
    ``os.replace`` so no contender can slip in between removal and creation.
    """
    with stale_break_guard(path, processes) as acquired:
        if not acquired:
            return None
        try:
            current = read_lock_snapshot(path)
        except OSError:
            return None
        if current is None:
            return None
        if (current.dev, current.ino) != (expected.dev, expected.ino) or (
            current.raw != expected.raw
        ):
            return None
        directory = path.parent
        temporary = (
            directory
            / f"{path.name}.{os.getpid()}.{time.monotonic_ns()}.{uuid.uuid4().hex[:8]}.tmp"
        )
        try:
            with temporary.open("wb") as handle:
                handle.write(new_raw)
                handle.flush()
                os.fsync(handle.fileno())
                st = os.fstat(handle.fileno())
                snapshot = LockSnapshot(
                    dev=st.st_dev, ino=st.st_ino, mtime=st.st_mtime, raw=new_raw
                )
            fsync_dir(directory)
            replace_file(temporary, path)
            fsync_dir(directory)
            return snapshot
        except BaseException:
            with contextlib.suppress(OSError):
                temporary.unlink()
            raise


class LaneLocked(Exception):
    """Another live lane holds the host's lock."""

    def __init__(self, holder: dict[str, Any]) -> None:
        super().__init__(f"pid {holder.get('pid')} ({holder.get('repository', 'a lane')})")
        self.holder = holder


class HostLock:
    def __init__(self, path: Path, processes: Processes) -> None:
        self.path = path
        self.processes = processes

    def holder(self) -> dict[str, Any] | None:
        try:
            snapshot = read_lock_snapshot(self.path)
        except OSError:
            return None
        return snapshot.holder() if snapshot is not None else None

    def _live_holder_from(self, snapshot: LockSnapshot | None) -> dict[str, Any] | None:
        if snapshot is None:
            return None
        holder = snapshot.holder()
        if holder is None or not isinstance(holder.get("pid"), int):
            if time.time() - snapshot.mtime < WRITING_GRACE_SECONDS:
                return {"pid": None, "writing": True}
            return None
        return holder if self.processes.alive(holder["pid"], holder.get("startedAt")) else None

    def live_holder(self) -> dict[str, Any] | None:
        """The holder, when its process still runs; a lock being written counts as live (its
        pid is then None)."""
        try:
            snapshot = read_lock_snapshot(self.path)
        except OSError:
            return {"pid": None, "unreadable": True}
        return self._live_holder_from(snapshot)

    def acquire(self, pid: int, **info: Any) -> None:
        """Take the lock for ``pid``; a dead holder's lock is replaced atomically only if its
        inode and bytes are unchanged, a live one refuses."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        record = {"pid": pid, "startedAt": self.processes.start_time(pid), **info}
        raw = json.dumps(record).encode("utf-8")
        for _ in range(3):
            try:
                write_exclusive_lock(self.path, raw)
                return
            except FileExistsError:
                try:
                    snapshot = read_lock_snapshot(self.path)
                except OSError:
                    raise LaneLocked({"pid": None, "unreadable": True}) from None
                if snapshot is None:
                    continue
                live = self._live_holder_from(snapshot)
                if live is not None and live.get("pid") != pid:
                    raise LaneLocked(live) from None
                if replace_stale_lock(self.path, snapshot, raw, self.processes) is not None:
                    return
                live_after = self.live_holder()
                if live_after is not None and live_after.get("pid") != pid:
                    raise LaneLocked(live_after) from None
                continue
        raise LaneLocked(self.holder() or {})

    def hand_over(self, pid: int, *, from_pid: int | None = None) -> None:
        """Name another process (the detached lane) as the holder, atomically and durably. With
        ``from_pid``, refuse (``LaneLocked``) unless that process still holds the lock."""
        holder = self.holder()
        if from_pid is not None and (holder is None or holder.get("pid") != from_pid):
            raise LaneLocked(holder or {})
        record = {**(holder or {}), "pid": pid, "startedAt": self.processes.start_time(pid)}
        atomic_write_text(self.path, json.dumps(record))

    def release(self, pid: int) -> None:
        """Remove the lock, only when ``pid`` holds it (or no one readable does) and unchanged."""
        try:
            snapshot = read_lock_snapshot(self.path)
        except OSError:
            return
        if snapshot is None:
            return
        holder = snapshot.holder()
        if holder is not None and holder.get("pid") != pid:
            return
        if holder is None and time.time() - snapshot.mtime < WRITING_GRACE_SECONDS:
            return  # Someone is taking it this instant.
        unlink_if_unchanged(self.path, snapshot)
