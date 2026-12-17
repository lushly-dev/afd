"""A deterministic fake transport for gateway concurrency tests (#5373).

``VirtualClock`` runs several sessions on real threads but lets only one move at a time: a
session runs until it waits on GitHub (``VirtualGitHub``) or on the write gate (the clock is
the gate's ``hooks``), and the clock then hands the turn to whichever waiter is due first, in
``(virtual time, sequence)`` order, advancing virtual time to it. Nothing sleeps for real, and
the same scenario gives the same timings, trips and outcomes on every run and machine.

``burst`` drives real gateway hosts (``issue-create`` and ``issue-claim``) through it and
reports, per call, queue wait, remote time, trips and completion separately.
"""

from __future__ import annotations

import asyncio
import contextvars
import heapq
import itertools
import json
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from afd import Actor
from afd.core.commands import CommandContext
from botcore.context import ExecutionContext

from botcore_factory.gateway import GatewayConfig, build_gateway_host
from botcore_factory.gateway.github import FakeGitHub
from botcore_factory.gateway.harness import apply_fixture
from botcore_factory.gateway.state import GatewayState
from botcore_factory.gateway.write_gate import WriteGate

#: Seconds a turn may wait before the test fails as stuck instead of hanging.
STUCK_SECONDS = 30.0

#: The session a GitHub call is made for, carried into the host's worker thread.
SESSION: contextvars.ContextVar[Call | None] = contextvars.ContextVar("session", default=None)


class Stuck(AssertionError):
    pass


class _Handle:
    __slots__ = ("released",)

    def __init__(self) -> None:
        self.released = False


class VirtualClock:
    """Virtual time, and the gate hooks that let a waiting admission give up its turn."""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self.now = 0.0
        self._running = 0
        self._heap: list[tuple[float, int, _Handle]] = []
        self._seq = itertools.count()

    def _push(self, at: float) -> _Handle:
        handle = _Handle()
        heapq.heappush(self._heap, (at, next(self._seq), handle))
        return handle

    def _advance(self) -> None:
        if self._running == 0 and self._heap:
            at, _, handle = heapq.heappop(self._heap)
            self.now = max(self.now, at)
            handle.released = True
            self._running += 1
            self._cond.notify_all()

    def _wait(self, handle: _Handle) -> None:
        while not handle.released:
            if not self._cond.wait(STUCK_SECONDS):
                raise Stuck(f"no session moved for {STUCK_SECONDS}s at t={self.now}")

    def arrive(self, at: float) -> _Handle:
        """A session that starts at ``at``; call before any session runs, in a fixed order."""
        with self._cond:
            return self._push(at)

    def begin(self, handle: _Handle) -> None:
        with self._cond:
            self._wait(handle)

    def start(self) -> None:
        with self._cond:
            self._advance()

    def sleep(self, seconds: float) -> None:
        with self._cond:
            handle = self._push(self.now + seconds)
            self._running -= 1
            self._advance()
            self._wait(handle)

    def done(self) -> None:
        with self._cond:
            self._running -= 1
            self._advance()

    # ── WriteGate hooks ───────────────────────────────────────────────────

    def park(self) -> _Handle:
        with self._cond:
            handle = _Handle()
            self._running -= 1
            self._advance()
            return handle

    def ready(self, handle: _Handle) -> None:
        with self._cond:
            heapq.heappush(self._heap, (self.now, next(self._seq), handle))

    def resume(self, handle: _Handle) -> None:
        with self._cond:
            self._wait(handle)


#: Virtual seconds each GitHub call takes; others take ``DEFAULT_LATENCY``. The full issue scan
#: behind a keyed filing's dedupe is the slow part IT measured (creates near 25 s).
LATENCY = {"issues": 18.0, "create_issue": 2.0, "add_sub_issue": 1.0, "issue_types": 1.0}
DEFAULT_LATENCY = 0.5
LOCAL = frozenset({"now", "refresh"})


@dataclass
class Call:
    name: str
    route: str
    command: str
    arguments: dict[str, Any]
    arrival: float
    actor: str | None = None
    trips: int = 0
    remote: float = 0.0
    completion: float = 0.0
    result: Any = None
    methods: list[str] = field(default_factory=list)

    @property
    def elapsed(self) -> float:
        return self.completion - self.arrival

    @property
    def queue_wait(self) -> float:
        """Virtual time not spent on its own GitHub calls: local work takes none, so this is
        the time it waited for the gate or the lock."""
        return round(self.elapsed - self.remote, 6)

    def row(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "command": self.command,
            "success": bool(self.result and self.result.success),
            "error": None if not self.result or self.result.success else self.result.error.code,
            "arrival": self.arrival,
            "queueWait": self.queue_wait,
            "remote": round(self.remote, 6),
            "trips": self.trips,
            "completion": round(self.completion, 6),
            "elapsed": round(self.elapsed, 6),
        }


