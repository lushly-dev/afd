"""One foreman per lane (lushly-dev/afd#1432): the lease a foreman's session takes, renews and
hands over, and the refusal another session gets while it is live."""

from __future__ import annotations

import asyncio
import json
import threading
from pathlib import Path

import pytest

from botcore_factory import cells, events, foreman, lane_commands, status
from botcore_factory import commands as commands_module
from botcore_factory.runtime import Refusal

START = "2030-01-01T00:00:00Z"
HEAD = "abc1234"  # The commit ``queued_cell``'s branch holds.


def lease(run) -> dict | None:
    return run.state()["lane"].get("foreman")


async def take(run, session: str, timeout_ms: int = 1) -> str:
    """Take the lane for ``session`` with a foreman wait; the token its result hands back."""
    taken = await run.call("lane_wait", consumer="foreman", timeout_ms=timeout_ms, session=session)
    assert taken.success, taken.error
    return taken.data["foremanToken"]


async def test_the_first_foreman_holds_the_lane_and_a_second_is_refused(make_run):
    run = make_run()
    first = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-a")
    assert first.success
    assert lease(run) == {"session": "thread-a", "since": START, "until": "2030-01-01T00:30:00Z"}

    for command, arguments in [
        ("lane_wait", {"consumer": "foreman", "timeout_ms": 1}),
        ("dial_set", {"key": "lane.queueMax", "value": 4}),
        ("cell_register", {"issues": [101], "branch": "fix/a", "route": "sol/high"}),
    ]:
        refused = await run.call(command, **arguments, session="thread-b")
        assert refused.error.code == "FOREMAN_BUSY", command
        assert refused.error.details == {"holder": "thread-a", "until": "2030-01-01T00:30:00Z"}
        assert "foreman-handoff" in refused.error.suggestion
    assert lease(run)["session"] == "thread-a"
    assert run.state()["dials"]["lane.queueMax"] == 10  # The refused dial-set wrote nothing.


async def test_a_foreman_command_without_a_session_is_refused_while_another_holds(make_run):
    run = make_run()
    await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-a")
    unnamed = await run.call("lane_wait", consumer="foreman", timeout_ms=1)
    assert unnamed.error.code == "FOREMAN_BUSY"
    # The owner sets a dial by hand, naming no session; other consumers are not the foreman's.
    assert (await run.call("dial_set", key="lane.queueMax", value=4)).success
    assert (await run.call("lane_wait", consumer="observer", timeout_ms=1)).success
    assert (await run.call("lane_status")).data["foreman"]["session"] == "thread-a"


async def test_without_a_lease_calls_that_name_no_session_work_as_before(make_run):
    run = make_run()
    assert (await run.call("dial_set", key="lane.queueMax", value=4)).success
    assert (await run.call("lane_wait", consumer="foreman", timeout_ms=1)).success
    assert lease(run) is None


async def test_the_holder_renews_its_lease_and_keeps_its_start(make_run):
    run = make_run()
    await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-a")
    run.change_world(now="2030-01-01T00:20:00Z")
    assert (await run.call("dial_set", key="lane.queueMax", value=4, session="thread-a")).success
    assert lease(run) == {"session": "thread-a", "since": START, "until": "2030-01-01T00:50:00Z"}


async def test_an_expired_lease_lets_the_next_session_in(make_run):
    run = make_run()
    await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-a")
    run.change_world(now="2030-01-01T00:31:00Z")
    taken = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    assert taken.success
    assert lease(run)["session"] == "thread-b" and lease(run)["since"] == "2030-01-01T00:31:00Z"


async def test_a_handoff_frees_the_lane_only_from_its_holder_or_once_it_ran_out(make_run):
    run = make_run()
    token = await take(run, "thread-a")
    other = await run.call("foreman_handoff", session="thread-b")
    assert other.error.code == "NOT_FOREMAN" and lease(run)["session"] == "thread-a"
    released = await run.call("foreman_handoff", session="thread-a", token=token)
    assert released.data["released"]["session"] == "thread-a" and lease(run) is None
    assert (await run.call("foreman_handoff", session="thread-a")).data == {"released": None}
    assert (
        await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    ).success

    run.change_world(now="2030-01-01T01:00:00Z")  # thread-b's lease has run out.
    assert (await run.call("foreman_handoff", session="thread-c")).data["released"]["session"] == (
        "thread-b"
    )


