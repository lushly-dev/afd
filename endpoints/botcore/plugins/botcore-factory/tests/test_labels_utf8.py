"""A trusted-author list that is not UTF-8 is unreadable, never an exception."""

from __future__ import annotations

from botcore_factory.labels import load_trusted_authors


def test_a_list_that_is_not_utf_8_trusts_no_one_and_says_why(tmp_path):
    path = tmp_path / "trusted-authors.json"
    path.write_bytes(b'{"schemaVersion": 1, "issues": [], "$comment": "\xff"}')
    trust = load_trusted_authors(path)
    assert trust.keys == frozenset()
    assert trust.problem == "cannot use the trusted-author list: it is not UTF-8"
