"""Completed work releases execution capacity, never ownership or host occupancy (#5072)."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
from datetime import datetime
from threading import Barrier

import pytest

from botcore_factory import cells, foreman, handoff, machines, queue, scope_hold
from botcore_factory.claims import Claim
from botcore_factory.runtime import Refusal
from botcore_factory.status import compact_status, lane_status

BRANCH = "fix/first"
HEAD = "a" * 40
UNTIL = "2030-01-06T00:00:00Z"
CELL = dict(
    branch=BRANCH,
    issues=[101],
    state="working",
    thread="worker",
    writer="writer-1",
    machine="workstation",
    claimMachine="workstation",
    worktree="/tmp/first",
    registeredAt="2030-01-04T00:00:00Z",
    leaseUntil=UNTIL,
    plan="plan-a",
)


@pytest.fixture
def full(make_run, monkeypatch):
    run = make_run(
        now="2030-01-05T12:00:00Z",
        worktrees={"/tmp/first": {"branch": BRANCH, "head": HEAD}},
        issues=[
            {
                "number": 102,
                "labels": ["status:planned", "execution:bounded", "area:core"],
                "assignees": [],
                "openPrs": [],
                "createdAt": "2030-01-01T09:00:00Z",
            }
        ],
    )
    factory = run.factory()
    with factory.store.update("full lane") as state:
        state["lane"].update(runId="run-26", running=True)
        state["dials"]["cells.max"] = 1
        state["cells"].append(deepcopy(CELL))
        foreman.take(state, "chief", "lane-wait", factory.world.clock.now())
    monkeypatch.setattr(
        factory.world.github,
        "list_claims",
        lambda stale=None: {101: Claim(BRANCH, "workstation", UNTIL)},
    )
    factory.scope_authority = Authority()
    return run, factory


def views(factory):
    return [lane_status(factory, None, None), compact_status(factory)]


def test_full_lane_releases_exactly_one_seat(full):
    run, factory = full
    assert all(not view["canStartCell"] and "seat" in view["reason"] for view in views(factory))
    assert cells.seated(run.state()) == cells.holding_seats(run.state()) == [CELL]
    hold(factory)
    restarted = run.factory()
    state = restarted.store.read()
    assert len(cells.seated(state)) == 1
    assert not cells.holding_seats(state)
    assert all(view["canStartCell"] and view["nextIssue"] == 102 for view in views(restarted))
    assert [e["type"] for e in state["events"]] == ["queue-room"]
    assert {k: state["cells"][0][k] for k in CELL if k != "state"} == {
        k: v for k, v in CELL.items() if k != "state"
    }


def hold(factory):
    receipt = scope_hold.transition(factory, BRANCH, "proof-1", "chief", resume=False)
    assert scope_hold.finalize(factory, BRANCH, "proof-1", "chief")
    return receipt


def test_missing_receipt_cannot_free_capacity(full):
    run, factory = full
    hold(factory)
    with factory.store.update("missing receipt") as state:
        del state["scopeTransitions"]
    state = run.factory().store.read()
    assert len(cells.seated(state)) == len(cells.holding_seats(state)) == 1
    authorize_resume(factory)
    with pytest.raises(Refusal):
        resume(factory)


class Authority:
    def __init__(self):
        self.proof = scope_hold.Evidence(
            "proof-1",
            "example-org/example-repo",
            "run-26",
            "chief",
            {k: v for k, v in CELL.items() if k != "state"},
            HEAD,
            "bounded-v1",
            UNTIL,
            None,
            completed=True,
            quiescent=True,
            fenced=True,
            authorized=True,
            incarnation="claim-1",
            revision="revision-1",
        )

    @contextmanager
    def confirmations(self, proof):
        yield self.confirmed()

    def confirmed(self):
        ev = self.proof
        at = "2030-01-05T12:00:00Z"
        row = dict(
            branch=ev.binding["branch"],
            proof=ev.proof,
            state="scope-held",
            at=at,
            head=ev.head,
            scope=ev.scope,
            resumes=None,
            repo=ev.repo,
            run=ev.run,
            claimUntil=ev.claim_until or ev.binding["leaseUntil"],
            binding=ev.binding,
        )
        digest = scope_hold.target(row, ev.incarnation, ev.revision)
        protection = scope_hold.Confirmation(
            "protection", digest, datetime.fromisoformat(at), datetime.fromisoformat(UNTIL)
        )
        return scope_hold.Observations(ev, protection, replace(protection, source="checkpoint"))

    @contextmanager
    def host_move(self, repo):
        yield True

    @contextmanager
    def exclusive(self, proof):
        yield self.proof


def resume(factory, proof="resume-1"):
    return scope_hold.transition(factory, BRANCH, proof, "chief", resume=True)


def authorize_resume(factory, **fields):
    factory.scope_authority.proof = replace(
        factory.scope_authority.proof, **{"proof": "resume-1", "resumes": "proof-1", **fields}
    )


def test_restart_requires_new_authority_and_reacquires_before_effects(full, monkeypatch):
    run, factory = full
    hold(factory)
    before = run.state()
    with pytest.raises(Refusal):
        hold(factory)
    restarted = run.factory()
    with pytest.raises(Refusal):
        resume(restarted)
    restarted.scope_authority = Authority()
    monkeypatch.setattr(restarted.world.github, "list_claims", factory.world.github.list_claims)
    authorize_resume(restarted, resumes="other")
    with pytest.raises(Refusal):
        resume(restarted)
    assert run.state() == before
    authorize_resume(restarted)
    assert resume(restarted)["state"] == "working"
    assert cells.holding_seats(run.state()) == [CELL]
    with pytest.raises(Refusal):
        resume(restarted)
    with pytest.raises(Refusal):
        hold(restarted)
    assert len(run.state()["events"]) == 1


@pytest.mark.parametrize(
    "changes",
    [
        {"completed": False},
        {"quiescent": None},
        {"fenced": False},
        {"authorized": False},
        {"scope": ""},
        {"repo": "foreign/repo"},
        {"session": "other"},
        {"run": "run-27"},
        {"proof": "replayed"},
        {"head": "b" * 40},
        {"valid_until": "2030-01-05T12:00:00Z"},
        {"valid_until": "bad"},
        {"resumes": "proof-1"},
    ],
)
def test_uncertain_proof_never_releases_capacity(full, changes):
    run, factory = full
    before = run.state()
    factory.scope_authority.proof = replace(factory.scope_authority.proof, **changes)
    with pytest.raises(Refusal):
        hold(factory)
    assert run.state() == before


@pytest.mark.parametrize(
    "field",
    [
        "thread",
        "writer",
        "worktree",
        "issues",
        "registeredAt",
        "claimMachine",
        "leaseUntil",
        "machine",
        "plan",
    ],
)
def test_identity_changes_refuse_completion_and_resume(full, field):
    run, factory = full
    proof = factory.scope_authority.proof
    changed = {**proof.binding, field: [103] if field == "issues" else "replacement"}
    factory.scope_authority.proof = replace(proof, binding=changed)
    with pytest.raises(Refusal):
        hold(factory)
    factory.scope_authority.proof = proof
    hold(factory)
    with factory.store.update("drift") as state:
        state["cells"][0].update(changed)
    authorize_resume(factory, binding=changed)
    assert len(cells.holding_seats(run.state())) == 1
    with pytest.raises(Refusal):
        resume(factory)


@pytest.mark.parametrize("resuming", [False, True])
@pytest.mark.parametrize(
    "condition",
    [
        "lost",
        "missing",
        "pending",
        "dirty",
        "queue",
        "held",
        "draining",
        "paused",
        "attaching",
        "failed write",
    ],
)
def test_failure_preserves_state(full, monkeypatch, resuming, condition):
    run, factory = full
    if resuming:
        hold(factory)
        authorize_resume(factory)
    if condition in ("lost", "missing"):
        monkeypatch.setattr(
            factory.world.github,
            "list_claims",
            lambda stale=None: {} if condition == "lost" else None,
        )
    elif condition == "dirty":
        monkeypatch.setattr(factory.world.git, "uncommitted", lambda path: ["changed"])
    elif condition == "pending":
        monkeypatch.setattr(factory.world.git, "handoff_inbox", lambda: [{"branch": BRANCH}])
    elif condition == "failed write":

        def fail(state):
            raise OSError("disk full")

        monkeypatch.setattr(factory.store, "_write", fail)
    else:
        with factory.store.update("changed evidence") as state:
            if condition in ("queue", "held"):
                state[condition].append({"branch": BRANCH})
            elif condition == "attaching":
                state["cells"][0]["writerPending"] = True
            else:
                state["lane"][condition] = True
    before = run.state()
    with pytest.raises(OSError if condition == "failed write" else Refusal):
        (resume if resuming else hold)(factory)
    assert run.state() == before


def test_held_work_cannot_be_dropped_reassigned_or_handed_off(full):
    run, factory = full
    hold(factory)
    before = run.state()
    for act in (
        lambda: cells.drop(factory, BRANCH, "drop"),
        lambda: cells.attach(factory, BRANCH, "next"),
        lambda: cells.park(factory, BRANCH, "why?"),
        lambda: cells.register(factory, [101], "fix/other", "sol/high", None),
        lambda: queue._find_cell(run.state(), BRANCH),
        lambda: handoff._find_cell_in_view(run.state(), BRANCH),
        lambda: queue.record_review(factory, CELL["worktree"], []),
    ):
        with pytest.raises(Refusal) as err:
            act()
        assert err.value.code == "SCOPE_PROTECTED"
    req = {"id": "pending", "branch": BRANCH, "head": HEAD}
    assert not handoff._select_eligible_inbox_requests(factory, run.state(), [req], set(), [])
    assert run.state() == before


def test_no_new_room_preserves_other_holds(full):
    run, factory = full
    with factory.store.update("spare space") as state:
        state["dials"]["cells.max"] = 2
        state["held"].append({"branch": "other", "holdReason": "gate-change"})
        state["events"].append({"id": "ev-1", "type": "ejected", "open": True, "branch": "other"})
    before = run.state()
    hold(factory)
    assert run.state()["events"] == before["events"]
    assert run.state()["held"] == before["held"]


def test_competing_resumptions_take_last_slot_once(full):
    run, factory = full
    hold(factory)
    authorize_resume(factory)
    with factory.store.update("replacement took capacity") as state:
        state["cells"].append({"branch": "other", "state": "working"})
    with pytest.raises(Refusal) as err:
        resume(factory)
    assert err.value.code == "CELLS_FULL"
    assert run.state()["cells"][0]["state"] == "scope-held"
    with factory.store.update("replacement finished") as state:
        state["cells"].pop()
    ready = Barrier(2)

    def compete(proof):
        other = run.factory()
        other.world.github.list_claims = factory.world.github.list_claims
        other.scope_authority = Authority()
        authorize_resume(other, proof=proof)
        ready.wait(timeout=5)
        try:
            return resume(other, proof)["state"]
        except Refusal as exc:
            return exc.code

    with ThreadPoolExecutor(2) as pool:
        answers = list(pool.map(compete, ["resume-1", "resume-2"]))
    assert sorted(answers) == ["SCOPE_PROTECTED", "working"]
    assert len(cells.holding_seats(run.state())) == 1


async def test_commands_disabled_without_independent_authority(full):
    run, _ = full
    for command in ("cell_scope_hold", "cell_scope_resume"):
        result = await run.call(command, branch=BRANCH, proof="proof-1", session="chief")
        assert not result.success and result.error.code == "SCOPE_PROTECTED"
        result = await run.call(
            command, run.host("factory-cell"), branch=BRANCH, proof="proof-1", session="chief"
        )
        assert not result.success and result.error.code != "SCOPE_PROTECTED"


def test_distinct_branch_cannot_overwrite_held_attachment(full):
    run, factory = full
    hold(factory)
    with factory.store.update("separate assignment") as state:
        state["cells"].append({"branch": "fix/new", "issues": [102], "state": "registered"})
    before = run.state()
    for thread, path in [("worker", None), ("another", CELL["worktree"])]:
        with pytest.raises(Refusal, match="owns this target"):
            cells.attach(factory, "fix/new", thread, path)
    assert run.state() == before


def test_host_recovery_and_drain_cannot_discard_hold(full, make_run, monkeypatch):
    run, factory = full
    hold(factory)
    monkeypatch.setattr(
        factory.world.git,
        "handoff_status",
        lambda: {"cells": [{"branch": BRANCH, "state": "scope-held", "issues": [101]}]},
    )
    with pytest.raises(Refusal):
        machines._read_session_snapshots(factory)
    other = make_run("running")
    with other.store.update("existing hold") as state:
        state["cells"].append(run.state()["cells"][0])
    with pytest.raises(Refusal):
        machines.host_set(other.factory(), "mini", True, False)
    assert not other.state()["lane"]["draining"]


def test_authoritative_claim_clock_and_exact_membership(full, monkeypatch):
    run, factory = full
    until = "2030-01-06T00:00:03Z"
    proof = factory.scope_authority.proof
    monkeypatch.setattr(
        factory.world.github,
        "list_claims",
        lambda stale=None: {101: Claim(BRANCH, "workstation", until)},
    )
    with pytest.raises(Refusal):
        hold(factory)
    factory.scope_authority.proof = replace(proof, claim_until=until)
    hold(factory)
    assert run.state()["cells"][0]["scopeHold"]["claimUntil"] == until


@pytest.mark.parametrize("case", ["extra", "inbox"])
def test_overlapping_membership_not_just_branch(full, monkeypatch, case):
    run, factory = full
    if case == "extra":
        monkeypatch.setattr(
            factory.world.github,
            "list_claims",
            lambda stale=None: {i: Claim(BRANCH, "workstation", UNTIL) for i in (101, 102)},
        )
    else:
        monkeypatch.setattr(
            factory.world.git, "handoff_inbox", lambda: [{"branch": "other", "issues": [101]}]
        )
    with pytest.raises(Refusal):
        hold(factory)
    assert run.state()["cells"] == [CELL]


def test_marker_failure_does_not_strand_writer(full, monkeypatch, tmp_path):
    run, factory = full

    def fail(*args):
        raise OSError("marker")

    monkeypatch.setattr(cells.cell_env, "write_cell_marker", fail)
    with pytest.raises(OSError):
        cells.attach(factory, BRANCH, "worker", str(tmp_path))
    assert run.state()["cells"] == [CELL]


def test_preferred_new_plan_cannot_displace_eligible_original(full, monkeypatch):
    _, factory = full
    hold(factory)
    authorize_resume(factory)
    plan = next(p for p in cells.read_plans(factory) if p.id == "plan-a")
    monkeypatch.setattr(
        cells, "read_plans", lambda f: [replace(plan, used=50), replace(plan, id="other", used=10)]
    )
    assert resume(factory)["state"] == "working"


def test_drift_quarantines_original_work_but_permits_independent_registration(full, monkeypatch):
    run, factory = full
    hold(factory)
    monkeypatch.setattr(factory.world.git, "uncommitted", lambda path: ["scratch"])
    authorize_resume(factory)
    with pytest.raises(Refusal, match="Worktree"):
        resume(factory)
    cells.register(factory, [102], "fix/second", "sol/high", "other-owner")
    state = run.state()
    assert len(cells.seated(state)) == 2 and len(cells.holding_seats(state)) == 1
    assert state["cells"][0]["scopeHold"]["head"] == HEAD


def test_writer_fence_survives_lost_reply_and_restart(full, tmp_path, monkeypatch):
    run, factory = full
    fence = tmp_path / "frozen"

    class External(Authority):
        @contextmanager
        def exclusive(self, proof):
            fence.write_text(proof)
            yield self.proof
            raise TimeoutError("commit reply lost")

        def write(self):
            if fence.exists():
                raise PermissionError("fenced")
            return "wrote"

    source = External()
    factory.scope_authority = source
    write = factory.store._write

    def commit(state):
        with ThreadPoolExecutor(1) as pool, pytest.raises(PermissionError):
            pool.submit(source.write).result()
        write(state)

    monkeypatch.setattr(factory.store, "_write", commit)
    with pytest.raises(TimeoutError):
        hold(factory)
    fresh = run.factory()
    with pytest.raises(PermissionError):
        External().write()
    assert scope_hold.receipt(fresh, "proof-1", "chief")["state"] == "scope-held"
    with pytest.raises(Refusal):
        scope_hold.receipt(fresh, "proof-1", "stranger")
    with pytest.raises(Refusal):
        scope_hold.receipt(fresh, "never-committed", "chief")
    assert run.state()["events"] == []
    assert scope_hold.finalize(factory, BRANCH, "proof-1", "chief")
    assert len(run.state()["events"]) == 1


@pytest.mark.parametrize("corruption", ["session", "resumed", "pending"])
def test_inconsistent_hold_still_costs_a_seat(full, corruption):
    run, factory = full
    hold(factory)
    state = run.state()
    if corruption == "session":
        state["cells"][0]["session"] = True
    elif corruption == "resumed":
        state["scopeTransitions"]["other"] = {"resumes": "proof-1"}
    else:
        state["queue"].append({"branch": BRANCH})
    assert len(cells.holding_seats(state)) == 1


def test_gateway_stale_flag_overrides_local_clock(full, monkeypatch):
    _, factory = full
    monkeypatch.setattr(
        factory.world.github,
        "list_claims",
        lambda stale=None: {} if stale is False else {101: Claim(BRANCH, "workstation", UNTIL)},
    )
    with pytest.raises(Refusal):
        hold(factory)


def test_recovery_needs_shared_authority_even_before_publication(make_run):
    class Uncertain(Authority):
        @contextmanager
        def host_move(self, repo):
            yield None

    run = make_run("running")
    factory = run.factory()
    factory.scope_authority = Uncertain()
    with pytest.raises(Refusal) as exc:
        machines.host_set(factory, "mini", False, True)
    assert exc.value.code == "SCOPE_PROTECTED"
    assert run.world_data()["laneHost"] == "workstation"


def test_remote_session_cannot_publish_overlapping_hold(make_run, monkeypatch):
    run = make_run(
        "running",
        thisMachine="laptop",
        worktrees={"wt/other": {"branch": "fix/new", "head": HEAD, "clean": True}},
    )
    factory = run.factory()
    monkeypatch.setattr(
        factory.world.git,
        "handoff_status",
        lambda: {"cells": [{"branch": BRANCH, "issues": [101], "state": "scope-held"}]},
    )
    with pytest.raises(Refusal) as exc:
        handoff.lane_handoff(factory, "wt/other", session=True, issues=[101])
    assert exc.value.code == "SCOPE_PROTECTED"
    assert not factory.world.git.handoff_inbox()


def test_two_held_owners_compete_for_one_free_slot(full, monkeypatch):
    run, factory = full
    hold(factory)
    second = {
        **CELL,
        "branch": "fix/second",
        "issues": [103],
        "thread": "next",
        "writer": "writer-2",
        "worktree": "/tmp/second",
    }
    run.change_world(worktrees={"/tmp/second": {"branch": "fix/second", "head": HEAD}})
    with factory.store.update("next registered") as state:
        state["cells"].append(second)

    def owner(cell, proof, prior):
        other = run.factory()
        other.scope_authority = Authority()
        authorize_resume(
            other,
            proof=proof,
            resumes=prior,
            binding={k: v for k, v in cell.items() if k != "state"},
        )
        monkeypatch.setattr(
            other.world.github,
            "list_claims",
            lambda stale=None: {
                i["issues"][0]: Claim(i["branch"], "workstation", UNTIL) for i in (CELL, second)
            },
        )
        return other

    next_owner = owner(second, "hold-2", None)
    scope_hold.transition(next_owner, "fix/second", "hold-2", "chief", resume=False)
    assert scope_hold.finalize(next_owner, "fix/second", "hold-2", "chief")
    ready = Barrier(2)

    def compete(item):
        cell, proof, prior = item
        other = owner(cell, proof, prior)
        ready.wait(timeout=5)
        try:
            return scope_hold.transition(other, cell["branch"], proof, "chief", resume=True)[
                "state"
            ]
        except Refusal as exc:
            return exc.code

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(compete, [(CELL, "r1", "proof-1"), (second, "r2", "hold-2")]))
    assert sorted(results) == ["CELLS_FULL", "working"]
    assert len(cells.seated(run.state())) == 2 and len(cells.holding_seats(run.state())) == 1
