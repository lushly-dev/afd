"""Restart and interleaving tests with synthetic identities and inert effects only."""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from dataclasses import replace
from datetime import timedelta
from threading import Barrier

import pytest
from test_state import store

from botcore_factory import attach_receipt as journal

CELL = {
    "branch": "test/one",
    "registeredAt": "2030-01-02T23:59:00Z",
    "leaseUntil": "2030-01-03T01:00:00Z",
    "machine": "host-a",
    "claimMachine": "alias-a",
    "plan": "test-plan",
    "planProvider": "fixture",
    "route": "test",
    "issues": [11, 12],
    "state": "registered",
    "thread": None,
    "threads": [],
    "providerInstance": "restricted-1",
    "configRevision": "revision-1",
}
LOCAL = {"childThreadId": "opaque:child/1", "childRunId": "initial"}
REMOTE = {"remoteChild": {"threadId": "opaque:child/1", "runId": "initial"}}


@pytest.mark.parametrize("receipt", [LOCAL, REMOTE], ids=["local", "remote"])
def test_reopen_preserves_original_launch(tmp_path, receipt):
    original = store(tmp_path)
    with original.update("registered") as state:
        state["cells"].append(CELL.copy())

    before = original.read()["cells"][0]
    launch = journal.retain(original, CELL, "environment-a", receipt)
    assert journal.recall(store(tmp_path), CELL) == launch
    assert (launch.environment, launch.thread, launch.run) == (
        "environment-a",
        "opaque:child/1",
        "initial",
    )
    with pytest.raises(journal.Conflict):
        journal.retain(store(tmp_path), CELL, "environment-a", dict(LOCAL, childRunId="later"))
    assert journal.recall(store(tmp_path), CELL) == launch
    after = store(tmp_path).read()["cells"][0]
    assert {k: v for k, v in after.items() if k != "attachmentReceipt"} == before == CELL
    assert journal.retain(store(tmp_path), CELL, "environment-a", receipt) == launch


@pytest.fixture
def prepared(tmp_path, request):
    native = store(tmp_path)
    with native.update("registered") as state:
        state["cells"].append(deepcopy(CELL))
    launch = journal.retain(native, CELL, "environment-a", LOCAL)
    now = native.clock.now()
    seen = journal.Observation(
        launch,
        "A",
        CELL["providerInstance"],
        CELL["configRevision"],
        now,
        now + timedelta(seconds=7200 if getattr(request, "param", "") == "lease" else 10),
        True,
        True,
    )
    ticket = journal.prepare(native, CELL, "operation-a", lambda: seen)
    return ticket, seen


def recording(tmp_path, calls, stop=None):
    def effect(ticket):
        row = store(tmp_path).read()["attachmentJournal"][ticket.registration]
        assert row["phase"] == "pending"
        assert row["ticket"]["operation"] == ticket.operation
        for step in ("attach", "marker", "writer"):
            calls.append(step)
            if step == stop:
                raise InterruptedError
        return journal.Outcome(ticket.operation, "marker-1", "writer-1")

    return effect


def test_lost_reply_across_restart(prepared, tmp_path):
    ticket, seen = prepared
    calls = []
    effect = recording(tmp_path, calls)
    journal.attach(store(tmp_path), CELL, ticket, lambda: seen, effect)
    reopened = store(tmp_path)

    def unexpected():
        pytest.fail("reconciliation needs no current read")

    assert journal.attach(reopened, CELL, ticket, unexpected, effect) == journal.Outcome(
        "operation-a", "marker-1", "writer-1"
    )
    for changed in (
        replace(ticket, operation="other"),
        replace(ticket, attempt="B"),
        replace(ticket, launch=replace(ticket.launch, thread="other")),
    ):
        with pytest.raises(journal.Conflict):
            journal.attach(reopened, CELL, changed, unexpected, effect)
    with pytest.raises(journal.Conflict):
        journal.prepare(reopened, CELL, "operation-b", lambda: replace(seen, attempt="B"))
    assert calls == ["attach", "marker", "writer"]


