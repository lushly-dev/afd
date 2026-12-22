"""The lane process: starting it, stopping it, running it, and noticing when it died.

``lane-start`` runs on the lane host only, with a free host-wide lock, ``required_check`` a
required check on main, the Node ``.nvmrc`` names installed and the toolchains the repository
pins, read on that Node as validation runs (its bin directory first on ``PATH``). It takes the
lock, starts
``python -m botcore_factory.lane_main`` detached (Windows: DETACHED_PROCESS |
CREATE_NEW_PROCESS_GROUP; POSIX: a new session) and hands the lock to it. On Windows a venv's
``python.exe`` is a launcher that runs the real interpreter as its child, so that child takes the
lock and the lane's pid over from its parent. The interpreter runs the loop (``run_loop``): it
resumes where the last one stopped (a branch that was validating goes back to the front; a PR
that merged meanwhile is landed), steps until asked to stop, then writes the run's summary and
releases the lock.

A dead lane cannot report itself, so ``lane-status`` and ``lane-wait`` check the lock's process
(``check_lane``) and raise ``lane-stopped`` when the lane state says running and no live
process holds the lock.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import sys
import threading
import time
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from botcore_factory import (
    dials,
    experience,
    lane_checkpoint,
    lane_machine,
    lane_readmission,
    loam_os,
    wake,
)
from botcore_factory.claims import format_time
from botcore_factory.lane import Step, step
from botcore_factory.lane_base import AT_THE_FRONT, LaneTrouble
from botcore_factory.lane_host import host_lock, ours
from botcore_factory.lock import LaneLocked
from botcore_factory.records import make
from botcore_factory.runtime import EXTERNAL, Factory, Refusal, call
from botcore_factory.state import StateLocked
from botcore_factory.status import compact_status
from botcore_factory.world import LANE_HOST_VARIABLE, GatewayError, WorldError, nvmrc_version

POLL_SECONDS = 5.0
HEARTBEAT_INTERVAL_SECONDS = 60.0
HEARTBEAT_HOST_ENV = "FACTORY_GATEWAY_HEARTBEAT_HOST"
LANE_MODULE = "botcore_factory.lane_main"
#: The file a lane process writes its output to (``lane_main --log``), for ``run_loop`` to record.
LANE_LOG_ENV = "BOTCORE_FACTORY_LANE_LOG"
_VERSION = re.compile(r"(\d+)\.(\d+)\.(\d+)")


def require_host(factory: Factory) -> str:
    world = factory.world
    host, me = world.github.get_variable(LANE_HOST_VARIABLE), world.machine.alias()
    if not host:
        raise Refusal(
            "HOST_NOT_SET",
            "No lane host is chosen for this repository",
            "lane-host-list shows the connected machines and which are ready; choose one with "
            "lane-host-set",
            recovery=call("lane-host-list"),
        )
    if host not in world.machine.names():
        raise Refusal(
            "NOT_LANE_HOST",
            f"The lane host is {host}, not this machine ({me})",
            f"Start the lane on {host}, or move it here with lane-host-set",
            recovery=EXTERNAL,
        )
    return me


def require_check(factory: Factory) -> None:
    if factory.trunk_mode:
        # Local Trunk retires GitHub branch-protection required_check for the lane's own landings.
        return
    name = factory.config.required_check
    if not name:
        raise Refusal(
            "REQUIRED_CHECK_MISSING",
            "The repository adapter names no required_check",
            "Set required_check under [plugins.factory] and make it a required check on the base "
            "branch: the lane merges on its own only while it is",
            recovery=EXTERNAL,
        )
    base = factory.config.base_branch
    required = factory.world.github.required_checks(base)
    if name not in required:
        raise Refusal(
            "REQUIRED_CHECK_MISSING",
            f"{name} is not a required check on {base} (required: {', '.join(required) or 'none'})",
            f"Make {name} a required status check on {base} (branch protection or a ruleset): "
            "the lane merges on its own only while it is",
            recovery=EXTERNAL,
        )


def pins(target: Path) -> dict[str, str]:
    """The toolchains the repository pins: ``packageManager`` exactly, ``engines.node`` as a
    lower bound. Other pins are not read yet."""
    try:
        package = json.loads((target / "package.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    found = {}
    manager = str(package.get("packageManager", ""))
    if "@" in manager:
        tool, version = manager.split("@", 1)
        found[tool] = "==" + version.split("+", 1)[0]
    node = str((package.get("engines") or {}).get("node", ""))
    if node.startswith(">="):
        found["node"] = node.replace(" ", "")
    return found


def _version(text: str | None) -> tuple[int, ...] | None:
    match = _VERSION.search(text or "")
    return tuple(int(part) for part in match.groups()) if match else None


def nvmrc_node(factory: Factory) -> tuple[str, str | None]:
    """The checkout's ``.nvmrc`` (empty without one) and the bin directory of the Node it names,
    found as validation finds it; None when that Node is not installed or ``.nvmrc`` is an
    alias."""
    try:
        spec = (factory.target / ".nvmrc").read_text(encoding="utf-8").strip()
    except OSError:
        return "", None
    if not spec or nvmrc_version(spec) is None:
        return spec, None
    return spec, factory.world.machine.node_bin(spec)


def _read_target_nvmrc(target: Path) -> str:
    try:
        return (target / ".nvmrc").read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _read_machine_host_status(factory: Factory, then: str) -> dict[str, Any]:
    host = factory.world.loam_os
    if host is None:
        raise Refusal(
            "HOST_UNAVAILABLE",
            "validate_in is 'machine', but no Loam OS host is configured",
            f"Configure machine_workspace or machine_url under [plugins.factory], then {then}",
            recovery=EXTERNAL,
        )
    try:
        res = host.host_status()
    except WorldError as exc:
        raise Refusal(
            "HOST_UNAVAILABLE",
            f"Loam OS host could not be reached: {exc}",
            f"Start the Loam OS service and check its status, then {then}",
            recovery=EXTERNAL,
        ) from exc
    if not res.success:
        hint = f" ({res.error_suggestion})" if res.error_suggestion else ""
        raise Refusal(
            "HOST_UNAVAILABLE",
            f"Loam OS host-status failed ({res.error_code}): {res.error_message}{hint}",
            f"Check the Loam OS service status, then {then}",
            recovery=EXTERNAL,
        )
    return res.data


def require_machine_host(factory: Factory, then: str) -> None:
    """Refuse ``lane-start``/``run_loop`` unless the Loam OS host is up, has capacity for
    the slots, a cell and any parallel build, and its image satisfies the repository's pins."""
    status = _read_machine_host_status(factory, then)
    state = factory.store.read()
    slots = int(dials.value(state["dials"], "lane.slots"))
    repo_key = loam_os.repository_name(factory.config, factory.world.github.repository())
    parallel = factory.config.machine_checkpoints and lane_checkpoint.has_headroom(
        status,
        repo_key,
        factory.config.machine_size,
        state["lane"],
        float(dials.value(state["dials"], "host.minFreeGb")),
        slots,
        factory.config.machine_image,
    )
    minimum = slots + 1 + int(parallel)
    cap_problem = loam_os.host_capacity_problem(status, slots, checkpoint=parallel)
    if cap_problem:
        raise Refusal(
            "HOST_CAPACITY_TOO_LOW",
            cap_problem,
            f"Check capacity.machines.max or lower lane.slots, then {then}",
            recovery=EXTERNAL,
            requiredSlots=slots,
            minimumMachines=minimum,
        )
    spec = _read_target_nvmrc(factory.target)
    if spec and nvmrc_version(spec) is None:
        raise Refusal(
            "NODE_UNPINNED",
            f"The repository's .nvmrc names {spec!r}, an alias the lane does not resolve",
            f"Pin a version number in .nvmrc (such as 26), then {then}",
            recovery=EXTERNAL,
            nvmrc=spec,
        )
    mismatches = loam_os.machine_toolchain_mismatches(
        status,
        repo_key,
        nvmrc=spec,
        package_pins=pins(factory.target),
        image_override=factory.config.machine_image,
    )
    if mismatches:
        raise Refusal(
            "TOOLCHAIN_MISMATCH",
            f"The Loam OS image toolchains differ from the repository's pins: "
            f"{'; '.join(mismatches)}",
            f"Update the Loam OS image (or machine_image), then {then}",
            recovery=EXTERNAL,
            mismatches=mismatches,
        )


