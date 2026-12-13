"""A retained historical target must not leave an unrelated current tip green."""

import pytest
from test_gateway_retained_scope import Authority
from test_gateway_writers import HEAD, OTHER_BRANCH, REPO, fleet

from botcore_factory.gateway import service_security_reviews as reviews
from botcore_factory.gateway.retained_scope import prepare
from botcore_factory.gateway.service import Refusal

TIP = "e" * 40
REQUEST = {"pending": dict(repo=REPO, branch=OTHER_BRANCH, head=TIP)}
HISTORY = dict(repo=REPO, head=HEAD, branch=OTHER_BRANCH, pending=False)


def setup(state):
    state.put("securityReviews", {"prior": HISTORY})
    state.put("pushedRefs", {f"{REPO}:refs/heads/{OTHER_BRANCH}": {"head": TIP}})
    state.put("securityReviewReconcileQueue", REQUEST)


def test_derived_head_prevents_positive_drain(tmp_path):
    state = fleet(tmp_path).gw.state
    setup(state)
    with pytest.raises(Refusal, match="Retained work"):
        prepare(state, Authority("writer-9"), "pause-1")


def test_current_revocation_progresses_while_prior_is_held(tmp_path, monkeypatch):
    state = fleet(tmp_path).gw.state
    prepare(state, Authority("writer-9"), "pause-1")
    setup(state)
    gw = fleet(tmp_path).gw.gateway("lane")
    monkeypatch.setattr(type(gw.config), "publishes_security_review", lambda *a: True)
    monkeypatch.setattr(
        reviews,
        "_desired_state",
        lambda *a, **kw: dict(
            sourceHead=TIP, carriedAcross="", conclusion="failure", summary="withdrawn"
        ),
    )
    calls = []

    def record(gateway, repo, head, **kwargs):
        calls.append(head)
        return None, "offline"

    monkeypatch.setattr(reviews, "sync_security_review_entry", record)
    reviews.reconcile_pending_security_reviews(gw)
    assert calls == [TIP]
    assert gw.state.get("securityReviewReconcileQueue") == REQUEST
    assert gw.state.get("securityReviews")["prior"] == HISTORY
