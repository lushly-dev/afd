"""A claim is bound to the token that made it (#4080): a caller on the same route who passes
the holder claim-list shows cannot release or renew it, and claims made before the binding
keep working until their lease runs out."""

from __future__ import annotations

import pytest
from gateway_test_helper import FakeGatewayHarness

REPO = "o/r"
HOLDER = {"branch": "fix/parser", "machine": "host-0a1b2c3d"}
MAKER = "session@desk-a"
OTHER = "session@desk-b"


@pytest.fixture
def gw(tmp_path):
    harness = FakeGatewayHarness(
        tmp_path / "gw",
        repo=REPO,
        fixture={"issues": [{"number": 9, "title": "Parser", "state": "open", "labels": []}]},
    )
    claimed = harness.call(
        "session", "issue-claim", {"repo": REPO, "numbers": [9], "holder": HOLDER}, actor_id=MAKER
    )
    assert claimed["success"], claimed
    return harness


def release(gw, actor_id, **extra):
    arguments = {"repo": REPO, "number": 9, "holder": HOLDER, "reason": "done", **extra}
    return gw.call("session", "issue-release", arguments, actor_id=actor_id)


def claim(gw, actor_id):
    arguments = {"repo": REPO, "numbers": [9], "holder": HOLDER}
    return gw.call("session", "issue-claim", arguments, actor_id=actor_id)


def test_another_token_passing_the_holder_does_not_release(gw):
    refused = release(gw, OTHER)
    assert refused["error"]["code"] == "CLAIM_NOT_YOURS", refused
    assert refused["error"]["suggestion"]
    assert refused["error"]["details"]["holder"] == HOLDER
    rows = gw.call("session", "claim-list", {"repo": REPO})["data"]["claims"]
    assert [row["holder"] for row in rows] == [HOLDER]
    released = release(gw, MAKER)
    assert released["success"] and released["data"]["changed"] is True
    assert gw.state.get("claimMakers") == {}


def test_another_token_cannot_renew_the_claim(gw):
    assert claim(gw, OTHER)["error"]["code"] == "CLAIM_NOT_YOURS"
    renewed = claim(gw, MAKER)
    assert renewed["success"] and renewed["data"]["claims"][0]["renewed"] is True


def test_the_owner_acts_for_any_holder(gw):
    released = gw.call(
        "owner", "issue-release", {"repo": REPO, "number": 9, "holder": HOLDER, "reason": "x"}
    )
    assert released["success"], released


def test_a_claim_made_before_the_binding_keeps_working(gw):
    gw.state.put("claimMakers", {})  # As a claim made by a gateway without this check reads.
    released = release(gw, OTHER)
    assert released["success"] and released["data"]["changed"] is True


def test_the_maker_never_reaches_the_public_comment(gw):
    bodies = " ".join(comment["body"] for comment in gw.raw_github.comments(REPO, 9))
    assert "desk-a" not in bodies
    row = gw.state.get("claimMakers")[f"{REPO}#9"][f"{HOLDER['branch']}\n{HOLDER['machine']}"]
    assert row["actor"] == MAKER and row["route"] == "session"


def _row(gw):
    makers = gw.state.get("claimMakers") or {}
    return makers.get(f"{REPO}#9", {}).get(f"{HOLDER['branch']}\n{HOLDER['machine']}")


def test_renewing_a_claim_made_before_the_binding_does_not_bind_it(gw):
    gw.state.put("claimMakers", {})  # As a claim made by a gateway without this check reads.
    renewed = claim(gw, OTHER)
    assert renewed["success"] and renewed["data"]["claims"][0]["renewed"] is True
    assert _row(gw) is None  # still unbound: the token that renewed it took nothing over
    released = release(gw, MAKER)
    assert released["success"] and released["data"]["changed"] is True


def _queue(gw, branch=HOLDER["branch"]):
    ref = f"refs/factory/queue/{branch}"
    gw.edit_world(lambda d: d.setdefault("refs", {}).update({ref: "a" * 40}))
    gw.github.forget(REPO)


def lane_release(gw):
    arguments = {"repo": REPO, "number": 9, "holder": HOLDER, "reason": "dropped"}
    return gw.call("lane", "issue-release", arguments)


def test_a_lane_renewal_keeps_the_maker_and_moves_its_lease(gw):
    _queue(gw)
    before = _row(gw)
    renewed = gw.call(
        "lane", "issue-claim", {"repo": REPO, "numbers": [9], "holder": HOLDER, "lease_hours": 48}
    )
    assert renewed["success"], renewed
    after = _row(gw)
    assert after["actor"] == MAKER and after["route"] == "session"
    assert after["leaseUntil"] > before["leaseUntil"]
    assert release(gw, OTHER)["error"]["code"] == "CLAIM_NOT_YOURS"
    assert release(gw, MAKER)["success"]


