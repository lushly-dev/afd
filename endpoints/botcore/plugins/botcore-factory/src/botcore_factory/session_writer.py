"""An interactive session's own writer token (factory gateway G2's amendment, #4365).

A session issues its writer lazily, at its first ``review-record`` or queue push, for the branch
it is on then, so a worktree renamed after ``start-session`` (``t3-…`` to ``lush/…``) is never
bound to its old name. The token is kept in the worktree's ``.factory/session-writer.token``
(mode ``0600``, ignored by git), beside ``session-writer.json`` naming the repository, branch
and lapse it was issued for; the session issues again when the branch differs or the writer is
near its lapse.

Until the rollout requires writers, a session whose gateway issues none (one older than
``writer-issue``, a token naming no machine, another caller's claim or writer) writes with its
own session token as before; ``gateway-audit`` reports those writes.
"""

from __future__ import annotations

import contextlib
import json
import os
import sys
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any

from botcore_factory import cell_env
from botcore_factory.claims import parse_time
from botcore_factory.private_files import read_private_key_with_mtime
from botcore_factory.world import GatewayError, GatewayUnavailable

if TYPE_CHECKING:
    from botcore_factory.real_gateway import GatewayBridge

TOKEN_NAME = "session-writer.token"
META_NAME = "session-writer.json"
LOCK_NAME = "session-writer.lock"
#: A writer this near its lapse is issued again rather than used.
RENEW_BEFORE = timedelta(hours=1)


def _kept(worktree: Path, repo: str, branch: str, now: datetime) -> str | None:
    """The kept writer token when it was issued for ``repo`` and ``branch`` and is not near its
    lapse, else None."""
    directory = worktree / cell_env.CELL_MARKER_RELPATH.parent
    try:
        meta = json.loads((directory / META_NAME).read_text(encoding="utf-8"))
        raw, _ = read_private_key_with_mtime(directory / TOKEN_NAME, owner_label="the session")
    except (OSError, ValueError):
        return None
    if not isinstance(meta, dict) or meta.get("repo") != repo or meta.get("branch") != branch:
        return None
    try:
        lapses = parse_time(str(meta.get("expiresAt") or ""))
    except ValueError:  # No lapse it can read: issue a new writer rather than fail the write.
        return None
    if lapses <= now + RENEW_BEFORE:
        return None
    token = raw.strip()
    return token or None


def forget(worktree: Path) -> None:
    """Drop the kept writer, so the next write issues a new one."""
    directory = worktree / cell_env.CELL_MARKER_RELPATH.parent
    for name in (TOKEN_NAME, META_NAME):
        path = directory / name
        with contextlib.suppress(OSError):
            path.unlink(missing_ok=True)


@contextlib.contextmanager
def _locked(worktree: Path) -> Iterator[None]:
    """Hold ``.factory/session-writer.lock`` while a writer is issued and kept, so two
    ``factory-cell`` calls in one worktree never issue two writers that replace each other."""
    # Windows: no advisory lock; the replace is still recovered by renewal.
    if sys.platform == "win32":
        yield
        return
    import fcntl

    flags = os.O_WRONLY | os.O_CREAT | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(cell_env.private_dir(worktree) / LOCK_NAME, flags, 0o600)
    except (OSError, ValueError):  # A .factory it cannot lock in: go on unlocked, as on Windows.
        yield
        return
    try:
        with contextlib.suppress(OSError):  # A file system without locks (ENOLCK): go on.
            fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)  # Closing releases the lock.


def writer_token(
    base: GatewayBridge,
    worktree: Path,
    repo: str,
    branch: str,
    *,
    stale: str | None = None,
    now: datetime | None = None,
) -> str | None:
    """The session's writer token for ``branch``: the kept one, else one issued now through
    ``base`` (the session's own route) and kept. ``stale`` is a token the gateway no longer
    accepts, which is never returned: a writer another call kept since is used instead. None
    when the gateway issues none; an outage raises ``GatewayUnavailable``, as any other write
    would."""
    moment = now or datetime.now(UTC)
    kept = _kept(worktree, repo, branch, moment)
    if kept is not None and kept != stale:
        return kept
    with _locked(worktree):
        kept = _kept(worktree, repo, branch, moment)
        if kept is not None and kept != stale:
            return kept
        return _issue(base, worktree, repo, branch)


def _issue(base: GatewayBridge, worktree: Path, repo: str, branch: str) -> str | None:
    try:
        issued = base.call("writer-issue", {"repo": repo, "branch": branch})
    except GatewayUnavailable:
        raise
    except GatewayError:
        forget(worktree)
        return None
    token = str(issued.get("token") or "")
    if not token:
        return None
    meta: dict[str, Any] = {
        "repo": repo,
        "branch": branch,
        "id": issued.get("id"),
        "expiresAt": issued.get("expiresAt"),
    }
    try:
        cell_env.write_private_file(worktree, TOKEN_NAME, (token + "\n").encode())
        cell_env.write_private_file(
            worktree, META_NAME, (json.dumps(meta, indent=2) + "\n").encode("utf-8")
        )
    except (OSError, ValueError):
        forget(worktree)  # Used for this process's writes, issued again by the next one.
    return token
