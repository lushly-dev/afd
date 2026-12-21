"""The operator frees an ordinary claim GitHub never recorded, only on proof (#5501).

Real gateway commands over a fake GitHub, with synthetic tokens and time. The first two tests are
the two ways GitHub's answer is lost: before it recorded the claim comment, and after."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from test_gateway_reservations import BOT, REPO, Harness, code

from botcore_factory.gateway.claims import claim_body, parse_time
from botcore_factory.gateway.commands import ROUTES
from botcore_factory.gateway.github import GitHubUnavailable
from botcore_factory.gateway.state import read_journal

HOLDER = {"branch": "fix/lost", "machine": "shadow-1"}
RIVAL = {"branch": "fix/rival", "machine": "shadow-2"}
RECOVER = "issue-claim-recover"
KEYS = ("ordinaryPending", "claimMakers", "ordinaryRecoveries")


class Recovery(Harness):
    """The harness with GitHub's own clock and its repository comment feed."""

    def __init__(self, root, **extra):
        issues = [self._open_issue(n) for n in (4128, 4129, 4130)]
        super().__init__(root, issues=issues, **extra)
        self.raw_github.comment_feed = self.feed

    def feed(self, repo):
        rows = [
            {**c, "by": c["author"], "updated": c["at"], "target": f"issue#{i['number']}"}
            for i in self.raw_github.issues(repo)
            for c in i["comments"]
        ]
        return sorted(rows, key=lambda row: row["at"], reverse=True)[:100]

    def advance(self, **delta):
        at = self.clock.advance(**delta).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.edit_world(lambda world: world.update(now=at))

    def edit_issue(self, number, **change):
        self.edit_world(
            lambda world: next(i for i in world["issues"] if i["number"] == number).update(change)
        )

    def lose(self, monkeypatch, numbers, *, stored, at=None, token=None):
        """Claim ``numbers`` with GitHub answering 502 to one comment, stored or not."""
        post = self.github.add_comment

        def answer(repo, number, body):
            fails = number == (at or numbers[0])
            row = post(repo, number, body) if stored or not fails else None
            if fails:
                raise GitHubUnavailable(f"POST /repos/{repo}/issues/{number}/comments answered 502")
            return row

        with monkeypatch.context() as patch:
            patch.setattr(self.github, "add_comment", answer)
            reply = self.call(
                token or self.session_a, "issue-claim", numbers=numbers, holder=HOLDER
            )
        assert code(reply) == "GITHUB_UNAVAILABLE", reply

    def pending(self, number=4128):
        found = self.call(self.owner, "issue-claim-pending", number=number)
        assert found["success"], found
        return found["data"]

    def given(self, number=4128):
        (row,) = self.pending(number)["pending"]
        return {key: row[key] for key in ("numbers", "holder", "caller", "attempt")}

    def recover(self, **args):
        return self.call(self.owner, RECOVER, **args)

    def witness(self):
        """The gateway's next comment on another issue, as any session's claim makes."""
        done = self.call(self.foreman_b, "issue-claim", numbers=[4130], holder=RIVAL)
        assert done["success"], done

    def ready(self, args):
        """Open the recovery, let it settle and have GitHub show a later comment."""
        opened = self.recover(**args)
        assert opened["success"] and opened["data"]["state"] == "settling", opened
        self.advance(minutes=91)
        self.witness()

    def saved(self):
        return {key: self.state.get(key) for key in KEYS}


@pytest.fixture
def h(tmp_path):
    return Recovery(tmp_path)


