"""The three claims #5501's recovery left held: told apart, and settled only on proof (#5504).

Real gateway commands over a fake GitHub, with synthetic tokens and time. A claim GitHub recorded
whose lease ended is settled as ``lapsed``, on every member's own marker. A batch recorded in part,
and an issue a comment was deleted from, stay held, and the refusal says which it is."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
import test_gateway_claim_recovery as lost
from test_gateway_claim_recovery import HOLDER, KEYS, RECOVER, RIVAL, Recovery
from test_gateway_reservations import BOT, REPO, code

from botcore_factory.gateway import claims
from botcore_factory.gateway.github import GitHubUnavailable
from botcore_factory.gateway.state import read_journal

RETRY = dict(numbers=[4128], holder=HOLDER)
BATCH = [4128, 4129]


@pytest.fixture
def h(tmp_path):
    return Recovery(tmp_path)


def _lapse(h, monkeypatch, numbers=(4128,), **how):
    """Lose the reply to a claim GitHub recorded, and let its lease end."""
    h.lose(monkeypatch, list(numbers), stored=True, at=numbers[-1], **how)
    h.advance(hours=25)
    return h.given()


def _land(h, args, number):
    """The attempt's comment for ``number`` arrives late, as the gateway sent it."""
    until = claims.parse_time(h.state.get("ordinaryPending")[args["attempt"]]["until"])
    h.github.add_comment(REPO, number, claims.claim_body(HOLDER, until, commit_id=args["attempt"]))


def _held(h, *numbers):
    """Nobody can claim or force-release any of ``numbers``."""
    for number in numbers:
        rival = h.call(h.foreman_b, "issue-claim", numbers=[number], holder=RIVAL)
        assert code(rival) == "CLAIM_UNCERTAIN", rival
        forced = dict(number=number, holder=HOLDER, reason="stuck", force=True)
        assert code(h.call(h.owner, "issue-release", **forced)) == "CLAIM_UNCERTAIN"


# ── 1. GitHub recorded the claim, and its lease ended before the caller retried ──────────────


def test_a_recorded_claim_whose_lease_ended_is_settled_as_history(h, monkeypatch):
    h.lose(monkeypatch, [4128], stored=True)
    args = h.given()
    live = h.recover(**args)
    assert code(live) == "CLAIM_APPLIED" and live["error"]["details"]["leaseEnded"] is False
    assert "repeat its issue-claim unchanged" in live["error"]["suggestion"]
    h.advance(hours=25)
    h.restart()
    # The lease's end alone frees nothing and renews nothing.
    assert code(h.call(h.session_a, "issue-claim", **RETRY)) == "CLAIM_UNCERTAIN"
    _held(h, 4128)

    before, makers = h.github_path.read_bytes(), h.state.get("claimMakers")
    opened = h.recover(**args)
    assert opened["success"] and opened["data"]["state"] == "settling", opened
    h.advance(minutes=91)
    assert code(h.recover(**args)) == "CLAIM_EVIDENCE_MISSING"
    _held(h, 4128)
    h.restart()
    h.witness()
    comments = h.github.comments(REPO, 4128)
    done = h.recover(**args)
    assert done["success"] and done["data"]["changed"], done
    assert done["data"]["state"] == "lapsed"
    assert done["data"]["applied"] == {"4128": str(comments[0]["id"])}
    assert h.github.comments(REPO, 4128) == comments and len(comments) == 1
    assert b"fix/lost" in before  # The claim was public throughout.

    h.restart()
    # It is history, not a claim GitHub never made: its marker and maker stay as they were.
    assert claims.void(h.state) == frozenset()
    assert h.state.get("claimMakers")[f"{REPO}#4128"] == makers[f"{REPO}#4128"]
    found = h.pending()
    assert found["pending"] == [] and found["recovered"][0]["state"] == "lapsed"

    held, before = h.saved(), h.github_path.read_bytes()
    again = h.recover(**args)
    assert again["success"] and again["data"]["changed"] is False
    assert h.saved() == held and h.github_path.read_bytes() == before
    entries = [e for e in read_journal(h.state.journal_dir) if e.command == RECOVER]
    states = [e.result["data"]["state"] for e in entries if e.result["success"]]
    assert states == ["settling", "lapsed", "lapsed"]