def toolchain_mismatches(factory: Factory) -> list[str]:
    """The pins this machine (or Loam OS image when ``validate_in = 'machine'``) misses, read as
    validation runs: on the ``.nvmrc`` Node, with its bin directory first on ``PATH``, so ``node``
    and the ``pnpm`` found there are the ones a validation job runs (lushly-dev/afd#1352).
    Without ``.nvmrc``, the host's ``PATH``."""
    if lane_machine.is_machine_mode(factory.config):
        host = factory.world.loam_os
        if host is None:
            return ["Loam OS host is not configured"]
        try:
            res = host.host_status()
        except WorldError as exc:
            return [f"Loam OS host unavailable: {exc}"]
        if not res.success:
            return [f"Loam OS host-status failed: {res.error_code} {res.error_message}".strip()]
        repo_key = loam_os.repository_name(factory.config, factory.world.github.repository())
        return loam_os.machine_toolchain_mismatches(
            res.data,
            repo_key,
            nvmrc=_read_target_nvmrc(factory.target),
            package_pins=pins(factory.target),
            image_override=factory.config.machine_image,
        )
    spec, node = nvmrc_node(factory)
    rules = pins(factory.target)
    problems = []
    if spec and node is None:
        why = "an alias" if nvmrc_version(spec) is None else "not installed"
        problems.append(f"node {spec} from .nvmrc ({why})")
        rules.pop("node", None)  # Not the Node validation would run on.
    path = [node] if node else []
    for tool, rule in rules.items():
        have = factory.world.machine.tool_version(tool, path)
        want = _version(rule)
        got = _version(have)
        if got is None:
            problems.append(f"{tool} {rule} (not installed)")
        elif want is not None and (
            (rule.startswith("==") and got != want) or (rule.startswith(">=") and got < want)
        ):
            problems.append(f"{tool} {rule} (have {have})")
    return problems


