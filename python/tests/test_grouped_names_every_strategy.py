"""A grouped tool name routes under every strategy (spec/tool-strategies.md, "Routing", #2632).

``individual`` is the default, so a server that set no strategy and was called as ``todo`` with
``{ action, params }`` keeps working: a group name no command has runs the action's command.
"""

from __future__ import annotations

import json
from typing import Any

import pytest

pytest.importorskip("mcp")

from mcp import Client  # noqa: E402

from afd import ExposeOptions, success  # noqa: E402
from afd.server import create_server  # noqa: E402

MCP = ExposeOptions(mcp=True)


def _body(result: Any) -> dict[str, Any]:
    return json.loads(result.content[0].text)


def _server(**options: Any):
    server = create_server("todo-app", **options)

    @server.command(name="todo-create", description="Create", category="todo", expose=MCP)
    async def create(input: Any):
        return success({"created": input})

    @server.command(name="todo-list", description="List", category="todo", expose=MCP)
    async def listed(input: Any):
        return success([])

    return server


@pytest.mark.parametrize("strategy", [None, "individual", "lazy"])
async def test_a_group_name_and_action_run_the_command(strategy):
    options = {} if strategy is None else {"tool_strategy": strategy}
    async with Client(_server(**options)._create_mcp_server()) as client:
        body = _body(await client.call_tool("todo", {"action": "create", "params": {"title": "x"}}))
        assert body["success"] is True
        assert body["data"] == {"created": {"title": "x"}}
        missing = _body(await client.call_tool("todo", {}))
        assert missing["error"]["code"] == "INVALID_GROUPED_CALL"
        empty = _body(await client.call_tool("todo", {"action": ""}))
        assert empty["error"]["code"] == "INVALID_GROUPED_CALL"


async def test_ambiguity_is_checked_before_context_filtering():
    from afd.server.types import ContextConfig

    server = create_server(
        "ops-app",
        tool_strategy="grouped",
        contexts=[ContextConfig(name="alpha"), ContextConfig(name="beta")],
    )

    @server.command(
        name="ops-run",
        description="Run in alpha",
        category="ops",
        contexts=["alpha"],
        expose=MCP,
    )
    async def ops_run(input: Any):
        return success({"which": "ops-run"})

    @server.command(
        name="extra-run",
        description="Run in beta",
        category="ops",
        contexts=["beta"],
        expose=MCP,
    )
    async def extra_run(input: Any):
        return success({"which": "extra-run"})

    @server.command(
        name="ops-only",
        description="Only in alpha",
        category="ops",
        contexts=["alpha"],
        expose=MCP,
    )
    async def ops_only(input: Any):
        return success({"which": "ops-only"})

    await server.call_tool("afd-context-enter", {"context": "alpha"})
    ambiguous = await server.call_tool("ops", {"action": "run", "params": {}})
    assert ambiguous.success is False
    assert ambiguous.error is not None
    assert ambiguous.error.code == "AMBIGUOUS_ACTION"

    empty = await server.call_tool("ops", {"action": ""})
    assert empty.success is False
    assert empty.error is not None
    assert empty.error.code == "INVALID_GROUPED_CALL"

    await server.call_tool("afd-context-enter", {"context": "beta"})
    wrong_context = await server.call_tool("ops", {"action": "only", "params": {}})
    assert wrong_context.success is False
    assert wrong_context.error is not None
    assert wrong_context.error.code == "COMMAND_NOT_IN_CONTEXT"


async def test_omitted_group_suggests_only_listed_names_without_dispatch():
    server = _server(
        tool_strategy="grouped", is_command_listed=lambda cmd, ctx: cmd.name != "todo-lit"
    )

    @server.command(name="todo-lit", description="Hidden", category="todo-lis", expose=MCP)
    async def hidden(input: Any):
        return success({})

    @server.command(name="todo-lis", description="Collision", category="other", expose=MCP)
    async def collision(input: Any):
        pytest.fail("unexpected dispatch")

    result = await server.call_tool("todo-lis", {})
    assert result.error.code == "COMMAND_NOT_FOUND"
    assert "todo-list" in result.error.suggestion
    assert "todo-lit" not in result.error.suggestion


@pytest.mark.parametrize("predicate", [None, lambda cmd, ctx: True])
async def test_empty_action_when_all_shown_members_are_out_of_context(predicate):
    from afd.server.types import ContextConfig

    doc_server = create_server(
        "doc-app",
        is_command_listed=predicate,
        tool_strategy="grouped",
        contexts=[ContextConfig(name="edit"), ContextConfig(name="review")],
    )

    @doc_server.command(
        name="doc-read",
        description="Read in edit",
        category="doc",
        contexts=["edit"],
        expose=MCP,
    )
    async def doc_read(input: Any):
        return success({"ok": True})

    await doc_server.call_tool("afd-context-enter", {"context": "review"})
    empty_other_ctx = await doc_server.call_tool("doc", {"action": ""})
    assert empty_other_ctx.success is False
    assert empty_other_ctx.error is not None
    assert empty_other_ctx.error.code == "COMMAND_NOT_FOUND"
    assert "read" not in (empty_other_ctx.error.suggestion or "")


async def test_the_individual_list_has_no_group_tool_but_the_command_runs_by_name():
    async with Client(_server()._create_mcp_server()) as client:
        names = {tool.name for tool in (await client.list_tools()).tools}
        assert "todo" not in names
        assert "todo-create" in names
        body = _body(await client.call_tool("todo-create", {"title": "y"}))
        assert body["data"] == {"created": {"title": "y"}}


@pytest.mark.filterwarnings("ignore:Command name 'todo'")
async def test_a_command_named_like_a_group_runs_as_the_command():
    server = _server()

    @server.command(name="todo", description="Summary", category="todo", expose=MCP)
    async def summary(input: Any):
        return success("summary")

    async with Client(server._create_mcp_server()) as client:
        body = _body(await client.call_tool("todo", {}))
        assert body["data"] == "summary"
