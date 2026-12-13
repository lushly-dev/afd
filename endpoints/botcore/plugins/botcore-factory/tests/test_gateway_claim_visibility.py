"""Delayed visibility cannot prove the end of a lease."""

import pytest
from test_gateway_claim_outcome import COMMAND, committed
from test_gateway_claim_outcome import h as h


@pytest.mark.parametrize("previous", [False, True])
def test_no_current_marker_and_no_label_is_not_a_release(h, previous):
    if previous:
        holder = {"branch": "fix/authorized", "machine": "shadow-1"}
        assert h.call(h.foreman_a, "issue-claim", numbers=[4129], holder=holder)["success"]
        assert h.call(h.foreman_a, "issue-release", number=4129, holder=holder, reason="done")[
            "success"
        ]
        h.clock.advance(seconds=5)
    old = h.github_path.read_bytes()
    args = committed(h)
    h.github_path.write_bytes(old)
    h.raw_github.refresh()
    assert h.call(h.foreman_a, COMMAND, **args)["data"] == {"history": "confirmed", "ownership": []}
