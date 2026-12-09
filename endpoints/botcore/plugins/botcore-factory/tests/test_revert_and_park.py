"""Tests for ``lane-revert`` and ``cell-park`` (Jobs 11 & 16, lushly-dev/afd#3508)."""

from __future__ import annotations

import pytest

from botcore_factory import experience, records, status
from botcore_factory.claims import Claim, claim_body, current_claim, park_body, parse_time
from botcore_factory.fixture_parts import FixtureGitHub
from botcore_factory.world import WorldError


def _failing_host(run, failing_method: str, *, on_number: int | None = None):
    """Build a factory host whose GitHub port fails one write method."""

    class FailingGitHub(FixtureGitHub):
        def add_comment(self, number, body):
            if failing_method == "add_comment" and (on_number is None or number == on_number):
                raise WorldError(f"add_comment failed on #{number}")
            return super().add_comment(number, body)

        def assign_issue(self, number, assignee="@me"):
            if failing_method == "assign_issue" and (on_number is None or number == on_number):
                raise WorldError(f"assign_issue failed on #{number}")
            return super().assign_issue(number, assignee)

        def edit_labels(self, number, add=(), remove=()):
            if failing_method == "edit_labels" and (on_number is None or number == on_number):
                raise WorldError(f"edit_labels failed on #{number}")
            return super().edit_labels(number, add, remove)

    return run.host(github=FailingGitHub(run.world.github.store))


async def test_lane_revert_opens_one_revert_pr_per_merged_pr_and_records_facts(make_run):
    run = make_run("running")
    result = await run.call(
        "lane_revert", prs=[512, 515], reason="Table sorting broke on empty rows"
    )
    assert result.success, result.error
    assert len(result.data["revertPrs"]) == 2
    assert result.data["reverts"] == [
        {"pr": 512, "revertPr": result.data["revertPrs"][0]},
        {"pr": 515, "revertPr": result.data["revertPrs"][1]},
    ]
    assert result.data["reason"] == "Table sorting broke on empty rows"

    world = run.world_data()
    for orig, rev in zip([512, 515], result.data["revertPrs"], strict=True):
        pr_obj = world["prs"][str(rev)]
        assert pr_obj["reverts"] == orig
        assert "Table sorting broke on empty rows" in pr_obj["body"]

    reverted_records = [r for r in run.store.read_records() if r["kind"] == "reverted"]
    assert len(reverted_records) == 2
    assert {r["pr"] for r in reverted_records} == {512, 515}
    assert all(r["schema"] == records.SCHEMA for r in reverted_records)


async def test_lane_revert_refuses_already_reverted_pr(make_run):
    run = make_run("running")
    first = await run.call("lane_revert", prs=[512], reason="First revert")
    assert first.success
    second = await run.call("lane_revert", prs=[512], reason="Second revert")
    assert not second.success
    assert second.error.code == "ALREADY_REVERTED"
    assert second.error.details["revertPr"] == first.data["revertPrs"][0]


async def test_lane_revert_refuses_unknown_pr_atomically_before_opening_any(make_run):
    run = make_run("running")
    result = await run.call("lane_revert", prs=[512, 999], reason="Mistyped number")
    assert not result.success
    assert result.error.code == "NOT_FOUND"
    assert "lane-report" in (result.error.suggestion or "")
    # No revert PR should have been opened for #512 when #999 failed validation.
    assert run.world_data().get("prs", {}) == {}
    assert [r for r in run.store.read_records() if r["kind"] == "reverted"] == []


async def test_lane_revert_refuses_unmerged_factory_pr_and_allows_live_merged_fallback(make_run):
    run = make_run("running")
    with run.store.update("seed-open-pr") as state:
        state["queue"][0]["pr"] = 701
        state["queue"][0]["state"] = "merging"
    run.change_world(
        prs={
            "701": {
                "branch": "feat/export-csv",
                "base": "main",
                "title": "Export CSV",
                "body": "",
                "head": "b2c3d4e",
                "state": "OPEN",
            }
        }
    )

    result = await run.call("lane_revert", prs=[701], reason="Not yet merged")
    assert not result.success
    assert result.error.code == "NOT_MERGED"
    assert "lane-status" in (result.error.suggestion or "") or "lane-drop" in (
        result.error.suggestion or ""
    )

    # Once GitHub reports the queued PR as MERGED, lane-revert allows reverting it.
    world = run.world_data()
    world["prs"]["701"]["state"] = "MERGED"
    run.change_world(prs=world["prs"])
    merged_res = await run.call("lane_revert", prs=[701], reason="Merged before lane landed it")
    assert merged_res.success, merged_res.error
    assert len(merged_res.data["revertPrs"]) == 1