@pytest.mark.parametrize("next_holder", [HOLDER, RIVAL])
def test_settling_grants_no_lease_and_the_next_claim_is_a_new_one(h, monkeypatch, next_holder):
    args = _lapse(h, monkeypatch)
    h.ready(args)
    assert h.recover(**args)["data"]["state"] == "lapsed"
    rows = h.call(h.owner, "claim-list")["data"]["claims"]
    assert not [r for r in rows if r["number"] == 4128 and r["leaseUntil"] > h.clock().isoformat()]
    token = h.session_a if next_holder is HOLDER else h.foreman_b
    claimed = h.call(token, "issue-claim", numbers=[4128], holder=next_holder)
    assert claimed["success"] and "reconciled" not in claimed["data"], claimed
    assert claimed["data"]["claims"][0]["renewed"] is False
    (_, old), (_, new) = (claims.markers(c["body"])[0] for c in h.github.comments(REPO, 4128))
    assert old["commitId"] == args["attempt"] != new["commitId"]
    if next_holder is RIVAL:
        assert code(h.call(h.session_a, "issue-claim", **RETRY)) == "ALREADY_CLAIMED"


def test_a_claim_that_stopped_at_its_label_lapses_too(h, monkeypatch):
    def down(*_args):
        raise GitHubUnavailable("POST /labels answered 502")

    with monkeypatch.context() as patch:
        patch.setattr(h.github, "add_labels", down)
        assert code(h.call(h.session_a, "issue-claim", **RETRY)) == "GITHUB_UNAVAILABLE"
    h.advance(hours=25)
    args = h.given()
    h.ready(args)
    assert h.recover(**args)["data"]["state"] == "lapsed"


def test_a_marker_that_lands_after_its_lease_settles_afresh(h, monkeypatch):
    """It was still on its way when the recovery was opened, so that opening proves nothing."""
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    first = h.recover(**args)["data"]
    assert first["state"] == "settling" and "applied" not in first
    h.advance(hours=25)
    _land(h, args, 4128)
    h.witness()
    again = h.recover(**args)["data"]
    assert again["state"] == "settling" and again["applied"]
    assert again["settlesAt"] > first["settlesAt"]
    _held(h, 4128)
    h.advance(minutes=91)
    assert code(h.recover(**args)) == "CLAIM_EVIDENCE_MISSING"
    done = h.call(h.foreman_b, "issue-claim", numbers=[4130], holder=RIVAL)
    assert done["success"], done
    assert h.recover(**args)["data"]["state"] == "lapsed"


def test_a_renewal_that_landed_ends_with_its_own_lease(h, monkeypatch):
    first = h.call(h.session_a, "issue-claim", **RETRY, lease_hours=72)
    assert first["success"], first
    h.advance(hours=1)
    args = _lapse(h, monkeypatch)  # The renewal's 24 hours replaced the 72.
    h.ready(args)
    assert h.recover(**args)["data"]["state"] == "lapsed"
    assert h.call(h.foreman_b, "issue-claim", numbers=[4128], holder=RIVAL)["success"]


def test_a_lapsed_renewal_does_not_excuse_another_live_claim_of_its_holder(h, monkeypatch):
    assert h.call(h.session_a, "issue-claim", **RETRY, lease_hours=72)["success"]
    args = _lapse(h, monkeypatch)
    lost._comment(HOLDER)(h)
    assert code(h.recover(**args)) == "OWNERSHIP_CONFLICT"


