"""The small-worlds explorer over the real factory, and a planted wrong recovery it catches.

``small_worlds`` explores four scenario fixtures to depth 2 and judges every refusal it meets
whose recovery a program can follow: the recovery must be enabled and must lead back to where
the refused call can still succeed (verified recovery, step 4).
"""

from __future__ import annotations

import asyncio
import itertools
import json
from dataclasses import dataclass

import pytest
from afd import Recovery
from conftest import fixture
from small_worlds import (
    EXCLUDED_COMMANDS,
    SESSIONS,
    Action,
    Domain,
    Explorer,
    Finding,
    Outcome,
    Report,
    Transition,
    explore_worlds,
    fingerprint,
)

from botcore_factory import runtime

#: The fixtures explored. Between them they reach every code a followable recovery is given for
#: but two that need a second writer racing the call: STATE_LOCKED (retry) and FOREMAN_LOST
#: (a lease lost between its two checks). running and at-ceiling add only external refusals
#: (DIRTY_WORKTREE, REVIEW_MISSING, PLAN_ABOVE_CEILING) and half again as many calls.
# One worker runs this file (#5954): its tests read one shared run, which each worker would repeat.
pytestmark = pytest.mark.xdist_group("small-worlds")

WORLDS = ("fresh", "backlog", "ejected", "host-offline")
DEPTH = 2

#: Violations found and not fixed, as (refused command, code, the recovery's command). The test
#: fails when one is no longer found, so a fixed one leaves this list. The first run found one:
#: lane-report on a lane that never ran sent the caller to lane-start, which refuses on a machine
#: that does not host the lane; it now sends it to lane-status.
KNOWN: set[tuple[str, str, str]] = set()

#: Every (command, code) the run judges ok, and those it judges but never ok: a narrowed domain,
#: a broken world or a wrong recovery that only ends out of reach changes one of them.
OK = {
    ("cell-attach", "NOT_FOUND"),
    ("cell-attach", "VALIDATION_ERROR"),
    ("cell-register", "ALREADY_CLAIMED"),
    ("cell-register", "ALREADY_EXISTS"),
    ("cell-register", "CELLS_FULL"),
    ("cell-register", "NOT_DISPATCHABLE"),
    ("cell-register", "TOO_MANY_ISSUES"),
    ("cell-register", "VALIDATION_ERROR"),
    ("dial-get", "NOT_FOUND"),
    ("dial-set", "DIAL_OUT_OF_RANGE"),
    ("dial-set", "NOT_FOUND"),
    ("ejection-excuse", "NOT_FOUND"),
    ("ejection-excuse", "VALIDATION_ERROR"),
    ("event-resolve", "NOT_FOUND"),
    ("event-resolve", "VALIDATION_ERROR"),
    ("foreman-handoff", "VALIDATION_ERROR"),
    ("gate-allow", "NOT_FOUND"),
    ("gate-allow", "VALIDATION_ERROR"),
    ("issue-check", "VALIDATION_ERROR"),
    ("lane-drop", "NOT_FOUND"),
    ("lane-drop", "VALIDATION_ERROR"),
    ("lane-prioritize", "ALREADY_AT_FRONT"),
    ("lane-prioritize", "NOT_FOUND"),
    ("lane-prioritize", "VALIDATION_ERROR"),
    ("lane-enqueue", "BODY_FILE_OUTSIDE"),
    ("lane-enqueue", "NOT_FOUND"),
    ("lane-host-set", "LANE_BUSY"),
    ("lane-host-set", "NOT_FOUND"),
    ("lane-host-set", "VALIDATION_ERROR"),
    ("lane-report", "NOT_FOUND"),
    ("lane-start", "HOST_NOT_SET"),
    ("lane-start", "LANE_LOCKED"),
    ("lane-status", "VALIDATION_ERROR"),
    ("lane-wait", "VALIDATION_ERROR"),
}
#: Nothing in these worlds is held for gate-change or measure-change, so measure-approve never
#: succeeds and its refusals are always out of reach.
JUDGED_ONLY = {("measure-approve", "NOT_FOUND"), ("measure-approve", "VALIDATION_ERROR")}
#: Every (command, refused code, code the followed call got instead) of a ``fix-input`` or
#: ``retry`` judged ok though its call was refused again: the intended call is proved reachable
#: from where it lands. The pilot found the first nine (#2518); ``lane-prioritize`` came later
#: (#4330). A new one is a decision to review, not a number to raise.
CHANGED_REFUSALS = {
    ("cell-register", "ALREADY_EXISTS", "ALREADY_CLAIMED"),
    ("cell-register", "ALREADY_EXISTS", "CELLS_FULL"),
    ("cell-register", "TOO_MANY_ISSUES", "ALREADY_EXISTS"),
    ("cell-register", "TOO_MANY_ISSUES", "CELLS_FULL"),
    ("cell-register", "VALIDATION_ERROR", "ALREADY_EXISTS"),
    ("cell-register", "VALIDATION_ERROR", "CELLS_FULL"),
    ("foreman-handoff", "VALIDATION_ERROR", "NOT_FOREMAN"),
    ("lane-enqueue", "NOT_FOUND", "GATE_EDIT_IN_REPAIR"),
    ("lane-wait", "VALIDATION_ERROR", "FOREMAN_BUSY"),
    ("lane-prioritize", "VALIDATION_ERROR", "ALREADY_AT_FRONT"),
}
#: The run makes about 17,600 calls; a domain that grows by much fails here, not only slows CI.
CALL_BUDGET = 19_000