async def test_a_waiting_foreman_renews_its_lease_once_half_of_it_is_left(make_run):
    run = make_run()
    await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-a")
    factory = run.factory()
    run.change_world(now="2030-01-01T00:10:00Z")
    foreman.renew(factory, "thread-a")
    assert lease(run)["until"] == "2030-01-01T00:30:00Z"  # 20 minutes left: kept as is.
    run.change_world(now="2030-01-01T00:16:00Z")
    foreman.renew(run.factory(), "thread-a")
    assert lease(run)["until"] == "2030-01-01T00:46:00Z"
    foreman.renew(run.factory(), "thread-b")  # Not the holder: nothing.
    assert lease(run)["session"] == "thread-a"


async def test_only_a_wait_with_a_timeout_keeps_the_lease(make_run):
    """A wait left behind by a session that has ended must not hold the lane for ever."""
    run = make_run()
    factory = run.factory()
    assert foreman.waiting(factory, "foreman", "thread-a", None) is None
    assert lease(run)["session"] == "thread-a"  # Held, though not kept while waiting.
    assert foreman.waiting(factory, "foreman", "thread-a", 1000) is not None
    assert foreman.waiting(factory, "observer", "thread-a", 1000) is None


async def test_the_refusal_sends_the_session_to_the_owner(make_run):
    run = make_run()
    await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-a")
    refused = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    assert "tell the owner" in refused.error.suggestion


async def test_an_empty_session_is_refused(make_run):
    run = make_run()
    result = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session=" ")
    assert result.error.code == "VALIDATION_ERROR"


async def test_a_superseded_session_is_refused_even_with_no_lease_held(make_run):
    """lushly-dev/afd#1595: a scheduled foreman that woke after a usage-limit reset took an
    expired lease and acted on an outdated brief after a newer foreman had done the work."""
    run = make_run()
    await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-a")
    run.change_world(now="2030-01-01T00:31:00Z")  # thread-a's lease has run out.
    token = await take(run, "thread-b")
    assert (await run.call("foreman_handoff", session="thread-b", token=token)).success

    run.change_world(now="2030-01-02T03:30:00Z")  # thread-a wakes hours later.
    for command, arguments in [
        ("lane_wait", {"consumer": "foreman", "timeout_ms": 1}),
        ("dial_set", {"key": "lane.queueMax", "value": 4}),
        ("cell_register", {"issues": [101], "branch": "fix/a", "route": "sol/high"}),
        ("ejection_excuse", {"branch": "fix/a", "reason": "a flake"}),
    ]:
        refused = await run.call(command, **arguments, session="thread-a")
        assert refused.error.code == "FOREMAN_STALE", command
        assert refused.error.details == {"supersededBy": "thread-b", "at": "2030-01-01T00:31:00Z"}
        assert "Stop here and report" in refused.error.suggestion
    assert lease(run) is None  # It took nothing.
    assert run.state()["dials"]["lane.queueMax"] == 10


async def test_a_handoff_supersedes_the_session_that_handed_over(make_run):
    run = make_run()
    token = await take(run, "thread-a")
    assert (await run.call("foreman_handoff", session="thread-a", token=token)).success
    assert (
        await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    ).success
    run.change_world(now="2030-01-01T02:00:00Z")
    refused = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-a")
    assert refused.error.code == "FOREMAN_STALE"
    # The newer session itself is not superseded, and comes back after its lease ran out.
    assert (
        await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    ).success


async def test_an_interactive_foreman_hands_the_lane_back_to_the_webhook_thread(make_run):
    """lushly-dev/afd#4004: every webhook wake runs in one bound thread, so its session never
    changes; once an interactive foreman took the lane, every wake was refused FOREMAN_STALE."""
    run = make_run()
    hook, interactive = "thread-webhook", "thread-owner"
    hooked = await take(run, hook, timeout_ms=0)
    # The wake's turn ends.
    assert (await run.call("foreman_handoff", session=hook, token=hooked)).success
    token = await take(run, interactive)
    stale = await run.call("lane_wait", consumer="foreman", timeout_ms=0, session=hook)
    assert stale.error.code == "FOREMAN_STALE"

    handed = await run.call("foreman_handoff", session=interactive, to=hook, token=token)
    assert handed.data["released"]["session"] == interactive
    assert handed.data["restored"] == hook
    woken = await run.call("lane_wait", consumer="foreman", timeout_ms=0, session=hook)
    assert woken.success  # The next wake is accepted, with no task rebound.
    assert lease(run)["session"] == hook
    # The session that handed over is the one superseded now.
    assert run.state()["lane"]["supersededForemen"][interactive]["by"] == hook
    refused = await run.call("dial_set", key="lane.queueMax", value=4, session=interactive)
    assert refused.error.code == "FOREMAN_STALE"


