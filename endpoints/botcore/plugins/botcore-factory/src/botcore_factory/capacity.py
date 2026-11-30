"""Host validation capacity measurement: sizing ``suggestedSlots`` from observed solo validations.

Until a host has measured a solo validation, ``suggestedSlots`` stays 1. Once a solo validation
passes, the lane computes how many concurrent validation slots the machine can carry from its
logical cores, total memory, ``host.minFreeGb`` headroom and the highest observed solo peak memory
drop (with conservative per-slot floors so a lightweight validation never over-promises slots for
heavier builds), persists that reading in local lane state, and republishes the host readiness
record when ``measured`` or ``suggestedSlots`` changes.
"""

from __future__ import annotations

from typing import Any

from botcore_factory import dials
from botcore_factory.claims import format_time
from botcore_factory.runtime import Factory
from botcore_factory.world import HostRecord

#: Conservative minimum memory footprint assumed per validation slot (GiB), so a short or
#: lightweight validation never over-promises slots for heavier builds.
MIN_SLOT_MEMORY_GB = 12.0
#: Logical CPU cores budgeted per concurrent validation slot.
MIN_CORES_PER_SLOT = 4
#: Upper bound so one formula never opens unbounded slots on a single host.
MAX_SUGGESTED_SLOTS = 8


def suggest_slots(
    *,
    cores: int,
    memory_gb: float,
    min_free_gb: float,
    peak_memory_gb: float,
) -> int:
    """How many validation slots this host can carry, from its hardware and measured solo peak."""
    usable_memory = memory_gb - min_free_gb
    if cores <= 0 or usable_memory <= 0:
        return 1
    slot_memory = max(MIN_SLOT_MEMORY_GB, max(0.0, peak_memory_gb))
    by_memory = int(usable_memory // slot_memory)
    by_cores = cores // MIN_CORES_PER_SLOT
    return max(1, min(by_memory, by_cores, MAX_SUGGESTED_SLOTS))


def local_measurement(factory: Factory, cores: int, memory_gb: float) -> tuple[bool, int] | None:
    """Suggested slots computed from local solo validation measurements, if any exist."""
    state = factory.store.read()
    measurement = state.get("lane", {}).get("hostMeasurement")
    if not isinstance(measurement, dict):
        return None
    validations = measurement.get("validations")
    if not isinstance(validations, int) or isinstance(validations, bool) or validations <= 0:
        return None
    peak = measurement.get("peakMemoryGb", 0.0)
    peak_gb = float(peak) if isinstance(peak, (int, float)) and not isinstance(peak, bool) else 0.0
    min_free = float(dials.value(state.get("dials") or {}, "host.minFreeGb"))
    return True, suggest_slots(
        cores=cores, memory_gb=memory_gb, min_free_gb=min_free, peak_memory_gb=peak_gb
    )


def publish_measurement(
    factory: Factory,
    suggested_slots: int,
    *,
    cores: int | None = None,
    memory_gb: float | None = None,
) -> str:
    """Republish this machine's readiness record with ``measured=True`` and ``suggested_slots``
    when the published record is unmeasured or carries a different suggestion.

    Returns ``"published"`` if a record was published, ``"unchanged"`` if the existing record
    already matches, or ``"no-record"`` if no record exists yet for this machine.
    """
    world = factory.world
    me, names = world.machine.alias(), world.machine.names()
    mine = sorted((r for r in world.git.host_records() if r.id in names), key=lambda r: r.id != me)
    if not mine:
        return "no-record"
    previous = mine[0]
    suggested = max(1, suggested_slots)
    if previous.measured and previous.suggested_slots == suggested:
        return "unchanged"
    measured_cores = world.machine.cores() if cores is None else cores
    measured_memory = (
        round(world.machine.memory_gb(), 1) if memory_gb is None else round(memory_gb, 1)
    )
    updated = HostRecord(
        id=previous.id,
        name=previous.name,
        cores=measured_cores,
        memory_gb=measured_memory,
        free_disk_gb=round(world.machine.free_disk_gb(str(factory.target)), 1),
        missing=previous.missing,
        measured=True,
        suggested_slots=suggested,
        probed_at=format_time(world.clock.now()),
        extra=dict(previous.extra),
    )
    world.git.publish_host_record(updated)
    return "published"


def update_measurement(
    lane_state: dict[str, Any],
    *,
    cores: int,
    memory_gb: float,
    min_free_gb: float,
    peak_memory_gb: float,
    at: str,
) -> int:
    """Fold one solo validation's peak memory into ``lane_state['hostMeasurement']`` and return
    the resulting ``suggestedSlots``."""
    prev = lane_state.get("hostMeasurement")
    prev_dict = prev if isinstance(prev, dict) else {}
    prev_count = prev_dict.get("validations", 0)
    validations = (
        prev_count + 1
        if isinstance(prev_count, int) and not isinstance(prev_count, bool) and prev_count > 0
        else 1
    )
    prev_peak = prev_dict.get("peakMemoryGb", 0.0)
    prior_peak = (
        float(prev_peak)
        if isinstance(prev_peak, (int, float)) and not isinstance(prev_peak, bool)
        else 0.0
    )
    max_peak = round(max(prior_peak, max(0.0, peak_memory_gb)), 2)
    suggested = suggest_slots(
        cores=cores,
        memory_gb=memory_gb,
        min_free_gb=min_free_gb,
        peak_memory_gb=max_peak,
    )
    lane_state["hostMeasurement"] = {
        "validations": validations,
        "peakMemoryGb": max_peak,
        "suggestedSlots": suggested,
        "updatedAt": at,
    }
    return suggested
