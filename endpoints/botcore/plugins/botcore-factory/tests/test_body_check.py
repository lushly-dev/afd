"""The adapter's ``body_check`` (lushly-dev/afd#3187): ``lane-enqueue`` runs the cell's copy on
its body file, and the lane runs the base's copy on the whole body it is about to post, which
binds."""

from __future__ import annotations

import os
from datetime import timedelta

import pytest
from pydantic import ValidationError
from test_lane import entry_of, events, prs, queue, run_steps

from botcore_factory.adapter import FactoryConfig
from botcore_factory.claims import format_time, parse_time
from botcore_factory.world import Completed, WorldError

CHECK = ["node", "scripts/findings.mjs", "check-body", "--body-file", "{body_file}"]
BODY = "## Summary\n\nWhy.\n\n## Review\n\nTwo passes.\n"


def checks(run) -> list[dict]:
    return run.world_data().get("bodyChecks", [])


def with_body(run, worktree: str, text: str = BODY) -> None:
    run.change_world(worktrees={worktree: {"files": {"pr-body.md": text}}})


def test_body_check_must_name_the_body_file():
    with pytest.raises(ValidationError, match="must name"):
        FactoryConfig(body_check=["node", "scripts/findings.mjs", "check-body"])
    assert FactoryConfig(body_check=CHECK).body_check == CHECK


# lane-enqueue: fast feedback, from the cell's own worktree.


def enqueue_factory(run, outcome: str | None = None):
    if outcome is not None:
        run.change_world(outcomes={"bodyCheck": outcome})
    factory = run.factory()
    factory.config = factory.config.model_copy(update={"body_check": CHECK})
    return factory


def test_enqueue_checks_the_body_file_from_the_cell_s_worktree(make_run):
    from botcore_factory import queue as lane_queue

    run = make_run("running")
    with_body(run, "wt/parser")
    data = lane_queue.enqueue(enqueue_factory(run), "wt/parser", "Accept empty", "pr-body.md")
    assert data["state"] == "queued"
    assert checks(run) == [{"cwd": "wt/parser", "body": BODY}]


@pytest.mark.parametrize(
    "outcome,code",
    [
        ("refuse: the Review section has no afd-findings block", "BODY_INVALID"),
        ("exit 1", "BODY_CHECK_FAILED"),
        ("error: node is not on PATH", "BODY_CHECK_FAILED"),
    ],
)
def test_enqueue_refuses_a_body_the_check_refuses_or_cannot_check(make_run, outcome, code):
    from botcore_factory import queue as lane_queue
    from botcore_factory.runtime import Refusal

    run = make_run("running")
    with_body(run, "wt/parser")
    before = run.snapshot()[1:]
    with pytest.raises(Refusal) as refused:
        lane_queue.enqueue(enqueue_factory(run, outcome), "wt/parser", None, "pr-body.md")
    assert refused.value.code == code
    assert outcome.split(": ", 1)[-1] in refused.value.message
    assert "lane-enqueue again" in refused.value.suggestion
    assert run.snapshot()[1:] == before  # Nothing queued, nothing logged.


def test_enqueue_without_a_body_file_or_a_check_checks_nothing(make_run):
    from botcore_factory import queue as lane_queue

    run = make_run("running")
    lane_queue.enqueue(enqueue_factory(run, "refuse: never asked"), "wt/parser", None, None)
    assert checks(run) == []
    run = make_run("running")
    with_body(run, "wt/parser")
    lane_queue.enqueue(run.factory(), "wt/parser", None, "pr-body.md")  # No body_check.
    assert checks(run) == []


def test_enqueue_checks_the_previous_attempt_s_body_file(make_run):
    """No body_file given: the body is the previous attempt's, so that one is checked."""
    from botcore_factory import queue as lane_queue

    run = make_run("running")
    with run.store.update("an earlier attempt named its body") as state:
        cell = next(c for c in state["cells"] if c["branch"] == "feat/export-csv")
        cell["bodyFile"] = "pr-body.md"
    with_body(run, "wt/export-csv", "## Review\n\nno block\n")
    from botcore_factory.runtime import Refusal

    with pytest.raises(Refusal) as refused:
        lane_queue.enqueue(enqueue_factory(run, "refuse: no block"), "wt/export-csv", None, None)
    assert refused.value.code == "BODY_INVALID"
    assert checks(run)[-1]["body"] == "## Review\n\nno block\n"