@pytest.mark.parametrize("stop", ["attach", "marker", "writer"])
def test_interrupted_effect_is_pending_without_blocking_another_registration(
    tmp_path, prepared, stop
):
    ticket, seen = prepared
    calls = []
    effect = recording(tmp_path, calls, stop)
    with pytest.raises(InterruptedError):
        journal.attach(store(tmp_path), CELL, ticket, lambda: seen, effect)
    original = list(calls)
    reopened = store(tmp_path)
    assert journal.attach(reopened, CELL, ticket, lambda: seen, effect) is None
    with pytest.raises(journal.Conflict):
        journal.prepare(reopened, CELL, "replacement", lambda: seen)
    assert calls == original
    other = dict(CELL, branch="test/other", issues=[42])
    with reopened.update("unrelated") as state:
        state["cells"].append(deepcopy(other))
    launch = journal.retain(reopened, other, "environment-b", dict(LOCAL, childThreadId="other"))

    def read():
        return replace(seen, launch=launch)

    another = journal.prepare(reopened, other, "operation-b", read)
    assert journal.attach(reopened, other, another, read, recording(tmp_path, calls))
    assert calls == [*original, "attach", "marker", "writer"]
    assert journal.attach(reopened, CELL, ticket, lambda: seen, effect) is None


def test_concurrent_consumers_use_one_intent(tmp_path, prepared):
    ticket, seen = prepared
    barrier = Barrier(2)
    calls = []

    def consume():
        native = store(tmp_path, timeout=5)
        barrier.wait(timeout=5)
        return journal.attach(native, CELL, ticket, lambda: seen, recording(tmp_path, calls))

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: consume(), range(2)))
    outcome = journal.Outcome("operation-a", "marker-1", "writer-1")
    assert outcome in results
    assert all(result in (None, outcome) for result in results)
    assert calls == ["attach", "marker", "writer"]


@pytest.mark.parametrize("instance", ["restricted-1", "other"])
def test_replacement_invalidates_even_same_instance(tmp_path, prepared, instance):
    ticket, seen = prepared
    calls = []
    effect = recording(tmp_path, calls)
    replacement = replace(seen, attempt="B", instance=instance)
    with pytest.raises(journal.Conflict):
        journal.attach(store(tmp_path), CELL, ticket, lambda: replacement, effect)
    with pytest.raises(journal.Conflict):
        journal.attach(store(tmp_path), CELL, ticket, lambda: seen, effect)
    with pytest.raises(journal.Conflict):
        journal.prepare(store(tmp_path), CELL, ticket.operation, lambda: seen)
    assert calls == []
    if instance == "restricted-1":
        fresh = journal.prepare(store(tmp_path), CELL, "new", lambda: replacement)
        with pytest.raises(journal.Conflict):
            journal.attach(store(tmp_path), CELL, ticket, lambda: seen, effect)
        assert journal.attach(store(tmp_path), CELL, fresh, lambda: replacement, effect)
        assert calls == ["attach", "marker", "writer"]


@pytest.mark.parametrize(
    "change",
    [
        "missing",
        "environment",
        "thread",
        "run",
        "inactive",
        "ordinary",
        "expired",
        "future",
        "revision",
    ],
)
def test_no_effect_without_current_binding(tmp_path, prepared, change):
    ticket, seen = prepared
    bad = {
        "missing": None,
        "environment": replace(seen, launch=replace(seen.launch, environment="other")),
        "thread": replace(seen, launch=replace(seen.launch, thread="other")),
        "run": replace(seen, launch=replace(seen.launch, run="latest")),
        "inactive": replace(seen, running=False),
        "ordinary": replace(seen, restricted=False),
        "expired": replace(seen, expires=seen.observed),
        "future": replace(seen, observed=seen.observed + timedelta(seconds=1)),
        "revision": replace(seen, revision="rotated"),
    }[change]
    calls = []
    with pytest.raises(journal.Conflict):
        journal.attach(store(tmp_path), CELL, ticket, lambda: bad, recording(tmp_path, calls))
    assert calls == []