def require_toolchains(factory: Factory, then: str) -> None:
    """Refuse unless the ``.nvmrc`` Node is installed and the toolchains meet the pins."""
    if lane_machine.is_machine_mode(factory.config):
        require_machine_host(factory, then)
        return
    spec, node = nvmrc_node(factory)
    if spec and nvmrc_version(spec) is None:
        raise Refusal(
            "NODE_UNPINNED",
            f"The repository's .nvmrc names {spec!r}, an alias the lane does not resolve",
            f"Pin a version number in .nvmrc (such as 26), then {then}",
            recovery=EXTERNAL,
            nvmrc=spec,
        )
    if spec and node is None:
        raise Refusal(
            "NODE_MISSING",
            f"Node {spec}, which the repository's .nvmrc names, is not installed on this machine",
            f"Install it with `fnm install {spec}` (or `nvm install {spec}`), then {then}",
            recovery=EXTERNAL,
            nvmrc=spec,
        )
    mismatches = toolchain_mismatches(factory)
    if mismatches:
        raise Refusal(
            "TOOLCHAIN_MISMATCH",
            f"This machine's toolchains differ from the repository's pins: {'; '.join(mismatches)}",
            f"Install the pinned versions{f' for Node {spec}' if spec else ''}, then {then}",
            recovery=EXTERNAL,
            mismatches=mismatches,
        )


def new_run(state: dict[str, Any], at: str) -> str:
    numbers = [
        int(m[1]) for r in state["runs"] if (m := re.fullmatch(r"run-(\d+)", str(r.get("id"))))
    ]
    number = max([state.get("runSeq", 0), *numbers]) + 1
    state["runSeq"] = number
    run_id = f"run-{number}"
    state["runs"].append({"id": run_id, "startedAt": at})
    return run_id


