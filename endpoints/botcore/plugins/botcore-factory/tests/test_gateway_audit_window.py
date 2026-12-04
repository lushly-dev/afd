"""gateway-audit: outside writes while a claim stood (lushly-dev/afd#3964)."""

from __future__ import annotations

from gateway_audit_helper import audit_gateway, by_owner, set_now


def test_gateway_audit_keeps_every_target_and_writes_made_while_a_claim_stood(tmp_path):
    """lushly-dev/afd#3964: a claim on several issues lists all of them; an outside write made
    while a claim stood still shows after the claim is released, and none made outside it; and
    the result says what outside does not compare."""
    gw = audit_gateway(tmp_path, (801, 802, 803))
    holder = {"branch": "fix/window", "machine": "laptop"}
    session, owner = gw.client("session"), gw.client("owner")
    assert session.call("issue-claim", {"repo": gw.repo, "numbers": [801, 802], "holder": holder})[
        "success"
    ]
    set_now(gw, "2030-01-01T10:30:00Z")
    # A renewal by the same holder extends the claim; it does not start another.
    assert session.call("issue-claim", {"repo": gw.repo, "numbers": [802], "holder": holder})[
        "success"
    ]
    set_now(gw, "2030-01-01T11:00:00Z")
    release = {"repo": gw.repo, "number": 802, "holder": holder, "reason": "done"}
    assert session.call("issue-release", release)["success"]
    set_now(gw, "2030-01-01T11:30:00Z")
    assert session.call("issue-release", release)["success"]  # A retry changes nothing.
    with gw.raw_github._write(gw.repo) as data:
        data["issueEvents"] = [
            by_owner("2030-01-01T09:30:00Z", 802),  # Before the claim.
            by_owner("2030-01-01T10:45:00Z", 802),  # While #802's claim stood.
            by_owner("2030-01-01T11:15:00Z", 802),  # After it was released.
            by_owner("2030-01-01T09:30:00Z", 801),  # Before #801's standing claim.
            by_owner("2030-01-01T11:15:00Z", 801),  # While it stands.
            by_owner("2030-01-01T10:45:00Z", 803),  # Never claimed.
        ]
        data["now"] = "2030-01-01T12:00:00Z"

    entries = owner.call("gateway-audit", {"repo": gw.repo})["data"]["entries"]
    claim = next(row for row in entries if row["command"] == "issue-claim")
    assert claim["targets"] == ["issue#801", "issue#802"] and claim["target"] == "issue#801"
    for arguments in ({}, {"since": "2030-01-01T09:00:00Z"}):
        audit = owner.call("gateway-audit", {"repo": gw.repo, **arguments})
        assert audit["success"], audit
        assert audit["data"]["outside"] == [
            by_owner("2030-01-01T10:45:00Z", 802),
            by_owner("2030-01-01T11:15:00Z", 801),
        ], arguments
        assert any("refs outside refs/heads" in line for line in audit["data"]["notCovered"])
        assert "outsideFrom" not in audit["data"]
