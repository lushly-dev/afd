"""#4164: a base adapter or list that cannot be used trusts no one."""

from __future__ import annotations

from test_commands import OWNER_AUTHOR, _base_files, _outside_issue, _trusting_example_owner


async def test_cell_register_trusts_no_one_when_the_base_s_list_cannot_be_used(make_run, tmp_path):
    """A base whose adapter names a list it lacks, whose adapter does not parse, or whose
    plugins.factory is no table trusts no one: never "no list, so no rule" (#4164)."""
    target = _trusting_example_owner(tmp_path)
    base = _base_files(target)
    owned = {**_outside_issue(306, ["status:planned", "execution:bounded"]), "author": OWNER_AUTHOR}
    cases = {
        "cannot use the trusted-author list: main has no trusted-authors.json": {
            "botcore.toml": base["botcore.toml"]
        },
        "cannot read the trusted-author list from main: botcore.toml does not parse": {
            **base,
            "botcore.toml": base["botcore.toml"] + "\n[plugins\n",
        },
        "cannot read the trusted-author list from main: botcore.toml has a plugins.factory "
        "that is not a table": {**base, "botcore.toml": 'plugins = "x"\n'},
    }
    for problem, files in cases.items():
        run = make_run(baseFiles=files, issues=[owned])
        result = await run.call(
            "cell_register", host=run.host(target=target), branch="fix/y", issues=[306], route="r"
        )
        assert result.error.code == "NOT_DISPATCHABLE", problem
        assert result.error.details["trustedAuthors"]["problem"].startswith(problem), result.error
    taken = make_run(baseFiles=base, issues=[owned])
    ok = await taken.call(
        "cell_register", host=taken.host(target=target), branch="fix/y", issues=[306], route="r"
    )
    assert ok.success, ok.error
