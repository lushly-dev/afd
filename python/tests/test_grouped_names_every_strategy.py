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
