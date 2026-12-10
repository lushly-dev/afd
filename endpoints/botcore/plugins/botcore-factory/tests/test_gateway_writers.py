"""Writer tokens (#4365): each cell and session writes with a token bound to one branch, so a
second caller cannot replace or forge a review the lane would accept, take over another's
branch, or push or hand over a branch that is not its own."""

from __future__ import annotations

import json

import pytest
from botcore.host_tokens import TokenRecord, TokenStore
from gateway_test_helper import FakeGatewayHarness

REPO = "o/r"
BRANCH = "fix/parser"
OTHER_BRANCH = "fix/lexer"
HEAD = "a" * 40
A_SESSION, B_SESSION = "a" * 24, "b" * 24  # Two sessions' instances (#4829).
LANES = [
    {"lane": "self", "model": "m", "effort": "high", "verdict": "pass"},
    {"lane": "general", "model": "m", "effort": "high", "verdict": "pass"},
]


class Fleet:
    """The harness, its token store, and the operator's tokens a fleet holds."""

    def __init__(self, harness: FakeGatewayHarness) -> None:
        self.gw = harness
        self.store = TokenStore(harness.data_dir / "tokens.json")
        self.foreman = self.store.issue("foreman", "agent", "foreman@desk-a")[0]
        self.session = self.store.issue("session", "agent", "session@desk-a")[0]
        self.other_session = self.store.issue("session", "agent", "session@desk-b")[0]
        self.shared_cell = self.store.issue("cell", "agent", "cell@desk-a")[0]

    def call(self, token: TokenRecord, command: str, **arguments) -> dict:
        return self.gw.call(token.route, command, {"repo": REPO, **arguments}, token=token)

    def issue(self, token: TokenRecord, branch: str = BRANCH) -> dict:
        return self.call(token, "writer-issue", branch=branch)

    def writer(self, issued: dict) -> TokenRecord:
        assert issued["success"], issued
        record = self.store.verify(issued["data"]["token"])
        assert record is not None
        return record

    def review(self, token: TokenRecord, branch: str = BRANCH, head: str = HEAD) -> dict:
        return self.call(token, "review-record", branch=branch, head=head, lanes=LANES)


def fleet(tmp_path, **config) -> Fleet:
    harness = FakeGatewayHarness(
        tmp_path / "gw",
        repo=REPO,
        fixture={"issues": [{"number": 9, "title": "Parser", "state": "open", "labels": []}]},
        config_extra=config or None,
    )
    return Fleet(harness)


@pytest.fixture
def f(tmp_path) -> Fleet:
    return fleet(tmp_path)


def code(result: dict) -> str | None:
    return (result.get("error") or {}).get("code")


# ── Issuing ─────────────────────────────────────────────────────────────


def test_the_foreman_issues_a_cell_writer_bound_to_its_branch_on_its_own_machine(f):
    issued = f.issue(f.foreman)
    writer = f.writer(issued)
    assert writer.route == "cell" and writer.actor == f"cell:{BRANCH}@desk-a"
    assert writer.scope == {"repo": REPO, "branch": BRANCH, "kind": "cell", "issuer": f.foreman.id}
    assert writer.expires_at is not None
    assert issued["data"]["machine"] == "desk-a" and "replaced" not in issued["data"]


def test_a_session_issues_its_own_session_writer(f):
    writer = f.writer(f.issue(f.session))
    assert writer.route == "session" and writer.actor == f"session:{BRANCH}@desk-a"


def test_a_token_naming_no_machine_cannot_issue(f):
    hostless = f.store.issue("foreman", "agent", "foreman")[0]
    refused = f.issue(hostless)
    assert (
        code(refused) == "MACHINE_UNNAMED" and "foreman@<machine>" in refused["error"]["suggestion"]
    )


def test_a_branch_another_caller_has_a_writer_for_cannot_be_taken_over(f):
    first = f.writer(f.issue(f.foreman))
    refused = f.issue(f.other_session)
    assert code(refused) == "WRITER_ACTIVE"
    assert refused["error"]["details"] == {"writer": first.id, "instance": ""}
    sessions = f.writer(f.call(f.session, "writer-issue", branch=OTHER_BRANCH, instance=A_SESSION))
    other = f.call(f.other_session, "writer-issue", branch=OTHER_BRANCH, instance=B_SESSION)
    assert other["error"]["details"] == {"writer": sessions.id, "instance": A_SESSION}
    assert f"writer-revoke {first.id}" in refused["error"]["suggestion"]
    assert any(r.id == first.id and r.active for r in f.store.list())