def test_a_marker_only_the_feed_shows_settles_nothing(h, monkeypatch):
    """The issue's own reads lag behind the repository's feed."""
    h.lose(monkeypatch, [4128], stored=False)
    args = h.given()
    h.ready(args)
    held, feed = h.saved(), h.raw_github.comment_feed
    until = claims.parse_time(h.state.get("ordinaryPending")[args["attempt"]]["until"])
    row = {
        "id": 1,
        "by": BOT,
        "at": claims.iso(h.clock()),
        "body": claims.claim_body(HOLDER, until, commit_id=args["attempt"]),
    }
    monkeypatch.setattr(h.raw_github, "comment_feed", lambda repo: [row, *feed(repo)])
    refused = h.recover(**args)
    assert code(refused) == "CLAIM_APPLIED"
    assert "Call again" in refused["error"]["suggestion"]
    assert h.saved() == held


def test_a_second_comment_only_the_feed_shows_settles_nothing(h, monkeypatch):
    args = _lapse(h, monkeypatch)
    h.ready(args)
    held, feed = h.saved(), h.raw_github.comment_feed
    copy = {**h.github.comments(REPO, 4128)[0], "id": 1, "by": BOT}
    monkeypatch.setattr(h.raw_github, "comment_feed", lambda repo: [copy, *feed(repo)])
    refused = h.recover(**args)
    assert code(refused) == "CLAIM_APPLIED"
    assert "Call again" in refused["error"]["suggestion"]
    assert h.saved() == held


@pytest.mark.parametrize("opened", [False, True])
@pytest.mark.parametrize(
    ("compete", "expected"),
    [
        (lost._comment(RIVAL), "OWNERSHIP_CONFLICT"),
        (lost._comment(HOLDER), "OWNERSHIP_CONFLICT"),
        (lost._pull("fix/rival"), "OWNERSHIP_CONFLICT"),
        (lambda h: h.edit_issue(4128, assignees=["someone"]), "OWNERSHIP_CONFLICT"),
        (lost._deleted(BOT), "CLAIM_EVIDENCE_DELETED"),
        (lost._deleted(None), "CLAIM_EVIDENCE_DELETED"),
        (lost._slot, "RESERVATION_CONFLICT"),
        (lost._second_attempt, "CLAIM_UNCERTAIN"),
        (lost._reserved_attempt, "CLAIM_UNCERTAIN"),
    ],
)
def test_other_ownership_keeps_a_lapsed_claim_held(h, monkeypatch, compete, expected, opened):
    args = _lapse(h, monkeypatch)
    if opened:
        h.ready(args)
    compete(h)
    held = h.saved()
    assert code(h.recover(**args)) == expected
    assert h.saved() == held


def _rewrite(change):
    """Edit the claim comment's own marker."""

    def edit(h):
        def mutate(world):
            issue = next(i for i in world["issues"] if i["number"] == 4128)
            ((kind, value),) = claims.markers(issue["comments"][0]["body"])
            issue["comments"][0]["body"] = claims.marker_text(kind, {**value, **change})

        h.edit_world(mutate)

    return edit


def _rewrite_comment(h, **change):
    (comment,) = h.github.comments(REPO, 4128)
    h.edit_issue(4128, comments=[{**comment, **change}])


def _twice(h):
    body = h.github.comments(REPO, 4128)[0]["body"]
    h.github.add_comment(REPO, 4128, body)


@pytest.mark.parametrize("opened", [False, True])
@pytest.mark.parametrize(
    "alter",
    [
        _rewrite({"leaseUntil": "2026-12-12T00:00:00Z"}),
        _rewrite({"branch": "fix/other"}),
        _rewrite({"machine": "shadow-2"}),
        _twice,
        lambda h: _rewrite_comment(h, author=None),
        lambda h: _rewrite_comment(h, author="ghost"),
    ],
    ids=["lease", "branch", "machine", "twice", "no-author", "ghost"],
)
def test_a_marker_that_is_not_the_one_sent_settles_nothing(h, monkeypatch, alter, opened):
    args = _lapse(h, monkeypatch)
    if opened:
        h.ready(args)
    alter(h)
    held = h.saved()
    refused = h.recover(**args)
    assert code(refused) == "CLAIM_APPLIED", refused
    assert refused["error"]["details"]["altered"] == [4128]
    assert "issue-claim" not in refused["error"]["suggestion"]
    assert h.saved() == held