async def test_a_handoff_to_a_session_needs_the_holder_and_names_another(make_run):
    run = make_run()
    token = await take(run, "thread-a")
    await run.call("foreman_handoff", session="thread-a", token=token)
    token = await take(run, "thread-b")
    other = await run.call("foreman_handoff", session="thread-c", to="thread-a")
    assert other.error.code == "NOT_FOREMAN"
    assert "thread-a" in run.state()["lane"]["supersededForemen"]  # Still superseded.
    # The holder's own session is not enough to lift a supersession while its lease is live.
    named = await run.call("foreman_handoff", session="thread-b", to="thread-a")
    assert named.error.code == "NOT_FOREMAN"
    assert "thread-a" in run.state()["lane"]["supersededForemen"]
    for to in ("thread-b", " "):
        bad = await run.call("foreman_handoff", session="thread-b", to=to, token=token)
        assert bad.error.code == "VALIDATION_ERROR", to
    # Once released, the last holder may still give the lane back.
    assert (await run.call("foreman_handoff", session="thread-b", token=token)).success
    again = await run.call("foreman_handoff", session="thread-b", to="thread-a")
    assert again.data == {"released": None, "restored": "thread-a"}
    never = await run.call("foreman_handoff", session="thread-b", to="thread-z")
    assert never.data == {"released": None, "restored": None}


async def test_no_session_but_the_last_holder_lifts_a_supersession(make_run):
    """Review of #4004: a lease that ran out or was released lets anyone free the lane, but
    never lets an unrelated session un-supersede another."""
    run = make_run()
    token = await take(run, "thread-a")
    await run.call("foreman_handoff", session="thread-a", token=token)
    await take(run, "thread-b")
    run.change_world(now="2030-01-01T01:00:00Z")  # thread-b's lease has run out.
    expired = await run.call("foreman_handoff", session="thread-c", to="thread-a")
    assert expired.error.code == "NOT_FOREMAN" and expired.error.suggestion
    assert lease(run)["session"] == "thread-b"  # Nothing was released either.
    assert (await run.call("foreman_handoff", session="thread-b")).success
    released = await run.call("foreman_handoff", session="thread-c", to="thread-a")
    assert released.error.code == "NOT_FOREMAN"
    assert "thread-a" in run.state()["lane"]["supersededForemen"]
    # The last holder still may, after its lease ran out and was released.
    restored = await run.call("foreman_handoff", session="thread-b", to="thread-a")
    assert restored.data["restored"] == "thread-a"


def test_the_longest_superseded_sessions_are_forgotten_first(monkeypatch):
    monkeypatch.setattr(foreman, "SUPERSEDED_KEPT", 2)
    lane: dict = {}
    # Keys sort in the opposite order to time, as the state file writes them.
    for previous, session, at in [("z", "y", "1"), ("y", "b", "2"), ("b", "a", "3")]:
        foreman._supersede(lane, previous, session, at)
    assert set(lane["supersededForemen"]) == {"y", "b"}


async def test_a_wait_left_open_by_a_superseded_session_leaves_the_event_to_its_successor(
    make_run,
):
    """lushly-dev/afd#1633: A waits, hands over to B, and an event arrives while A's wait is still
    open: the session is checked again where events are marked delivered, so B gets it."""
    run = make_run()
    token = await take(run, "thread-a")
    waiting_a = asyncio.create_task(
        run.call("lane_wait", consumer="foreman", timeout_ms=5000, session="thread-a")
    )
    await asyncio.sleep(0.3)  # A's wait is polling.
    assert (await run.call("foreman_handoff", session="thread-a", token=token)).success
    took = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    assert took.data == {"events": [], "timedOut": True, "foremanToken": took.data["foremanToken"]}
    with run.store.update("an event arrives") as state:
        events.emit(state, START, "queue-room", detail="A seat is free")

    refused = await waiting_a
    assert refused.error.code == "FOREMAN_STALE"
    [event] = run.state()["events"]
    assert event["deliveredTo"] == []
    got = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    assert [e["id"] for e in got.data["events"]] == [event["id"]]


