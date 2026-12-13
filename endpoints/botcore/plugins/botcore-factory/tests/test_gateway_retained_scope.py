"""Restart at the real writer command. No real tokens, repositories or effects."""

from __future__ import annotations

from contextlib import contextmanager
from copy import deepcopy

import pytest
from test_gateway_writers import BRANCH, HEAD, OTHER_BRANCH, REPO, code, fleet

from botcore_factory.gateway.retained_scope import KEY, Observation, prepare
from botcore_factory.gateway.service import Refusal


class Authority:
    """Independently pin an exact synthetic operation, including its claim incarnation."""

    def __init__(self, writer):
        self.drained = True
        self.now = "2030-01-01T11:00:05Z"
        self.until = "2030-01-01T11:02:00Z"
        self.committed = None
        self.capacity = False
        self.binding = {
            "branch": BRANCH,
            "thread": "worker-one",
            "worktree": "/synthetic/tree",
            "writer": writer,
            "machine": "desk-a",
            "claimMachine": "synthetic-a",
            "leaseUntil": "2030-01-02T00:00:00Z",
            "registeredAt": "2030-01-01T09:00:00Z",
            "plan": "synthetic",
            "issues": [9, 11],
        }
        self.hold = {
            "repo": REPO,
            "run": "26",
            "scope": "bounded-v1",
            "head": HEAD,
            "proof": "pause-1",
            "resumes": None,
            "state": "scope-held",
            "at": "2030-01-01T11:00:00Z",
            "branch": BRANCH,
            "binding": self.binding,
            "claimUntil": self.binding["leaseUntil"],
        }
        self.operation = {"hold": self.hold, "claimIncarnation": "original-9-11", "generation": 1}

    @contextmanager
    def exclusive(self, proof):
        assert proof in ("pause-1", "resume-1")
        yield Observation(
            deepcopy(self.operation),
            self.drained,
            self.now,
            self.until,
            self.committed,
            self.capacity,
        )


@pytest.mark.parametrize("replacement", [False, True])
def test_retained_writer_after_restart(tmp_path, replacement):
    first = fleet(tmp_path)
    writer = first.writer(first.issue(first.foreman)) if replacement else None
    authority = Authority(writer.id if writer else "retired-writer")
    prepare(first.gw.state, authority, "pause-1")
    restarted = fleet(tmp_path)
    assert restarted.gw.state.get(KEY)["pause-1"]["operation"] == authority.operation
    assert restarted.issue(first.foreman, OTHER_BRANCH)["success"]
    result = restarted.issue(first.foreman)
    assert code(result) == "SCOPE_PROTECTED"
    if writer:
        assert any(r.id == writer.id and not r.revoked_at for r in restarted.store.list())


@pytest.mark.parametrize("drained", [False, None])
def test_uncertain_prior_effect_never_confirms_protection(tmp_path, drained):
    first = fleet(tmp_path)
    authority = Authority("retired-writer")
    authority.drained = drained
    with pytest.raises(Refusal, match="Retained work"):
        prepare(first.gw.state, authority, "pause-1")
    restarted = fleet(tmp_path)
    assert restarted.gw.state.get(KEY)["pause-1"]["drained"] is False
    assert code(restarted.issue(first.foreman)) == "SCOPE_PROTECTED"
    assert restarted.issue(first.foreman, OTHER_BRANCH)["success"]
    authority.drained = True
    authority.operation["claimIncarnation"] = "unrelated"
    with pytest.raises(Refusal, match="Retained work"):
        prepare(restarted.gw.state, authority, "pause-1")
    assert restarted.gw.state.get(KEY)["pause-1"]["drained"] is False
    authority.operation["claimIncarnation"] = "original-9-11"
    prepare(restarted.gw.state, authority, "pause-1")
    assert code(restarted.issue(first.foreman)) == "SCOPE_PROTECTED"


@pytest.mark.parametrize("field", ["thread", "writer", "worktree", "claimMachine", "issues"])
def test_missing_assignment_never_prepares(tmp_path, field):
    initial = fleet(tmp_path)
    authority = Authority("retired-writer")
    del authority.binding[field]
    with pytest.raises(Refusal, match="Retained work"):
        prepare(initial.gw.state, authority, "pause-1")
    assert initial.gw.state.get(KEY) is None