def _now(factory: Factory) -> str:
    return format_time(factory.world.clock.now())


def lane_start(factory: Factory) -> dict[str, Any]:
    me = require_host(factory)
    lock = host_lock(factory)
    live = lock.live_holder()
    if live is not None:
        raise Refusal(
            "LANE_LOCKED",
            f"A lane already runs on this machine: pid {live.get('pid')} for "
            f"{live.get('repository', 'a repository')}",
            "Stop it with lane-stop first; lane-status says what it is doing",
            recovery=call("lane-stop", then_retry=True),
        )
    require_check(factory)
    require_toolchains(factory, "lane-start again")
    repository = factory.world.github.repository()
    target = str(factory.target)
    with factory.store.update("lane-start") as state:
        try:
            lock.acquire(os.getpid(), repository=repository)
        except LaneLocked as locked:
            raise Refusal(
                "LANE_LOCKED",
                f"A lane already runs here: {locked}",
                "Stop it with lane-stop first",
                recovery=call("lane-stop", then_retry=True),
            ) from locked
        log = str(factory.store.root / "lane.log")
        try:
            pid = factory.world.processes.start_detached(
                [sys.executable, "-m", LANE_MODULE, "--target", target, "--log", log],
                cwd=target,
                log=log,
            )
        except WorldError as exc:
            lock.release(os.getpid())
            raise Refusal(
                "START_FAILED",
                f"The lane process did not start: {exc}",
                "Check the Python environment botcore-factory is installed in",
                recovery=EXTERNAL,
            ) from exc
        lock.hand_over(pid)
        at = _now(factory)
        run_id = new_run(state, at)
        state["lane"].update(
            running=True,
            pid=pid,
            runId=run_id,
            startedAt=at,
            stopRequested=None,
            paused=False,
            pauseReason=None,
            log=log,
        )
        factory.store.append_record(make("run-started", at, run_id, host=me))
    return {"running": True, "runId": run_id, "pid": pid}


def _end_run(
    factory: Factory, state: dict[str, Any], reason: str, *, kill: bool, pid: int | None
) -> None:
    """Close the run: with ``kill``, requeue what was validating and kill those jobs (plus any
    running coverage job); without (a status read), leave them to the next lane's ``resume``.
    Write the summary, release the lock ``pid`` held."""
    lane, at = state["lane"], _now(factory)
    release_pid = pid if pid is not None else lane.get("pid")
    if kill:
        if lane_machine.is_machine_mode(factory.config):
            lane_machine.stop_active_runs(factory, state)
        cleanup = Step(factory, state)
        for entry in reversed([e for e in state["queue"] if e.get("state") == "validating"]):
            cleanup.requeue(entry, "restart")
        cov = lane.pop("coverage", None)
        if isinstance(cov, dict) and cov.get("run") and not str(cov["run"]).startswith("loam-os:"):
            with contextlib.suppress(WorldError):
                factory.world.processes.kill(cov["run"])
        if release_pid is not None and factory.world.validation_lock is not None:
            with contextlib.suppress(WorldError):
                repo = factory.world.github.repository()
                factory.world.validation_lock.reconcile(repo, int(release_pid), [])
                factory.world.validation_lock.withdraw_waiter(repo, int(release_pid))
    run_id = lane.get("runId")
    if run_id:
        factory.store.append_record(make("run-stopped", at, run_id, reason=reason))
        run = next((r for r in state["runs"] if r.get("id") == run_id), None)
        if run is not None:
            run.update(
                factory.store.summarize_run(run_id, run.get("startedAt"), at),
                stoppedAt=at,
            )
            run["digest"] = experience.write_digest(
                factory.store.root, run_id, run.get("experiences") or [], at
            )
    experience.prune_old_runs(
        factory.store.root, state, experience.keep_days(state), factory.world.clock.now()
    )
    lane.pop("waitingOnHostLock", None)
    lane.update(running=False, pid=None, stopRequested=None)
    if pid is not None:
        host_lock(factory).release(pid)


