"""Factory gateway G2: a review carries across a clean rebase onto main (#4595).

AFD's lane brings a branch's one commit up to main by rebasing it, where Lushly's lane merges
main in (``test_gateway_review_carry.py``). ``branch-push`` publishes ``factory/review`` on the
rebased head from the record of one of the same branch's reviewed heads only when git's own
three-way merge of that commit onto the head's parent, from its own parent, writes exactly the
head's tree, and the head's parent is on main. An edit, a hand resolution, a base not on main
or another branch's record carries nothing. Read from a real bare mirror, as the server reads it.
"""

from __future__ import annotations

import subprocess

import pytest
from gateway_test_helper import FakeGatewayHarness
from test_gateway_review_carry import (
    INDEPENDENT,
    REPO,
    SELF,
    Clone,
    checks,
    git,
    on_main,
    world,  # noqa: F401 - the shared fixture
)

from botcore_factory.gateway import uploads
from botcore_factory.gateway.uploads import (
    MAX_REBASE_CANDIDATES,
    mirror_path,
    mirror_rebased_from,
)

SUCCESS = [{"name": "factory/review", "conclusion": "success"}]


def review(gw: FakeGatewayHarness, head: str, branch: str = "fix/a", verdict: str = "pass"):
    lanes = [SELF, dict(INDEPENDENT, verdict=verdict)]
    recorded = gw.call(
        "cell",
        "review-record",
        {"repo": REPO, "branch": branch, "head": head, "lanes": lanes},
    )
    assert recorded["success"], recorded


def push(gw: FakeGatewayHarness, clone: Clone, head: str, ref: str = "refs/heads/fix/a") -> dict:
    upload = gw.upload("lane", clone.bundle(head), {"repo": REPO})
    assert upload["success"], upload
    pushed = gw.call(
        "lane",
        "branch-push",
        {"repo": REPO, "ref": ref, "head": head, "bundle": upload["data"]["id"]},
    )
    assert pushed["success"], pushed
    return pushed


def rebase(clone: Clone, reviewed: str, onto: str, branch: str = "rebased") -> str:
    """``reviewed`` replayed onto ``onto``, as a lane's rebase leaves it."""
    clone.switch(branch, onto)
    git(clone.repo, "cherry-pick", "--allow-empty", reviewed)
    return git(clone.repo, "rev-parse", "HEAD")


def reviewed_branch(clone: Clone) -> tuple[str, str]:
    """A reviewed one-commit branch and a later main commit it rebases onto cleanly."""
    clone.switch("fix/a", "main")
    reviewed = clone.commit("branch.txt", "fix\n")
    clone.switch("main")
    main = clone.commit("main.txt", "two\n")
    return reviewed, main


def pushed_reviewed(gw: FakeGatewayHarness, clone: Clone, reviewed: str) -> None:
    """The reviewed head in the mirror, as the lane's queue push leaves it."""
    upload = gw.upload("lane", clone.bundle(reviewed), {"repo": REPO})
    assert upload["success"], upload


def test_a_clean_rebase_onto_main_carries_the_review(world):  # noqa: F811
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = rebase(clone, reviewed, main)
    pushed_reviewed(gw, clone, reviewed)
    on_main(gw, clone, main)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == SUCCESS
    summary = checks(gw, head)[-1]["summary"]
    assert reviewed in summary and "clean rebase onto main" in summary
    # The record stays the reviewed head's own: review-get never answers for the rebase.
    assert gw.call("lane", "review-get", {"repo": REPO, "head": head})["error"]["code"] == (
        "NOT_FOUND"
    )


def test_a_push_to_the_lane_queue_ref_carries_by_its_branch(world):  # noqa: F811
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = rebase(clone, reviewed, main)
    pushed_reviewed(gw, clone, reviewed)
    on_main(gw, clone, main)
    review(gw, reviewed)
    pushed = push(gw, clone, head, ref="refs/factory/queue/fix/a")
    assert pushed["data"]["checksPublished"] == SUCCESS


def test_a_failing_review_carries_as_a_failure(world):  # noqa: F811
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = rebase(clone, reviewed, main)
    pushed_reviewed(gw, clone, reviewed)
    on_main(gw, clone, main)
    review(gw, reviewed, verdict="fail")
    assert push(gw, clone, head)["data"]["checksPublished"] == [
        {"name": "factory/review", "conclusion": "failure"}
    ]


