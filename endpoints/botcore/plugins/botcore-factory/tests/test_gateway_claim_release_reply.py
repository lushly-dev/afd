"""Losing a release reply cannot preserve positive current evidence."""

from test_gateway_claim_outcome import COMMAND, committed, install
from test_gateway_claim_outcome import h as h
from test_gateway_reservations import code

from botcore_factory.gateway.github import GitHubUnavailable


def test_release_sent_before_lost_reply(h, monkeypatch):
    args = committed(h)
    old = h.github_path.read_bytes()
    h.clock.advance(seconds=2)
    post = h.github.add_comment

    def lose(*values):
        post(*values)
        raise GitHubUnavailable("reply lost", sent=True)

    with monkeypatch.context() as patch:
        patch.setattr(h.github, "add_comment", lose)
        result = h.call(
            h.foreman_a, "issue-release", number=4129, holder=args["holder"], reason="done"
        )
        assert not result["success"]
    assert h.github_path.read_bytes() != old
    h.restart()
    install(h)
    h.github_path.write_bytes(old)
    h.raw_github.refresh()
    assert h.call(h.foreman_a, COMMAND, **args)["data"] == {"history": "confirmed", "ownership": []}
    renewal = h.call(h.foreman_b, "issue-claim", numbers=[4129], holder=args["holder"])
    assert code(renewal) == "CLAIM_NOT_YOURS"