def test_ambiguous_persisted_identity_cannot_prove_disjointness(tmp_path):
    initial = fleet(tmp_path)
    authority = Authority("retired-writer")
    prepare(initial.gw.state, authority, "pause-1")
    damaged = deepcopy(initial.gw.state.get(KEY))
    damaged["pause-1"]["operation"]["hold"]["branch"] = OTHER_BRANCH
    initial.gw.state.put(KEY, damaged)
    restarted = fleet(tmp_path)
    assert code(restarted.issue(initial.foreman)) == "SCOPE_PROTECTED"


@pytest.mark.parametrize("route", ["writer", "session", "shared_cell"])
def test_retained_mutations_through_existing_routes_after_restart(tmp_path, route):
    import json

    first = fleet(tmp_path)
    writer = first.writer(first.issue(first.foreman))
    prepare(first.gw.state, Authority(writer.id), "pause-1")
    restarted = fleet(tmp_path)
    token = writer if route == "writer" else getattr(restarted, route)
    requests = [
        restarted.review(token),
        restarted.call(
            token, "branch-push", ref=f"refs/factory/queue/{BRANCH}", head=HEAD, bundle="synthetic"
        ),
        restarted.call(
            token,
            "ref-publish",
            ref="refs/factory/inbox/req-77",
            files={"request.json": json.dumps({"branch": BRANCH, "head": HEAD, "issues": [9, 11]})},
            message="test",
        ),
    ]
    assert [code(r) for r in requests] == ["SCOPE_PROTECTED"] * 3
    assert not restarted.gw.state.get("reviews", {})
    assert restarted.review(restarted.session, OTHER_BRANCH, "d" * 40)["success"]


def authorized_resume(authority):
    authority.committed = {
        **authority.hold,
        "proof": "resume-1",
        "resumes": "pause-1",
        "state": "working",
        "at": authority.now,
    }
    authority.capacity = True


@pytest.mark.parametrize(
    "drift",
    [
        "capacity",
        "unknown",
        "expiry",
        "public",
        "changed",
        "prior",
        "missing",
        "generation",
        "claim",
        "other",
    ],
)
def test_only_matching_committed_resume(tmp_path, drift):
    from botcore_factory.gateway.retained_scope import resume

    first = fleet(tmp_path)
    authority = Authority("writer-9")
    prepare(first.gw.state, authority, "pause-1")
    authorized_resume(authority)
    invalid = deepcopy(authority)
    if drift == "capacity":
        invalid.capacity = False
    elif drift == "unknown":
        invalid.drained = None
    elif drift == "expiry":
        invalid.until = invalid.now
    elif drift == "public":
        invalid.committed.pop("binding")
    elif drift == "changed":
        invalid.binding["thread"] = "replacement"
    elif drift == "prior":
        invalid.committed["resumes"] = "other"
    elif drift == "missing":
        invalid.committed = None
    elif drift == "generation":
        invalid.operation["generation"] += 1
    elif drift == "claim":
        invalid.operation["claimIncarnation"] = "new"
    else:
        invalid.committed["head"] = "b" * 40
    with pytest.raises(Refusal):
        resume(first.gw.state, invalid, "resume-1")
    restarted = fleet(tmp_path)
    assert code(restarted.issue(restarted.foreman)) == "SCOPE_PROTECTED"
    resume(restarted.gw.state, authority, "resume-1")
    again = fleet(tmp_path)
    before = again.gw.state.path.read_bytes()
    resume(again.gw.state, authority, "resume-1")
    assert again.gw.state.path.read_bytes() == before
    with pytest.raises(Refusal):
        prepare(again.gw.state, authority, "pause-1")
    assert again.issue(again.foreman)["success"]


def test_pending_effect_blocks_even_with_positive_external_observation(tmp_path):
    first = fleet(tmp_path)
    state = first.gw.state
    authority = Authority("writer-9")
    state.put("ordinaryPending", {"late": {"repo": REPO, "numbers": [11]}})
    with pytest.raises(Refusal):
        prepare(state, authority, "pause-1")
    assert code(first.issue(first.foreman)) == "SCOPE_PROTECTED"
    state.put("ordinaryPending", {})
    prepare(state, authority, "pause-1")
    assert state.get(KEY)["pause-1"]["drained"] is True


