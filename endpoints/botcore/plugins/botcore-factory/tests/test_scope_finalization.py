"""A committed hold must not publish a seat ahead of durable recovery (#5090)."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from datetime import timedelta
from threading import Barrier

import pytest
from test_scope_hold import BRANCH, Authority, authorize_resume, resume, views
from test_scope_hold import full as full

from botcore_factory import cells, scope_hold
from botcore_factory.runtime import Refusal


def commit(factory):
    return scope_hold.transition(factory, BRANCH, "proof-1", "chief", resume=False)


def finalize(factory):
    return scope_hold.finalize(factory, BRANCH, "proof-1", "chief")


class DelayedCheckpoint(Authority):
    def __init__(self):
        super().__init__()
        self.reads = []

    @contextmanager
    def confirmations(self, proof):
        self.reads.append(proof)
        yield replace(self.confirmed(), checkpoint=None)


def test_delayed_checkpoint_keeps_the_seat_after_restart(full):
    run, factory = full
    authority = DelayedCheckpoint()
    factory.scope_authority = authority
    commit(factory)
    reopened = run.factory()
    reopened.scope_authority = authority
    reopened.world.github.list_claims = factory.world.github.list_claims
    with pytest.raises(Refusal, match="Fresh protection"):
        finalize(reopened)
    assert authority.reads == ["proof-1"]
    state = reopened.store.read()
    assert state["cells"][0]["scopeHold"] == state["scopeTransitions"]["proof-1"]
    ready = [view["canStartCell"] for view in views(reopened)]
    events = [event["type"] for event in state["events"]]
    try:
        cells.register(reopened, [102], "fix/second", "sol/high", "other-owner")
    except Refusal as error:
        registration = error.code
    else:
        registration = "accepted"
    assert (ready, events, registration) == ([False, False], [], "CELLS_FULL")


@pytest.mark.parametrize("first", ["protection", "checkpoint"])
def test_both_independent_confirmations_are_required_in_either_order(full, first):
    run, factory = full
    commit(factory)
    source = factory.scope_authority
    pair = source.confirmed()
    other = "protection" if first == "checkpoint" else "checkpoint"
    source.confirmed = lambda: replace(pair, **{other: None})
    before = run.state()
    with pytest.raises(Refusal):
        finalize(factory)
    assert run.state() == before
    source.confirmed = lambda: pair
    assert finalize(factory)
    assert all(view["canStartCell"] for view in views(run.factory()))
    assert [e["type"] for e in run.state()["events"]] == ["queue-room"]
    cells.register(factory, [102], "fix/second", "sol/high", "other-owner")
    assert not any(view["canStartCell"] for view in views(factory))
    authorize_resume(factory)
    with pytest.raises(Refusal) as e:
        resume(factory)
    assert e.value.code == "CELLS_FULL"


@pytest.mark.parametrize("source", ["protection", "checkpoint"])
@pytest.mark.parametrize("change", ["operation", "swapped", "stale", "expired", "future", "naive"])
def test_partial_or_uncertain_supply_never_publishes(full, source, change):
    run, factory = full
    commit(factory)
    supplier = factory.scope_authority
    pair = supplier.confirmed()
    value = getattr(pair, source)
    now = factory.world.clock.now()
    changes = {
        "operation": {"target": "0" * 64},
        "swapped": {"source": "checkpoint" if source == "protection" else "protection"},
        "stale": {"observed": now - timedelta(seconds=1)},
        "expired": {"expires": now},
        "future": {"observed": now + timedelta(seconds=1)},
        "naive": {"observed": now.replace(tzinfo=None)},
    }
    supplier.confirmed = lambda: replace(pair, **{source: replace(value, **changes[change])})
    before = run.state()
    with pytest.raises(Refusal):
        finalize(factory)
    assert run.state() == before
    assert len(cells.holding_seats(before)) == 1


@pytest.mark.parametrize(
    "changes",
    [
        {"incarnation": "new-claim"},
        {"revision": "new-revision"},
        {"run": "new-run"},
        {"head": "b" * 40},
        {"authorized": False},
        {"quiescent": False},
        {"fenced": False},
        {"claim_until": "2030-01-07T00:00:00Z"},
        {"scope": "different"},
    ],
)
def test_even_agreeing_suppliers_cannot_change_the_committed_operation(full, changes):
    run, factory = full
    commit(factory)
    source = factory.scope_authority
    source.proof = replace(source.proof, **changes)
    before = run.state()
    with pytest.raises(Refusal):
        finalize(factory)
    assert run.state() == before


def test_no_resume_before_finalization_or_reuse_after_resume(full):
    run, factory = full
    commit(factory)
    original = factory.scope_authority.proof
    authorize_resume(factory)
    with pytest.raises(Refusal, match="not finalized"):
        resume(factory)
    factory.scope_authority.proof = original
    assert finalize(factory)
    authorize_resume(factory, incarnation="replaced")
    with pytest.raises(Refusal):
        resume(factory)
    authorize_resume(factory, incarnation=original.incarnation)
    resume(factory)
    factory.scope_authority.proof = original
    with pytest.raises(Refusal):
        finalize(factory)
    assert len(cells.holding_seats(run.state())) == 1
    assert len(run.state()["events"]) == 1


def test_finalization_rechecks_current_claim_and_lane(full, monkeypatch):
    run, factory = full
    commit(factory)
    with monkeypatch.context() as m:
        m.setattr(factory.world.github, "list_claims", lambda stale=None: {})
        with pytest.raises(Refusal, match="membership"):
            finalize(factory)
    with factory.store.update("stop") as state:
        state["lane"]["draining"] = True
    with pytest.raises(Refusal, match="Lane"):
        finalize(factory)
    assert run.state()["events"] == []


def test_concurrent_finalizers_commit_one_record_and_one_event(full):
    run, factory = full
    commit(factory)
    barrier = Barrier(2)

    def finish(_):
        peer = run.factory()
        peer.world.github.list_claims = factory.world.github.list_claims
        peer.scope_authority = Authority()
        barrier.wait(timeout=5)
        return finalize(peer)

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(finish, range(2))) == [False, True]
    state = run.state()
    assert list(state["scopeFinalizations"]) == ["proof-1"]
    assert [event["type"] for event in state["events"]] == ["queue-room"]


def test_finalization_commit_failure_then_lost_reply(full, monkeypatch):
    run, factory = full
    commit(factory)
    original = run.state()
    write = factory.store._write
    saved = []

    def interrupt(state):
        assert factory.store.lock_path.exists()
        assert state["scopeFinalizations"]["proof-1"]
        assert [event["type"] for event in state["events"]] == ["queue-room"]
        if not saved:
            saved.append(True)
            raise OSError("before commit")
        write(state)
        raise TimeoutError("lost reply")

    monkeypatch.setattr(factory.store, "_write", interrupt)
    with pytest.raises(OSError, match="before commit"):
        finalize(factory)
    assert run.state() == original
    with pytest.raises(TimeoutError):
        finalize(factory)
    reopened = run.factory()
    reopened.scope_authority = Authority()
    before = run.state()
    assert finalize(reopened) is False
    with pytest.raises(Refusal):
        scope_hold.finalize(reopened, BRANCH, "other-proof", "chief")
    assert run.state() == before
    assert len(before["events"]) == 1


@pytest.mark.parametrize("key", ["scopePins", "scopeTransitions", "scopeFinalizations"])
def test_partial_restore_still_occupies_the_seat(full, key):
    run, factory = full
    commit(factory)
    assert finalize(factory)
    with factory.store.update("partial restore") as state:
        state[key].clear()
    assert not any(v["canStartCell"] for v in views(run.factory()))
    with pytest.raises(Refusal) as err:
        cells.register(factory, [102], "fix/second", "sol/high", "other-owner")
    assert err.value.code == "CELLS_FULL"
    with pytest.raises(Refusal):
        finalize(factory)
    assert len(run.state()["events"]) == 1


def test_lost_cell_confirmation_cannot_be_recreated_from_history(full):
    run, factory = full
    commit(factory)
    assert finalize(factory)
    with factory.store.update("partial cell") as state:
        state["cells"][0].pop("scopeRelease", None)
    assert len(cells.holding_seats(run.state())) == 1
    with pytest.raises(Refusal):
        finalize(factory)
    assert len(run.state()["events"]) == 1