# The gateway's closing-keyword rule (lushly-dev/afd#4034): pr-open writes Closes lines from
# closes[] and refuses any other closing keyword, so both checks refuse one in the prose first.


@pytest.mark.parametrize(
    "body,closes,found",
    [
        ("Closes #551. The Pages deploy failed.\n", [551], "Closes #551"),
        ("Why.\n\nThis fixes: lushly-dev/afd#7 too.\n", [], "fixes: lushly-dev/afd#7"),
        ("Why.\n\nCloses #7\n", [101], "Closes #7"),  # A line for an issue the lane won't write.
        ("Why.\n\nCloses #101\n", [101], None),  # The lane's own form, for its own issue.
        ("Refs #551 and #552; see https://example.test/issues/3.\n", [], None),
    ],
)
def test_stray_closing_keyword_is_what_pr_open_would_refuse(body, closes, found):
    from botcore_factory.body_check import stray_closing_keyword
    from botcore_factory.gateway.secrets import CLOSING_KEYWORD
    from botcore_factory.real_gateway import strip_closing_lines

    assert stray_closing_keyword(body, closes) == found
    # The same verdict the gateway reaches on the body the lane sends it.
    assert bool(CLOSING_KEYWORD.search(strip_closing_lines(body, closes)[0])) == (found is not None)


@pytest.mark.parametrize("configured", [True, False])
def test_enqueue_refuses_a_closing_keyword_in_the_prose_before_the_body_check(make_run, configured):
    from botcore_factory import queue as lane_queue
    from botcore_factory.runtime import Refusal

    run = make_run("running")
    with_body(run, "wt/parser", "Closes #101. The parser accepts empty input.\n" + BODY)
    factory = enqueue_factory(run) if configured else run.factory()
    before = run.snapshot()[1:]
    with pytest.raises(Refusal) as refused:
        lane_queue.enqueue(factory, "wt/parser", None, "pr-body.md")
    assert refused.value.code == "BODY_INVALID"
    assert '"Closes #101"' in refused.value.message
    assert "CLOSING_KEYWORD_IN_BODY" in refused.value.message
    assert "lane-enqueue" in refused.value.suggestion
    assert checks(run) == []  # Refused before the adapter's check ran.
    assert run.snapshot()[1:] == before


def test_the_closing_keyword_refusal_names_both_hand_off_commands(make_run):
    """The refusal is reached from lane-enqueue and lane-handoff alike, so it names both."""
    from botcore_factory import queue as lane_queue
    from botcore_factory.runtime import Refusal

    run = make_run("running")
    with_body(run, "wt/parser", "Resolves #101 in passing.\n")
    with pytest.raises(Refusal) as refused:
        lane_queue.enqueue(run.factory(), "wt/parser", None, "pr-body.md")
    assert "lane-enqueue or lane-handoff again" in refused.value.suggestion


def test_enqueue_accepts_a_standalone_closes_line_for_the_cell_s_issue(make_run):
    from botcore_factory import queue as lane_queue

    run = make_run("running")
    with_body(run, "wt/parser", BODY + "\nCloses #101\n")
    data = lane_queue.enqueue(enqueue_factory(run), "wt/parser", None, "pr-body.md")
    assert data["state"] == "queued"


# The lane: the base's copy, on the whole body, before anything is pushed.


@pytest.fixture
def lane(make_run):
    run = make_run("running")
    with run.store.update("the front branch names its body file") as state:
        state["queue"][0]["bodyFile"] = "pr-body.md"
    with_body(run, "wt/export-csv")
    return run


