"""Bounded, keyed overlap of slow gateway writes (#5373).

A burst of slow ``issue-create`` calls used to hold the gateway's one lock for each filing's
GitHub calls, so unrelated claims queued past their clients' 60 s deadline while still landing.
These tests reproduce it through the deterministic fake transport in ``gateway_virtual_time``
and prove what ``writeOverlap`` above 1 keeps: one winner per contested claim, all-or-none
multi-issue claims without deadlock, one issue per dedupe key, fair admission, outage and
restart recovery, the write budget, and every state, journal and GitHub write.
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from typing import Any

import pytest
from conftest import REPO_ROOT
from gateway_virtual_time import Call, make_world, run_calls

from botcore_factory.gateway.github import GitHubUnavailable
from botcore_factory.gateway.ordinary_claim import PENDING
from botcore_factory.gateway.state import read_journal
from botcore_factory.gateway.write_gate import StateLock, WriteGate

FIXTURES = REPO_ROOT / "docs/features/active/factory-gateway/scenarios/fixtures"
REPO = "example-org/example-repo"
CLAIMS = (201, 202, 203, 204)
PARENT = 300
#: The clients' deadline the burst broke (AFD's scripts/issue-claim.mjs and Lushly's client).
CLIENT_DEADLINE = 60.0


def fixture(**overrides: Any) -> dict[str, Any]:
    data = json.loads((FIXTURES / "gateway.json").read_text(encoding="utf-8"))
    template = next(issue for issue in data["issues"] if issue["number"] == 101)
    for number in (*CLAIMS, PARENT):
        data["issues"].append(
            {**template, "number": number, "title": f"Issue {number}", "labels": ["status:planned"]}
        )
    data.update(overrides)
    return data


def holder(name: str) -> dict[str, str]:
    return {"branch": f"t3/{name}", "machine": "box"}


def claim(name: str, numbers: list[int], at: float, **extra: Any) -> Call:
    arguments = {"repo": REPO, "numbers": numbers, "holder": holder(name)}
    return Call(name, "session", "issue-claim", arguments, at, **extra)


def create(name: str, at: float, key: str | None = None, parent: int | None = PARENT) -> Call:
    arguments: dict[str, Any] = {
        "repo": REPO,
        "title": f"Child {name}",
        "body": "A child filed in a burst.",
        "type": "Task",
    }
    if parent is not None:
        arguments["parent"] = parent
    if key is not None:
        arguments["dedupe_key"] = key
    return Call(name, "foreman", "issue-create", arguments, at)


def burst() -> list[Call]:
    """Four foreman filings, each keyed and under one parent, interleaved with four workers'
    claims on unrelated issues, as on 2026-12-17."""
    calls: list[Call] = []
    for i in range(4):
        calls.append(create(f"create-{i}", float(i), key=f"child-{i}"))
        calls.append(claim(f"claim-{i}", [CLAIMS[i]], i + 0.5))
    return calls


def label(name: str, at: float) -> Call:
    """A write that runs alone: it waits for every admitted write and holds back later ones."""
    arguments = {"repo": REPO, "number": 104, "add": ["area:core"]}
    return Call(name, "foreman", "issue-label", arguments, at)


def run_burst(tmp_path: Path, overlap: int, *, exclusive: bool = False) -> tuple[list[Call], Any]:
    world = make_world(tmp_path / f"run-{overlap}-{exclusive}", fixture(), overlap=overlap)
    calls = burst() + ([label("label", 1.25)] if exclusive else [])
    return run_calls(world, sorted(calls, key=lambda c: c.arrival)), world


def rows(calls: list[Call]) -> list[dict[str, Any]]:
    return [call.row() for call in calls]


# ── The burst, before and after ─────────────────────────────────────────


def test_serial_writes_reproduce_claims_timing_out_behind_slow_creates(tmp_path):
    calls, world = run_burst(tmp_path, overlap=1)
    claims = [c for c in calls if c.command == "issue-claim"]
    creates = [c for c in calls if c.command == "issue-create"]
    assert all(c.result.success for c in calls), rows(calls)
    # A create is ~22.5 s of GitHub calls; a claim ~3 s. Serial, the last claim waits behind
    # every create and claim before it, past the client's deadline, and still lands.
    assert min(c.remote for c in creates) > 20
    assert max(c.remote for c in claims) < 5
    late = [c for c in claims if c.elapsed > CLIENT_DEADLINE]
    assert late, rows(calls)
    assert all(c.queue_wait > 0 for c in claims[1:])
    assert world.gate.peak == 1


def test_bounded_overlap_serves_claims_promptly_without_starving_creates(tmp_path):
    serial, _ = run_burst(tmp_path, overlap=1)
    calls, world = run_burst(tmp_path, overlap=3)
    assert all(c.result.success for c in calls), rows(calls)
    claims = [c for c in calls if c.command == "issue-claim"]
    creates = [c for c in calls if c.command == "issue-create"]
    # Every claim finishes within a few claims' time of arriving, far inside the deadline.
    assert max(c.elapsed for c in claims) < 10, rows(calls)
    # Creates still all finish, two at a time (one place is kept for claims), and the whole
    # burst completes sooner than serially.
    assert world.gate.peak <= 3
    assert max(c.completion for c in creates) < max(c.completion for c in serial)
    # The same work: the same GitHub calls per write, whatever the overlap.
    assert [c.trips for c in calls] == [c.trips for c in serial]
    assert [round(c.remote, 6) for c in calls] == [round(c.remote, 6) for c in serial]


def test_an_exclusive_write_in_the_burst_delays_claims_but_not_past_the_deadline(tmp_path):
    """A write that runs alone waits for the filings in flight and holds back the claims behind
    it, so overlap helps less than in a burst of claims and filings alone (#5373)."""
    serial, _ = run_burst(tmp_path, overlap=1, exclusive=True)
    calls, _ = run_burst(tmp_path, overlap=3, exclusive=True)
    assert all(c.result.success for c in calls), rows(calls)
    claims = [c for c in calls if c.command == "issue-claim"]
    serial_claims = [c for c in serial if c.command == "issue-claim"]
    assert max(c.elapsed for c in claims) < CLIENT_DEADLINE, rows(calls)
    assert max(c.elapsed for c in serial_claims) > CLIENT_DEADLINE
    assert max(c.elapsed for c in claims) > 10  # Behind the label write, behind the filings.


def test_the_burst_is_deterministic(tmp_path):
    first, _ = run_burst(tmp_path / "a", overlap=3)
    second, _ = run_burst(tmp_path / "b", overlap=3)
    assert rows(first) == rows(second)


def test_overlap_loses_no_state_journal_or_github_write(tmp_path):
    calls, world = run_burst(tmp_path, overlap=3)
    assert all(c.result.success for c in calls)
    data = world.data()
    issues = {issue["number"]: issue for issue in data["issues"]}
    children = [c.result.data["number"] for c in calls if c.command == "issue-create"]
    assert len(set(children)) == 4
    assert all(issues[n]["parent"] == PARENT for n in children)
    for number in CLAIMS:
        assert "status:in-progress" in issues[number]["labels"]
        assert "status:planned" not in issues[number]["labels"]
    state = world.state
    assert state.get(PENDING, {}) == {}
    makers = state.get("claimMakers", {})
    assert {f"{REPO}#{n}" for n in CLAIMS} <= set(makers)
    # Every write counted against its caller's budget, none overwritten by another.
    counted = [row["command"] for row in state.get("writes", [])]
    assert counted.count("issue-claim") == 4
    assert counted.count("issue-create") == 8  # Each filing with a parent counts two.
    # The state on disk is the state in memory.
    on_disk = json.loads((world.directory / "state" / "state.json").read_text("utf-8"))
    assert on_disk["writes"] == state.get("writes")
    journal = read_journal(world.directory / "state" / "journal")
    written = [(e.command, e.result["success"]) for e in journal]
    assert written.count(("issue-claim", True)) == 4
    assert written.count(("issue-create", True)) == 4
    assert [e.seq for e in journal] == list(range(journal[0].seq, journal[0].seq + len(journal)))


# ── Contention ──────────────────────────────────────────────────────────


@pytest.mark.parametrize("overlap", [1, 3])
def test_a_contested_claim_has_one_winner(tmp_path, overlap):
    world = make_world(tmp_path / "run", fixture(), overlap=overlap)
    calls = run_calls(world, [claim(f"w{i}", [201], i * 0.1) for i in range(6)])
    winners = [c for c in calls if c.result.success]
    assert len(winners) == 1, rows(calls)
    assert {c.result.error.code for c in calls if not c.result.success} == {"ALREADY_CLAIMED"}
    markers = [c for c in _comments(world, 201) if "botcore-factory:claim" in c["body"]]
    assert len(markers) == 1 and winners[0].arguments["holder"]["branch"] in markers[0]["body"]


def test_overlapping_multi_issue_claims_neither_deadlock_nor_split(tmp_path):
    world = make_world(tmp_path / "run", fixture(), overlap=3)
    calls = run_calls(
        world,
        [
            claim("a", [201, 202], 0.0),
            claim("b", [203, 202], 0.0),
            claim("c", [204, 203], 0.0),
        ],
    )
    outcomes = {c.name: c.result.success for c in calls}
    assert outcomes == {"a": True, "b": False, "c": True}, rows(calls)
    assert calls[1].result.error.code == "ALREADY_CLAIMED"
    labels = {i["number"]: i["labels"] for i in world.data()["issues"]}
    # All or none: b claimed nothing, so 202 is a's and 203 is c's alone.
    assert all("status:in-progress" in labels[n] for n in CLAIMS)
    claims_202 = [c for c in _comments(world, 202) if "botcore-factory:claim" in c["body"]]
    assert len(claims_202) == 1 and "t3/a" in claims_202[0]["body"]


def _comments(world: Any, number: int) -> list[dict[str, Any]]:
    return world.github.inner.comments(REPO, number)


def test_a_later_claim_never_overtakes_an_earlier_one_on_the_same_issue(tmp_path):
    world = make_world(tmp_path / "run", fixture(), overlap=3)
    calls = run_calls(world, [claim("first", [201], 0.0), claim("second", [201], 0.0)])
    assert [c.result.success for c in calls] == [True, False]


def test_same_key_filings_make_one_issue(tmp_path):
    world = make_world(tmp_path / "run", fixture(), overlap=3)
    calls = run_calls(world, [create(f"f{i}", i * 0.1, key="same") for i in range(3)])
    assert all(c.result.success for c in calls), rows(calls)
    numbers = {c.result.data["number"] for c in calls}
    assert len(numbers) == 1
    assert [c.result.data["created"] for c in calls] == [True, False, False]


def test_unkeyed_filings_overlap_and_each_files_once(tmp_path):
    world = make_world(tmp_path / "run", fixture(), overlap=3)
    calls = run_calls(world, [create(f"u{i}", 0.0, parent=None) for i in range(3)])
    assert all(c.result.success for c in calls), rows(calls)
    assert len({c.result.data["number"] for c in calls}) == 3
    assert world.gate.peak == 2  # One place is kept for claims and releases.


# ── Outages, retries and restarts ───────────────────────────────────────


def test_a_dropped_label_write_mid_burst_is_finished_by_the_same_claim(tmp_path):
    dropped: dict[str, bool] = {}

    def before(name: str, args: tuple[Any, ...]) -> None:
        if name == "remove_label" and args[1] == 202 and not dropped:
            dropped["once"] = True
            raise GitHubUnavailable("label write dropped", sent=True)

    world = make_world(tmp_path / "run", fixture(), overlap=3, before=before)
    calls = run_calls(world, burst())
    failed = [c for c in calls if not c.result.success]
    assert [c.name for c in failed] == ["claim-1"], rows(calls)
    assert all(c.result.success for c in calls if c.name != "claim-1")
    # The same claim again settles it without a second marker.
    retry = run_calls(world, [claim("claim-1", [202], world.clock.now)])[0]
    assert retry.result.success, retry.row()
    markers = [c for c in _comments(world, 202) if "botcore-factory:claim" in c["body"]]
    assert len(markers) == 1


def test_an_unsent_marker_undoes_only_its_own_maker_record(tmp_path):
    """While one claim's marker is refused unsent, another claim records its maker; the undo
    takes back only the first's, not the second's."""
    refused: dict[str, bool] = {}

    def before(name: str, args: tuple[Any, ...]) -> None:
        if name == "add_comment" and args[0] == REPO and args[1] == 201 and not refused:
            refused["once"] = True
            raise GitHubUnavailable("connection refused", sent=False)

    world = make_world(
        tmp_path / "run", fixture(), overlap=3, before=before, latency={"add_comment": 5.0}
    )
    calls = run_calls(world, [claim("a", [201], 0.0), claim("b", [202], 0.0)])
    assert [c.result.success for c in calls] == [False, True], rows(calls)
    makers = world.state.get("claimMakers", {})
    assert f"{REPO}#202" in makers
    assert f"{REPO}#201" not in makers
    assert world.state.get(PENDING, {}) == {}


def test_a_filing_whose_attach_fails_is_finished_by_the_same_key(tmp_path):
    failed: dict[str, bool] = {}

    def before(name: str, args: tuple[Any, ...]) -> None:
        if name == "add_sub_issue" and not failed:
            failed["once"] = True
            raise GitHubUnavailable("attach dropped", sent=True)

    world = make_world(tmp_path / "run", fixture(), overlap=3, before=before)
    first = run_calls(world, [create("f", 0.0, key="k")])[0]
    assert first.result.error.code == "GITHUB_UNAVAILABLE"
    number = first.result.error.details["number"]
    again = run_calls(world, [create("f", world.clock.now, key="k")])[0]
    assert again.result.success and again.result.data == {
        "number": number,
        "created": False,
        "type": "Task",
        "parent": PARENT,
    }


def test_a_restart_after_an_unanswered_marker_recovers_the_claim(tmp_path):
    lost: dict[str, bool] = {}

    def before(name: str, args: tuple[Any, ...]) -> None:
        if name == "add_labels" and args[1] == 201 and not lost:
            lost["once"] = True
            raise GitHubUnavailable("reply lost", sent=True)

    directory = tmp_path / "run"
    world = make_world(directory, fixture(), overlap=3, before=before)
    first = run_calls(world, [claim("w", [201], 0.0), create("c", 0.0, key="k")])
    assert not first[0].result.success and first[1].result.success
    assert world.state.get(PENDING)  # The claim's intent survived on disk.
    # A new process: fresh state read from disk, a fresh gate, the same GitHub.
    restarted = make_world(directory, fixture(), overlap=3, fresh=False)
    assert restarted.state.get(PENDING)
    again = run_calls(restarted, [claim("w", [201], 0.0)])[0]
    assert again.result.success, again.row()
    assert again.result.data.get("reconciled") is True
    assert restarted.state.get(PENDING) == {}


def test_the_write_budget_still_refuses_whole_under_overlap(tmp_path):
    world = make_world(
        tmp_path / "run", fixture(writesPerHour={"session": 2, "foreman": 300}), overlap=3
    )
    calls = run_calls(world, [claim(f"w{i}", [n], 0.0, actor="one") for i, n in enumerate(CLAIMS)])
    assert [c.result.success for c in calls].count(True) == 2, rows(calls)
    assert {c.result.error.code for c in calls if not c.result.success} == {"WRITE_BUDGET_EXCEEDED"}
    assert len([w for w in world.state.get("writes") if w["actor"] == "one"]) == 2


async def test_a_write_waiting_at_the_gate_holds_no_shared_worker(tmp_path):
    """On one event loop with a one-worker pool, a claim behind a blocked claim on the same
    issue must not keep a third, unrelated claim from reaching the gate."""
    import asyncio
    from concurrent.futures import ThreadPoolExecutor

    from afd import Actor
    from afd.core.commands import CommandContext
    from botcore.context import ExecutionContext

    from botcore_factory.gateway import GatewayConfig, build_gateway_host
    from botcore_factory.gateway.github import FakeGitHub
    from botcore_factory.gateway.harness import apply_fixture
    from botcore_factory.gateway.state import GatewayState

    directory = tmp_path / "run"
    assert apply_fixture(directory, {"fixture": {**fixture(), "writeOverlap": 3}}).success
    config = GatewayConfig.model_validate_json((directory / "config.json").read_text("utf-8"))
    entered, release = threading.Event(), threading.Event()

    class Blocking(FakeGitHub):
        def add_comment(self, repo: str, number: int, body: str) -> dict[str, Any]:
            if number == 201:
                entered.set()
                release.wait(30)  # Far past the waits below: only release frees it.
            return super().add_comment(repo, number, body)

    github, state = (
        Blocking(directory / "github.json", bot=config.bot),
        GatewayState(directory / "state"),
    )
    host, lane = (
        build_gateway_host(
            route,
            ExecutionContext(directory / "state", profile="remote-caller"),
            github=github,
            config=config,
            state=state,
        )
        for route in ("session", "lane")
    )
    asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=1))

    def claim_of(name: str, number: int) -> Any:
        arguments = {"repo": REPO, "numbers": [number], "holder": holder(name)}
        context = CommandContext(actor=Actor(kind="agent", id=name))
        return asyncio.ensure_future(host.execute("issue-claim", arguments, context))

    a = claim_of("a", 201)
    for _ in range(500):
        if entered.is_set():
            break
        await asyncio.sleep(0.01)
    assert entered.is_set()
    b = claim_of("b", 201)  # Waits at the gate for a's key.
    c = claim_of("c", 202)
    beat = {"repo": REPO, "host": "lane-box", "running": True, "queued": 0}
    heartbeat = lane.execute(
        "lane-heartbeat", beat, CommandContext(actor=Actor(kind="service", id="lane@lane-box"))
    )
    try:
        done = await asyncio.wait_for(asyncio.shield(c), 5)
        # The lane's report holds no key, so it finishes beside the blocked claim too.
        reported = await asyncio.wait_for(heartbeat, 5)
    finally:
        release.set()
    assert done.success, done.error
    assert reported.success, reported.error
    assert "lane-box" in json.dumps(state.get("lanes"))
    first, second = await a, await b
    assert first.success and second.error.code == "ALREADY_CLAIMED"