def queued_cell(run, branch: str = "fix/a") -> None:
    run.change_world(branchCommits={branch: [HEAD]})
    with run.store.update("a cell") as state:
        state["cells"].append({"branch": branch, "issues": [101], "state": "working"})


def guarded_args(command: str) -> dict:
    """gate-allow names the head it covers; lane-drop takes none."""
    arguments = {"branch": "fix/a", "reason": "why"}
    return {**arguments, "head": HEAD} if command == "gate_allow" else arguments


async def test_gate_allow_and_lane_drop_are_guarded_as_ejection_excuse_is(make_run):
    run = make_run()
    queued_cell(run)
    token = await take(run, "thread-a")
    for command, code in (("gate_allow", "FOREMAN_REQUIRED"), ("lane_drop", "FOREMAN_BUSY")):
        busy = await run.call(command, **guarded_args(command), session="thread-b")
        assert busy.error.code == code, command
    assert (await run.call("foreman_handoff", session="thread-a", token=token)).success
    await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    for command in ("gate_allow", "lane_drop"):
        stale = await run.call(command, **guarded_args(command), session="thread-a")
        assert stale.error.code == "FOREMAN_STALE", command
    assert "gateAllowed" not in run.state()["cells"][0]
    # The holder may; lane-drop also takes the owner's call, which names no session.
    allowed = await run.call(
        "gate_allow", branch="fix/a", reason="why", session="thread-b", head=HEAD
    )
    assert allowed.success
    assert (await run.call("lane_drop", branch="fix/a", reason="owner's call")).success


async def test_a_mutation_whose_session_lost_the_lane_meanwhile_does_nothing(make_run):
    """The session is checked inside the mutation's own transaction, not only before it."""
    run = make_run()
    queued_cell(run)
    factory = run.factory()
    token = await take(run, "thread-a")
    guard = foreman.acting(factory, "thread-a", "gate-allow")  # A holds the lane here.
    assert (await run.call("foreman_handoff", session="thread-a", token=token)).success
    await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    with pytest.raises(Refusal) as refused:
        cells.gate_allow(factory, "fix/a", "why", guard, HEAD)
    assert refused.value.code == "FOREMAN_STALE"
    assert "gateAllowed" not in run.state()["cells"][0]
    with pytest.raises(Refusal) as busy:
        status.dial_set(factory, "lane.queueMax", 4, "thread-c")
    assert busy.value.code == "FOREMAN_BUSY"
    with run.store.update("test") as state, pytest.raises(Refusal) as unnamed:
        foreman.check(state, None, "dial-set", factory.world.clock.now())
    assert unnamed.value.code == "FOREMAN_BUSY"


async def test_a_wait_whose_lease_was_handed_over_takes_nothing_before_a_successor_comes(
    make_run,
):
    """The check inside the delivery never takes the lane: a handed-over wait is refused."""
    run = make_run()
    token = await take(run, "thread-a")
    waiting_a = asyncio.create_task(
        run.call("lane_wait", consumer="foreman", timeout_ms=5000, session="thread-a")
    )
    await asyncio.sleep(0.3)
    assert (await run.call("foreman_handoff", session="thread-a", token=token)).success
    with run.store.update("an event arrives") as state:
        events.emit(state, START, "queue-room", detail="A seat is free")
    refused = await waiting_a
    assert refused.error.code == "FOREMAN_LOST" and refused.error.suggestion
    assert run.state()["events"][0]["deliveredTo"] == [] and lease(run) is None


