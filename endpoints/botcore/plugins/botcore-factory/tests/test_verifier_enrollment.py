"""Independent acquisition evidence with the real offline reservation harness."""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from dataclasses import asdict, replace

import pytest
from test_gateway_reservations import Harness, _selection

from botcore_factory.gateway.admission import AdmissionTrustAnchor, epoch_ns
from botcore_factory.gateway.enrollment import EnrolledVerification


@pytest.fixture(params=["proposal", "implementation"])
def acquisition(request, tmp_path):
    return _acquisition(tmp_path, request.param, membership="4128,4129")


def _acquisition(tmp_path, scope, *, membership=None, omit=False):
    h = Harness(tmp_path, issues=[Harness._open_issue(4128), Harness._open_issue(4129)])
    target = dict(number=4128, scope=scope, revision="rev-1")
    if membership is not None:
        target["membership"] = membership
    receipt = h.call(h.foreman_a, "issue-reserve", **target, ttl_seconds=600)["data"]["receipt"]
    selected = _selection(
        receipt, scope=scope, purpose=scope, revision="rev-1", membership=membership
    )
    now = epoch_ns(h.clock())
    grant = dict(
        id="selection",
        authority="execute-exact-step",
        deliverable="step",
        deferred=False,
        issuedNs=now,
        validUntilNs=now + 60_000_000_000,
    )
    binding = dict(
        grant=grant,
        selected=asdict(selected),
        receipt=receipt,
        caller=deepcopy(receipt["holder"]),
        maxEvidenceAgeSeconds=30,
    )
    if omit:
        del binding["selected"]["membership"]
    choice = dict(
        id="selection", issue=4128, revision="rev-1", action="repair", run="26", generation=3
    )
    valid = dict(observedAt=now // 1_000_000, validUntil=now // 1_000_000 + 90_000)
    source = dict(environment="offline", thread="source", turn=0)
    fence = dict(
        **choice, attempt="attempt", registrar="registrar", begun=False, coverageGeneration=2
    )
    selection = dict(**choice, **valid, lane="main", issuer="issuer", source=source, fence=fence)
    coverage = dict(
        **valid,
        complete=True,
        includesDirect=True,
        issuer="issuer",
        active=[],
        released=[],
        generation=2,
        source=dict(source, turn=1),
        watermark=dict(repo=selected.repo, epoch="base", sequence=1),
    )
    reserved = dict(
        repo=selected.repo,
        lane="main",
        selection=selection,
        coverage=coverage,
        priority="factory",
        state="reserved",
        generation=3,
        coverageGeneration=2,
        beginAccepted=False,
    )
    enrollment = dict(binding=deepcopy(binding), reserved=reserved)
    trust = AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")

    def begin(current=lambda: enrollment):
        return EnrolledVerification(trust, binding, current=current, clock=h.clock)

    def reply(attempt, caller=None):
        return h.call(
            caller or h.foreman_a,
            "issue-reservation-verify",
            **target,
            receipt=receipt,
            challenge=attempt.ticket.challenge,
            max_evidence_age_seconds=30,
        )

    return h, enrollment, begin, reply


@pytest.mark.parametrize("refuse", [False, True])
def test_one_result_identifies_its_consumed_ticket(acquisition, refuse):
    h, _, begin, reply = acquisition
    a, b = begin(), begin()
    if refuse:
        h.edit_world(lambda w: w["issues"][0].update(state="closed"))
    first, second = reply(a), reply(b)
    x = a.verify(a.ticket, first)
    y = b.verify(b.ticket, second)
    assert x and y and x.verdict == y.verdict
    assert x.challenge == a.ticket.challenge != y.challenge == b.ticket.challenge
    assert x.proof_signature != y.proof_signature
    assert x.verdict.authorized is not refuse
    if refuse:
        assert x.verdict.details["proofAuthenticated"] is True
    else:
        assert set(x.verdict.details) == {"keyId", "checkedAt", "generation"}
    assert x.challenge not in repr(x.verdict) and x.proof_signature not in repr(x.verdict)
    assert a.verify(a.ticket, first) is None
    assert b.verify(b.ticket, second) is None


@pytest.mark.parametrize("swap", ["ticket", "time", "reply", "proof", "outer", "signature"])
def test_swaps_spend_the_attempt_without_correlation(acquisition, swap):
    _, _, begin, reply = acquisition
    a, b = begin(), begin()
    original, other = reply(a), reply(b)
    ticket, changed = a.ticket, deepcopy(original)
    if swap == "ticket":
        ticket = b.ticket
    elif swap == "time":
        ticket = replace(ticket, started_ns=ticket.started_ns + 1)
    elif swap == "reply":
        changed = other
    elif swap == "proof":
        changed["data"]["admissionProof"] = other["data"]["admissionProof"]
    elif swap == "outer":
        changed["data"]["ownership"]["observedAt"] = "2001-01-01T00:00:00Z"
    else:
        changed["data"]["admissionProof"]["signature"] = "0" * 64
    assert a.verify(ticket, changed) is None
    assert a.verify(a.ticket, original) is None
    assert b.verify(b.ticket, other).verdict.authorized


@pytest.mark.parametrize(
    "path",
    [
        "binding.caller.actor",
        "binding.receipt.generation",
        "binding.selected.holder.tokenId",
        "binding.grant.deliverable",
        "binding.selected.revision",
        "binding.selected.membership",
        "reserved.selection.id",
        "reserved.coverage.generation",
        "reserved.selection.fence.registrar",
        "reserved.selection.fence.attempt",
        "reserved.coverage.watermark.sequence",
    ],
)
def test_enrollment_must_still_be_current(acquisition, path):
    _, enrollment, begin, reply = acquisition
    a = begin()
    response = reply(a)
    node = enrollment
    *parents, key = path.split(".")
    for parent in parents:
        node = node[parent]
    node[key] = "changed"
    assert a.verify(a.ticket, response) is None


def test_mutation_while_reading_authority(acquisition):
    _, enrollment, begin, reply = acquisition
    response = {}

    def current():
        if response:
            response["data"]["admissionProof"]["signature"] = "0" * 64
        return enrollment

    a = begin(current)
    response.update(reply(a))
    assert a.verify(a.ticket, response) is None


def test_withdrawal_or_expiry_cannot_be_replayed(acquisition):
    h, enrollment, begin, reply = acquisition
    reader = [enrollment]
    a = begin(lambda: reader[0])
    original = reply(a)
    reader[0] = None
    assert a.verify(a.ticket, original) is None
    reader[0] = enrollment
    assert a.verify(a.ticket, original) is None
    b = begin()
    response = reply(b)
    h.clock.advance(seconds=60)
    assert b.verify(b.ticket, response) is None


def test_one_concurrent_consumer(acquisition):
    _, _, begin, reply = acquisition
    a = begin()
    response = reply(a)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: a.verify(a.ticket, response), range(2)))
    assert sum(r is not None for r in results) == 1


