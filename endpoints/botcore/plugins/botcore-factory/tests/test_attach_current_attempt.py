"""Synthetic foreman receipt and authenticated projection model. No transport or launcher."""

from dataclasses import dataclass, replace

import pytest
from test_attach_launch_identity import INSTANCE, Launch, SyntheticInspector, attach, effects
from test_attach_launch_identity import registration as registration


@dataclass(frozen=True)
class Run:
    id: str
    thread: str
    active_attempt: str | None
    status: str = "running"


@dataclass(frozen=True)
class Attempt:
    id: str
    run: str
    instance: str
    status: str = "running"


@dataclass(frozen=True)
class Projection:
    environment: str
    thread: str
    active_run: str
    runs: tuple[Run, ...]
    attempts: tuple[Attempt, ...]
    observed: int = 99
    expires: int = 101


def initial():
    return Projection(
        "synthetic",
        "opaque:worker/1",
        "launch-2",
        (Run("launch-2", "opaque:worker/1", "A"),),
        (Attempt("A", "launch-2", INSTANCE),),
    )


def supersede(first, provider):
    return replace(
        first,
        runs=(replace(first.runs[0], active_attempt="B"),),
        attempts=(
            replace(first.attempts[0], status="completed"),
            Attempt("B", "launch-2", provider),
        ),
    )


def expected_launch(environment, *, local=None, remote=None):
    """The foreman keeps one parent receipt and a trusted launcher context, outside attach."""
    if (local is None) == (remote is None):
        return None
    if local is not None:
        thread, run = local.get("childThreadId"), local.get("childRunId")
    else:
        child = remote.get("remoteChild") or {}
        thread, run = child.get("threadId"), child.get("runId")
    if not all(isinstance(v, str) and v.strip() for v in (environment, thread, run)):
        return None
    return Launch(environment, thread, run, INSTANCE)


def current_attempt(expected, projection, now):
    """Normalized synthetic runs/attempts. Only a currently running pair is modeled."""
    if (
        expected is None
        or projection is None
        or not (
            projection.environment == expected.environment
            and projection.thread == expected.thread
            and projection.active_run == expected.run
            and type(projection.observed) is int
            and type(projection.expires) is int
            and projection.observed == now < projection.expires
        )
    ):
        return None
    runs = [r for r in projection.runs if r.id == expected.run]
    if len(runs) != 1:
        return None
    (run,) = runs
    if (
        run.thread != expected.thread
        or run.status != "running"
        or not isinstance(run.active_attempt, str)
        or not run.active_attempt.strip()
    ):
        return None
    attempts = [a for a in projection.attempts if a.id == run.active_attempt]
    if len(attempts) != 1:
        return None
    (attempt,) = attempts
    if (
        attempt.run != run.id
        or attempt.status != "running"
        or attempt.instance != expected.instance
    ):
        return None
    return attempt


class CurrentInspector(SyntheticInspector):
    """Two synthetic read ticks, 99 for preparation and 100 for attach, under the fixture lock."""

    def __init__(self, binding, expected, first, read, spent):
        super().__init__(binding, expected, [])
        self.pin = current_attempt(expected, first, 99)
        self.used = spent
        self.read = read

    def resolve(self, thread):
        if self.pin is None or (self.expected, self.pin.id) in self.used:
            return None
        self.used.add((self.expected, self.pin.id))
        if current_attempt(self.expected, self.read(), 100) != self.pin:
            return None
        return self.pin.instance


def fresh(projection):
    return replace(projection, observed=100)


LOCAL = {"childThreadId": "opaque:worker/1", "childRunId": "launch-2"}
REMOTE = {"remoteChild": {"threadId": "opaque:worker/1", "runId": "launch-2"}}


@pytest.mark.parametrize("provider", ["other-provider", INSTANCE])
async def test_superseded_attempt_never_attaches(registration, provider):
    run, path, binding, _, _ = registration
    expected = expected_launch("synthetic", local=LOCAL)
    first = initial()
    current = supersede(first, provider)
    reads = iter([fresh(current), fresh(first)])
    used = set()
    before = effects(run, path)
    for _ in range(2):
        inspector = CurrentInspector(binding, expected, first, lambda: next(reads), used)
        answer = await attach(run, path, inspector)
        assert not answer.success, ("superseded A accepted", run.attach_calls)
        assert answer.error.code == "INSTANCE_UNVERIFIABLE"
        assert effects(run, path) == before
        assert run.attach_calls == []

    assert next(reads) == fresh(first)


