"""Main's checkpoint build shares the coverage machine and host lock."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from botcore_factory import lane_machine as machines
from botcore_factory import loam_os
from botcore_factory.lane_base import LaneTrouble
from botcore_factory.world import WorldError

if TYPE_CHECKING:
    from botcore_factory.lane import Step


def has_headroom(
    status: dict[str, Any],
    repo: str,
    size: str | None,
    lane: dict[str, Any],
    reserve: float,
    slots: int,
    image: str | None = None,
) -> bool:
    """Require a completed build's low-water mark before overlapping lane slots."""
    config = loam_os.checkpoint_repository(status, repo, image)
    if not config or not config.get("checkpointSteps"):
        return False
    limit, cell = _limits(status, config, size)
    minimum = lane.get("checkpointMinFreeGb")
    return bool(
        limit
        and limit == lane.get("checkpointLimitGb")
        and cell
        and minimum is not None
        and minimum >= reserve + slots * limit + cell
    )


def _capacity(status: dict[str, Any]) -> int:
    maximum = (status.get("capacity") or {}).get("machines", {}).get("max")
    return maximum if isinstance(maximum, int) else 0


def _limits(
    status: dict[str, Any], config: dict[str, Any], size: str | None
) -> tuple[int | None, int | None]:
    limits = {s["name"]: s.get("memoryGb") for s in status.get("sizes", [])}
    default = limits.get(config.get("size"))
    return (limits.get(size) if size else default, limits.get("cell", default))


def _room(step: Step, status: dict[str, Any], config: dict[str, Any]) -> bool:
    limit, cell = _limits(status, config, step.config.machine_size)
    free = step._sample_free_memory()
    # This tick's launches may not yet be reflected in free memory.
    launching = sum(
        1
        for entry in step.state["queue"]
        if entry.get("state") == "validating" and entry.get("startedAt") == step.at
    )
    return bool(
        limit
        and cell
        and free is not None
        and free >= float(step.dial("host.minFreeGb")) + (1 + launching) * limit + cell
    )


def admit_branch(
    step: Step, entry: dict[str, Any], reserved: dict[str, Any] | None, *, release: bool = False
) -> bool:
    """Never borrow the cell's machine. Release a waiting pass before counting its slot."""
    build = step.lane.get("checkpointBuild")
    if not build:
        return True
    if not build.get("parallel") or build.get("cleanup") or build.get("copying"):
        return False
    host = machines.require_host(step.world)
    try:
        result = host.host_status()
    except WorldError as exc:
        step.actions.append(f"branch deferred during checkpoint: {exc}")
        return False
    status = result.data
    repo = machines._repo_key(step)
    config = loam_os.checkpoint_repository(status, repo, step.config.machine_image)
    if not result.success or not config or not _room(step, status, config):
        return False
    cap = min(int(step.dial("lane.slots")), int(build.get("slots", 0)), _capacity(status) - 2)
    if cap < 1 or not has_headroom(
        status,
        repo,
        step.config.machine_size,
        step.lane,
        float(step.dial("host.minFreeGb")),
        cap,
        step.config.machine_image,
    ):
        return False
    needed = branch_machines(step) + int(not entry.get("machineId"))
    releasing = bool(reserved and reserved.get("machineId"))
    if needed - int(releasing) > cap:
        return False
    if release and reserved and releasing:
        if not machines._destroy_or_hold(
            step, reserved, host, reserved["machineId"], "slot-released"
        ):
            return False
        reserved.pop("machineId")
    return True


def branch_machines(step: Step) -> int:
    """A refused start can leave a machine attached to a queued branch."""
    return sum(
        1
        for entry in step.state["queue"]
        if entry.get("machineId") or entry.get("state") == "validating"
    )


def start(step: Step) -> None:
    lane = step.lane
    pending = lane.get("checkpointPending", {})
    if (
        not step.config.machine_checkpoints
        or not machines.is_machine_mode(step.config)
        or lane.get("coverage")
        or lane.get("coveragePending")
        or lane.get("draining")
        # An unanswered branch allocation can already occupy a machine.
        or any(
            e.get("state") == "queued" and e.get("machineHoldSince") for e in step.state["queue"]
        )
        or step.coverage_owed()
        or step._blocked_on_host_lock is not None
    ):
        return
    if lane.get("checkpointCheckedAt") and step.minutes(lane["checkpointCheckedAt"]) < 1:
        return
    try:
        _schedule(step, pending)
    except WorldError as exc:
        lane["checkpointCheckedAt"] = step.at
        step.actions.append(f"checkpoint deferred: {exc}")