@pytest.mark.parametrize(
    ("command", "arguments"),
    [
        ("cell_register", {"issues": [101], "branch": "fix/b", "route": "sol/high"}),
        ("dial_set", {"key": "lane.queueMax", "value": 4}),
        ("ejection_excuse", {"branch": "fix/a", "reason": "a flake"}),
        ("gate_allow", {"branch": "fix/a", "reason": "why", "head": HEAD}),
        ("lane_drop", {"branch": "fix/a", "reason": "why"}),
        ("lane_wait", {"consumer": "foreman", "timeout_ms": 1}),
    ],
)
async def test_each_foreman_command_checks_the_session_inside_its_own_change(
    make_run, monkeypatch, command, arguments
):
    """With the check before it skipped (as if the lane changed hands in between), the one
    inside the change still refuses and writes nothing."""
    run = make_run()
    queued_cell(run)
    token = await take(run, "thread-a")
    assert (await run.call("foreman_handoff", session="thread-a", token=token)).success
    await take(run, "thread-b")
    with run.store.update("an event") as state:
        events.emit(state, START, "queue-room", detail="A seat is free")
    monkeypatch.setattr(foreman, "hold", lambda *args, **kwargs: None)
    monkeypatch.setattr(foreman, "require", lambda *args, **kwargs: None)
    before = run.state()
    refused = await run.call(command, **arguments, session="thread-a")
    assert refused.error.code == "FOREMAN_STALE", command
    assert run.state() == before


# Only the holder hands a live lease over (lushly-dev/afd#2609).


async def test_a_caller_that_learned_the_holders_session_cannot_hand_its_lease_over(make_run):
    """FOREMAN_BUSY and NOT_FOREMAN name the holder; its session alone hands nothing over."""
    run = make_run()
    token = await take(run, "thread-a")
    busy = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    learned = busy.error.details["holder"]
    assert learned == "thread-a"
    before = run.state()
    for arguments in (
        {"session": learned},
        {"session": learned, "token": "a-guess"},
        {"session": learned, "to": "thread-b"},
        {"session": "thread-b", "token": token},  # Its token, under another session.
    ):
        refused = await run.call("foreman_handoff", **arguments)
        assert refused.error.code == "NOT_FOREMAN", arguments
        assert refused.error.recovery.kind == "stop" and refused.error.suggestion
        assert refused.error.details == {"holder": "thread-a", "until": "2030-01-01T00:30:00Z"}
        assert token not in refused.error.model_dump_json()
        assert run.state() == before, arguments  # Nothing changed, the lease included.
    taken = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-b")
    assert taken.error.code == "FOREMAN_BUSY"  # The refused caller still cannot take the lane.

    released = await run.call("foreman_handoff", session="thread-a", token=token)
    assert released.data == {
        "released": {"session": "thread-a", "since": START, "until": "2030-01-01T00:30:00Z"}
    }
    assert lease(run) is None and foreman.PROOF not in run.state()["lane"]


async def test_only_the_call_that_takes_a_lease_is_handed_its_token(make_run):
    run = make_run()
    first = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-a")
    token = first.data["foremanToken"]
    renewed = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-a")
    assert renewed.success and "foremanToken" not in renewed.data  # Renewing hands back none.
    dial = await run.call("dial_set", key="lane.queueMax", value=4, session="thread-a")
    assert dial.success and "foremanToken" not in dial.data
    # The lane keeps its digest, apart from the lease, and never the token itself.
    lane = run.state()["lane"]
    assert lane[foreman.PROOF] == {"session": "thread-a", "digest": foreman._digest(token)}
    assert token not in json.dumps(run.state()) and token not in run.store.log_path.read_text()
    status = (await run.call("lane_status")).data
    assert status["foreman"] == lease(run) and token not in json.dumps(status)
    assert foreman._digest(token) not in json.dumps(status)


async def test_each_command_that_takes_the_lane_hands_back_its_token(make_run):
    run = make_run()
    queued_cell(run)
    dial = await run.call("dial_set", key="lane.queueMax", value=4, session="thread-a")
    assert dial.success and dial.data["foremanToken"]
    run.change_world(now="2030-01-01T00:31:00Z")  # thread-a's lease has run out.
    dropped = await run.call("lane_drop", branch="fix/a", reason="why", session="thread-b")
    assert dropped.success and dropped.data["foremanToken"] != dial.data["foremanToken"]
    held = await run.call("foreman_handoff", session="thread-b", token=dropped.data["foremanToken"])
    assert held.success


