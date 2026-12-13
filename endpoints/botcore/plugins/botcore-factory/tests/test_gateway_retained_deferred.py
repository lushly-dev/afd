"""Deferred review targets must survive restart without preventing exact resume."""

import pytest
from test_gateway_retained_derived import HISTORY, TIP, reviews
from test_gateway_retained_scope import Authority, authorized_resume
from test_gateway_writers import HEAD, OTHER_BRANCH, REPO, fleet

from botcore_factory.gateway.retained_scope import prepare, resume
from botcore_factory.gateway.service import Refusal

QUEUE = "securityReviewReconcileQueue"


def test_deferred_review_replays_after_committed_resume(tmp_path, monkeypatch):
    gateway = fleet(tmp_path).gw.gateway("lane")
    monkeypatch.setattr(type(gateway.config), "publishes_security_review", lambda *a: True)
    authority = Authority("writer-9")
    prepare(gateway.state, authority, "pause-1")
    gateway.state.put("securityReviews", {"prior": HISTORY})
    gateway.state.put("pushedRefs", {f"{REPO}:refs/heads/{OTHER_BRANCH}": {"head": TIP}})
    gateway.state.put_many(reviews.queued_reconcile_update(gateway, REPO, OTHER_BRANCH, TIP))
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
    recovered = fleet(tmp_path).gw.gateway("lane")
    reviews.reconcile_pending_security_reviews(recovered)
    assert calls == [TIP]
    assert recovered.state.get(QUEUE)
    authorized_resume(authority)
    resume(recovered.state, authority, "resume-1")
    restarted = fleet(tmp_path).gw.gateway("lane")
    reviews.reconcile_pending_security_reviews(restarted)
    assert HEAD in calls
    assert not restarted.state.get(QUEUE)


def test_repeated_review_cannot_reclassify_earlier_request(tmp_path, monkeypatch):
    gateway = fleet(tmp_path).gw.gateway("lane")
    monkeypatch.setattr(type(gateway.config), "publishes_security_review", lambda *a: True)
    gateway.state.put("securityReviews", {"prior": HISTORY})
    gateway.state.put_many(reviews.queued_reconcile_update(gateway, REPO, OTHER_BRANCH, TIP))
    authority = Authority("writer-9")
    with pytest.raises(Refusal, match="Retained work"):
        prepare(gateway.state, authority, "pause-1")
    gateway.state.put_many(reviews.queued_reconcile_update(gateway, REPO, OTHER_BRANCH, TIP))
    with pytest.raises(Refusal, match="Retained work"):
        prepare(gateway.state, authority, "pause-1")
