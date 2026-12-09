"""The shared vector-test support in ``tests/vector_support.py`` (#3156)."""

from __future__ import annotations

import pytest

from afd import error, success
from tests.vector_support import (
    assert_not_a_gap,
    assert_result,
    cases,
    is_subset,
    load,
    load_for,
    python_gap,
    tool_result,
)


def test_load_reads_a_vector_file():
    assert load("dispatch.json")["gaps"] is not None
    with pytest.raises(FileNotFoundError):
        load("no-such-vectors.json")


def test_the_gap_check_reads_the_gaps_table():
    assert python_gap({"gaps": {"python": "#1"}}) == "#1"
    assert python_gap({"gaps": {}}) is None
    assert_not_a_gap({"gaps": {"rust": "#2"}})
    with pytest.raises(AssertionError):
        assert_not_a_gap({"gaps": {"python": "#1"}})
    with pytest.raises(AssertionError):
        assert_not_a_gap({})


def test_cases_are_named_and_skipped_by_name():
    items = [{"description": "a"}, {"description": "b"}]
    params = cases(items, skip={"b": "another engine's"})
    assert [param.id for param in params] == ["a", "b"]
    assert params[0].marks == []
    (mark,) = params[1].marks
    assert mark.name == "skip" and mark.kwargs["reason"] == "another engine's"
    assert [param.id for param in cases(items, name=lambda c: c["description"] * 2)] == ["aa", "bb"]


def test_a_skipped_name_the_file_no_longer_has_fails():
    with pytest.raises(ValueError, match="no longer in the vector file"):
        cases([{"description": "a"}], skip={"gone": "reason"})


def test_a_skipped_name_two_cases_share_fails():
    with pytest.raises(ValueError, match="more than one case"):
        cases([{"description": "a"}, {"description": "a"}], skip={"a": "reason"})


def test_a_boolean_matches_only_itself():
    assert not is_subset({"a": 1}, {"a": True})
    assert not is_subset({"a": True}, {"a": 1})
    with pytest.raises(AssertionError):
        assert_result(
            {"success": False, "error": {"code": "X", "retryable": 0}}, {"retryable": False}
        )


def test_is_subset():
    assert is_subset({"a": 1, "b": {"c": 2, "d": 3}}, {"b": {"c": 2}})
    assert not is_subset({"a": 1}, {"a": 2})
    assert not is_subset({"a": 1}, {"b": 1})
    assert is_subset([{"a": 1, "b": 2}], [{"a": 1}])
    assert not is_subset([{"a": 1}], [{"a": 1}, {"a": 1}])


def test_assert_result_checks_the_generic_members():
    ok = success({"id": 1, "name": "x"})
    assert_result(ok, {"success": True, "data": {"id": 1, "name": "x"}})
    assert_result(ok, {"data": {"id": 1}}, data_subset=True)
    with pytest.raises(AssertionError):
        assert_result(ok, {"data": {"id": 1}})
    with pytest.raises(AssertionError):
        assert_result(ok, {"code": "NOT_FOUND"})
    with pytest.raises(AssertionError, match="no data"):
        assert_result({"success": True}, {"data": None})

    failed = error("NOT_FOUND", "missing", retryable=False)
    assert_result(failed, {"success": False, "code": "NOT_FOUND", "retryable": False})
    assert_result(failed, {"recovery": None})
    with pytest.raises(AssertionError):
        assert_result(failed, {"retryable": True})
    with pytest.raises(AssertionError, match="the case has no"):
        assert_result(failed, {"success": False}, require=("code",))


def test_tool_result_unwraps_each_shape():
    value = {"success": True, "data": 1}
    text = {"content": [{"type": "text", "text": '{"success": true, "data": 1}'}]}
    assert tool_result(text) == value
    assert tool_result({"jsonrpc": "2.0", "id": 1, "result": text}) == value
    assert tool_result({"content": [], "structuredContent": value}) == value
    with pytest.raises(AssertionError, match="carries no CommandResult"):
        tool_result({"content": []})
    with pytest.raises(AssertionError, match="structuredContent differs"):
        tool_result({**text, "structuredContent": {"success": False}})

    class _Text:
        text = '{"success": true, "data": 1}'

    class _CallToolResult:
        content = [_Text()]
        structured_content = None

    assert tool_result(_CallToolResult()) == value


def test_registry_paths_pick_members_every_element_and_keyed_elements():
    from tests.vector_support import _remove, _select

    data = {
        "a": [{"id": "x", "b": 1, "n": [1, 2]}, {"id": "y", "b": 2}, {"id": 3}, "text"],
        "c": {"d": 4},
    }
    assert [key for _, key in _select(data, "c/d")] == ["d"]
    assert [key for _, key in _select(data, "a[*]/b")] == ["b", "b"]
    assert [key for _, key in _select(data, "a[id=y]")] == [1]
    assert [key for _, key in _select(data, "a[id=3]")] == [2]
    assert _select(data, "missing/b") == []
    assert _select(data, "c[*]") == []
    _remove(_select(data, "a[*]/b") + _select(data, "c/d"))
    assert data == {"a": [{"id": "x", "n": [1, 2]}, {"id": "y"}, {"id": 3}, "text"], "c": {}}
    _remove(_select(data, "a[*]"))
    assert data["a"] == []


def test_load_for_strips_what_registry_gives_the_unclaimed_profiles():
    full = load("tool-strategies.json")
    core = load_for("tool-strategies.json")
    assert "contextTools" not in core
    # removeNames: the context tools leave each list, and nothing else does.
    for server, core_server in zip(
        [server for server in full["servers"] if server["id"] != "contexts"],
        core["servers"],
        strict=True,
    ):
        for listing, core_listing in zip(server["lists"], core_server["lists"], strict=True):
            assert core_listing["tools"] == [
                tool for tool in listing["tools"] if tool not in full["contextTools"]
            ]
    # A claimed profile keeps its setup.
    with_contexts = load_for("tool-strategies.json", ["contexts"])
    assert with_contexts["contextTools"] == full["contextTools"]
    no_contexts = next(
        server for server in with_contexts["servers"] if server["id"] == "no-contexts"
    )
    assert "confirmations" not in no_contexts["config"]
    assert load_for("tool-strategies.json", ["contexts", "confirmations"]) == full
