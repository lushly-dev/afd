"""A competing delivery or withdrawn acceptance precludes a match."""

import pytest
from test_gateway_claim_outcome import COMMAND, committed
from test_gateway_claim_outcome import h as h


@pytest.mark.parametrize("state", ["open", "merged", "outside"])
def test_conflicting_evidence_precludes_matching(h, state, monkeypatch):
    from botcore_factory.gateway import reservations

    args = committed(h)
    if state == "outside":
        monkeypatch.setattr(reservations, "unaccepted", lambda *_: "withdrawn")
    else:
        h.edit_world(
            lambda d: d["pullRequests"].append(
                {"number": 77, "head": "d" * 40, "state": state, "closes": [4129]}
            )
        )
    data = h.call(h.foreman_a, COMMAND, **args)["data"]
    assert data == {"history": "confirmed", "ownership": []}