def ok_pairs(report: Report) -> set[tuple[str, str]]:
    return {(f.action.command, f.code) for f in report.verdicts("ok")}


def signature(finding: Finding) -> tuple[str, str, str]:
    recovery = json.loads(finding.recovery) if finding.recovery else {}
    return finding.action.command, finding.code, recovery.get("command", recovery.get("kind", ""))


async def explore(tmp_path, example_repo, names=WORLDS, depth=DEPTH) -> Report:
    worlds = {name: fixture(name) for name in names}
    return await explore_worlds(worlds, tmp_path, example_repo, depth=depth)


@pytest.fixture(scope="module")
def report(tmp_path_factory, example_repo) -> Report:
    """One exploration of the worlds, which the tests below read."""
    return asyncio.run(explore(tmp_path_factory.mktemp("small-worlds"), example_repo))


def test_every_followable_recovery_is_enabled_and_leads_back(report):
    print(report.summary())  # noqa: T201 - the numbers, with -s
    found = {signature(v) for v in report.violations}
    assert found - KNOWN == set(), "\n".join(
        str(v) for v in report.violations if signature(v) not in KNOWN
    )
    assert KNOWN - found == set(), f"No longer found, so take them out of KNOWN: {KNOWN - found}"


def test_the_worlds_judge_the_same_refusals_ok_within_the_budget(report):
    judged = {(f.action.command, f.code) for f in report.findings}
    assert ok_pairs(report) == OK, (sorted(OK - ok_pairs(report)), sorted(ok_pairs(report) - OK))
    assert judged - OK == JUDGED_ONLY, sorted(judged - OK)
    assert report.calls < CALL_BUDGET, report.calls


def test_only_the_holder_with_its_token_hands_a_live_lease_over(report):
    """#2609 over every transition the worlds made: a live lease changes hands only by its
    holder's own foreman-handoff with its token; one with the holder's session alone, or
    another's, is refused and changes nothing, and the lane never keeps the token itself."""
    assert report.lease_breaks == []
    assert report.handed_over > 0 and report.handover_refused > 0


def test_a_changed_refusal_passes_only_where_the_intended_call_is_proved_reachable(report):
    changed = [f for f in report.verdicts("ok") if f.then is not None]
    found = {(f.action.command, f.code, f.then) for f in changed}
    assert found == CHANGED_REFUSALS, (
        sorted(CHANGED_REFUSALS - found),
        sorted(found - CHANGED_REFUSALS),
    )
    assert {f.basis for f in changed} == {"reachable"}


def test_the_start_over_and_blocking_calls_are_never_made(report):
    commands = {action.command for action in report.called}
    assert not commands & set(EXCLUDED_COMMANDS)
    for action in report.called:
        arguments = action.arguments
        if action.command == "lane-host-set" and arguments.get("recover"):
            assert arguments.get("drain") is True, action  # Refused before it rebuilds.
        if action.command == "lane-wait":
            assert arguments.get("timeout_ms") in (0, -1), action


