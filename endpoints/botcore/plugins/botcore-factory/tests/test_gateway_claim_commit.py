"""Commit-time exclusion through the ordinary gateway commands (#5071)."""

import pytest
from test_gateway_reservations import Harness, code


@pytest.fixture
def gateway(tmp_path):
    return Harness(tmp_path, issues=[Harness._open_issue(n) for n in (4128, 4129, 4130)])


RIVAL = {"branch": "fix/rival", "machine": "shadow-2"}


@pytest.mark.parametrize("scope", ["proposal", "implementation"])
def test_verified_reservation_blocks_ordinary_claim_before_any_batch_write(gateway, scope):
    h = gateway
    args = dict(number=4128, scope=scope, revision="rev-1", membership="4128")
    receipt = h.call(h.foreman_a, "issue-reserve", **args)["data"]["receipt"]
    verified = h.call(h.foreman_a, "issue-reservation-verify", **args, receipt=receipt)
    assert verified["success"] and verified["data"]["admitted"]
    before = h.github_path.read_bytes()
    other = h.call(h.foreman_b, "issue-claim", numbers=[4129, 4128], holder=RIVAL)
    assert code(other) == "RESERVATION_CONFLICT", other
    assert h.github_path.read_bytes() == before


def reserved(h, scope="proposal"):
    from botcore_factory.gateway.admission import receipt_digest

    result = h.call(
        h.foreman_a,
        "issue-reserve",
        number=4128,
        scope=scope,
        revision="rev-1",
        membership="4128,4129",
    )
    assert result["success"], result
    receipt = result["data"]["receipt"]
    args = dict(
        numbers=[4128, 4129],
        holder={"branch": "fix/auth", "machine": "shadow-1"},
        attempt="try-1",
        reservation=receipt,
    )
    h.state.put(
        "claimGrants",
        {
            "try-1": {
                "binding": {
                    "attempt": "try-1",
                    "caller": receipt["holder"],
                    "repo": receipt["repo"],
                    "numbers": [4128, 4129],
                    "holder": dict(args["holder"]),
                    "hours": None,
                    "receiptDigest": receipt_digest(receipt),
                },
                "validUntil": receipt["expiresAt"],
            }
        },
    )
    return args


@pytest.mark.parametrize("scope", ["proposal", "implementation"])
def test_only_bound_attempt_converts_once(gateway, scope):
    h = gateway
    args = reserved(h, scope)
    before = h.github_path.read_bytes()
    for change in (
        {"holder": RIVAL},
        {"attempt": "other"},
        {"lease_hours": 10},
        {"numbers": [4129]},
        {"numbers": [4128, 4129, 4130]},
        {"reservation": {**args["reservation"], "revision": "rev-2"}},
        {"reservation": {**args["reservation"], "generation": 2}},
    ):
        reply = h.call(h.foreman_a, "issue-claim", **{**args, **change})
        assert code(reply) in ("CLAIM_NOT_AUTHORIZED", "RESERVATION_CONFLICT"), reply
    assert code(h.call(h.foreman_b, "issue-claim", **args)) == "CLAIM_NOT_AUTHORIZED"
    assert h.github_path.read_bytes() == before
    h.restart()
    reply = h.call(h.foreman_a, "issue-claim", **args)
    assert reply["success"], reply
    assert [row["number"] for row in reply["data"]["claims"]] == args["numbers"]
    h.restart()
    after = h.github_path.read_bytes()
    assert code(h.call(h.foreman_a, "issue-claim", **args)) == "CLAIM_REPLAY"
    assert h.github_path.read_bytes() == after


@pytest.mark.parametrize("scope", ["proposal", "implementation"])
def test_claim_first_blocks_reserving_secondary_member(gateway, scope):
    h = gateway
    assert h.call(h.foreman_b, "issue-claim", numbers=[4129], holder=RIVAL)["success"]
    reply = h.call(
        h.foreman_a,
        "issue-reserve",
        number=4128,
        scope=scope,
        revision="rev-1",
        membership="4128,4129",
    )
    assert not reply["success"], reply
    assert h.call(h.foreman_a, "issue-reserve", number=4130, scope=scope)["success"]


