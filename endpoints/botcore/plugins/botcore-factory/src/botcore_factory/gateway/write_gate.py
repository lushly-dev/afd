"""Bounded, keyed overlap of the gateway's slow writes (#5373).

Every write used to hold ``GatewayState.lock`` across its GitHub calls, so one ~25 s
``issue-create`` made every claim behind it wait, and claim clients gave up while their claims
still landed. Three parts let independent writes overlap without giving up the single writer:

- :class:`StateLock` is ``GatewayState.lock``. Code that is not inside a keyed write (every
  other write, the lane's merge release, the retained-scope fence, the recovery checkpoint and
  the readers that take the lock) is an *outsider*: it waits until no keyed write is in flight,
  exactly as it waited for the one write before. A keyed write's own local steps (read the
  state, decide, record durably) still run under the lock, one at a time, so ``state.json``
  keeps one writer and every read-modify-write stays atomic; only the GitHub calls between
  those steps run with the lock released.
- :class:`WriteGate` admits writes in arrival order. A keyed write names what it changes
  (``(repo, "issue", n)`` for a claim or release, ``(repo, "dedupe", key)`` for a keyed
  filing); two writes sharing a key never run at once, and all of a write's keys are taken
  together, so a claim on ``[5, 7]`` and one on ``[7, 9]`` cannot deadlock. A later write
  passes an earlier waiting one only when they share no key, so neither claims nor filings
  starve. At most ``limit`` writes run at once, and one place is kept for short writes
  (claims and releases), so filings never take every place. A write without keys is
  exclusive: it waits for every admitted write to finish and runs alone.
- :class:`OverlapPort` wraps the GitHub port: inside a keyed write each call releases the
  state lock for its duration and takes it back after.

``writeOverlap`` in ``gateway.json`` sets ``limit``. At 1, the default, every write is
exclusive and runs exactly as before. Writes run on threads of their own
(:func:`in_own_thread`), so one waiting at the gate never holds a worker of the event loop's
shared pool that a later claim needs to reach the gate.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import threading
import time
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Protocol, TypeVar

Key = tuple[str, ...]
_T = TypeVar("_T")

#: Port methods that never reach GitHub, so they keep the lock.
LOCAL = frozenset({"now", "refresh", "forget"})


class StateLock:
    """A reentrant lock with two kinds of holder.

    An outsider (the ordinary ``with state.lock``) waits until it is free *and* no keyed write
    is in flight, and while one waits no new keyed write enters, so an outsider sees the state
    with no write half done, as it always has. A keyed write enters with :meth:`overlap`; its
    thread then takes the lock as an insider, which waits only for the lock itself, and
    :meth:`remote` releases it while a GitHub call is in flight."""

    def __init__(self) -> None:
        self._meta = threading.Condition(threading.Lock())
        self._owner: int | None = None
        self._depth = 0
        self._in_flight = 0
        self._outsiders_waiting = 0
        self._local = threading.local()

    # ── the ordinary lock ─────────────────────────────────────────────────

    def acquire(self, blocking: bool = True, timeout: float = -1) -> bool:
        me = threading.get_ident()
        insider = self._inside()
        deadline = None if timeout < 0 else time.monotonic() + timeout
        with self._meta:
            if self._owner == me:
                self._depth += 1
                return True
            if not insider:
                self._outsiders_waiting += 1
            try:
                while self._owner is not None or (not insider and self._in_flight):
                    if not blocking:
                        return False
                    left = None if deadline is None else deadline - time.monotonic()
                    if left is not None and left <= 0:
                        return False
                    self._meta.wait(left)
            finally:
                if not insider:
                    self._outsiders_waiting -= 1
            self._owner, self._depth = me, 1
            return True

    def release(self) -> None:
        with self._meta:
            if self._owner != threading.get_ident():
                raise RuntimeError("cannot release a StateLock this thread does not hold")
            self._depth -= 1
            if self._depth == 0:
                self._owner = None
                self._meta.notify_all()

    def __enter__(self) -> StateLock:
        self.acquire()
        return self

    def __exit__(self, *exc: object) -> None:
        self.release()

    def _is_owned(self) -> bool:
        """Whether this thread holds the lock (``threading.RLock``'s own name for it)."""
        return self._owner == threading.get_ident()

    # ── keyed writes ──────────────────────────────────────────────────────

    def _inside(self) -> bool:
        return bool(getattr(self._local, "inside", False))

    @contextmanager
    def overlap(self) -> Iterator[None]:
        """Run a keyed write: enter once no outsider holds or waits for the lock, then hold the
        lock as an insider except during :meth:`remote` calls."""
        if self._inside() or self._is_owned():
            raise RuntimeError("a keyed write cannot start inside another write")
        with self._meta:
            while self._owner is not None or self._outsiders_waiting:
                self._meta.wait()
            self._in_flight += 1
        self._local.inside = True
        try:
            with self:
                yield
        finally:
            self._local.inside = False
            with self._meta:
                self._in_flight -= 1
                self._meta.notify_all()

    @contextmanager
    def remote(self) -> Iterator[None]:
        """Release the lock for a GitHub call when this thread runs a keyed write; elsewhere
        keep it, so every other caller behaves as before."""
        if not self._inside() or not self._is_owned():
            yield
            return
        with self._meta:
            depth, self._owner, self._depth = self._depth, None, 0
            self._meta.notify_all()
        try:
            yield
        finally:
            with self._meta:
                while self._owner is not None:
                    self._meta.wait()
                self._owner, self._depth = threading.get_ident(), depth


class GateHooks(Protocol):
    """How a test's virtual clock learns that an admission waits and when it is granted."""

    def park(self) -> Any: ...

    def ready(self, handle: Any) -> None: ...

    def resume(self, handle: Any) -> None: ...


@dataclass(eq=False)
class _Ticket:
    keys: frozenset[Key] | None  # None: exclusive.
    short: bool
    granted: bool = False
    handle: Any = None
    queued_at: float = 0.0
    admitted_at: float = 0.0


class WriteGate:
    """Admit writes first come, first served, at most ``limit`` at once, never two that share a
    key, and never an exclusive write beside another."""

    def __init__(
        self,
        limit: int = 1,
        *,
        hooks: GateHooks | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if limit < 1:
            raise ValueError("a write gate admits at least one write")
        self.limit = limit
        #: Places only short writes may take, so long ones never fill the gate.
        self.short_reserve = 1 if limit > 1 else 0
        self._hooks = hooks
        self._clock = clock
        self._cond = threading.Condition(threading.Lock())
        self._waiting: list[_Ticket] = []
        self._active: list[_Ticket] = []
        #: The most writes admitted at once since the gate was made.
        self.peak = 0

    @contextmanager
    def admit(self, keys: Iterable[Key] | None, *, short: bool = False) -> Iterator[_Ticket]:
        ticket = _Ticket(None if keys is None else frozenset(keys), short)
        with self._cond:
            ticket.queued_at = self._clock()
            self._waiting.append(ticket)
            self._grant()
            if not ticket.granted:
                if self._hooks is not None:
                    ticket.handle = self._hooks.park()
                while not ticket.granted:
                    self._cond.wait()
        if ticket.handle is not None and self._hooks is not None:
            self._hooks.resume(ticket.handle)
        try:
            yield ticket
        finally:
            with self._cond:
                self._active.remove(ticket)
                self._grant()
                self._cond.notify_all()

    def _fits(self, ticket: _Ticket, earlier: list[_Ticket]) -> bool:
        active = self._active
        if ticket.keys is None:
            return not active and not earlier
        if len(active) >= self.limit:
            return False
        if not ticket.short:
            long_active = sum(1 for other in active if not other.short)
            if long_active >= self.limit - self.short_reserve:
                return False
        for other in (*active, *earlier):
            if other.keys is None or other.keys & ticket.keys:
                return False
        return True

    def _grant(self) -> None:
        """Called holding ``_cond``: admit every waiting ticket that fits, in arrival order."""
        earlier: list[_Ticket] = []
        for ticket in list(self._waiting):
            if self._fits(ticket, earlier):
                self._waiting.remove(ticket)
                self._active.append(ticket)
                ticket.granted = True
                ticket.admitted_at = self._clock()
                self.peak = max(self.peak, len(self._active))
                if ticket.handle is not None and self._hooks is not None:
                    self._hooks.ready(ticket.handle)
            else:
                earlier.append(ticket)
        self._cond.notify_all()


class OverlapPort:
    """The GitHub port, releasing ``lock`` for each call made inside a keyed write."""

    def __init__(self, inner: Any, lock: StateLock) -> None:
        self.inner = inner
        self.lock = lock

    @classmethod
    def share(cls, given: Any, inner: Any, lock: StateLock) -> OverlapPort:
        """``given`` when it already wraps ``inner`` for ``lock`` (every route shares one)."""
        if isinstance(given, cls) and given.inner is inner and given.lock is lock:
            return given
        return cls(inner, lock)

    def __getattr__(self, name: str) -> Any:
        found = getattr(self.inner, name)
        if name in LOCAL or name.startswith("_") or not callable(found):
            return found
        lock = self.lock

        def call(*args: Any, **kwargs: Any) -> Any:
            with lock.remote():
                return found(*args, **kwargs)

        return call


async def in_own_thread(fn: Callable[..., _T], *args: Any) -> _T:
    """Run ``fn`` on a new thread with the caller's context, as ``asyncio.to_thread`` does but
    outside the event loop's bounded pool. Cancelling the caller does not stop the thread."""
    loop = asyncio.get_running_loop()
    future: asyncio.Future[_T] = loop.create_future()
    context = contextvars.copy_context()

    def settle(outcome: Any, failure: BaseException | None) -> None:
        if future.done():
            return
        if failure is not None:
            future.set_exception(failure)
        else:
            future.set_result(outcome)

    def target() -> None:
        try:
            outcome, failure = context.run(fn, *args), None
        except BaseException as exc:  # noqa: BLE001 - handed to the awaiting caller
            outcome, failure = None, exc
        with contextlib.suppress(RuntimeError):  # The loop closed: nobody waits for it.
            loop.call_soon_threadsafe(settle, outcome, failure)

    # Not a daemon: like ``to_thread``'s workers, a write in progress finishes before the
    # process exits, so a change GitHub made is recorded even when its caller went away.
    threading.Thread(target=target, name="gateway-write").start()
    return await future
