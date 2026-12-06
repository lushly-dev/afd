"""gateway-audit: where a cut event feed is whole (lushly-dev/afd#3964)."""

from __future__ import annotations

from gateway_audit_helper import audit_gateway, by_owner


def test_gateway_audit_says_from_when_a_cut_feed_is_whole(tmp_path):
    """A feed GitHub gives only its latest items of: writes before them are not compared."""
    gw = audit_gateway(tmp_path, (801,))
    with gw.raw_github._write(gw.repo) as data:
        data["issueEvents"] = [
            by_owner(f"2030-01-01T10:{minute:02d}:00Z", 999) for minute in range(50)
        ] + [by_owner(f"2030-01-01T11:{minute:02d}:00Z", 999) for minute in range(50)]
    audit = gw.client("owner").call(
        "gateway-audit", {"repo": gw.repo, "since": "2030-01-01T09:00:00Z"}
    )
    assert audit["data"]["outsideFrom"] == "2030-01-01T10:00:00Z"
    whole = gw.client("owner").call(
        "gateway-audit", {"repo": gw.repo, "since": "2030-01-01T10:30:00Z"}
    )
    assert "outsideFrom" not in whole["data"]
