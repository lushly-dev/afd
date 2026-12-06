"""TokenStore's first-token issue and its empty store."""

from __future__ import annotations

import threading

from botcore.host_tokens import TokenStore


def test_issue_first_issues_only_while_the_route_has_no_active_token(tmp_path):
    store = TokenStore(tmp_path / "tokens.json")
    store.issue("lane", "service", "lane@host")
    first = store.issue_first("owner", "human", "owner")
    assert first is not None and store.verify(first[1]) == first[0]
    assert store.issue_first("owner", "human", "owner") is None
    store.revoke(first[0].id)
    assert store.issue_first("owner", "human", "owner") is not None


def test_two_callers_cannot_both_issue_the_first(tmp_path):
    path = tmp_path / "tokens.json"
    TokenStore(path).ensure()
    results: list[object] = []
    start = threading.Barrier(8)

    def race() -> None:
        start.wait()
        results.append(TokenStore(path).issue_first("owner", "human", "owner"))

    threads = [threading.Thread(target=race) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sum(result is not None for result in results) == 1
    assert [r.route for r in TokenStore(path).list()] == ["owner"]


def test_ensure_makes_an_empty_store_and_keeps_a_full_one(tmp_path):
    store = TokenStore(tmp_path / "data" / "tokens.json")
    store.ensure()
    assert store.path.is_file() and store.list() == []
    record, _ = store.issue("owner", "human", "owner")
    store.ensure()
    assert [r.id for r in store.list()] == [record.id]