@pytest.mark.parametrize("receipt", [dict(local=LOCAL), dict(remote=REMOTE)])
async def test_current_replacement_only_with_fresh_preparation(registration, receipt):
    run, path, binding, _, _ = registration
    expected = expected_launch("synthetic", **receipt)
    current = supersede(initial(), INSTANCE)
    used = set()
    before = effects(run, path)
    stale = CurrentInspector(binding, expected, initial(), lambda: fresh(current), used)
    refused = await attach(run, path, stale)
    assert not refused.success and refused.error.code == "INSTANCE_UNVERIFIABLE"
    assert effects(run, path) == before
    assert run.attach_calls == []
    inspector = CurrentInspector(binding, expected, current, lambda: fresh(current), used)
    assert inspector.pin.id == "B"
    first = await attach(run, path, inspector)
    assert first.success, first.error
    after = effects(run, path)
    replay = await attach(
        run, path, CurrentInspector(binding, expected, current, lambda: fresh(current), used)
    )
    assert not replay.success and replay.error.code == "INSTANCE_UNVERIFIABLE"
    assert effects(run, path) == after
    assert run.attach_calls == ["marker", "writer"]


@pytest.mark.parametrize(
    "receipt",
    [
        {},
        dict(local={"childThreadId": "opaque:worker/1", "latestRunId": "launch-2"}),
        dict(local={"childRunId": "launch-2"}),
        dict(remote={"remoteChild": {"threadId": "opaque:worker/1"}}),
        dict(local=LOCAL, remote=REMOTE),
    ],
)
def test_no_fallback_for_missing_or_conflicting_receipt(receipt):
    assert expected_launch("synthetic", **receipt) is None
    assert expected_launch("", local=LOCAL) is None


def invalid_projections():
    p = fresh(initial())
    (r,) = p.runs
    (a,) = p.attempts
    return {
        "unavailable": None,
        "cached": initial(),
        "environment": replace(p, environment="another"),
        "thread": replace(p, thread="different"),
        "latest": replace(p, active_run="other"),
        "missing-run": replace(p, runs=()),
        "ambiguous-run": replace(p, runs=(r, r)),
        "wrong-run-thread": replace(p, runs=(replace(r, thread="wrong"),)),
        "terminal-run": replace(p, runs=(replace(r, status="completed"),)),
        "inactive-run": replace(p, runs=(replace(r, status="queued"),)),
        "no-pointer": replace(p, runs=(replace(r, active_attempt=None),)),
        "dangling-pointer": replace(p, runs=(replace(r, active_attempt="B"),)),
        "missing-attempt": replace(p, attempts=()),
        "wrong-attempt-run": replace(p, attempts=(replace(a, run="other"),)),
        "ambiguous-attempt": replace(p, attempts=(a, a)),
        "inactive-attempt": replace(p, attempts=(replace(a, status="superseded"),)),
        "terminal-attempt": replace(p, attempts=(replace(a, status="completed"),)),
        "provider": replace(p, attempts=(replace(a, instance="other"),)),
        "expired": replace(p, expires=100),
        "regressed": replace(p, observed=98),
        "future": replace(p, observed=101, expires=102),
    }


@pytest.mark.parametrize("case", invalid_projections())
async def test_changed_evidence_spends_attempt_without_effects(registration, case):
    run, path, binding, _, _ = registration
    expected = expected_launch("synthetic", local=LOCAL)
    reads = iter([invalid_projections()[case], initial()])
    inspector = CurrentInspector(binding, expected, initial(), lambda: next(reads), set())
    before = effects(run, path)
    for _ in range(2):
        answer = await attach(run, path, inspector)
        assert not answer.success and answer.error.code == "INSTANCE_UNVERIFIABLE"
        assert effects(run, path) == before
        assert run.attach_calls == []
    assert next(reads) == initial()


@pytest.mark.parametrize(
    "receipt",
    [
        dict(local={**LOCAL, "childRunId": "prior"}),
        dict(local={**LOCAL, "childThreadId": "different"}),
        dict(remote={"remoteChild": {**REMOTE["remoteChild"], "runId": "prior"}}),
        dict(local={}),
    ],
)
async def test_launch_receipt_cannot_be_replaced_by_current_rows(registration, receipt):
    run, path, binding, _, _ = registration
    expected = expected_launch("synthetic", **receipt)
    inspector = CurrentInspector(binding, expected, initial(), lambda: fresh(initial()), set())
    before = effects(run, path)
    answer = await attach(run, path, inspector)
    assert not answer.success and answer.error.code == "INSTANCE_UNVERIFIABLE"
    assert effects(run, path) == before
    assert run.attach_calls == []