async def test_lane_revert_accepts_pr_from_merged_records_only_and_ignores_bool_noise(make_run):
    run = make_run()
    with run.store.update("bool-noise") as state:
        state["runs"].append({"id": "run-noise", "prs": [{"number": True}]})
    run.store.append_record(
        records.make(
            "merged",
            "2030-01-01T01:00:00Z",
            "run-1",
            branch="fix/from-record",
            attempt=1,
            pr=810,
        )
    )
    bad_one = await run.call("lane_revert", prs=[1], reason="Bool True must not match PR #1")
    assert not bad_one.success and bad_one.error.code == "NOT_FOUND"

    result = await run.call("lane_revert", prs=[810], reason="Regression in record")
    assert result.success, result.error
    assert len(result.data["revertPrs"]) == 1


@pytest.mark.parametrize(
    ("prs", "reason"),
    [
        ([], "Empty PR list"),
        ([0], "Non-positive PR"),
        ([-5], "Negative PR"),
        ([512, 512], "Duplicate PR"),
        ([512], "   "),
    ],
)
async def test_lane_revert_validates_inputs(make_run, prs, reason):
    run = make_run("running")
    result = await run.call("lane_revert", prs=prs, reason=reason)
    assert not result.success
    assert result.error.code == "VALIDATION_ERROR"


async def test_lane_revert_records_already_opened_reverts_on_partial_write_failure(make_run):
    run = make_run("running")
    run.change_world(outcomes={"revertPr": {"515": "fail: conflict reverting 515"}})

    result = await run.call("lane_revert", prs=[512, 515], reason="Revert both")
    assert not result.success
    assert result.error.code == "WRITE_FAILED"
    assert result.error.details["revertPrs"] == [600]
    reverted = [r for r in run.store.read_records() if r["kind"] == "reverted"]
    assert len(reverted) == 1 and reverted[0]["pr"] == 512 and reverted[0]["revertPr"] == 600


async def test_lane_revert_and_cell_park_are_refused_on_factory_cell_host(make_run):
    run = make_run("running")
    cell_host = run.host("factory-cell")
    r1 = await run.call("lane_revert", cell_host, prs=[512], reason="no")
    r2 = await run.call("cell_park", cell_host, branch="fix/parser-empty-input", question="why?")
    assert not r1.success and r1.error.code == "COMMAND_NOT_FOUND"
    assert not r2.success and r2.error.code == "COMMAND_NOT_FOUND"


