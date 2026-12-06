"""Choosing the lane host: each machine probes itself and publishes a readiness record to
``refs/factory/hosts/<alias>`` on origin (its public alias, never its host name);
``lane-host-list`` reads the records, a record's age deciding ``reachable``; ``lane-host-set``
writes the host to the repository variable ``FACTORY_LANE_HOST``, so every machine reads the
same answer.

A move is refused while anything is queued or held, a cell is active or the lane runs
(``LANE_BUSY``), here or (for a machine that is not the host) as origin's queue refs show it. A
planned move drains: no new cells, and the move happens at ``queue-empty``. A host that went
offline is replaced with ``recover``, which rebuilds the queue from ``refs/factory/queue/*`` and
the cells from the claims on GitHub; a person confirms it (botcore's host does not carry
confirmations yet).
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from afd import Recovery

from botcore_factory import capacity
from botcore_factory.cells import seated
from botcore_factory.claims import format_time, parse_time
from botcore_factory.intake import read_backlog
from botcore_factory.lane_host import host_lock
from botcore_factory.lane_process import toolchain_mismatches
from botcore_factory.runtime import EXTERNAL, Factory, Refusal, call, fix_input
from botcore_factory.world import LANE_HOST_VARIABLE, HostRecord, WorldError

#: A record older than this is from a machine that has stopped probing: not reachable.
STALE_AFTER = timedelta(hours=24)


def readiness(factory: Factory) -> list[str]:
    """What this machine lacks to host the lane."""
    world, config = factory.world, factory.config
    missing = []
    if not world.github.signed_in():
        missing.append("gh sign-in")
    if not world.github.gateway_ready():
        missing.append("factory gateway")
    if not world.git.origin_reachable():
        missing.append("origin fetch")
    commands = [
        config.validate_command,
        config.install,
        config.coverage,
        *[stage.run for stage in config.prequeue],
    ]
    for program in sorted({command[0] for command in commands if command}):
        if not world.machine.has_program(program):
            missing.append(program)
    if not world.machine.symlinks():
        missing.append("symlinks")
    # The gateway owner's token belongs in a password manager, not on a machine whose agents run
    # as the owner (#4169): a file holding it makes the machine unfit to host the lane.
    missing += [
        f"the owner token off disk ({name} holds one)"
        if name.rsplit("/", 1)[-1].startswith("owner.token")
        else f"the owner token off disk ({name} cannot be listed)"
        for name in world.machine.owner_token_files()
    ]
    missing += toolchain_mismatches(factory)
    return missing


def probe(factory: Factory) -> dict[str, Any]:
    """Publish this machine's record under its alias. A record or ``FACTORY_LANE_HOST`` value
    still under another of its names (its host name from before aliases, or an alias it
    replaced) moves over: the record
    is published under the alias before the old one is deleted, and the variable is rewritten
    only when it already names this machine, so the lane host never goes unset."""
    world = factory.world
    me, names = world.machine.alias(), world.machine.names()
    mine = sorted((r for r in world.git.host_records() if r.id in names), key=lambda r: r.id != me)
    previous = mine[0] if mine else None
    # A name the operator gave stays; one that was only the record's own id is not carried over.
    kept_name = previous.name if previous and previous.name not in names else None
    cores = world.machine.cores()
    memory_gb = round(world.machine.memory_gb(), 1)
    local = capacity.local_measurement(factory, cores, memory_gb)
    if local is not None:
        measured, suggested_slots = local
    else:
        # Measurement carries over: a probe reads capacity, the lane measures validations.
        measured = previous.measured if previous else False
        suggested_slots = previous.suggested_slots if previous else 1
    record = HostRecord(
        id=me,
        name=kept_name or me,
        cores=cores,
        memory_gb=memory_gb,
        free_disk_gb=round(world.machine.free_disk_gb(str(factory.target)), 1),
        missing=tuple(readiness(factory)),
        measured=measured,
        suggested_slots=suggested_slots,
        probed_at=format_time(world.clock.now()),
    )
    world.git.publish_host_record(record)
    moved: dict[str, Any] = {}
    # The variable first, so it never names a record already deleted.
    lane_host = world.github.get_variable(LANE_HOST_VARIABLE)
    if lane_host and lane_host != me and lane_host in names:
        world.github.set_variable(LANE_HOST_VARIABLE, me)
        moved["laneHost"] = {"from": lane_host, "to": me}
    old = [r.id for r in mine if r.id != me]
    for host_id in old:
        world.git.delete_host_record(host_id)
    if old:
        moved["records"] = old
    # Nothing is left under an alias it replaced: it stops answering to them, so another
    # machine that takes one is not mistaken for this one. Not if the alias changed while it
    # ran: the next probe moves over to the new one, and forgets then.
    if world.machine.alias() == me:
        world.machine.forget_previous_aliases()
    return {"record": record.describe(), **({"moved": moved} if moved else {})}


def view(factory: Factory, record: HostRecord) -> dict[str, Any]:
    now = factory.world.clock.now()
    reachable = record.probed_at is None or now - parse_time(record.probed_at) <= STALE_AFTER
    shown = record.describe()
    shown.update(reachable=reachable, ready=reachable and not record.missing)
    return shown


def host_list(factory: Factory) -> dict[str, Any]:
    return {"machines": [view(factory, r) for r in factory.world.git.host_records()]}


def _busy(factory: Factory, state: dict[str, Any]) -> list[str]:
    reasons = []
    if state["queue"] or state["held"]:
        reasons.append(f"{len(state['queue'])} queued and {len(state['held'])} held here")
    if seated(state):
        reasons.append(f"{len(seated(state))} cells active")
    if host_lock(factory).live_holder() is not None:
        reasons.append("the lane is running")
    refs = factory.world.git.queue_refs()
    if refs and not state["queue"]:
        reasons.append(f"{len(refs)} branches queued on origin")
    return reasons


def host_set(factory: Factory, host_id: str, drain: bool, recover: bool) -> dict[str, Any]:
    if drain and recover:
        raise Refusal(
            "VALIDATION_ERROR",
            "drain and recover are two ways to move; pass one",
            "drain for a planned move, recover for a host that went offline",
            recovery=fix_input("drain", "recover"),
        )
    world = factory.world
    records_by_id = {record.id: record for record in world.git.host_records()}
    if host_id not in records_by_id:
        raise Refusal(
            "NOT_FOUND",
            f"No readiness record for {host_id}",
            "lane-host-list shows the machines that have published one; run lane-host-probe "
            "on a new machine first",
            recovery=call("lane-host-list"),
        )
    shown = view(factory, records_by_id[host_id])
    if not shown["ready"]:
        lacks = ", ".join(shown["missing"]) or "a recent readiness record (unreachable)"
        raise Refusal(
            "HOST_NOT_READY",
            f"{host_id} is not ready: it lacks {lacks}",
            f"Fix what it lacks, run lane-host-probe on {host_id}, then retry",
            recovery=EXTERNAL,
        )
    current = world.github.get_variable(LANE_HOST_VARIABLE)
    if current == host_id:
        return {"host": {"id": host_id}, "previous": current}
    if current in world.machine.names() and host_id == world.machine.alias():
        # This machine, moving to its alias from an older name: a rename, not a move, so drain
        # and recover have nothing to do. Never the other way: an old name stays off GitHub.
        world.github.set_variable(LANE_HOST_VARIABLE, host_id)
        return {"host": {"id": host_id}, "previous": current}
    elsewhere = bool(current) and current not in world.machine.names()
    gone = current in records_by_id and not view(factory, records_by_id[current])["reachable"]
    if drain and elsewhere:
        # Only the lane on the current host acts on a drain, at queue-empty (#3937): here it
        # would mark this machine draining while that lane keeps starting cells, and this
        # machine's store cannot tell whether that lane is busy.
        raise Refusal(
            "NOT_LANE_HOST",
            f"The lane runs on {current}, not on this machine, so a drain here would never move it",
            f"{current} is unreachable: recover the queue and claims here with "
            f"lane-host-set {host_id} recover (a person confirms)"
            if gone
            else f"Run lane-host-set {host_id} with drain on {current}",
            recovery=EXTERNAL,
        )
    with factory.store.update(f"lane-host-set {host_id}") as state:
        if recover:
            rebuilt = _recover(factory, state)
            world.github.set_variable(LANE_HOST_VARIABLE, host_id)
            return {"host": {"id": host_id}, "previous": current, "rebuilt": rebuilt}
        busy = _busy(factory, state) if current else []
        if busy and drain:
            state["lane"].update(draining=True, drainTo=host_id)
            return {"host": {"id": current}, "draining": True, "moveTo": host_id}
        if busy:
            raise Refusal(
                "LANE_BUSY",
                f"The lane on {current} is busy: {'; '.join(busy)}",
                f"{current} is unreachable: recover the queue and claims here with "
                f"lane-host-set {host_id} recover (a person confirms)"
                if gone
                else f"Drain it first: lane-host-set {host_id} with drain, run on {current}, "
                "moves at queue-empty"
                if elsewhere
                else f"Drain it first: lane-host-set {host_id} with drain moves at queue-empty",
                # Recovering an unreachable host needs a person, and so does a drain that must
                # run on another machine (#3937); here, draining is a changed input.
                recovery=EXTERNAL
                if gone or elsewhere
                else Recovery(kind="fix-input", input={"drain": True}),
            )
        world.github.set_variable(LANE_HOST_VARIABLE, host_id)
    return {"host": {"id": host_id}, "previous": current}


def _recover_session_cell(
    branch: str,
    snap_cell: dict[str, Any],
    *,
    claim_machine: str | None = None,
    claimed_issues: list[int] | None = None,
    lease_until: str | None = None,
) -> dict[str, Any]:
    """Rebuild an unseated session cell from the public status snapshot so host recovery preserves
    session ownership, issues, and failing-check evidence independently of fleet claims."""
    snap_machine = str(snap_cell.get("machine") or claim_machine or "remote")
    raw_issues = snap_cell.get("issues")
    merged_issues: list[int] = []
    if isinstance(raw_issues, list):
        for n in raw_issues:
            if isinstance(n, int) and not isinstance(n, bool) and n > 0 and n not in merged_issues:
                merged_issues.append(n)
    for n in claimed_issues or []:
        if n not in merged_issues:
            merged_issues.append(n)
    raw_ejections = snap_cell.get("ejections", 0)
    ejections = (
        raw_ejections
        if isinstance(raw_ejections, int)
        and not isinstance(raw_ejections, bool)
        and raw_ejections >= 0
        else 0
    )
    raw_excused = snap_cell.get("excused", 0)
    excused = (
        min(ejections, raw_excused)
        if isinstance(raw_excused, int) and not isinstance(raw_excused, bool) and raw_excused >= 0
        else 0
    )
    cell: dict[str, Any] = {
        "branch": branch,
        "issues": merged_issues,
        "state": "ejected" if snap_cell.get("state") == "ejected" else "working",
        "route": "session",
        "session": True,
        "plan": "session",
        "ejections": ejections,
        "excused": excused,
        "machine": snap_machine,
        "claimMachine": claim_machine or snap_machine,
        "recovered": True,
    }
    raw_last_ej = snap_cell.get("lastEjection")
    if isinstance(raw_last_ej, dict):
        kept_ej = {
            k: raw_last_ej[k]
            for k in ("attempt", "cause", "at", "excused", "excusedAt")
            if k in raw_last_ej
        }
        if kept_ej:
            cell["lastEjection"] = kept_ej
    if lease_until:
        cell["leaseUntil"] = lease_until
    if isinstance(snap_cell.get("title"), str) and snap_cell["title"]:
        cell["title"] = snap_cell["title"]
    if isinstance(snap_cell.get("bodyFile"), str) and snap_cell["bodyFile"]:
        cell["bodyFile"] = snap_cell["bodyFile"]
    raw_check_failed = snap_cell.get("checkFailed")
    if isinstance(raw_check_failed, dict) and isinstance(raw_check_failed.get("cause"), str):
        kept_cf: dict[str, Any] = {"cause": raw_check_failed["cause"]}
        if isinstance(raw_check_failed.get("head"), str):
            kept_cf["head"] = raw_check_failed["head"]
        if isinstance(raw_check_failed.get("attempt"), int) and not isinstance(
            raw_check_failed.get("attempt"), bool
        ):
            kept_cf["attempt"] = raw_check_failed["attempt"]
        cell["checkFailed"] = kept_cf
    if isinstance(snap_cell.get("gateAllowed"), dict):
        cell["gateAllowed"] = dict(snap_cell["gateAllowed"])
    if isinstance(snap_cell.get("gateChangeApproved"), dict):
        cell["gateChangeApproved"] = dict(snap_cell["gateChangeApproved"])
    return cell


def _read_session_snapshots(factory: Factory) -> dict[str, dict[str, Any]]:
    """Read published session cells from the hand-off status snapshot; refuse recovery on error."""
    try:
        snap = factory.world.git.handoff_status()
    except WorldError as exc:
        raise Refusal(
            "READ_FAILED",
            f"Could not read the hand-off status snapshot before recovery: {exc}",
            "Check origin reachability and retry lane-host-set with recover",
            recovery=EXTERNAL,
        ) from exc
    session_snaps: dict[str, dict[str, Any]] = {}
    if isinstance(snap, dict):
        for c in snap.get("cells", []):
            if isinstance(c, dict) and c.get("session") and isinstance(c.get("branch"), str):
                branch_name = c["branch"].strip()
                if branch_name:
                    session_snaps[branch_name] = c
    return session_snaps


def _recovered_queue_entry(
    factory: Factory,
    ref: dict[str, Any],
    cell_for_branch: dict[str, Any] | None,
    *,
    is_session: bool,
) -> dict[str, Any]:
    branch = ref["branch"]
    session_extras: dict[str, Any] = {}
    if is_session:
        session_extras = {"session": True, "handoff": True, "recovered": True}
        if cell_for_branch is not None:
            if cell_for_branch.get("machine"):
                session_extras["machine"] = cell_for_branch["machine"]
            if isinstance(cell_for_branch.get("title"), str):
                session_extras["title"] = cell_for_branch["title"]
            if isinstance(cell_for_branch.get("bodyFile"), str):
                session_extras["bodyFile"] = cell_for_branch["bodyFile"]
    return {
        "branch": branch,
        "head": ref["head"],
        "state": "queued",
        "attempt": factory.store.next_attempt(branch),
        "issues": cell_for_branch.get("issues", []) if cell_for_branch else [],
        **session_extras,
    }


def _recover(factory: Factory, state: dict[str, Any]) -> dict[str, Any]:
    """Rebuild the queue from origin's queue refs, fleet cells from GitHub's claims, and queued
    session cells from the published hand-off status snapshot."""
    refs = factory.world.git.queue_refs()
    backlog = read_backlog(factory)
    session_snaps = _read_session_snapshots(factory)
    claims_by_branch: dict[str, dict[str, Any]] = {}
    for number, claim in sorted(backlog.claims.items()):
        if claim is None:
            continue
        info = claims_by_branch.setdefault(
            claim.branch,
            {"issues": [], "machine": claim.machine, "leaseUntil": claim.lease_until},
        )
        info["issues"].append(number)
    by_branch: dict[str, dict[str, Any]] = {}
    for branch, info in claims_by_branch.items():
        snap_cell = session_snaps.get(branch)
        if snap_cell is not None:
            by_branch[branch] = _recover_session_cell(
                branch,
                snap_cell,
                claim_machine=info["machine"],
                claimed_issues=info["issues"],
                lease_until=info["leaseUntil"],
            )
        else:
            by_branch[branch] = {
                "branch": branch,
                "issues": list(info["issues"]),
                "state": "working",
                "ejections": 0,
                # From the public claim, so the machine's alias, not its name as cells.py keeps.
                "machine": info["machine"],
                "claimMachine": info["machine"],
                "leaseUntil": info["leaseUntil"],
                "recovered": True,
            }
    queued = []
    for ref in refs:
        branch = ref["branch"]
        snap_cell = session_snaps.get(branch)
        if snap_cell is not None and branch not in by_branch:
            by_branch[branch] = _recover_session_cell(branch, snap_cell)
        queued.append(
            _recovered_queue_entry(
                factory, ref, by_branch.get(branch), is_session=snap_cell is not None
            )
        )
        if branch in by_branch:
            by_branch[branch]["state"] = "queued"
    for branch, snap_cell in session_snaps.items():
        if branch not in by_branch and snap_cell.get("state") == "ejected":
            by_branch[branch] = _recover_session_cell(branch, snap_cell)
    existing_by_branch = {cell["branch"]: idx for idx, cell in enumerate(state["cells"])}
    for branch, cell in by_branch.items():
        if branch not in existing_by_branch:
            state["cells"].append(cell)
        elif branch in session_snaps:
            # Reconcile any stale/parked local cell on the recovery host with the published
            # session so it stays unseated and routes ejections to the session's machine.
            state["cells"][existing_by_branch[branch]] = cell
    state["queue"] = queued
    state["held"] = []
    state["lane"].update(running=False, draining=False, drainTo=None)
    claims = sum(1 for claim in backlog.claims.values() if claim is not None)
    return {"queue": len(queued), "claims": claims}