#: How long ``lane-stop`` waits for the lane to end on SIGTERM before it kills the lane's tree.
#: Under systemd a main process killed by SIGKILL leaves the unit failed (lushly-dev/afd#4627).
LANE_STOP_GRACE_SECONDS = 10.0


def lane_stop(factory: Factory, force: bool) -> dict[str, Any]:
    lock = host_lock(factory)
    holder = lock.live_holder()
    foreign = holder is not None and not ours(factory, holder)
    if foreign:
        holder = None  # Another repository's lane: never this command's to stop or unlock.
    with factory.store.update("lane-stop") as state:
        validating = [e["branch"] for e in state["queue"] if e.get("state") == "validating"]
        finishing = [*validating, *(["coverage"] if state["lane"].get("coverage") else [])]
        if state["lane"].get("checkpointBuild"):
            finishing.append("checkpoint")
        if holder is not None and finishing and not force:
            state["lane"]["stopRequested"] = "after-validation"
            return {"running": True, "stopping": True, "finishing": finishing}
        pid = holder.get("pid") if holder is not None else None
        if (
            holder is not None
            and pid is not None
            and not factory.world.processes.terminate(
                pid, holder.get("startedAt"), grace=LANE_STOP_GRACE_SECONDS
            )
        ):
            raise Refusal(
                "LANE_LOCKED",
                f"The lane process (pid {holder['pid']}) could not be confirmed as the one "
                "that took the lock, so it was not stopped",
                "Stop it from its own machine, or check the pid by hand",
                recovery=EXTERNAL,
            )
        stopped_state: dict[str, Any] | None = None
        if state["lane"].get("running") or holder is not None:
            pid = holder.get("pid") if holder else None if foreign else state["lane"].get("pid")
            _end_run(
                factory, state, "forced" if force and finishing else "stopped", kill=True, pid=pid
            )
            stopped_state = {
                "queue": list(state["queue"]),
                "lane": dict(state["lane"]),
            }
    if stopped_state is not None:
        _HeartbeatReporter().maybe_send(factory, stopped_state, running=False, force=True)
    return {"running": False}


def check_lane(factory: Factory) -> None:
    """Raise ``lane-stopped`` when the state says running but this repository's lane process is
    gone. A status read only marks the lane stopped: it kills nothing."""
    if not factory.store.read()["lane"].get("running"):
        return
    holder = host_lock(factory).live_holder()
    if holder is not None and (holder.get("pid") is None or ours(factory, holder)):
        return
    with factory.store.update("lane-stopped") as state:
        lane = state["lane"]
        if not lane.get("running"):
            return
        # A lane an older lane-start started recorded no log key: its output is in lane.log.
        pid, log = lane.get("pid"), lane.get("log", str(factory.store.root / "lane.log"))
        _end_run(factory, state, "died", kill=False, pid=pid if holder is None else None)
        gone = f"The lane process{f' (pid {pid})' if pid else ''} is gone"
        Step(factory, state).event(
            "lane-stopped",
            # The log the lane recorded: lane-start's lane.log, or the file a launcher named
            # with lane_main --log. A lane whose output went elsewhere names none.
            detail=f"{gone}; read its log" if log else f"{gone}; it recorded no log file",
            logPath=log,
        )


