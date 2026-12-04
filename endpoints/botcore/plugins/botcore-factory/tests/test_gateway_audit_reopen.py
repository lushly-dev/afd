"""gateway-audit: a claim after a reopen (lushly-dev/afd#3964)."""

from __future__ import annotations

from gateway_audit_helper import CLAIM_KIND, marker, spans


def test_a_claim_made_after_a_reopen_has_its_own_span():
    """Focused review of #3964: a same-branch claim after the issue was reopened is not cut at
    the close with the span it renewed."""
    reopened = [
        marker(CLAIM_KIND, "2030-01-01T10:00:00Z", "a", "2030-01-01T14:00:00Z"),
        marker(CLAIM_KIND, "2030-01-01T12:00:00Z", "a", "2030-01-01T15:00:00Z"),
    ]
    assert spans(reopened, lastClosedAt="2030-01-01T11:00:00Z") == [
        ("10:00", "11:00"),
        ("12:00", "15:00"),
    ]