def test_a_rebase_with_an_unreviewed_edit_carries_nothing(world):  # noqa: F811
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    rebase(clone, reviewed, main)
    (clone.repo / "branch.txt").write_text("fix, and an unreviewed edit\n", encoding="utf-8")
    git(clone.repo, "add", "branch.txt")
    git(clone.repo, "commit", "-q", "--amend", "--no-edit")
    head = git(clone.repo, "rev-parse", "HEAD")
    pushed_reviewed(gw, clone, reviewed)
    on_main(gw, clone, main)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []
    assert checks(gw, head) == []


def test_a_hand_resolved_rebase_carries_nothing(world):  # noqa: F811
    gw, clone = world
    clone.switch("fix/a", "main")
    reviewed = clone.commit("main.txt", "the branch's line\n")
    clone.switch("main")
    main = clone.commit("main.txt", "main's line\n")
    clone.switch("rebased", main)
    (clone.repo / "main.txt").write_text("the branch's line\n", encoding="utf-8")
    git(clone.repo, "commit", "-q", "-am", "the branch's line, resolved by hand")
    head = git(clone.repo, "rev-parse", "HEAD")
    pushed_reviewed(gw, clone, reviewed)
    on_main(gw, clone, main)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_a_rebase_onto_a_commit_not_on_main_carries_nothing(world):  # noqa: F811
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    clone.switch("side", main)
    side = clone.commit("side.txt", "not on main\n")
    head = rebase(clone, reviewed, side)
    pushed_reviewed(gw, clone, reviewed)
    on_main(gw, clone, main)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_a_head_of_two_commits_carries_nothing(world):  # noqa: F811
    gw, clone = world
    clone.switch("fix/a", "main")
    clone.commit("first.txt", "first\n")
    reviewed = clone.commit("branch.txt", "fix\n")
    clone.switch("main")
    main = clone.commit("main.txt", "two\n")
    clone.switch("rebased", main)
    git(clone.repo, "cherry-pick", f"{reviewed}~1..{reviewed}")
    head = git(clone.repo, "rev-parse", "HEAD")
    pushed_reviewed(gw, clone, reviewed)
    on_main(gw, clone, main)
    review(gw, reviewed)
    # The head's parent is the branch's first commit, not main.
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_another_branchs_review_carries_nothing(world):  # noqa: F811
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = rebase(clone, reviewed, main)
    pushed_reviewed(gw, clone, reviewed)
    on_main(gw, clone, main)
    review(gw, reviewed, branch="fix/b")
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_a_merge_of_main_still_carries_first(world):  # noqa: F811
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    clone.switch("fix/a")
    head = clone.merge(main)
    on_main(gw, clone, main)
    review(gw, reviewed)
    push(gw, clone, head)
    assert "clean merge of main" in checks(gw, head)[-1]["summary"]


def test_a_candidate_the_mirror_lacks_passes_to_the_next(world):  # noqa: F811
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = rebase(clone, reviewed, main)
    pushed_reviewed(gw, clone, reviewed)
    on_main(gw, clone, main)
    push(gw, clone, head)
    assert mirror_rebased_from(gw.data_dir, REPO, head, ["e" * 40, reviewed]) == reviewed


def test_the_candidates_tried_are_bounded(world):  # noqa: F811
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = rebase(clone, reviewed, main)
    pushed_reviewed(gw, clone, reviewed)
    on_main(gw, clone, main)
    push(gw, clone, head)
    within = ["e" * 40] * (MAX_REBASE_CANDIDATES - 1) + [reviewed]
    beyond = ["e" * 40] * MAX_REBASE_CANDIDATES + [reviewed]
    assert mirror_rebased_from(gw.data_dir, REPO, head, within) == reviewed
    assert mirror_rebased_from(gw.data_dir, REPO, head, beyond) is None


def test_a_head_the_mirror_lacks_carries_nothing(tmp_path):
    assert mirror_rebased_from(tmp_path, REPO, "f" * 40, ["e" * 40]) is None


@pytest.mark.parametrize(
    "failure", [uploads.GitError("timed out"), OSError("git is missing"), RuntimeError("bug")]
)
def test_a_check_that_fails_carries_nothing_and_the_push_stands(
    world,  # noqa: F811
    monkeypatch,
    failure,
):
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = rebase(clone, reviewed, main)
    pushed_reviewed(gw, clone, reviewed)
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


def in_mirror(gw: FakeGatewayHarness, sha: str) -> bool:
    found = subprocess.run(
        ["git", "--git-dir", str(mirror_path(gw.data_dir, REPO)), "cat-file", "-e", sha],
        check=False,
    )
    return found.returncode == 0


def later(gw: FakeGatewayHarness, now: str) -> None:
    gw.edit_world(lambda data: data.__setitem__("now", now))


