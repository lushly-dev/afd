"""#4164: the base is origin's default branch, never the checkout's base_branch."""

from __future__ import annotations

from test_commands import _base_files, _outside_issue, _trusting_example_owner


async def test_the_base_is_origin_s_default_branch_not_the_checkout_s_base_branch(
    make_run, tmp_path
):
    """A checkout that names another base_branch is still judged by origin's default branch:
    here the fixture's default branch is trunk, and the source names it (#4164)."""
    target = _trusting_example_owner(tmp_path)
    adapter = (target / "botcore.toml").read_text(encoding="utf-8")
    (target / "botcore.toml").write_text(
        adapter.replace("[plugins.factory]\n", '[plugins.factory]\nbase_branch = "mine"\n', 1),
        encoding="utf-8",
    )
    run = make_run(
        baseFiles=_base_files(tmp_path / "with-list"),
        defaultBranch="trunk",
        issues=[_outside_issue(302, ["status:planned", "execution:bounded"])],
    )
    result = await run.call(
        "cell_register", host=run.host(target=target), branch="fix/z", issues=[302], route="r"
    )
    assert result.error.code == "NOT_DISPATCHABLE"
    assert result.error.details["trustedAuthors"]["source"].startswith("trunk at ")


def test_an_origin_whose_head_names_no_branch_trusts_no_one(tmp_path):
    """A real origin whose HEAD points at a branch it lacks names no default branch, and the
    read fails rather than guess one; base_trust turns that failure into a base it cannot read
    (test_base_trust_outage.py), never a list."""
    from botcore_factory.real_run import make_runner
    from botcore_factory.real_world import CliGit
    from botcore_factory.world import WorldError

    origin, repo = tmp_path / "origin.git", tmp_path / "repo"
    repo.mkdir()
    run = make_runner(str(repo))
    run(["git", "init", "--bare", "-q", "--initial-branch=master", str(origin)])
    run(["git", "init", "-q", "--initial-branch=main"])
    run(
        [
            "git",
            "-c",
            "user.name=O",
            "-c",
            "user.email=o@example.org",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "chore: base",
        ]
    )
    run(["git", "remote", "add", "origin", str(origin)])
    run(["git", "push", "-q", "origin", "main"])
    git = CliGit(run, str(repo), repository="lushly-dev/afd")
    try:
        git.default_branch()
    except WorldError as exc:
        assert str(exc) == "origin did not name the branch its HEAD points at"
    else:
        raise AssertionError("an origin whose HEAD names no branch named one")