def test_the_owner_s_own_claim_is_bound_to_the_owner(tmp_path):
    harness = FakeGatewayHarness(
        tmp_path / "gw-owner",
        repo=REPO,
        fixture={"issues": [{"number": 9, "title": "Parser", "state": "open", "labels": []}]},
    )
    arguments = {"repo": REPO, "numbers": [9], "holder": HOLDER}
    assert harness.call("owner", "issue-claim", arguments)["success"]
    assert _row(harness)["route"] == "owner"
    assert release(harness, OTHER)["error"]["code"] == "CLAIM_NOT_YOURS"
    owner_release = {"repo": REPO, "number": 9, "holder": HOLDER, "reason": "x"}
    assert harness.call("owner", "issue-release", owner_release)["success"]


def test_the_maker_is_kept_before_the_claim_s_comment_is_written(gw, monkeypatch):
    """A claim comment that reached GitHub, whose answer was lost, still has its maker."""
    from botcore_factory.gateway.github import GitHubUnavailable

    gw.edit_world(
        lambda d: d["issues"].append(
            {"number": 10, "title": "Lexer", "state": "open", "labels": []}
        )
    )
    real = gw.raw_github.add_comment

    def lost_answer(repo, number, body):
        real(repo, number, body)
        raise GitHubUnavailable("answer lost", sent=True)

    monkeypatch.setattr(gw.raw_github, "add_comment", lost_answer)
    arguments = {"repo": REPO, "numbers": [10], "holder": HOLDER}
    failed = gw.call("session", "issue-claim", arguments, actor_id=MAKER)
    assert not failed["success"], failed
    monkeypatch.undo()
    gw.github.forget(REPO)
    rows = gw.call("session", "claim-list", {"repo": REPO})["data"]["claims"]
    assert 10 in [row["number"] for row in rows]  # the claim is on GitHub
    refused = gw.call(
        "session",
        "issue-release",
        {"repo": REPO, "number": 10, "holder": HOLDER, "reason": "x"},
        actor_id=OTHER,
    )
    assert refused["error"]["code"] == "CLAIM_NOT_YOURS", refused


def test_a_claim_taken_again_after_its_lease_ran_out_belongs_to_its_new_maker(gw):
    gw.edit_world(lambda d: d.update(now="2030-01-09T12:00:00Z"))  # past the 24-hour lease
    taken = claim(gw, OTHER)
    assert taken["success"] and taken["data"]["claims"][0]["renewed"] is False
    assert _row(gw)["actor"] == OTHER
    assert release(gw, MAKER)["error"]["code"] == "CLAIM_NOT_YOURS"
    assert release(gw, OTHER)["success"]


def test_a_merge_retried_after_its_release_comment_landed_drops_the_maker(gw):
    """The release comment of a merge landed but the run stopped before the record went."""
    from botcore_factory.gateway import claims as claim_rules
    from botcore_factory.gateway import service_merge
    from botcore_factory.gateway.service import Gateway

    gw.raw_github.add_comment(REPO, 9, claim_rules.release_body(HOLDER, "merged in #44"))
    gw.github.forget(REPO)
    assert _row(gw) is not None
    lane = Gateway(gw.github, gw.config, gw.state, "lane")
    pull = {"number": 44, "branch": HOLDER["branch"], "closes": [9]}
    service_merge._release_on_merge(lane, REPO, pull)
    assert _row(gw) is None


def test_the_lane_cannot_release_a_claim_outside_the_queue(gw):
    """#4634: the lane acts for queued entries, not for a session's claim it never queued."""
    refused = lane_release(gw)
    assert refused["error"]["code"] == "CLAIM_NOT_YOURS", refused
    assert refused["error"]["suggestion"]
    rows = gw.call("session", "claim-list", {"repo": REPO})["data"]["claims"]
    assert [row["holder"] for row in rows] == [HOLDER]
    renew = {"repo": REPO, "numbers": [9], "holder": HOLDER}
    assert gw.call("lane", "issue-claim", renew)["error"]["code"] == "CLAIM_NOT_YOURS"


def test_another_branch_s_queue_ref_does_not_open_the_claim(gw):
    _queue(gw, "fix/other")
    assert lane_release(gw)["error"]["code"] == "CLAIM_NOT_YOURS"


def test_the_lane_releases_a_queued_entry_s_claim_at_drop(gw):
    _queue(gw)
    released = lane_release(gw)
    assert released["success"] and released["data"]["changed"] is True, released
    assert _row(gw) is None


def test_the_lane_still_releases_at_merge_without_a_queue_ref(gw):
    from botcore_factory.gateway import service_merge
    from botcore_factory.gateway.service import Gateway

    lane = Gateway(gw.github, gw.config, gw.state, "lane")
    pull = {"number": 44, "branch": HOLDER["branch"], "closes": [9]}
    assert service_merge._release_on_merge(lane, REPO, pull) is True
    assert _row(gw) is None
    assert gw.call("session", "claim-list", {"repo": REPO})["data"]["claims"] == []