def resume(factory: Factory) -> list[str]:
    """Take up where the last lane stopped: validations go back to the front (behind a branch
    already merging), their orphaned jobs (and any orphaned coverage job) killed when pid and
    start time still match, and a PR that merged meanwhile is landed, one that waited in GitHub's
    merge queue included (the first step reads a queued one that has not merged)."""
    with factory.store.update("lane resume") as state:
        resumed = Step(factory, state)
        receipt = lane_readmission.reconcile(resumed)
        if receipt is not None and receipt["outcome"] == "uncertain":
            return resumed.actions
        machine_mode = lane_machine.is_machine_mode(factory.config)
        if machine_mode:
            deferred = state["lane"].pop("checkpointCleanup", None)
            if deferred:
                state["lane"]["checkpointBuild"] = deferred
            lane_machine.adopt_on_resume(factory, state, resumed.actions)
        else:
            build = state["lane"].pop("checkpointBuild", None)
            if build:
                # Slot mode has no host client. Keep the ID until machine mode resumes.
                state["lane"]["checkpointCleanup"] = {
                    "machineId": build["machineId"],
                    "cleanup": "lane-stop",
                }
            state["lane"].pop("checkpointPending", None)
        for entry in reversed([e for e in state["queue"] if e.get("state") == "validating"]):
            if machine_mode and entry.get("machineRun"):
                continue  # Adopted via machine-get; do not stop in-flight Loam OS runs.
            resumed.requeue(entry, "restart")  # Kills its job: never two in one slot.
        cov = state["lane"].get("coverage")
        if not (machine_mode and isinstance(cov, dict) and cov.get("machineRun")):
            cov = state["lane"].pop("coverage", None)
            if (
                isinstance(cov, dict)
                and cov.get("run")
                and not str(cov["run"]).startswith("loam-os:")
            ):
                with contextlib.suppress(WorldError):
                    factory.world.processes.kill(cov["run"])
        state["lane"].pop("waitingOnHostLock", None)
        # Publish the status again, so it names this host even if the lane moved away and back.
        state["lane"]["handoffStatusDigest"] = "lane-started"
        if factory.world.validation_lock is not None:
            with contextlib.suppress(WorldError):
                repo = factory.world.github.repository()
                pid = resumed.host_lock_pid()
                active = [
                    f"slot:{entry['slot']}"
                    for entry in state["queue"]
                    if entry.get("state") == "validating" and entry.get("slot")
                ]
                if state["lane"].get("coverage") or state["lane"].get("checkpointBuild"):
                    active.append("coverage")
                factory.world.validation_lock.reconcile(repo, pid, active)
                factory.world.validation_lock.withdraw_waiter(repo, pid)
        for entry in [e for e in state["queue"] if e.get("state") in AT_THE_FRONT]:
            with contextlib.suppress(WorldError, LaneTrouble):
                # Read and finalize again on the first step if GitHub or the gateway is down.
                progress = factory.world.github.merge_progress(entry["pr"])
                if progress.state == "MERGED":
                    resumed.land(entry, merged_head=progress.head)
        return resumed.actions


def started_by_parent(factory: Factory, state: dict[str, Any], holder: dict[str, Any]) -> bool:
    """Whether lane-start handed this repository's lock to this process's parent (a launcher)."""
    parent = os.getppid()
    return (
        holder.get("pid") == parent
        and holder.get("pid") != os.getpid()
        and ours(factory, holder)
        and state["lane"].get("running") is True
        and state["lane"].get("pid") == parent
    )


def post_events(factory: Factory) -> list[str]:
    """After a step, outside the state lock: post open events to the foreman's webhook
    (``wake``). Nothing the webhook does stops the lane: an unexpected failure is written to
    the lane's output by kind only, since its message could carry the webhook's URL."""
    try:
        lines = wake.deliver(factory, lambda: compact_status(factory))
    except Exception as exc:  # noqa: BLE001 - the lane outlives any webhook trouble
        lines = [f"webhook delivery failed: {type(exc).__name__}"]
    for line in lines:
        if line.startswith("webhook failed") or line.startswith("webhook delivery"):
            sys.stderr.write(f"botcore-factory lane: {line}\n")
    return lines


def _heartbeat_host(factory: Factory) -> str:
    return (os.environ.get(HEARTBEAT_HOST_ENV) or "").strip() or factory.world.machine.alias()


_KNOWN_HEARTBEAT_CODES = frozenset(
    {
        "GATEWAY_UNAVAILABLE",
        "UNAUTHORIZED",
        "FORBIDDEN",
        "HOST_NOT_TOKEN_S",
        "RATE_LIMITED",
        "VALIDATION_ERROR",
        "REPO_NOT_ALLOWED",
        "GITHUB_UNAVAILABLE",
    }
)


