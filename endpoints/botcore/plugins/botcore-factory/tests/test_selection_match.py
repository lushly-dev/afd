"""Offline selection match: one reassessment when selection and eligibility first match (#5057).

Everything here is synthetic: a fake clock, an isolated durable store under ``tmp_path``, made-up
selection, coverage, eligibility and registration records, and a recording receiver. Nothing is
wired to the lane, the gateway or any live input.
"""

from __future__ import annotations

import os
import threading
from dataclasses import dataclass, field

import pytest

from botcore_factory import lock as lock_mod
from botcore_factory import selection_match as sm_mod
from botcore_factory.selection_match import (
    Capacity,
    Coverage,
    Eligibility,
    JsonStore,
    Selection,
    SelectionMatchEvaluator,
    SimulatedCrash,
)

REPO = "lushly-dev/afd"
LANE = "afd"
T0 = 1_000.0


@dataclass
class FakeClock:
    now: float = T0

    def __call__(self) -> float:
        return self.now


@dataclass
class RecordingReceiver:
    """Applies each record's effect once per identity; can lose the reply after applying it.

    ``calls`` counts every delivery, so a test can tell a resend from a single send.
    """

    effects: list[str] = field(default_factory=list)
    seen: set[str] = field(default_factory=set)
    calls: int = 0
    lose_next_reply: bool = False

    def __call__(self, record: dict) -> str:
        self.calls += 1
        if record["id"] not in self.seen:
            self.seen.add(record["id"])
            self.effects.append(record["id"])
        if self.lose_next_reply:
            self.lose_next_reply = False
            raise TimeoutError("reply lost")
        return record["id"]


HEALTHY = Capacity(healthy=True, undelivered_signals=0)
NO_COVERAGE = Coverage(revision=1, covered=frozenset(), complete=True)
#: Before either change: issue 7 is not eligible and the selection points at another issue.
OLD_ELIGIBILITY = Eligibility(revision=1, repository=REPO, lane=LANE, issues=((3, "head-3"),))
NEW_ELIGIBILITY = Eligibility(
    revision=2, repository=REPO, lane=LANE, issues=((7, "head-7"), (3, "head-3"))
)


def selection(**changes) -> Selection:
    base = {
        "selection_id": "sel-1",
        "scope_revision": 1,
        "repository": REPO,
        "lane": LANE,
        "run": "run-1",
        "issue": 7,
        "head": "head-7",
        "action": "start-cell",
        "generation": 1,
        "expires_at": T0 + 600,
        "state": "active",
    }
    base.update(changes)
    return Selection(**base)


OLD_SELECTION = selection(selection_id="sel-0", issue=3, head="head-old")


def evaluator(tmp_path, clock: FakeClock | None = None, crash_at=None) -> SelectionMatchEvaluator:
    store = JsonStore(tmp_path / "selection-match.json")
    return SelectionMatchEvaluator(store, clock or FakeClock(), crash_at=crash_at)


def healthy_idle(tmp_path, clock: FakeClock | None = None) -> SelectionMatchEvaluator:
    """Healthy capacity, older signals delivered, an old selection that matches nothing."""
    ev = evaluator(tmp_path, clock)
    assert ev.observe(capacity=HEALTHY, coverage=NO_COVERAGE) is None
    assert ev.observe(eligibility=OLD_ELIGIBILITY, selection=OLD_SELECTION) is None
    assert ev.records() == []
    return ev


def assert_one_bound_record(ev: SelectionMatchEvaluator) -> dict:
    records = ev.records()
    assert len(records) == 1
    record = records[0]
    assert record["selection_id"] == "sel-1"
    assert record["scope_revision"] == 1
    assert {
        k: record[k] for k in ("repository", "lane", "run", "issue", "action", "generation")
    } == {
        "repository": REPO,
        "lane": LANE,
        "run": "run-1",
        "issue": 7,
        "action": "start-cell",
        "generation": 1,
    }
    assert record["state"] == "pending"
    return record


