"""Reject contradictory lease and slot records."""

from copy import deepcopy

import pytest
from test_gateway_claim_outcome import COMMAND, authorized, committed, install
from test_gateway_claim_outcome import h as h

from botcore_factory.gateway import claim_commit


@pytest.mark.parametrize("change", ["early", "wrong-binding"])
def test_inconsistent_durable_evidence_cannot_confirm(h, monkeypatch, change):
    from botcore_factory.gateway import reservations

    if change == "early":
        args = committed(h)
        row = h.state.get(claim_commit.JOURNAL)["try-1"]
        h.state.put(claim_commit.JOURNAL, {"try-1": {**row, "until": "2020-01-01T00:00:00Z"}})
    else:
        args = authorized(h)
        monkeypatch.setattr(claim_commit, "finish", lambda *_: None)
        h.call(h.foreman_a, "issue-claim", **args)
        slots = deepcopy(h.state.get(reservations.STATE_KEY))
        next(iter(slots.values()))["active"]["revision"] = "other"
        h.state.put(reservations.STATE_KEY, slots)
        install(h)
    assert h.call(h.foreman_a, COMMAND, **args)["data"] == {"history": "unknown", "ownership": []}
