"""gate-allow's commit: only one the named branch holds, and a refusal that changes nothing (#2611).

The lookup runs here against real repositories in a temporary directory. No network, live lane
or repository ref is used.
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

import pytest
from conftest import FOREMAN

from botcore_factory import cells
from botcore_factory.real_world import CliGit, make_runner
from botcore_factory.runtime import Refusal
from botcore_factory.world import WorldError

BRANCH = "fix/loosened-check"
MISSING = "0123456789abcdef0123456789abcdef01234567"


class Repo:
    """The lane's checkout, its bare origin and a branch one commit past ``main``."""

    def __init__(self, root: Path) -> None:
        self.path, self.remote = root / "repo", root / "origin.git"
        self.path.mkdir()
        self.run = make_runner(str(self.path))
        self.sh("init", "--quiet", "--initial-branch=main")
        self.sh("config", "user.name", "Fixture")
        self.sh("config", "user.email", "fixture@localhost")
        self.base = self.commit("base")
        self.sh("init", "--quiet", "--bare", str(self.remote))
        self.sh("remote", "add", "origin", str(self.remote))
        self.sh("push", "--quiet", "origin", "main")
        self.sh("checkout", "--quiet", "-b", BRANCH)
        self.diagnosed = self.commit("the diagnosed gate edit")
        self.git = CliGit(self.run, str(self.path))

    def sh(self, *args: str) -> str:
        return self.run(["git", *args]).strip()

    def commit(self, message: str) -> str:
        self.sh("commit", "--quiet", "--allow-empty", "-m", message)
        return self.sh("rev-parse", "HEAD")

    def find(self, head: str, branch: str = BRANCH) -> str | None:
        return self.git.branch_commit(branch, head, "main")

    def only_on_origin(self, ref: str) -> None:
        """Keep the branch on origin under ``ref`` alone, its objects gone from the checkout."""
        self.sh("push", "--quiet", "origin", f"{BRANCH}:{ref}")
        self.sh("checkout", "--quiet", "main")
        self.sh("branch", "--quiet", "-D", BRANCH)
        self.sh("update-ref", "-d", f"refs/remotes/origin/{BRANCH}")
        self.sh("reflog", "expire", "--expire=now", "--all")
        self.sh("gc", "--quiet", "--prune=now")
        with pytest.raises(WorldError):
            self.sh("cat-file", "-e", self.diagnosed)


@pytest.fixture
def repo(tmp_path, monkeypatch) -> Repo:
    for key in [key for key in os.environ if key.startswith("GIT_")]:
        monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    return Repo(tmp_path)


def test_the_branch_s_unpushed_head_is_found(repo):
    """GATE_EDIT_IN_REPAIR comes before any push, so the checkout's own branch is evidence."""
    assert repo.find(repo.diagnosed) == repo.diagnosed


def test_a_diagnosed_commit_survives_the_branch_moving_on(repo):
    tip = repo.commit("more work")
    assert repo.find(repo.diagnosed) == repo.diagnosed != tip


def test_a_short_or_upper_case_id_names_the_whole_commit(repo):
    assert repo.find(repo.diagnosed[:9]) == repo.diagnosed
    assert repo.find(repo.diagnosed.upper()) == repo.diagnosed


@pytest.mark.parametrize("ref", [f"refs/heads/{BRANCH}", f"refs/factory/queue/{BRANCH}"])
def test_a_commit_only_origin_s_branch_holds_is_read_from_there(repo, ref):
    """A branch handed off from another machine was never in this checkout."""
    repo.only_on_origin(ref)
    assert repo.find(repo.diagnosed) == repo.diagnosed
    assert repo.sh("for-each-ref", "--format=%(refname)", "refs/remotes/origin/fix") == ""


@pytest.mark.parametrize(
    "head", [MISSING, "0000000", "HEAD", BRANCH, "0ld0ld0", "abc", "--all", "", "a" * 65]
)
def test_what_names_no_commit_is_not_found(repo, head):
    assert repo.find(head) is None