def test_the_lane_checks_the_body_it_posts_from_the_base_before_the_push(lane):
    run_steps(lane, body_check=CHECK)
    actions = run_steps(lane, body_check=CHECK)
    assert "opened PR 600 for feat/export-csv at b2c3d4e+main-0" in actions
    checked = checks(lane)
    assert len(checked) == 1 and checked[0]["cwd"] == "slots/review"
    assert checked[0]["body"] == prs(lane)["600"]["body"]  # Exactly what was posted.
    assert checked[0]["body"].startswith(BODY.strip()) and "## Verification" in checked[0]["body"]
    review = lane.world_data()["checkouts"]["review"]
    assert (review["branch"], review["head"]) == ("", "main-0")  # The base, never the branch.


def test_through_pr_creation_the_lane_runs_node_only_on_the_base_s_pinned_node(lane):
    """lushly-dev/afd#4009: the lane host's own PATH has no node; the review verifier and the
    body check run on the Node the review slot's .nvmrc names."""
    node = "/fnm/v26.13.0/bin"
    lane.change_world(slotFiles={".nvmrc": "26\n"}, nodes={"26": node})
    run_steps(lane, body_check=CHECK)
    actions = run_steps(lane, body_check=CHECK)
    assert "opened PR 600 for feat/export-csv at b2c3d4e+main-0" in actions
    paths = lane.world_data()["processes"]["paths"]
    assert paths["review-evidence"] == [node] and paths["body-check"] == [node]


def test_a_missing_pinned_node_for_the_body_check_pauses_the_lane(lane):
    run_steps(lane, body_check=CHECK)
    lane.change_world(slotFiles={".nvmrc": "27\n"})  # The base now pins a Node not installed.
    run_steps(lane, body_check=CHECK)
    reason = lane.state()["lane"]["pauseReason"]
    assert reason.startswith("NODE_MISSING:") and "fnm install 27" in reason
    assert "600" not in prs(lane)  # Nothing was pushed or opened.


def test_a_body_the_base_refuses_is_ejected_and_nothing_is_pushed(lane):
    run_steps(lane, body_check=CHECK)
    lane.change_world(outcomes={"bodyCheck": "refuse: the Review section has no block"})
    actions = run_steps(lane, body_check=CHECK)
    assert "ejected feat/export-csv (body-invalid)" in actions
    assert not any(action.startswith("opened PR") for action in actions)
    assert prs(lane) == {} or "600" not in prs(lane)
    assert "feat/export-csv" not in lane.world_data().get("pushed", {})
    ejected = events(lane, "ejected")[0]
    assert (ejected["reason"], ejected["detail"]) == (
        "body-invalid",
        "the Review section has no block",
    )
    cell = next(c for c in lane.state()["cells"] if c["branch"] == "feat/export-csv")
    assert (
        cell["lastEjection"]["cause"] == "body-invalid" and cell["lastEjection"]["excused"] is None
    )
    assert not lane.state()["lane"].get("paused")


@pytest.mark.parametrize("outcome", ["exit 1", "error: node is not on PATH"])
def test_a_body_check_that_fails_on_the_base_pauses_the_lane_and_ejects_nothing(lane, outcome):
    run_steps(lane, body_check=CHECK)
    lane.change_world(outcomes={"bodyCheck": outcome})
    run_steps(lane, body_check=CHECK)
    state = lane.state()
    assert state["lane"]["paused"] is True and "body" in state["lane"]["pauseReason"]
    assert not events(lane, "ejected")
    assert entry_of(lane, "feat/export-csv")["state"] == "validated"


def test_without_a_body_check_the_lane_posts_as_before(lane):
    run_steps(lane)
    assert "opened PR 600 for feat/export-csv at b2c3d4e+main-0" in run_steps(lane)
    assert checks(lane) == []
    assert queue(lane)[0] == ("feat/export-csv", "merging")


def pushed_before(run) -> None:
    """A repair: the lane pushed an older head of the branch, and its PR is open."""
    with run.store.update("an earlier attempt was pushed") as state:
        cell = next(c for c in state["cells"] if c["branch"] == "feat/export-csv")
        cell["pushedHead"] = "b2c3d4e-old"