@pytest.mark.parametrize("change", ["missing", "swapped", "partial", "registration", "duplicate"])
def test_inconsistent_store_cannot_rebind(tmp_path, prepared, change):
    ticket, seen = prepared
    native = store(tmp_path)
    with native.update("damage") as state:
        row = state["attachmentJournal"][ticket.registration]
        if change == "missing":
            del state["attachmentJournal"]
        elif change == "swapped":
            row["launch"]["run"] = "other"
        elif change == "partial":
            del row["ticket"]
        elif change == "registration":
            state["cells"][0]["issues"].pop()
        else:
            state["cells"].append(deepcopy(CELL))
    calls = []
    with pytest.raises(journal.Conflict):
        journal.attach(store(tmp_path), CELL, ticket, lambda: seen, recording(tmp_path, calls))
    with pytest.raises(journal.Conflict):
        journal.retain(store(tmp_path), CELL, "environment-a", LOCAL)
    assert calls == []


@pytest.mark.parametrize(
    "receipt",
    [
        {},
        dict(LOCAL, childRunId=""),
        dict(REMOTE, **LOCAL),
        {"childThreadId": "opaque:child/1", "latestRunId": "other"},
    ],
)
def test_no_substitute_launch(tmp_path, receipt):
    native = store(tmp_path)
    with native.update("registration") as state:
        state["cells"].append(deepcopy(CELL))
    before = native.read()
    with pytest.raises(journal.Conflict):
        journal.retain(native, CELL, "environment-a", receipt)
    assert native.read() == before


def test_reconstruct_exact_operation_after_losing_ticket_and_reply(prepared, tmp_path):
    ticket, seen = prepared
    calls = []
    effect = recording(tmp_path, calls)
    with pytest.raises(journal.Conflict):
        journal.recover_ticket(store(tmp_path), CELL, "other")
    # Drop both the returned outcome and the caller's ticket before reopening.
    journal.attach(store(tmp_path), CELL, ticket, lambda: seen, effect)
    del ticket
    reopened = store(tmp_path)
    saved = journal.recover_ticket(reopened, CELL, "operation-a")
    assert saved.operation == "operation-a" and saved.attempt == "A"
    assert journal.attach(reopened, CELL, saved, lambda: None, effect) == journal.Outcome(
        "operation-a", "marker-1", "writer-1"
    )
    assert calls == ["attach", "marker", "writer"]


@pytest.mark.parametrize("stop", ["before-effect", "commit", "wrong-outcome"])
def test_intent_survives_an_uncertain_completion(tmp_path, prepared, monkeypatch, stop):
    ticket, seen = prepared
    calls = []
    native = store(tmp_path)
    real_write = native._write

    def write(state):
        if state["attachmentJournal"][ticket.registration]["phase"] == "committed":
            raise InterruptedError
        real_write(state)

    if stop == "commit":
        monkeypatch.setattr(native, "_write", write)

    def observe():
        if stop == "before-effect":
            raise InterruptedError
        return seen

    def effect(current):
        result = recording(tmp_path, calls)(current)
        return replace(result, operation="other") if stop == "wrong-outcome" else result

    with pytest.raises(journal.Conflict if stop == "wrong-outcome" else InterruptedError):
        journal.attach(native, CELL, ticket, observe, effect)
    assert journal.attach(store(tmp_path), CELL, ticket, lambda: seen, effect) is None
    assert calls == ([] if stop == "before-effect" else ["attach", "marker", "writer"])


@pytest.mark.parametrize(
    "kind,prepared",
    [(case, case) for case in ("cached", "expiry", "lease", "rollback")],
    indirect=["prepared"],
)
def test_recheck_clocks_after_read(tmp_path, prepared, kind):
    ticket, seen = prepared
    native = store(tmp_path)
    now = seen.observed
    start = now + timedelta(seconds=1)
    native.clock.now = lambda: start

    def read():
        finish = {
            "cached": start,
            "expiry": seen.expires,
            "lease": now + timedelta(hours=1),
            "rollback": now,
        }[kind]
        native.clock.now = lambda: finish
        if kind == "cached":
            return seen
        return replace(seen, observed=finish, expires=finish + timedelta(seconds=60))

    calls = []
    with pytest.raises(journal.Conflict):
        journal.attach(native, CELL, ticket, read, recording(tmp_path, calls))
    assert calls == []