def test_the_fingerprint_leaves_out_what_only_grows():
    def files(log: bytes = b"", **state) -> dict[str, bytes]:
        lane = {"running": True, "pid": state.pop("pid", 1), "runId": state.pop("run", "run-1")}
        body = {"lane": lane, "cells": [], "events": [], "runs": [{"id": "run-1"}], **state}
        return {
            "world.json": json.dumps({"issues": [], "now": "2030-01-01T00:00:00Z"}).encode(),
            "state/repo/state.json": json.dumps(body).encode(),
            "state/repo/log.jsonl": log,
        }

    same = fingerprint(files())
    closed = fingerprint(files(events=[{"id": "ev-1", "open": False, "detail": "a"}]))
    assert fingerprint(files(log=b'{"kind": "dial-set"}\n')) == same
    assert fingerprint(files(pid=2, eventSeq=9, runSeq=4)) == same
    assert fingerprint(files(cells=[{"branch": "b", "at": "x"}])) == fingerprint(
        files(cells=[{"branch": "b", "at": "y"}])
    )
    # A closed event keeps only its id; runs keep theirs: lane-report and event-resolve read them.
    assert fingerprint(files(events=[{"id": "ev-1", "open": False, "detail": "b"}])) == closed
    assert closed != same
    assert fingerprint(files(runs=[{"id": "run-1"}, {"id": "run-2"}])) != same
    assert fingerprint(files(run="run-2")) != same
    assert fingerprint(files(events=[{"id": "ev-1", "open": True}])) not in (same, closed)
    assert fingerprint(files(cells=[{"branch": "b", "state": "working"}])) != fingerprint(
        files(cells=[{"branch": "b", "state": "queued"}])
    )


def one_ejection() -> dict:
    """The ejected fixture with one cell that has an ejection to excuse, fix/loosened-check, and
    the foreman's session (``s-a``) holding the lane, as ejection-excuse needs."""
    data = fixture("ejected")
    data["lane"]["foreman"] = {
        "session": SESSIONS[0],
        "since": "2030-01-01T00:00:00Z",
        "until": "2031-01-01T00:00:00Z",
    }
    for cell in data["cells"]:
        if cell["branch"] == "fix/parser-empty-input":
            cell.pop("lastEjection")
            cell["ejections"] = 0
    return data


@dataclass(frozen=True)
class Plant:
    """A wrong recovery planted on one refusal (its code and the start of its suggestion), and
    what the explorer must then report: ``violation`` (its signature) whose reason starts with
    ``why``, or, with ``why`` None, that the refused (command, code) is no longer judged ok,
    which the pinned ``OK`` set then catches in the real run."""

    world: str
    code: str
    suggestion: str
    recovery: Recovery
    violation: tuple[str, str, str]
    why: str | None


PLANTS = {
    # Not enabled: lane-status succeeds, and the repeated lane-start comes back LANE_LOCKED.
    "same-refusal": Plant(
        "backlog",
        "LANE_LOCKED",
        "Stop it with lane-stop first; lane-status",
        runtime.call("lane-status", then_retry=True),
        ("lane-start", "LANE_LOCKED", "lane-status"),
        "lane-start {} came back with the same LANE_LOCKED",
    ),
    # Not enabled: the call it names refuses (the class of lane-report's first recovery).
    "disabled-call": Plant(
        "fresh",
        "NOT_FOUND",
        "There is a report once the lane has run",
        runtime.call("lane-start"),
        ("lane-report", "NOT_FOUND", "lane-start"),
        "its call lane-start {} refused HOST_NOT_SET",
    ),
    # Not enabled: the call succeeds but the repeated lane-start refuses, with another code.
    "retry-refused": Plant(
        "fresh",
        "HOST_NOT_SET",
        "lane-host-list shows",
        runtime.call("lane-host-set", input={"id": "mini"}, then_retry=True),
        ("lane-start", "HOST_NOT_SET", "lane-host-set"),
        "the repeated lane-start {} refused NOT_LANE_HOST",
    ),
    # Leads away: the call succeeds, and lane-start, which one more call would have let
    # succeed, now cannot.
    "leads-away-one-step": Plant(
        "fresh",
        "HOST_NOT_SET",
        "lane-host-list shows",
        runtime.call("lane-host-set", input={"id": "mini"}),
        ("lane-start", "HOST_NOT_SET", "lane-host-set"),
        "after lane-host-set",
    ),
    # Leads away: dropping the only cell with an ejection to excuse succeeds, and afterwards
    # no ejection-excuse can, though one could before.
    "leads-away": Plant(
        "one-ejection",
        "VALIDATION_ERROR",
        "Say why the ejection was not",
        runtime.call("lane-drop", input={"branch": "fix/loosened-check", "reason": "planted"}),
        ("ejection-excuse", "VALIDATION_ERROR", "lane-drop"),
        "after lane-drop",
    ),
    # Malformed: a needs field lane-wait does not take.
    "misspelled-needs": Plant(
        "fresh",
        "VALIDATION_ERROR",
        "Pass a timeout in milliseconds",
        runtime.fix_input("timeoutMs"),
        ("lane-wait", "VALIDATION_ERROR", "fix-input"),
        "lane-wait takes no timeoutMs",
    ),
    # Malformed: rule 3, a field both known (input) and left to the caller (needs).
    "input-and-needs": Plant(
        "fresh",
        "DIAL_OUT_OF_RANGE",
        "Pass a value in range",
        Recovery(kind="fix-input", input={"value": 2}, needs=["value"]),
        ("dial-set", "DIAL_OUT_OF_RANGE", "fix-input"),
        "names value in both input and needs",
    ),
    # A fix-input whose fixed call fails another way: out of reach on its own, so only the
    # pinned OK set notices that cell-attach's VALIDATION_ERROR is no longer judged ok.
    "fix-input-elsewhere": Plant(
        "backlog",
        "VALIDATION_ERROR",
        "Pass the thread delegate_task returned",
        Recovery(kind="fix-input", input={"thread": "thread-9", "branch": "fix/nowhere"}),
        ("cell-attach", "VALIDATION_ERROR", "fix-input"),
        None,
    ),
}

