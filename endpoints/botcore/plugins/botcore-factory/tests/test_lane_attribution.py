"""The entry a failed merge-queue final names (lushly-dev/afd#4362).

The lane's entry leaves GitHub's queue with a failed check on the commit the queue built for it.
With ``attribution`` in the adapter the lane asks the repository's own hook whose change broke
it: the lane's PR (ejected as before, with the evidence), another queued PR (taken out, and the
lane's entry queued again, once), or no one (ejected as before). Who was ahead is what the lane
read while its entry waited in the queue.
"""

from __future__ import annotations

import json

import pytest
from test_lane import entry_of, events, run_steps
from test_lane_merge_queue import BRANCH, GROUP, advance

from botcore_factory import lane_attribution

HOOK = ["node", "scripts/merge-lane-attribution.mjs"]
CULPRIT, EARLIER, LATER = 701, 700, 702


def world(run) -> None:
    """Two session PRs queued ahead of the lane's (positions 1 and 2) and one behind it."""
    run.change_world(
        mergeQueue={
            "required": True,
            "position": 3,
            "entries": [
                {"pr": EARLIER, "position": 1, "head": "h700"},
                {"pr": CULPRIT, "position": 2, "head": "h701"},
                {"pr": LATER, "position": 4, "head": "h702"},
            ],
        },
        prChanges={
            "600": {"files": ["src/export.ts"], "diff": "+export"},
            str(EARLIER): {"files": ["README.md"], "diff": "+readme"},
            str(CULPRIT): {"files": ["src/budget.ts"], "diff": "+budget"},
            str(LATER): {"files": ["docs/x.md"], "diff": "+docs"},
        },
        failedRuns={
            GROUP: [
                {
                    "id": 9,
                    "name": "CI",
                    "url": "https://example.test/runs/9",
                    "conclusion": "failure",
                    "jobs": [
                        {"id": 91, "name": "test", "conclusion": "failure", "steps": ["Test"]}
                    ],
                }
            ]
        },
        jobLogs={"91": "FAIL src/budget.test.ts > over budget"},
        prs={str(CULPRIT): {"branch": "session/budget", "state": "OPEN", "head": "h701"}},
    )


def queue_it(run) -> dict:
    run_steps(run, 3, attribution=HOOK)
    entry = entry_of(run, BRANCH)
    assert entry["state"] == "merge-queued"
    return entry


@pytest.fixture
def lane(make_run):
    """A lane behind a merge queue whose entry waits there, the PRs ahead of it read."""
    run = make_run("running")
    world(run)
    queue_it(run)
    return run


def verdict(culprit: int | None, evidence=("FAIL src/budget.test.ts > over budget",)) -> str:
    if culprit is None:
        return json.dumps({"action": "none", "culprit": None, "matched": [], "evidence": []})
    return json.dumps(
        {"action": "dequeue", "culprit": culprit, "matched": [culprit], "evidence": list(evidence)}
    )


def fail_final(lane, hook: str | None) -> list[str]:
    """The queue removes the entry with failed checks; step until the lane has acted on it."""
    if hook is not None:
        lane.change_world(outcomes={"attribution": hook})
    lane.change_world(mergeQueue={"outcomes": {BRANCH: "remove: failed_checks"}})
    actions = run_steps(lane, attribution=HOOK)
    assert not events(lane, "ejected")  # One read decides nothing.
    advance(lane, 2)
    return actions + run_steps(lane, attribution=HOOK)


def attribution_records(lane) -> list[dict]:
    return [r for r in lane.store.read_records() if r["kind"] == "queue-attribution"]


def assert_ejected_as_before(lane, why: str) -> None:
    [ejected] = events(lane, "ejected")
    assert ejected["reason"] == "ci-failed"
    assert ejected["detail"] == (
        "A check failed on group@600, the commit the merge queue built for PR 600"
    )
    [record] = attribution_records(lane)
    assert record["outcome"] == "none" and why in record["detail"]
    assert "dequeued" not in lane.world_data()


