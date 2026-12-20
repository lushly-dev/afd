"""The maintenance hold: how an update stops the gateway's writes without losing work (#5040).

The updater (``install-linux.sh``) places a hold before it stops the service and lifts it only
after the new release has proved itself. While ``<data>/maintenance/hold.json`` exists:

- every write refuses before it reads or changes anything: ``GATEWAY_UNAVAILABLE`` with
  ``details.reason = "maintenance"`` and ``outcomeKnown = true``, safe to repeat with the same
  input once the hold lifts, as callers already do while the gateway is stopped;
- the gateway's own background GitHub writes (the startup replay of security reviews, the wake
  loop's pending-merge reconcile) wait for the hold to lift;
- reads and ``gateway-status`` answer as usual.

The service writes ``<data>/maintenance/ack.json`` every second: the hold it saw, its process,
its release's revision and the writes still in flight. A write counts as in flight from before
it reads the hold until it returns, so an acknowledgment of a hold with nothing in flight means
no write can still change GitHub. The updater stops the service only on such an acknowledgment
from the service's own process, and lifts the hold only once the new process has acknowledged
it with the exact revision staged.

A hold never expires. One that a run could not lift is left for an operator to recover
(``docs/operations/factory-gateway.md``); a hold that cannot be read counts as held.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import sys
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

from afd import CommandResult, Recovery, error

from botcore_factory.lock import replace_file

DIRECTORY = "maintenance"
HOLD = "hold.json"
ACK = "ack.json"
#: An ack older than this is stale: its writer may have stopped.
ACK_FRESH_SECONDS = 10.0
#: A hold id is the updater's own: letters, digits and ``._-``, so it is safe on a command line.
HOLD_ID = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
#: The revision a release was built from (``src.rev``): a commit and nothing else.
REVISION = re.compile(r"^[0-9a-f]{7,40}$")
#: Overrides where the running release's ``REVISION`` is read from (tests only).
REVISION_FILE_ENV = "FACTORY_GATEWAY_REVISION_FILE"


class HoldConflict(Exception):
    """Another run's hold is in place, or the hold cannot be read."""


class Held(Exception):
    """A write arrived while a hold is in place."""

    def __init__(self, hold: dict[str, Any]) -> None:
        super().__init__(f"the gateway is held for maintenance ({hold.get('id')})")
        self.hold = hold


def hold_path(data_dir: Path) -> Path:
    return data_dir / DIRECTORY / HOLD


def ack_path(data_dir: Path) -> Path:
    return data_dir / DIRECTORY / ACK


def _write_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    partial = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.partial")
    try:
        with partial.open("w", encoding="utf-8") as file:
            file.write(json.dumps(payload, sort_keys=True))
            file.flush()
            os.fsync(file.fileno())
        replace_file(partial, path)
    finally:
        partial.unlink(missing_ok=True)


def read_hold(data_dir: Path) -> dict[str, Any] | None:
    """The hold in place, or None. A file that cannot be read as a hold counts as held, under
    the id ``unreadable``: an update that wrote half a hold must not reopen writes."""
    path = hold_path(data_dir)
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    except (OSError, UnicodeDecodeError):
        return {"id": "unreadable"}
    try:
        hold = json.loads(text)
    except ValueError:
        return {"id": "unreadable"}
    if not isinstance(hold, dict) or not isinstance(hold.get("id"), str):
        return {"id": "unreadable"}
    return hold


