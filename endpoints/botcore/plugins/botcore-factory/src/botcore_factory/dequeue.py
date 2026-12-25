"""Stopping and dequeuing a branch's active validation cleanly.

Shared between ``lane-drop`` / ``cell-park`` (``cells.py``) and queue re-admission
(``queue._admit`` / ``handoff._admit_handoff_into_state``), so replacing a validating branch
follows the same stop, machine-destroy and validation-lock release path (#5960).
"""

from __future__ import annotations

import contextlib
import os
from typing import Any

from botcore_factory.lane_base import queue_ref_moved
from botcore_factory.lock import HostLock
from botcore_factory.runtime import Factory
from botcore_factory.validation_lock import parse_job_handle
from botcore_factory.world import WorldError


class ValidationStopUnconfirmed(Exception):
    """Raised when a running validation job or Loam OS run could not be confirmed stopped."""

    def __init__(self, branch: str, detail: str, *, slot: str | None = None) -> None:
        super().__init__(detail)
        self.branch = branch
        self.detail = detail
        self.slot = slot


def _stop_loam_os_run(
    host: Any,
    run_id: str,
    *,
    branch: str,
    slot: str | None,
    reason: str,
    confirm_stop: bool,
) -> tuple[bool, str]:
    """Stop one Loam OS run; returns ``(confirmed, detail)`` or raises when ``confirm_stop`` sees
    an outright stop failure (a ``stopUnconfirmed`` reply stays returnable so ``machine-destroy``
    can still confirm the container gone)."""
    try:
        stop_res = host.run_stop(run_id, reason=reason)
    except WorldError as exc:
        detail = f"Loam OS run-stop {run_id} failed: {exc}"
        if confirm_stop:
            raise ValidationStopUnconfirmed(branch, detail, slot=slot) from exc
        return False, detail
    run_obj = stop_res.data.get("run") if isinstance(stop_res.data.get("run"), dict) else {}
    flagged_unconfirmed = run_obj.get("stopUnconfirmed") is True
    if stop_res.error_code == "NOT_FOUND" or (
        stop_res.success and stop_res.data.get("stopped") is not False and not flagged_unconfirmed
    ):
        return True, ""
    if stop_res.success and stop_res.data.get("stopped") is not False and flagged_unconfirmed:
        return False, f"Loam OS run {run_id} stop was not confirmed"
    err = (
        ": ".join(p for p in (stop_res.error_code, stop_res.error_message) if p) or "stopped=False"
    )
    detail = f"Loam OS run-stop {run_id} failed ({err})"
    if confirm_stop:
        raise ValidationStopUnconfirmed(branch, detail, slot=slot)
    return False, detail


def _stop_loam_os_validation(
    factory: Factory,
    entry: dict[str, Any],
    *,
    branch: str,
    slot: str | None,
    reason: str,
    confirm_stop: bool,
) -> None:
    host = factory.world.loam_os
    if host is None:
        if confirm_stop:
            run_ref = entry.get("machineRun") or entry.get("run")
            raise ValidationStopUnconfirmed(
                branch,
                f"Loam OS run {run_ref} cannot be stopped: no Loam OS host is wired",
                slot=slot,
            )
        return
    from botcore_factory.lane_machine import destroy_machine, destruction_confirmed

    stop_confirmed, stop_detail = True, ""
    raw_run = str(entry.get("run") or "")
    fallback_run = raw_run.removeprefix("loam-os:") if raw_run.startswith("loam-os:") else ""
    run_id = str(entry.get("machineRun") or fallback_run)
    if run_id:
        stop_confirmed, stop_detail = _stop_loam_os_run(
            host,
            run_id,
            branch=branch,
            slot=slot,
            reason=reason,
            confirm_stop=confirm_stop,
        )
    machine_id = entry.get("machineId")
    if machine_id:
        if not confirm_stop:
            destroy_machine(factory.world, entry, reason=reason, force=True)
            return
        try:
            destroy_res = host.machine_destroy(str(machine_id), reason=reason, force=True)
        except WorldError as exc:
            raise ValidationStopUnconfirmed(
                branch,
                f"Loam OS machine-destroy {machine_id} failed: {exc}",
                slot=slot,
            ) from exc
        if not destruction_confirmed(destroy_res):
            err = (
                ": ".join(p for p in (destroy_res.error_code, destroy_res.error_message) if p)
                or "destroyed=False"
            )
            raise ValidationStopUnconfirmed(
                branch,
                f"Loam OS machine-destroy {machine_id} was not confirmed ({err})",
                slot=slot,
            )
        entry.pop("machineId", None)
        entry.pop("laneRuns", None)
    elif confirm_stop and not stop_confirmed:
        raise ValidationStopUnconfirmed(branch, stop_detail, slot=slot)