async def test_a_stale_token_or_a_missing_one_hands_nothing_over(make_run):
    run = make_run()
    old = await take(run, "thread-a")
    run.change_world(now="2030-01-01T00:31:00Z")  # Lapsed: thread-a takes a new lease.
    new = await take(run, "thread-a")
    assert new != old
    before = run.state()
    for token in (old, None):
        refused = await run.call("foreman_handoff", session="thread-a", token=token)
        assert refused.error.code == "NOT_FOREMAN"
        assert run.state() == before
    empty = await run.call("foreman_handoff", session="thread-a", token=" ")
    assert empty.error.code == "VALIDATION_ERROR" and run.state() == before
    # A superseded session's token never reaches its successor's lease.
    assert (await run.call("foreman_handoff", session="thread-a", token=new)).success
    await take(run, "thread-b")
    for session in ("thread-a", "thread-b"):
        refused = await run.call("foreman_handoff", session=session, token=new)
        assert refused.error.code == "NOT_FOREMAN" and lease(run)["session"] == "thread-b"


async def test_a_lapsed_lease_still_frees_for_anyone_without_a_token(make_run):
    """Expiry and recovery are as before: a lapsed lease needs no token."""
    run = make_run()
    await take(run, "thread-a")
    run.change_world(now="2030-01-01T00:30:00Z")  # Exactly its end: no longer live.
    released = await run.call("foreman_handoff", session="thread-z")
    assert released.data["released"]["session"] == "thread-a"
    assert lease(run) is None and foreman.PROOF not in run.state()["lane"]
    assert run.state()["lane"]["lastForeman"] == "thread-a"


async def test_a_lease_taken_before_tokens_is_handed_over_only_once_it_lapses(make_run):
    """A lease the previous code took has no digest: no token proves it, so it runs out."""
    run = make_run()
    with run.store.update("an old lease") as state:
        state["lane"]["foreman"] = {
            "session": "thread-a",
            "since": START,
            "until": "2030-01-01T00:30:00Z",
        }
    assert (await run.call("foreman_handoff", session="thread-a")).error.code == "NOT_FOREMAN"
    refused = await run.call("foreman_handoff", session="thread-a", token="anything")
    assert refused.error.code == "NOT_FOREMAN" and lease(run)["session"] == "thread-a"
    run.change_world(now="2030-01-01T00:31:00Z")
    assert (await run.call("foreman_handoff", session="thread-a")).success


async def test_the_owner_frees_a_live_lease_only_with_a_persons_confirmation(make_run, monkeypatch):
    """The owner's way without the token: owner, and a person confirms through MCP. The command
    line confirms nothing, since every foreman calls it too."""
    policy = lane_commands.LANE_POLICIES["foreman_handoff"]
    assert policy.require_human and policy.confirm({"session": "thread-a", "owner": True})
    assert not policy.confirm({"session": "thread-a"})  # A lapsed lease asks no one.
    assert not policy.confirm({"session": "thread-a", "token": "t", "owner": False})
    run = make_run()
    await take(run, "thread-a")
    before = run.state()
    unconfirmed = await run.call("foreman_handoff", session="thread-a", owner=True)
    assert unconfirmed.error.code == "CONFIRMATION_REQUIRED"
    assert unconfirmed.error.recovery.kind == "external" and run.state() == before
    monkeypatch.setattr(foreman, "is_human_confirmed", lambda: True)
    for arguments in (
        {"session": "thread-a"},  # Confirmed, but not asked as the owner.
        {"session": "thread-a", "token": "a-guess", "owner": True},  # Never past a wrong token.
        {"session": "thread-b", "owner": True},  # The owner names the holder.
    ):
        refused = await run.call("foreman_handoff", **arguments)
        assert refused.error.code == "NOT_FOREMAN", arguments
        assert run.state() == before, arguments
    confirmed = await run.call("foreman_handoff", session="thread-a", owner=True)
    assert confirmed.data["released"]["session"] == "thread-a" and lease(run) is None
    kinds = [record["kind"] for record in run.store.read_log()]
    confirmed_at = kinds.index("foreman-handoff-confirmed")
    assert kinds[confirmed_at + 1] == "foreman-handoff"


def test_every_call_that_carries_the_lease_token_is_kept_from_the_journal():
    """AFD's journal never records a secret command's call without redaction."""
    policies = {**commands_module.POLICIES, **lane_commands.LANE_POLICIES}
    for name in (
        "cell_register",
        "dial_set",
        "lane_wait",
        "lane_drop",
        "lane_prioritize",
        "lane_revert",
        "cell_park",
        "foreman_handoff",
    ):
        assert policies[name].secret, name


