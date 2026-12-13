"""One synthetic opening through script dispatch, native intake and both status views."""

from __future__ import annotations

import json
import shutil
import subprocess
from datetime import datetime

import pytest
from conftest import REPO_ROOT
from test_assignment_coverage import (
    FIRST,
    LATER,
    NOW,
    REPOSITORY,
    SECOND,
    Source,
    _assignment,
    _snapshot,
    _world,
)

from botcore_factory.factory_order import Opening, Route
from botcore_factory.intake import rank, read_backlog, read_coverage
from botcore_factory.status import compact_status, lane_status

MS = int(datetime.fromisoformat(NOW).timestamp() * 1000)
ROUTE = {"repo": REPOSITORY, "lane": "native", "run": "26"}


def candidate(number, outcome, **fields):
    return {
        **ROUTE,
        "issue": number,
        "outcome": outcome,
        "status": "eligible",
        "action": "review",
        "revision": "r1",
        "unblocks": 1,
        "readySince": MS - 100,
        **fields,
    }


def opening():
    return {
        "observedAt": MS,
        "validUntil": MS + 1000,
        "complete": True,
        "fillFailure": False,
        "candidates": [
            candidate(FIRST, "product"),
            candidate(SECOND, "restore"),
            candidate(LATER, "product"),
            candidate(42, "factory", repo="example/other", unblocks=3),
        ],
    }


JS = """
import {pathToFileURL} from 'node:url';
import {readFileSync} from 'node:fs';
const lib = await import(pathToFileURL(process.argv[2]).href);
const {issues, comparison} = JSON.parse(readFileSync(0, 'utf8'));
const author = {kind:'user',login:'test',id:1};
const trust = lib.parseTrustedAuthors(JSON.stringify({schemaVersion:1,issues:[author]}));
const result = lib.dispatchOrder(issues.map(i=>({...i,author,assigned:false})),
    lib.loadDefinitions(), new Set(), trust, null, comparison);
console.log(JSON.stringify({ready:result.dispatchable.map(i=>i.number),comparison:result.comparison}));
"""


def script(world, comparison):
    node = shutil.which("node")
    assert node
    result = subprocess.run(  # noqa: S603 - isolated fixture using the real dispatch function
        [
            node,
            "--input-type=module",
            "-e",
            JS,
            "fixture",
            str(REPO_ROOT / "scripts/issue-labels.mjs"),
        ],
        input=json.dumps({"issues": world["issues"], "comparison": comparison}),
        text=True,
        capture_output=True,
        check=True,
        timeout=30,
    )
    return json.loads(result.stdout)


def project(make_run, snapshot, *, head=None, source=None, world=None):
    world = world or _world()
    factory = make_run(**world).factory()
    source = source or Source(_snapshot(_assignment(state="released", endedGeneration=7)))
    backlog = read_backlog(factory)
    coverage = read_coverage(source, REPOSITORY, backlog.now)
    request = Opening(Route(**ROUTE), head, snapshot)
    result = script(
        world,
        {
            "route": ROUTE,
            "opening": snapshot,
            "now": MS,
            "covered": None if coverage.unknown else sorted(coverage.covering),
            "mandatoryHead": head,
        },
    )
    native = rank(backlog, coverage, opening=request)
    full = lane_status(factory, None, None, source, opening=request)
    compact = compact_status(factory, source, opening=request)
    assert result["ready"] == native.ready
    assert result["comparison"] == native.comparison == full["comparison"] == compact["comparison"]
    assert full["canStartCell"] == compact["canStartCell"]
    assert full.get("nextIssue") == compact.get("nextIssue")
    assert full.get("reason") == compact.get("reason")
    if full["canStartCell"]:
        assert native.comparison["state"] == "verified"
        assert full["nextIssue"] == native.ready[0] == native.comparison["localOrder"][0]
    return full


@pytest.mark.parametrize("impaired", [False, True])
def test_shared_order(make_run, impaired):
    snapshot = opening()
    snapshot["fillFailure"] = impaired
    view = project(make_run, snapshot)
    comparison = view["comparison"]
    assert [c["issue"] for c in comparison["order"]] == (
        [SECOND, 42, FIRST, LATER] if impaired else [42, SECOND, FIRST, LATER]
    )
    assert comparison["localOrder"] == [SECOND, FIRST, LATER]
    assert comparison["state"] == ("verified" if impaired else "held")
    assert not view["canStartCell"] and "nextIssue" not in view
    assert view["reason"] == (
        "Opening differs from native head; no skip" if impaired else "another route ranks first"
    )


def test_most_useful_then_oldest_then_stable(make_run):
    s = opening()
    s["candidates"][0].update(outcome="factory", unblocks=3, readySince=MS - 101)
    s["candidates"][2].update(outcome="factory", unblocks=3)
    # Oldest is last on input. The two later peers must keep their relative order.
    s["candidates"].append(s["candidates"].pop(0))
    view = project(make_run, s)
    assert view["canStartCell"] and view["nextIssue"] == FIRST
    assert [c["issue"] for c in view["comparison"]["order"]] == [FIRST, LATER, 42, SECOND]


def test_product_rotation_is_upstream_order_even_for_a_factory_sounding_title(make_run):
    s = opening()
    s["candidates"].reverse()
    for c in s["candidates"]:
        c["outcome"] = "product"
    s["candidates"][2].update(unblocks=100, readySince=1)
    world = _world()
    world["issues"][1]["title"] = "restore factory"
    view = project(make_run, s, world=world)
    assert view["comparison"]["order"] == s["candidates"]
    assert view["comparison"]["localOrder"] == [LATER, SECOND, FIRST]