def _stop_entry_validation(
    factory: Factory,
    entry: dict[str, Any],
    *,
    reason: str,
    confirm_stop: bool,
) -> None:
    """Stop any active job or Loam OS run on ``entry`` and destroy its machine.

    When ``confirm_stop`` is True, raises :class:`ValidationStopUnconfirmed` instead of clearing
    the entry or its slot hold if the old validation cannot be confirmed stopped.
    """
    branch = str(entry["branch"])
    slot = str(entry["slot"]) if entry.get("slot") else None
    is_validating = entry.get("state") == "validating"
    run_handle = entry.get("run")
    is_loam_os = bool(entry.get("machineRun")) or str(run_handle or "").startswith("loam-os:")

    if is_validating and is_loam_os:
        _stop_loam_os_validation(
            factory, entry, branch=branch, slot=slot, reason=reason, confirm_stop=confirm_stop
        )
        return

    if run_handle and not str(run_handle).startswith("loam-os:"):
        handle = str(run_handle)
        try:
            factory.world.processes.kill(handle)
        except WorldError as exc:
            if confirm_stop:
                raise ValidationStopUnconfirmed(
                    branch, f"killing job {handle} failed: {exc}", slot=slot
                ) from exc
            raise
        if confirm_stop and is_validating:
            pid, started_at = parse_job_handle(handle)
            if pid is not None and factory.world.processes.alive(pid, started_at):
                raise ValidationStopUnconfirmed(
                    branch,
                    f"job {handle} (pid {pid}) could not be confirmed stopped",
                    slot=slot,
                )

    if entry.get("machineId"):
        from botcore_factory.lane_machine import destroy_machine

        destroy_machine(factory.world, entry, reason=reason, force=True)


def dequeue_branch(
    factory: Factory,
    state: dict[str, Any],
    branch: str,
    *,
    reason: str = "dropped",
    delete_queue_ref: bool = True,
    confirm_stop: bool = False,
) -> None:
    """Stop any running validation for ``branch``, optionally delete its queue refs, release its
    validation lock slots and remove it from ``queue`` and ``held``."""
    dropped_slots = [
        entry["slot"]
        for entry in state["queue"]
        if entry["branch"] == branch and entry.get("state") == "validating" and entry.get("slot")
    ]
    for entry in [*state["queue"], *state["held"]]:
        if entry["branch"] == branch:
            _stop_entry_validation(factory, entry, reason=reason, confirm_stop=confirm_stop)
            if delete_queue_ref:
                try:
                    factory.world.git.delete_queue_ref(branch, entry["head"])
                except WorldError as exc:
                    if not queue_ref_moved(exc):
                        raise
    if dropped_slots and factory.world.validation_lock is not None:
        lane_pid = state["lane"].get("pid")
        if lane_pid is None:
            holder = HostLock(
                factory.store.root.parent / "lane.lock", factory.world.processes
            ).live_holder()
            repo = factory.world.github.repository()
            if holder is not None and holder.get("repository") in (None, repo):
                lane_pid = holder.get("pid")
        if not isinstance(lane_pid, int) or isinstance(lane_pid, bool):
            lane_pid = os.getpid()
        with contextlib.suppress(WorldError):
            repo = factory.world.github.repository()
            for slot in dropped_slots:
                factory.world.validation_lock.release(f"slot:{slot}", repo, lane_pid)
    for listing in (state["queue"], state["held"]):
        listing[:] = [entry for entry in listing if entry.get("branch") != branch]