def _heartbeat_error_tag(exc: Exception) -> str:
    if isinstance(exc, GatewayError):
        return exc.code if exc.code in _KNOWN_HEARTBEAT_CODES else "GATEWAY_ERROR"
    return type(exc).__name__


class _HeartbeatReporter:
    """Periodic, thread-safe, non-fatal ``lane-heartbeat`` reporter on ``/heartbeat``."""

    def __init__(self, interval_seconds: float = HEARTBEAT_INTERVAL_SECONDS) -> None:
        self._interval = interval_seconds
        self._lock = threading.Lock()
        self._last_sent_at: datetime | None = None
        self._retry_after: datetime | None = None
        self._last_queued: int | None = None
        self._last_merge_at: str | None = None
        self._reported_active = False
        self._last_error: str | None = None

    def maybe_send(
        self,
        factory: Factory,
        state: dict[str, Any],
        *,
        running: bool,
        force: bool = False,
    ) -> bool:
        with self._lock:
            now = factory.world.clock.now()
            queued = len(state.get("queue") or [])
            raw_merge = (state.get("lane") or {}).get("lastMergeAt")
            last_merge_at = str(raw_merge) if isinstance(raw_merge, str) and raw_merge else None
            if not force and running:
                # After an outage, hold retries until the full interval elapses even if queue
                # depth changes; during healthy operation, depth/merge changes report immediately.
                if self._retry_after is not None and now < self._retry_after:
                    return False
                if (
                    self._retry_after is None
                    and self._last_sent_at is not None
                    and (now - self._last_sent_at).total_seconds() < self._interval
                    and queued == self._last_queued
                    and last_merge_at == self._last_merge_at
                ):
                    return False
            try:
                sent = factory.world.github.lane_heartbeat(
                    _heartbeat_host(factory), running, queued, last_merge_at
                )
            except Exception as exc:  # noqa: BLE001 - heartbeat trouble never stops the lane
                self._retry_after = now + timedelta(seconds=self._interval)
                tag = _heartbeat_error_tag(exc)
                if tag != self._last_error:
                    self._last_error = tag
                    sys.stderr.write(f"botcore-factory lane: heartbeat failed ({tag})\n")
                return False
            if not sent:
                return False
            self._retry_after = None
            self._last_sent_at = now
            self._last_queued = queued
            self._last_merge_at = last_merge_at
            self._last_error = None
            if running and not self._reported_active:
                self._reported_active = True
                sys.stderr.write("botcore-factory lane: heartbeat: reporting to the gateway\n")
            return True


def _run_fixture_steps(factory: Factory, steps: int) -> dict[str, Any]:
    count = 0
    while count < steps:
        step(factory, poll_inbox=(count % 6 == 0))
        count += 1
        post_events(factory)
        if not factory.store.read()["lane"].get("running"):
            break
    final_state = factory.store.read()
    return {
        "running": bool(final_state["lane"].get("running")),
        "steps": count,
        "runId": final_state["lane"].get("runId"),
    }


def _readmit(factory: Factory, state: dict[str, Any], event: str) -> dict[str, Any]:
    """One isolated step under the same locks as the loop, with no other queue work."""
    lock, pid = host_lock(factory), os.getpid()
    lock.acquire(pid, repository=factory.world.github.repository())
    try:
        receipt = lane_readmission.request(Step(factory, state), event)
        return {"steps": 1, "running": False, "readmission": receipt}
    finally:
        lock.release(pid)