def test_the_issuer_issuing_again_replaces_its_own_writer(f):
    first = f.issue(f.foreman)
    old = f.writer(first)
    again = f.issue(f.foreman)
    new = f.writer(again)
    assert again["data"]["replaced"] == old.id and new.id != old.id
    assert f.store.verify(first["data"]["token"]) is None  # One writer stays active.


@pytest.mark.parametrize(
    "first,second,required,taken",
    [
        (A_SESSION, B_SESSION, False, False),  # Two sessions on one machine: the second refused.
        (A_SESSION, A_SESSION, False, True),  # The same session again replaces its own writer.
        (A_SESSION, None, False, False),  # An older client never replaces an instance's writer.
        (None, None, False, True),  # Clients older than instances replace it, as before #4829.
        (None, B_SESSION, False, True),  # A writer issued before instances: not locked out.
        (A_SESSION, A_SESSION, True, True),
        (A_SESSION, B_SESSION, True, False),
        (A_SESSION, None, True, False),
        (None, None, True, False),  # With writers.required, only the same instance replaces.
        (None, B_SESSION, True, False),
    ],
)
def test_a_session_replaces_only_its_own_instance_s_writer(
    tmp_path, first, second, required, taken
):
    f = fleet(tmp_path, writers={"required": required})

    def issue(instance):
        extra = {"instance": instance} if instance else {}
        return f.call(f.session, "writer-issue", branch=BRANCH, **extra)

    held = f.writer(issue(first))
    again = issue(second)
    if taken:
        assert again["data"]["replaced"] == held.id
        return
    assert code(again) == "WRITER_ACTIVE"
    assert "another session on this machine" in again["error"]["message"]
    assert again["error"]["details"] == {"writer": held.id, "instance": first or ""}
    assert f"writer-revoke {held.id}" in again["error"]["suggestion"]
    assert any(r.id == held.id and r.active for r in f.store.list())
    f.gw.call("session", "writer-revoke", {"writer_id": held.id}, token=f.session)
    assert issue(second)["success"]  # Once it is revoked, the second session may issue.
    listed = f.call(f.session, "writer-list")["data"]["writers"]
    assert {row.get("instance") for row in listed} == {first, second}


def test_a_foreman_with_writers_required_still_replaces_its_own_cell_s_writer(tmp_path):
    required = fleet(tmp_path, writers={"required": True})
    held = required.writer(required.issue(required.foreman))
    assert required.issue(required.foreman)["data"]["replaced"] == held.id


def test_an_instance_the_gateway_cannot_read_is_refused(f):
    refused = f.call(f.session, "writer-issue", branch=BRANCH, instance="a" * 65)
    assert code(refused) == "VALIDATION_ERROR"


def test_only_the_maker_of_the_branch_s_claim_issues_for_it(f):
    holder = {"branch": BRANCH, "machine": "desk-a"}
    claimed = f.gw.call(
        "session",
        "issue-claim",
        {"repo": REPO, "numbers": [9], "holder": holder},
        token=f.session,
    )
    assert claimed["success"], claimed
    assert code(f.issue(f.other_session)) == "NOT_HOLDER"
    assert code(f.issue(f.foreman)) == "NOT_HOLDER"
    assert f.issue(f.session)["success"]


def test_a_writer_cannot_issue_or_claim(f):
    writer = f.writer(f.issue(f.session))
    assert code(f.call(writer, "writer-issue", branch=OTHER_BRANCH)) == "WRITER_CANNOT_ISSUE"
    holder = {"branch": BRANCH, "machine": "desk-a"}
    claimed = f.call(writer, "issue-claim", numbers=[9], holder=holder)
    assert code(claimed) == "FORBIDDEN"