@pytest.mark.parametrize("state", ["held", "incompatible", "behind-head"])
def test_excluded_repairs_do_not_monopolize_the_opening(make_run, state):
    s = opening()
    s["candidates"][1]["status"] = state
    s["candidates"][3]["status"] = state
    view = project(make_run, s)
    assert view["comparison"]["excluded"] == s["candidates"][1::2]
    assert view["nextIssue"] == FIRST


def test_mandatory_head_cannot_be_displaced(make_run):
    s = opening()
    s["fillFailure"] = True
    view = project(make_run, s, head=FIRST)
    assert not view["canStartCell"] and view["comparison"]["reason"] == "mandatory head differs"


def test_only_a_secondary_member_is_claimed_then_the_batch_releases(make_run):
    s = opening()
    s["candidates"][0].update(outcome="factory", unblocks=9, status="covered")
    covered = project(make_run, s, source=Source(_snapshot()))
    assert covered["coverage"]["hypotheticalNext"] == SECOND
    assert not covered["canStartCell"] and "covered by assignment" in covered["reason"]
    assert covered["comparison"]["localOrder"] == [SECOND, LATER]
    s["candidates"][0]["status"] = "eligible"
    released = project(make_run, s)
    assert released["nextIssue"] == FIRST


@pytest.mark.parametrize(
    "fault",
    [
        "missing",
        "stale",
        "future",
        "unready",
        "duplicate",
        "unclassified",
        "incomplete",
        "missing-item",
        "claimed",
        "disagree",
        "assignment",
        "changed-run",
        "integer",
        "invalid",
    ],
)
def test_unknown_never_falls_back_to_label_order(make_run, fault):
    s = opening()
    rows = s["candidates"]
    source = None
    if fault == "missing":
        s = None
    elif fault == "stale":
        s["validUntil"] = MS
    elif fault == "future":
        s["observedAt"] = MS + 1
    elif fault == "unready":
        rows[1]["readySince"] = MS + 1
    elif fault == "duplicate":
        rows.append({**rows[1], "revision": "r2"})
    elif fault == "unclassified":
        rows[1].pop("outcome")
    elif fault == "incomplete":
        s["complete"] = False
    elif fault == "missing-item":
        rows.pop(0)
    elif fault == "claimed":
        rows.append(candidate(5016, "restore"))
    elif fault == "disagree":
        source = Source(_snapshot())
    elif fault == "assignment":
        source = Source(None, fails="unavailable")
    elif fault == "changed-run":
        rows[0]["run"] = "27"
    elif fault == "integer":
        rows[0]["issue"] = True
    elif fault == "invalid":
        rows[0]["unblocks"] = 2**53
    view = project(make_run, s, source=source)
    assert not view["canStartCell"] and view["comparison"]["state"] == "unknown"
    assert view["comparison"]["order"] is None and view["comparison"]["reason"]


def test_no_authority_or_coverage_granted_by_a_comparison(make_run):
    factory = make_run(**_world()).factory()
    assert "comparison" not in compact_status(factory)
    request = Opening(Route(**ROUTE), None, opening())
    assert compact_status(factory, opening=request)["comparison"]["state"] == "unknown"
    assert not lane_status(factory, None, None, opening=request)["canStartCell"]


def test_same_repository_coverage_applies_across_routes(make_run):
    s = opening()
    s["candidates"][0]["status"] = "covered"
    s["candidates"].append(candidate(FIRST, "restore", lane="other"))
    view = project(make_run, s, source=Source(_snapshot()))
    assert view["comparison"]["reason"] == "assignment coverage disagrees"


def test_no_eligible_rows_and_host_safety_precedence(make_run):
    s = opening()
    for c in s["candidates"]:
        c["status"] = "held"
    view = project(make_run, s)
    assert not view["canStartCell"] and view["reason"] == "no eligible candidate"
    factory = make_run(**_world()).factory()
    source = Source(_snapshot(_assignment(state="released", endedGeneration=7)))
    req = Opening(Route(**ROUTE), None, s)
    factory.world.machine.free_memory_gb = lambda: 0
    for v in (
        lane_status(factory, None, None, source, opening=req),
        compact_status(factory, source, opening=req),
    ):
        assert not v["canStartCell"] and "host is loaded" in v["reason"]


def test_invalid_shape_takes_precedence_over_staleness(make_run):
    s = opening()
    s["validUntil"] = MS
    s["candidates"][-1].pop("outcome")
    assert project(make_run, s)["comparison"]["reason"] == "invalid opening"


def test_other_repository_cannot_supply_local_opening(make_run):
    factory = make_run(**_world()).factory()
    req = Opening(Route(**{**ROUTE, "repo": "example/other"}), None, opening())
    src = Source(_snapshot(_assignment(state="released", endedGeneration=7)))
    for view in (
        lane_status(factory, None, None, src, opening=req),
        compact_status(factory, src, opening=req),
    ):
        assert not view["canStartCell"]
        assert view["comparison"]["state"] == "unknown"
        assert view["comparison"]["reason"] == "repository differs"


@pytest.mark.parametrize("head", [True, -1, 0, "1", 2**53])
def test_invalid_mandatory_head_is_unknown(make_run, head):
    view = project(make_run, opening(), head=head)
    assert view["comparison"]["state"] == "unknown"
    assert view["comparison"]["order"] is None


def test_invalid_clock_and_missing_head_are_unknown():
    from botcore_factory.factory_order import compare

    req = Opening(Route(**ROUTE), None, opening())
    for now in (True, 0, MS + 0.5):
        assert compare(req, [FIRST, SECOND, LATER], set(), now)["reason"] == "invalid opening"
    result = script(_world(), {"opening": opening(), "route": ROUTE, "covered": [], "now": MS})
    assert result["comparison"]["state"] == "unknown"