# ── The gate and the lock ───────────────────────────────────────────────


def _hold(gate: WriteGate, keys: Any, *, short: bool, entered: list, release: threading.Event):
    def body() -> None:
        with gate.admit(keys, short=short):
            entered.append(threading.current_thread().name)
            release.wait(5)

    return body


def _start(name: str, target: Any) -> threading.Thread:
    thread = threading.Thread(target=target, name=name, daemon=True)
    thread.start()
    return thread


def _settle(entered: list, count: int) -> None:
    deadline = time.monotonic() + 5
    while len(entered) < count and time.monotonic() < deadline:
        time.sleep(0.005)
    time.sleep(0.05)


def _queued(gate: WriteGate, count: int) -> None:
    deadline = time.monotonic() + 5
    while len(gate._waiting) < count and time.monotonic() < deadline:
        time.sleep(0.005)
    assert len(gate._waiting) == count


def test_the_gate_keeps_a_place_for_short_writes_and_respects_keys():
    gate = WriteGate(3)
    entered: list[str] = []
    release = threading.Event()
    # Each contender starts once the one before it has entered or queued, so ticket order is
    # arrival order and nothing depends on thread scheduling.
    long_a = _start(
        "long-a", _hold(gate, [("r", "d", "a")], short=False, entered=entered, release=release)
    )
    _settle(entered, 1)
    long_b = _start(
        "long-b", _hold(gate, [("r", "d", "b")], short=False, entered=entered, release=release)
    )
    _settle(entered, 2)
    long_c = _start(
        "long-c", _hold(gate, [("r", "d", "c")], short=False, entered=entered, release=release)
    )
    _queued(gate, 1)
    short = _start(
        "short", _hold(gate, [("r", "i", "1")], short=True, entered=entered, release=release)
    )
    _settle(entered, 3)
    same = _start(
        "same-key", _hold(gate, [("r", "i", "1")], short=True, entered=entered, release=release)
    )
    _queued(gate, 2)
    # long-c waits for a long place; short passes it (no shared key); same-key waits for short.
    assert entered == ["long-a", "long-b", "short"]
    release.set()
    for thread in (long_a, long_b, long_c, short, same):
        thread.join(5)
    assert sorted(entered) == ["long-a", "long-b", "long-c", "same-key", "short"]
    assert gate.peak == 3