async def test_cell_park_assigns_owner_keeps_issue_check_clean_and_drop_uses_triage(make_run):
    run = make_run("backlog")
    parked = await run.call(
        "cell_park",
        branch="fix/client-timeout",
        question="Should a timeout retry or fail at once?",
    )
    assert parked.success, parked.error
    assert parked.data["parked"] is True
    assert parked.data["issues"] == [205]

    factory = run.factory()
    issue_205 = factory.world.github.get_issue(205)
    assert "needs:decision" in issue_205.labels
    assert "status:in-progress" in issue_205.labels
    assert "owner" in issue_205.assignees
    comments = factory.world.github.comments(205)
    assert any("Should a timeout retry or fail at once?" in c.body for c in comments)
    claim = current_claim(comments, factory.world.clock.now())
    assert claim is not None and claim.branch == "fix/client-timeout"
    assert (parse_time(claim.lease_until) - factory.world.clock.now()).days >= 7

    # Label rules must report zero violations on the parked issue.
    checked = await run.call("issue_check", numbers=[205])
    assert checked.success and checked.data["violations"] == []

    # Seat is freed and waitingOnOwner counts 3 (issue 204, parked issue 205, sign-in ev-41).
    st = status.lane_status(factory, None, None)
    assert st["cells"] == []
    assert st["waitingOnOwner"] == 3

    # owner-queue does not double-count the parked cell, carries its branch, and sorts
    # timestamped items ahead of untimestamped items (ev-41 has no timestamp in backlog.json).
    after_oq = experience.owner_queue(factory)
    assert len(after_oq["items"]) == 3
    assert [item["ref"] for item in after_oq["items"]] == ["204", "205", "ev-41"]
    item_205 = after_oq["items"][1]
    assert item_205["kind"] == "decision"
    assert item_205["branch"] == "fix/client-timeout"
    assert item_205["question"] == "Should a timeout retry or fail at once?"
    assert item_205["answered"] is False

    # Dropping a parked cell must restore status:triage (never status:planned with needs:decision).
    dropped = await run.call("lane_drop", branch="fix/client-timeout", reason="Decision deferred")
    assert dropped.success, dropped.error
    issue_205_after_drop = run.factory().world.github.get_issue(205)
    assert "status:triage" in issue_205_after_drop.labels
    assert "status:planned" not in issue_205_after_drop.labels
    assert "status:in-progress" not in issue_205_after_drop.labels
    assert "needs:decision" in issue_205_after_drop.labels
    checked_after_drop = await run.call("issue_check", numbers=[205])
    assert checked_after_drop.success and checked_after_drop.data["violations"] == []


async def test_owner_queue_handles_same_account_replies_quote_replies_and_orphaned_park(make_run):
    run = make_run("backlog")
    question = "Should a timeout retry or fail at once?"
    # Simulate real GitHub where gh posts under the owner's own login ("Falkicon").
    world = run.world_data()
    for raw in world["issues"]:
        if raw["number"] == 205:
            raw["labels"].append("needs:decision")
            raw["assignees"] = ["Falkicon"]
            raw["comments"] = [
                {
                    "id": "c1",
                    "body": claim_body(
                        Claim("fix/client-timeout", "host-1", "2030-01-04T00:00:00Z")
                    ),
                    "author": "Falkicon",
                    "createdAt": "2030-01-01T13:00:00Z",
                },
                {
                    "id": "c2",
                    "body": park_body(
                        Claim("fix/client-timeout", "host-1", "2030-01-10T00:00:00Z"),
                        question,
                    ),
                    "author": "Falkicon",
                    "createdAt": "2030-01-03T00:00:00Z",
                },
                # A later lease renewal must NOT count as an owner answer.
                {
                    "id": "c3",
                    "body": claim_body(
                        Claim("fix/client-timeout", "host-1", "2030-01-17T00:00:00Z")
                    ),
                    "author": "Falkicon",
                    "createdAt": "2030-01-03T01:00:00Z",
                },
            ]
    run.change_world(issues=world["issues"])
    with run.store.update("park-state") as state:
        state["cells"][0].update(state="parked", question=question, parkedAt="2030-01-03T00:00:00Z")

    oq_unanswered = experience.owner_queue(run.factory())
    item = next(i for i in oq_unanswered["items"] if i["ref"] == "205")
    assert item["question"] == question
    assert item["answered"] is False

    # Same-account owner reply that quotes the question verbatim must mark answered=True.
    world = run.world_data()
    for raw in world["issues"]:
        if raw["number"] == 205:
            raw["comments"].append(
                {
                    "id": "c4",
                    "body": f"> {question}\n\nFail at once.",
                    "author": "Falkicon",
                    "createdAt": "2030-01-03T02:00:00Z",
                }
            )
    run.change_world(issues=world["issues"])

    oq_answered = experience.owner_queue(run.factory())
    item_ans = next(i for i in oq_answered["items"] if i["ref"] == "205")
    assert item_ans["question"] == question
    assert item_ans["answered"] is True

    # Even if the cell is no longer parked in local state (e.g. dropped or recovered),
    # owner_queue still surfaces the park question (never raw claim noise or the reply).
    with run.store.update("forget-cell") as state:
        state["cells"] = []
    oq_orphan = experience.owner_queue(run.factory())
    item_orphan = next(i for i in oq_orphan["items"] if i["ref"] == "205")
    assert item_orphan["question"] == question
    assert item_orphan["answered"] is True


