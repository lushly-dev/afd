"""Lane orchestration for ``validate_in = "machine"`` (Loam OS M1 step 11, lushly-dev/afd#2923).

Encapsulates machine lifecycle, answer-table handling, slower polling cadence, restart adoption,
coverage-in-machine, and repeated ``checkout-failed`` loop protection so the core lane loop stays
small and ``validate_in = "slot"`` behavior remains unchanged.
"""

from __future__ import annotations

import contextlib
from typing import TYPE_CHECKING, Any

from botcore_factory import job, loam_os
from botcore_factory.claims import parse_time
from botcore_factory.lane_base import INFRASTRUCTURE, LaneTrouble, StepBase, first_lines
from botcore_factory.world import HostCallResult, LoamOsHost, World, WorldError

if TYPE_CHECKING:
    from botcore_factory.lane import Step
    from botcore_factory.runtime import Factory

#: Minimum seconds between Loam OS ``run-get`` polls (slower than the 5 s loop beat).
MACHINE_POLL_SECONDS = 15.0
#: Maximum minutes a branch may wait on ``HOST_FULL`` / ``*_UNAVAILABLE`` before ``lane-error``.
MACHINE_HOLD_TIMEOUT_MINUTES = 30.0
#: Pause with ``lane-error`` after this many ``lost`` runs with ``reason == "checkout-failed"``
#: for the same ``(branch, head)`` (lushly-dev/afd#2923, #3347).
MAX_CHECKOUT_FAILED_RETRIES = 2
#: Eject after this many memory stops at the same ``head``: the first holds the branch
#: and pauses the lane, since the stop may be the lane size's limit and not the branch's fault
#: (a branch near the limit is held rather than ejected); the second, after the operator raised
#: the size or chose to resume, is the branch's, so a branch that always needs more cannot
#: hold the lane in a loop. The count is kept per head, not per ``head@base``: the lane stays
#: paused until resumed, ``main`` usually moves meanwhile, and a branch's memory barely depends
#: on the base (lushly-dev/afd#4524).
MAX_MEMORY_STOPS = 2
#: Lines asked of each ``run-log`` page: the host's most (``PAGE_MAX`` in loam-os's runs.rs).
RUN_LOG_PAGE_LINES = 1_000
#: The most ``run-log`` pages the lane reads of one step, so a host whose cursor never ends
#: pauses the lane instead of holding a step for ever: 10 million lines.
RUN_LOG_MAX_PAGES = 10_000
#: The entry's hold while the host cannot give a passed run's validate log: kept apart from
#: ``machineHoldSince``, which each answered ``run-get`` clears.
LOG_HOLD = "machineLogHoldSince"
#: The entry's hold while ``machine-destroy`` cannot confirm a cancelled/lost run's container
#: gone: kept apart from ``machineHoldSince``, which each answered ``run-get`` clears (#5960).
DESTROY_HOLD = "machineDestroyHoldSince"
#: The ``run-log`` warning that the host's retention removed the log (``host-prune``).
LOG_EXPIRED = "LOG_EXPIRED"

_HOLD_CODES = frozenset(
    {"HOST_FULL", "POLICY_CONFLICT", "RUNTIME_UNAVAILABLE", "JOURNAL_UNAVAILABLE"}
)
_CONFIG_CODES = frozenset(
    {"IMAGE_UNKNOWN", "SIZE_UNKNOWN", "POLICY_UNKNOWN", "REPOSITORY_NOT_ALLOWED"}
)


def validation_command(step: StepBase, entry: dict[str, Any]) -> list[str]:
    """The command the entry's validation ran: ``revalidate``, its template with
    ``{carry_from}`` filled in, when it carried from an earlier pass (lushly-dev/afd#4789)."""
    if entry.get("carryFrom") and step.config.revalidate_command:
        return [
            part.replace("{carry_from}", str(entry["carryFrom"]))
            for part in step.config.revalidate_command
            if part != "{moved}"  # The files themselves: validation-started counts them.
        ]
    return list(step.config.validate_command or [])


def is_machine_mode(config: Any) -> bool:
    """Whether ``[plugins.factory]`` routes validation and coverage to a Loam OS host."""
    return getattr(config, "validate_in", "slot") == "machine"


def require_host(world: World) -> LoamOsHost:
    """Return the configured :class:`LoamOsHost`, or raise :class:`LaneTrouble`."""
    host = world.loam_os
    if host is None:
        raise LaneTrouble(
            "validate_in is 'machine', but no Loam OS host is wired on this world; "
            "configure machine_workspace or machine_url under [plugins.factory]"
        )
    return host


def _repo_key(step: Step) -> str:
    return loam_os.repository_name(step.config, step.world.github.repository())


def _hold_or_trouble(
    step: Step, holder: dict[str, Any], detail: str, *, key: str = "machineHoldSince"
) -> None:
    """Hold ``holder`` on transient host unavailability, pausing with ``lane-error`` past limit."""
    since = holder.get(key)
    if not since:
        holder[key] = step.at
        step.actions.append(f"holding on Loam OS host: {detail}")
        return
    limit = min(MACHINE_HOLD_TIMEOUT_MINUTES, float(step.dial("lane.checkTimeoutMinutes")))
    if step.minutes(since) > limit:
        holder.pop(key, None)
        raise LaneTrouble(
            f"Loam OS host stayed unavailable/full for over {limit:g} minutes ({detail}); "
            "check `loam-os host-status`, then lane-resume"
        )
    step.actions.append(f"holding on Loam OS host: {detail}")


def _result_detail(res: HostCallResult) -> str:
    parts = [p for p in (res.error_code, res.error_message) if p]
    return ": ".join(parts) or "unknown host refusal"


def destroy_machine(
    world: World, holder: dict[str, Any], *, reason: str, force: bool = True
) -> None:
    """Destroy any Loam OS machine attached to ``holder`` and clear its machine tracking fields."""
    machine_id = holder.pop("machineId", None)
    holder.pop("laneRuns", None)
    if not machine_id or world.loam_os is None:
        return
    with contextlib.suppress(WorldError):
        world.loam_os.machine_destroy(str(machine_id), reason=reason, force=force)


def _find_existing_machine_id(
    host: LoamOsHost, res: HostCallResult, *, repo: str, branch: str
) -> str | None:
    direct = res.error_details.get("machineId")
    if isinstance(direct, str) and direct:
        return direct
    listed = host.machine_list(repository=repo, branch=branch, state="active")
    if not listed.success:
        return None
    for item in listed.data.get("machines") or []:
        if isinstance(item, dict) and item.get("for") == branch and item.get("id"):
            return str(item["id"])
    return None


def _has_foreign_runs(machine_data: dict[str, Any], lane_runs: list[str]) -> bool:
    """Whether ``machine-get`` shows any run the lane did not start."""
    known = set(lane_runs)
    runs = machine_data.get("runs") or []
    for item in runs:
        if isinstance(item, dict):
            run_id = item.get("id")
            if run_id and str(run_id) not in known:
                return True
    total = machine_data.get("runsTotal")
    return bool(isinstance(total, int) and total > len(known))