def test_a_claim_github_never_recorded_is_freed_only_on_proof(h, monkeypatch):
    h.lose(monkeypatch, [4128], stored=False)
    retry = dict(numbers=[4128], holder=HOLDER)
    h.advance(hours=2.25)
    h.restart()
    # The incident: the caller's own retry, and every other way out, is held for good.
    assert code(h.call(h.session_a, "issue-claim", **retry)) == "CLAIM_UNCERTAIN"
    forced = dict(number=4128, holder=HOLDER, reason="stuck", force=True)
    assert code(h.call(h.owner, "issue-release", **forced)) == "CLAIM_UNCERTAIN"

    args = h.given()
    before = h.github_path.read_bytes()
    opened = h.recover(**args)
    assert opened["data"]["state"] == "settling", opened
    settles = parse_time(opened["data"]["settlesAt"])
    assert (settles - h.clock()).total_seconds() >= 90 * 60
    # The interval belongs to the first call: a restart keeps it and a repeat does not move it.
    h.clock.advance(minutes=30)
    h.restart()
    assert h.recover(**args)["data"]["settlesAt"] == opened["data"]["settlesAt"]
    assert h.github_path.read_bytes() == before

    # Neither time (past the lease too) nor the missing marker is proof.
    h.advance(hours=48)
    assert code(h.call(h.session_a, "issue-claim", **retry)) == "CLAIM_UNCERTAIN"
    held = h.saved()
    refused = h.recover(**args)
    assert code(refused) == "CLAIM_EVIDENCE_MISSING" and h.saved() == held

    h.witness()
    before = h.github_path.read_bytes()
    done = h.recover(**args)
    assert done["success"] and done["data"]["changed"], done
    assert done["data"]["evidence"]["witness"]["target"] == "issue#4130"
    assert h.github_path.read_bytes() == before
    h.restart()
    assert h.state.get("ordinaryPending") == {}
    assert list(h.state.get("claimMakers")) == [f"{REPO}#4130"]
    found = h.pending()
    assert found["pending"] == [] and found["recovered"][0]["resolvedBy"]["tokenId"] == h.owner.id

    # Free for anyone, once; a repeated recovery does not touch the new claim.
    assert h.call(h.foreman_b, "issue-claim", numbers=[4128], holder=RIVAL)["success"]
    held, before = h.saved(), h.github_path.read_bytes()
    again = h.recover(**args)
    assert again["success"] and again["data"]["changed"] is False
    assert h.saved() == held and h.github_path.read_bytes() == before
    assert code(h.call(h.session_a, "issue-claim", **retry)) == "ALREADY_CLAIMED"

    entries = [e for e in read_journal(h.state.journal_dir) if e.command == RECOVER]
    assert {e.input["attempt"] for e in entries} == {args["attempt"]}
    assert [e.result["data"]["state"] for e in entries if e.result["success"]] == [
        "settling",
        "settling",
        "resolved",
        "resolved",
    ]
    assert {e.actor.id for e in entries} == {h.owner.actor}


def test_a_claim_github_recorded_stays_with_its_caller(h, monkeypatch):
    h.lose(monkeypatch, [4128], stored=True)
    h.restart()
    args = h.given()
    held = h.saved()
    assert code(h.recover(**args)) == "CLAIM_APPLIED"
    assert h.saved() == held
    done = h.call(h.session_a, "issue-claim", numbers=[4128], holder=HOLDER)
    assert done["success"] and done["data"]["reconciled"] is True
    assert len(h.github.comments(REPO, 4128)) == 1
    assert code(h.recover(**args)) == "CLAIM_RECOVERY_MISMATCH"


def test_a_marker_that_lands_while_settling_stops_the_recovery(h, monkeypatch):
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    h.ready(args)
    row = h.state.get("ordinaryPending")[args["attempt"]]
    late = claim_body(HOLDER, parse_time(row["until"]), commit_id=args["attempt"])
    h.github.add_comment(REPO, 4128, late)
    assert code(h.recover(**args)) == "CLAIM_APPLIED"
    done = h.call(h.session_a, "issue-claim", numbers=[4128], holder=HOLDER)
    assert done["success"] and done["data"]["reconciled"] is True


