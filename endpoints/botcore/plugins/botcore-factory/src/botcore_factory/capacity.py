"""Host validation capacity measurement: sizing ``suggestedSlots`` from observed solo validations.

Until a host has measured a solo validation, ``suggestedSlots`` stays 1. Once a solo validation
passes, the lane computes how many concurrent validation slots the machine can carry from its
logical cores, available memory when the solo validation started (clamped to total RAM),
``host.minFreeGb`` headroom and the highest observed solo peak memory drop (with conservative
per-slot floors so a lightweight validation never over-promises slots for heavier builds),
persists that reading in local lane state, and republishes the host readiness record when
``measured`` or ``suggestedSlots`` changes.

A lane that validates in Loam OS machines budgets each slot from the machine's memory limit plus
``MACHINE_OVERHEAD_GB`` instead (lushly-dev/afd#4716): the host's free-memory drop also catches
whatever else the host runs, and the machine's own peak counts page cache up to its limit. A
reading taken in the other mode does not carry its peak over. Once a solo machine run has read how
far the host's free memory fell, the budget is the lower of that allowance and the highest such
drop times ``MACHINE_DROP_MARGIN`` (lushly-dev/afd#4761). Only the latest ``MACHINE_DROP_WINDOW``
usable drops count, so one inflated reading ages out, and a drop above the machine's limit plus
``MACHINE_OVERHEAD_GB`` is not used: the machine alone cannot take that much (lushly-dev/afd#4804).
"""

from __future__ import annotations

from typing import Any

from botcore_factory import dials
from botcore_factory.claims import format_time
from botcore_factory.runtime import Factory
from botcore_factory.world import LANE_HOST_VARIABLE, HostRecord, WorldError

#: Conservative minimum memory footprint assumed per validation slot (GiB), so a short or
#: lightweight validation never over-promises slots for heavier builds.
MIN_SLOT_MEMORY_GB = 12.0
#: Logical CPU cores budgeted per concurrent validation slot.
MIN_CORES_PER_SLOT = 4
#: Upper bound so one formula never opens unbounded slots on a single host.
MAX_SUGGESTED_SLOTS = 8
#: Host memory a Loam OS machine is assumed to use beyond its own memory limit (container runtime,
#: shim and kernel bookkeeping outside its control group). Unmeasured, so conservative; the lane
#: records each solo machine run's host free-memory drop so it can be checked (lushly-dev/afd#4716).
MACHINE_OVERHEAD_GB = 2.0
#: Headroom on the highest host free-memory drop a solo machine run has shown: a machine slot is
#: budgeted ``min(limit + MACHINE_OVERHEAD_GB, drop * MACHINE_DROP_MARGIN)`` (lushly-dev/afd#4761).
MACHINE_DROP_MARGIN = 1.25
#: How many of the latest usable solo machine drops the budget is taken from: the highest of them,
#: so a real high reading holds for that many further readings and an inflated one ages out
#: (lushly-dev/afd#4804). A run with no usable drop does not age the window.
MACHINE_DROP_WINDOW = 10
#: ``hostMeasurement.mode`` values: a local slot process, or a Loam OS machine.
SLOT_MODE = "slot"
MACHINE_MODE = "machine"