def test_a_review_carries_hours_after_the_reviewed_upload_expired(world):  # noqa: F811
    """The cell queues its reviewed head; the lane pushes its rebase hours later, from a
    bundle that holds only the rebase (``^origin/main H``). The expiry that prunes the cell's
    upload keeps the reviewed head (#4595's review: it was pruned before)."""
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = rebase(clone, reviewed, main)
    push(gw, clone, reviewed, ref="refs/factory/queue/fix/a")
    review(gw, reviewed)
    later(gw, "2030-01-01T14:30:00Z")
    on_main(gw, clone, main)  # An upload: the cell's has expired, so it is pruned now.
    assert in_mirror(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == SUCCESS


def test_an_expired_upload_without_a_review_is_pruned(world):  # noqa: F811
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    push(gw, clone, reviewed, ref="refs/factory/queue/fix/a")
    later(gw, "2030-01-01T14:30:00Z")
    on_main(gw, clone, main)
    assert not in_mirror(gw, reviewed)


def test_the_reviewed_heads_kept_are_bounded(world, monkeypatch):  # noqa: F811
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    head = rebase(clone, reviewed, main)
    push(gw, clone, reviewed, ref="refs/factory/queue/fix/a")
    review(gw, reviewed)
    monkeypatch.setattr(uploads, "MAX_KEPT_REVIEWED", 0)
    later(gw, "2030-01-01T14:30:00Z")
    on_main(gw, clone, main)
    assert not in_mirror(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_a_reviewed_commit_on_a_base_not_on_main_carries_nothing(world):  # noqa: F811
    """The same change, reviewed on a side commit main never took, then replayed onto main:
    the reviewed commit's parent must be an ancestor of the head's."""
    gw, clone = world
    clone.switch("side", "main")
    clone.commit("side.txt", "never on main\n")
    clone.switch("fix/a", "side")
    reviewed = clone.commit("branch.txt", "fix\n")
    clone.switch("main")
    main = clone.commit("main.txt", "two\n")
    head = rebase(clone, reviewed, main)
    pushed_reviewed(gw, clone, reviewed)
    on_main(gw, clone, main)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []


def test_the_newest_matching_review_of_the_branch_wins(world):  # noqa: F811
    """Two reviews of the same change (the second commit only reworded): the newer decides,
    here a failure, though the older passed."""
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    clone.switch("fix/a")
    git(clone.repo, "commit", "-q", "--amend", "-m", "the same change, reworded")
    reworded = git(clone.repo, "rev-parse", "HEAD")
    head = rebase(clone, reviewed, main)
    pushed_reviewed(gw, clone, reviewed)
    pushed_reviewed(gw, clone, reworded)
    on_main(gw, clone, main)
    review(gw, reviewed)
    later(gw, "2030-01-01T12:10:00Z")
    review(gw, reworded, verdict="fail")
    assert push(gw, clone, head)["data"]["checksPublished"] == [
        {"name": "factory/review", "conclusion": "failure"}
    ]
    assert reworded in checks(gw, head)[-1]["summary"]


def test_reviews_of_one_second_are_read_newest_first(world):  # noqa: F811
    """The same change reviewed twice within one second (``recordedAt`` holds seconds): the
    later record decides, here a failure."""
    gw, clone = world
    reviewed, main = reviewed_branch(clone)
    clone.switch("fix/a")
    git(clone.repo, "commit", "-q", "--amend", "-m", "the same change, reworded")
    reworded = git(clone.repo, "rev-parse", "HEAD")
    head = rebase(clone, reviewed, main)
    pushed_reviewed(gw, clone, reviewed)
    pushed_reviewed(gw, clone, reworded)
    on_main(gw, clone, main)
    review(gw, reviewed)
    review(gw, reworded, verdict="fail")
    assert push(gw, clone, head)["data"]["checksPublished"] == [
        {"name": "factory/review", "conclusion": "failure"}
    ]


def test_a_review_of_a_commit_main_holds_carries_nothing(world):  # noqa: F811
    """A reviewed commit that landed and was reverted: applying it again is not the change
    reviewed, though git's merge of it onto the revert writes the same tree."""
    gw, clone = world
    reviewed, _main = reviewed_branch(clone)
    clone.switch("main")
    landed = clone.merge(reviewed)
    git(clone.repo, "revert", "--no-edit", "-m", "1", landed)
    reverted = git(clone.repo, "rev-parse", "HEAD")
    head = rebase(clone, reviewed, reverted)
    on_main(gw, clone, reverted)
    review(gw, reviewed)
    assert push(gw, clone, head)["data"]["checksPublished"] == []