async def test_owner_queue_full_comment_quote_reply_marks_answered(make_run):
    """GitHub's Quote reply prefixes every raw line with `> `, including the claim marker."""
    run = make_run("backlog")
    question = "Should a timeout retry or fail at once?"
    raw_park = park_body(
        Claim("fix/client-timeout", "host-1", "2030-01-10T00:00:00Z"),
        question,
    )
    quoted_reply = "\n".join(f"> {line}" for line in raw_park.splitlines()) + "\n\nFail at once."
    world = run.world_data()
    for raw in world["issues"]:
        if raw["number"] == 205:
            raw["labels"].append("needs:decision")
            raw["assignees"] = ["Falkicon"]
            raw["comments"] = [
                {
                    "id": "c1",
                    "body": raw_park,
                    "author": "Falkicon",
                    "createdAt": "2030-01-03T00:00:00Z",
                },
                {
                    "id": "c2",
                    "body": quoted_reply,
                    "author": "Falkicon",
                    "createdAt": "2030-01-03T01:00:00Z",
                },
            ]
    run.change_world(issues=world["issues"])
    with run.store.update("park-state") as state:
        state["cells"][0].update(state="parked", question=question, parkedAt="2030-01-03T00:00:00Z")
    oq = experience.owner_queue(run.factory())
    item = next(i for i in oq["items"] if i["ref"] == "205")
    assert item["question"] == question
    assert item["answered"] is True


async def test_owner_queue_multi_issue_parked_cell_subset_fallback(make_run):
    run = make_run("backlog")
    world = run.world_data()
    # Mark only 205 as needs:decision while the parked cell owns [205, 206].
    for raw in world["issues"]:
        if raw["number"] == 205:
            raw["labels"].append("needs:decision")
            raw["assignees"] = ["owner"]
    run.change_world(issues=world["issues"])
    with run.store.update("multi-issue-park") as state:
        state["cells"][0].update(
            issues=[205, 206],
            state="parked",
            question="Shared question?",
            parkedAt="2030-01-03T00:00:00Z",
        )
    oq = experience.owner_queue(run.factory())
    # Issue 206 lacks needs:decision so the parked cell fallback still surfaces the branch.
    assert any(i["kind"] == "parked" and i["ref"] == "fix/client-timeout" for i in oq["items"])


async def test_cell_park_write_failed_leaves_cell_active_and_validating_run_untouched(make_run):
    run = make_run("running")
    run.world.validation_lock.try_acquire("slot:1", run.world.github.repository(), 4_000_000)
    with run.store.update("seed-validating") as state:
        state["queue"][0].update(state="validating", slot="1", run="run-val-1")
    procs = dict(run.world_data().get("processes") or {})
    procs["running"] = {"run-val-1": {"kind": "validate"}}
    run.change_world(
        originQueueRefs=[{"branch": "feat/export-csv", "head": "b2c3d4e"}],
        processes=procs,
    )

    # Failing add_comment leaves issue unlabelled, cell active, and validating run alive.
    bad_host = _failing_host(run, "add_comment")
    failed = await run.call(
        "cell_park", bad_host, branch="feat/export-csv", question="Need product call"
    )
    assert not failed.success
    assert failed.error.code == "WRITE_FAILED"
    assert failed.error.details["parked"] == []
    issue_104 = run.factory().world.github.get_issue(104)
    assert "needs:decision" not in issue_104.labels
    assert run.state()["queue"][0]["state"] == "validating"
    assert "run-val-1" in run.world_data()["processes"]["running"]
    assert run.world_data()["originQueueRefs"] == [{"branch": "feat/export-csv", "head": "b2c3d4e"}]

    # When GitHub succeeds, parking a validating cell kills its run, deletes its queue ref,
    # releases the validation lock slot, and keeps the worktree intact.
    ok = await run.call("cell_park", branch="feat/export-csv", question="Need product call")
    assert ok.success, ok.error
    assert "run-val-1" not in run.world_data()["processes"]["running"]
    assert run.world_data()["originQueueRefs"] == []
    assert run.world.validation_lock.status()["owner"] is None
    assert "wt/export-csv" in run.world_data()["worktrees"]
    assert all(e["branch"] != "feat/export-csv" for e in run.state()["queue"])