def test_lost_finish_reconciles_only_matching_attempt_without_new_writes(gateway, monkeypatch):
    from botcore_factory.gateway import claim_commit

    h = gateway
    args = reserved(h)

    def fail(*_):
        raise OSError("lost finish")

    with monkeypatch.context() as patch:
        patch.setattr(claim_commit, "finish", fail)
        assert not h.call(h.foreman_a, "issue-claim", **args)["success"]
    h.restart()
    before = h.github_path.read_bytes()
    assert (
        code(h.call(h.foreman_a, "issue-claim", **{**args, "holder": RIVAL}))
        == "CLAIM_NOT_AUTHORIZED"
    )
    result = h.call(h.foreman_a, "issue-claim", **args)
    assert result["success"] and result["data"]["reconciled"], result
    assert h.github_path.read_bytes() == before
    assert code(h.call(h.foreman_a, "issue-claim", **args)) == "CLAIM_REPLAY"


def test_partial_write_held_after_expiry_and_restart(gateway, monkeypatch):
    h = gateway
    args = reserved(h)
    original = h.github.add_comment

    def interrupt(repo, number, body):
        if number == 4129:
            raise OSError("interrupted")
        return original(repo, number, body)

    with monkeypatch.context() as patch:
        patch.setattr(h.github, "add_comment", interrupt)
        assert not h.call(h.foreman_a, "issue-claim", **args)["success"]
    h.clock.advance(hours=30)
    h.restart()
    before = h.github_path.read_bytes()
    for cmd, kwargs in [
        ("issue-claim", args),
        ("issue-claim", dict(numbers=[4130, 4129], holder=RIVAL)),
        ("issue-reserve", dict(number=4129, scope="proposal")),
        ("issue-reservation-release", dict(number=4128)),
        ("issue-release", dict(number=4128, holder=args["holder"], reason="abandoned")),
    ]:
        result = h.call(h.foreman_a, cmd, **kwargs)
        assert code(result) == "CLAIM_UNCERTAIN", result
    assert h.github_path.read_bytes() == before
    assert h.call(h.foreman_b, "issue-claim", numbers=[4130], holder=RIVAL)["success"]


@pytest.mark.parametrize("scope", ["proposal", "implementation"])
def test_concurrent_reservation_and_batch_have_one_winner(gateway, scope):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    h = gateway
    barrier = Barrier(2)

    def compete(token, cmd, **kwargs):
        barrier.wait(timeout=10)
        return h.call(token, cmd, **kwargs)

    with ThreadPoolExecutor(max_workers=2) as pool:
        reserve = pool.submit(
            compete,
            h.foreman_a,
            "issue-reserve",
            number=4128,
            scope=scope,
            revision="rev-1",
            membership="4128,4129",
        )
        claim = pool.submit(compete, h.foreman_b, "issue-claim", numbers=[4130, 4129], holder=RIVAL)
        results = [reserve.result(), claim.result()]
    assert sum(r["success"] for r in results) == 1, results
    if results[0]["success"]:
        assert code(results[1]) == "RESERVATION_CONFLICT"
        assert h.call(h.foreman_b, "issue-claim", numbers=[4130], holder=RIVAL)["success"]


@pytest.mark.parametrize("end", ["release", "expiry"])
def test_end_restores_availability_without_reusing_authority(gateway, end):
    h = gateway
    args = reserved(h)
    if end == "release":
        assert h.call(h.foreman_a, "issue-reservation-release", number=4128)["success"]
    else:
        h.clock.advance(hours=24)
    assert not h.call(h.foreman_a, "issue-claim", **args)["success"]
    assert h.call(h.foreman_b, "issue-claim", numbers=[4129], holder=RIVAL)["success"]


@pytest.mark.parametrize("change", ["expired", "revoke", "secondary", "forgery", "missing"])
def test_no_effect_when_authority_or_secondary_ownership_changes(gateway, change):
    from botcore_factory.gateway.admission import receipt_digest

    h = gateway
    args = reserved(h)
    grant = h.state.get("claimGrants")["try-1"]
    if change == "expired":
        h.state.put(
            "claimGrants", {"try-1": {**grant, "validUntil": args["reservation"]["issuedAt"]}}
        )
    elif change == "revoke":
        h.store.revoke(h.foreman_a.id)
    elif change == "secondary":
        h.edit_world(
            lambda d: next(i for i in d["issues"] if i["number"] == 4129).update(
                labels=["status:deferred"]
            )
        )
    elif change == "forgery":
        args["reservation"]["signature"] = "0" * 64
        # Even enrollment of an exact request cannot replace receipt authentication.
        h.state.put(
            "claimGrants",
            {
                "try-1": {
                    **grant,
                    "binding": {
                        **grant["binding"],
                        "receiptDigest": receipt_digest(args["reservation"]),
                    },
                }
            },
        )
    else:
        h.state.put("claimGrants", {})
    before = h.github_path.read_bytes()
    count = len(h.state.get("writes"))
    reply = h.call(h.foreman_a, "issue-claim", **args)
    assert not reply["success"], reply
    assert h.github_path.read_bytes() == before
    assert len(h.state.get("writes")) == count
    assert not h.state.get("claimTransitions")