def test_another_queued_pr_named_is_taken_out_and_the_entry_queued_again(lane):
    actions = fail_final(lane, verdict(CULPRIT))
    entry = entry_of(lane, BRANCH)
    assert entry["state"] == "merging" and entry["attributionRequeued"] is True
    assert "mergeQueue" not in entry
    assert not events(lane, "ejected")
    assert any("broken by PR 701 (taken out of the queue)" in action for action in actions)
    data = lane.world_data()
    assert data["dequeued"] == [{"pr": CULPRIT, "head": "h701"}]
    [comment] = data["prs"][str(CULPRIT)]["comments"]
    assert "attribution hook" in comment["body"] and GROUP in comment["body"]
    assert "```text\nFAIL src/budget.test.ts > over budget\n```" in comment["body"]
    [record] = attribution_records(lane)
    assert (record["outcome"], record["culprit"], record["dequeued"]) == ("named", CULPRIT, True)
    assert record["evidence"] == ["FAIL src/budget.test.ts > over budget"]
    assert lane.state()["lane"]["attributionDequeuedAt"]


def test_the_hook_gets_the_report_the_logs_and_the_entries_ahead_as_read_while_queued(lane):
    queued = entry_of(lane, BRANCH)["mergeQueue"]
    assert queued.get("aheadFor") == GROUP
    assert [row["pr"] for row in queued.get("ahead", [])] == [EARLIER, CULPRIT]
    lane.change_world(mergeQueue={"entries": []})  # The queue as read after the removal.
    fail_final(lane, verdict(None))
    [seen] = lane.world_data()["attributions"]
    assert seen["args"][: len(HOOK)] == HOOK
    assert {seen["args"][i] for i in (2, 4, 6)} == {"--report", "--logs", "--entries"}
    assert seen["cwd"].startswith("slots/")  # The review slot: a clean checkout of the base.
    report = seen["report"]
    assert (report["pr"], report["group"], report["check"]) == (600, GROUP, "ci-ok")
    assert report["runs"][0]["jobs"][0]["steps"] == ["Test"]
    assert seen["logs"] == {"91.log": "FAIL src/budget.test.ts > over budget"}
    # In queue order: the two ahead, as read while queued, then the lane's; never the one after.
    assert [row["pr"] for row in seen["entries"]] == [EARLIER, CULPRIT, 600]
    by_pr = {row["pr"]: row for row in seen["entries"]}
    assert by_pr[CULPRIT]["files"] == ["src/budget.ts"] and by_pr[CULPRIT]["head"] == "h701"
    assert by_pr[600]["diff"] == "+export"


def test_requeued_once_the_entry_lands_through_the_queue(lane):
    fail_final(lane, verdict(CULPRIT))
    lane.change_world(mergeQueue={"outcomes": {BRANCH: "merge"}})
    actions = run_steps(lane, 3, attribution=HOOK)
    assert any(action.startswith("merged feat/export-csv (PR 600)") for action in actions)
    assert "attributionDequeuedAt" not in lane.state()["lane"]  # A landing lifts the guard.


def test_a_second_final_another_pr_broke_ejects_it_without_counting(lane):
    fail_final(lane, verdict(CULPRIT))
    lane.change_world(mergeQueue={"outcomes": {BRANCH: "wait"}})
    run_steps(lane, attribution=HOOK)  # Queued again: the required check is green on its head.
    entry = entry_of(lane, BRANCH)
    assert entry["state"] == "merge-queued"
    assert [row["pr"] for row in entry["mergeQueue"]["ahead"]] == [EARLIER]  # Read again.
    fail_final(lane, verdict(EARLIER))
    [ejected] = events(lane, "ejected")
    assert ejected["reason"] == "merge-failed"
    assert "queued again once already" in ejected["detail"]
    record = next(r for r in lane.store.read_records() if r["kind"] == "ejected")
    assert record["counted"] is False
    # One dequeue until an entry lands: PR 700 is named, not taken out.
    assert lane.world_data()["dequeued"] == [{"pr": CULPRIT, "head": "h701"}]


def test_the_lane_s_own_pr_named_is_ejected_with_the_evidence(lane):
    fail_final(lane, verdict(600, evidence=("FAIL src/export.test.ts",)))
    [ejected] = events(lane, "ejected")
    assert ejected["reason"] == "ci-failed"
    assert ejected["detail"].endswith("The attribution hook names this PR: FAIL src/export.test.ts")
    assert "dequeued" not in lane.world_data()
    [record] = attribution_records(lane)
    assert (record["outcome"], record["culprit"]) == ("named", 600)