def _seconds_left(step: Step, machine_data: dict[str, Any]) -> float | None:
    """Seconds until the machine's ``expiresAt``, negative once past; None when it keeps none."""
    raw = machine_data.get("expiresAt")
    if not isinstance(raw, str) or not raw:
        return None
    try:
        # The clock now, not the tick's start: a tick's checkout and folds take time (#4321).
        return (parse_time(raw) - step.world.clock.now()).total_seconds()
    except ValueError:
        return None


def run_seconds(steps: list[dict[str, Any]], config: Any) -> int | None:
    """The longest a run of ``steps`` may take: the sum of their Loam OS step timeouts."""
    try:
        translated = loam_os.translate_steps(steps, config)
    except WorldError:
        return None  # start_run raises the same refusal as lane trouble.
    return sum(int(item["timeoutSeconds"]) for item in translated)


def check_branch_toolchains(
    step: Step, entry: dict[str, Any], path: str, changed: list[str]
) -> bool:
    """Check the folded branch's ``.nvmrc`` and ``package.json`` pins against ``host-status``.

    Returns True when the image satisfies the branch's pins, False when the branch was ejected
    or held on transient host unavailability. Raises :class:`LaneTrouble` when the base's own
    pins disagree with the host image.
    """
    from botcore_factory.lane_coverage import NVMRC_BLANK, NVMRC_DELETED

    kept = step.world.git.read_file(path, ".nvmrc")
    if not (kept or "").strip() and ".nvmrc" in changed:
        step.eject(entry, "node-missing", NVMRC_DELETED if kept is None else NVMRC_BLANK)
        return False
    host = require_host(step.world)
    try:
        status_res = host.host_status()
    except WorldError as exc:
        _hold_or_trouble(step, entry, f"host-status: {exc}")
        return False
    if not status_res.success:
        if status_res.error_code in _HOLD_CODES:
            _hold_or_trouble(step, entry, _result_detail(status_res))
            return False
        raise LaneTrouble(f"Loam OS host-status failed: {_result_detail(status_res)}")
    step.machine_status = status_res.data
    repo_key = _repo_key(step)
    host_cfg_err = loam_os.host_config_problem(
        status_res.data, repo_key, image_override=step.config.machine_image
    )
    if host_cfg_err is not None:
        raise LaneTrouble(
            f"Loam OS host configuration error: {host_cfg_err}. "
            "Fix the Loam OS host configuration or machine_image, then lane-resume"
        )
    pkg_pins = loam_os.parse_package_pins(step.world.git.read_file(path, "package.json"))
    mismatches = loam_os.machine_toolchain_mismatches(
        status_res.data,
        repo_key,
        nvmrc=kept,
        package_pins=pkg_pins,
        image_override=step.config.machine_image,
    )
    if not mismatches:
        return True
    nvmrc_problems = [m for m in mismatches if "from .nvmrc" in m]
    if nvmrc_problems and ".nvmrc" in changed:
        step.eject(entry, "node-missing", f"NODE_MISSING: {'; '.join(nvmrc_problems)}")
        return False
    if "package.json" in changed and not nvmrc_problems:
        step.eject(
            entry,
            "entry-invalid",
            f"TOOLCHAIN_MISMATCH: the branch's package.json pins differ from the Loam OS image: "
            f"{'; '.join(mismatches)}",
        )
        return False
    raise LaneTrouble(
        f"Loam OS image toolchains differ from the repository's pins: {'; '.join(mismatches)}. "
        "Update the Loam OS image or machine_image, then lane-resume"
    )


def destruction_confirmed(result: HostCallResult) -> bool:
    return result.error_code == "NOT_FOUND" or (
        result.success and result.data.get("destroyed") is True
    )


def _destroy_or_hold(
    step: Step, holder: dict[str, Any], host: LoamOsHost, machine_id: str, reason: str
) -> bool:
    """Destroy ``machine_id`` safely; returns False if held on transient host trouble."""
    try:
        res = host.machine_destroy(machine_id, reason=reason, force=True)
    except WorldError as exc:
        _hold_or_trouble(step, holder, f"machine-destroy {machine_id}: {exc}")
        return False
    if not step.config.machine_checkpoints and holder is not step.lane.get("checkpointBuild"):
        # Preserve the existing cold lane's replacement contract.
        if res.success or res.error_code == "NOT_FOUND":
            return True
        if res.error_code in _HOLD_CODES:
            _hold_or_trouble(step, holder, _result_detail(res))
            return False
        raise LaneTrouble(f"Loam OS machine-destroy {machine_id} failed: {_result_detail(res)}")
    if destruction_confirmed(res):
        holder.pop("machineHoldSince", None)
        return True
    if res.success:
        _hold_or_trouble(step, holder, f"machine-destroy {machine_id} unconfirmed")
        return False
    if res.retryable or res.error_code == "OUTCOME_UNKNOWN" or res.error_code in _HOLD_CODES:
        _hold_or_trouble(step, holder, _result_detail(res))
        return False
    raise LaneTrouble(f"Loam OS machine-destroy {machine_id} failed: {_result_detail(res)}")


def _reuse_existing_machine(
    step: Step,
    holder: dict[str, Any],
    host: LoamOsHost,
    *,
    branch: str,
    existing_id: str,
    run_seconds: int | None = None,
) -> tuple[str | None, bool]:
    """Check whether ``existing_id`` can be reused warm.

    A machine that ran the lane's run is reused only while its ``expiresAt`` is more than
    ``run_seconds`` ahead, and one still unused (held across a refused start) only while it has
    not expired: one past it is the reaper's, and ``run-start`` refuses it (``MACHINE_EXPIRED``,
    lushly-dev/afd#4321), so it is destroyed and a new one made instead.

    Returns ``(machine_id, held)``: when ``held`` is True, caller must stop and retry later;
    when ``machine_id`` is non-None, caller reuses it; otherwise caller creates a fresh machine.
    """
    try:
        got = host.machine_get(existing_id)
    except WorldError as exc:
        _hold_or_trouble(step, holder, f"machine-get {existing_id}: {exc}")
        return None, True
    if not got.success and got.error_code in _HOLD_CODES:
        _hold_or_trouble(step, holder, _result_detail(got))
        return None, True
    machine_obj = got.data.get("machine") if isinstance(got.data.get("machine"), dict) else got.data
    state = machine_obj.get("state") if isinstance(machine_obj, dict) else None
    if got.success and state == "ready" and isinstance(machine_obj, dict):
        lane_runs = [str(r) for r in (holder.get("laneRuns") or [])]
        left = _seconds_left(step, machine_obj)
        # A machine that ran the lane's run is kept warm only while the next run fits its time;
        # one held unused across a refused start is kept while it has not expired, so a
        # retried start does not replace it every tick.
        margin = (run_seconds or 0) if lane_runs else 0
        expiring = left is not None and left <= margin
        if not expiring and not _has_foreign_runs(machine_obj, lane_runs):
            holder.pop("machineHoldSince", None)
            return existing_id, False
        # A cell or another caller ran in our machine: never judge what they built. And one
        # that would expire before the run could end is the reaper's to destroy (#4321).
        why = "machine-expiring" if expiring else "foreign-run"
        if not _destroy_or_hold(step, holder, host, existing_id, why):
            return None, True
        detail = "expires before the run could end" if expiring else "foreign run"
        step.actions.append(f"replaced machine {existing_id} for {branch} ({detail})")
    elif (
        got.success
        and state in ("broken", "busy")
        and not _destroy_or_hold(step, holder, host, existing_id, f"machine-{state}")
    ):
        return None, True
    holder.pop("machineId", None)
    holder.pop("laneRuns", None)
    return None, False