@pytest.mark.parametrize("next_holder", [None, RIVAL, HOLDER])
def test_a_marker_that_lands_after_the_recovery_grants_nothing(h, monkeypatch, next_holder):
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    until = parse_time(h.state.get("ordinaryPending")[args["attempt"]]["until"])
    h.ready(args)
    assert h.recover(**args)["success"]
    if next_holder:
        claimed = h.call(h.foreman_b, "issue-claim", numbers=[4128], holder=next_holder)
        assert claimed["success"], claimed
    h.advance(minutes=1)
    h.github.add_comment(REPO, 4128, claim_body(HOLDER, until, commit_id=args["attempt"]))
    h.restart()
    rows = h.call(h.owner, "claim-list")["data"]["claims"]
    holds = [(r["holder"], r["leaseUntil"]) for r in rows if r["number"] == 4128]
    assert holds == (
        [(next_holder, claimed["data"]["claims"][0]["leaseUntil"])] if next_holder else []
    )
    # The lost claim's caller neither renews nor releases on the strength of that marker.
    late = h.call(h.session_a, "issue-release", number=4128, holder=HOLDER, reason="mine")
    expected = {None: "NOT_CLAIMED", "fix/rival": "NOT_HOLDER", "fix/lost": "CLAIM_NOT_YOURS"}
    assert code(late) == expected[next_holder and next_holder["branch"]], late
    reserve = h.call(h.foreman_a, "issue-reserve", number=4128, scope="proposal")
    assert reserve["success"] is (next_holder is None), reserve


@pytest.mark.parametrize(
    "change",
    [
        {"repo": "lushly-dev/afd"},
        {"numbers": [4129]},
        {"numbers": [4128, 4129]},
        {"holder": {**HOLDER, "machine": "shadow-2"}},
        {"holder": RIVAL},
        {"caller": {"actor": "session@shadow-2"}},
        {"caller": {"route": "foreman"}},
        {"caller": {"tokenId": "tok_other"}},
        {"caller": {"tokenId": None}},
        {"attempt": "0" * 32},
    ],
)
def test_every_part_of_the_identity_must_match(h, monkeypatch, change):
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    h.ready(args)
    held = h.saved()
    if "caller" in change:
        change = {"caller": {**args["caller"], **change["caller"]}}
    assert code(h.recover(**{**args, **change})) == "CLAIM_RECOVERY_MISMATCH"
    assert h.saved() == held
    assert h.recover(**args)["data"]["changed"]
    assert code(h.recover(**{**args, **change})) == "CLAIM_RECOVERY_MISMATCH"


def test_only_the_owner_route_recovers(h, monkeypatch):
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    for command in ("issue-claim-pending", RECOVER):
        assert [route for route, served in ROUTES.items() if command in served] == ["owner"]
    for token in (h.session_a, h.foreman_a, h.lane, h.cell):
        assert code(h.call(token, RECOVER, **args)) == "COMMAND_NOT_FOUND"
        assert code(h.call(token, "issue-claim-pending", number=4128)) == "COMMAND_NOT_FOUND"