def _schedule(step: Step, pending: dict[str, Any]) -> None:
    lane = step.lane
    host = machines.require_host(step.world)
    repo = machines._repo_key(step)
    status = step.machine_status
    if not status:
        result = host.host_status()
        if not result.success:
            return
        status = result.data
    config = loam_os.checkpoint_repository(status, repo, step.config.machine_image)
    if (
        not config
        or not config.get("checkpointSteps")
        or config.get("base") != step.config.base_branch
    ):
        lane["checkpointCheckedAt"] = step.at
        return
    slots = int(step.dial("lane.slots"))
    parallel = (
        has_headroom(
            status,
            repo,
            step.config.machine_size,
            lane,
            float(step.dial("host.minFreeGb")),
            slots,
            step.config.machine_image,
        )
        and _capacity(status) >= slots + 2
        and _room(step, status, config)
    )
    active = [e for e in step.state["queue"] if e.get("state") == "validating"]
    if branch_machines(step) > (slots if parallel else 0):
        lane["checkpointCheckedAt"] = step.at
        return
    try:
        head = step.base_head(fresh=True)
    except LaneTrouble as exc:
        lane["checkpointCheckedAt"] = step.at
        step.actions.append(f"checkpoint deferred: {exc}")
        return
    if head in (lane.get("checkpointHead"), lane.get("checkpointFailedHead")):
        lane["checkpointCheckedAt"] = step.at
        return
    listed = host.checkpoint_list(repo)
    if not listed.success:
        return
    if any(
        c.get("current") and c.get("stale") is False and c.get("head") == head
        for c in listed.data["checkpoints"]
    ):
        lane["checkpointHead"] = head
        return
    lock = step.world.validation_lock
    if lock:
        blocker = lock.try_acquire("coverage", step.world.github.repository(), step.host_lock_pid())
        if blocker is not None:
            step._blocked_on_host_lock = blocker
            return
    build = pending if pending.get("main") == head else {}
    build.update(
        main=head,
        parallel=parallel,
        slots=slots,
        limitGb=_limits(status, config, step.config.machine_size)[0],
    )
    mid = machines.ensure_machine(
        step, build, branch=step.config.base_branch, newly_seated=True, ttl_minutes=360
    )
    if not mid:
        lane["checkpointPending"] = build
        return
    lane.pop("checkpointPending", None)
    lane["checkpointBuild"] = build
    build["cleanup"] = "start-failed"
    try:
        started = host.run_start(
            machine=mid, head=head, base=head, steps=config["checkpointSteps"], outputs=[]
        )
        if not started.success:
            lane["checkpointCheckedAt"] = step.at
            step.actions.append(f"checkpoint start failed: {started.error_code}")
            return
        build["machineRun"] = started.data["run"]["id"]
        build["lastMachinePollAt"] = step.at
        build.pop("cleanup")
        for entry in active:
            entry["validationConcurrent"] = True
        step.actions.append(f"building checkpoint on {head}")
    finally:
        if build.get("cleanup"):
            cleanup(step, build)


def cleanup(step: Step, build: dict[str, Any]) -> None:
    host = machines.require_host(step.world)
    if machines._destroy_or_hold(
        step, build, host, build["machineId"], "checkpoint-" + build["cleanup"]
    ):
        if build["cleanup"] == "lane-stop":
            step.lane["checkpointCheckedAt"] = step.at
        step.lane.pop("checkpointBuild")
        step.release_host_hold("coverage")


def poll(step: Step) -> None:
    build = step.lane.get("checkpointBuild")
    if not build:
        return
    if not step.config.machine_checkpoints:
        # Disabling checkpoints must still release a previously allocated machine.
        build["cleanup"] = "lane-stop"
    if build.get("cleanup"):
        cleanup(step, build)
        return
    if build.get("copying"):
        if machines._due_to_poll(step, build):
            _copy(step, build)
        return
    free = step._sample_free_memory()
    if free is None:
        build["interrupted"] = True
    else:
        build["minFreeGb"] = min(free, build.get("minFreeGb", free))
        if free < float(step.dial("host.minFreeGb")):
            step.lane.pop("checkpointMinFreeGb", None)
            build["parallel"] = False
            build["interrupted"] = True
    if build.get("parallel") or step._host_busy():
        build["interrupted"] = True
    if not machines._due_to_poll(step, build):
        build["sampled"] = True
        return
    host = machines.require_host(step.world)
    build["lastMachinePollAt"] = step.at
    try:
        result = host.run_get(build["machineRun"])
    except WorldError as exc:
        machines._hold_or_trouble(step, build, str(exc))
        return
    if not result.success and result.error_code != "NOT_FOUND":
        machines._hold_or_trouble(step, build, machines._result_detail(result))
        return
    build.pop("machineHoldSince", None)
    run = result.data.get("run", result.data)
    state = run.get("state", "lost")
    if state == "running" or run.get("ended") is False:
        build["sampled"] = True
        return
    if state == "passed" and not run.get("stopUnconfirmed"):
        build["copying"] = True
        _copy(step, build)
        return
    build["cleanup"] = state
    if (
        not run.get("stopUnconfirmed")
        and state in ("failed", "timed-out", "over-limit")
        and run.get("fault") not in ("host", "network")
    ):
        step.lane["checkpointFailedHead"] = build["main"]
    else:
        step.lane["checkpointCheckedAt"] = step.at
    step.actions.append(f"checkpoint build {state} on {build['main']}")
    cleanup(step, build)


def _copy(step: Step, build: dict[str, Any]) -> None:
    """Retry an unanswered idempotent copy without discarding the passed machine."""
    build["lastMachinePollAt"] = step.at
    try:
        saved = machines.require_host(step.world).checkpoint_create(build["machineId"])
    except WorldError as exc:
        machines._hold_or_trouble(step, build, str(exc))
        return
    if saved.retryable or saved.error_code in ("CHECKPOINT_IN_PROGRESS", "OUTCOME_UNKNOWN"):
        machines._hold_or_trouble(step, build, machines._result_detail(saved))
        return
    build.pop("machineHoldSince", None)
    build["cleanup"] = "passed" if saved.success else "refused"
    checkpoint = saved.data.get("checkpoint") or {}
    if (
        saved.success
        and checkpoint.get("current") is True
        and checkpoint.get("stale") is False
        and checkpoint.get("head") == build["main"]
    ):
        step.lane.pop("checkpointFailedHead", None)
        step.lane["checkpointHead"] = build["main"]
        step.actions.append(f"created checkpoint on {build['main']}")
        if build.get("sampled") and not build.get("interrupted"):
            step.lane["checkpointMinFreeGb"] = build["minFreeGb"]
            step.lane["checkpointLimitGb"] = build.get("limitGb")
    else:
        step.lane["checkpointCheckedAt"] = step.at
        step.actions.append(f"checkpoint refused: {saved.error_code or 'not-current'}")
    cleanup(step, build)