@pytest.mark.parametrize("change", ["withdrawn", "overlap", "generation", "step", "begun"])
def test_no_challenge_for_incompatible_initial_enrollment(acquisition, change):
    _, enrollment, begin, _ = acquisition
    reserved = enrollment["reserved"]
    if change == "overlap":
        reserved["coverage"]["active"] = [{"issues": [4129]}]
    elif change == "generation":
        reserved["coverageGeneration"] = True
    elif change == "step":
        enrollment["binding"]["grant"]["deliverable"] = "other"
    elif change == "begun":
        reserved["selection"]["fence"]["begun"] = True
    with pytest.raises(ValueError):
        begin(lambda: None if change == "withdrawn" else enrollment)


def test_late_reader_cannot_extend_ownership_evidence(acquisition):
    h, enrollment, begin, reply = acquisition

    def current():
        h.clock.advance(seconds=16)
        return enrollment

    a = begin(current)
    response = reply(a)
    h.clock.advance(seconds=15)
    assert a.verify(a.ticket, response) is None


def test_refusal_cannot_be_substituted_or_wrapped_as_success(acquisition):
    h, _, begin, reply = acquisition
    a, b, c = begin(), begin(), begin()
    h.edit_world(lambda w: w["issues"][0].update(state="closed"))
    first, second, third = reply(a), reply(b), reply(c)
    assert a.verify(a.ticket, second) is None
    second["error"]["code"] = "OTHER"
    assert b.verify(b.ticket, second) is None
    third["data"] = {"admitted": True}
    assert c.verify(c.ticket, third) is None
    assert a.verify(a.ticket, first) is None