async def test_racing_hand_overs_release_a_lease_once_and_only_for_its_holder(make_run):
    """The token is checked inside the one transaction that releases the lease."""
    run = make_run()
    for round_ in range(3):
        session = f"thread-{round_}"
        run.change_world(now=f"2030-01-0{round_ + 1}T00:00:00Z")
        token = await take(run, session)
        intruder, holder, again, taker = await asyncio.gather(
            run.call("foreman_handoff", session=session),
            run.call("foreman_handoff", session=session, token=token),
            run.call("foreman_handoff", session=session, token=token),
            run.call("lane_wait", consumer="foreman", timeout_ms=1, session=f"other-{round_}"),
        )
        # Refused while the lease is live, or nothing to release once the holder has.
        assert (
            intruder.data == {"released": None}
            if intruder.success
            else (intruder.error.code == "NOT_FOREMAN")
        )
        released = [r for r in (intruder, holder, again) if r.success and r.data["released"]]
        assert len(released) == 1 and released[0] is not intruder
        held = lease(run)
        if taker.success:  # It took the lane only once the holder had released it.
            assert held["session"] == f"other-{round_}"
            assert run.state()["lane"]["supersededForemen"][session]["by"] == f"other-{round_}"
        else:
            assert taker.error.code == "FOREMAN_BUSY" and held is None


async def test_waiting_foreman_retries_transient_windows_state_read_during_handover(
    make_run, monkeypatch
):
    """lushly-dev/afd#5525: a transient Windows PermissionError while reading state.json during
    concurrent foreman handovers must not surface STATE_UNAVAILABLE to the waiting foreman,
    while persistent access denial still surfaces STATE_UNAVAILABLE."""
    from botcore_factory import lock as lock_mod

    run = make_run()
    session = "thread-0"
    run.change_world(now="2030-01-01T00:00:00Z")
    token = await take(run, session)

    real_read_text = Path.read_text
    real_hold = foreman.hold
    taker_tid: int | None = None
    transient_hits = 0

    def track_hold(factory, sess, command, owner_may=False):
        nonlocal taker_tid
        if sess == "other-0":
            taker_tid = threading.get_ident()
        return real_hold(factory, sess, command, owner_may)

    def flaky_read_text(self: Path, *args, **kwargs):
        nonlocal transient_hits
        if (
            self == run.store.state_path
            and threading.get_ident() == taker_tid
            and transient_hits < 2
        ):
            transient_hits += 1
            raise PermissionError(13, "Permission denied", str(self))
        return real_read_text(self, *args, **kwargs)

    monkeypatch.setattr(lock_mod, "_WINDOWS", True)
    monkeypatch.setattr(foreman, "hold", track_hold)
    monkeypatch.setattr(Path, "read_text", flaky_read_text)

    intruder, holder, again, taker = await asyncio.gather(
        run.call("foreman_handoff", session=session),
        run.call("foreman_handoff", session=session, token=token),
        run.call("foreman_handoff", session=session, token=token),
        run.call("lane_wait", consumer="foreman", timeout_ms=1, session="other-0"),
    )
    assert transient_hits == 2
    assert (
        intruder.data == {"released": None}
        if intruder.success
        else (intruder.error.code == "NOT_FOREMAN")
    )
    released = [r for r in (intruder, holder, again) if r.success and r.data["released"]]
    assert len(released) == 1 and released[0] is not intruder
    held = lease(run)
    if taker.success:
        assert held["session"] == "other-0"
        assert run.state()["lane"]["supersededForemen"][session]["by"] == "other-0"
        # Cleanly release the successor lease to confirm no leaked lease remains.
        done = await run.call(
            "foreman_handoff", session="other-0", token=taker.data["foremanToken"]
        )
        assert done.success and lease(run) is None
    else:
        assert taker.error.code == "FOREMAN_BUSY" and held is None

    # Persistent access denial (not a transient replace) still reports STATE_UNAVAILABLE.
    def permanent_denied(self: Path, *args, **kwargs):
        if self == run.store.state_path:
            raise PermissionError(13, "Permission denied", str(self))
        return real_read_text(self, *args, **kwargs)

    monkeypatch.setattr(lock_mod.time, "sleep", lambda _s: None)
    monkeypatch.setattr(Path, "read_text", permanent_denied)
    unavailable = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="other-1")
    assert not unavailable.success and unavailable.error.code == "STATE_UNAVAILABLE"
