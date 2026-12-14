"""Private checkpoint comparison against the landed scope transition. Synthetic data only."""

import json
import os
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from dataclasses import replace
from hashlib import sha256

import pytest
from test_completed_scope_recovery import checkpoint as checkpoint
from test_completed_scope_recovery import empty_repo, git
from test_scope_hold import Authority, views

from botcore_factory import foreman, scope_hold
from botcore_factory.claims import Claim
from botcore_factory.gateway import recovery_checkpoint as cp
from botcore_factory.gateway.state import GatewayState


def transition(make_run, monkeypatch, head, incarnation, revision):
    branch = "retained"
    lease = "2030-01-06T00:00:00Z"
    binding = dict(
        branch=branch,
        issues=[17, 28],
        thread="thread-1",
        writer="writer-id-7",
        machine="workstation",
        claimMachine="workstation",
        leaseUntil=lease,
        registeredAt="2030-01-04T00:00:00Z",
        plan="plan-1",
        worktree="checkout-3",
    )
    run = make_run(
        now="2030-01-05T12:00:00Z",
        worktrees={"checkout-3": {"branch": branch, "head": head}},
        issues=[
            dict(
                number=102,
                labels=["status:planned", "execution:bounded", "area:core"],
                assignees=[],
                openPrs=[],
                createdAt="2030-01-01T09:00:00Z",
            )
        ],
    )
    factory = run.factory()
    with factory.store.update("synthetic full lane") as state:
        state["lane"].update(runId="run-26", running=True)
        state["dials"]["cells.max"] = 1
        state["cells"].append(dict(deepcopy(binding), state="working"))
        foreman.take(state, "chief", "lane-wait", factory.world.clock.now())
    monkeypatch.setattr(
        factory.world.github,
        "list_claims",
        lambda stale=None: {
            n: Claim(branch, binding["claimMachine"], lease) for n in binding["issues"]
        },
    )
    authority = Authority()
    authority.proof = replace(
        authority.proof,
        binding=deepcopy(binding),
        scope="proposal-v2",
        proof="hold-9",
        head=head,
        claim_until=lease,
        incarnation=incarnation,
        revision=revision,
    )
    factory.scope_authority = authority
    prepared = run.factory().store.read()
    scope_hold.transition(factory, branch, "hold-9", "chief", resume=False)
    restarted = run.factory()
    actual = restarted.store.read()
    public = scope_hold.receipt(restarted, "hold-9", "chief")
    exact = dict(
        proof="hold-9",
        branch=branch,
        state="scope-held",
        repo="example-org/example-repo",
        head=head,
        scope="proposal-v2",
        run="run-26",
        claimUntil=lease,
        resumes=None,
        binding=binding,
        at=public["at"],
    )
    assert actual["scopeTransitions"]["hold-9"] == exact == actual["cells"][0]["scopeHold"]
    assert [v["canStartCell"] for v in views(restarted)] == [False, False]
    return prepared, actual, public, exact