@pytest.mark.parametrize(
    "hook,why",
    [
        (verdict(None), "named no culprit"),
        ("exit 1: cannot read report", "exited 1: cannot read report"),
        ("error: node is not on PATH", "could not run: node is not on PATH"),
        ("not json", "printed no JSON verdict"),
        (json.dumps({"action": "dequeue", "culprit": "701"}), "culprit is no PR number"),
        (json.dumps({"action": "none", "evidence": 1}), "named no culprit"),
        (json.dumps({"action": "dequeue", "culprit": 701, "evidence": 1}), "not a list of lines"),
        (json.dumps({"action": "dequeue", "culprit": 701, "matched": 5}), "matched is not a list"),
        (verdict(LATER), "the hook named PR 702, which it was not given"),
        (verdict(999), "the hook named PR 999, which it was not given"),
    ],
    ids=[
        "none",
        "exit",
        "error",
        "not_json",
        "culprit_not_int",
        "evidence_not_list_none",
        "evidence_not_list_of_lines",
        "matched_is_not_list",
        "702_not_given",
        "999_not_given",
    ],
)
def test_no_one_named_ejects_as_before(lane, hook, why):
    fail_final(lane, hook)
    assert_ejected_as_before(lane, why)


def test_lushly_s_verdict_shape_is_read(lane):
    """``matched`` as objects with their own evidence objects, as lushly's CLI prints it."""
    hook = json.dumps(
        {
            "failedStages": ["test"],
            "evidence": [{"kind": "test-file", "line": "top-level line"}],
            "action": "dequeue",
            "culprit": CULPRIT,
            "matched": [
                {
                    "pr": CULPRIT,
                    "position": 2,
                    "evidence": [{"kind": "test-file", "line": "FAIL `budget`\n@someone"}],
                }
            ],
        }
    )
    fail_final(lane, hook)
    [record] = attribution_records(lane)
    assert record["matched"] == [CULPRIT]
    assert record["evidence"] == ["FAIL 'budget' @someone"]  # One line, no backticks.
    body = lane.world_data()["prs"][str(CULPRIT)]["comments"][0]["body"]
    assert "```text\nFAIL 'budget' @someone\n```" in body


def test_evidence_is_quoted_on_one_line_capped():
    line = lane_attribution.clean("a`b\n\nc " + "x" * 400)
    assert line.startswith("a'b c ") and len(line) == lane_attribution.LINE_LIMIT
    assert line.endswith("…") and "`" not in line and "\n" not in line


def test_a_final_whose_runs_cannot_be_read_names_no_one(lane):
    lane.change_world(outcomes={"failedRuns": "fail: 502"})
    fail_final(lane, verdict(CULPRIT))
    assert "attributions" not in lane.world_data()  # The hook never ran.
    assert_ejected_as_before(lane, "failed on group@600 failed: 502")


def test_a_log_that_cannot_be_read_names_no_one(lane):
    lane.change_world(outcomes={"jobLog": "fail: 404"})
    fail_final(lane, verdict(CULPRIT))
    assert "attributions" not in lane.world_data()
    assert_ejected_as_before(lane, "the logs of job(s) 91 could not be read")


def test_a_queue_never_read_while_queued_names_no_one(make_run):
    run = make_run("running")
    world(run)
    run.change_world(outcomes={"queueEntries": "fail: 502"})
    entry = queue_it(run)
    assert "aheadFor" not in entry["mergeQueue"]
    run.change_world(outcomes={"queueEntries": "ok"})
    fail_final(run, verdict(CULPRIT))
    assert "attributions" not in run.world_data()
    assert_ejected_as_before(run, "the lane never read the queue while it held group@600")


def test_a_change_that_cannot_be_read_is_marked_unread(lane):
    lane.change_world(outcomes={"prChange": "fail: diff too large"})
    fail_final(lane, verdict(None))
    [seen] = lane.world_data()["attributions"]
    assert all(row.get("unread") and row["diff"] == "" for row in seen["entries"])


def test_a_culprit_gone_since_is_not_taken_out_but_the_entry_is_queued_again(lane):
    """Also a restart after the dequeue: the saved snapshot still names it, the queue does not."""
    lane.change_world(mergeQueue={"entries": []})
    fail_final(lane, verdict(CULPRIT))
    [seen] = lane.world_data()["attributions"]
    assert [row["pr"] for row in seen["entries"]] == [EARLIER, CULPRIT, 600]
    assert entry_of(lane, BRANCH)["state"] == "merging"
    assert "dequeued" not in lane.world_data()
    [record] = attribution_records(lane)
    assert record["dequeued"] is False
    assert "comments" not in lane.world_data()["prs"][str(CULPRIT)]


def test_a_culprit_pushed_since_it_was_judged_is_not_taken_out(lane):
    lane.change_world(mergeQueue={"entries": [{"pr": CULPRIT, "position": 1, "head": "h701-new"}]})
    actions = fail_final(lane, verdict(CULPRIT))
    assert any("queued at h701-new, not at h701" in action for action in actions)
    assert "dequeued" not in lane.world_data()