def test_a_repair_s_open_pr_is_given_the_body_the_lane_checked(lane):
    """A repair reuses its open pull request; the body GitHub shows is the one checked now."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "## Review\n\nold\n"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
    )
    pushed_before(lane)
    run_steps(lane, body_check=CHECK)
    assert "opened PR 600 for feat/export-csv at b2c3d4e+main-0" in run_steps(
        lane, body_check=CHECK
    )
    assert prs(lane)["600"]["body"] == checks(lane)[-1]["body"]
    assert "old" not in prs(lane)["600"]["body"]


def test_a_repair_s_pr_gets_its_body_before_the_push(lane):
    """An edit starts ci-ok again and cancels the run in progress: given after the push, it
    would cancel the push's run on the same head, which the lane reads as cancelled."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
    )
    pushed_before(lane)
    run_steps(lane, body_check=CHECK)
    run_steps(lane, body_check=CHECK)
    pr = prs(lane)["600"]
    assert pr["bodyAtHead"] == "b2c3d4e-old"  # Given while the older head was the PR's.
    assert lane.world_data()["pushed"]["feat/export-csv"] == "b2c3d4e+main-0"


def test_a_refused_body_edit_ejects_as_pr_failed_before_the_push(lane):
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
    )
    pushed_before(lane)
    run_steps(lane, body_check=CHECK)
    lane.change_world(outcomes={"prBody": "fail: HTTP 422 Validation Failed"})
    assert "ejected feat/export-csv (pr-failed)" in run_steps(lane, body_check=CHECK)
    assert lane.world_data()["pushed"]["feat/export-csv"] == "b2c3d4e-old"


class RecordingProcesses:
    """Records each run's argv and the body file's text while the check runs."""

    def __init__(self, raises: bool = False) -> None:
        self.raises = raises
        self.runs: list[tuple[list[str], str, str]] = []

    def run(self, args, cwd, timeout=None, *, label=None, path=()):
        path = next(part.split("=", 1)[-1] for part in args if part.endswith(".md"))
        with open(path, encoding="utf-8", newline="") as file:
            self.runs.append((list(args), cwd, file.read()))
        if self.raises:
            raise WorldError("node is not on PATH")
        return Completed(tuple(args), 3, "", "refused")


@pytest.mark.parametrize("raises", [False, True])
def test_run_body_check_writes_the_body_byte_for_byte_and_removes_it(raises):
    from botcore_factory.body_check import run_body_check

    body = "## Review\r\n\n— a finding’s summary, ünïcode\n"
    processes = RecordingProcesses(raises)
    command = ["node", "check", "--body-file", "{body_file}", "--also={body_file}"]
    if raises:
        with pytest.raises(WorldError):
            run_body_check(processes, command, body, "/slot")
    else:
        assert run_body_check(processes, command, body, "/slot").returncode == 3
    [(argv, cwd, seen)] = processes.runs
    path = argv[3]
    assert argv[:3] == ["node", "check", "--body-file"] and argv[4] == f"--also={path}"
    assert "{body_file}" not in " ".join(argv) and cwd == "/slot"
    assert seen == body
    assert not os.path.exists(path)


def test_a_body_edit_github_fails_pauses_the_lane_and_pushes_nothing(lane):
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
    )
    pushed_before(lane)
    run_steps(lane, body_check=CHECK)
    lane.change_world(outcomes={"prBody": "fail: HTTP 502 Bad Gateway"})
    run_steps(lane, body_check=CHECK)
    state = lane.state()
    assert state["lane"]["paused"] is True and "its body failed" in state["lane"]["pauseReason"]
    assert not events(lane, "ejected")
    assert lane.world_data()["pushed"]["feat/export-csv"] == "b2c3d4e-old"
    assert prs(lane)["600"]["body"] == "old"


def advance(run, minutes: float) -> None:
    now = parse_time(run.world_data().get("now") or "2030-01-01T00:00:00Z")
    run.change_world(now=format_time(now + timedelta(minutes=minutes)))


