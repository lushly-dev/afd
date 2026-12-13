"""Keep the ownership read distinct from the later admission decision (#5018)."""

from datetime import timedelta

import pytest
from test_gateway_reservations import START, Harness, _selection

from botcore_factory.gateway.admission import (
    AdmissionTrustAnchor,
    ReservationAdmissionVerifier,
    epoch_ns,
    parse_time_ns,
)


@pytest.mark.parametrize(
    ("read_us", "upstream", "inside"),
    [
        (0, None, False),
        (1_000, None, True),
        (1_001, None, True),
        (2_000, None, True),
        (2_001, None, False),
        (3_000, None, False),
        (1_500, "2026-12-12T10:00:00.000999999Z", False),
    ],
)
def test_ownership_observation_preserves_read_time(
    tmp_path, monkeypatch, read_us, upstream, inside
):
    h = Harness(tmp_path, issues=[Harness._open_issue(4128)])
    args = {"number": 4128, "scope": "proposal"}
    receipt = h.call(h.foreman_a, "issue-reserve", **args)["data"]["receipt"]
    key = (h.data_dir / "reservation.key").read_bytes()
    verifier = ReservationAdmissionVerifier(AdmissionTrustAnchor.from_key_bytes(key))
    h.clock.current = START + timedelta(microseconds=read_us)
    ticket = verifier.begin(_selection(receipt), receipt=receipt, started_at=h.clock())
    original = h.github.issue

    def delayed_read(*args, **kwargs):
        issue = original(*args, **kwargs)
        assert "observedAt" not in issue
        h.clock.advance(microseconds=500)
        return issue if upstream is None else {**issue, "observedAt": upstream}

    monkeypatch.setattr(h.github, "issue", delayed_read)
    reply = h.call(
        h.foreman_a, "issue-reservation-verify", **args, receipt=receipt, challenge=ticket.challenge
    )
    assert reply["success"], reply
    data = reply["data"]
    observed = data["ownership"]["observedAt"]
    assert data["admissionProof"]["result"]["ownership"]["observedAt"] == observed
    assert parse_time_ns(data["checkedAt"]) == epoch_ns(START) + (read_us + 500) * 1_000
    if upstream is not None:
        assert observed == upstream
    else:
        assert parse_time_ns(observed) == epoch_ns(START) + read_us * 1_000

    # Compare the emitted value against the independent [.001Z, .002Z] consumer window.
    offset_ns = parse_time_ns(observed) - epoch_ns(START)
    assert (1_000_000 <= offset_ns <= 2_000_000) is inside