def _release_expired_hold(
    step: Step, holder: dict[str, Any], host: LoamOsHost, res: HostCallResult
) -> bool | None:
    """Answer ``MACHINE_HELD`` on the branch's machine when it is past its ``expiresAt``.

    Such a machine is the reaper's: its container's removal can outlive the reaper's call and
    leave a stop refused as "marked for removal" held (lushly-dev/afd#4321). An unforced
    ``machine-destroy``, the release Loam OS documents, releases the hold only once it confirms
    the container gone. Returns True when it did (create again), False when the branch is held
    to ask again later (the removal still running), and None when the hold is not this case
    or the destroy could not confirm it: the caller pauses for an operator.
    """
    machine_id = res.error_details.get("machineId")
    if not isinstance(machine_id, str) or not machine_id:
        return None
    try:
        got = host.machine_get(machine_id)
    except WorldError as exc:
        _hold_or_trouble(step, holder, f"machine-get {machine_id}: {exc}")
        return False
    machine_obj = got.data.get("machine") if got.success else None
    left = _seconds_left(step, machine_obj) if isinstance(machine_obj, dict) else None
    if left is None or left > 0:
        return None
    try:
        destroyed = host.machine_destroy(machine_id, reason="held-expired")
    except WorldError as exc:
        _hold_or_trouble(step, holder, f"machine-destroy {machine_id}: {exc}")
        return False
    if destroyed.success and destroyed.data.get("destroyed") is not False:
        step.actions.append(f"released held expired machine {machine_id} (container gone)")
        return True
    if not destroyed.success and (
        destroyed.error_code in _HOLD_CODES
        or (step.config.machine_checkpoints and destroyed.error_code == "OUTCOME_UNKNOWN")
    ):
        _hold_or_trouble(step, holder, f"held machine {machine_id}: {_result_detail(destroyed)}")
        return False
    return None


def _create_machine(
    step: Step, host: LoamOsHost, repo: str, branch: str, ttl_minutes: int | None, warm: bool
) -> tuple[HostCallResult, bool]:
    """Cold fallback is independent of stale machine replacement."""

    def create(use_checkpoint: bool) -> HostCallResult:
        return host.machine_create(
            repository=repo,
            branch=branch,
            image=step.config.machine_image,
            size=step.config.machine_size,
            ttl_minutes=ttl_minutes,
            checkpoint="current" if use_checkpoint else None,
        )

    result = create(warm)
    if warm and result.error_code in ("CHECKPOINT_STALE", "NOT_FOUND"):
        step.lane.pop("checkpointHead", None)
        return create(False), False
    return result, warm


def ensure_machine(
    step: Step,
    holder: dict[str, Any],
    *,
    branch: str,
    newly_seated: bool,
    run_seconds: int | None = None,
    ttl_minutes: int | None = None,
) -> str | None:
    """Ensure ``holder`` has a clean Loam OS machine, returning its id or None when held.

    ``run_seconds`` is the longest the coming run may take: a warm machine that expires
    sooner is replaced, not reused (lushly-dev/afd#4321).
    """
    host = require_host(step.world)
    repo = _repo_key(step)
    existing_id = holder.get("machineId")
    if isinstance(existing_id, str) and existing_id:
        reused, held = _reuse_existing_machine(
            step,
            holder,
            host,
            branch=branch,
            existing_id=existing_id,
            run_seconds=run_seconds,
        )
        if held or reused is not None:
            return reused

    warm = (
        step.config.machine_checkpoints
        and branch != step.config.base_branch
        and bool(
            loam_os.checkpoint_repository(step.machine_status, repo, step.config.machine_image)
        )
    )
    for attempt in range(2):
        try:
            created, warm = _create_machine(step, host, repo, branch, ttl_minutes, warm)
        except WorldError as exc:
            _hold_or_trouble(step, holder, f"machine-create: {exc}")
            return None
        if created.success:
            machine = created.data.get("machine") or {}
            machine_id = str(machine.get("id") or "")
            if not machine_id:
                raise LaneTrouble("Loam OS machine-create succeeded without machine.id")
            if newly_seated and created.data.get("created") is False:
                if attempt > 0:
                    raise LaneTrouble(
                        f"Loam OS returned an existing cell machine ({machine_id}) for {branch} "
                        "even after destroying it; refusing to validate in an unreplaced machine"
                    )
                # A cell left its own machine for this branch: destroy and remake cleanly.
                if not _destroy_or_hold(step, holder, host, machine_id, "replaced-cell-machine"):
                    return None
                step.actions.append(
                    f"destroyed existing cell machine {machine_id} for {branch} before seating"
                )
                continue
            holder.pop("machineHoldSince", None)
            # A successful allocation ends a continuous host outage, even if coverage
            # or a branch took precedence over the waiting checkpoint.
            if pending := step.lane.get("checkpointPending"):
                pending.pop("machineHoldSince", None)
            holder["machineId"] = machine_id
            holder["laneRuns"] = []
            return machine_id

        code = created.error_code or ""
        if code == "ALREADY_EXISTS" and attempt == 0:
            try:
                stale_id = _find_existing_machine_id(host, created, repo=repo, branch=branch)
            except WorldError as exc:
                _hold_or_trouble(step, holder, f"machine-list for {branch}: {exc}")
                return None
            if not stale_id:
                raise LaneTrouble(
                    f"Loam OS reported ALREADY_EXISTS for {branch} but no active machine was found"
                )
            if not _destroy_or_hold(step, holder, host, stale_id, "replaced-existing"):
                return None
            step.actions.append(f"destroyed stale machine {stale_id} for {branch} (ALREADY_EXISTS)")
            continue
        if code == "MACHINE_HELD" and attempt == 0:
            released = _release_expired_hold(step, holder, host, created)
            if released is False:
                return None
            if released:
                continue
        if code in _HOLD_CODES or (step.config.machine_checkpoints and code == "OUTCOME_UNKNOWN"):
            _hold_or_trouble(step, holder, _result_detail(created))
            return None
        if code in _CONFIG_CODES:
            raise LaneTrouble(
                f"Loam OS configuration refusal for {branch}: {_result_detail(created)}"
            )
        raise LaneTrouble(f"Loam OS machine-create failed for {branch}: {_result_detail(created)}")
    raise LaneTrouble(
        f"Loam OS could not create a fresh machine for {branch} after replacing stale one"
    )


