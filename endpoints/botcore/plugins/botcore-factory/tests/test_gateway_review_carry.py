"""Factory gateway G2: a review carries across a clean merge of main.

A merge lane merges main into a reviewed branch before it pushes, so the head it pushes is not
the head the cell recorded. ``branch-push`` publishes ``factory/review`` on such a head from the
reviewed commit's record only when git's own merge of that commit and a commit on main writes
exactly the head's tree; a hand resolution, an edit or a merge of anything not on main carries
nothing. Read from a real bare mirror, as the server reads it.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest
from gateway_test_helper import FakeGatewayHarness

from botcore_factory.gateway.uploads import MAX_CARRIED_MERGES, mirror_merged_from, mirror_path

REPO = "o/r"
SELF = {"lane": "self", "model": "m", "effort": "high", "verdict": "pass"}
INDEPENDENT = {"lane": "general", "model": "m", "effort": "high", "verdict": "pass"}


def git(repo: Path, *args: str) -> str:
    done = subprocess.run(
        [
            "git",
            "-C",
            str(repo),
            "-c",
            "user.name=Owner",
            "-c",
            "user.email=owner@example.org",
            *args,
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    return done.stdout.strip()


class Clone:
    """A caller's clone: main, a reviewed branch and the merges a lane makes."""

    def __init__(self, root: Path) -> None:
        self.repo = root / "clone"
        self.repo.mkdir(parents=True)
        git(self.repo, "init", "-q", "-b", "main")
        git(self.repo, "config", "commit.gpgsign", "false")
        self.count = 0

    def commit(self, path: str, text: str) -> str:
        (self.repo / path).write_text(text, encoding="utf-8")
        git(self.repo, "add", path)
        git(self.repo, "commit", "-q", "-m", f"change {path}")
        return git(self.repo, "rev-parse", "HEAD")

    def switch(self, branch: str, start: str | None = None) -> None:
        git(self.repo, "switch", "-q", *(["-c", branch, start] if start else [branch]))

    def merge(self, commit: str) -> str:
        git(self.repo, "merge", "-q", "--no-edit", commit)
        return git(self.repo, "rev-parse", "HEAD")

    def bundle(self, head: str) -> bytes:
        self.count += 1
        git(self.repo, "update-ref", "refs/heads/push", head)
        path = self.repo.parent / f"{self.count}.bundle"
        git(self.repo, "bundle", "create", "--quiet", str(path), "refs/heads/push")
        return path.read_bytes()


def conflicted(clone: Clone, commit: str) -> None:
    """Start a merge of ``commit`` that stops on its conflict, as the identity-less CI runner
    can too (the helper sets the identity)."""
    with pytest.raises(subprocess.CalledProcessError):
        git(clone.repo, "merge", "-q", commit)
    assert (clone.repo / ".git" / "MERGE_HEAD").exists()


@pytest.fixture
def world(tmp_path):
    gw = FakeGatewayHarness(tmp_path / "gw", repo=REPO)
    clone = Clone(tmp_path)
    clone.commit("main.txt", "one\n")
    return gw, clone


def on_main(gw: FakeGatewayHarness, clone: Clone, commit: str) -> None:
    """The mirror's main at ``commit``, as the gateway's main refresh leaves it."""
    upload = gw.upload("lane", clone.bundle(commit), {"repo": REPO})
    assert upload["success"], upload
    mirror = mirror_path(gw.data_dir, REPO)
    subprocess.run(
        ["git", "--git-dir", str(mirror), "update-ref", "refs/heads/main", commit], check=True
    )


def review(gw: FakeGatewayHarness, head: str, verdict: str = "pass") -> None:
    lanes = [SELF, dict(INDEPENDENT, verdict=verdict)]
    recorded = gw.call(
        "cell",
        "review-record",
        {"repo": REPO, "branch": "fix/a", "head": head, "lanes": lanes},
    )
    assert recorded["success"], recorded


def push(gw: FakeGatewayHarness, clone: Clone, head: str) -> dict:
    upload = gw.upload("lane", clone.bundle(head), {"repo": REPO})
    assert upload["success"], upload
    pushed = gw.call(
        "lane",
        "branch-push",
        {"repo": REPO, "ref": "refs/heads/fix/a", "head": head, "bundle": upload["data"]["id"]},
    )
    assert pushed["success"], pushed
    return pushed


def checks(gw: FakeGatewayHarness, head: str) -> list[dict]:
    return gw.world_data().get("checkRuns", {}).get(head, [])