def test_writer_list_shows_writers_never_a_token(f):
    issued = f.issue(f.foreman)
    listed = f.gw.call("lane", "writer-list", {"repo": REPO})
    [row] = listed["data"]["writers"]
    assert row["actor"] == f"cell:{BRANCH}@desk-a" and row["branch"] == BRANCH
    assert issued["data"]["token"] not in json.dumps(listed)
    # The operator's own tokens are not writers and are not listed.
    assert {r["id"] for r in listed["data"]["writers"]} == {issued["data"]["id"]}


# ── Revoking ────────────────────────────────────────────────────────────


def test_a_writer_is_revoked_by_its_issuer_the_lane_or_the_owner_only(f):
    writer = f.writer(f.issue(f.foreman))
    theirs = f.gw.call("session", "writer-revoke", {"writer_id": writer.id}, token=f.other_session)
    assert code(theirs) == "NOT_YOURS"
    done = f.gw.call("foreman", "writer-revoke", {"writer_id": writer.id}, token=f.foreman)
    assert done["success"] and done["data"]["changed"] is True
    again = f.gw.call("lane", "writer-revoke", {"writer_id": writer.id})
    assert again["success"] and again["data"]["changed"] is False
    assert all(not r.active for r in f.store.list() if r.id == writer.id)


def test_the_operator_s_tokens_are_never_revoked_through_the_gateway(f):
    refused = f.gw.call("owner", "writer-revoke", {"writer_id": f.shared_cell.id})
    assert (
        code(refused) == "NOT_FOUND" and "factory-gateway-admin" in refused["error"]["suggestion"]
    )
    assert any(r.id == f.shared_cell.id and r.active for r in f.store.list())


# ── Binding a review to its writer ──────────────────────────────────────


def test_a_writer_records_its_own_branch_and_the_record_names_it(f):
    writer = f.writer(f.issue(f.foreman))
    recorded = f.review(writer)
    assert recorded["success"], recorded
    expected = {"id": writer.id, "kind": "cell", "branch": BRANCH, "machine": "desk-a"}
    assert recorded["data"]["record"]["writer"] == expected
    got = f.gw.call("lane", "review-get", {"repo": REPO, "head": HEAD})["data"]
    assert got["branch"] == BRANCH and got["writer"] == expected


def test_a_writer_cannot_record_another_branch(f):
    writer = f.writer(f.issue(f.foreman))
    assert code(f.review(writer, branch=OTHER_BRANCH)) == "WRONG_BRANCH"


def test_a_second_caller_cannot_replace_or_forge_a_writer_s_record(f):
    writer = f.writer(f.issue(f.foreman))
    assert f.review(writer)["success"]
    # The shared cell token and another branch's writer cannot replace it...
    assert code(f.review(f.shared_cell)) == "RECORD_NOT_YOURS"
    other = f.writer(f.issue(f.other_session, branch=OTHER_BRANCH))
    assert code(f.review(other, branch=OTHER_BRANCH)) == "RECORD_NOT_YOURS"
    # ...and the record the lane reads is still the writer's.
    got = f.gw.call("lane", "review-get", {"repo": REPO, "head": HEAD})["data"]
    assert got["writer"]["id"] == writer.id and got["branch"] == BRANCH


def test_the_writer_s_issuer_replacing_it_may_record_again(f):
    first = f.writer(f.issue(f.foreman))
    assert f.review(first)["success"]
    second = f.writer(f.issue(f.foreman))
    assert f.review(second)["success"]


def test_without_writers_required_an_operator_token_still_records(f):
    recorded = f.review(f.shared_cell)
    assert recorded["success"] and "writer" not in recorded["data"]["record"]


def test_with_writers_required_a_cell_or_session_token_that_is_no_writer_is_refused(tmp_path):
    required = fleet(tmp_path, writers={"required": True})
    refused = required.review(required.shared_cell)
    assert code(refused) == "WRITER_REQUIRED" and "cell-attach" in refused["error"]["suggestion"]
    assert code(required.review(required.session)) == "WRITER_REQUIRED"
    writer = required.writer(required.issue(required.foreman))
    assert required.review(writer)["success"]


# ── Pushing and handing over only its own branch ────────────────────────


def test_a_writer_pushes_only_its_own_queue_ref(f):
    writer = f.writer(f.issue(f.foreman))
    pushed = f.call(
        writer, "branch-push", ref=f"refs/factory/queue/{OTHER_BRANCH}", head=HEAD, bundle="b"
    )
    assert code(pushed) == "WRONG_BRANCH"