def test_a_label_no_standing_claim_accounts_for_keeps_a_lapsed_claim_held(h, monkeypatch):
    """The issue was closed and reopened since, which ends the claim but leaves the label."""
    args = _lapse(h, monkeypatch)
    h.edit_issue(4128, lastClosedAt=claims.iso(h.clock()), labels=["status:in-progress"])
    assert code(h.recover(**args)) == "OWNERSHIP_CONFLICT"
    h.edit_issue(4128, labels=["status:planned"])
    h.ready(args)
    assert h.recover(**args)["data"]["state"] == "lapsed"


# ── 2. Only some of a batch's comments arrived ───────────────────────────────────────────────


@pytest.mark.parametrize("stopped", ["unstored", "unsent"])
def test_a_partly_recorded_batch_names_each_member_and_frees_none(h, monkeypatch, stopped):
    if stopped == "unstored":
        h.lose(monkeypatch, BATCH, stored=False, at=4129)
    else:  # The first reply was lost, so the second comment was never sent.
        h.lose(monkeypatch, BATCH, stored=True, at=4128)
    args = h.given()
    for wait in (0, 25, 48):
        h.advance(hours=wait)
        h.restart()
        held, before = h.saved(), h.github_path.read_bytes()
        refused = h.recover(**args)
        assert code(refused) == "CLAIM_APPLIED", refused
        details = refused["error"]["details"]
        assert (details["recorded"], details["missing"]) == ([4128], [4129])
        assert details["leaseEnded"] is (wait > 0)
        # The caller's retry cannot finish a part, so nobody is sent to it.
        assert "repeat its issue-claim" not in refused["error"]["suggestion"]
        retry = h.call(h.session_a, "issue-claim", numbers=BATCH, holder=HOLDER)
        assert code(retry) == "CLAIM_UNCERTAIN"
        for part in ([4128], [4129], [4129, 4128]):
            assert code(h.recover(**{**args, "numbers": part})) == "CLAIM_RECOVERY_MISMATCH"
        _held(h, *BATCH)
        assert h.saved() == held and h.github_path.read_bytes() == before


def test_a_part_that_lands_while_settling_stops_the_whole_batch(h, monkeypatch):
    h.lose(monkeypatch, BATCH, stored=False)
    args = h.given()
    h.ready(args)
    _land(h, args, 4129)
    h.advance(hours=25)
    held = h.saved()
    refused = h.recover(**args)
    assert code(refused) == "CLAIM_APPLIED"
    assert refused["error"]["details"]["missing"] == [4128]
    assert h.saved() == held


@pytest.mark.parametrize("ended", [False, True])
def test_a_batch_whose_last_comment_lands_late_is_whole(h, monkeypatch, ended):
    h.lose(monkeypatch, BATCH, stored=False, at=4129)
    args = h.given()
    if ended:
        h.advance(hours=25)
    _land(h, args, 4129)
    if not ended:
        done = h.call(h.session_a, "issue-claim", numbers=BATCH, holder=HOLDER)
        assert done["success"] and done["data"]["reconciled"] is True
        return
    h.ready(args)
    done = h.recover(**args)
    assert done["data"]["state"] == "lapsed" and set(done["data"]["evidence"]["issues"]) == {
        "4128",
        "4129",
    }
    for number in BATCH:
        assert h.call(h.foreman_b, "issue-claim", numbers=[number], holder=RIVAL)["success"]