@pytest.mark.parametrize("first", ["selection", "eligibility"])
def test_healthy_idle_lane_persists_one_record_on_first_match_in_either_order(tmp_path, first):
    ev = healthy_idle(tmp_path)
    changes = {"selection": selection(), "eligibility": NEW_ELIGIBILITY}
    second = "eligibility" if first == "selection" else "selection"

    assert ev.observe(**{first: changes[first]}) is None
    assert ev.records() == []

    created = ev.observe(**{second: changes[second]})
    record = assert_one_bound_record(ev)
    assert created is not None and created["id"] == record["id"]

    # A repeat of the same inputs coalesces onto the same record.
    assert ev.observe(**{second: changes[second]}) is None
    assert [r["id"] for r in ev.records()] == [record["id"]]

    receiver = RecordingReceiver()
    ev.deliver(receiver)
    ev.deliver(receiver)
    assert receiver.effects == [record["id"]]
    assert receiver.calls == 1  # an acknowledged record is never sent again


def crash_once(point: str):
    """A crash hook that stops the evaluator the first time it reaches ``point``."""
    fired: list[str] = []

    def hook(at: str) -> None:
        if at == point and not fired:
            fired.append(at)
            raise SimulatedCrash(at)

    return hook


def matched(tmp_path, clock: FakeClock | None = None) -> tuple[SelectionMatchEvaluator, str]:
    ev = healthy_idle(tmp_path, clock)
    ev.observe(selection=selection())
    created = ev.observe(eligibility=NEW_ELIGIBILITY)
    assert created is not None
    return ev, created["id"]


@dataclass
class FakeRegistry:
    """Serialized synthetic registration: answers the outcome and the trigger holding the key.

    ``honest=False`` answers "registered" for a key another trigger holds, as a faulty registry
    might, so the evaluator's own refusal is what the test sees.
    """

    outcome: str = "registered"
    honest: bool = True
    calls: list[tuple] = field(default_factory=list)
    registered: dict[tuple, str] = field(default_factory=dict)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def __call__(self, key: tuple, trigger: str, record: dict) -> tuple[str, str | None]:
        with self.lock:
            self.calls.append((key, trigger, record["id"]))
            if key in self.registered:
                return ("rejected" if self.honest else "registered", self.registered[key])
            if self.outcome == "registered":
                self.registered[key] = trigger
                return ("registered", trigger)
            if self.outcome == "lost-reply":
                self.registered[key] = trigger
                return ("ambiguous", None)
            return (self.outcome, None)


def test_neither_input_alone_produces_a_record(tmp_path):
    ev = healthy_idle(tmp_path)
    assert ev.observe(eligibility=NEW_ELIGIBILITY) is None
    assert ev.observe(selection=selection(issue=3, head="head-3", selection_id="sel-x")) is None
    # Issue 3 is eligible but not first: 7 is the first eligible uncovered issue.
    assert ev.records() == []


def test_only_the_first_eligible_uncovered_issue_matches(tmp_path):
    ev = healthy_idle(tmp_path)
    ev.observe(coverage=Coverage(revision=2, covered=frozenset({7})))
    ev.observe(eligibility=NEW_ELIGIBILITY)
    assert ev.observe(selection=selection()) is None
    created = ev.observe(selection=selection(selection_id="sel-3", issue=3, head="head-3"))
    assert created is not None and created["issue"] == 3


@pytest.mark.parametrize(
    "capacity",
    [Capacity(healthy=False), Capacity(healthy=True, undelivered_signals=1)],
    ids=["unhealthy", "signal-undelivered"],
)
def test_no_record_without_healthy_capacity_and_delivered_signals(tmp_path, capacity):
    ev = healthy_idle(tmp_path)
    ev.observe(capacity=capacity, selection=selection())
    assert ev.observe(eligibility=NEW_ELIGIBILITY) is None
    assert ev.records() == []


def test_a_missed_input_change_is_recovered_on_reload(tmp_path):
    clock = FakeClock()
    healthy_idle(tmp_path, clock).observe(selection=selection())
    crashing = evaluator(tmp_path, clock, crash_at=crash_once("input-persisted"))
    with pytest.raises(SimulatedCrash):
        crashing.observe(eligibility=NEW_ELIGIBILITY)
    assert crashing.records() == []
    reloaded = evaluator(tmp_path, clock)
    assert_one_bound_record(reloaded)