async def test_cell_park_retry_skips_duplicate_comment_after_label_failure(make_run):
    run = make_run("backlog")
    bad_host = _failing_host(run, "edit_labels")
    failed = await run.call(
        "cell_park", bad_host, branch="fix/client-timeout", question="Retry question?"
    )
    assert not failed.success and failed.error.code == "WRITE_FAILED"
    comments_after_fail = run.factory().world.github.comments(205)
    assert sum("Retry question?" in c.body for c in comments_after_fail) == 1

    # Retrying cell-park succeeds without posting a duplicate question comment.
    ok = await run.call("cell_park", branch="fix/client-timeout", question="Retry question?")
    assert ok.success, ok.error
    comments_after_ok = run.factory().world.github.comments(205)
    assert sum("Retry question?" in c.body for c in comments_after_ok) == 1


async def test_lane_enqueue_reentry_clears_parked_fields(make_run):
    run = make_run("running")
    parked = await run.call(
        "cell_park", branch="fix/parser-empty-input", question="Which empty behavior?"
    )
    assert parked.success
    enqueued = await run.call("lane_enqueue", worktree="wt/parser", title="Handle empty input")
    assert enqueued.success, enqueued.error
    cell = next(c for c in run.state()["cells"] if c["branch"] == "fix/parser-empty-input")
    assert cell["state"] == "queued"
    assert "question" not in cell
    assert "parkedAt" not in cell


async def test_cell_park_frees_full_seat_ceiling_and_answers_ejection_events(make_run):
    run = make_run("running")
    with run.store.update("full-seats-and-event") as state:
        state["dials"]["cells.max"] = 5
        state["events"].append(
            {
                "id": "ev-99",
                "type": "ejection-limit",
                "branch": "fix/parser-empty-input",
                "open": True,
                "deliveredTo": [],
            }
        )
        for c in state["cells"]:
            if c["branch"] == "fix/parser-empty-input":
                c["state"] = "working"

    res = await run.call(
        "cell_park",
        branch="fix/parser-empty-input",
        question="Which empty-input behavior do we want?",
    )
    assert res.success, res.error
    assert "ev-99" in res.data["answered"]

    state = run.store.read()
    assert any(
        e.get("type") == "queue-room" and e.get("branch") == "fix/parser-empty-input"
        for e in state["events"]
    )
    assert any(
        r["kind"] == "parked" and r["branch"] == "fix/parser-empty-input"
        for r in run.store.read_records()
    )


async def test_cell_park_refuses_unknown_empty_already_parked_and_merge_queued(make_run):
    run = make_run("running")
    missing = await run.call("cell_park", branch="no/such-branch", question="q")
    assert not missing.success and missing.error.code == "NOT_FOUND"
    assert "lane-status" in (missing.error.suggestion or "")

    empty = await run.call("cell_park", branch="fix/parser-empty-input", question="   ")
    assert not empty.success and empty.error.code == "VALIDATION_ERROR"

    first = await run.call("cell_park", branch="fix/parser-empty-input", question="Need decision")
    assert first.success
    again = await run.call("cell_park", branch="fix/parser-empty-input", question="Need decision")
    assert not again.success and again.error.code == "ALREADY_PARKED"

    # A branch in GitHub's merge queue cannot be parked.
    with run.store.update("mark-merge-queued") as state:
        state["queue"][0]["state"] = "merge-queued"
        state["queue"][0]["pr"] = 777
    queued = await run.call("cell_park", branch="feat/export-csv", question="Stop?")
    assert not queued.success and queued.error.code == "MERGE_QUEUED"


