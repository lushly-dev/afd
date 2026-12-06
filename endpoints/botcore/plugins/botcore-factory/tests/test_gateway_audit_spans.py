"""gateway-audit: claim spans from the markers on an issue (lushly-dev/afd#3964)."""

from __future__ import annotations

from gateway_audit_helper import CLAIM_KIND, RELEASE_KIND, marker, spans


def test_claim_spans_follow_the_markers_on_the_issue():
    """Focused review of #3964: a lapsed lease ends its span, a claim after it starts another;
    two branches are held apart; a close ends a span; only the bot's markers count."""
    lapsed = [
        marker(CLAIM_KIND, "2030-01-01T10:00:00Z", "a", "2030-01-01T11:00:00Z"),
        marker(CLAIM_KIND, "2030-01-01T12:00:00Z", "a", "2030-01-01T13:00:00Z"),
    ]
    assert spans(lapsed) == [("10:00", "11:00"), ("12:00", "13:00")]
    two = [
        marker(CLAIM_KIND, "2030-01-01T10:00:00Z", "a", "2030-01-01T14:00:00Z"),
        marker(CLAIM_KIND, "2030-01-01T11:00:00Z", "b", "2030-01-01T14:00:00Z"),
        marker(RELEASE_KIND, "2030-01-01T12:00:00Z", "a"),
    ]
    assert spans(two) == [("10:00", "12:00"), ("11:00", "14:00")]
    closed = [marker(CLAIM_KIND, "2030-01-01T10:00:00Z", "a", "2030-01-01T14:00:00Z")]
    assert spans(closed, lastClosedAt="2030-01-01T11:00:00Z") == [("10:00", "11:00")]
    legacy = [marker(CLAIM_KIND, "2030-01-01T10:00:00Z", "a", "2030-01-01T14:00:00Z", "owner")]
    assert spans(legacy) == []