def test_nonmatching_claim_and_unrelated_branch(tmp_path):
    f = fleet(tmp_path)
    prepare(f.gw.state, Authority("writer-9"), "pause-1")
    holder = {"branch": OTHER_BRANCH, "machine": "desk-b"}
    for command, params in [
        ("issue-claim", dict(numbers=[14, 11], holder=holder)),
        ("issue-claim", dict(numbers=[14], holder={**holder, "branch": BRANCH})),
        ("issue-release", dict(number=9, holder=holder, reason="done")),
        ("issue-reserve", dict(number=7, scope="proposal", membership="7,11")),
        ("issue-label", dict(number=9, add=["blocked"])),
        ("issue-state", dict(number=9, state="open")),
    ]:
        assert code(f.call(f.foreman, command, **params)) == "SCOPE_PROTECTED", command
    assert f.call(f.foreman, "issue-get", number=9)["success"]
    assert f.issue(f.foreman, OTHER_BRANCH)["success"]


@pytest.mark.parametrize("before", [True, False])
def test_review_serialized_through_effect(tmp_path, monkeypatch, before):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    f = fleet(tmp_path)
    authority = Authority("writer-9")
    state = f.gw.state
    entered = Event()
    release = Event()
    other = Event()
    original = state.put_many

    def pause(updates):
        if ("reviews" if before else KEY) in updates:
            entered.set()
            assert release.wait(10)
        return original(updates)

    monkeypatch.setattr(state, "put_many", pause)

    def freeze():
        prepare(state, authority, "pause-1")

    def record():
        return f.review(f.session)

    def contend():
        other.set()
        return freeze() if before else record()

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(record if before else freeze)
        try:
            assert entered.wait(10)
            last = pool.submit(contend)
            assert other.wait(10)
            assert not last.done()
        finally:
            release.set()
        result = first.result()
        reply = last.result()
        if before:
            assert result["success"] and state.get("reviews")
        else:
            assert code(reply) == "SCOPE_PROTECTED"
            assert not state.get("reviews", {})


@pytest.mark.parametrize("after", [True, False])
def test_lost_resume_reply_or_failed_replace_keeps_one_outcome(tmp_path, monkeypatch, after):
    from botcore_factory.gateway.retained_scope import resume

    f = fleet(tmp_path)
    authority = Authority("writer-9")
    state = f.gw.state
    prepare(state, authority, "pause-1")
    authorized_resume(authority)
    commit = state.put_many

    def fail(updates):
        if after:
            commit(updates)
        raise OSError("interrupted")

    monkeypatch.setattr(state, "put_many", fail)
    with pytest.raises(OSError):
        resume(state, authority, "resume-1")
    restarted = fleet(tmp_path)
    assert bool(restarted.gw.state.get(KEY)) is not after
    if not after:
        assert code(restarted.issue(restarted.foreman)) == "SCOPE_PROTECTED"
    resume(restarted.gw.state, authority, "resume-1")
    assert restarted.issue(restarted.foreman)["success"]


def test_handoff_cannot_alias_retained_head_or_secondary_member(tmp_path):
    import json

    f = fleet(tmp_path)
    prepare(f.gw.state, Authority("writer-9"), "pause-1")
    assert code(f.review(f.session, OTHER_BRANCH, HEAD)) == "SCOPE_PROTECTED"
    for request in [
        dict(branch=OTHER_BRANCH, head=HEAD),
        dict(branch=OTHER_BRANCH, head="d" * 40, issues=[11]),
        {},
    ]:
        reply = f.call(
            f.session,
            "ref-publish",
            ref="refs/factory/inbox/pending",
            files={"request.json": json.dumps(request)},
            message="attempt",
        )
        assert code(reply) == "SCOPE_PROTECTED"