def reviewed_branch(clone: Clone) -> tuple[str, str]:
    """A reviewed branch commit and a later main commit that merges with it cleanly."""
    clone.switch("fix/a", "main")
    reviewed = clone.commit("branch.txt", "fix\n")
    clone.switch("main")
    main = clone.commit("main.txt", "two\n")
    clone.switch("fix/a")
    return reviewed, main


def test_a_clean_merge_of_main_carries_the_review(world):
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = clone.merge(main)
    on_main(gw, clone, main)
    review(gw, reviewed)
    pushed = push(gw, clone, head)
    assert pushed["data"]["checksPublished"] == [
        {"name": "factory/review", "conclusion": "success"}
    ]
    summary = checks(gw, head)[-1]["summary"]
    assert reviewed in summary and "clean merge of main" in summary
    # The record stays the reviewed head's own: review-get never answers for the merge.
    assert gw.call("lane", "review-get", {"repo": REPO, "head": head})["error"]["code"] == (
        "NOT_FOUND"
    )


def test_a_failing_review_carries_as_a_failure(world):
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = clone.merge(main)
    on_main(gw, clone, main)
    review(gw, reviewed, verdict="fail")
    assert push(gw, clone, head)["data"]["checksPublished"] == [
        {"name": "factory/review", "conclusion": "failure"}
    ]


def test_merges_of_main_made_on_retries_carry_the_first_review(world):
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    clone.merge(main)
    clone.switch("main")
    later = clone.commit("later.txt", "three\n")
    clone.switch("fix/a")
    head = clone.merge(later)
    on_main(gw, clone, later)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == [
        {"name": "factory/review", "conclusion": "success"}
    ]


def test_a_merge_with_an_unreviewed_edit_carries_nothing(world):
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    git(clone.repo, "merge", "-q", "--no-commit", main)
    (clone.repo / "branch.txt").write_text("fix, and an unreviewed edit\n", encoding="utf-8")
    git(clone.repo, "add", "branch.txt")
    git(clone.repo, "commit", "-q", "--no-edit")
    head = git(clone.repo, "rev-parse", "HEAD")
    on_main(gw, clone, main)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []
    assert checks(gw, head) == []


def test_a_hand_resolved_conflict_carries_nothing(world):
    gw, clone = world
    clone.switch("fix/a", "main")
    reviewed = clone.commit("main.txt", "the branch's line\n")
    clone.switch("main")
    main = clone.commit("main.txt", "main's line\n")
    clone.switch("fix/a")
    conflicted(clone, main)
    (clone.repo / "main.txt").write_text("both lines, by hand\n", encoding="utf-8")
    git(clone.repo, "add", "main.txt")
    git(clone.repo, "commit", "-q", "--no-edit")
    head = git(clone.repo, "rev-parse", "HEAD")
    on_main(gw, clone, main)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_a_merge_of_a_commit_not_on_main_carries_nothing(world):
    gw, clone = world
    main = git(clone.repo, "rev-parse", "HEAD")
    clone.switch("other", "main")
    other = clone.commit("other.txt", "unreviewed\n")
    clone.switch("fix/a", "main")
    reviewed = clone.commit("branch.txt", "fix\n")
    head = clone.merge(other)
    on_main(gw, clone, main)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_the_review_of_the_merge_itself_wins(world):
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = clone.merge(main)
    on_main(gw, clone, main)
    review(gw, reviewed)
    review(gw, head, verdict="fail")
    assert push(gw, clone, head)["data"]["checksPublished"] == [
        {"name": "factory/review", "conclusion": "failure"}
    ]
    assert checks(gw, head)[-1]["summary"] == "the review recorded did not pass"


def test_the_walk_back_through_merges_is_bounded(world):
    gw, clone = world
    clone.switch("fix/a", "main")
    clone.commit("branch.txt", "fix\n")
    for step in range(MAX_CARRIED_MERGES + 1):
        clone.switch("main")
        main = clone.commit(f"main-{step}.txt", f"{step}\n")
        clone.switch("fix/a")
        head = clone.merge(main)
    assert gw.upload("lane", clone.bundle(head), {"repo": REPO})["success"]
    on_main(gw, clone, main)
    assert len(mirror_merged_from(gw.data_dir, REPO, head)) == MAX_CARRIED_MERGES


def test_a_head_the_mirror_lacks_carries_nothing(tmp_path):
    assert mirror_merged_from(tmp_path, REPO, "f" * 40) == []