def test_an_ambiguous_id_is_not_found(repo):
    """Two commits share this seven-digit prefix; naming more of one tells them apart."""
    tree, who = repo.sh("rev-parse", "HEAD^{tree}"), "F <f@localhost> 0 +0000"
    seen: dict[str, str] = {}
    for n in range(200_000):  # A pair is expected within some 20,000.
        body = f"tree {tree}\nparent {repo.base}\nauthor {who}\ncommitter {who}\n\n{n}\n"
        raw = b"commit %d\0%s" % (len(body), body.encode())
        prefix = hashlib.sha1(raw, usedforsecurity=False).hexdigest()[:7]
        if prefix in seen:
            break
        seen[prefix] = body
    write = ["git", "hash-object", "-t", "commit", "-w", "--stdin"]
    pair = [repo.run(write, text).strip() for text in (seen[prefix], body)]
    assert pair[0] != pair[1] and pair[0][:7] == pair[1][:7] == prefix
    repo.sh("merge", "--quiet", "-s", "ours", "-m", "both", *pair)
    assert repo.find(prefix) is None
    assert [repo.find(commit) for commit in pair] == pair


def test_a_ref_named_like_the_commit_does_not_stand_in_for_it(repo):
    """``git rev-parse <short>`` would read the branch; the lookup reads object names alone."""
    other = repo.commit("another commit")
    repo.sh("branch", repo.diagnosed[:8], other)
    assert repo.find(repo.diagnosed[:8]) == repo.diagnosed


def test_an_object_that_is_no_commit_is_not_found(repo):
    repo.sh("tag", "-a", "diagnosed", "-m", "t", repo.diagnosed)
    assert repo.find(repo.sh("rev-parse", "diagnosed")) is None  # The tag, not its commit.
    assert repo.find(repo.sh("rev-parse", "HEAD^{tree}")) is None


def test_another_branch_s_commit_is_not_the_named_branch_s(repo):
    repo.sh("checkout", "--quiet", "-b", "fix/other", "main")
    other = repo.commit("another branch's work")
    assert repo.find(other) is None
    assert repo.find(other, "fix/other") == other
    assert repo.find(repo.diagnosed, "fix/nope") is None
    assert repo.find(repo.diagnosed, "fix") is None  # A folder of branches is no branch.


def test_a_commit_the_base_already_holds_is_not_the_branch_s(repo):
    """Read from origin's base now, not the checkout's older copy, which stays as it was."""
    assert repo.find(repo.base) is None
    repo.sh("push", "--quiet", "origin", f"{BRANCH}:main")
    repo.sh("update-ref", "refs/remotes/origin/main", repo.base)
    (repo.path / ".git" / "FETCH_HEAD").unlink(missing_ok=True)
    before = repo.sh("for-each-ref")
    assert repo.find(repo.diagnosed) is None
    assert repo.sh("for-each-ref") == before
    assert not (repo.path / ".git" / "FETCH_HEAD").exists()


@pytest.mark.parametrize("how", ["replace", "graft"])
def test_history_rewritten_only_in_the_checkout_is_no_evidence(repo, how):
    """A replacement or graft that gives the branch another parent does not make it hold one."""
    repo.sh("checkout", "--quiet", "-b", "fix/other", "main")
    other = repo.commit("another branch's work")
    if how == "replace":
        repo.sh("replace", "--graft", repo.diagnosed, other)
    else:
        grafts = repo.path / ".git" / "info" / "grafts"
        grafts.parent.mkdir(exist_ok=True)
        grafts.write_text(f"{repo.diagnosed} {other}\n", encoding="utf-8", newline="\n")
    assert repo.sh("rev-list", "--max-count=1", other, f"^{repo.diagnosed}") == ""  # It took.
    assert repo.find(other) is None
    assert repo.find(repo.diagnosed) == repo.diagnosed


