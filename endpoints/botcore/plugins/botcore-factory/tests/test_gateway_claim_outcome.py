"""Compare a lost claim reply through the real, isolated gateway host."""

from copy import deepcopy

import pytest
from botcore.context import ExecutionContext
from test_gateway_reservations import REPO, Harness, _selection, code

from botcore_factory.gateway import claim_commit
from botcore_factory.gateway.admission import (
    AdmissionTrustAnchor,
    ReservationAdmissionVerifier,
    receipt_digest,
)
from botcore_factory.gateway.hosts import build_gateway_host

COMMAND = "issue-claim-outcome"


@pytest.fixture
def h(tmp_path):
    return Harness(tmp_path, issues=[Harness._open_issue(n) for n in (4128, 4129, 4130)])


def install(h, reader=None, route="foreman"):
    h.hosts[route] = build_gateway_host(
        route,
        ExecutionContext(h.data_dir, profile="remote-caller"),
        github=h.github,
        config=h.config,
        state=h.state,
        clock=h.clock,
        claim_reader=reader or (lambda *_: h.read_grant),
    )


def authorized(
    h,
    scope="proposal",
    membership="4128,4129",
    *,
    omit=False,
    requested=None,
    hours=None,
    token=None,
):
    token = token or h.foreman_a
    selection = dict(number=4128, scope=scope, revision="rev-1", membership=membership)
    if omit:
        selection.pop("membership")
    receipt = h.call(token, "issue-reserve", **selection)["data"]["receipt"]
    selected = _selection(
        receipt, scope=scope, purpose=scope, revision="rev-1", membership=membership
    )
    key = (h.data_dir / "reservation.key").read_bytes()
    verifier = ReservationAdmissionVerifier(AdmissionTrustAnchor.from_key_bytes(key))
    ticket = verifier.begin(selected, receipt=receipt, started_at=h.clock())
    reply = h.call(
        token,
        "issue-reservation-verify",
        **selection,
        receipt=receipt,
        challenge=ticket.challenge,
    )
    assert verifier.verify(ticket, reply, finished_at=h.clock()).authorized
    numbers = [int(n) for n in membership.split(",")] if membership is not None else requested
    holder = {"branch": "fix/authorized", "machine": "shadow-1"}
    args = dict(
        lease_hours=hours, numbers=numbers, holder=holder, attempt="try-1", reservation=receipt
    )
    binding = dict(
        repo=REPO,
        caller=receipt["holder"],
        attempt="try-1",
        holder=holder,
        numbers=numbers,
        hours=hours,
        receiptDigest=receipt_digest(receipt),
    )
    h.state.put(
        "claimGrants", {"try-1": {"binding": deepcopy(binding), "validUntil": receipt["expiresAt"]}}
    )
    h.read_grant = {"binding": deepcopy(binding), "validUntil": "2030-01-01T00:00:00Z"}
    return args


@pytest.mark.parametrize("scope", ["proposal", "implementation"])
@pytest.mark.parametrize("membership", ["4128", "4128,4129"])
def test_lost_reply_after_restart(h, scope, membership):
    args = authorized(h, scope, membership)
    assert h.call(h.foreman_a, "issue-claim", **args)["success"]
    h.restart()
    install(h)
    before = snapshot(h)
    answer = h.call(h.foreman_a, COMMAND, **args)
    assert answer["success"], code(answer)
    assert answer["data"]["history"] == "confirmed"
    assert [m["issue"] for m in answer["data"]["ownership"]] == args["numbers"]
    assert all(m["state"] == "matching" for m in answer["data"]["ownership"])

    assert set(answer["data"]) == {"history", "ownership"}
    assert all(
        set(m) == {"issue", "state", "observedAt", "validUntil"}
        and m["observedAt"] < m["validUntil"]
        for m in answer["data"]["ownership"]
    )
    assert h.call(h.foreman_a, COMMAND, **args) == answer
    assert snapshot(h) == before
    assert code(h.call(h.foreman_a, "issue-claim", **args)) == "CLAIM_REPLAY"