def start_run(
    step: Step,
    holder: dict[str, Any],
    *,
    machine_id: str,
    branch: str,
    head: str,
    base: str,
    steps: list[dict[str, Any]],
    include_verify_record: bool,
) -> str | None:
    """Start a Loam OS run on ``machine_id``; returns ``run_id`` or None if held/requeued."""
    host = require_host(step.world)
    try:
        translated = loam_os.translate_steps(steps, step.config)
    except WorldError as exc:
        raise LaneTrouble(str(exc)) from exc
    outputs: list[dict[str, str]] = []
    if include_verify_record and step.config.machine_verify_record:
        outputs.append(
            {"name": loam_os.VERIFY_RECORD_OUTPUT, "path": step.config.machine_verify_record}
        )
    try:
        started = host.run_start(
            machine=machine_id, head=head, base=base, steps=translated, outputs=outputs
        )
    except WorldError as exc:
        _hold_or_trouble(step, holder, f"run-start: {exc}")
        return None
    if started.success:
        run = started.data.get("run") or {}
        run_id = str(run.get("id") or "")
        if not run_id:
            raise LaneTrouble("Loam OS run-start succeeded without run.id")
        holder.pop("machineHoldSince", None)
        holder.pop("headNotFoundHead", None)
        holder.setdefault("laneRuns", []).append(run_id)
        holder["machineRun"] = run_id
        holder["lastMachinePollAt"] = step.at
        return run_id

    code = started.error_code or ""
    if code in _HOLD_CODES:
        _hold_or_trouble(step, holder, _result_detail(started))
        return None
    if code in ("MACHINE_NOT_READY", "MACHINE_EXPIRED"):
        # A machine past its expiresAt is the reaper's (lushly-dev/afd#4321): like one that is
        # not ready, it is destroyed and the branch validated again in a new one, never a pause.
        reason = "machine-expired" if code == "MACHINE_EXPIRED" else "machine-not-ready"
        destroy_machine(step.world, holder, reason=reason, force=True)
        if "branch" in holder:
            step.requeue(holder, reason, detail=_result_detail(started))
        return None
    if code == "HEAD_NOT_FOUND":
        # Key on the immutable queued head + base, never folded.head (which changes on retry).
        queued_key = f"{holder.get('head') or head}@{base}"
        if holder.get("headNotFoundHead") == queued_key:
            raise LaneTrouble(
                f"Loam OS reported HEAD_NOT_FOUND twice for {branch} at {head}: "
                f"{_result_detail(started)}"
            )
        holder["headNotFoundHead"] = queued_key
        if "branch" in holder:
            step.requeue(holder, "head-not-found", detail=_result_detail(started))
        return None
    if code in _CONFIG_CODES:
        raise LaneTrouble(f"Loam OS configuration refusal for {branch}: {_result_detail(started)}")
    raise LaneTrouble(f"Loam OS run-start failed for {branch}: {_result_detail(started)}")


def _due_to_poll(step: Step, holder: dict[str, Any]) -> bool:
    last = holder.get("lastMachinePollAt")
    if not last:
        return True
    try:
        elapsed = (step.now - parse_time(str(last))).total_seconds()
    except ValueError:
        return True
    return elapsed >= MACHINE_POLL_SECONDS


def _run_log_text(host: LoamOsHost, run_id: str, run: dict[str, Any]) -> str:
    log = run.get("log")
    if isinstance(log, dict):
        tail = log.get("tail")
        if isinstance(tail, list) and tail:
            return "\n".join(str(line) for line in tail)
    with contextlib.suppress(WorldError):
        fetched = host.run_log(run_id, step=run.get("failed"))
        if fetched.success:
            lines = fetched.data.get("lines")
            if isinstance(lines, list) and lines:
                return "\n".join(str(line) for line in lines)
    return str(run.get("reason") or run.get("state") or "machine run failed")


def _step_timed_out(run: dict[str, Any], label: str | None) -> bool:
    if run.get("state") == "timed-out":
        return True
    for step_row in run.get("steps") or []:
        if isinstance(step_row, dict) and step_row.get("label") == label:
            return bool(step_row.get("timedOut"))
    return False


def _exited_zero(run: dict[str, Any], label: str | None) -> bool:
    """Whether the run's step ``label`` exited 0: a failure the host found past its exit code."""
    for step_row in run.get("steps") or []:
        if isinstance(step_row, dict) and step_row.get("label") == label:
            return step_row.get("code") == 0
    return False


#: A passed run's host reading ``[hostMemoryDropGb, availableMemoryGb]``, kept while its log is
#: held so the reading stays the one taken when the run ended (lushly-dev/afd#4716).
HOST_SAMPLE = "machineHostSample"
#: ``machine-get``'s ``machine.usage`` fields the ``validated`` record carries, as they are.
_USAGE_FIELDS = ("peakMemoryGb", "peakAnonGb", "oomKills")


def _machine_memory(
    host: LoamOsHost, machine_id: str | None
) -> tuple[dict[str, float | int], float | None]:
    """Read ``machine.usage``'s memory from ``machine-get`` (runs.rs omits run.usage):
    ``peakMemoryGb`` (the control group's peak, page cache and all, so a busy machine reads its
    whole limit), ``peakAnonGb`` (the most a measure found it using that the kernel cannot give
    back: a sampled lower bound on its demand) and ``oomKills`` (the kernel's kills at the
    limit). Only the fields the host gave. Second, the machine's memory limit
    (``limits.memoryGb``), which sizes a lane slot (lushly-dev/afd#4716), or None."""
    if not machine_id:
        return {}, None
    with contextlib.suppress(WorldError):
        got = host.machine_get(machine_id)
        if not got.success:
            return {}, None
        mach = got.data.get("machine") if isinstance(got.data.get("machine"), dict) else got.data
        if isinstance(mach, dict):
            limits = mach.get("limits")
            raw_limit = limits.get("memoryGb") if isinstance(limits, dict) else None
            limit = (
                round(float(raw_limit), 2)
                if isinstance(raw_limit, (int, float))
                and not isinstance(raw_limit, bool)
                and raw_limit > 0
                else None
            )
            memory: dict[str, float | int] = {}
            usage = mach.get("usage")
            if isinstance(usage, dict):
                for key in _USAGE_FIELDS:
                    value = usage.get(key)
                    if isinstance(value, bool) or not isinstance(value, (int, float)):
                        continue
                    memory[key] = int(value) if key == "oomKills" else round(float(value), 2)
            return memory, limit
    return {}, None