def test_a_commit_rewritten_out_of_the_branch_is_not_found(repo):
    repo.sh("commit", "--quiet", "--amend", "--allow-empty", "-m", "rewritten")
    assert repo.sh("cat-file", "-t", repo.diagnosed) == "commit"  # Still here, and no evidence.
    assert repo.find(repo.diagnosed) is None


def test_an_origin_that_cannot_be_read_raises_rather_than_answers(repo):
    repo.sh("remote", "set-url", "origin", str(repo.remote.with_name("gone.git")))
    with pytest.raises(WorldError):
        repo.find(repo.diagnosed)


# The command, over a scripted world: what each answer does to the cell.

DIAGNOSED = "d4e5f6a"  # The ejected fixture's head for BRANCH.


async def diagnosed_run(make_run):
    """The ejected world with its foreman, and an earlier allowance on the cell."""
    run = make_run("ejected", branchCommits={BRANCH: ["c3d4e5a"]})
    await run.take_lane()
    allowed = await run.call(
        "gate_allow", branch=BRANCH, reason="the first diagnosis", session=FOREMAN, head="c3d4e5a"
    )
    assert allowed.success, allowed.error
    return run


def allowance(run) -> dict:
    return next(c for c in run.state()["cells"] if c["branch"] == BRANCH)["gateAllowed"]


@pytest.mark.parametrize(
    "head",
    ["0000000", "0ld0ld0", "HEAD", "   ", "a1b2c4f"],  # The last is another cell's head.
    ids=["missing", "malformed", "a ref", "blank", "another branch's"],
)
async def test_a_head_the_branch_does_not_hold_is_refused_and_changes_nothing(make_run, head):
    run = await diagnosed_run(make_run)
    before = run.snapshot()
    refused = await run.call("gate_allow", branch=BRANCH, reason="x", session=FOREMAN, head=head)
    assert refused.error.code == "VALIDATION_ERROR", refused.error
    assert refused.error.recovery.kind == "fix-input" and refused.error.recovery.needs == ["head"]
    assert "GATE_EDIT_IN_REPAIR" in refused.error.suggestion
    assert run.snapshot() == before
    assert allowance(run)["head"] == "c3d4e5a"


async def test_a_head_that_cannot_be_checked_is_refused_and_changes_nothing(make_run):
    run = await diagnosed_run(make_run)
    run.change_world(outcomes={"fetch": "fail: Could not resolve host: github.com"})
    before = run.snapshot()
    refused = await run.call(
        "gate_allow", branch=BRANCH, reason="x", session=FOREMAN, head=DIAGNOSED
    )
    assert refused.error.code == "GATE_CHECK_FAILED", refused.error
    assert "Could not resolve host" in refused.error.message
    assert run.snapshot() == before


async def test_the_foreman_and_the_cell_are_checked_before_the_commit(make_run):
    run = await diagnosed_run(make_run)
    run.change_world(outcomes={"fetch": "fail: the commit must not be looked up"})
    arguments = {"reason": "x", "head": DIAGNOSED}
    other = await run.call("gate_allow", branch=BRANCH, session="thread-b", **arguments)
    assert other.error.code == "FOREMAN_REQUIRED"
    missing = await run.call("gate_allow", branch="nope", session=FOREMAN, **arguments)
    assert missing.error.code == "NOT_FOUND"


def test_the_allowance_stores_the_whole_commit_the_lane_compares(repo, make_run, monkeypatch):
    """A short id, through the real lookup, is kept as the full one; the newer tip never is."""
    tip = repo.commit("more work")
    run = make_run("ejected")
    factory = run.factory()
    monkeypatch.setattr(factory.world.git, "branch_commit", repo.git.branch_commit)
    answer = cells.gate_allow(factory, BRANCH, "x", None, repo.diagnosed[:10])
    assert answer == {"allowed": True, "branch": BRANCH, "head": repo.diagnosed}
    assert allowance(run)["head"] == repo.diagnosed
    with pytest.raises(Refusal):
        cells.gate_allow(factory, BRANCH, "x", None, repo.base)
    assert allowance(run)["head"] == repo.diagnosed != tip
