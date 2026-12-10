"""TokenStore's first-token issue and its empty store."""

from __future__ import annotations

import json
import threading

import pytest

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


# ── Scoped tokens (the factory gateway's writers, lushly-dev/afd#4365) ──


def test_a_scoped_token_keeps_its_scope_and_expiry(tmp_path):
    store = TokenStore(tmp_path / "tokens.json")
    # A session's writer also names its instance (#4829).
    scope = {
        "repo": "o/r",
        "branch": "fix/x",
        "kind": "session",
        "issuer": "abcd1234",
        "instance": "a" * 24,
    }
    record, secret = store.issue(
        "session", "agent", "session:fix/x@h", scope=scope, expires_at="2999-01-01T00:00:00Z"
    )
    found = TokenStore(tmp_path / "tokens.json").verify(secret)
    assert found == record and found.scope == scope
    assert (
        found.public()["scope"] == scope and found.public()["expiresAt"] == "2999-01-01T00:00:00Z"
    )
    assert store.revoke(record.id).scope == scope  # A revocation keeps the scope.


def test_an_unscoped_token_lists_as_before(tmp_path):
    record, _ = TokenStore(tmp_path / "tokens.json").issue("cell", "agent", "cell@h")
    assert "scope" not in record.public() and "expiresAt" not in record.public()


def test_a_lapsed_token_is_not_active(tmp_path):
    store = TokenStore(tmp_path / "tokens.json")
    _, secret = store.issue("cell", "agent", "cell:b@h", expires_at="2000-01-01T00:00:00Z")
    assert store.verify(secret) is None


@pytest.mark.parametrize(
    "row",
    [
        {"scope": {"branch": "b", "everything": "yes"}},  # A key this version does not know.
        {"scope": "b"},
        {"scope": {"branch": 7}},
        {"expiresAt": 2999},
        {"expiresAt": "next week"},
    ],
)
def test_a_scope_or_expiry_this_version_cannot_read_is_refused_not_widened(tmp_path, row):
    store = TokenStore(tmp_path / "tokens.json")
    record, secret = store.issue("cell", "agent", "cell:b@h")
    data = json.loads(store.path.read_text())
    [stored] = [r for r in data["tokens"].values() if r["id"] == record.id]
    stored.update(row)
    store.path.write_text(json.dumps(data))
    assert TokenStore(store.path).verify(secret) is None


def test_a_scope_with_an_unknown_key_is_never_issued(tmp_path):
    with pytest.raises(ValueError, match="scope"):
        TokenStore(tmp_path / "t.json").issue("cell", "agent", "x", scope={"everything": "yes"})