# ── 3. A comment that may have been the claim's was deleted ──────────────────────────────────


@pytest.mark.parametrize("author", [BOT, None])
def test_a_deleted_comment_keeps_the_claim_held_for_good(h, monkeypatch, author):
    h.lose(monkeypatch, [4128], stored=True)
    args = h.given()
    h.edit_issue(4128, comments=[], deletedComments=["someone", author])
    for wait in (0, 25, 48):
        h.advance(hours=wait)
        h.restart()
        held = h.saved()
        refused = h.recover(**args)
        assert code(refused) == "CLAIM_EVIDENCE_DELETED", refused
        assert h.saved() == held
        _held(h, 4128)


def test_a_partial_batch_says_where_a_comment_was_deleted(h, monkeypatch):
    h.lose(monkeypatch, BATCH, stored=True, at=4129)
    args = h.given()
    h.edit_issue(4129, comments=[], deletedComments=[None])
    details = h.recover(**args)["error"]["details"]
    assert (details["recorded"], details["missing"], details["unclear"]) == ([4128], [4129], [4129])


@pytest.mark.parametrize(
    "replaced", [lambda _: [], lambda row: [{**row, "id": 1}]], ids=["gone", "another"]
)
def test_a_marker_seen_at_opening_and_gone_later_is_not_a_lost_claim(h, monkeypatch, replaced):
    """GitHub names no deletion, so only the opening's own record says the comment was there."""
    args = _lapse(h, monkeypatch)
    h.ready(args)
    h.edit_issue(4128, comments=replaced(h.github.comments(REPO, 4128)[0]))
    h.restart()
    held = h.saved()
    refused = h.recover(**args)
    assert code(refused) == "CLAIM_EVIDENCE_DELETED", refused
    assert h.saved() == held
    _held(h, 4128)


@pytest.mark.parametrize("author", [BOT, None, "ghost"])
@pytest.mark.parametrize("numbers", [[4128], BATCH], ids=["whole", "part"])
def test_an_edited_comment_is_not_a_missing_one(h, monkeypatch, numbers, author):
    """Its marker can be edited away, and GitHub lists no deletion."""
    h.lose(monkeypatch, numbers, stored=True)
    args = h.given()
    assert code(h.recover(**args)) == "CLAIM_APPLIED"
    _rewrite_comment(h, author=author, body="Moderated.", updated="2026-12-13T00:00:00Z")
    for wait in (0, 25):
        h.advance(hours=wait)
        held = h.saved()
        assert code(h.recover(**args)) == "CLAIM_EVIDENCE_DELETED"
        assert h.saved() == held
        _held(h, *numbers)


@pytest.mark.parametrize("opened", [False, True])
@pytest.mark.parametrize(
    "damage",
    [
        lambda h, m: h.edit_issue(4129, commentsTruncated=True),
        lambda h, m: lost._undeclared(h.raw_github, m),
        lambda h, m: lost._shorten(h.raw_github, m),
        lambda h, m: lost._edited(h.raw_github, m),
    ],
    ids=["truncated", "no-deletion-list", "listings-disagree", "edited-between-reads"],
)
def test_an_incomplete_history_settles_no_member(h, monkeypatch, damage, opened):
    args = _lapse(h, monkeypatch, BATCH)
    if opened:
        h.ready(args)
    held = h.saved()
    with monkeypatch.context() as patch:
        damage(h, patch)
        assert code(h.recover(**args)) == "OWNERSHIP_UNCERTAIN"
    assert h.saved() == held