def test_an_exclusive_write_drains_the_gate_and_blocks_newcomers():
    gate = WriteGate(3)
    entered: list[str] = []
    release = threading.Event()
    first = _start(
        "keyed", _hold(gate, [("r", "i", "1")], short=True, entered=entered, release=release)
    )
    _settle(entered, 1)
    exclusive = _start(
        "exclusive", _hold(gate, None, short=False, entered=entered, release=release)
    )
    _queued(gate, 1)
    later = _start(
        "later", _hold(gate, [("r", "i", "2")], short=True, entered=entered, release=release)
    )
    _queued(gate, 2)
    assert entered == ["keyed"]  # Neither the exclusive write nor the later one passed it.
    release.set()
    for thread in (first, exclusive, later):
        thread.join(5)
    assert entered == ["keyed", "exclusive", "later"]


def test_at_overlap_one_every_write_is_exclusive():
    gate = WriteGate(1)
    assert gate.short_reserve == 0
    entered: list[str] = []
    release = threading.Event()
    a = _start("a", _hold(gate, None, short=True, entered=entered, release=release))
    _settle(entered, 1)
    b = _start("b", _hold(gate, None, short=True, entered=entered, release=release))
    _queued(gate, 1)
    assert entered == ["a"]
    release.set()
    a.join(5)
    b.join(5)
    assert entered == ["a", "b"] and gate.peak == 1