def test_a_commit_of_the_conflict_markers_carries_nothing(world):
    """git's merge of the two conflicts, so its tree is never matched, even by a commit of
    exactly what the conflicted merge left in the worktree."""
    gw, clone = world
    clone.switch("fix/a", "main")
    reviewed = clone.commit("main.txt", "the branch's line\n")
    clone.switch("main")
    main = clone.commit("main.txt", "main's line\n")
    clone.switch("fix/a")
    conflicted(clone, main)
    git(clone.repo, "add", "main.txt")
    git(clone.repo, "commit", "-q", "--no-edit")
    head = git(clone.repo, "rev-parse", "HEAD")
    assert "<<<<<<<" in (clone.repo / "main.txt").read_text(encoding="utf-8")
    on_main(gw, clone, main)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_a_merge_of_the_branch_into_main_carries_nothing(world):
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    clone.switch("main")
    head = clone.merge(reviewed)  # main first: the reviewed commit is not the first parent.
    on_main(gw, clone, main)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_an_octopus_merge_carries_nothing(world):
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    clone.switch("main")
    clone.switch("side", "main")
    side = clone.commit("side.txt", "side\n")
    clone.switch("main")
    later = clone.commit("later.txt", "later\n")
    clone.switch("fix/a")
    git(clone.repo, "merge", "-q", "--no-edit", side, later)
    head = git(clone.repo, "rev-parse", "HEAD")
    assert len(git(clone.repo, "rev-list", "--parents", "-n", "1", head).split()) == 4
    on_main(gw, clone, later)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_the_nearest_record_wins_over_an_earlier_pass(world):
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    first = clone.merge(main)
    clone.switch("main")
    later = clone.commit("later.txt", "three\n")
    clone.switch("fix/a")
    head = clone.merge(later)
    on_main(gw, clone, later)
    review(gw, reviewed)
    review(gw, first, verdict="fail")
    assert push(gw, clone, head)["data"]["checksPublished"] == [
        {"name": "factory/review", "conclusion": "failure"}
    ]
    assert first in checks(gw, head)[-1]["summary"]


def test_a_review_further_back_than_the_bound_does_not_carry(world):
    gw, clone = world
    clone.switch("fix/a", "main")
    reviewed = clone.commit("branch.txt", "fix\n")
    for step in range(MAX_CARRIED_MERGES + 1):
        clone.switch("main")
        main = clone.commit(f"main-{step}.txt", f"{step}\n")
        clone.switch("fix/a")
        head = clone.merge(main)
    on_main(gw, clone, main)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_a_push_again_of_a_carried_head_publishes_nothing_new(world):
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = clone.merge(main)
    on_main(gw, clone, main)
    review(gw, reviewed)
    push(gw, clone, head)
    again = push(gw, clone, head)
    assert again["data"]["changed"] is False
    assert again["data"]["checksPublished"] == []
    assert len(checks(gw, head)) == 1


@pytest.mark.parametrize("failure", [OSError("git is missing"), RuntimeError("unexpected")])
def test_a_walk_that_fails_carries_nothing_and_the_push_stands(world, monkeypatch, failure):
    from botcore_factory.gateway import uploads

    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = clone.merge(main)
    on_main(gw, clone, main)
    review(gw, reviewed)
    real = uploads.git

    def broken(mirror, *args, **kwargs):
        if args[:1] == ("merge-tree",):
            raise failure
        return real(mirror, *args, **kwargs)

    monkeypatch.setattr(uploads, "git", broken)
    pushed = push(gw, clone, head)
    assert pushed["data"]["changed"] is True
    assert pushed["data"]["checksPublished"] == []


def test_links_already_read_stand_when_a_later_one_fails(world, monkeypatch):
    from botcore_factory.gateway import uploads

    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    first = clone.merge(main)
    clone.switch("main")
    later = clone.commit("later.txt", "three\n")
    clone.switch("fix/a")
    head = clone.merge(later)
    assert gw.upload("lane", clone.bundle(head), {"repo": REPO})["success"]
    on_main(gw, clone, later)
    real = uploads.git

    def failing_past_the_first(mirror, *args, **kwargs):
        if args[:1] == ("cat-file",) and args[2] == first:
            raise uploads.GitError("timed out")
        return real(mirror, *args, **kwargs)

    monkeypatch.setattr(uploads, "git", failing_past_the_first)
    assert mirror_merged_from(gw.data_dir, REPO, head) == [first]
    assert reviewed  # The walk never reached it.