@pytest.fixture
def evidence(tmp_path, make_run, monkeypatch, checkpoint):
    # The #5080 fixture already removed the source, local state and upload.
    expected, retained, journal = checkpoint
    assert journal.digest == expected.digest()
    data = retained.bundle.read_bytes()
    prepared, actual, public, exact = transition(
        make_run, monkeypatch, expected.head, expected.claim, "revision-1"
    )
    assert exact["branch"] == expected.branch.removeprefix("refs/heads/")
    assert exact["proof"] == expected.operation and exact["scope"] == expected.scope
    assert exact["run"] == f"run-{expected.run}"
    binding = exact["binding"]
    assert binding["issues"] == list(expected.issues)
    assert binding["thread"] == expected.owner and binding["writer"] == expected.writer
    assert binding["plan"] == expected.plan and binding["worktree"] == expected.worktree
    # Independent encoder, including the actual lane's separate host and lease fields.
    record = json.dumps(
        dict(
            version=2,
            hold=exact,
            tree=expected.tree,
            generation=expected.generation,
            claimIncarnation=expected.claim,
            revision="revision-1",
            objects=sha256(data).hexdigest(),
        ),
        sort_keys=True,
        separators=(",", ":"),
    ).encode()
    pin = cp.Pin(
        expected.operation,
        expected.generation,
        expected.claim,
        "revision-1",
        expected.head,
        expected.tree,
        sha256(record).hexdigest(),
    )
    # Check the persisted target with an independent encoder after reopening.
    target = sha256(
        json.dumps([exact, expected.claim, "revision-1"], sort_keys=True).encode()
    ).hexdigest()
    assert actual["scopePins"] == {
        expected.operation: dict(incarnation=expected.claim, revision="revision-1", target=target)
    }
    directory_state = tmp_path / "private"
    directory_state.mkdir(mode=0o700)
    state = GatewayState(directory_state)

    def observe(proof):
        assert proof == pin.operation
        return cp.Observation(pin, "2030-01-05T12:01:00Z", "2030-01-05T12:02:00Z", actual)

    assert cp.stage(state, lambda op: replace(observe(op), lane=prepared), pin, record, data)
    retained.bundle.unlink()
    return GatewayState(directory_state), observe, pin, record, data, prepared, public


def test_reject_base_and_substitute_even_if_bundle_digest_matches(evidence, tmp_path):
    state, read, pin, record, *_ = evidence
    original = cp._path(state, pin)
    hold = json.loads(record)["hold"]
    repo = empty_repo(tmp_path / "partial")
    full = tmp_path / "full.bundle"
    full.write_bytes(evidence[4])
    git(repo, "fetch", str(full), "refs/heads/retained:refs/heads/retained")
    git(repo, "bundle", "create", str(tmp_path / "increment.bundle"), "retained^..retained")
    for name in ("base.bundle", "substitute.bundle", "increment.bundle"):
        other = (tmp_path / name).read_bytes()
        candidate = cp.manifest(
            hold, pin.tree, pin.generation, pin.incarnation, pin.revision, other
        )
        wrong = replace(pin, digest=sha256(candidate).hexdigest())
        separate = tmp_path / (name + ".isolated")
        separate.mkdir(mode=0o700)
        isolated = GatewayState(separate)
        assert not cp.stage(
            isolated, lambda op, wrong=wrong: replace(read(op), pin=wrong), wrong, candidate, other
        )
        assert not cp._path(isolated, wrong).exists()
    assert original.is_file() and cp.ready(state, read, pin)


def test_lost_reply_recovers_only_same_operation(evidence, monkeypatch):
    state, read, pin, record, data, *_ = evidence
    path = cp._path(state, pin)
    path.unlink()
    publish = cp.os.replace
    calls = []

    def lose_reply(src, dst):
        calls.append(dst)
        publish(src, dst)
        raise OSError("reply lost")

    with monkeypatch.context() as patch:
        patch.setattr(cp.os, "replace", lose_reply)
        assert not cp.stage(state, read, pin, record, data)
        restarted = GatewayState(state.directory)
        saved = path.read_bytes()
        assert cp.stage(restarted, read, pin, record, data)
        assert calls == [path] and path.read_bytes() == saved
        assert not cp.stage(restarted, read, replace(pin, operation="another"), record, data)
    assert cp.ready(restarted, read, pin)


def test_exact_transition_after_restart_and_source_loss(evidence):
    state, read, pin, record, data, prepared, public = evidence
    actual = read(pin.operation).lane
    assert "binding" not in public
    assert not cp.ready(state, lambda op: replace(read(op), lane=prepared), pin)
    assert cp.ready(state, read, pin)
    assert cp.stage(state, read, pin, record, data)
    assert cp.ready(state, read, pin)
    assert actual["events"] == []
    assert list(cp._path(state, pin).parent.iterdir()) == [cp._path(state, pin)]
    for change in ("public", "member", "claim", "writer", "operation", "resumed"):
        lane = deepcopy(actual)
        hold = lane["scopeTransitions"][pin.operation]
        if change == "public":
            hold = public
        if change == "member":
            hold["binding"]["issues"] = [17, 29]
        if change == "claim":
            hold["claimUntil"] = "2030-01-06T00:00:01Z"
        if change == "writer":
            hold["binding"]["writer"] = "other"
        if change == "operation":
            hold["proof"] = "other"
        if change == "resumed":
            lane["scopeTransitions"]["resume"] = {"state": "working", "resumes": pin.operation}
        lane["scopeTransitions"][pin.operation] = deepcopy(hold)
        lane["cells"][0]["scopeHold"] = deepcopy(hold)
        lane["cells"][0].update(hold.get("binding", {}))
        assert not cp.ready(state, lambda op, lane=lane: replace(read(op), lane=lane), pin)
    assert cp.ready(state, read, pin)