def _validate_flaky(
    step: Step, entry: dict[str, Any], host: LoamOsHost, run_id: str
) -> list[str] | None:
    """The suites a finished run's validate step says passed only on their single retry
    (``job.flaky``), as the slot path reads them from its job's log (lushly-dev/afd#2997).

    Verify prints its ``botcore-factory-flaky:`` lines at the end of a long log, past the run's
    tail, so this reads the step's whole log, a ``run-log`` page at a time. None when the host
    could not give all of it: on a refusal the host calls retryable the entry holds and the next
    poll reads it again, and a log the host's retention removed (``LOG_EXPIRED``) validates the
    branch again, since a result recorded without its log could hide a flake.
    """
    flaky: list[str] = []
    cursor: str | None = None
    for _ in range(RUN_LOG_MAX_PAGES):
        try:
            page = host.run_log(run_id, step="validate", limit=RUN_LOG_PAGE_LINES, cursor=cursor)
        except WorldError as exc:
            _hold_or_trouble(step, entry, f"run-log {run_id}: {exc}", key=LOG_HOLD)
            return None
        if not page.success:
            if page.error_code in _HOLD_CODES or page.retryable:
                _hold_or_trouble(step, entry, _result_detail(page), key=LOG_HOLD)
                return None
            raise LaneTrouble(
                f"Loam OS run-log {run_id} failed reading the validate step of "
                f"{entry['branch']}: {_result_detail(page)}. The lane reads it for suites that "
                "passed only on their retry; check the run's log on the host, then lane-resume"
            )
        if LOG_EXPIRED in page.warnings:
            step.requeue(
                entry,
                "log-expired",
                detail=f"Loam OS removed the log of {run_id} before the lane read it",
            )
            return None
        lines = page.data.get("lines")
        if isinstance(lines, list):
            text = "\n".join(str(line) for line in lines)
            flaky.extend(name for name in job.flaky(text) if name not in flaky)
        following = page.data.get("nextCursor")
        if not isinstance(following, str) or not following:
            entry.pop(LOG_HOLD, None)
            return flaky
        if following == cursor:
            break
        cursor = following
    raise LaneTrouble(
        f"Loam OS run-log {run_id} gave no end to the validate step of {entry['branch']}; "
        "check the run's log on the host, then lane-resume"
    )


def _record_passed_validation(
    step: Step,
    entry: dict[str, Any],
    host: LoamOsHost,
    run_id: str,
    log_loc: str,
    memory: dict[str, float | int],
    limit_gb: float | None = None,
) -> None:
    """Record a passed machine run on ``entry`` and release the host validation lock. Suites
    that passed only on their single retry go on the record, wake the foreman and are named on
    the pull request (``entry["flaky"]``), as the slot path does (lushly-dev/afd#2997, #3313);
    while the host cannot give the validate log, the entry holds unrecorded."""
    # The host's own reading around the run: free memory at its start and, when it ran alone,
    # how far that fell, which bounds the machine's overhead beyond its limit (#4716). Taken
    # when the run first reads as ended, so a hold on its log below does not stretch it.
    held = entry.pop(HOST_SAMPLE, None)
    host_sample = (
        (float(held[0]), float(held[1]))
        if isinstance(held, list) and len(held) == 2
        else step.finish_memory_tracking(entry)
    )
    if host_sample is not None:
        # Kept until the run is recorded: a held or refused log read returns or raises here.
        entry[HOST_SAMPLE] = list(host_sample)
    flaky = _validate_flaky(step, entry, host, run_id)
    if flaky is None:
        return
    for key in (HOST_SAMPLE, "baselineFreeMemoryGb", "minFreeMemoryGb", "validationConcurrent"):
        entry.pop(key, None)
    step.record(
        "validated",
        branch=entry["branch"],
        attempt=entry["attempt"],
        outcome="passed",
        head=entry["validatedHead"],
        base=entry["base"],
        tree=entry.get("tree"),
        command=validation_command(step, entry),
        minutes=step.minutes(entry.get("startedAt")),
        logPath=log_loc or None,
        machineRun=run_id,
        machineId=entry.get("machineId"),
        **memory,
        **({"memoryLimitGb": limit_gb} if limit_gb is not None else {}),
        **(
            {"hostMemoryDropGb": host_sample[0], "availableMemoryGb": host_sample[1]}
            if host_sample is not None
            else {}
        ),
        **({"flaky": flaky} if flaky else {}),
        **({"testChanges": entry["testChanges"]} if entry.get("testChanges") is not None else {}),
    )
    if flaky:
        step.flaky_event(entry, flaky, log_loc or entry.get("logPath"))
        entry["flaky"] = flaky
    else:
        entry.pop("flaky", None)
    entry.pop("run", None)
    entry.pop("hostFaultCount", None)
    entry.pop("hostFaultKey", None)
    entry.pop("memoryStopCount", None)
    entry.pop("memoryStopKey", None)
    if log_loc:
        entry["logPath"] = log_loc
    entry["state"] = "validated"
    if entry.get("slot"):
        step.release_host_hold(f"slot:{entry['slot']}")
    step.actions.append(f"validated {entry['branch']} in machine ({run_id})")
    # A run that overlapped another reads no available memory of its own: it only measures when
    # an earlier solo run gave one, never budgeting from the host's whole RAM.
    prior = step.lane.get("hostMeasurement")
    known_available = isinstance(prior, dict) and prior.get("availableMemoryGb") is not None
    # A drop below what the machine itself held that the kernel could not reclaim misread the
    # host (something else freed memory while it ran): it budgets nothing (lushly-dev/afd#4761).
    held_anon = memory.get("peakAnonGb", 0.0)
    drop = host_sample[0] if host_sample is not None else None
    # A rerun that carried the suites a full run passed ran only the rest: its lighter drop would
    # age a full run's out of the window (lushly-dev/afd#4804).
    if drop is not None and (drop <= 0 or drop < held_anon or entry.get("carryFrom")):
        drop = None
    if limit_gb is not None and (host_sample is not None or known_available):
        step.record_host_measurement(
            None,
            host_sample[1] if host_sample is not None else None,
            machine_memory_gb=limit_gb,
            host_drop_gb=drop,
        )


def _count_host_fault(step: Step, entry: dict[str, Any], run_id: str, why: str) -> None:
    """Count a host fault against ``entry``'s queued head and base; the second for the same pair
    requeues it and pauses the lane, since the host keeps failing it."""
    qkey = f"{entry.get('head') or entry.get('validatedHead')}@{entry.get('base')}"
    count = int(entry.get("hostFaultCount", 0)) if entry.get("hostFaultKey") == qkey else 0
    count += 1
    entry["hostFaultKey"] = qkey
    entry["hostFaultCount"] = count
    if count >= MAX_CHECKOUT_FAILED_RETRIES:
        step.requeue(entry, "host-fault", detail=f"{run_id}: {why}")
        raise LaneTrouble(
            f"Loam OS host fault repeated {count} times for {entry['branch']} at "
            f"{entry.get('head')} ({run_id}: {why}): check the host mirror, "
            "checkout and runtime, then lane-resume"
        )