def suggest_slots(
    *,
    cores: int,
    memory_gb: float,
    min_free_gb: float,
    peak_memory_gb: float,
    available_memory_gb: float | None = None,
) -> int:
    """How many validation slots this host can carry, from its hardware and measured solo peak.

    When ``available_memory_gb`` (host free memory when the solo validation started) is known,
    memory slots are budgeted from ``min(memory_gb, available_memory_gb) - min_free_gb`` so
    resident OS, session and cell memory is not double-counted as available for validation slots.
    """
    budget_memory = (
        min(memory_gb, max(0.0, available_memory_gb))
        if available_memory_gb is not None
        else memory_gb
    )
    usable_memory = budget_memory - min_free_gb
    if cores <= 0 or usable_memory <= 0:
        return 1
    slot_memory = max(MIN_SLOT_MEMORY_GB, max(0.0, peak_memory_gb))
    by_memory = int(usable_memory // slot_memory)
    by_cores = cores // MIN_CORES_PER_SLOT
    return max(1, min(by_memory, by_cores, MAX_SUGGESTED_SLOTS))


def _non_negative_number(value: Any) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0:
        return float(value)
    return None


def _usable_drop(value: Any, limit_gb: float) -> float | None:
    """A host free-memory drop a machine slot may be budgeted from, rounded, or None: zero is no
    reading, and above ``limit_gb + MACHINE_OVERHEAD_GB`` it counts memory something else on the
    host took, which the machine alone cannot (lushly-dev/afd#4804)."""
    drop = _non_negative_number(value)
    if drop is None or round(drop, 2) <= 0 or drop > limit_gb + MACHINE_OVERHEAD_GB:
        return None
    return round(drop, 2)


def _prior_drops(measurement: dict[str, Any]) -> list[Any]:
    """The drops a machine measurement kept, oldest first: ``hostMemoryDrops``, or a measurement
    from before it kept a window (lushly-dev/afd#4804), its single ``hostMemoryDropGb``."""
    kept = measurement.get("hostMemoryDrops")
    if isinstance(kept, list):
        return kept
    single = measurement.get("hostMemoryDropGb")
    return [single] if single is not None else []


def estimated_slot_memory_gb(state: dict[str, Any]) -> float:
    """Memory budgeted for one validation slot: ``max(MIN_SLOT_MEMORY_GB, recorded peak)``."""
    measurement = state.get("lane", {}).get("hostMeasurement")
    peak = (
        _non_negative_number(measurement.get("peakMemoryGb"))
        if isinstance(measurement, dict)
        else None
    )
    return max(MIN_SLOT_MEMORY_GB, peak or 0.0)


def measured_suggested_slots(factory: Factory, state: dict[str, Any]) -> int | None:
    """Local ``suggestedSlots`` computed from ``lane.hostMeasurement`` and current host hardware
    and ``host.minFreeGb``, if at least one passed validation (solo in slot mode) has been
    recorded."""
    measurement = state.get("lane", {}).get("hostMeasurement")
    if not isinstance(measurement, dict):
        return None
    validations = measurement.get("validations")
    if not isinstance(validations, int) or isinstance(validations, bool) or validations <= 0:
        return None
    peak_gb = _non_negative_number(measurement.get("peakMemoryGb")) or 0.0
    available_gb = _non_negative_number(measurement.get("availableMemoryGb"))
    min_free = float(dials.value(state.get("dials") or {}, "host.minFreeGb"))
    try:
        cores = factory.world.machine.cores()
        memory_gb = round(float(factory.world.machine.memory_gb()), 1)
    except (WorldError, OSError, ValueError, KeyError, IndexError):
        cores, memory_gb = 0, 0.0
    if cores > 0 and memory_gb > 0:
        return suggest_slots(
            cores=cores,
            memory_gb=memory_gb,
            min_free_gb=min_free,
            peak_memory_gb=peak_gb,
            available_memory_gb=available_gb,
        )
    suggested = measurement.get("suggestedSlots")
    if isinstance(suggested, int) and not isinstance(suggested, bool) and suggested >= 1:
        return suggested
    return None


def local_host_ceiling(factory: Factory, state: dict[str, Any]) -> int:
    """This machine's current ``suggestedSlots`` from its published host record, capped by any
    lower local ``hostMeasurement`` (falling back to local/1 on origin fetch failure)."""
    ceiling, _ = slots_ceiling(
        factory,
        state,
        lane_host=factory.world.machine.alias(),
        fallback_on_error=True,
    )
    return ceiling


def slots_ceiling(
    factory: Factory,
    state: dict[str, Any] | None = None,
    *,
    lane_host: str | None = None,
    fallback_on_error: bool = False,
    remote_fallback: int = 1,
) -> tuple[int, str]:
    """The most validation slots the lane host can carry: its published ``suggestedSlots``,
    capped by any lower local ``hostMeasurement`` when queried on the lane host."""
    world = factory.world
    host = (
        lane_host if lane_host is not None else world.github.get_variable(LANE_HOST_VARIABLE)
    ) or world.machine.alias()
    # This machine's record may still be under its name until its next lane-host-probe.
    is_me = host in world.machine.names()
    local: int | None = None
    if is_me:
        local_state = factory.store.read() if state is None else state
        local = measured_suggested_slots(factory, local_state)
        if local is not None and local <= 1:
            return 1, host
    same = world.machine.names() if is_me else frozenset({host})
    try:
        all_records = world.git.host_records()
    except WorldError:
        if not fallback_on_error:
            raise
        if is_me:
            return (local if local is not None else 1), host
        return max(1, remote_fallback), host
    records = sorted(
        (record for record in all_records if record.id in same),
        key=lambda record: record.id != host,
    )
    published = max(1, records[0].suggested_slots) if records else 1
    ceiling = min(published, local) if local is not None else published
    return ceiling, host


def effective_slots(
    factory: Factory,
    state: dict[str, Any],
    *,
    lane_host: str | None = None,
) -> int:
    """Effective validation slot cap: ``min(lane.slots, host suggestedSlots)``."""
    configured = max(1, int(dials.value(state["dials"], "lane.slots")))
    if configured <= 1:
        return 1
    ceiling, _ = slots_ceiling(
        factory,
        state,
        lane_host=lane_host,
        fallback_on_error=True,
        remote_fallback=configured,
    )
    return max(1, min(configured, ceiling))


def local_measurement(factory: Factory, cores: int, memory_gb: float) -> tuple[bool, int] | None:
    """Suggested slots computed from local validation measurements (solo in slot mode), if
    any exist."""
    state = factory.store.read()
    measurement = state.get("lane", {}).get("hostMeasurement")
    if not isinstance(measurement, dict):
        return None
    validations = measurement.get("validations")
    if not isinstance(validations, int) or isinstance(validations, bool) or validations <= 0:
        return None
    peak_gb = _non_negative_number(measurement.get("peakMemoryGb")) or 0.0
    available_gb = _non_negative_number(measurement.get("availableMemoryGb"))
    min_free = float(dials.value(state.get("dials") or {}, "host.minFreeGb"))
    return True, suggest_slots(
        cores=cores,
        memory_gb=memory_gb,
        min_free_gb=min_free,
        peak_memory_gb=peak_gb,
        available_memory_gb=available_gb,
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


def update_measurement(  # noqa: PLR0913 - keyword-only host and run readings
    lane_state: dict[str, Any],
    *,
    cores: int,
    memory_gb: float,
    min_free_gb: float,
    peak_memory_gb: float | None = None,
    available_memory_gb: float | None = None,
    machine_memory_gb: float | None = None,
    host_drop_gb: float | None = None,
    at: str,
) -> int:
    """Fold one passed validation into ``lane_state['hostMeasurement']`` and return the resulting
    ``suggestedSlots``.

    With ``machine_memory_gb`` (the Loam OS machine's memory limit) the slot budget is that limit
    plus ``MACHINE_OVERHEAD_GB``, the current one rather than a ratchet, since it is configuration,
    capped at ``MACHINE_DROP_MARGIN`` times the highest of the latest ``MACHINE_DROP_WINDOW``
    usable ``host_drop_gb`` readings (how far host free memory fell while a machine ran alone,
    lushly-dev/afd#4761), kept in ``hostMemoryDrops``. A drop above the limit plus the overhead is
    not used, so one that counted other work on the host does not pin the budget, and the window
    lets an inflated reading that passed age out (lushly-dev/afd#4804). The window starts over
    when the limit grows.
    Otherwise ``peak_memory_gb`` is a solo slot process's measured drop, ratcheted up. A previous
    reading from the other mode is dropped, so a switch to machines does not keep a stale
    slot-mode peak in force (lushly-dev/afd#4716); ``availableMemoryGb``, a host reading, carries
    over. ``available_memory_gb`` is None for a run that overlapped another and so could not read
    the host's free memory alone."""
    mode = MACHINE_MODE if machine_memory_gb is not None else SLOT_MODE
    prev = lane_state.get("hostMeasurement")
    prev_dict = prev if isinstance(prev, dict) else {}
    same_mode = (prev_dict.get("mode") or SLOT_MODE) == mode
    prev_count = prev_dict.get("validations", 0) if same_mode else 0
    validations = (
        prev_count + 1
        if isinstance(prev_count, int) and not isinstance(prev_count, bool) and prev_count > 0
        else 1
    )
    max_drop: float | None = None
    drops: list[float] = []
    limit_gb = round(max(0.0, machine_memory_gb), 2) if machine_memory_gb is not None else None
    if limit_gb is not None:
        slot_peak = round(limit_gb + MACHINE_OVERHEAD_GB, 2)
        # A drop read on a smaller machine says nothing about a larger one: it carries over only
        # while the limit has not grown.
        prior_limit = _non_negative_number(prev_dict.get("machineMemoryGb")) if same_mode else None
        carried = (
            _prior_drops(prev_dict) if prior_limit is not None and limit_gb <= prior_limit else []
        )
        # Kept readings pass the same test as a new one, so a lowered limit or a reading kept
        # before the test existed (#4359's 18.56 GB on a 16 GB machine) drops out on its own.
        drops = [d for d in (_usable_drop(v, limit_gb) for v in carried) if d is not None]
        new_drop = _usable_drop(host_drop_gb, limit_gb)
        if new_drop is not None:
            drops.append(new_drop)
        drops = drops[-MACHINE_DROP_WINDOW:]
        if drops:
            max_drop = max(drops)
            slot_peak = min(slot_peak, round(max_drop * MACHINE_DROP_MARGIN, 2))
    else:
        prior = _non_negative_number(prev_dict.get("peakMemoryGb")) if same_mode else None
        prior_peak = prior or 0.0
        slot_peak = round(max(prior_peak, max(0.0, peak_memory_gb or 0.0)), 2)
    prior_avail = _non_negative_number(prev_dict.get("availableMemoryGb"))
    current_avail = (
        round(max(0.0, available_memory_gb), 2) if available_memory_gb is not None else None
    )
    # Record the latest solo start's available memory (not a one-way minimum ratchet), so
    # capacity recovers naturally when resident cells or sessions release memory.
    latest_avail = current_avail if current_avail is not None else prior_avail
    suggested = suggest_slots(
        cores=cores,
        memory_gb=memory_gb,
        min_free_gb=min_free_gb,
        peak_memory_gb=slot_peak,
        available_memory_gb=latest_avail,
    )
    measurement: dict[str, Any] = {
        "mode": mode,
        "validations": validations,
        "peakMemoryGb": slot_peak,
        "suggestedSlots": suggested,
        "updatedAt": at,
    }
    if limit_gb is not None:
        measurement["machineMemoryGb"] = limit_gb
        measurement["overheadGb"] = MACHINE_OVERHEAD_GB
        if max_drop is not None:
            measurement["hostMemoryDropGb"] = max_drop
            measurement["hostMemoryDrops"] = drops
    if latest_avail is not None:
        measurement["availableMemoryGb"] = latest_avail
    lane_state["hostMeasurement"] = measurement
    return suggested
