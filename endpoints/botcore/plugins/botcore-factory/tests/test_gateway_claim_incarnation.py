"""A delayed snapshot cannot authenticate a later claim by the same holder."""

from test_gateway_claim_outcome import COMMAND, authorized, install
from test_gateway_claim_outcome import h as h


def test_subsequent_claim_same_holder_and_expiry(h):
    args = authorized(h, hours=24.0)
    first = h.call(h.foreman_a, "issue-claim", **args)["data"]["claims"][1]
    old = h.github_path.read_bytes()
    h.clock.advance(hours=1)
    holder = args["holder"]
    assert h.call(h.foreman_a, "issue-release", number=4129, holder=holder, reason="done")[
        "success"
    ]
    other = h.call(h.foreman_a, "issue-claim", numbers=[4129], holder=holder, lease_hours=23)[
        "data"
    ]["claims"][0]
    assert other["leaseUntil"] == first["leaseUntil"]
    h.restart()
    install(h)
    current = h.call(h.foreman_a, COMMAND, **args)["data"]
    assert [m["state"] for m in current["ownership"]] == ["matching", "changed-rival"]
    h.github_path.write_bytes(old)
    h.raw_github.refresh()
    assert h.call(h.foreman_a, COMMAND, **args)["data"] == {"history": "confirmed", "ownership": []}
