"""Factory gateway G2: the review kept as the gateway's record of one exact head.

``review-record``'s rules, the session route that records a hand-off's review, the GitHub port's
``review_get`` and the lane and ``lane-enqueue`` reading it with ``review_source = "gateway"``.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest
from test_gateway_routes import REPO
from test_gateway_routes import run as run  # noqa: F401  (the gateway fixture)
from test_lane import events, queue, run_steps
from test_lane import lane as lane  # noqa: F401  (the running fixture)
from test_real_world import FakeRun

from botcore_factory.gateway import ROUTES
from botcore_factory.real_github import GhGitHub

HEAD = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4"
INDEPENDENT = {"lane": "general", "model": "m", "effort": "high", "verdict": "pass"}
SELF = {"lane": "self", "model": "m", "effort": "high", "verdict": "pass"}


def record(head: str, verdict: str = "pass", lanes: list[dict] | None = None) -> dict:
    lanes = lanes or [dict(SELF), dict(INDEPENDENT, verdict=verdict)]
    return {"head": head, "verdict": verdict, "lanes": lanes, "recordedAt": "2030-01-01T00:00:00Z"}


# ── review-record ───────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "lanes",
    [
        [SELF],
        [dict(SELF, lane="Self-Review")],
    ],
)
def test_a_self_review_alone_does_not_pass(run, lanes):
    gateway = run()
    result = gateway("cell", "review-record", repo=REPO, branch="fix/a", head=HEAD, lanes=lanes)
    assert result.error.code == "REVIEW_NOT_INDEPENDENT"
    assert "independent review" in result.error.suggestion
    assert gateway("cell", "review-get", repo=REPO, head=HEAD).error.code == "NOT_FOUND"


def test_a_failing_self_review_is_recorded_as_a_failure(run):
    gateway = run()
    failed = dict(SELF, verdict="fail")
    assert gateway(
        "cell", "review-record", repo=REPO, branch="fix/a", head=HEAD, lanes=[failed]
    ).success
    got = gateway("cell", "review-get", repo=REPO, head=HEAD)
    assert got.success and got.data["verdict"] == "fail"


def test_each_lane_is_recorded_once(run):
    result = run()(
        "cell",
        "review-record",
        repo=REPO,
        branch="fix/a",
        head=HEAD,
        lanes=[INDEPENDENT, dict(INDEPENDENT, verdict="fail")],
    )
    assert result.error.code == "LANE_REPEATED"


def test_a_blank_lane_is_not_a_lane(run):
    result = run()(
        "cell",
        "review-record",
        repo=REPO,
        branch="fix/a",
        head=HEAD,
        lanes=[SELF, dict(INDEPENDENT, lane="   ")],
    )
    assert result.error.code == "VALIDATION_ERROR"


def test_a_lane_repeated_in_another_case_is_repeated(run):
    lanes = [INDEPENDENT, dict(INDEPENDENT, lane=" General ")]
    result = run()("cell", "review-record", repo=REPO, branch="fix/a", head=HEAD, lanes=lanes)
    assert result.error.code == "LANE_REPEATED"


def test_one_repository_s_review_never_answers_for_another_s(run):
    other = "example-org/other-repo"
    gateway = run(repositories=[REPO, other])
    lanes = [SELF, INDEPENDENT]
    assert gateway(
        "cell", "review-record", repo=REPO, branch="fix/a", head=HEAD, lanes=lanes
    ).success
    assert gateway("lane", "review-get", repo=other, head=HEAD).error.code == "NOT_FOUND"
    failed = [dict(INDEPENDENT, verdict="fail")]
    assert gateway(
        "cell", "review-record", repo=other, branch="fix/a", head=HEAD, lanes=failed
    ).success
    assert gateway("lane", "review-get", repo=REPO, head=HEAD).data["verdict"] == "pass"


def test_a_stored_pass_that_breaks_the_rule_publishes_a_failure(tmp_path):
    """A record kept before the gateway enforced the rule (or edited outside it) is published by
    the rule, not by its stored verdict."""
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.gateway.harness import ROUTE_ACTORS
    from botcore_factory.gateway.reviews import review_key

    gw = FakeGatewayHarness(tmp_path / "gw")
    gw.state.put(
        "uploads",
        {
            "bundle-r": {
                "repo": gw.repo,
                "heads": [HEAD],
                "commits": [{"sha": HEAD, "authorEmail": "owner@example.com"}],
                "expiresAt": "2030-02-03T11:00:00Z",
                "route": "lane",
                "by": ROUTE_ACTORS["lane"].id,
            }
        },
    )
    gw.state.put("reviews", {review_key(gw.repo, HEAD): record(HEAD, lanes=[SELF])})
    pushed = gw.client("lane").call(
        "branch-push",
        {"repo": gw.repo, "ref": "refs/heads/fix/legacy", "head": HEAD, "bundle": "bundle-r"},
    )
    assert pushed["success"], pushed
    assert pushed["data"]["checksPublished"] == [
        {"name": "factory/review", "conclusion": "failure"}
    ]
    check = gw.world_data()["checkRuns"][HEAD][-1]
    assert check["summary"] == "only a self-review is recorded"


def test_a_session_records_the_review_of_the_branch_it_hands_off(run):
    assert "review-record" in ROUTES["session"]
    gateway = run()
    lanes = [SELF, INDEPENDENT]
    assert gateway(
        "session", "review-record", repo=REPO, branch="fix/a", head=HEAD, lanes=lanes
    ).success
    got = gateway("lane", "review-get", repo=REPO, head=HEAD)
    assert got.data["verdict"] == "pass" and [x["lane"] for x in got.data["lanes"]] == [
        "self",
        "general",
    ]


def test_the_reviewed_base_is_kept_and_returned(run):
    gateway = run()
    base = "a" * 40
    lanes = [SELF, INDEPENDENT]
    made = gateway(
        "cell", "review-record", repo=REPO, branch="fix/a", head=HEAD, lanes=lanes, base=base
    )
    assert made.success and made.data["record"]["base"] == base
    got = gateway("lane", "review-get", repo=REPO, head=HEAD)
    assert (got.data["head"], got.data["base"]) == (HEAD, base)


def test_a_record_without_a_base_stays_valid_and_shows_none(run):
    gateway = run()
    lanes = [SELF, INDEPENDENT]
    made = gateway("cell", "review-record", repo=REPO, branch="fix/a", head=HEAD, lanes=lanes)
    assert made.success and "base" not in made.data["record"]
    got = gateway("lane", "review-get", repo=REPO, head=HEAD)
    assert got.data["verdict"] == "pass" and "base" not in got.data


@pytest.mark.parametrize("base", [HEAD, "abc123", "A" * 40])
def test_a_base_that_is_the_head_or_not_a_full_sha_is_refused(run, base):
    gateway = run()
    lanes = [SELF, INDEPENDENT]
    result = gateway(
        "cell", "review-record", repo=REPO, branch="fix/a", head=HEAD, lanes=lanes, base=base
    )
    assert result.error.code == "VALIDATION_ERROR"
    if base == HEAD:
        assert "reviewed diff's base" in result.error.suggestion
    assert gateway("cell", "review-get", repo=REPO, head=HEAD).error.code == "NOT_FOUND"


# ── the GitHub port ─────────────────────────────────────────────────────


def test_review_get_reads_the_record_and_none_when_there_is_none(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(tmp_path, repo="o/r")
    github = GhGitHub(
        FakeRun({"gh repo view": json.dumps({"nameWithOwner": "o/r"})}),
        gateway=gw.client("lane"),
    )
    assert github.review_get(HEAD) is None
    assert gw.client("cell").call(
        "review-record",
        {"repo": "o/r", "branch": "fix/a", "head": HEAD, "lanes": [SELF, INDEPENDENT]},
    )["success"]
    got = github.review_get(HEAD)
    assert got is not None and (got["head"], got["verdict"]) == (HEAD, "pass")


def test_the_port_records_through_the_gateway_and_raises_its_other_refusals(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.world import GatewayError

    gw = FakeGatewayHarness(tmp_path, repo="o/r")
    served = FakeRun({"gh repo view": json.dumps({"nameWithOwner": "o/r"})})
    recorded = GhGitHub(served, gateway=gw.client("cell")).record_review(
        "fix/a", HEAD, [SELF, INDEPENDENT]
    )
    assert (recorded["head"], recorded["verdict"]) == (HEAD, "pass")
    with pytest.raises(GatewayError) as refused:
        GhGitHub(served, gateway=gw.client("cell")).record_review("fix/a", HEAD, [SELF])
    assert refused.value.code == "REVIEW_NOT_INDEPENDENT"
    elsewhere = FakeRun({"gh repo view": json.dumps({"nameWithOwner": "x/y"})})
    with pytest.raises(GatewayError) as unserved:
        GhGitHub(elsewhere, gateway=gw.client("lane")).review_get(HEAD)
    assert unserved.value.code == "REPO_NOT_ALLOWED"


# ── the lane ────────────────────────────────────────────────────────────


GATEWAY = {"review_source": "gateway"}
REVIEWED = {"b2c3d4e": record("b2c3d4e"), "c3d4e5f": record("c3d4e5f")}


def test_the_lane_validates_a_head_the_gateway_shows_reviewed(lane):
    lane.change_world(reviews=REVIEWED, worktrees={"wt/export-csv": {"review": None}})
    assert run_steps(lane, **GATEWAY) == ["validating feat/export-csv in slot 1"]
    # No verifier ran: the worktree's record is not read, and no review slot was prepared.
    assert "review" not in lane.world_data().get("checkouts", {})


@pytest.mark.parametrize(
    "reviews,why",
    [
        ({"c3d4e5f": record("c3d4e5f")}, "no review of b2c3d4e is recorded"),
        ({"b2c3d4e": record("b2c3d4e", "fail")}, "did not pass"),
        ({"b2c3d4e": record("b2c3d4e", lanes=[SELF])}, "only a self-review"),
        ({"b2c3d4e": record("b2c3d4f")}, "not b2c3d4e"),
        ({"b2c3d4e": record("b2c3d4e", lanes=[INDEPENDENT, INDEPENDENT])}, "more than once"),
        (
            {"b2c3d4e": record("b2c3d4e", lanes=[SELF, dict(INDEPENDENT, verdict="fail")])},
            "did not pass",
        ),
        ({"b2c3d4e": record("b2c3d4e", lanes=[SELF, dict(INDEPENDENT, lane=" ")])}, "no name"),
    ],
)
def test_the_lane_ejects_a_head_without_a_passing_gateway_review(lane, reviews, why):
    lane.change_world(reviews=reviews)  # The worktree still holds a passing review: unread.
    actions = run_steps(lane, **GATEWAY)
    assert "ejected feat/export-csv (review-unverified)" in actions
    assert why in events(lane, "ejected")[0]["detail"]


def test_a_gateway_that_cannot_answer_pauses_the_lane_and_ejects_nothing(lane):
    lane.change_world(reviews=REVIEWED, outcomes={"reviewGet": "fail: gateway unreachable"})
    run_steps(lane, **GATEWAY)
    assert lane.state()["lane"]["paused"] is True
    assert "gateway unreachable" in lane.state()["lane"]["pauseReason"]
    assert not events(lane, "ejected")
    assert queue(lane) == [("feat/export-csv", "queued"), ("fix/retry-backoff", "queued")]


def test_a_hand_off_needs_no_carried_record_when_the_gateway_keeps_it(lane):
    with lane.store.update("the front branch came by hand-off, with no record carried") as state:
        state["queue"][0]["handoff"] = True
        state["queue"][0].pop("reviewRecord", None)
    lane.change_world(reviews=REVIEWED)
    assert run_steps(lane, **GATEWAY) == ["validating feat/export-csv in slot 1"]


# ── the lane's review_writer (#4365) ───────────────────────────────────

BOUND = {**GATEWAY, "review_writer": "bound"}
FRONT = "feat/export-csv"


def written(head: str, branch: str = FRONT, kind: str | None = "cell", by: str = FRONT) -> dict:
    """A passing record of ``head`` for ``branch``, made by a ``kind`` writer of ``by``."""
    row = {**record(head), "branch": branch}
    if kind is not None:
        row["writer"] = {"id": "tok_w1", "kind": kind, "branch": by, "machine": "desk-a"}
    return row


def test_with_review_writer_any_a_record_no_writer_made_still_passes(lane):
    lane.change_world(reviews={"b2c3d4e": written("b2c3d4e", kind=None)})
    assert run_steps(lane, **GATEWAY) == ["validating feat/export-csv in slot 1"]


def test_with_review_writer_bound_the_branch_s_own_cell_writer_passes(lane):
    lane.change_world(reviews={"b2c3d4e": written("b2c3d4e")})
    assert run_steps(lane, **BOUND) == ["validating feat/export-csv in slot 1"]


@pytest.mark.parametrize(
    "found,why",
    [
        (written("b2c3d4e", kind=None), "No writer token bound to feat/export-csv"),
        (written("b2c3d4e", branch="fix/retry-backoff"), "recorded for fix/retry-backoff"),
        (written("b2c3d4e", by="fix/retry-backoff"), "cell writer of fix/retry-backoff"),
        (written("b2c3d4e", kind="session"), "session writer of feat/export-csv, not a cell"),
    ],
    ids=["no-writer", "another-branch-s-record", "another-branch-s-writer", "a-session-writer"],
)
def test_with_review_writer_bound_any_other_record_ejects(lane, found, why):
    lane.change_world(reviews={"b2c3d4e": found})
    actions = run_steps(lane, **BOUND)
    assert "ejected feat/export-csv (review-unverified)" in actions
    assert why in events(lane, "ejected")[0]["detail"]


@pytest.mark.parametrize("kind,passes", [("session", True), ("cell", False)])
def test_with_review_writer_bound_a_session_s_entry_needs_a_session_writer(lane, kind, passes):
    with lane.store.update("the front branch is a session's") as state:
        state["queue"][0]["session"] = True
    lane.change_world(reviews={"b2c3d4e": written("b2c3d4e", kind=kind)})
    actions = run_steps(lane, **BOUND)
    assert (actions == ["validating feat/export-csv in slot 1"]) is passes, actions


# ── lane-enqueue ────────────────────────────────────────────────────────


def gateway_target(run_, tmp_path: Path) -> Path:
    """The example repository with ``review_source = "gateway"`` in its adapter."""
    target = tmp_path / "gateway-target"
    shutil.copytree(run_.target, target)
    toml = target / "botcore.toml"
    text = toml.read_text(encoding="utf-8")
    toml.write_text(
        text.replace("[plugins.factory]\n", '[plugins.factory]\nreview_source = "gateway"\n', 1),
        encoding="utf-8",
    )
    return target


async def test_enqueue_accepts_a_head_the_gateway_shows_reviewed(make_run, tmp_path):
    run_ = make_run("running")
    run_.change_world(reviews={"a1b2c3d": record("a1b2c3d")})
    host = run_.host(target=gateway_target(run_, tmp_path))
    result = await run_.call("lane_enqueue", host, worktree="wt/parser")
    assert result.success, result.error


async def test_an_unreachable_gateway_is_not_a_missing_review(make_run, tmp_path):
    from botcore_factory.world import GatewayUnavailable

    run_ = make_run("running")
    factory = run_.factory(gateway_target(run_, tmp_path))

    def down(head):
        raise GatewayUnavailable("connection refused")

    factory.world.github.review_get = down
    from botcore_factory.queue import _check_review
    from botcore_factory.runtime import Refusal

    with pytest.raises(Refusal) as refused:
        _check_review(factory, "wt/parser", "a1b2c3d")
    assert refused.value.code == "GATEWAY_UNAVAILABLE"
    assert "FACTORY_GATEWAY_URL" in refused.value.suggestion

    from botcore_factory.world import GatewayError

    def unserved(head):
        raise GatewayError("REPO_NOT_ALLOWED", "not served", suggestion="Use a served repo")

    factory.world.github.review_get = unserved
    with pytest.raises(Refusal) as refused:
        _check_review(factory, "wt/parser", "a1b2c3d")
    assert refused.value.code == "REPO_NOT_ALLOWED"
    assert "not served" in refused.value.message
    assert "lane-enqueue again" in refused.value.suggestion


async def test_enqueue_that_cannot_look_a_review_up_does_not_call_it_missing(make_run, tmp_path):
    run_ = make_run("running")
    run_.change_world(outcomes={"reviewGet": "fail: no repository for the worktree"})
    before = run_.snapshot()
    host = run_.host(target=gateway_target(run_, tmp_path))
    result = await run_.call("lane_enqueue", host, worktree="wt/parser")
    assert result.error.code == "READ_FAILED"
    assert "no repository for the worktree" in result.error.message
    assert "review-record" not in result.error.suggestion
    assert run_.snapshot() == before


@pytest.mark.parametrize(
    "world,why",
    [
        ({}, "no review of a1b2c3d is recorded through the factory gateway"),
    ],
)
async def test_enqueue_refuses_a_head_without_a_gateway_review(make_run, tmp_path, world, why):
    run_ = make_run("running")
    run_.change_world(**world)  # wt/parser's worktree holds a passing review: unread.
    before = run_.snapshot()
    host = run_.host(target=gateway_target(run_, tmp_path))
    result = await run_.call("lane_enqueue", host, worktree="wt/parser")
    assert result.error.code == "REVIEW_MISSING" and why in result.error.message
    assert "review-record" in result.error.suggestion
    assert run_.snapshot() == before


# ── factory-cell review-record ──────────────────────────────────────────


async def test_a_cell_records_the_review_of_its_committed_head(make_run):
    run_ = make_run("running")
    result = await run_.call(
        "review_record", run_.host("factory-cell"), worktree="wt/parser", lanes=[SELF, INDEPENDENT]
    )
    assert result.success, result.error
    assert (result.data["branch"], result.data["head"], result.data["verdict"]) == (
        "fix/parser-empty-input",
        "a1b2c3d",
        "pass",
    )
    assert run_.world_data()["reviews"]["a1b2c3d"]["branch"] == "fix/parser-empty-input"


async def test_an_uncommitted_change_is_not_recorded_as_reviewed(make_run):
    run_ = make_run("running")
    result = await run_.call("review_record", worktree="wt/half-done", lanes=[INDEPENDENT])
    assert result.error.code == "DIRTY_WORKTREE" and "src/parse.ts" in result.error.message
    assert "reviews" not in run_.world_data()


async def test_a_self_review_alone_is_refused_with_the_gateway_s_code(make_run):
    run_ = make_run("running")
    result = await run_.call("review_record", worktree="wt/parser", lanes=[SELF])
    assert result.error.code == "REVIEW_NOT_INDEPENDENT"
    assert "reviews" not in run_.world_data()


async def test_a_gateway_that_cannot_record_says_so(make_run):
    run_ = make_run("running")
    run_.change_world(outcomes={"reviewRecord": "fail: connection refused"})
    result = await run_.call("review_record", worktree="wt/parser", lanes=[INDEPENDENT])
    assert result.error.code == "GATEWAY_UNAVAILABLE"
    assert "connection refused" in result.error.message


def test_a_gateway_refusal_keeps_its_code_and_message(make_run):
    from botcore_factory.queue import record_review
    from botcore_factory.runtime import Refusal
    from botcore_factory.world import GatewayError

    run_ = make_run("running")
    factory = run_.factory()

    def refuse(branch, head, lanes):
        raise GatewayError("REVIEW_NOT_INDEPENDENT", "A self-review alone", suggestion="Run one")

    factory.world.github.record_review = refuse
    with pytest.raises(Refusal) as refused:
        record_review(factory, "wt/parser", [SELF])
    assert (refused.value.code, refused.value.message) == (
        "REVIEW_NOT_INDEPENDENT",
        "A self-review alone",
    )


def test_a_session_s_review_record_keeps_its_own_route():
    from botcore_factory.cli import session_call

    assert session_call(["call", "review-record", json.dumps({"session": True})])
    assert not session_call(["call", "review-record", json.dumps({"worktree": "."})])


async def test_a_hand_off_in_gateway_mode_sends_no_worktree_record(make_run, tmp_path, monkeypatch):
    from botcore_factory.fixture_parts import FixtureGit

    sent: list[dict] = []
    push = FixtureGit.push_handoff_inbox

    def record_sent(self, worktree, request_id, branch, head, payload):
        sent.append(dict(payload, head=head))
        return push(self, worktree, request_id, branch, head, payload)

    monkeypatch.setattr(FixtureGit, "push_handoff_inbox", record_sent)
    from botcore_factory.handoff import build_status_snapshot

    run_ = make_run("running", thisMachine="laptop", laneHost="workstation")
    # The lane's published status holds the fleet cell; off the lane host nothing else does (#3966).
    status = build_status_snapshot(
        run_.factory(), run_.store.read(), "2030-01-01T00:00:00Z", lane_host="workstation"
    )
    run_.change_world(reviews={"a1b2c3d": record("a1b2c3d")}, handoffStatus=status)
    target = gateway_target(run_, tmp_path)
    result = await run_.call(
        "lane_handoff",
        run_.host("factory-cell", target=target),
        worktree="wt/parser",
        title="Accept empty parser input",
        body_file="pr-body.md",
    )
    assert result.success, result.error
    # In evidence mode the worktree's record rides with the hand-off request it sends.
    assert [request["head"] for request in sent] == ["a1b2c3d"]
    assert all("reviewRecord" not in request for request in sent)
    assert "reviewRecord" not in json.dumps(run_.state())


# ── which lanes check a review at all ───────────────────────────────────


def test_a_lane_checks_reviews_from_the_gateway_or_by_a_command():
    from botcore_factory.adapter import FactoryConfig

    assert FactoryConfig(review_source="gateway").checks_reviews
    assert FactoryConfig(review_evidence=["node", "verify"]).checks_reviews
    assert not FactoryConfig().checks_reviews


def test_the_trunk_lane_checks_a_gateway_review_with_no_review_evidence():
    """The trunk path gates on ``checks_reviews``: gateway mode without a command still checks."""
    from types import SimpleNamespace

    from botcore_factory import trunk_lane
    from botcore_factory.adapter import FactoryConfig

    checked: list[tuple[str, str]] = []
    entry = {"branch": "fix/a", "head": "a1b2c3d", "issues": []}
    step = SimpleNamespace(
        config=FactoryConfig(review_source="gateway"),
        review_verified=lambda e, tip: checked.append((e["head"], tip)) or False,
        eject=lambda *args: pytest.fail("a clean candidate is not ejected here"),
    )
    trunk = SimpleNamespace(
        build_candidate=lambda *a, **k: SimpleNamespace(clean=True, commit="c1", base="t0")
    )
    trunk_lane._step_queued(step, trunk, entry, None, "c-1", "t0")
    assert checked == [("a1b2c3d", "t0")]
    assert "candidate" not in entry  # Refused review: nothing moves on to validation.