def test_an_outsider_waits_for_keyed_writes_in_flight():
    lock = StateLock()
    in_remote = threading.Event()
    finish = threading.Event()
    order: list[str] = []

    def keyed() -> None:
        with lock.overlap(), lock.remote():
            in_remote.set()
            finish.wait(5)
            order.append("keyed-done")

    def outsider() -> None:
        with lock:
            order.append("outsider")

    k = _start("keyed", keyed)
    assert in_remote.wait(5)
    assert not lock._is_owned()
    o = _start("outsider", outsider)
    time.sleep(0.05)
    assert order == []  # The lock is free, but a keyed write is still in flight.
    finish.set()
    k.join(5)
    o.join(5)
    assert order == ["keyed-done", "outsider"]


def test_insiders_take_turns_on_the_lock_between_remote_calls():
    lock = StateLock()
    inside = threading.Barrier(2, timeout=5)
    seen: list[tuple[str, bool]] = []

    def keyed(name: str) -> None:
        with lock.overlap():
            seen.append((name, lock._is_owned()))
            with lock.remote():
                inside.wait()  # Both are in a GitHub call at once.
            seen.append((name, lock._is_owned()))

    threads = [_start(n, lambda n=n: keyed(n)) for n in ("a", "b")]
    for thread in threads:
        thread.join(5)
    assert sorted(seen) == [("a", True), ("a", True), ("b", True), ("b", True)]


def test_a_waiting_outsider_holds_back_new_keyed_writes():
    """An outsider waiting for the keyed writes in flight is not starved by new ones."""
    lock = StateLock()
    in_remote = threading.Event()
    finish = threading.Event()
    order: list[str] = []

    def first() -> None:
        with lock.overlap():
            with lock.remote():
                in_remote.set()
                finish.wait(5)
            order.append("first-done")  # Still in flight: the outsider cannot have run yet.

    def outsider() -> None:
        with lock:
            order.append("outsider")

    def newcomer() -> None:
        with lock.overlap():
            order.append("newcomer")

    a = _start("first", first)
    assert in_remote.wait(5)
    o = _start("outsider", outsider)
    deadline = time.monotonic() + 5
    while not lock._outsiders_waiting and time.monotonic() < deadline:
        time.sleep(0.005)
    n = _start("newcomer", newcomer)
    time.sleep(0.05)
    assert order == []  # The newcomer waits behind the waiting outsider.
    finish.set()
    for thread in (a, o, n):
        thread.join(5)
    assert order == ["first-done", "outsider", "newcomer"]


def test_a_keyed_write_cannot_start_inside_another_holder():
    lock = StateLock()
    with lock, pytest.raises(RuntimeError), lock.overlap():
        pass