def snapshot(h):
    return {p.relative_to(h.data_dir): p.read_bytes() for p in h.data_dir.rglob("*") if p.is_file()}


@pytest.mark.parametrize("scope", ["proposal", "implementation"])
@pytest.mark.parametrize("omit", [True, False])
def test_verified_selection_without_explicit_members_cannot_commit_or_prove(h, scope, omit):
    args = authorized(h, scope, None, omit=omit, requested=[4128])
    install(h)
    assert not h.call(h.foreman_a, "issue-claim", **args)["success"]
    assert code(h.call(h.foreman_a, COMMAND, **args)) == "CLAIM_READ_REFUSED"
    assert not h.state.get(claim_commit.JOURNAL, {})


def committed(h):
    args = authorized(h)
    assert h.call(h.foreman_a, "issue-claim", **args)["success"]
    install(h)
    return args


@pytest.mark.parametrize("failure", [4128, 4129, "finish"])
def test_intent_alone_stays_pending_even_with_zero_or_all_markers(h, monkeypatch, failure):
    args = authorized(h)
    original = h.github.add_comment

    def interrupt(repo, number, body):
        if number == failure:
            raise OSError("interrupted")
        return original(repo, number, body)

    def lose(*_):
        raise OSError("lost finish")

    with monkeypatch.context() as patch:
        patch.setattr(h.github, "add_comment", interrupt)
        if failure == "finish":
            patch.setattr(claim_commit, "finish", lose)
        assert not h.call(h.foreman_a, "issue-claim", **args)["success"]
    h.restart()
    install(h)
    before = snapshot(h)
    data = h.call(h.foreman_a, COMMAND, **args)["data"]
    assert data["history"] == "pending-partial"
    if failure == "finish":
        assert [m["state"] for m in data["ownership"]] == ["matching", "matching"]
    else:
        assert data["ownership"] == []
    assert snapshot(h) == before
    h.clock.advance(days=2)
    assert h.call(h.foreman_a, COMMAND, **args)["data"]["history"] == "pending-partial"


@pytest.mark.parametrize("change", ["release", "same", "rival", "expiry"])
def test_later_ownership_cannot_replace_original_commit(h, change):
    args = committed(h)
    if change == "expiry":
        h.clock.advance(days=2)
    else:
        h.clock.advance(seconds=1)
        assert h.call(
            h.foreman_a, "issue-release", number=4129, holder=args["holder"], reason="completed"
        )["success"]
        if change != "release":
            h.clock.advance(seconds=1)
            holder = (
                args["holder"] if change == "same" else {**args["holder"], "branch": "fix/other"}
            )
            assert h.call(h.foreman_a, "issue-claim", numbers=[4129], holder=holder)["success"]
    h.restart()
    install(h)
    data = h.call(h.foreman_a, COMMAND, **args)["data"]
    assert data["history"] == "confirmed"
    assert [m["state"] for m in data["ownership"]] == [
        "changed-rival" if change == "expiry" else "matching",
        "changed-rival",
    ]


@pytest.mark.parametrize(
    "change",
    [
        None,
        {"numbers": [4128]},
        {"digest": "swapped"},
        {"generation": True},
        {"seal": ""},
        {"state": "invalid"},
        {"slot": "other"},
    ],
)
def test_untrusted_history_even_with_matching_current_markers(h, change):
    args = committed(h)
    row = h.state.get(claim_commit.JOURNAL)["try-1"]
    h.state.put(claim_commit.JOURNAL, {} if change is None else {"try-1": {**row, **change}})
    assert h.call(h.foreman_a, COMMAND, **args)["data"] == {"history": "unknown", "ownership": []}