def _rerun_unconfirmed_pass(
    step: Step, entry: dict[str, Any], host: LoamOsHost, run_id: str
) -> None:
    """Validate again a run that passed but whose final stop Loam OS did not confirm.

    The run stays ``passed`` on the host (``stopUnconfirmed``), but the host copied none of its
    outputs, the verify record the hook-free push needs included: a process the stop missed
    could change a file mid-copy. The lane cannot push such a pass, so it is the host's fault:
    the branch is validated again in a new machine, counted with the other host faults for its
    queued head (lushly-dev/afd#4276).

    The held machine is destroyed first, the release Loam OS documents: the destroy releases the
    hold only once it confirms the container gone, which also ends anything the stop missed.
    When it cannot confirm that, or the call fails, the machine may still be held, and Loam OS
    gives a branch one machine, so the branch cannot validate again until the operator releases
    it: a ``machine-held`` event names the machine and the run, and the lane pauses.
    """
    machine_id = entry.pop("machineId", None)
    entry.pop("laneRuns", None)
    released = True
    res: HostCallResult | None = None
    if machine_id:
        try:
            res = host.machine_destroy(str(machine_id), reason="stop-unconfirmed", force=True)
        except WorldError:
            res = None
        released = res is not None and (
            res.error_code == "NOT_FOUND"
            or (res.success and res.data.get("destroyed") is not False)
        )
    if not released:
        if res is None:
            how = "the lane's machine-destroy call failed"
        elif not res.success:
            how = f"the lane's machine-destroy call failed ({_result_detail(res)})"
        else:
            how = "the lane's destroy could not confirm its container gone"
        step.event(
            "machine-held",
            branch=entry["branch"],
            machineId=machine_id,
            machineRun=run_id,
            detail=(
                f"Loam OS machine {machine_id} may still be held: the final stop of run {run_id}, "
                f"which passed, was not confirmed, and {how}. Loam OS gives a branch one machine, "
                "so the branch cannot validate again until it is released: check it with "
                "machine-inspect, release it with machine-destroy, then lane-resume"
            ),
        )
        step.requeue(
            entry,
            "stop-unconfirmed",
            detail=f"Loam OS run {run_id} passed but its final stop was not confirmed",
        )
        raise LaneTrouble(
            f"Loam OS machine {machine_id} for {entry['branch']} may still be held: run {run_id} "
            f"passed but its final stop was not confirmed, and {how}. Check it with "
            "machine-inspect, release it with machine-destroy, then lane-resume"
        )
    _count_host_fault(step, entry, run_id, "a passed run's final stop was not confirmed")
    step.requeue(
        entry,
        "stop-unconfirmed",
        detail=f"Loam OS run {run_id} passed but its final stop was not confirmed",
    )


def poll_validation(step: Step, entry: dict[str, Any]) -> None:
    """Poll one validating branch's Loam OS run and apply the proposal's answer table."""
    if not _due_to_poll(step, entry):
        return
    host = require_host(step.world)
    run_id = str(entry["machineRun"])
    entry["lastMachinePollAt"] = step.at
    try:
        res = host.run_get(run_id)
    except WorldError as exc:
        _hold_or_trouble(step, entry, f"run-get {run_id}: {exc}")
        return
    if not res.success:
        if res.error_code in _HOLD_CODES:
            _hold_or_trouble(step, entry, _result_detail(res))
            return
        if res.error_code == "NOT_FOUND":
            destroy_machine(step.world, entry, reason="run-not-found", force=True)
            step.requeue(entry, "restart", detail=f"Loam OS run {run_id} was not found")
            return
        raise LaneTrouble(f"Loam OS run-get {run_id} failed: {_result_detail(res)}")
    entry.pop("machineHoldSince", None)
    run = res.data.get("run") if isinstance(res.data.get("run"), dict) else res.data
    if not isinstance(run, dict):
        raise LaneTrouble(f"Loam OS run-get {run_id} returned no run object")
    state = str(run.get("state") or "")
    if state == "running" or run.get("ended") is False:
        return

    memory, limit_gb = _machine_memory(host, entry.get("machineId"))
    fault = str(run.get("fault") or ("host" if state == "lost" else "branch"))
    limit = str(run.get("limit") or "")
    reason = str(run.get("reason") or "")
    failed_step = run.get("failed")
    log_raw = run.get("log")
    log_info: dict[str, Any] = log_raw if isinstance(log_raw, dict) else {}
    log_loc = loam_os.extract_file_location(log_info.get("location")) or str(
        entry.get("logPath") or ""
    )

    # 1. Passed; one whose final stop was not confirmed has no verify record to push with.
    if state == "passed":
        if run.get("stopUnconfirmed") is True:
            _rerun_unconfirmed_pass(step, entry, host, run_id)
            return
        _record_passed_validation(step, entry, host, run_id, log_loc, memory, limit_gb)
        return

    output = _run_log_text(host, run_id, run)

    # 2. over-limit on disk with fault: host (host-disk-full) -> requeue + lane-error
    if (
        state == "over-limit"
        and limit == "disk"
        and (fault == "host" or reason == "host-disk-full")
    ):
        destroy_machine(step.world, entry, reason="host-disk-full", force=True)
        step.requeue(entry, "disk-full", detail=reason or "host-disk-full")
        raise LaneTrouble(
            f"Loam OS host ran out of disk validating {entry['branch']} ({run_id}): "
            f"{reason or 'host-disk-full'}. Free disk on the Loam OS host, then lane-resume"
        )

    # 2b. over-limit on memory -> held (requeue + lane-error), not ejected: the stop may be the
    #     lane size's limit rather than the branch's fault. Ejected on a repeat at the same head
    #     (MAX_MEMORY_STOPS), so a branch that always needs more cannot loop. A memory stop in
    #     the install step takes this path too: it is the machine's limit, not an invalid entry.
    if state == "over-limit" and limit == "memory":
        _hold_memory_stop(step, entry, run_id, reason, memory)
        _eject_failed_validation(step, entry, host, run, run_id, log_loc, memory, output)
        return

    # 3. fault: network -> once requeue + lane-error; second time on same attempt ejects
    if fault == "network":
        if not entry.get("networkFaultRetried"):
            entry["networkFaultRetried"] = True
            step.requeue(entry, "network-fault", detail=reason or output[:200])
            raise LaneTrouble(
                f"Network error validating {entry['branch']} in Loam OS ({run_id}): "
                f"{reason or (first_lines(output) or ['network unreachable'])[0]}. "
                "Check connectivity, then lane-resume"
            )
        step.eject(entry, "final-failed", output, log_loc or None, machine_run=run_id)
        return

    # 4. lost, unexpected cancelled, or host fault (including supervisor.rs checkout failures)
    #    -> new machine, no ejection; cap repeated host-fault/lost retries per queued head.
    #    Requeue (and release the slot) only once the old machine's destruction is confirmed,
    #    so an unconfirmed stop/destroy never hands the slot to another branch (#5960).
    if state in ("lost", "cancelled") or fault == "host":
        if not _confirm_destroy_before_requeue(step, entry, host, reason or state or "host-fault"):
            return
        if state == "lost" or fault == "host":
            _count_host_fault(step, entry, run_id, reason or state)
        step.requeue(entry, "restart", detail=f"Loam OS {state} ({reason or fault})")
        return

    # 5. install failure: timeout or infrastructure -> requeue + lane-error; else entry-invalid.
    if failed_step == "install":
        if _step_timed_out(run, "install") or INFRASTRUCTURE.search(output):
            step.requeue(entry, "restart", detail=f"install failed on lane side ({run_id})")
            raise LaneTrouble(
                f"Installing for {entry['branch']} in Loam OS ({run_id}) failed on the lane's "
                f"side: {(first_lines(output) or ['no output'])[0]}"
            )
        step.eject(entry, "entry-invalid", output, log_loc or None, machine_run=run_id)
        return

    # 6. Branch failure: failed, timed-out (no auto-retry), over-limit on disk, or a repeated
    #    memory stop (2b).
    _eject_failed_validation(step, entry, host, run, run_id, log_loc, memory, output)