async def test_cell_park_and_lane_revert_enforce_and_persist_foreman_session(make_run):
    run = make_run("running")
    # Session A takes the foreman lease via lane_wait.
    wait = await run.call("lane_wait", consumer="foreman", timeout_ms=0, session="sess-a")
    assert wait.success
    initial_until = run.state()["lane"]["foreman"]["until"]

    # Another session B is refused FOREMAN_BUSY on both commands.
    busy_park = await run.call(
        "cell_park",
        branch="fix/parser-empty-input",
        question="Question?",
        session="sess-b",
    )
    assert not busy_park.success and busy_park.error.code == "FOREMAN_BUSY"

    busy_rev = await run.call("lane_revert", prs=[512], reason="Broken", session="sess-b")
    assert not busy_rev.success and busy_rev.error.code == "FOREMAN_BUSY"

    # Advance clock so renewal moves foreman.until forward, proving lane_revert persists the lease.
    run.change_world(now="2030-01-01T00:05:00Z")
    ok_rev = await run.call("lane_revert", prs=[512], reason="Broken", session="sess-a")
    assert ok_rev.success
    assert run.state()["lane"]["foreman"]["until"] > initial_until

    ok_park = await run.call(
        "cell_park",
        branch="fix/parser-empty-input",
        question="Question?",
        session="sess-a",
    )
    assert ok_park.success


async def test_lane_revert_catches_foreman_takeover_during_pr_state_before_reverting(make_run):
    """Refuse revert_pr if another foreman takes the lane while lane-revert reads pr_state."""
    run = make_run("running")
    wait = await run.call("lane_wait", consumer="foreman", timeout_ms=0, session="sess-a")
    assert wait.success
    with run.store.update("seed-merging-pr") as state:
        state["queue"][0]["pr"] = 701
        state["queue"][0]["state"] = "merging"
    run.change_world(
        prs={
            "701": {
                "branch": "feat/export-csv",
                "base": "main",
                "title": "Export CSV",
                "body": "",
                "head": "b2c3d4e",
                "state": "MERGED",
            }
        }
    )

    class RacingGitHub(FixtureGitHub):
        def pr_state(self, pr):
            # Simulate a foreman handoff + takeover while lane-revert queries GitHub.
            with run.store.update("takeover") as locked:
                locked["lane"]["foreman"] = {
                    "session": "sess-b",
                    "since": "2030-01-01T00:01:00Z",
                    "until": "2030-01-01T01:00:00Z",
                }
            return super().pr_state(pr)

    racing_host = run.host(github=RacingGitHub(run.factory().world.github.store))
    res = await run.call("lane_revert", racing_host, prs=[701], reason="Broke", session="sess-a")
    assert not res.success
    assert res.error.code in ("FOREMAN_LOST", "FOREMAN_BUSY", "FOREMAN_STALE")
    assert "600" not in run.world_data().get("prs", {})


async def test_an_owner_parked_issue_raises_no_question_until_it_is_unparked(make_run):
    """#4773: ``status:parked`` means no questions, so owner-queue and waitingOnOwner skip it."""
    run = make_run("backlog")
    waiting = status.lane_status(run.factory(), None, None)["waitingOnOwner"]
    assert "204" in [item["ref"] for item in experience.owner_queue(run.factory())["items"]]
    world = run.world_data()
    for raw in world["issues"]:
        if raw["number"] == 204:
            raw["labels"] = ["status:parked", "needs:decision"]
    run.change_world(issues=world["issues"])
    factory = run.factory()
    assert "204" not in [item["ref"] for item in experience.owner_queue(factory)["items"]]
    assert status.lane_status(factory, None, None)["waitingOnOwner"] == waiting - 1


async def test_dropping_a_cell_whose_issue_the_owner_parked_keeps_the_hold(make_run):
    """#4773: a release restores ``status:parked``, never ``status:planned``, on parked work."""
    run = make_run("backlog")
    world = run.world_data()
    for raw in world["issues"]:
        if raw["number"] == 205:
            raw["labels"].append("status:parked")
    run.change_world(issues=world["issues"])
    dropped = await run.call("lane_drop", branch="fix/client-timeout", reason="Owner parked it")
    assert dropped.success, dropped.error
    labels = run.factory().world.github.get_issue(205).labels
    assert "status:parked" in labels
    assert "status:planned" not in labels and "status:in-progress" not in labels