def test_absent_enrollment_swaps_and_caller_mismatch_refused_before_observation(h, monkeypatch):
    args = committed(h)
    reads = []
    monkeypatch.setattr(h.github, "issue", lambda *a: reads.append(a))
    for changes in (
        {"numbers": [4129, 4128]},
        {"numbers": [4128]},
        {"attempt": "try-2"},
        {"holder": {**args["holder"], "machine": "shadow-2"}},
        {"lease_hours": 1},
        {"repo": "lushly-dev/afd"},
        *(
            {"reservation": {**args["reservation"], k: v}}
            for k, v in [
                ("generation", 2),
                ("revision", "other"),
                ("scope", "implementation"),
                ("signature", "0" * 64),
            ]
        ),
    ):
        answer = h.call(h.foreman_a, COMMAND, **{**args, **changes})
        assert code(answer) == "CLAIM_READ_REFUSED"
        assert args["reservation"]["signature"] not in str(answer)
    assert code(h.call(h.foreman_b, COMMAND, **args)) == "CLAIM_READ_REFUSED"
    install(h, lambda *_: None)
    assert code(h.call(h.foreman_a, COMMAND, **args)) == "CLAIM_READ_REFUSED"
    assert not reads


@pytest.mark.parametrize("change", ["revoke", "expired", "swap", "stale", "journal"])
def test_recheck_after_live_observation(h, change):
    args = committed(h)
    calls = []

    def read(*_):
        calls.append(True)
        if len(calls) == 2:
            if change == "revoke":
                h.store.revoke(h.foreman_a.id)
            if change == "expired":
                h.clock.advance(days=2000)
            if change == "swap":
                h.read_grant["binding"]["attempt"] = "other"
            if change == "stale":
                h.clock.advance(hours=1)
            if change == "journal":
                h.state.put(claim_commit.JOURNAL, {})
        return h.read_grant

    install(h, read)
    answer = h.call(h.foreman_a, COMMAND, **args)
    assert len(calls) == 2
    if change in ("stale", "journal"):
        assert answer["data"] == {
            "history": "confirmed" if change == "stale" else "unknown",
            "ownership": [],
        }
    else:
        assert code(answer) == "CLAIM_READ_REFUSED"


@pytest.mark.parametrize(
    "fault",
    [
        {"commentsTruncated": True},
        {"observedAt": "2020-01-01T00:00:00Z"},
        {"comments": []},
        {"labels": None},
    ],
)
def test_uncertain_member_cannot_satisfy_whole_batch(h, fault):
    args = committed(h)
    h.edit_world(lambda d: next(i for i in d["issues"] if i["number"] == 4129).update(fault))
    assert h.call(h.foreman_a, COMMAND, **args)["data"] == {"history": "confirmed", "ownership": []}


def test_unconfigured_and_other_routes_do_not_publish_comparison(h):
    args = authorized(h)
    for token in [h.foreman_a, h.lane, h.cell]:
        assert code(h.call(token, COMMAND, **args)) == "COMMAND_NOT_FOUND"


def test_swapping_a_pending_row_to_committed_cannot_override_the_active_slot(h, monkeypatch):
    args = authorized(h)
    monkeypatch.setattr(claim_commit, "finish", lambda *_: None)
    h.call(h.foreman_a, "issue-claim", **args)
    row = h.state.get(claim_commit.JOURNAL)["try-1"]
    h.state.put(claim_commit.JOURNAL, {"try-1": {**row, "state": "committed"}})
    install(h)
    assert h.call(h.foreman_a, COMMAND, **args)["data"] == {"history": "unknown", "ownership": []}


def test_delayed_member_and_independent_claim(h):
    args = committed(h)
    assert h.call(
        h.foreman_b, "issue-claim", numbers=[4130], holder={"branch": "other", "machine": "other"}
    )["success"]
    saved = h.github_path.read_bytes()
    h.edit_world(lambda d: next(i for i in d["issues"] if i["number"] == 4129).update(comments=[]))
    assert h.call(h.foreman_a, COMMAND, **args)["data"]["ownership"] == []
    h.github_path.write_bytes(saved)
    h.raw_github.refresh()
    before = snapshot(h)
    assert [m["state"] for m in h.call(h.foreman_a, COMMAND, **args)["data"]["ownership"]] == [
        "matching",
        "matching",
    ]
    assert snapshot(h) == before