def test_a_repair_whose_check_is_cancelled_after_body_edit_reruns_once_and_merges(lane):
    """lushly-dev/afd#3292: an edited event delivered after synchronize can cancel ci-ok on the
    repair's new head; the lane re-runs it once instead of pausing."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={"checks": {"feat/export-csv": "cancelled"}},
    )
    pushed_before(lane)
    run_steps(lane, body_check=CHECK)  # validate
    run_steps(lane, body_check=CHECK)  # edit body, push, open PR
    actions = run_steps(lane, body_check=CHECK)  # first read: cancelled -> re-run once
    assert any("re-ran cancelled ci-ok on PR 600" in action for action in actions)
    assert lane.state()["lane"]["paused"] is False
    assert events(lane, "lane-error") == []
    assert lane.world_data()["reranChecks"] == [
        {"pr": 600, "name": "ci-ok", "head": "b2c3d4e+main-0"}
    ]
    # Next step sees the re-run check pass and merges the repair.
    merge_actions = run_steps(lane, body_check=CHECK)
    assert "merged feat/export-csv (PR 600)" in merge_actions
    assert events(lane, "merged")


def test_a_repair_waits_through_stale_cancelled_reads_within_rerun_grace_window(lane):
    """After POSTing a rerun, GitHub can still report attempt 1's cancelled check run for a short
    window while cancelling the older head's edit run; the lane neither pauses nor re-runs again
    within RERUN_GRACE_MINUTES, then merges once the new attempt passes."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "cancelled"},
            "checksAfterRerun": {
                "feat/export-csv": ["cancelled", "cancelled", "pending", "success"]
            },
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)  # validate, push, re-run once
    advance(lane, 0.5)
    run_steps(lane, body_check=CHECK)  # still stale cancelled inside grace window
    advance(lane, 0.5)
    run_steps(lane, body_check=CHECK)  # still stale cancelled inside grace window
    assert lane.state()["lane"]["paused"] is False
    assert len(lane.world_data()["reranChecks"]) == 1
    run_steps(lane, body_check=CHECK)  # pending clears cancelledRerunPending
    assert lane.state()["lane"]["paused"] is False
    merge_actions = run_steps(lane, body_check=CHECK)  # success -> merge
    assert "merged feat/export-csv (PR 600)" in merge_actions
    assert len(lane.world_data()["reranChecks"]) == 1


def test_a_repair_cancelled_a_second_time_after_rerun_pauses_the_lane(lane):
    """The body-edit recovery pauses once the grace window expires while still cancelled, and
    says the lane already re-ran it once at this head."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "cancelled"},
            "checksAfterRerun": {"feat/export-csv": "cancelled"},
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)  # validate, push, re-run once
    assert lane.state()["lane"]["paused"] is False
    assert len(lane.world_data()["reranChecks"]) == 1
    advance(lane, 3)  # past RERUN_GRACE_MINUTES
    run_steps(lane, body_check=CHECK)  # still cancelled past grace -> pause
    state = lane.state()
    assert state["lane"]["paused"] is True
    assert "already re-ran it once" in state["lane"]["pauseReason"]
    assert "b2c3d4e+main-0" in state["lane"]["pauseReason"]
    assert len(lane.world_data()["reranChecks"]) == 1
    assert not events(lane, "ejected")


def test_a_repair_cancelled_again_after_leaving_cancelled_pauses_immediately(lane):
    """Once the check leaves cancelled (e.g. pending), a later cancelled is a genuine second
    cancellation and pauses immediately even inside RERUN_GRACE_MINUTES."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "cancelled"},
            "checksAfterRerun": {"feat/export-csv": ["pending", "cancelled"]},
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)  # validate, push, re-run once
    run_steps(lane, body_check=CHECK)  # pending -> clears cancelledRerunPending
    assert lane.state()["lane"]["paused"] is False
    run_steps(lane, body_check=CHECK)  # cancelled again within 0 min -> pauses immediately
    state = lane.state()
    assert state["lane"]["paused"] is True
    assert "already re-ran it once" in state["lane"]["pauseReason"]
    assert len(lane.world_data()["reranChecks"]) == 1