def test_partial_writes_and_changed_inputs(evidence, monkeypatch):
    state, read, pin, record, data, *_ = evidence
    path = cp._path(state, pin)
    if os.name != "nt":
        assert path.stat().st_mode & 0o077 == path.parent.stat().st_mode & 0o077 == 0
    original = path.read_bytes()
    for corrupted in (b"", record, original[:-1], original + b"extra"):
        path.write_bytes(corrupted)
        assert not cp.ready(state, read, pin)
        assert not cp.stage(state, read, pin, record, data)
    path.unlink()

    def interrupted(src, dst):
        raise OSError("interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(cp.os, "replace", interrupted)
        assert not cp.stage(state, read, pin, record, data)
        assert not cp.ready(state, read, pin)
        assert not list(path.parent.iterdir())
    current = read(pin.operation)
    stale = replace(current, pin=replace(pin, revision="another"))
    observations = iter([current, stale])
    assert not cp.stage(state, lambda _: next(observations), pin, record, data)
    assert not list(path.parent.iterdir())

    publish = cp.os.replace
    calls = []

    def count_publish(src, dst):
        publish(src, dst)
        calls.append(dst)

    with monkeypatch.context() as patch, ThreadPoolExecutor(2) as pool:
        patch.setattr(cp.os, "replace", count_publish)
        assert all(list(pool.map(lambda _: cp.stage(state, read, pin, record, data), range(2))))
    assert calls == [path]
    assert cp.ready(state, read, pin)
    for other in (
        replace(pin, head="0" * 40),
        replace(pin, tree="0" * 40),
        replace(pin, generation=10),
        replace(pin, incarnation="changed"),
        replace(pin, revision="changed"),
    ):
        assert not cp.ready(state, read, other)
        calls = iter([read(pin.operation), replace(read(pin.operation), pin=other)])
        assert not cp.ready(state, lambda op, calls=calls: next(calls), pin)


def test_checkpoint_rejects_conflicting_lane_pin(evidence):
    state, read, pin, *_ = evidence
    lane = deepcopy(read(pin.operation).lane)
    row = lane["scopePins"][pin.operation]
    for key in ("revision", "incarnation", "target", "published"):
        wrong = deepcopy(lane)
        wrong["scopePins"][pin.operation][key] = "swapped"
        assert not cp.ready(state, lambda op, wrong=wrong: replace(read(op), lane=wrong), pin)
    for part in ("cell", "history"):
        partial = deepcopy(lane)
        if part == "cell":
            partial["cells"][0]["scopeRelease"] = row["target"]
        else:
            partial["scopeFinalizations"] = {pin.operation: row["target"]}
        observe = replace(read(pin.operation), lane=partial)
        assert not cp.ready(state, lambda _, obs=observe: obs, pin)
    del lane["scopePins"]
    assert not cp.ready(state, lambda op: replace(read(op), lane=lane), pin)
    # Matching a different lane revision, even with its own valid target, cannot
    # substitute for the original independent manifest and pin.
    lane["scopePins"] = {pin.operation: row}
    row["revision"] = "swapped"
    hold = lane["scopeTransitions"][pin.operation]
    row["target"] = sha256(
        json.dumps([hold, pin.incarnation, "swapped"], sort_keys=True).encode()
    ).hexdigest()
    assert not cp.ready(state, lambda op: replace(read(op), lane=lane), pin)
    assert not cp.ready(
        state,
        lambda op: replace(read(op), pin=replace(pin, revision="swapped"), lane=lane),
        replace(pin, revision="swapped"),
    )


def test_confirmation_cannot_refresh_an_expired_read_or_move_backwards(evidence):
    state, read, pin, *_ = evidence
    initial = read(pin.operation)
    for end in ("2030-01-05T12:00:59Z", initial.valid_until):
        calls = iter((initial, replace(initial, now=end, valid_until="2030-01-05T12:05:00Z")))
        assert not cp.ready(state, lambda op, calls=calls: next(calls), pin)


@pytest.mark.parametrize("outcome", ["resumed", "landed"])
def test_cleanup_is_exact_terminal_and_replay_safe(evidence, monkeypatch, outcome):
    state, read, pin, record, data, *_ = evidence
    path = cp._path(state, pin)
    original = path.read_bytes()
    terminal = cp.Disposition(pin, outcome, (), "2030-01-06T12:00:00Z", "2030-01-06T12:01:00Z")
    for wrong in (
        replace(terminal, outcome="pending"),
        replace(terminal, outcome=""),
        replace(terminal, references=("other-hold",)),
        replace(terminal, references=None),
        replace(terminal, pin=replace(pin, revision="wrong")),
        replace(terminal, now=terminal.valid_until),
        replace(terminal, now="2030-01-06T11:59:59Z"),
    ):
        sequence = iter([terminal, wrong])
        assert not cp.cleanup(state, lambda op, seq=sequence: next(seq), pin)
        assert path.read_bytes() == original

    def current(op):
        assert op == pin.operation
        return terminal

    path.write_bytes(original[:-1])
    assert not cp.cleanup(state, current, pin)
    assert path.read_bytes() == original[:-1]
    path.write_bytes(original)
    publish = cp.os.replace
    calls = []

    def lose_reply(src, dst):
        calls.append(dst)
        publish(src, dst)
        raise OSError("lost after cleanup")

    with monkeypatch.context() as patch:
        patch.setattr(cp.os, "replace", lose_reply)
        assert not cp.cleanup(state, current, pin)
        restarted = GatewayState(state.directory)
        assert cp.cleanup(restarted, current, pin)
        assert calls == [path]
        assert not cp.cleanup(
            restarted,
            lambda _: replace(terminal, outcome="landed" if outcome == "resumed" else "resumed"),
            pin,
        )
    assert path.stat().st_size < len(record)
    assert not cp.ready(restarted, read, pin)
    assert not cp.stage(restarted, read, pin, record, data)


def test_size_limit_preserves_existing_objects(evidence, monkeypatch):
    state, read, pin, record, data, *_ = evidence
    path = cp._path(state, pin)
    before = path.read_bytes()
    monkeypatch.setattr(cp, "MAX_CHECKPOINT_BYTES", len(before) - 1)
    assert not cp.ready(state, read, pin)
    assert not cp.stage(state, read, pin, record, data)
    assert path.read_bytes() == before


@pytest.mark.parametrize("location", ["hold", "binding"])
def test_reject_additional_manifest_fields(evidence, location):
    state, read, pin, record, data, *_ = evidence
    value = json.loads(record)
    hold = value["hold"]
    hold["proof"] = "other"
    (hold if location == "hold" else hold["binding"])["extra"] = "private"
    raw = json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    wrong = replace(pin, operation="other", digest=sha256(raw).hexdigest())
    observation = replace(read(pin.operation), pin=wrong)
    assert not cp.stage(state, lambda _: observation, wrong, raw, data)
    assert not cp._path(state, wrong).exists()


def test_independent_checkpoints_share_one_lane(evidence, tmp_path):
    state, read, pin, record, data, *_ = evidence
    observation = read(pin.operation)
    lane = observation.lane
    repo = empty_repo(tmp_path / "other")
    bundle = tmp_path / "other.bundle"
    bundle.write_bytes(data)
    git(repo, "fetch", str(bundle), "refs/heads/retained:refs/heads/second")
    git(repo, "bundle", "create", str(bundle), "refs/heads/second")
    other_data = bundle.read_bytes()
    hold = json.loads(record)["hold"]
    hold.update(proof="second-op", branch="second")
    hold["binding"].update(
        branch="second", issues=[99], thread="t2", writer="w2", worktree="second-tree"
    )
    second = cp.manifest(hold, pin.tree, 2, "claim-2", "rev-2", other_data)
    other = cp.Pin(
        "second-op", 2, "claim-2", "rev-2", pin.head, pin.tree, sha256(second).hexdigest()
    )
    lane["cells"].append(dict(hold["binding"], state="scope-held", scopeHold=hold))
    lane["scopeTransitions"][other.operation] = hold
    lane["scopePins"][other.operation] = dict(
        incarnation=other.incarnation,
        revision=other.revision,
        target=scope_hold.target(hold, other.incarnation, other.revision),
    )

    def current(op):
        return replace(observation, pin=other if op == other.operation else pin)

    assert cp.stage(state, current, other, second, other_data)
    assert cp.ready(state, current, pin) and cp.ready(state, current, other)
    saved = cp._path(state, other).read_bytes()
    first = cp._path(state, pin)
    original = first.read_bytes()
    first.write_bytes(original[:-1])
    assert not cp.stage(state, current, pin, record, data)
    assert not cp.ready(state, current, pin)
    assert cp.ready(state, current, other)
    first.write_bytes(original)
    lane["cells"].pop(0)
    del lane["scopeTransitions"][pin.operation], lane["scopePins"][pin.operation]
    end = cp.Disposition(pin, "landed", (), "2030-01-06T12:00:00Z", "2030-01-06T12:01:00Z")
    assert cp.cleanup(state, lambda _: end, pin)
    assert cp._path(state, other).read_bytes() == saved
    assert cp.ready(GatewayState(state.directory), current, other)


def test_sync_preserves_posix_directory_fsync_and_windows_noop(tmp_path, monkeypatch):
    events: list[tuple[str, object]] = []

    def run_sync(*, os_name: str, o_directory: int | None, fsync_error: OSError | None = None):
        events.clear()

        def fake_open(path, flags):
            events.append(("open", (path, flags)))
            return 42

        def fake_fsync(fd):
            events.append(("fsync", fd))
            if fsync_error is not None:
                raise fsync_error

        def fake_close(fd):
            events.append(("close", fd))

        with monkeypatch.context() as patch:
            patch.setattr(cp.os, "name", os_name)
            if o_directory is None:
                patch.delattr(cp.os, "O_DIRECTORY", raising=False)
            else:
                patch.setattr(cp.os, "O_DIRECTORY", o_directory, raising=False)
            patch.setattr(cp.os, "open", fake_open)
            patch.setattr(cp.os, "fsync", fake_fsync)
            patch.setattr(cp.os, "close", fake_close)
            cp._sync(tmp_path)

    # Windows skips directory fsync without attempting os.open.
    run_sync(os_name="nt", o_directory=None)
    assert events == []

    # POSIX opens with O_RDONLY | O_DIRECTORY, fsyncs, and closes the descriptor.
    run_sync(os_name="posix", o_directory=0x10000)
    assert events == [("open", (tmp_path, os.O_RDONLY | 0x10000)), ("fsync", 42), ("close", 42)]

    # When O_DIRECTORY is absent on os, fall back to O_RDONLY instead of raising AttributeError.
    run_sync(os_name="posix", o_directory=None)
    assert events == [("open", (tmp_path, os.O_RDONLY)), ("fsync", 42), ("close", 42)]

    # A failing fsync still closes the descriptor and propagates OSError.
    with pytest.raises(OSError, match="fsync failed"):
        run_sync(os_name="posix", o_directory=0x10000, fsync_error=OSError("fsync failed"))
    assert events == [("open", (tmp_path, os.O_RDONLY | 0x10000)), ("fsync", 42), ("close", 42)]