class VirtualGitHub:
    """``FakeGitHub`` behind virtual latency: each call is applied atomically, as GitHub
    would, then its reply takes the method's latency to come back. ``before`` may raise to
    simulate an outage on a given call."""

    def __init__(
        self,
        inner: FakeGitHub,
        clock: VirtualClock,
        latency: dict[str, float] | None = None,
        before: Callable[[str, tuple[Any, ...]], None] | None = None,
    ) -> None:
        self.inner = inner
        self.clock = clock
        self.latency = {**LATENCY, **(latency or {})}
        self.before = before
        self._server = threading.Lock()
        self.trips: list[tuple[str, str]] = []

    def __getattr__(self, name: str) -> Any:
        found = getattr(self.inner, name)
        if name in LOCAL or name.startswith("_") or not callable(found):
            return found

        def call(*args: Any, **kwargs: Any) -> Any:
            session = SESSION.get()
            seconds = self.latency.get(name, DEFAULT_LATENCY)
            if session is not None:
                session.trips += 1
                session.remote += seconds
                session.methods.append(name)
            self.trips.append((session.name if session else "-", name))
            try:
                with self._server:
                    if self.before is not None:
                        self.before(name, args)
                    return found(*args, **kwargs)
            finally:
                self.clock.sleep(seconds)

        return call


@dataclass
class World:
    directory: Path
    config: GatewayConfig
    state: GatewayState
    clock: VirtualClock
    github: VirtualGitHub
    gate: WriteGate
    hosts: dict[str, Any]

    def data(self) -> dict[str, Any]:
        return json.loads((self.directory / "github.json").read_text("utf-8"))


def make_world(
    directory: Path,
    fixture: dict[str, Any],
    *,
    overlap: int,
    latency: dict[str, float] | None = None,
    before: Callable[[str, tuple[Any, ...]], None] | None = None,
    routes: tuple[str, ...] = ("foreman", "session"),
    state: GatewayState | None = None,
    fresh: bool = True,
) -> World:
    if fresh:
        assert apply_fixture(directory, {"fixture": {**fixture, "writeOverlap": overlap}}).success
    config = GatewayConfig.model_validate_json((directory / "config.json").read_text("utf-8"))
    state = state or GatewayState(directory / "state")
    clock = VirtualClock()
    gate = WriteGate(config.write_overlap, hooks=clock, clock=lambda: clock.now)
    state.gate = gate
    github = VirtualGitHub(
        FakeGitHub(directory / "github.json", bot=config.bot), clock, latency, before
    )
    hosts = {
        route: build_gateway_host(
            route,
            ExecutionContext(directory / "state", profile="remote-caller"),
            github=github,
            config=config,
            state=state,
        )
        for route in routes
    }
    return World(directory, config, state, clock, github, gate, hosts)


def run_calls(world: World, calls: list[Call]) -> list[Call]:
    """Run every call as its own session, starting at its arrival; return them in order."""
    handles = [world.clock.arrive(call.arrival) for call in calls]
    failures: list[BaseException] = []

    def session(call: Call, handle: _Handle) -> None:
        try:
            world.clock.begin(handle)
            SESSION.set(call)
            context = CommandContext(
                actor=Actor(kind="agent", id=call.actor or f"{call.route}:{call.name}")
            )
            call.result = asyncio.run(
                world.hosts[call.route].execute(call.command, call.arguments, context)
            )
            call.completion = world.clock.now
        except BaseException as exc:  # noqa: BLE001 - reported on the test's thread
            failures.append(exc)
        finally:
            world.clock.done()

    threads = [
        threading.Thread(target=session, args=(call, handle), name=call.name, daemon=True)
        for call, handle in zip(calls, handles, strict=True)
    ]
    for thread in threads:
        thread.start()
    world.clock.start()
    for thread in threads:
        thread.join(STUCK_SECONDS * 4)
        if thread.is_alive():
            raise Stuck(f"session {thread.name} never finished")
    if failures:
        raise failures[0]
    return calls
