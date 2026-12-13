"""Protect the original reconciliation request across restart."""

from retained_pending_helper import pending
from test_gateway_writers import BRANCH, HEAD, REPO

from botcore_factory.gateway import service_security_reviews as reviews


def test_queued_request_is_not_erased_with_no_derived_targets(tmp_path, monkeypatch):
    entries = {"queued": dict(repo=REPO, branch=BRANCH, head=HEAD)}
    gw = pending(tmp_path, "securityReviewReconcileQueue", entries)
    monkeypatch.setattr(type(gw.config), "publishes_security_review", lambda *args: True)
    monkeypatch.setattr(reviews, "_affected_heads", lambda *args: [])
    reviews.reconcile_pending_security_reviews(gw)
    assert gw.state.get("securityReviewReconcileQueue") == entries
