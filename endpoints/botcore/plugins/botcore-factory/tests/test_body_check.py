"""The adapter's ``body_check`` (lushly-dev/afd#3187): ``lane-enqueue`` runs the cell's copy on
its body file, and the lane runs the base's copy on the whole body it is about to post, which
binds."""

from __future__ import annotations

import os

import pytest
from pydantic import ValidationError
from test_lane import entry_of, events, prs, queue, run_steps

from botcore_factory.adapter import FactoryConfig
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

    def run(self, args, cwd, timeout=None, *, label=None):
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