def test_a_writer_hands_over_only_its_own_branch(f):
    writer = f.writer(f.issue(f.foreman))
    request = {"request.json": json.dumps({"branch": OTHER_BRANCH, "head": HEAD})}
    handed = f.call(
        writer, "ref-publish", ref="refs/factory/inbox/req-1", files=request, message="hand-off"
    )
    assert code(handed) == "WRONG_BRANCH"
    host = {"host.json": json.dumps({"id": "desk-a"})}
    published = f.call(
        writer, "ref-publish", ref="refs/factory/hosts/desk-a", files=host, message="host"
    )
    assert code(published) == "WRONG_BRANCH"


def test_with_writers_required_a_session_queues_and_hands_over_only_with_its_writer(tmp_path):
    required = fleet(tmp_path, writers={"required": True})
    queue = f"refs/factory/queue/{BRANCH}"
    request = {"request.json": json.dumps({"branch": BRANCH, "head": HEAD})}

    def push(token):
        return required.call(token, "branch-push", ref=queue, head=HEAD, bundle="b")

    def hand_over(token):
        return required.call(
            token, "ref-publish", ref="refs/factory/inbox/req-1", files=request, message="h"
        )

    refused = push(required.session)
    assert code(refused) == "WRITER_REQUIRED" and "writer-issue" in refused["error"]["suggestion"]
    assert code(hand_over(required.session)) == "WRITER_REQUIRED"
    writer = required.writer(required.issue(required.session))
    assert code(push(writer)) != "WRITER_REQUIRED"
    assert code(hand_over(writer)) != "WRITER_REQUIRED"


def test_without_writers_required_a_session_still_queues_with_its_machine_token(f):
    pushed = f.call(
        f.session, "branch-push", ref=f"refs/factory/queue/{BRANCH}", head=HEAD, bundle="b"
    )
    assert code(pushed) != "WRITER_REQUIRED"


# ── Acting for a claim as its issuer ────────────────────────────────────


def test_a_writer_acts_for_a_claim_as_the_token_that_issued_it(f):
    from botcore_factory.gateway import claim_makers

    holder = {"branch": BRANCH, "machine": "desk-a"}
    claimed = f.gw.call(
        "session", "issue-claim", {"repo": REPO, "numbers": [9], "holder": holder}, token=f.session
    )
    assert claimed["success"], claimed
    writer = f.writer(f.issue(f.session))
    row = claim_makers.maker(f.gw.gateway("session"), REPO, 9, BRANCH, "desk-a")
    assert row is not None and row["actor"] == "session@desk-a"
    with f.gw.as_token(writer):
        assert claim_makers.allowed(f.gw.gateway("session"), REPO, BRANCH, row)
    with f.gw.as_token(f.other_session):
        assert not claim_makers.allowed(f.gw.gateway("session"), REPO, BRANCH, row)


# ── writers.required on what the gateway publishes ──────────────────────


def test_with_writers_required_a_record_no_writer_made_publishes_failure(tmp_path):
    from botcore_factory.gateway import service_reviews

    required = fleet(tmp_path, writers={"required": True})
    required.gw.state.put(
        "reviews",
        {f"{REPO}@{HEAD}": {"head": HEAD, "branch": BRANCH, "verdict": "pass", "lanes": LANES}},
    )
    gateway = required.gw.gateway("lane")
    reviewed, record, _ = service_reviews.review_for(gateway, REPO, HEAD, BRANCH)
    assert record is not None
    published = service_reviews.publish_review(gateway, REPO, HEAD, branch=BRANCH)
    assert published and published[0]["conclusion"] == "failure"


# ── Review round 1 (#4365): what a fixed refusal still refuses, and what it now lets through ──


def scoped(f: Fleet, route: str, scope: dict[str, str]) -> TokenRecord:
    return f.store.issue(route, "agent", f"{route}:x@desk-a", scope=scope)[0]


def test_a_revoked_writer_no_longer_holds_its_branch_against_another_issuer(f):
    first = f.writer(f.issue(f.foreman))
    revoked = f.gw.call("foreman", "writer-revoke", {"writer_id": first.id}, token=f.foreman)
    assert revoked["success"], revoked
    issued = f.issue(f.other_session)
    assert issued["success"], issued
    assert "replaced" not in issued["data"]  # The revoked writer was not active to replace.


