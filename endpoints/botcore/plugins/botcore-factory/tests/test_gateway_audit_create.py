"""gateway-audit: the issue an issue-create filed (lushly-dev/afd#3964)."""

from __future__ import annotations

from gateway_audit_helper import audit_gateway


def test_gateway_audit_names_the_issue_issue_create_filed(tmp_path):
    gw = audit_gateway(tmp_path, (801,))
    filed = gw.client("foreman").call(
        "issue-create", {"repo": gw.repo, "title": "A finding", "body": "What was found"}
    )
    assert filed["success"], filed
    number = filed["data"]["number"]
    audit = gw.client("owner").call("gateway-audit", {"repo": gw.repo, "issue": number})
    [row] = audit["data"]["entries"]
    assert row["command"] == "issue-create" and row["targets"] == [f"issue#{number}"]