def _comment(holder, hours=24):
    def add(h):
        until = h.clock.current.replace(day=h.clock.current.day + hours // 24)
        h.github.add_comment(REPO, 4128, claim_body(holder, until))

    return add


def _pull(branch):
    row = {"number": 9, "state": "open", "head": "a" * 40, "closes": [4128]}
    row.update({"branch": branch} if branch else {})  # A read may lack it.
    return lambda h: h.edit_world(lambda world: world["pullRequests"].append(row))


def _deleted(author):
    return lambda h: h.edit_issue(4128, deletedComments=["someone", author])


def _slot(h):
    record = {"repo": REPO, "number": 4129, "membership": "4128,4129"}
    record["expiresAt"] = "2027-01-01T00:00:00Z"
    h.state.put("reservations", {f"{REPO}#4129": {"generation": 1, "active": record}})


def _second_attempt(h):
    rows = h.state.get("ordinaryPending")
    h.state.put("ordinaryPending", {**rows, "f" * 32: {**next(iter(rows.values()))}})


def _reserved_attempt(h):
    row = {"repo": REPO, "numbers": [4128], "state": "pending"}
    h.state.put("claimTransitions", {"try-1": row})


@pytest.mark.parametrize(
    ("compete", "expected"),
    [
        (_comment(RIVAL), "OWNERSHIP_CONFLICT"),
        (_comment(HOLDER), "OWNERSHIP_CONFLICT"),
        (_pull("fix/rival"), "OWNERSHIP_CONFLICT"),
        (_pull(f"fork:{HOLDER['branch']}"), "OWNERSHIP_CONFLICT"),
        (_pull(None), "OWNERSHIP_CONFLICT"),
        (lambda h: h.edit_issue(4128, assignees=["someone"]), "OWNERSHIP_CONFLICT"),
        (lambda h: h.edit_issue(4128, labels=["status:in-progress"]), "OWNERSHIP_CONFLICT"),
        (_deleted(BOT), "CLAIM_EVIDENCE_DELETED"),
        (_deleted(None), "CLAIM_EVIDENCE_DELETED"),
        (_slot, "RESERVATION_CONFLICT"),
        (_second_attempt, "CLAIM_UNCERTAIN"),
        (_reserved_attempt, "CLAIM_UNCERTAIN"),
    ],
)
@pytest.mark.parametrize("opened", [False, True])
def test_other_ownership_refuses_opening_and_resolving(h, monkeypatch, compete, expected, opened):
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    if opened:
        h.ready(args)
    compete(h)
    held = h.saved()
    assert code(h.recover(**args)) == expected
    assert h.saved() == held


def _lapsed_rival(h):
    """A claim that ran out, with the label it left, which the lost claim was taking over."""
    taken = h.call(h.foreman_b, "issue-claim", numbers=[4128], holder=RIVAL, lease_hours=1)
    assert taken["success"], taken
    h.advance(hours=2)
    assert "status:in-progress" in h.raw_github.issue(REPO, 4128)["labels"]


@pytest.mark.parametrize(
    ("before", "after"),
    [
        (None, _pull(HOLDER["branch"])),
        (None, lambda h: h.edit_issue(4128, deletedComments=["someone"])),
        # The App's comment that only names the attempt is not its claim.
        (None, lambda h: h.github.add_comment(REPO, 4128, f"Is {h.given()['attempt']} stuck?")),
        (_lapsed_rival, None),
    ],
    ids=["own-pull", "deleted-by-another", "quoted", "lapsed-rival"],
)
def test_what_does_not_compete(h, monkeypatch, before, after):
    if before:
        before(h)
    h.lose(monkeypatch, [4128], stored=False)
    if after:
        after(h)
    args = h.given()
    h.ready(args)
    assert h.recover(**args)["data"]["changed"]
    assert h.call(h.foreman_a, "issue-claim", numbers=[4128], holder=HOLDER)["success"]


def _fail(port, method, monkeypatch):
    def down(*_args):
        raise GitHubUnavailable("answered 502")

    monkeypatch.setattr(port, method, down)


def _shorten(port, monkeypatch):
    whole = port.comments
    monkeypatch.setattr(port, "comments", lambda *args: whole(*args)[:-1])


def _edited(port, monkeypatch):
    """The second listing gives a comment another text: a rival's claim."""
    whole, body = port.comments, claim_body(RIVAL, parse_time("2027-01-01T00:00:00Z"))
    change = {"author": BOT, "body": body}
    monkeypatch.setattr(port, "comments", lambda *args: [{**c, **change} for c in whole(*args)])


def _undeclared(port, monkeypatch):
    whole = port.issue

    def issue(*args):
        found = whole(*args)
        del found["deletedComments"]
        return found

    monkeypatch.setattr(port, "issue", issue)


@pytest.mark.parametrize("opened", [False, True])
@pytest.mark.parametrize(
    ("damage", "expected"),
    [
        (lambda h, m: h.edit_issue(4128, commentsTruncated=True), "OWNERSHIP_UNCERTAIN"),
        (lambda h, m: h.edit_issue(4128, labels=[1]), "OWNERSHIP_UNCERTAIN"),
        (
            lambda h, m: h.edit_issue(4128, observedAt="2026-12-12T09:00:00Z"),
            "OWNERSHIP_EVIDENCE_STALE",
        ),
        (lambda h, m: _shorten(h.raw_github, m), "OWNERSHIP_UNCERTAIN"),
        (lambda h, m: _edited(h.raw_github, m), "OWNERSHIP_UNCERTAIN"),
        (lambda h, m: _undeclared(h.raw_github, m), "OWNERSHIP_UNCERTAIN"),
        (lambda h, m: _fail(h.raw_github, "issue", m), "GITHUB_UNAVAILABLE"),
        (lambda h, m: _fail(h.raw_github, "comments", m), "GITHUB_UNAVAILABLE"),
        (lambda h, m: _fail(h.raw_github, "comment_feed", m), "GITHUB_UNAVAILABLE"),
    ],
)
def test_a_partial_stale_or_failed_read_proves_nothing(h, monkeypatch, damage, expected, opened):
    h.github.add_comment(REPO, 4128, "An earlier remark.")
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    if opened:
        h.ready(args)
    held = h.saved()
    with monkeypatch.context() as patch:
        damage(h, patch)
        assert code(h.recover(**args)) == expected
    assert h.saved() == held


def test_reads_that_outlast_their_age_limit_prove_nothing(h, monkeypatch):
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    h.ready(args)
    held = h.saved()
    listing = h.raw_github.comments

    def slow(*given):
        h.clock.advance(seconds=31)
        return listing(*given)

    monkeypatch.setattr(h.raw_github, "comments", slow)
    late = h.recover(**args)
    assert code(late) == "OWNERSHIP_EVIDENCE_STALE"
    assert "Call again" in late["error"]["suggestion"]
    assert h.saved() == held


@pytest.mark.parametrize("wrong", ["early", "stranger", "future"])
def test_only_a_later_comment_by_the_app_is_a_witness(h, monkeypatch, wrong):
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    assert h.recover(**args)["success"]
    h.advance(minutes=89 if wrong == "early" else 91)
    h.witness()
    if wrong != "early":
        h.edit_issue(
            4130,
            comments=[
                {
                    "id": 1,
                    "author": BOT if wrong == "future" else "someone",
                    "at": "2026-12-13T00:00:00Z"
                    if wrong == "future"
                    else h.clock().strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "body": "Later.",
                }
            ],
        )
    h.advance(minutes=2)
    held = h.saved()
    assert code(h.recover(**args)) == "CLAIM_EVIDENCE_MISSING"
    assert h.saved() == held


def test_a_renewal_that_never_landed_keeps_the_earlier_claim_and_its_maker(h, monkeypatch):
    first = h.call(h.session_a, "issue-claim", numbers=[4128], holder=HOLDER, lease_hours=48)
    assert first["success"], first
    lease = first["data"]["claims"][0]["leaseUntil"]
    h.advance(hours=1)
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    h.ready(args)
    done = h.recover(**args)
    assert done["success"], done
    (maker,) = h.state.get("claimMakers")[f"{REPO}#4128"].values()
    assert maker == {"actor": h.session_a.actor, "route": "session", "leaseUntil": lease}
    stolen = h.call(h.foreman_b, "issue-release", number=4128, holder=HOLDER, reason="mine")
    assert code(stolen) == "CLAIM_NOT_YOURS"
    renewed = h.call(h.session_a, "issue-claim", numbers=[4128], holder=HOLDER)
    assert renewed["success"] and renewed["data"]["claims"][0]["renewed"] is True


def test_a_partly_recorded_batch_is_not_recovered(h, monkeypatch):
    h.lose(monkeypatch, [4128, 4129], stored=False, at=4129)
    args = h.given(4129)
    assert code(h.recover(**args)) == "CLAIM_APPLIED"
    assert args["numbers"] == [4128, 4129]


def test_a_batch_is_freed_whole(h, monkeypatch):
    h.lose(monkeypatch, [4128, 4129], stored=False)
    args = h.given()
    h.ready(args)
    done = h.recover(**args)
    assert set(done["data"]["evidence"]["issues"]) == {"4128", "4129"}
    for number in (4128, 4129):
        assert h.call(h.foreman_b, "issue-claim", numbers=[number], holder=RIVAL)["success"]


def test_a_maker_kept_before_seals_is_told_by_its_lease(h, monkeypatch):
    h.lose(monkeypatch, [4128], stored=False)
    makers = h.state.get("claimMakers")
    (key,) = makers[f"{REPO}#4128"]
    del makers[f"{REPO}#4128"][key]["seal"]
    h.state.put("claimMakers", makers)
    args = h.given()
    h.ready(args)
    assert h.recover(**args)["success"]
    assert f"{REPO}#4128" not in h.state.get("claimMakers")


@pytest.mark.parametrize("opened", [False, True])
def test_a_failed_save_changes_nothing(h, monkeypatch, opened):
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    if opened:
        h.ready(args)
    held = h.saved()
    replace = h.state.put_many

    def fail(updates):
        if "ordinaryRecoveries" in updates:
            assert not opened or set(updates) == set(KEYS)  # One replacement holds all three.
            raise OSError("disk full")
        replace(updates)

    with monkeypatch.context() as patch:
        patch.setattr(h.state, "put_many", fail)
        assert not h.recover(**args)["success"]
    h.restart()
    assert h.saved() == held
    assert h.recover(**args)["success"]


@pytest.mark.parametrize("overlap", [1, 4])
@pytest.mark.parametrize("other", ["recover", "retry", "rival", "reserve"])
def test_a_racing_change_leaves_one_owner(tmp_path, monkeypatch, other, overlap):
    h = Recovery(tmp_path, config_extra={"writeOverlap": overlap})
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    h.ready(args)
    barrier = Barrier(2)

    def run(token, command, **given):
        barrier.wait(timeout=10)
        return h.call(token, command, **given)

    calls = {
        "recover": (h.owner, RECOVER, args),
        "retry": (h.session_a, "issue-claim", dict(numbers=[4128], holder=HOLDER)),
        "rival": (h.foreman_b, "issue-claim", dict(numbers=[4128], holder=RIVAL)),
        "reserve": (h.foreman_a, "issue-reserve", dict(number=4128, scope="proposal")),
    }
    token, command, given = calls[other]
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(run, h.owner, RECOVER, **args)
        second = pool.submit(run, token, command, **given)
        done, raced = first.result(), second.result()
    assert done["success"], done
    if other == "recover":
        assert {done["data"]["changed"], raced["data"]["changed"]} == {True, False}
    else:
        assert raced["success"] or code(raced) == "CLAIM_UNCERTAIN", raced
    markers = len(h.github.comments(REPO, 4128))
    assert markers == (other in ("retry", "rival") and raced["success"])
    assert h.state.get("ordinaryPending") == {}


def test_other_issues_stay_usable_and_untouched(h, monkeypatch):
    mine = h.call(h.foreman_a, "issue-claim", numbers=[4129], holder=RIVAL)
    assert mine["success"]
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    makers = h.state.get("claimMakers")[f"{REPO}#4129"]
    h.ready(args)
    assert h.recover(**args)["success"]
    assert h.state.get("claimMakers")[f"{REPO}#4129"] == makers
    assert h.call(h.foreman_a, "issue-release", number=4129, holder=RIVAL, reason="done")["success"]