def test_a_lapsed_writer_is_refused_on_its_next_call_and_holds_nothing(f, monkeypatch):
    from botcore import host_tokens

    issued = f.issue(f.foreman)
    writer = f.writer(issued)
    monkeypatch.setattr(host_tokens, "_now", lambda: "9999-01-01T00:00:00.000Z")
    assert f.store.verify(issued["data"]["token"]) is None
    assert not any(r.active for r in f.store.list() if r.id == writer.id)
    assert f.issue(f.other_session)["success"]


def test_a_foreman_cannot_revoke_a_writer_another_token_issued(f):
    writer = f.writer(f.issue(f.session))
    other_foreman = f.store.issue("foreman", "agent", "foreman@desk-b")[0]
    refused = f.gw.call("foreman", "writer-revoke", {"writer_id": writer.id}, token=other_foreman)
    assert code(refused) == "NOT_YOURS"
    assert any(r.id == writer.id and r.active for r in f.store.list())


def test_the_lane_revokes_a_writer_of_a_repository_no_longer_served(f):
    gone = scoped(f, "cell", {"repo": "o/gone", "branch": BRANCH, "kind": "cell", "issuer": "x"})
    revoked = f.gw.call("lane", "writer-revoke", {"writer_id": gone.id})
    assert revoked["success"] and revoked["data"]["changed"] is True, revoked


@pytest.mark.parametrize(
    "scope",
    [
        {},
        {"repo": REPO},
        {"repo": REPO, "branch": BRANCH, "kind": "cell"},
        {"repo": REPO, "branch": BRANCH, "kind": "session", "issuer": "x"},
    ],
    ids=["empty", "repo-only", "no-issuer", "kind-of-another-route"],
)
def test_a_scope_that_is_not_a_writer_s_never_opens_the_whole_route(f, scope):
    token = scoped(f, "cell", scope)
    pushed = f.call(token, "branch-push", ref=f"refs/factory/queue/{BRANCH}", head=HEAD, bundle="b")
    assert code(pushed) == "SCOPE_UNREADABLE"
    assert code(f.review(token)) == "SCOPE_UNREADABLE"
    assert code(f.call(token, "issue-get", number=9)) == "SCOPE_UNREADABLE"


def test_a_writer_of_another_repository_pushes_records_and_hands_over_nothing_here(f):
    scope = {"repo": "o/other", "branch": BRANCH, "kind": "cell", "issuer": f.foreman.id}
    writer = scoped(f, "cell", scope)
    queue = f"refs/factory/queue/{BRANCH}"
    pushed = f.call(writer, "branch-push", ref=queue, head=HEAD, bundle="b")
    assert code(pushed) == "WRONG_BRANCH"
    assert code(f.review(writer)) == "WRONG_BRANCH"
    request = {"request.json": json.dumps({"branch": BRANCH, "head": HEAD})}
    handed = f.call(
        writer, "ref-publish", ref="refs/factory/inbox/req-1", files=request, message="hand-off"
    )
    assert code(handed) == "WRONG_BRANCH"


def test_a_writer_never_pushes_a_branch_itself(f):
    writer = f.writer(f.issue(f.session))
    pushed = f.call(writer, "branch-push", ref=f"refs/heads/{BRANCH}", head=HEAD, bundle="b")
    assert code(pushed) == "WRONG_BRANCH"


def test_a_writer_deletes_no_ref(f):
    writer = f.writer(f.issue(f.session))
    deleted = f.call(writer, "ref-delete", ref="refs/factory/hosts/desk-a")
    assert code(deleted) == "WRONG_BRANCH"


def test_a_writer_publishes_evidence_only_for_its_own_branch(f):
    writer = f.writer(f.issue(f.session))
    holder = {"branch": OTHER_BRANCH, "machine": "desk-a"}
    published = f.call(writer, "evidence-publish", number=9, holder=holder, head=HEAD, bundle="b")
    assert code(published) == "WRONG_BRANCH"