def test_simultaneous_conversions_cannot_duplicate_a_commit(gateway):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    h = gateway
    args = reserved(h)
    barrier = Barrier(2)

    def commit():
        barrier.wait(timeout=10)
        return h.call(h.foreman_a, "issue-claim", **args)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(commit) for _ in range(2)]
        results = [f.result() for f in futures]
    assert sum(r["success"] for r in results) == 1
    assert {code(r) for r in results} == {None, "CLAIM_REPLAY"}


def test_disjoint_batches_use_separate_grants_even_while_reserved(gateway):
    h = gateway
    reserved(h)
    other = h.call(h.foreman_b, "issue-reserve", number=4130, scope="proposal")
    assert other["success"]
    conflict = h.call(h.foreman_b, "issue-reserve", number=4129, scope="proposal")
    assert code(conflict) == "RESERVATION_CONFLICT"
    assert (
        code(h.call(h.session_a, "issue-claim", numbers=[4129], holder=RIVAL))
        == "RESERVATION_CONFLICT"
    )


def test_delayed_ordinary_marker_excludes_reservation_across_restart(gateway, monkeypatch):
    from botcore_factory.gateway.github import GitHubUnavailable

    h = gateway
    dispatch = []

    def delayed(*args):
        dispatch.append(args)
        raise GitHubUnavailable("reply lost", sent=True)

    with monkeypatch.context() as patch:
        patch.setattr(h.github, "add_comment", delayed)
        assert (
            code(h.call(h.foreman_b, "issue-claim", numbers=[4129], holder=RIVAL))
            == "GITHUB_UNAVAILABLE"
        )
    h.restart()
    for n in range(2):
        reply = h.call(
            h.foreman_a,
            "issue-reserve",
            number=4128,
            scope="proposal",
            membership="4128,4129",
            revision="rev-1",
        )
        assert code(reply) == "CLAIM_UNCERTAIN", reply
        if not n:
            assert (
                code(h.call(h.foreman_b, "issue-claim", numbers=[4129], holder=RIVAL))
                == "CLAIM_UNCERTAIN"
            )
            h.github.add_comment(*dispatch[0])
    result = h.call(h.foreman_b, "issue-claim", numbers=[4129], holder=RIVAL)
    assert result["success"] and result["data"]["reconciled"]
    assert not h.call(h.foreman_a, "issue-reserve", number=4129, scope="proposal")["success"]
    assert h.call(h.foreman_a, "issue-reserve", number=4130, scope="implementation")["success"]


@pytest.mark.parametrize("during", ["reserve", "commit", "reconcile"])
def test_combined_evidence_age_limit(gateway, monkeypatch, during):
    from botcore_factory.gateway import reservations

    h = gateway
    if during != "reserve":
        args = reserved(h)
    original = reservations._inspect_ownership

    def slow(*args, **kwargs):
        result = original(*args, **kwargs)
        if during != "reconcile" or h.state.get("claimTransitions"):
            h.clock.advance(milliseconds=750)
        return (*result[:-1], 1)

    monkeypatch.setattr(reservations, "_inspect_ownership", slow)
    before = h.github_path.read_bytes()
    if during == "reserve":
        result = h.call(
            h.foreman_a,
            "issue-reserve",
            number=4128,
            scope="implementation",
            membership="4128,4129",
            revision="rev-1",
        )
    else:
        result = h.call(h.foreman_a, "issue-claim", **args)
    assert code(result) == "OWNERSHIP_EVIDENCE_STALE", result
    if during != "reconcile":
        assert before == h.github_path.read_bytes()
    else:
        assert h.state.get("claimTransitions")["try-1"]["state"] == "pending"