@pytest.mark.parametrize("field,value", [("number", 4129), ("admitted", True)])
def test_contradictory_refusal_details_consume_the_attempt(acquisition, field, value):
    h, _, begin, reply = acquisition
    a = begin()
    h.edit_world(lambda w: w["issues"][0].update(state="closed"))
    original = reply(a)
    assert original["error"]["details"]["number"] == 4128
    changed = deepcopy(original)
    changed["error"]["details"][field] = value
    assert a.verify(a.ticket, changed) is None
    assert a.verify(a.ticket, original) is None


@pytest.mark.parametrize("route", ["lane", "owner"])
@pytest.mark.parametrize("refuse", [False, True])
def test_exact_delegated_caller(acquisition, route, refuse):
    h, enrollment, _, _ = acquisition
    binding = enrollment["binding"]
    binding["caller"] = dict(route="lane", actor=h.lane.actor, tokenId=h.lane.id)
    attempt = EnrolledVerification(
        AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key"),
        deepcopy(binding),
        current=lambda: enrollment,
        clock=h.clock,
    )
    selected = binding["selected"]
    if refuse:
        h.edit_world(lambda w: w["issues"][0].update(state="closed"))
    response = h.call(
        getattr(h, route),
        "issue-reservation-verify",
        number=selected["number"],
        scope=selected["scope"],
        revision=selected["revision"],
        membership=selected["membership"],
        expected_holder=selected["holder"],
        receipt=binding["receipt"],
        challenge=attempt.ticket.challenge,
        max_evidence_age_seconds=30,
    )
    assert response["success"] is not refuse
    pair = attempt.verify(attempt.ticket, response)
    if route == "lane":
        assert pair and pair.verdict.authorized is not refuse
        if refuse:
            assert pair.verdict.details["proofAuthenticated"] is True
    else:
        assert pair is None
    assert attempt.verify(attempt.ticket, response) is None


@pytest.mark.parametrize("omit", [True, False])
@pytest.mark.parametrize("scope", ["proposal", "implementation"])
def test_single_issue_with_absent_or_null_membership(tmp_path, scope, omit):
    _, enrollment, begin, reply = _acquisition(tmp_path, scope, omit=omit)
    assert "membership" not in enrollment["binding"]["receipt"]
    a = begin()
    response = reply(a)
    pair = a.verify(a.ticket, response)
    assert pair and pair.verdict.authorized
    assert a.verify(a.ticket, response) is None


def test_authenticated_refusal_for_another_caller_cannot_pair(acquisition):
    h, _, begin, reply = acquisition
    a = begin()
    wrong = reply(a, h.foreman_b)
    assert wrong["error"]["code"] == "RECEIPT_MISMATCH"
    proof = wrong["error"]["details"]["admissionProof"]
    trust = AdmissionTrustAnchor.from_key_file(h.data_dir / "reservation.key")
    assert trust.verify_signature(proof) == (True, "OK")
    assert proof["challenge"] == a.ticket.challenge
    assert a.verify(a.ticket, wrong) is None
    assert a.verify(a.ticket, reply(a)) is None