def test_github_finding_it_out_already_is_no_dequeue(lane):
    lane.change_world(outcomes={"dequeuePr": "gone"})
    fail_final(lane, verdict(CULPRIT))
    [record] = attribution_records(lane)
    assert record["dequeued"] is False
    assert "comments" not in lane.world_data()["prs"][str(CULPRIT)]
    assert "attributionDequeuedAt" not in lane.state()["lane"]


def test_one_dequeue_until_an_entry_lands(lane):
    with lane.store.update("an earlier dequeue") as state:
        state["lane"]["attributionDequeuedAt"] = "2029-12-31T23:30:00Z"
    fail_final(lane, verdict(CULPRIT))
    assert "dequeued" not in lane.world_data()  # Named only.
    assert entry_of(lane, BRANCH)["state"] == "merging"


def test_a_refused_dequeue_still_queues_the_entry_again(lane):
    lane.change_world(outcomes={"dequeuePr": "fail: PR_CLOSED"})
    actions = fail_final(lane, verdict(CULPRIT))
    assert any("could not take PR 701 out of the merge queue" in a for a in actions)
    assert entry_of(lane, BRANCH)["state"] == "merging"
    assert "attributionDequeuedAt" not in lane.state()["lane"]


def test_a_machine_no_longer_the_lane_host_takes_no_one_out(lane):
    lane.change_world(laneHost="another-machine")
    lane.change_world(outcomes={"attribution": verdict(CULPRIT)})
    lane.change_world(mergeQueue={"outcomes": {BRANCH: "remove: failed_checks"}})
    run_steps(lane, attribution=HOOK)
    advance(lane, 2)
    run_steps(lane, attribution=HOOK)
    assert "dequeued" not in lane.world_data()
    assert lane.state()["lane"].get("stopRequested") == "not-host"
    assert entry_of(lane, BRANCH)["state"] == "merge-queued"  # Nothing decided.


def test_without_the_hook_nothing_is_asked(make_run):
    run = make_run("running")
    world(run)
    run_steps(run, 3)
    assert "aheadFor" not in entry_of(run, BRANCH)["mergeQueue"]  # Nor is the queue read.
    run.change_world(mergeQueue={"outcomes": {BRANCH: "remove: failed_checks"}})
    run_steps(run)
    advance(run, 2)
    run_steps(run)
    assert events(run, "ejected")[0]["reason"] == "ci-failed"
    assert "attributions" not in run.world_data()
    assert not attribution_records(run)


def test_a_co_author_line_is_still_named_when_the_hook_names_no_one(lane):
    lane.change_world(
        commitMessages={GROUP: "t (#600)\n\n---------\n\nCo-authored-by: Two <two@example.org>"}
    )
    fail_final(lane, verdict(None))
    assert "`Co-authored-by: Two <two@example.org>`" in events(lane, "ejected")[0]["detail"]
    assert len(lane.world_data()["attributions"]) == 1


def test_the_entry_s_own_position_comes_from_the_same_read(make_run):
    """Two entries ahead land between GitHub's answer for the PR and the queue's read: the PR
    behind it now reads as position 2, below the 3 the PR's own read gave, but is not ahead."""
    run = make_run("running")
    world(run)
    run.change_world(
        mergeQueue={
            "entries": [
                {"pr": 600, "position": 1, "head": "h600"},
                {"pr": LATER, "position": 2, "head": "h702"},
            ]
        }
    )
    entry = queue_it(run)
    assert entry["mergeQueue"]["aheadFor"] == GROUP
    assert entry["mergeQueue"]["ahead"] == []
    assert entry["mergeQueue"]["aheadPosition"] == 1


def test_cut_inputs_are_marked_for_the_hook(lane, monkeypatch):
    monkeypatch.setattr(lane_attribution, "DIFFS_LIMIT", 10)
    monkeypatch.setattr(lane_attribution, "LOG_LIMIT", 4)
    fail_final(lane, verdict(None))
    [seen] = lane.world_data()["attributions"]
    by_pr = {row["pr"]: row for row in seen["entries"]}
    assert by_pr[EARLIER].get("truncated") is None  # "+readme" fits the budget.
    assert by_pr[CULPRIT]["truncated"] is True and by_pr[600]["truncated"] is True
    assert seen["report"]["truncatedLogs"] == [91]
    assert seen["logs"] == {"91.log": "FAIL"}