WORLD_DATA = {"one-ejection": one_ejection}


@pytest.fixture(scope="module")
def clean_depth_one(tmp_path_factory, example_repo):
    """Lazily explore each plant's unplanted depth-1 world once per distinct world name."""
    root = tmp_path_factory.mktemp("small-worlds-clean")
    reports: dict[str, Report] = {}

    async def get(world_name: str) -> Report:
        if world_name not in reports:
            world = {world_name: WORLD_DATA.get(world_name, lambda n=world_name: fixture(n))()}
            reports[world_name] = await explore_worlds(
                world, root / world_name, example_repo, depth=1
            )
        return reports[world_name]

    return get


@pytest.mark.parametrize("name", PLANTS)
async def test_a_planted_wrong_recovery_is_caught(
    tmp_path, example_repo, monkeypatch, clean_depth_one, name
):
    """Each plant is reported as the one violation in its world, which has none without it; or
    its refusal, judged ok without it, is not judged ok with it."""
    plant = PLANTS[name]
    world = {plant.world: WORLD_DATA.get(plant.world, lambda: fixture(plant.world))()}
    pair = plant.violation[:2]
    clean = await clean_depth_one(plant.world)
    assert not clean.violations, [str(v) for v in clean.violations]
    original = runtime.Refusal.__init__

    def planted(self, code, message, suggestion, *, recovery=None, **details):
        if code == plant.code and suggestion.startswith(plant.suggestion):
            recovery = plant.recovery
        original(self, code, message, suggestion, recovery=recovery, **details)

    monkeypatch.setattr(runtime.Refusal, "__init__", planted)
    wrong = await explore_worlds(world, tmp_path / "planted", example_repo, depth=1)
    if plant.why is None:
        assert pair in ok_pairs(clean) and pair not in ok_pairs(wrong)
        return
    assert [signature(v) for v in wrong.violations] == [plant.violation], [
        str(v) for v in wrong.violations
    ]
    assert wrong.violations[0].why.startswith(plant.why), wrong.violations[0].why


# The judge over graphs drawn by hand, for the mixes of ways the factory's worlds do not reach.


