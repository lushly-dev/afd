"""#4164: a base list that is not UTF-8 trusts no one."""

from __future__ import annotations

from test_commands import _base_files, _trusting_example_owner


def test_a_base_list_that_is_not_utf8_trusts_no_one(make_run, tmp_path):
    """git's output is decoded leniently; a replacement character means the list was not UTF-8,
    which scripts/issue-labels.mjs refuses too."""
    target = _trusting_example_owner(tmp_path)
    base = _base_files(target)
    path = next(p for p in base if p.endswith(".json"))
    run = make_run(baseFiles={**base, path: base[path].replace("}", "\ufffd}", 1)})
    trust = run.factory(target).base_trust()
    assert trust is not None and not trust.transient
    assert trust.problem == "cannot use the trusted-author list: it is not UTF-8"