def _confirm_destroy_before_requeue(
    step: Step, entry: dict[str, Any], host: LoamOsHost, reason: str
) -> bool:
    """Confirm ``entry``'s machine is destroyed before requeueing and releasing its slot."""
    machine_id = entry.get("machineId")
    if not machine_id:
        return True
    try:
        dres = host.machine_destroy(str(machine_id), reason=reason, force=True)
    except WorldError as exc:
        _hold_or_trouble(step, entry, f"machine-destroy {machine_id}: {exc}", key=DESTROY_HOLD)
        return False
    if not destruction_confirmed(dres):
        _hold_or_trouble(
            step,
            entry,
            f"machine-destroy {machine_id} unconfirmed ({_result_detail(dres)})",
            key=DESTROY_HOLD,
        )
        return False
    entry.pop("machineId", None)
    entry.pop("laneRuns", None)
    entry.pop(DESTROY_HOLD, None)
    return True


def _hold_memory_stop(
    step: Step,
    entry: dict[str, Any],
    run_id: str,
    reason: str,
    memory: dict[str, float | int],
) -> None:
    """Hold a branch whose run the host stopped at its machine's memory limit: destroy the
    machine, requeue it and pause the lane with ``lane-error`` (raised), as a full host disk
    does. The count is kept per ``head``; at ``MAX_MEMORY_STOPS`` it returns without
    holding and the caller ejects it as over its limit (lushly-dev/afd#4524)."""
    qkey = str(entry.get("head") or entry.get("validatedHead"))
    count = int(entry.get("memoryStopCount", 0)) if entry.get("memoryStopKey") == qkey else 0
    count += 1
    entry["memoryStopKey"] = qkey
    entry["memoryStopCount"] = count
    if count >= MAX_MEMORY_STOPS:
        return
    size = step.config.machine_size or "default"
    limit = reason or "the kernel killed a process at the machine's memory limit"
    anon = memory.get("peakAnonGb")
    demand = (
        f"; at least {anon} GB besides the page cache, sampled, so a spike can be higher"
        if anon is not None
        else ""
    )
    destroy_machine(step.world, entry, reason="memory", force=True)
    step.requeue(entry, "memory", detail=f"{run_id}: {limit}", measures=memory)
    raise LaneTrouble(
        f"Held {entry['branch']}: its Loam OS run ({run_id}) hit the `{size}` lane size's "
        f"memory limit ({limit}{demand}). Raise the size's memoryGb on the Loam OS host, or "
        f"lane-resume to validate it once more at this size (a second memory stop at "
        f"{entry.get('head')} ejects it)"
    )


def _ran_validate(run: dict[str, Any]) -> bool:
    """Whether the run reached its validate step, whose log may name flaky suites: it failed
    there, or run-get's row for it (which lists every step, run or not) has an exit or a time."""
    if run.get("failed") == "validate":
        return True
    return any(
        isinstance(row, dict)
        and row.get("label") == "validate"
        and (row.get("code") is not None or row.get("durationMs") is not None)
        for row in run.get("steps") or []
    )


def _eject_failed_validation(
    step: Step,
    entry: dict[str, Any],
    host: LoamOsHost,
    run: dict[str, Any],
    run_id: str,
    log_loc: str,
    memory: dict[str, float | int],
    output: str,
) -> None:
    """Record a branch's failed machine run and eject it. Suites that passed only on their
    single retry while another failed go on the record and wake the foreman, as the slot path
    does (lushly-dev/afd#2997, #3313); while the host cannot give the validate log, the entry
    holds unrecorded."""
    state = str(run.get("state") or "")
    limit = str(run.get("limit") or "")
    reason = str(run.get("reason") or "")
    failed_step = run.get("failed")
    flaky: list[str] | None = []
    if _ran_validate(run):
        flaky = _validate_flaky(step, entry, host, run_id)
        if flaky is None:
            return
    step.record(
        "validated",
        branch=entry["branch"],
        attempt=entry["attempt"],
        outcome="failed",
        head=entry["validatedHead"],
        base=entry["base"],
        tree=entry.get("tree"),
        command=validation_command(step, entry),
        minutes=step.minutes(entry.get("startedAt")),
        logPath=log_loc or None,
        machineRun=run_id,
        machineId=entry.get("machineId"),
        **memory,
        **({"flaky": flaky} if flaky else {}),
        **({"testChanges": entry["testChanges"]} if entry.get("testChanges") is not None else {}),
    )
    if flaky:
        step.flaky_event(entry, flaky, log_loc or entry.get("logPath"))
    prefix = ""
    if state == "timed-out":
        prefix = f"Step {failed_step or 'validate'} timed out in Loam OS ({run_id})\n"
    elif state == "over-limit":
        prefix = (
            f"Step {failed_step or 'validate'} exceeded {limit or 'resource'} limit in "
            f"Loam OS ({run_id}): {reason}\n"
        )
    elif reason and _exited_zero(run, failed_step or "validate"):
        # A step that exited 0 and still failed, such as one without its pass line
        # (lushly-dev/afd#3475): its log tail alone would not say why.
        prefix = f"Step {failed_step or 'validate'} failed in Loam OS ({run_id}): {reason}\n"
    step.eject(
        entry,
        "final-failed",
        prefix + output,
        log_loc or None,
        machine_run=run_id,
        diagnostic=prefix.strip() or None,
    )


def start_coverage(step: Step) -> None:
    """Start base coverage in a Loam OS machine (``for: <base_branch>``)."""
    base = step.base_head(fresh=True)
    cov_holder: dict[str, Any] = step.lane.setdefault("coveragePending", {})
    machine_id = ensure_machine(step, cov_holder, branch=step.config.base_branch, newly_seated=True)
    if machine_id is None:
        return
    steps: list[dict[str, Any]] = []
    if step.config.install:
        steps.append(
            {
                "label": "install",
                "args": list(step.config.install),
                "timeout": loam_os.DEFAULT_STEP_TIMEOUTS["install"],
            }
        )
    steps.append({"label": "coverage", "args": list(step.config.coverage or [])})
    run_id = start_run(
        step,
        cov_holder,
        machine_id=machine_id,
        branch=step.config.base_branch,
        head=base,
        base=base,
        steps=steps,
        include_verify_record=False,
    )
    if run_id is None:
        return
    step.lane.pop("coveragePending", None)
    step.lane["coverage"] = {
        "run": f"loam-os:{run_id}",
        "machineId": machine_id,
        "machineRun": run_id,
        "laneRuns": list(cov_holder.get("laneRuns") or [run_id]),
        "lastMachinePollAt": step.at,
        "main": base,
        "startedAt": step.at,
        "logPath": f"coverage/{base[:12]}.log",
        "after": list(step.lane.get("mergedSinceCoverage", [])),
    }
    step.actions.append(f"coverage on {base} in machine ({run_id})")