def required_review(f: Fleet, writer_branch: str) -> None:
    writer = {"id": "w", "kind": "cell", "branch": writer_branch, "machine": "desk-a"}
    record = {"head": HEAD, "branch": writer_branch, "verdict": "pass", "lanes": LANES}
    f.gw.state.put("reviews", {f"{REPO}@{HEAD}": {**record, "writer": writer}})


def test_with_writers_required_another_branch_s_record_answers_nothing_for_this_one(tmp_path):
    from botcore_factory.gateway import service_reviews

    required = fleet(tmp_path, writers={"required": True})
    required_review(required, OTHER_BRANCH)
    gateway = required.gw.gateway("lane")
    assert service_reviews.review_for(gateway, REPO, HEAD, BRANCH)[1] is None
    assert service_reviews.publish_review(gateway, REPO, HEAD, branch=BRANCH) == []
    assert service_reviews.review_for(gateway, REPO, HEAD, OTHER_BRANCH)[1] is not None


def test_with_writers_required_a_carried_record_of_another_branch_answers_nothing(tmp_path):
    from botcore_factory.gateway import service_reviews

    required = fleet(tmp_path, writers={"required": True})
    required_review(required, OTHER_BRANCH)
    gateway = required.gw.gateway("lane")
    merged = "b" * 40
    gateway._merged_from = lambda _repo, _head, _reviewed: [HEAD]
    assert service_reviews.review_for(gateway, REPO, merged, BRANCH)[1] is None
    assert service_reviews.review_for(gateway, REPO, merged, OTHER_BRANCH)[0] == HEAD


def test_a_writer_never_replaces_another_branch_s_record_even_of_a_head_it_queued(tmp_path):
    # One record per head: a writer that queued another branch's head cannot replace that
    # branch's record of it, or it could swap a failed review for its own pass (#4365).
    harness = FakeGatewayHarness(
        tmp_path / "gw", repo=REPO, fixture={"refs": {f"refs/factory/queue/{OTHER_BRANCH}": HEAD}}
    )
    queued = Fleet(harness)
    owner_of_head = queued.writer(queued.issue(queued.foreman))
    assert queued.review(owner_of_head)["success"]
    squatter = queued.writer(queued.issue(queued.other_session, branch=OTHER_BRANCH))
    refused = queued.review(squatter, branch=OTHER_BRANCH)
    assert code(refused) == "RECORD_NOT_YOURS" and "new head" in refused["error"]["suggestion"]
    got = queued.gw.call("lane", "review-get", {"repo": REPO, "head": HEAD})["data"]
    assert got["writer"]["id"] == owner_of_head.id


def test_with_writers_required_the_merge_walk_passes_over_another_branch_s_record(tmp_path):
    from botcore_factory.gateway import service_reviews

    required = fleet(tmp_path, writers={"required": True})
    theirs, mine, pushed = "1" * 40, "2" * 40, "3" * 40
    writer = {"id": "w", "kind": "cell", "machine": "desk-a"}
    record = {"verdict": "pass", "lanes": LANES}
    required.gw.state.put(
        "reviews",
        {
            f"{REPO}@{theirs}": {
                **record,
                "head": theirs,
                "branch": OTHER_BRANCH,
                "writer": {**writer, "branch": OTHER_BRANCH},
            },
            f"{REPO}@{mine}": {
                **record,
                "head": mine,
                "branch": BRANCH,
                "writer": {**writer, "branch": BRANCH},
            },
        },
    )
    gateway = required.gw.gateway("lane")
    # The walk from the pushed head meets the other branch's reviewed commit first.
    gateway._merged_from = lambda _repo, _head, found: next(
        ([c] for c in (theirs, mine) if found(c)), []
    )
    reviewed, carried, _ = service_reviews.review_for(gateway, REPO, pushed, BRANCH)
    assert reviewed == mine and carried is not None


def test_a_scope_that_is_not_a_writer_s_waits_on_and_uploads_nothing(f):
    foreman = scoped(f, "foreman", {"repo": REPO})
    waited = f.call(foreman, "gateway-wait", consumer="c", timeout_ms=0)
    assert code(waited) == "SCOPE_UNREADABLE"
    cell = scoped(f, "cell", {"repo": REPO})
    with f.gw.as_token(cell):
        uploaded = f.gw.upload("cell", b"bundle", {"repo": REPO})
    assert code(uploaded) == "SCOPE_UNREADABLE"