@pytest.mark.parametrize(
    "key", ["securityReviewReconcileQueue", "securityReviews", "pendingMerges", "pushedRefs"]
)
def test_outstanding_effect_keeps_preparation_unconfirmed(tmp_path, key):
    f = fleet(tmp_path)
    pending = {"repo": REPO, "branch": BRANCH, "head": HEAD, "closes": [11], "pending": True}
    records = (
        {"pending": pending}
        if key != "pushedRefs"
        else {f"{REPO}:refs/heads/{BRANCH}": {"pending": {"head": HEAD}}}
    )
    f.gw.state.put(key, records)
    with pytest.raises(Refusal):
        prepare(f.gw.state, Authority("writer-9"), "pause-1")
    again = fleet(tmp_path)
    assert again.gw.state.get(KEY)["pause-1"]["drained"] is False
    assert code(again.review(again.session)) == "SCOPE_PROTECTED"


@pytest.mark.parametrize("route", ["lane", "owner"])
def test_privileged_publication_and_verification_are_also_fenced(tmp_path, route):
    f = fleet(tmp_path)
    token = f.store.issue(route, "agent", f"{route}@desk-a")[0]
    prepare(f.gw.state, Authority("writer-9"), "pause-1")
    for command, arguments in [
        ("branch-push", dict(ref=f"refs/heads/{BRANCH}", head="e" * 40, bundle="b")),
        ("pr-open", dict(branch=OTHER_BRANCH, title="test", body="test", closes=[11])),
        ("verification-record", dict(head=HEAD, result="passed", summary="ok")),
    ]:
        assert code(f.call(token, command, **arguments)) == "SCOPE_PROTECTED", command


def test_interrupted_preparation_restarts_closed(tmp_path, monkeypatch):
    f = fleet(tmp_path)
    authority = Authority("writer-9")
    write = f.gw.state.put

    def interrupt(key, value):
        if key == KEY and value["pause-1"]["drained"]:
            raise OSError("confirmation failed")
        write(key, value)

    monkeypatch.setattr(f.gw.state, "put", interrupt)
    with pytest.raises(OSError):
        prepare(f.gw.state, authority, "pause-1")
    again = fleet(tmp_path)
    assert code(again.issue(again.foreman)) == "SCOPE_PROTECTED"
    prepare(again.gw.state, authority, "pause-1")
    assert again.gw.state.get(KEY)["pause-1"]["drained"]


def test_known_unrelated_inbox_remains_usable_but_unknown_overlap_is_held(tmp_path):
    import json

    f = fleet(tmp_path)
    lane = f.store.issue("lane", "agent", "lane@desk-a")[0]

    def publish(key):
        return f.call(
            f.session,
            "ref-publish",
            ref=f"refs/factory/inbox/{key}",
            files={
                "request.json": json.dumps(dict(branch=OTHER_BRANCH, head="b" * 40, issues=[45]))
            },
            message="test",
        )

    assert publish("before")["success"]
    prepare(f.gw.state, Authority("writer-9"), "pause-1")
    assert code(publish("before")) == "SCOPE_PROTECTED"
    assert code(f.call(lane, "ref-delete", ref="refs/factory/inbox/before")) == "SCOPE_PROTECTED"
    assert publish("after")["success"]
    assert f.call(lane, "ref-delete", ref="refs/factory/inbox/after")["success"]


def test_frozen_writer_cannot_file_a_parentless_followup(tmp_path):
    f = fleet(tmp_path)
    writer = f.writer(f.issue(f.foreman))
    prepare(f.gw.state, Authority(writer.id), "pause-1")
    result = f.call(
        writer,
        "issue-create",
        title="Follow-up",
        body="Test",
        labels=["needs:repro"],
        dedupe_key="once",
    )
    assert code(result) == "SCOPE_PROTECTED"


@pytest.mark.parametrize(
    "command,args",
    [
        ("issue-set", dict(number=25, parent=None)),
        ("issue-comment", dict(number=26, body="comment")),
        ("issue-label", dict(number=26, add=["needs:repro"], remove=[])),
    ],
)
def test_detach_or_edit_retained_parent_and_pull(tmp_path, command, args):
    f = fleet(tmp_path)

    def seed(data):
        data["issues"].append(dict(number=25, title="Child", state="open", parent=9, labels=[]))
        data["pullRequests"] = [
            dict(number=26, branch=BRANCH, base="main", state="open", head=HEAD, labels=[])
        ]

    f.gw.edit_world(seed)
    prepare(f.gw.state, Authority("writer-9"), "pause-1")
    result = f.call(f.foreman, command, **args)
    assert code(result) == "SCOPE_PROTECTED", result