def poll_coverage(step: Step) -> None:
    """Poll an active Loam OS coverage run and destroy its machine on completion."""
    running = step.lane.get("coverage")
    if not isinstance(running, dict) or not running.get("machineRun"):
        return
    if not _due_to_poll(step, running):
        return
    host = require_host(step.world)
    run_id = str(running["machineRun"])
    running["lastMachinePollAt"] = step.at
    try:
        res = host.run_get(run_id)
    except WorldError as exc:
        _hold_or_trouble(step, running, f"coverage run-get {run_id}: {exc}")
        return
    if not res.success:
        if res.error_code in _HOLD_CODES:
            _hold_or_trouble(step, running, _result_detail(res))
            return
        destroy_machine(step.world, running, reason="coverage-lost", force=True)
        step.lane.pop("coverage", None)
        with contextlib.suppress(WorldError):
            step.release_host_hold("coverage")
        return
    running.pop("machineHoldSince", None)
    run = res.data.get("run") if isinstance(res.data.get("run"), dict) else res.data
    if not isinstance(run, dict):
        return
    state = str(run.get("state") or "")
    if state == "running" or run.get("ended") is False:
        return

    step.lane.pop("coverage", None)
    destroy_machine(step.world, running, reason=f"coverage-{state}", force=True)
    with contextlib.suppress(WorldError):
        step.release_host_hold("coverage")

    fault = str(run.get("fault") or ("host" if state == "lost" else "branch"))
    reason = str(run.get("reason") or "")
    if (
        state == "over-limit"
        and run.get("limit") == "disk"
        and (fault == "host" or reason == "host-disk-full")
    ):
        raise LaneTrouble(
            f"Coverage on {running['main']} ran out of host disk in Loam OS ({run_id}): "
            f"{reason or 'host-disk-full'}. Free disk on the Loam OS host, then lane-resume"
        )
    if state in ("lost", "cancelled") or fault in ("host", "network"):
        step.actions.append(f"coverage run {run_id} ended with host trouble ({state}); will retry")
        return

    passed = state == "passed"
    after = running["after"]
    log_raw = run.get("log")
    log_info: dict[str, Any] = log_raw if isinstance(log_raw, dict) else {}
    log_loc = loam_os.extract_file_location(log_info.get("location")) or str(
        running.get("logPath") or ""
    )
    step.record(
        "coverage",
        main=running["main"],
        outcome="passed" if passed else "failed",
        minutes=step.minutes(running["startedAt"]),
        logPath=log_loc,
        after=after,
        machineRun=run_id,
    )
    if passed:
        for key in ("mergedSinceCoverage", "gateOwed"):
            step.lane[key] = [pr for pr in step.lane.get(key, []) if pr not in after]
        step.actions.append("coverage passed")
        return
    output = _run_log_text(host, run_id, run)
    lines = first_lines(output) or ["coverage failed"]
    detail = f"{lines[0]} (after PRs {', '.join(map(str, after)) or 'none'})"
    gate = [pr for pr in step.lane.get("gateOwed", []) if pr in after]
    step.event(
        "main-broken",
        detail=detail,
        lines=lines,
        logPath=log_loc,
        machineRun=run_id,
        suspects=after,
        gateMerges=gate,
    )
    step.lane["paused"] = True
    step.lane["pauseReason"] = f"main is broken: {lines[0]}"


def adopt_on_resume(factory: Factory, state: dict[str, Any], actions: list[str]) -> None:
    """On lane restart in machine mode, adopt active Loam OS runs via ``machine-get``."""
    host = factory.world.loam_os
    if host is None:
        return
    for entry in [e for e in state["queue"] if e.get("state") == "validating"]:
        machine_id = entry.get("machineId")
        run_id = entry.get("machineRun")
        if not machine_id or not run_id:
            continue
        entry.pop("lastMachinePollAt", None)  # Poll immediately on the first step after restart.
        # Nobody watched the host's memory while the lane was stopped: this run's host reading
        # is incomplete, so it measures nothing of its own (lushly-dev/afd#4716).
        entry["validationConcurrent"] = True
        with contextlib.suppress(WorldError):
            got = host.machine_get(str(machine_id))
            if got.success:
                actions.append(f"adopted Loam OS run {run_id} for {entry['branch']} ({machine_id})")
                continue
        actions.append(f"kept Loam OS run {run_id} for {entry['branch']} to poll on next step")
    build = state["lane"].get("checkpointBuild")
    if build:
        build.pop("lastMachinePollAt", None)
        build["interrupted"] = True
    cov = state["lane"].get("coverage")
    if isinstance(cov, dict) and cov.get("machineId") and cov.get("machineRun"):
        cov.pop("lastMachinePollAt", None)
        with contextlib.suppress(WorldError):
            got = host.machine_get(str(cov["machineId"]))
            if got.success:
                actions.append(f"adopted Loam OS coverage run {cov['machineRun']}")


def stop_active_runs(factory: Factory, state: dict[str, Any]) -> None:
    """Stop and destroy active Loam OS runs on forced lane shutdown."""
    host = factory.world.loam_os
    if host is None:
        return
    for entry in state["queue"]:
        if entry.get("state") == "validating" and entry.get("machineRun"):
            with contextlib.suppress(WorldError):
                host.run_stop(str(entry["machineRun"]), reason="lane-stop")
        if entry.get("machineId"):
            destroy_machine(factory.world, entry, reason="lane-stop", force=True)
    cov = state["lane"].get("coverage")
    if isinstance(cov, dict) and cov.get("machineRun"):
        with contextlib.suppress(WorldError):
            host.run_stop(str(cov["machineRun"]), reason="lane-stop")
        destroy_machine(factory.world, cov, reason="lane-stop", force=True)
    build = state["lane"].get("checkpointBuild")
    if build:
        if build.get("machineRun"):
            with contextlib.suppress(WorldError):
                host.run_stop(build["machineRun"], reason="lane-stop")
        build["cleanup"] = "lane-stop"
        with contextlib.suppress(WorldError):
            destroyed = host.machine_destroy(build["machineId"], reason="lane-stop", force=True)
            if destruction_confirmed(destroyed):
                state["lane"].pop("checkpointBuild")
    state["lane"].pop("checkpointPending", None)
    pending_cov = state["lane"].pop("coveragePending", None)
    if isinstance(pending_cov, dict) and pending_cov.get("machineId"):
        destroy_machine(factory.world, pending_cov, reason="lane-stop", force=True)
