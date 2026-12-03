"""Which machine hosts the lane, as a cell may read it, and the lock a live lane holds here."""

from __future__ import annotations

from typing import Any

from botcore_factory.lock import HostLock
from botcore_factory.runtime import Factory
from botcore_factory.world import LANE_HOST_VARIABLE, WorldError


def host_lock(factory: Factory) -> HostLock:
    """The host-wide lock, above every repository's state directory."""
    return HostLock(factory.store.root.parent / "lane.lock", factory.world.processes)


def ours(factory: Factory, holder: dict[str, Any] | None) -> bool:
    """Whether the host's lane holder serves this repository (the lock is one per machine)."""
    if holder is None:
        return False
    repository = holder.get("repository")
    return repository is None or repository == factory.world.github.repository()


def _lane_is_live_here(factory: Factory) -> bool:
    """Whether this repository's lane runs here. It checked ``FACTORY_LANE_HOST`` when it started,
    and stops at its next merge once the variable names another host."""
    lane = factory.store.read()["lane"]
    live = ours(factory, host_lock(factory).live_holder())
    return live and bool(lane.get("running")) and not lane.get("stopRequested")


def read_lane_host(factory: Factory) -> str | None:
    """The lane host's alias.

    ``FACTORY_LANE_HOST`` decides. Reading it takes the Actions "Variables" permission, which a
    cell's read-only token need not have: refused that, a cell takes the host from the status the
    lane publishes on origin (#4006). That status can be older than a move of the lane, so it can
    name this machine only while this repository's lane runs here. Naming another machine is safe:
    a hand-off goes to ``refs/factory/inbox``, which whichever machine hosts the lane reads. Any
    other failure, or no published host, is the read's own failure. Code that starts or moves the
    lane reads the variable itself.
    """
    world = factory.world
    try:
        return world.github.get_variable(LANE_HOST_VARIABLE)
    except WorldError as refused:
        if "resource not accessible" not in str(refused).lower():
            raise
        try:
            published = world.git.handoff_status()
        except WorldError:
            published = None
        host = (published or {}).get("laneHost")
        if not isinstance(host, str) or not host:
            raise
        if host in world.machine.names():
            try:
                live = _lane_is_live_here(factory)
            except WorldError:
                live = False
            if not live:
                raise
        return host