def test_reads_that_disagree_about_the_marker_do_not_show_it_missing(h, monkeypatch):
    """A close since the claim ends it, so comparing standing claims would not see this."""
    h.lose(monkeypatch, [4128], stored=True)
    args = h.given()
    h.advance(hours=25)
    h.edit_issue(4128, lastClosedAt=claims.iso(h.clock()))
    whole = h.raw_github.issue

    def lagging(repo, number):
        found = whole(repo, number)
        return found and {**found, "comments": [{**c, "body": ""} for c in found["comments"]]}

    monkeypatch.setattr(h.raw_github, "issue", lagging)
    monkeypatch.setattr(h.raw_github, "comment_feed", lambda repo: [])
    assert code(h.recover(**args)) == "OWNERSHIP_UNCERTAIN"


def test_a_removed_accounts_marker_reads_the_same_from_both_apis(h, monkeypatch):
    """GraphQL names nobody and REST says ``ghost``: one unnamed author, not two reads apart."""
    args = _lapse(h, monkeypatch)
    _rewrite_comment(h, author=None)
    whole = h.raw_github.comments
    monkeypatch.setattr(
        h.raw_github, "comments", lambda *of: [{**c, "author": "ghost"} for c in whole(*of)]
    )
    refused = h.recover(**args)
    assert code(refused) == "CLAIM_APPLIED", refused
    assert refused["error"]["details"]["altered"] == [4128]


# ── What holds for every case ────────────────────────────────────────────────────────────────


def test_settling_a_lapsed_claim_is_one_write(h, monkeypatch):
    args = _lapse(h, monkeypatch)
    h.ready(args)
    held = h.saved()
    replace = h.state.put_many

    def fail(updates):
        if "ordinaryRecoveries" in updates:
            assert set(updates) == set(KEYS) - {"claimMakers"}
            raise OSError("disk full")
        replace(updates)

    with monkeypatch.context() as patch:
        patch.setattr(h.state, "put_many", fail)
        assert not h.recover(**args)["success"]
    h.restart()
    assert h.saved() == held
    assert h.recover(**args)["data"]["state"] == "lapsed"


@pytest.mark.parametrize("overlap", [1, 4])
@pytest.mark.parametrize("other", ["recover", "retry", "rival", "reserve"])
def test_a_race_with_settling_a_lapsed_claim_leaves_one_owner(
    tmp_path, monkeypatch, other, overlap
):
    h = Recovery(tmp_path, config_extra={"writeOverlap": overlap})
    args = _lapse(h, monkeypatch)
    h.ready(args)
    barrier = Barrier(2)

    def run(token, command, **given):
        barrier.wait(timeout=10)
        return h.call(token, command, **given)

    token, command, given = {
        "recover": (h.owner, RECOVER, args),
        "retry": (h.session_a, "issue-claim", RETRY),
        "rival": (h.foreman_b, "issue-claim", dict(numbers=[4128], holder=RIVAL)),
        "reserve": (h.foreman_a, "issue-reserve", dict(number=4128, scope="proposal")),
    }[other]
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(run, h.owner, RECOVER, **args)
        second = pool.submit(run, token, command, **given)
        done, raced = first.result(), second.result()
    assert done["success"] and done["data"]["state"] == "lapsed", done
    if other == "recover":
        assert {done["data"]["changed"], raced["data"]["changed"]} == {True, False}
    else:
        assert raced["success"] or code(raced) == "CLAIM_UNCERTAIN", raced
    markers = len(h.github.comments(REPO, 4128))
    assert markers == 1 + (other in ("retry", "rival") and raced["success"])
    assert h.state.get("ordinaryPending") == {}


def test_unrelated_claims_are_untouched(h, monkeypatch):
    assert h.call(h.foreman_a, "issue-claim", numbers=[4129], holder=RIVAL, lease_hours=48)[
        "success"
    ]
    args = _lapse(h, monkeypatch)
    makers = h.state.get("claimMakers")[f"{REPO}#4129"]
    h.ready(args)
    assert h.recover(**args)["data"]["state"] == "lapsed"
    assert h.state.get("claimMakers")[f"{REPO}#4129"] == makers
    assert h.call(h.foreman_a, "issue-release", number=4129, holder=RIVAL, reason="done")["success"]