def read_ack(data_dir: Path) -> dict[str, Any] | None:
    try:
        ack = json.loads(ack_path(data_dir).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return ack if isinstance(ack, dict) else None


def place_hold(
    data_dir: Path, hold_id: str, revision: str, *, now: float | None = None
) -> dict[str, Any]:
    """Place the hold ``hold_id``, or return it if this id is already in place. Another id's
    hold is a :class:`HoldConflict`: one run never takes over or lifts another's."""
    if not HOLD_ID.match(hold_id):
        raise ValueError(f"hold id {hold_id!r} must match {HOLD_ID.pattern}")
    if not REVISION.match(revision):
        raise ValueError(f"revision {revision!r} is not a commit")
    path = hold_path(data_dir)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    hold = {"id": hold_id, "revision": revision, "createdAt": time.time() if now is None else now}
    partial = path.with_name(f".{HOLD}.{os.getpid()}.partial")
    try:
        with partial.open("w", encoding="utf-8") as file:
            file.write(json.dumps(hold, sort_keys=True))
            file.flush()
            os.fsync(file.fileno())
        # A link is made whole or not at all, and never over a hold already there.
        os.link(partial, path)
    except FileExistsError:
        existing = read_hold(data_dir)
        if existing is not None and existing.get("id") == hold_id:
            return existing
        raise HoldConflict(
            f"a hold is already in place: {existing.get('id') if existing else 'unreadable'}"
        ) from None
    finally:
        partial.unlink(missing_ok=True)
    return hold


def release_hold(data_dir: Path, hold_id: str) -> bool:
    """Lift the hold if it is ``hold_id``'s. Returns False when no hold is in place; another
    id's hold is a :class:`HoldConflict`."""
    existing = read_hold(data_dir)
    if existing is None:
        return False
    if existing.get("id") != hold_id:
        raise HoldConflict(f"the hold in place is {existing.get('id')}, not {hold_id}")
    hold_path(data_dir).unlink(missing_ok=True)
    return True


def held_result(hold: dict[str, Any]) -> CommandResult[Any]:
    """The refusal of a write under a hold: nothing ran, so the same input is safe to repeat."""
    return error(
        "GATEWAY_UNAVAILABLE",
        f"The factory gateway is held for an update ({hold.get('id')}); nothing was written",
        suggestion="Keep the work and retry the same call once the update finishes; do not "
        "write through gh",
        retryable=True,
        recovery=Recovery(kind="retry"),
        details={"reason": "maintenance", "holdId": hold.get("id"), "outcomeKnown": True},
    )


def running_revision() -> str | None:
    """The revision of the release this process runs: ``REVISION`` beside its environment, which
    names the release itself (its scripts start the release's own Python, not ``app``'s).
    :class:`Maintenance` reads it once, at start."""
    override = os.environ.get(REVISION_FILE_ENV)
    path = Path(override) if override else Path(sys.prefix).resolve().parent / "REVISION"
    try:
        text = path.read_text(encoding="ascii").strip()
    except (OSError, UnicodeDecodeError):
        return None
    return text if REVISION.match(text) else None


class Maintenance:
    """One service's side of the hold: admission of writes and its acknowledgments."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self._lock = threading.Lock()
        self._in_flight = 0
        self._seq = 0
        self._deferred: list[Callable[[], Any]] = []
        # Read once, as the code this process loaded: nothing it reports changes under it.
        self.revision = running_revision()

    @property
    def in_flight(self) -> int:
        with self._lock:
            return self._in_flight

    def hold(self) -> dict[str, Any] | None:
        return read_hold(self.data_dir)

    @contextlib.contextmanager
    def admit(self) -> Iterator[None]:
        """Run one write, or raise :class:`Held`. The write is counted before the hold is
        read, so an acknowledgment that saw the hold and nothing in flight cannot miss it."""
        with self._lock:
            self._in_flight += 1
        try:
            hold = self.hold()
            if hold is not None:
                raise Held(hold)
            yield
        finally:
            with self._lock:
                self._in_flight -= 1

    def when_released(self, work: Callable[[], Any]) -> None:
        """Run ``work`` now if no hold is in place, else on the first acknowledgment after the
        hold lifts. ``work`` runs as a write: a hold placed meanwhile waits for it."""
        try:
            with self.admit():
                work()
        except Held:
            with self._lock:
                self._deferred.append(work)

    def acknowledge(self) -> dict[str, Any]:
        """Write ``ack.json``. Once a hold has lifted, the lift is acknowledged first and the
        work deferred under it runs after, so that acknowledgment never waits for it. No later
        acknowledgment is written until that work returns: a hold placed meanwhile is
        acknowledged, and its drain proved, only once the work has finished."""
        ack = self._write_ack()
        with self._lock:
            deferred = [] if ack["held"] else self._deferred
            if deferred:
                self._deferred = []
        if not deferred:
            return ack
        for work in deferred:
            self.when_released(work)
        return self._write_ack()

    def _write_ack(self) -> dict[str, Any]:
        hold = self.hold()
        with self._lock:
            self._seq += 1
            ack = {
                "holdId": hold.get("id") if hold else None,
                "held": hold is not None,
                "inFlight": self._in_flight,
                "deferred": len(self._deferred),
                "pid": os.getpid(),
                "revision": self.revision,
                "seq": self._seq,
                "at": time.time(),
            }
        _write_atomic(ack_path(self.data_dir), ack)
        return ack

    def report(self) -> dict[str, Any]:
        """What ``gateway-status`` adds: ``maintenance`` only while a hold is in place, so callers
        can tell a hold from an outage."""
        hold = self.hold()
        return {} if hold is None else {"maintenance": {"held": True, "holdId": hold.get("id")}}


def acknowledged(
    ack: dict[str, Any] | None,
    *,
    hold_id: str | None,
    pid: int,
    revision: str | None,
    drained: bool,
    since: float,
    now: float,
) -> str | None:
    """Why ``ack`` does not show what the updater waits for, or None when it does.

    ``hold_id`` None waits for the hold to be lifted; ``revision`` None accepts any; ``since``
    is when the wait began, so an ack written before it (by a process that may have stopped)
    never counts."""
    if ack is None:
        return "no acknowledgment yet"
    if ack.get("pid") != pid:
        return f"the acknowledgment is from process {ack.get('pid')}, not {pid}"
    at = ack.get("at")
    if not isinstance(at, int | float) or at < since:
        return "the acknowledgment predates this wait"
    if now - at > ACK_FRESH_SECONDS:
        return f"the acknowledgment is {now - at:.0f} seconds old"
    if hold_id is None:
        if ack.get("held"):
            return f"the service still sees the hold {ack.get('holdId')}"
    elif ack.get("holdId") != hold_id or not ack.get("held"):
        return f"the service sees the hold {ack.get('holdId')}, not {hold_id}"
    if revision is not None and ack.get("revision") != revision:
        return f"the service runs {ack.get('revision')}, not {revision}"
    if drained and ack.get("inFlight") != 0:
        return f"{ack.get('inFlight')} writes are still in flight"
    return None