def test_a_repair_revalidated_onto_a_new_head_gets_a_fresh_cancelled_rerun(lane):
    """After a repair's first head H1 is re-run once, a base move that forces revalidation onto
    H2 clears cancelledRerunHead so H2 gets its own single retry."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "cancelled"},
            "checksAfterRerun": {"feat/export-csv": "success"},
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)  # validate H1, push H1, re-run H1
    assert len(lane.world_data()["reranChecks"]) == 1
    # Main moves under H1, so merge() requeues for revalidation onto main-1.
    lane.change_world(main={"head": "main-1"})
    actions = run_steps(
        lane, body_check=CHECK
    )  # H1 passes check -> merge sees main moved -> requeue
    assert "rerun feat/export-csv (main-moved)" in actions
    assert entry_of(lane, "feat/export-csv")["state"] == "validating"
    run_steps(lane, body_check=CHECK)  # finish H2 validation, edit body & push H2
    entry = entry_of(lane, "feat/export-csv")
    assert entry["pushedHead"] == "b2c3d4e+main-1"
    assert entry["bodyEditedHead"] == "b2c3d4e+main-1"
    assert "cancelledRerunHead" not in entry
    run_steps(lane, body_check=CHECK)  # H2 cancelled once -> fresh single rerun
    assert lane.state()["lane"]["paused"] is False
    assert [r["head"] for r in lane.world_data()["reranChecks"]] == [
        "b2c3d4e+main-0",
        "b2c3d4e+main-1",
    ]
    assert "merged feat/export-csv (PR 600)" in run_steps(lane, body_check=CHECK)


def test_cancelled_rerun_state_survives_lane_restart(lane):
    """bodyEditedHead and cancelledRerunHead live in state.json so a restart between push,
    first rerun and a second cancellation keeps the single-retry bound."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "cancelled"},
            "checksAfterRerun": {"feat/export-csv": "cancelled"},
        },
    )
    pushed_before(lane)
    run_steps(lane, 2, body_check=CHECK)  # validate & push (writes bodyEditedHead to state.json)
    # Fresh Factory instance simulates a lane process restart.
    run_steps(
        lane, body_check=CHECK
    )  # first cancelled -> re-runs once, persists cancelledRerunHead
    assert lane.state()["lane"]["paused"] is False
    assert len(lane.world_data()["reranChecks"]) == 1
    advance(lane, 3)  # past grace window, fresh Factory instance again
    run_steps(lane, body_check=CHECK)
    state = lane.state()
    assert state["lane"]["paused"] is True
    assert "already re-ran it once" in state["lane"]["pauseReason"]
    assert len(lane.world_data()["reranChecks"]) == 1


def test_a_failed_rerun_of_a_cancelled_repair_check_pauses_the_lane(lane):
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "cancelled"},
            "rerunCheck": {"feat/export-csv": "fail: HTTP 502 Bad Gateway"},
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)
    state = lane.state()
    assert state["lane"]["paused"] is True
    assert "re-running it failed" in state["lane"]["pauseReason"]
    assert not events(lane, "ejected")


def test_a_fresh_pr_whose_check_is_cancelled_still_pauses_without_rerunning(lane):
    """Without a pre-push body edit, a cancelled check is not the #3292 race and pauses at once."""
    lane.change_world(outcomes={"checks": {"feat/export-csv": "cancelled"}})
    run_steps(lane, 3, body_check=CHECK)
    state = lane.state()
    assert state["lane"]["paused"] is True and "cancelled" in state["lane"]["pauseReason"]
    assert "already re-ran" not in state["lane"]["pauseReason"]
    assert lane.world_data().get("reranChecks", []) == []