def _run_racing_observers(
    root, *, paths: list[SelectionMatchEvaluator] | None = None
) -> tuple[list[dict | None], dict]:
    if paths is None:
        paths = [evaluator(root), evaluator(root)]
    barrier = threading.Barrier(2)
    outcomes: list[tuple[dict | None, BaseException | None] | None] = [None, None]

    def run(index: int, ev: SelectionMatchEvaluator, change: dict) -> None:
        try:
            barrier.wait()
            outcomes[index] = (ev.observe(**change), None)
        except BaseException as exc:  # noqa: BLE001
            outcomes[index] = (None, exc)

    threads = [
        threading.Thread(target=run, args=(0, paths[0], {"selection": selection()})),
        threading.Thread(target=run, args=(1, paths[1], {"eligibility": NEW_ELIGIBILITY})),
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert all(outcome is not None for outcome in outcomes)
    errors = [outcome[1] for outcome in outcomes if outcome is not None and outcome[1] is not None]
    assert errors == []
    made = [outcome[0] for outcome in outcomes if outcome is not None]
    assert len(made) == 2
    assert made.count(None) == 1
    assert not paths[0].store.lock_path.exists()
    record = assert_one_bound_record(evaluator(root))
    assert [m["id"] for m in made if m is not None] == [record["id"]]
    return made, record


def test_racing_selection_and_eligibility_paths_make_one_record(tmp_path):
    for attempt in range(10):
        root = tmp_path / str(attempt)
        healthy_idle(root)
        _run_racing_observers(root)


@pytest.mark.parametrize("pending", [True, False], ids=["delete-pending", "unlink-just-finished"])
def test_racing_observers_recover_from_windows_lock_deletion_denial(tmp_path, monkeypatch, pending):
    healthy_idle(tmp_path)
    paths = [evaluator(tmp_path), evaluator(tmp_path)]
    lock_path = tmp_path / "selection-match.json.lock"
    real_open = os.open
    real_lexists = os.path.lexists
    state_lock = threading.Lock()
    refused = 0
    exists_override: bool | None = None

    def fake_open(path, flags, *args, **kwargs):
        nonlocal refused, exists_override
        if os.fspath(path) == str(lock_path) and (flags & (os.O_CREAT | os.O_EXCL)) == (
            os.O_CREAT | os.O_EXCL
        ):
            with state_lock:
                if refused == 0:
                    refused += 1
                    exists_override = pending
                    raise PermissionError(13, "Permission denied", str(path))
        return real_open(path, flags, *args, **kwargs)

    def fake_exists(path):
        nonlocal exists_override
        if os.fspath(path) == str(lock_path):
            with state_lock:
                if exists_override is not None:
                    result = exists_override
                    exists_override = None
                    return result
        return real_lexists(path)

    monkeypatch.setattr(os, "open", fake_open)
    monkeypatch.setattr(lock_mod, "_name_exists", fake_exists)
    monkeypatch.setattr(lock_mod, "_WINDOWS", True)

    _run_racing_observers(tmp_path, paths=paths)
    assert refused == 1


def test_lock_distinguishes_real_permission_errors_from_contention_and_bounds_waits(
    tmp_path, monkeypatch
):
    store = JsonStore(tmp_path / "selection-match.json")
    monkeypatch.setattr(sm_mod, "LOCK_TIMEOUT", 0.05)

    # Mutual exclusion and bounded wait while a real holder holds the lock.
    entered = threading.Event()
    release = threading.Event()
    second_entered = threading.Event()
    second_done = threading.Event()
    worker_errors: list[BaseException] = []

    def holder() -> None:
        try:
            with store.locked():
                entered.set()
                release.wait(timeout=5.0)
        except BaseException as exc:  # noqa: BLE001
            worker_errors.append(exc)

    def contender() -> None:
        try:
            with store.locked():
                second_entered.set()
        except BaseException as exc:  # noqa: BLE001
            worker_errors.append(exc)
        finally:
            second_done.set()

    t_holder = threading.Thread(target=holder)
    t_contender: threading.Thread | None = None
    t_holder.start()
    assert entered.wait(timeout=5.0)
    try:
        with pytest.raises(TimeoutError), store.locked():
            pass
        # A contender with normal timeout waits until the holder releases, never overlapping.
        monkeypatch.setattr(sm_mod, "LOCK_TIMEOUT", 5.0)
        t_contender = threading.Thread(target=contender)
        t_contender.start()
        assert not second_entered.wait(timeout=0.05)
    finally:
        release.set()
    t_holder.join(timeout=5.0)
    if t_contender is not None:
        t_contender.join(timeout=5.0)
    assert second_done.is_set() and second_entered.is_set()
    assert worker_errors == []
    assert not store.lock_path.exists()

    # Persistent delete-pending denial still respects the bounded wait.
    monkeypatch.setattr(sm_mod, "LOCK_TIMEOUT", 0.05)
    real_open = os.open

    def always_deny(path, flags, *args, **kwargs):
        if os.fspath(path) == str(store.lock_path) and (flags & (os.O_CREAT | os.O_EXCL)) == (
            os.O_CREAT | os.O_EXCL
        ):
            raise PermissionError(13, "Permission denied", str(path))
        return real_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(os, "open", always_deny)
    monkeypatch.setattr(lock_mod, "_WINDOWS", True)
    monkeypatch.setattr(lock_mod, "_name_exists", lambda _p: True)
    with pytest.raises(TimeoutError), store.locked():
        pass

    # Genuine access denied (lock file absent) raises PermissionError, not TimeoutError.
    monkeypatch.setattr(lock_mod, "_name_exists", lambda _p: False)
    monkeypatch.setattr(lock_mod.time, "sleep", lambda _s: None)
    with pytest.raises(PermissionError), store.locked():
        pass

    monkeypatch.setattr(lock_mod, "_WINDOWS", False)
    with pytest.raises(PermissionError), store.locked():
        pass


@pytest.mark.parametrize(
    "point", ["record-persisted", "sent-persisted", "reply-received", "receipt-persisted"]
)
def test_restarts_and_a_lost_reply_keep_one_identity_and_one_effect(tmp_path, point):
    clock = FakeClock()
    healthy_idle(tmp_path, clock).observe(selection=selection())
    receiver = RecordingReceiver(lose_next_reply=True)
    crashing = evaluator(tmp_path, clock, crash_at=crash_once(point))
    try:
        crashing.observe(eligibility=NEW_ELIGIBILITY)
        assert crashing.deliver(receiver) == []  # the reply was lost
        crashing.deliver(receiver)
    except SimulatedCrash:
        pass
    ids = {r["id"] for r in evaluator(tmp_path, clock).records()}
    reloaded = evaluator(tmp_path, clock)
    reloaded.deliver(receiver)
    reloaded.deliver(receiver)
    [record] = reloaded.records()
    assert {record["id"]} == ids
    assert receiver.effects == [record["id"]]
    assert record["state"] == "acknowledged"
    calls = receiver.calls
    evaluator(tmp_path, clock).deliver(receiver)
    assert receiver.calls == calls  # acknowledged: no further send after another restart


def test_only_equivalent_undelivered_records_coalesce(tmp_path):
    ev, rid = matched(tmp_path)
    # Same key, different binding: the scope revision was edited, so the record fails closed.
    assert ev.observe(selection=selection(run="run-2")) is None
    receiver = RecordingReceiver()
    assert ev.deliver(receiver) == [] and receiver.calls == 0
    assert ev.record(rid)["reason"] == "conflicting-at-observe"
    # A new scope revision is a new key with its own record; it does not revive the old one.
    created = ev.observe(selection=selection(run="run-2", scope_revision=2))
    assert created is not None and created["id"] != rid
    assert ev.deliver(receiver) == [created["id"]]
    assert ev.record(rid)["state"] == "failed"


def test_a_superseded_undelivered_record_fails_closed(tmp_path):
    ev, rid = matched(tmp_path)
    newer = ev.observe(selection=selection(scope_revision=2))
    receiver = RecordingReceiver()
    assert ev.deliver(receiver) == [newer["id"]]
    assert ev.record(rid)["reason"] == "superseded-at-observe"
    assert receiver.effects == [newer["id"]]


#: Each change makes a matched record no longer current; the reason it fails closed with.
STALE = {
    "stale": {"eligibility": Eligibility(3, REPO, LANE, ((7, "head-7b"), (3, "head-3")))},
    "incomplete": {"coverage": Coverage(revision=2, covered=frozenset(), complete=False)},
    "covered": {"coverage": Coverage(revision=2, covered=frozenset({7}))},
    "superseded": {"selection": selection(state="superseded")},
    "withdrawn": {"selection": selection(state="withdrawn")},
    "consumed": {"selection": selection(state="consumed")},
    "conflicting": {"selection": selection(generation=2)},
}


@pytest.mark.parametrize("reason", sorted(STALE))
def test_lost_currency_fails_closed_and_never_revives(tmp_path, reason):
    ev, rid = matched(tmp_path)
    ev.observe(**STALE[reason])
    # Replaying the original selection does not bring the scope back.
    assert ev.observe(selection=selection()) is None
    receiver = RecordingReceiver()
    assert ev.deliver(receiver) == []
    assert receiver.calls == 0
    record = ev.record(rid)
    # Missing inputs only hold a record back until delivery; every other loss closes it at once.
    at = "delivery" if reason == "incomplete" else "observe"
    assert (record["state"], record["reason"]) == ("failed", f"{reason}-at-{at}")


def test_expiry_holds_at_equality(tmp_path):
    clock = FakeClock()
    ev = healthy_idle(tmp_path, clock)
    ev.observe(selection=selection())
    clock.now = T0 + 600  # exactly expires_at
    assert ev.observe(eligibility=NEW_ELIGIBILITY) is None

    clock2 = FakeClock()
    ev2, rid = matched(tmp_path / "delivery", clock2)
    clock2.now = T0 + 600
    receiver = RecordingReceiver()
    assert ev2.deliver(receiver) == [] and receiver.effects == []
    assert ev2.record(rid)["reason"] == "expired-at-delivery"


def test_receipt_rechecks_currency(tmp_path):
    clock = FakeClock()
    ev, rid = matched(tmp_path, clock)

    def expiring_receiver(record: dict) -> str:
        clock.now = record["expires_at"]  # time passes while the record is in flight
        return record["id"]

    assert ev.deliver(expiring_receiver) == []
    assert ev.record(rid)["reason"] == "expired-at-receipt"


def test_an_input_change_in_flight_is_seen_at_receipt(tmp_path):
    clock = FakeClock()
    ev, rid = matched(tmp_path, clock)
    other = evaluator(tmp_path, clock)

    def covering_receiver(record: dict) -> str:
        # Another path covers the issue while the record is in flight; the store is unlocked.
        other.observe(coverage=Coverage(revision=2, covered=frozenset({7})))
        return record["id"]

    assert ev.deliver(covering_receiver) == []
    assert ev.record(rid)["state"] == "failed"
    assert ev.record(rid)["reason"].startswith("covered-at-")


def test_admission_rechecks_currency(tmp_path):
    clock = FakeClock()
    ev, rid = matched(tmp_path, clock)
    ev.deliver(RecordingReceiver())
    clock.now = T0 + 600
    registry = FakeRegistry()
    assert ev.admit(rid, registry) == "failed"
    assert ev.record(rid)["reason"] == "expired-at-admission"
    assert registry.calls == []


def test_coverage_ending_never_revives_a_closed_key(tmp_path):
    ev, rid = matched(tmp_path)
    ev.observe(coverage=Coverage(revision=2, covered=frozenset({7})))
    assert ev.observe(coverage=Coverage(revision=3, covered=frozenset())) is None
    receiver = RecordingReceiver()
    assert ev.deliver(receiver) == [] and receiver.calls == 0
    assert ev.record(rid)["reason"] == "covered-at-observe"
    assert evaluator(tmp_path).records() == [ev.record(rid)]


def test_blank_bound_fields_make_no_record(tmp_path):
    ev = healthy_idle(tmp_path)
    ev.observe(eligibility=NEW_ELIGIBILITY)
    assert ev.observe(selection=selection(run="")) is None
    assert ev.observe(selection=selection(selection_id="sel-2", generation=0)) is None
    assert ev.records() == []


def test_acknowledgment_alone_never_consumes_the_selection(tmp_path):
    ev, rid = matched(tmp_path)
    receiver = RecordingReceiver()
    assert ev.deliver(receiver) == [rid]
    assert ev.deliver(receiver) == []
    assert ev.record(rid)["state"] == "acknowledged"
    registry = FakeRegistry()
    assert ev.admit(rid, registry) == "consumed"
    assert registry.calls == [((REPO, "sel-1", 1), "selection-match", rid)]
    # A consumed selection makes no further record, even under a new scope revision.
    assert ev.observe(selection=selection(scope_revision=2)) is None


def test_ambiguous_registration_is_held_for_reconciliation(tmp_path):
    ev, rid = matched(tmp_path)
    ev.deliver(RecordingReceiver())
    registry = FakeRegistry(outcome="ambiguous")
    assert ev.admit(rid, registry) == "held"
    assert ev.admit(rid, registry) == "held"
    assert len(registry.calls) == 1  # never retried blind
    assert ev.reconcile(rid, holder="selection-match") == "consumed"


def test_reconciliation_never_takes_over_another_triggers_key(tmp_path):
    ev, rid = matched(tmp_path)
    ev.deliver(RecordingReceiver())
    assert ev.admit(rid, FakeRegistry(outcome="ambiguous")) == "held"
    assert ev.reconcile(rid, holder="plan-capacity-restored") == "failed"
    assert ev.record(rid)["reason"] == "registration-reused"


def test_serialized_registration_admits_one_trigger_per_key(tmp_path):
    for attempt in range(10):
        ev, rid = matched(tmp_path / str(attempt))
        ev.deliver(RecordingReceiver())
        registry = FakeRegistry()
        barrier = threading.Barrier(2)
        key = (REPO, "sel-1", 1)

        def admit(ev=ev, rid=rid, registry=registry, barrier=barrier):
            barrier.wait()
            ev.admit(rid, registry)

        def other(registry=registry, barrier=barrier, key=key):
            barrier.wait()
            registry(key, "plan-capacity-restored", {"id": "other"})

        threads = [threading.Thread(target=admit), threading.Thread(target=other)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        holder = registry.registered[key]
        expected = "consumed" if holder == "selection-match" else "failed"
        assert ev.record(rid)["state"] == expected


def test_a_restart_during_registration_holds_the_outcome(tmp_path):
    clock = FakeClock()
    ev, rid = matched(tmp_path, clock)
    ev.deliver(RecordingReceiver())
    crashing = evaluator(tmp_path, clock, crash_at=crash_once("admitting-persisted"))
    registry = FakeRegistry()
    with pytest.raises(SimulatedCrash):
        crashing.admit(rid, registry)
    reloaded = evaluator(tmp_path, clock)
    assert reloaded.admit(rid, registry) == "held"
    assert registry.calls == []
    assert reloaded.reconcile(rid, holder=None) == "failed"


def test_a_registration_from_another_trigger_is_never_reused(tmp_path):
    ev, rid = matched(tmp_path)
    ev.deliver(RecordingReceiver())
    # Even a registry that wrongly answers "registered" for a key another trigger holds is refused.
    registry = FakeRegistry(registered={(REPO, "sel-1", 1): "plan-capacity-restored"}, honest=False)
    assert ev.admit(rid, registry) == "failed"
    assert ev.record(rid)["reason"] == "registration-reused"


def test_a_late_older_scope_revision_never_rolls_the_selection_back(tmp_path):
    ev = healthy_idle(tmp_path)
    ev.observe(eligibility=NEW_ELIGIBILITY)
    newer = ev.observe(selection=selection(scope_revision=2))
    assert ev.observe(selection=selection(scope_revision=1)) is None
    receiver = RecordingReceiver()
    assert ev.deliver(receiver) == [newer["id"]]
    assert [r["scope_revision"] for r in ev.records()] == [2]


def test_one_revision_with_two_contents_fails_closed(tmp_path):
    ev = healthy_idle(tmp_path)
    ev.observe(selection=selection())
    rewritten = Eligibility(1, REPO, LANE, ((7, "head-7"),))  # revision 1 again, new content
    assert ev.observe(eligibility=rewritten) is None
    assert ev.records() == []
    assert ev.observe(eligibility=NEW_ELIGIBILITY) is not None  # a newer revision clears it


def test_a_closed_scope_never_revives_at_the_same_revision(tmp_path):
    ev = healthy_idle(tmp_path)
    ev.observe(eligibility=NEW_ELIGIBILITY, selection=selection(state="withdrawn"))
    assert ev.observe(selection=selection()) is None
    assert ev.records() == []


def test_a_held_registration_blocks_the_selection_until_reconciled(tmp_path):
    ev, rid = matched(tmp_path)
    ev.deliver(RecordingReceiver())
    registry = FakeRegistry(outcome="lost-reply")
    assert ev.admit(rid, registry) == "held"
    # A new scope revision makes no record while the first registration's outcome is unknown.
    assert ev.observe(selection=selection(scope_revision=2)) is None
    assert ev.reconcile(rid, holder="selection-match") == "consumed"
    assert [r["state"] for r in ev.records()] == ["consumed"]
    assert list(registry.registered) == [(REPO, "sel-1", 1)]


def test_coverage_during_unhealthy_capacity_still_closes_the_key(tmp_path):
    ev, rid = matched(tmp_path)
    ev.observe(capacity=Capacity(healthy=False))
    ev.observe(coverage=Coverage(revision=2, covered=frozenset({7})))
    ev.observe(coverage=Coverage(revision=3, covered=frozenset()), capacity=HEALTHY)
    receiver = RecordingReceiver()
    assert ev.deliver(receiver) == [] and receiver.calls == 0
    assert ev.record(rid)["reason"] == "covered-at-observe"


def test_unhealthy_capacity_holds_a_record_back_without_closing_it(tmp_path):
    ev, rid = matched(tmp_path)
    ev.observe(capacity=Capacity(healthy=False))
    receiver = RecordingReceiver()
    assert ev.deliver(receiver) == [] and receiver.calls == 0
    assert ev.record(rid)["state"] == "pending"
    ev.observe(capacity=HEALTHY)
    assert ev.deliver(receiver) == [rid]


def test_settling_a_held_registration_releases_the_selection_at_once(tmp_path):
    ev, rid = matched(tmp_path)
    ev.deliver(RecordingReceiver())
    assert ev.admit(rid, FakeRegistry(outcome="ambiguous")) == "held"
    assert ev.observe(selection=selection(scope_revision=2)) is None
    assert ev.reconcile(rid, holder=None) == "failed"
    assert [r["scope_revision"] for r in ev.records()] == [1, 2]


@pytest.mark.parametrize(
    "change",
    [
        {"coverage": Coverage(revision=2, covered=frozenset({7}), complete=False)},
        {
            "coverage": Coverage(revision=2, covered=frozenset(), complete=False),
            "eligibility": Eligibility(3, REPO, LANE, ((3, "head-3"),)),
        },
    ],
    ids=["covered", "stale"],
)
def test_an_incomplete_coverage_report_never_hides_a_closure(tmp_path, change):
    ev, rid = matched(tmp_path)
    ev.observe(**change)
    ev.observe(coverage=Coverage(revision=3, covered=frozenset()), eligibility=NEW_ELIGIBILITY)
    receiver = RecordingReceiver()
    assert ev.deliver(receiver) == [] and receiver.calls == 0
    assert ev.record(rid)["state"] == "failed"


def test_capacity_dropping_in_flight_still_acknowledges_and_admission_waits(tmp_path):
    clock = FakeClock()
    ev, rid = matched(tmp_path, clock)
    other = evaluator(tmp_path, clock)

    def dropping_receiver(record: dict) -> str:
        other.observe(capacity=Capacity(healthy=False))
        return record["id"]

    assert ev.deliver(dropping_receiver) == [rid]
    registry = FakeRegistry()
    assert ev.admit(rid, registry) == "acknowledged" and registry.calls == []
    ev.observe(capacity=HEALTHY)
    assert ev.admit(rid, registry) == "consumed"
