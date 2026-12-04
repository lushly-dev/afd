"""gateway-audit: the comment feed is cut by update time (lushly-dev/afd#3964)."""

from __future__ import annotations

from gateway_audit_helper import audit_gateway


def test_gateway_audit_cuts_the_comment_feed_by_when_comments_were_updated(tmp_path):
    """Focused review of #3964: GitHub sorts the comment feed by update time, so an old comment
    edited lately does not hide that the feed was cut after since."""
    gw = audit_gateway(tmp_path, (801,))

    def comment(created: str, updated: str) -> dict:
        return {"at": created, "updated": updated, "target": "issue#999", "by": "owner"}

    def at(m: int) -> str:
        return f"2030-01-01T{10 + m // 60:02d}:{m % 60:02d}:00Z"

    with gw.raw_github._write(gw.repo) as data:
        data["issueComments"] = [comment("2029-12-01T00:00:00Z", at(99))] + [
            comment(at(m), at(m)) for m in range(99)
        ]
    audit = gw.client("owner").call(
        "gateway-audit", {"repo": gw.repo, "since": "2030-01-01T09:00:00Z"}
    )
    assert audit["data"]["outsideFrom"] == "2030-01-01T10:00:00Z", audit
