"""The real world's reads and the one write behind the lane's attribution hook (#4362): the
merge queue's entries, a PR's change, the runs that failed on a commit with their jobs' logs
(read-only ``gh``), and taking a PR out of the queue (the gateway's ``pr-dequeue``)."""

from __future__ import annotations

import json

import pytest
from test_real_world import FakeRun

from botcore_factory.real_github import GhGitHub
from botcore_factory.world import QueueEntry, WorldError

REPO = "o/r"


class Gateway:
    """A gateway client that answers every call with ``data`` and records the calls."""

    def __init__(self, data: dict) -> None:
        self.data = data
        self.calls: list[tuple[str, dict]] = []

    def call(self, command: str, arguments: dict) -> dict:
        self.calls.append((command, arguments))
        return {"success": True, "data": self.data}


def queue_answer(nodes, more=False) -> str:
    entries = {"pageInfo": {"hasNextPage": more}, "nodes": nodes}
    return json.dumps({"data": {"repository": {"mergeQueue": {"entries": entries}}}})


def test_the_queue_is_read_in_order_with_its_heads_and_strings_stay_strings():
    nodes = [
        {"position": 2, "enqueuedAt": "t2", "pullRequest": {"number": 8, "headRefOid": "h8"}},
        {"position": 1, "enqueuedAt": "t1", "pullRequest": {"number": 7, "headRefOid": "h7"}},
        {"position": 3, "enqueuedAt": "t3", "pullRequest": None},
    ]
    run = FakeRun({"gh api graphql": queue_answer(nodes)})
    entries = GhGitHub(run, repository="o/123").queue_entries("true")
    assert entries == [QueueEntry(7, 1, "t1", "h7"), QueueEntry(8, 2, "t2", "h8")]
    [(args, _)] = run.calls
    # -f, not -F: a repository called 123 or a branch called true stays a string.
    assert args[args.index("owner=o") - 1] == "-f"
    assert args[args.index("name=123") - 1] == "-f"
    assert args[args.index("branch=true") - 1] == "-f"
    assert "hasNextPage" in next(a for a in args if a.startswith("query="))


def test_a_queue_longer_than_one_page_is_refused_not_cut():
    run = FakeRun({"gh api graphql": queue_answer([], more=True)})
    with pytest.raises(WorldError, match="more than 100"):
        GhGitHub(run, repository=REPO).queue_entries("main")


def test_a_pr_s_change_is_its_files_and_diff():
    run = FakeRun(
        {
            "gh pr view": json.dumps({"files": [{"path": "a.ts"}, {"path": "b.ts"}, {}]}),
            "gh pr diff": "+a\n",
        }
    )
    change = GhGitHub(run, repository=REPO).pr_change(5)
    assert (change.files, change.diff) == (("a.ts", "b.ts"), "+a\n")
    assert run.calls[0][0] == ["gh", "pr", "view", "5", "-R", REPO, "--json", "files"]
    assert run.calls[1][0] == ["gh", "pr", "diff", "5", "-R", REPO]


def test_only_failed_runs_are_read_with_their_failed_jobs_and_steps():
    runs = {
        "total_count": 3,
        "workflow_runs": [
            {"id": 1, "name": "CI", "html_url": "u1", "conclusion": "failure"},
            {"id": 2, "name": "Lint", "html_url": "u2", "conclusion": "success"},
            {"id": 3, "name": "Slow", "html_url": "u3", "conclusion": "timed_out"},
        ],
    }
    jobs = {
        "total_count": 2,
        "jobs": [
            {
                "id": 11,
                "name": "test",
                "conclusion": "failure",
                "steps": [
                    {"name": "Setup", "conclusion": "success"},
                    {"name": "Test", "conclusion": "failure"},
                ],
            },
            {"id": 12, "name": "build", "conclusion": "success", "steps": []},
        ],
    }
    slow = {"total_count": 1, "jobs": [{"id": 31, "name": "e2e", "conclusion": "timed_out"}]}
    page = "&per_page=100&page=1"
    run = FakeRun(
        {
            f"gh api repos/{REPO}/actions/runs?head_sha=g{page}": json.dumps(runs),
            f"gh api repos/{REPO}/actions/runs/1/jobs?per_page=100&page=1": json.dumps(jobs),
            f"gh api repos/{REPO}/actions/runs/3/jobs?per_page=100&page=1": json.dumps(slow),
        }
    )
    failed = GhGitHub(run, repository=REPO).failed_runs("g")
    assert [r["id"] for r in failed] == [1, 3]
    assert failed[0]["jobs"] == [
        {"id": 11, "name": "test", "conclusion": "failure", "steps": ["Test"]}
    ]
    assert failed[1]["jobs"][0]["id"] == 31
    assert not any("runs/2/jobs" in " ".join(args) for args, _ in run.calls)


def test_a_job_log_is_read_by_its_id():
    run = FakeRun({f"gh api repos/{REPO}/actions/jobs/91/logs": "line\n"})
    assert GhGitHub(run, repository=REPO).job_log(91) == "line\n"


@pytest.mark.parametrize("dequeued", [True, False])
def test_a_dequeue_is_the_gateway_s_head_bound_pr_dequeue_and_its_answer(dequeued):
    gateway = Gateway({"state": "open", "dequeued": dequeued})
    github = GhGitHub(FakeRun(), gateway=gateway, repository=REPO)  # type: ignore[arg-type]
    assert github.dequeue_pr(7, "h7") is dequeued
    assert gateway.calls == [("pr-dequeue", {"repo": REPO, "number": 7, "head": "h7"})]


class Refusing(Gateway):
    """A gateway client that refuses every call with ``code`` and ``details``."""

    def __init__(self, code: str, details: dict) -> None:
        super().__init__({})
        self.code, self.details = code, details

    def call(self, command: str, arguments: dict) -> dict:
        self.calls.append((command, arguments))
        error = {"code": self.code, "message": "refused", "details": self.details}
        return {"success": False, "error": error}


def test_still_queued_after_a_dequeue_counts_as_one_and_other_refusals_raise():
    queued_again = Refusing("STILL_QUEUED", {"dequeued": True})
    github = GhGitHub(FakeRun(), gateway=queued_again, repository=REPO)  # type: ignore[arg-type]
    assert github.dequeue_pr(7, "h7") is True
    for code, details in (("STILL_QUEUED", {"dequeued": False}), ("HEAD_MOVED", {})):
        refusing = Refusing(code, details)
        github = GhGitHub(FakeRun(), gateway=refusing, repository=REPO)  # type: ignore[arg-type]
        with pytest.raises(WorldError, match=code):
            github.dequeue_pr(7, "h7")


def test_a_gateway_without_the_lane_s_pr_dequeue_gets_the_cancel():
    class Older(Gateway):
        def call(self, command: str, arguments: dict) -> dict:
            self.calls.append((command, arguments))
            if command == "pr-dequeue":
                return {"success": False, "error": {"code": "COMMAND_NOT_FOUND", "message": "x"}}
            return {"success": True, "data": self.data}

    gateway = Older({"state": "open", "dequeued": True})
    github = GhGitHub(FakeRun(), gateway=gateway, repository=REPO)  # type: ignore[arg-type]
    assert github.dequeue_pr(7, "h7") is True
    assert gateway.calls[1] == (
        "pr-merge",
        {"repo": REPO, "number": 7, "head": "h7", "cancel": True},
    )