def test_a_repair_whose_check_fails_from_cancelled_siblings_reruns_once_and_merges(lane):
    """lushly-dev/afd#3501: if a pre-push body edit cancels ci.yml while ci-ok survives and
    concludes failure, the lane re-runs the cancelled siblings and ci-ok once, waits through stale
    failure reads inside RERUN_GRACE_MINUTES, then merges once the new attempt passes."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "failure"},
            "cancelledSiblings": {"feat/export-csv": True},
            "checksAfterRerun": {"feat/export-csv": ["failure", "pending", "success"]},
        },
    )
    pushed_before(lane)
    run_steps(lane, 2, body_check=CHECK)  # validate, edit body & push
    actions = run_steps(lane, body_check=CHECK)  # failure + cancelled sibling -> re-run once
    assert any("re-ran cancelled sibling workflows and ci-ok on PR 600" in a for a in actions)
    assert lane.state()["lane"]["paused"] is False
    assert not events(lane, "ejected")
    assert lane.world_data()["reranChecks"] == [
        {"pr": 600, "name": "ci-ok", "head": "b2c3d4e+main-0"}
    ]
    advance(lane, 0.5)
    run_steps(lane, body_check=CHECK)  # stale failure inside grace -> wait, no eject
    assert not events(lane, "ejected")
    assert len(lane.world_data()["reranChecks"]) == 1
    run_steps(lane, body_check=CHECK)  # pending clears cancelledRerunPending
    merge_actions = run_steps(lane, body_check=CHECK)  # success -> merge
    assert "merged feat/export-csv (PR 600)" in merge_actions
    assert len(lane.world_data()["reranChecks"]) == 1


def test_a_repair_whose_check_fails_without_cancelled_siblings_ejects_immediately(lane):
    """A genuine CI failure on a repair PR (no cancelled sibling workflows) still ejects at once."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={"checks": {"feat/export-csv": "failure"}},
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)
    ejected = events(lane, "ejected")
    assert len(ejected) == 1 and ejected[0]["reason"] == "ci-failed"
    assert lane.world_data().get("reranChecks", []) == []


def test_a_fresh_pr_whose_check_fails_with_cancelled_siblings_ejects_without_rerunning(lane):
    """Without a pre-push body edit, a failing check is never treated as the #3501 race."""
    lane.change_world(
        outcomes={
            "checks": {"feat/export-csv": "failure"},
            "cancelledSiblings": {"feat/export-csv": True},
        }
    )
    run_steps(lane, 3, body_check=CHECK)
    ejected = events(lane, "ejected")
    assert len(ejected) == 1 and ejected[0]["reason"] == "ci-failed"
    assert lane.world_data().get("reranChecks", []) == []


def test_a_repair_failing_again_after_grace_expires_ejects_without_second_rerun(lane):
    """If ci-ok is still failing after RERUN_GRACE_MINUTES, eject once without re-running again."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "failure"},
            "cancelledSiblings": {"feat/export-csv": True},
            "checksAfterRerun": {"feat/export-csv": "failure"},
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)  # validate, push, re-run once
    assert len(lane.world_data()["reranChecks"]) == 1
    assert not events(lane, "ejected")
    advance(lane, 3)  # past RERUN_GRACE_MINUTES
    run_steps(lane, body_check=CHECK)
    ejected = events(lane, "ejected")
    assert len(ejected) == 1 and ejected[0]["reason"] == "ci-failed"
    assert len(lane.world_data()["reranChecks"]) == 1


def test_a_repair_failing_again_after_leaving_failure_ejects_immediately(lane):
    """Once the re-run moves to pending, a later failure is real and ejects even inside grace."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "failure"},
            "cancelledSiblings": {"feat/export-csv": True},
            "checksAfterRerun": {"feat/export-csv": ["pending", "failure"]},
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)  # validate, push, re-run once
    run_steps(lane, body_check=CHECK)  # pending clears cancelledRerunPending
    assert not events(lane, "ejected")
    run_steps(lane, body_check=CHECK)  # real failure -> eject immediately
    ejected = events(lane, "ejected")
    assert len(ejected) == 1 and ejected[0]["reason"] == "ci-failed"
    assert len(lane.world_data()["reranChecks"]) == 1


def test_a_failed_cancelled_sibling_rerun_pauses_the_lane_instead_of_ejecting(lane):
    """API failures while inspecting/re-running cancelled siblings pause the lane, not eject."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "failure"},
            "cancelledSiblings": {"feat/export-csv": "fail: HTTP 502 Bad Gateway"},
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)
    state = lane.state()
    assert state["lane"]["paused"] is True
    assert "cancelled sibling workflows failed" in state["lane"]["pauseReason"]
    assert not events(lane, "ejected")


def test_cancelled_path_rerun_followed_by_failure_ejects_without_second_rerun(lane):
    """Cross-path single-retry bound: a head re-run on cancelled that later fails ejects at once."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "cancelled"},
            "cancelledSiblings": {"feat/export-csv": True},
            "checksAfterRerun": {"feat/export-csv": "failure"},
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)  # validate, push, re-run via cancelled path
    assert len(lane.world_data()["reranChecks"]) == 1
    run_steps(lane, body_check=CHECK)  # failure -> clears cancelled pending, ejects immediately
    ejected = events(lane, "ejected")
    assert len(ejected) == 1 and ejected[0]["reason"] == "ci-failed"
    assert len(lane.world_data()["reranChecks"]) == 1