@pytest.mark.parametrize("change", ["release", "renewal"])
def test_delayed_old_marker_after_release_or_lost_renewal(h, monkeypatch, change):
    args = committed(h)
    old = h.github_path.read_bytes()
    h.clock.advance(seconds=1)
    if change == "release":
        assert h.call(
            h.foreman_a, "issue-release", number=4129, holder=args["holder"], reason="done"
        )["success"]
    else:

        def lose(*args):
            raise OSError("indeterminate")

        monkeypatch.setattr(h.github, "add_comment", lose)
        assert not h.call(h.foreman_a, "issue-claim", numbers=[4129], holder=args["holder"])[
            "success"
        ]
    h.restart()
    install(h)
    h.github_path.write_bytes(old)
    h.raw_github.refresh()
    assert h.call(h.foreman_a, COMMAND, **args)["data"] == {"history": "confirmed", "ownership": []}


@pytest.mark.parametrize("route", ["session_a", "owner"])
def test_nonscoped_route_lease_and_independent_signature(h, route):
    token = getattr(h, route)
    args = authorized(h, token=token, hours=12.5)
    install(h, route=token.route)
    assert h.call(token, "issue-claim", **args)["success"]
    data = h.call(token, COMMAND, **args)["data"]
    assert [m["state"] for m in data["ownership"]] == ["matching", "matching"]
    assert code(h.call(token, COMMAND, **{**args, "lease_hours": 12.0})) == "CLAIM_READ_REFUSED"
    args["reservation"]["signature"] = "0" * 64
    h.read_grant["binding"]["receiptDigest"] = receipt_digest(args["reservation"])
    assert code(h.call(token, COMMAND, **args)) == "CLAIM_READ_REFUSED"


def test_new_generation_preserves_previous_history(h):
    args = committed(h)
    assert h.call(h.foreman_a, "issue-release", number=4128, holder=args["holder"], reason="done")[
        "success"
    ]
    h.clock.advance(days=2)
    new = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal", membership="4128")
    assert new["data"]["receipt"]["generation"] > args["reservation"]["generation"]
    data = h.call(h.foreman_a, COMMAND, **args)["data"]
    assert data["history"] == "confirmed" and {v["state"] for v in data["ownership"]} == {
        "changed-rival"
    }


def test_nonparticipants_cannot_install_a_reader(h):
    args = authorized(h)
    for token in (h.cell, h.lane):
        install(h, route=token.route)
        assert code(h.call(token, COMMAND, **args)) == "COMMAND_NOT_FOUND"


@pytest.mark.parametrize("pending", [True, False])
def test_another_pending_attempt_blocks_only_overlapping_observations(h, monkeypatch, pending):
    if pending:
        args = authorized(h)
        monkeypatch.setattr(claim_commit, "finish", lambda *_: None)
        h.call(h.foreman_a, "issue-claim", **args)
        install(h)
    else:
        args = committed(h)
    row = h.state.get(claim_commit.JOURNAL)["try-1"]
    for members, expected in [([4130], 2), ([4129], 0)]:
        h.state.put(
            claim_commit.JOURNAL,
            {"try-1": row, "second": {**row, "numbers": members, "state": "pending"}},
        )
        data = h.call(h.foreman_a, COMMAND, **args)["data"]
        assert data["history"] == ("pending-partial" if pending else "confirmed")
        assert len(data["ownership"]) == expected


def test_close_and_reopen_ends_original_lease(h):
    args = committed(h)
    h.clock.advance(seconds=2)
    h.edit_world(
        lambda d: next(i for i in d["issues"] if i["number"] == 4129).update(
            lastClosedAt="2026-12-12T10:00:01Z"
        )
    )
    data = h.call(h.foreman_a, COMMAND, **args)["data"]
    assert [v["state"] for v in data["ownership"]] == ["matching", "changed-rival"]