def run_loop(  # noqa: PLR0913 - keyword-only loop and heartbeat options
    factory: Factory,
    *,
    steps: int | None = None,
    readmit_event: str | None = None,
    sleep: Callable[[float], None] = time.sleep,
    poll: float = POLL_SECONDS,
    heartbeat_interval: float = HEARTBEAT_INTERVAL_SECONDS,
    background_heartbeat: bool | None = None,
) -> dict[str, Any]:
    """The lane in this process: until asked to stop (or for ``steps`` steps). It refuses on the
    same grounds as lane-start."""
    me = require_host(factory)
    require_check(factory)
    require_toolchains(factory, "start the lane again")
    lock = host_lock(factory)
    fixture_step = False
    with factory.store.update("lane-run") as state:
        # Under the state lock, so a lane-start still handing the lock over has finished.
        holder, pid = lock.live_holder(), os.getpid()
        try:
            log = os.environ.get(LANE_LOG_ENV) or None
            if readmit_event is not None:
                return _readmit(factory, state, readmit_event)
            if holder is None:
                lock.acquire(pid, repository=factory.world.github.repository())
                at = _now(factory)
                run_id = new_run(state, at)
                state["lane"].update(running=True, pid=pid, runId=run_id, startedAt=at, log=log)
                factory.store.append_record(make("run-started", at, run_id, host=me))
            elif (
                factory.trunk_mode
                and steps is not None
                and holder.get("fixture") is True
                and ours(factory, holder)
            ):
                # Scenario fixtures seed an already-running trunk lane and drive it with
                # bounded ``lane-run(steps=N)`` calls while keeping that run active.
                fixture_step = True
            elif started_by_parent(factory, state, holder):
                # A Windows venv's python.exe is a launcher that runs the interpreter as its
                # child: lane-start handed the lock to the launcher, so the interpreter takes it.
                lock.hand_over(pid, from_pid=holder["pid"])
                state["lane"]["pid"] = pid
                if log:
                    state["lane"]["log"] = log
            elif holder.get("pid") != pid:
                raise LaneLocked(holder)
        except LaneLocked as locked:
            raise Refusal(
                "LANE_LOCKED",
                f"A lane already runs here: {locked}",
                "Stop it with lane-stop first",
                recovery=call("lane-stop", then_retry=True),
            ) from locked
    if fixture_step:
        return _run_fixture_steps(factory, steps or 0)
    resume(factory)
    heartbeat = _HeartbeatReporter(interval_seconds=heartbeat_interval)
    latest_state: list[dict[str, Any]] = [factory.store.read()]
    heartbeat.maybe_send(factory, latest_state[0], running=True, force=True)
    use_bg = (poll > 0) if background_heartbeat is None else background_heartbeat
    stop_heartbeat = threading.Event()
    bg_thread: threading.Thread | None = None
    if use_bg:

        def _beat_worker() -> None:
            wait_step = max(0.01, min(heartbeat_interval, 15.0))
            while not stop_heartbeat.wait(wait_step):
                heartbeat.maybe_send(factory, latest_state[0], running=True)

        bg_thread = threading.Thread(
            target=_beat_worker, name="botcore-factory-heartbeat", daemon=True
        )
        bg_thread.start()
    count = 0
    try:
        while True:
            try:
                # An uncertain send deferred startup cleanup. Finish it before ordinary work.
                if any(e.get("readmission") for e in latest_state[0]["queue"]):
                    resume(factory)
                else:
                    # Poll the hand-off inbox on the first tick and every sixth tick.
                    step(factory, poll_inbox=(count % 6 == 0))
            except StateLocked:
                heartbeat.maybe_send(factory, latest_state[0], running=True)
                sleep(poll)  # A command is writing the state: the next step reads it.
                continue
            count += 1
            post_events(factory)
            state = factory.store.read()
            latest_state[0] = state
            heartbeat.maybe_send(factory, state, running=True)
            lane = state["lane"]
            busy = any(e.get("state") == "validating" for e in state["queue"]) or bool(
                lane.get("coverage") or lane.get("checkpointBuild")
            )
            if lane.get("stopRequested") and not busy:
                break
            if not lane.get("running"):
                break
            if steps is not None and count >= steps:
                break
            sleep(poll)
    finally:
        stop_heartbeat.set()
        if bg_thread is not None:
            bg_thread.join(timeout=2.0)
    with factory.store.update("lane end") as state:
        if state["lane"].get("running"):
            _end_run(factory, state, "stopped", kill=True, pid=os.getpid())
    final_state = factory.store.read()
    heartbeat.maybe_send(factory, final_state, running=False, force=True)
    return {"running": False, "steps": count, "runId": final_state["lane"].get("runId")}