def test_failure_path_rerun_followed_by_cancelled_pauses_without_second_rerun(lane):
    """Cross-path single-retry bound: a head re-run on failure that later cancels pauses at once."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "failure"},
            "cancelledSiblings": {"feat/export-csv": True},
            "checksAfterRerun": {"feat/export-csv": "cancelled"},
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)  # validate, push, re-run via failure path
    assert len(lane.world_data()["reranChecks"]) == 1
    run_steps(lane, body_check=CHECK)  # cancelled -> pauses with already re-ran once
    state = lane.state()
    assert state["lane"]["paused"] is True
    assert "already re-ran it once" in state["lane"]["pauseReason"]
    assert len(lane.world_data()["reranChecks"]) == 1


def test_legacy_boolean_cancelled_rerun_pending_ejects_on_failure(lane):
    """Legacy state.json with cancelledRerunPending=True maps to 'cancelled' and never waits on
    failure."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "cancelled"},
            "checksAfterRerun": {"feat/export-csv": "failure"},
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)  # validate, push, re-run once
    with lane.store.update("simulate legacy boolean cancelledRerunPending") as state:
        state["queue"][0]["cancelledRerunPending"] = True
    run_steps(lane, body_check=CHECK)  # failure does not wait on legacy cancelled pending
    ejected = events(lane, "ejected")
    assert len(ejected) == 1 and ejected[0]["reason"] == "ci-failed"


def test_a_repair_revalidated_onto_a_new_head_gets_a_fresh_cancelled_sibling_rerun(lane):
    """After a failure-path rerun on H1, revalidating onto H2 clears cancelledRerunHead for H2."""
    lane.change_world(
        prs={"600": {"branch": "feat/export-csv", "state": "OPEN", "body": "old"}},
        pushed={"feat/export-csv": "b2c3d4e-old"},
        outcomes={
            "checks": {"feat/export-csv": "failure"},
            "cancelledSiblings": {"feat/export-csv": True},
            "checksAfterRerun": {"feat/export-csv": "success"},
        },
    )
    pushed_before(lane)
    run_steps(lane, 3, body_check=CHECK)  # validate H1, push H1, re-run H1
    lane.change_world(main={"head": "main-1"})
    actions = run_steps(lane, body_check=CHECK)  # H1 passes -> main moved -> requeue
    assert "rerun feat/export-csv (main-moved)" in actions
    run_steps(lane, body_check=CHECK)  # finish H2 validation, edit body & push H2
    assert "cancelledRerunHead" not in entry_of(lane, "feat/export-csv")
    run_steps(lane, body_check=CHECK)  # H2 failure + cancelled sibling -> fresh rerun
    assert [r["head"] for r in lane.world_data()["reranChecks"]] == [
        "b2c3d4e+main-0",
        "b2c3d4e+main-1",
    ]
    assert "merged feat/export-csv (PR 600)" in run_steps(lane, body_check=CHECK)


@pytest.mark.parametrize("check", [CHECK, None])
def test_a_closing_keyword_in_the_prose_ejects_as_body_invalid_before_the_push(lane, check):
    """lushly-dev/afd#4034: without this the gateway refused it at pr-open, as ``pr-failed``."""
    lane.change_world(
        worktrees={"wt/export-csv": {"files": {"pr-body.md": "Fixes #104 for CSV.\n" + BODY}}}
    )
    options = {"body_check": check} if check else {}
    run_steps(lane, **options)
    actions = run_steps(lane, **options)
    assert "ejected feat/export-csv (body-invalid)" in actions
    assert not any(action.startswith("opened PR") for action in actions)
    assert "feat/export-csv" not in lane.world_data().get("pushed", {})
    ejected = events(lane, "ejected")[0]
    assert ejected["reason"] == "body-invalid" and '"Fixes #104"' in ejected["detail"]
    assert checks(lane) == []