@pytest.mark.parametrize("target", ["base", "head", "closes"])
def test_protected_open_or_update(tmp_path, target):
    f = fleet(tmp_path)
    branch = OTHER_BRANCH
    head = HEAD if target == "head" else "d" * 40
    base = BRANCH if target == "base" else "main"
    f.gw.edit_world(
        lambda d: d.update(
            refs={f"refs/heads/{branch}": head},
            pullRequests=[
                dict(
                    number=23,
                    base=base,
                    branch=branch,
                    head=head,
                    state="open",
                    closes=[9] if target == "closes" else [],
                )
            ],
        )
    )
    prepare(f.gw.state, Authority("writer-9"), "pause-1")
    with pytest.raises(Refusal, match="Retained work"):
        f.gw.gateway("lane").pr_open(REPO, branch, "title", "body", [], base)


def test_changed_pull_between_cancellation_attempts(tmp_path, monkeypatch):
    from botcore_factory.gateway import service_merge

    f = fleet(tmp_path)
    prepare(f.gw.state, Authority("writer-9"), "pause-1")
    gateway = f.gw.gateway("owner")
    initial = dict(branch=OTHER_BRANCH, head="e" * 40, base="main", number=23, autoMerge=True)
    calls = []
    monkeypatch.setattr(gateway.github, "disable_auto_merge", lambda *a: calls.append(a))
    monkeypatch.setattr(gateway, "pull_or_refuse", lambda *a: dict(initial, closes=[11]))
    with pytest.raises(Refusal, match="Retained work"):
        service_merge._cancel(gateway, REPO, initial)
    assert calls == [(REPO, 23)]


def test_reconcile_pending_siblings_independently(tmp_path, monkeypatch):
    from botcore_factory.gateway import service_merge, service_security_reviews

    f = fleet(tmp_path)
    gateway = f.gw.gateway("lane")
    state = f.gw.state
    pending = {
        f"{REPO}#{n}": dict(
            repo=REPO, number=n, branch=OTHER_BRANCH, head="d" * 40, closes=[], base=base
        )
        for n, base in [(22, BRANCH), (23, "main")]
    }
    state.put("pendingMerges", pending)
    state.put(
        "securityReviews", {"ignored": dict(pending=True, repo=REPO, branch=BRANCH, head=HEAD)}
    )
    with pytest.raises(Refusal):
        prepare(state, Authority("writer-9"), "pause-1")
    monkeypatch.setattr(gateway.github, "pull_rest", lambda *a: dict(state="merged", head="d" * 40))
    assert service_merge.reconcile_pending_merges(gateway, REPO) == [23]
    assert len(state.get("pendingMerges")) == 1
    monkeypatch.setattr(type(gateway.config), "publishes_security_review", lambda *a: True)
    monkeypatch.setattr(
        service_security_reviews, "_desired_state", lambda *a, **kw: {"status": "queued"}
    )
    result = service_security_reviews.reconcile_pending_security_reviews(gateway)
    assert result["pending"][0]["branch"] == BRANCH
    assert state.get("securityReviews")["ignored"]["pending"]


def test_exact_branch_names(tmp_path):
    state = fleet(tmp_path).gw.state
    state.put(
        "pushedRefs",
        {f"{REPO}:refs/heads/team/{BRANCH}": {"pending": {"head": "d" * 40, "previous": None}}},
    )
    prepare(state, Authority("writer-9"), "pause-1")


def test_pending_intents(tmp_path):
    from botcore_factory.gateway import claim_commit

    f = fleet(tmp_path)
    state = f.gw.state

    for extra in ({}, {"branch": BRANCH}):
        state.put(
            claim_commit.JOURNAL,
            {"pending": dict(repo=REPO, state="pending", numbers=[33], **extra)},
        )
        with pytest.raises(Refusal):
            prepare(state, Authority("writer-9"), "pause-1")
    state.put(
        claim_commit.JOURNAL,
        {"pending": dict(repo=REPO, state="pending", numbers=[33], branch=OTHER_BRANCH)},
    )
    prepare(state, Authority("writer-9"), "pause-1")