def test_budget_and_intent_are_atomic(gateway, monkeypatch):
    h = gateway
    args = reserved(h)
    before = h.state.get("writes")
    original = h.state.put_many

    def fault(updates):
        if "claimTransitions" in updates:
            raise OSError("failed to persist intent")
        original(updates)

    monkeypatch.setattr(h.state, "put_many", fault)
    assert not h.call(h.foreman_a, "issue-claim", **args)["success"]
    h.restart()
    assert h.state.get("writes") == before
    assert not h.state.get("claimTransitions")


@pytest.mark.parametrize("tiny", [True, False])
def test_serialized_or_elapsed_lease_cannot_commit(gateway, monkeypatch, tiny):
    h = gateway
    args = reserved(h)
    hours = 0.00001 if tiny else 1
    args["lease_hours"] = hours
    grant = h.state.get("claimGrants")["try-1"]
    h.state.put(
        "claimGrants", {"try-1": {**grant, "binding": {**grant["binding"], "hours": float(hours)}}}
    )
    original = h.github.add_comment

    def slow(*args):
        result = original(*args)
        h.clock.advance(hours=1)
        return result

    monkeypatch.setattr(h.github, "add_comment", slow)
    before = h.github_path.read_bytes()
    result = h.call(h.foreman_a, "issue-claim", **args)
    if tiny:
        assert code(result) == "CLAIM_EXPIRED"
        assert before == h.github_path.read_bytes()
    else:
        assert code(result) == "CLAIM_UNCERTAIN"
        assert h.state.get("claimTransitions")["try-1"]["state"] == "pending"


def test_secondary_read_reports_covering_reservation(gateway):
    h = gateway
    args = reserved(h)
    result = h.call(h.foreman_b, "issue-reservation-get", number=4129)
    assert result["data"]["status"] == "active", result
    assert result["data"]["reservation"]["id"] == args["reservation"]["id"]
    assert "signature" not in str(result)


def test_invalid_ttl_does_not_read_secondary_ownership(gateway, monkeypatch):
    h = gateway
    reads = []

    def unexpected(*args):
        reads.append(args)
        raise AssertionError("unexpected issue read")

    monkeypatch.setattr(h.github, "issue", unexpected)
    reply = h.call(
        h.foreman_a,
        "issue-reserve",
        number=4128,
        scope="implementation",
        ttl_seconds=4000,
        revision="rev-1",
        membership="4128,4129",
    )
    assert code(reply) == "VALIDATION_ERROR", reply
    assert not reads


@pytest.mark.parametrize("failed_number", [4128, 4129])
def test_definitely_unsent_only_releases_before_first_marker(gateway, monkeypatch, failed_number):
    from botcore_factory.gateway.github import GitHubUnavailable

    h = gateway
    original = h.github.add_comment

    def reject(repo, number, body):
        if number == failed_number:
            raise GitHubUnavailable("not sent", sent=False)
        return original(repo, number, body)

    with monkeypatch.context() as patch:
        patch.setattr(h.github, "add_comment", reject)
        reply = h.call(h.foreman_b, "issue-claim", numbers=[4128, 4129], holder=RIVAL)
        assert code(reply) == "GITHUB_UNAVAILABLE"
    h.restart()
    result = h.call(h.foreman_a, "issue-reserve", number=4129, scope="proposal")
    if failed_number == 4128:
        assert result["success"], result
        assert not h.state.get("claimMakers")
    else:
        assert code(result) == "CLAIM_UNCERTAIN"


def test_ordinary_recovery_stays_pending_when_lease_lapses_during_status_swap(gateway, monkeypatch):
    from botcore_factory.gateway.github import GitHubUnavailable

    h = gateway
    args = dict(numbers=[4129], holder=RIVAL)
    post = h.github.add_comment

    def lost(*args):
        post(*args)
        raise GitHubUnavailable("reply lost", sent=True)

    with monkeypatch.context() as patch:
        patch.setattr(h.github, "add_comment", lost)
        assert code(h.call(h.foreman_b, "issue-claim", **args)) == "GITHUB_UNAVAILABLE"
    h.restart()
    label = h.github.add_labels

    def slow(*args):
        result = label(*args)
        h.clock.advance(hours=24)
        return result

    monkeypatch.setattr(h.github, "add_labels", slow)
    assert code(h.call(h.foreman_b, "issue-claim", **args)) == "CLAIM_UNCERTAIN"
    h.restart()
    assert (
        code(h.call(h.foreman_a, "issue-reserve", number=4129, scope="proposal"))
        == "CLAIM_UNCERTAIN"
    )