class Drawn(Explorer):
    """The real judge over a drawn graph. ``open`` is refused LOCKED in state ``start``, and its
    recovery offers one way for each key, in order. What a key does is its name up to a dash:

    - ``immediate``: opens at once.
    - ``recovers``: refused BUSY in ``beside``, from where ``unlock`` lets it open.
    - ``same``: refused LOCKED again.
    - ``lost``: refused BUSY in ``sealed``, which nothing leaves.
    - ``exits``: refused BUSY in ``beyond``, which was never explored.
    - ``never``: refused BUSY in ``beside``, and opens nowhere.

    All but ``never`` open after ``unlock`` from ``start``, so ``lost`` had something to lose.
    """

    LANDS = {"recovers": "beside", "lost": "sealed", "exits": "beyond", "never": "beside"}

    def __init__(self, keys):
        self.name, self.calls = "drawn", 0
        self.edges, self._met, self._live = {}, {}, {}
        unlock = Action.of("unlock")
        self.expanded = {
            state: [Transition(state, unlock, Outcome(True), "unlocked")]
            for state in ("start", "beside")
        }
        self.expanded["sealed"] = []
        self.domains = {"start": Domain([], {"open": {"key": list(keys)}})}

    def _parameters(self, command):
        return {"key"} if command == "open" else None

    async def step(self, state, action):
        assert action.command == "open", action
        kind = action.arguments["key"].split("-")[0]
        if kind == "immediate" or (state == "unlocked" and kind != "never"):
            return Transition(state, action, Outcome(True), "opened")
        if state != "start" or kind == "same":
            return Transition(state, action, Outcome(False, "LOCKED"), state)
        return Transition(state, action, Outcome(False, "BUSY"), self.LANDS[kind])


async def judge_drawn(keys, kind="fix-input") -> Finding:
    """The verdict on ``open``'s refusal. A ``retry`` repeats the one key it was refused with."""
    recovery = {"kind": kind, **({"needs": ["key"]} if kind == "fix-input" else {})}
    refused = Action.of("open", {"key": keys[0] if kind == "retry" else "wrong"})
    outcome = Outcome(False, "LOCKED", json.dumps(recovery))
    return await Drawn(keys).judge(Transition("start", refused, outcome, "start"))


#: What each way gives on its own: verdict, basis and the changed refusal's code.
ALONE = {
    "immediate": ("ok", "immediate", None),
    "recovers": ("ok", "reachable", "BUSY"),
    "same": ("violation", "not-enabled", None),
    "lost": ("violation", "lost", "BUSY"),
    "exits": ("out-of-reach", "left-explored", "BUSY"),
    "never": ("out-of-reach", "unreachable", "BUSY"),
}


@pytest.mark.parametrize("kind", ["fix-input", "retry"])
@pytest.mark.parametrize("key", ALONE)
async def test_one_way_is_judged_by_where_it_lands(key, kind):
    finding = await judge_drawn([key], kind)
    assert (finding.verdict, finding.basis, finding.then) == ALONE[key], finding.why


#: Ways offered together, and the verdict and basis every order of them must give.
MIXES = {
    ("immediate", "same", "lost", "exits"): ("ok", "immediate"),
    ("recovers", "same", "lost", "exits", "never"): ("ok", "reachable"),
    ("lost", "exits"): ("violation", "lost"),
    ("lost", "never"): ("violation", "lost"),
    ("lost", "same"): ("violation", "lost"),
    ("lost", "exits", "never", "same"): ("violation", "lost"),
    ("exits", "never", "same"): ("out-of-reach", "left-explored"),
    ("never", "same"): ("out-of-reach", "unreachable"),
    ("never", "never-2", "never-3"): ("out-of-reach", "unreachable"),
    ("same", "same-2", "same-3"): ("violation", "not-enabled"),
}


@pytest.mark.parametrize("keys", MIXES, ids="+".join)
async def test_the_order_of_the_ways_does_not_change_the_verdict(keys):
    for order in itertools.permutations(keys):
        finding = await judge_drawn(order)
        assert (finding.verdict, finding.basis) == MIXES[keys], (order, finding.why)


async def test_the_first_way_that_works_is_enough_and_ends_the_search():
    for order in (("immediate", "recovers"), ("recovers", "immediate")):
        finding = await judge_drawn(order)
        assert (finding.verdict, finding.basis, finding.then) == ALONE[order[0]]
        assert finding.follows == 1


async def test_the_summary_counts_what_the_bound_left_out_apart():
    findings = [await judge_drawn(keys) for keys in ([], *([key] for key in ALONE))]
    summary = Report(findings=findings).summary()
    assert "{'ok': 2, 'out-of-reach': 3, 'violation': 2}" in summary
    assert "ok: {'immediate': 1, 'reachable': 1}, 1 after a changed refusal" in summary
    assert "outside the bound: {'left-explored': 1, 'no-value': 1, 'unreachable': 1}" in summary
