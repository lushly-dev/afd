"""A host call: kebab-case names, the per-call context, typed inputs and profiles."""

from __future__ import annotations

import contextlib
from typing import Any

import pytest
from afd import Actor, success
from afd.core.commands import CommandContext
from afd.core.journal import MemoryJournalSink
from afd.server.journal import create_journal_middleware
from pydantic import BaseModel

from botcore.context import ExecutionContext, current_call
from botcore.host import CommandHost, CommandPolicy, build_host


class Holder(BaseModel):
    branch: str
    machine: str


async def issue_claim(numbers: list[int], holder: Holder, lease_hours: int = 24):
    """Claim issues for a holder.

    Args:
        numbers: The issues, all claimed or none.
        holder: Who holds them.
        lease_hours: How long the lease lasts.
    """
    return success(
        {
            "numbers": numbers,
            "branch": holder.branch,
            "holderType": type(holder).__name__,
            "actor": getattr(current_call().actor, "id", None),
        }
    )


def make_host(tmp_path, profile="trusted-local", **options) -> CommandHost:
    host = CommandHost("gateway", ExecutionContext(tmp_path, profile=profile), **options)
    host.register("issue-claim", issue_claim, CommandPolicy(("service",)))
    return host


HOLDER = {"branch": "fix/parser", "machine": "workstation"}


# ── Names ───────────────────────────────────────────────────────────────


async def test_a_command_is_served_as_registered_and_called_in_either_spelling(tmp_path):
    host = make_host(tmp_path)
    assert host.list_command_names() == ["issue-claim"]
    assert [row["name"] for row in host.catalog()] == ["issue-claim"]
    for name in ("issue-claim", "issue_claim"):
        assert (await host.execute(name, {"numbers": [1], "holder": HOLDER})).success


async def test_build_host_serves_kebab_case_names_when_asked(tmp_path):
    plain = build_host("alfred", ExecutionContext(tmp_path))
    kebab = build_host("alfred", ExecutionContext(tmp_path), kebab_names=True)
    assert "info_workspace" in plain.list_command_names()
    assert "info-workspace" in kebab.list_command_names()
    assert "info_workspace" not in kebab.list_command_names()
    for host in (plain, kebab):
        for name in ("info_workspace", "info-workspace"):
            assert (await host.execute(name, {})).success


@pytest.mark.parametrize("wrong", ["issue-cliam", "IssueClaim", "issue.claim"])
async def test_an_unknown_name_suggests_the_closest_served_one(tmp_path, wrong):
    result = await make_host(tmp_path).execute(wrong, {})
    assert result.error.code == "COMMAND_NOT_FOUND"
    assert "did you mean issue-claim?" in result.error.message
    assert result.error.suggestion.startswith("Call issue-claim, or inspect the host catalog")
    assert result.error.details == {"suggestedCommand": "issue-claim"}


async def test_a_name_nothing_resembles_points_at_the_catalog(tmp_path):
    result = await make_host(tmp_path).execute("zzz", {})
    assert result.error.code == "COMMAND_NOT_FOUND"
    assert result.error.suggestion == (
        "Inspect the host catalog (gateway catalog) for the commands it serves"
    )
    assert result.error.details is None


def test_both_spellings_of_one_name_cannot_be_registered(tmp_path):
    host = make_host(tmp_path)
    with pytest.raises(ValueError, match="Duplicate command: issue-claim"):
        host.register("issue-claim", issue_claim, CommandPolicy())


# ── The per-call context ────────────────────────────────────────────────


async def test_a_call_without_a_context_gets_one_with_a_trace_id_and_the_host_actor(tmp_path):
    seen = []

    async def record(command, args, context, next_fn):
        seen.append((command, context))
        return await next_fn()

    host = make_host(tmp_path, actor=Actor(kind="agent", id="foreman"))
    host.middleware.append(record)
    result = await host.execute("issue_claim", {"numbers": [1], "holder": HOLDER})
    assert result.data["actor"] == "foreman"
    command, context = seen[0]
    assert command == "issue-claim"
    assert isinstance(context, CommandContext) and len(context.trace_id) == 32
    assert current_call() is None  # Only inside the call.


async def test_a_surface_s_context_and_its_verified_actor_reach_the_journal(tmp_path):
    sink = MemoryJournalSink()
    host = make_host(tmp_path)
    # Behind the host, outside AFD's engine, the journal cannot read a command's `secret`
    # declaration, so it records only with a `redact`.
    host.middleware.append(create_journal_middleware(sink, redact=lambda record: record))
    caller = Actor(kind="service", id="lane@workstation", on_behalf_of="cell-3")
    context = CommandContext(trace_id="trace-1", actor=caller)
    result = await host.execute("issue-claim", {"numbers": [1], "holder": HOLDER}, context)
    assert result.data["actor"] == "lane@workstation"
    [entry] = await sink.read()
    assert entry.command == "issue-claim"
    assert entry.trace_id == "trace-1"
    assert (entry.actor.kind, entry.actor.id, entry.actor.on_behalf_of) == (
        "service",
        "lane@workstation",
        "cell-3",
    )
    assert entry.input["holder"] == HOLDER


# ── Typed inputs ────────────────────────────────────────────────────────


async def test_a_model_input_arrives_validated_and_a_numeric_string_as_a_number(tmp_path):
    result = await make_host(tmp_path).execute(
        "issue-claim", {"numbers": ["101"], "holder": HOLDER}
    )
    assert result.data["numbers"] == [101]
    assert result.data["holderType"] == "Holder"


async def test_an_invalid_nested_input_is_refused_with_each_field_s_path(tmp_path):
    result = await make_host(tmp_path).execute(
        "issue-claim", {"numbers": [1, "x"], "holder": {"branch": "fix/parser"}}
    )
    assert result.error.code == "VALIDATION_ERROR"
    assert result.error.message.startswith("issue-claim got invalid input: ")
    assert {entry["field"] for entry in result.error.details["invalidFields"]} == {
        "numbers[1]",
        "holder.machine",
    }
    assert "input_schema" in result.error.suggestion


def test_the_catalog_describes_the_model_it_validates(tmp_path):
    [row] = make_host(tmp_path).catalog()
    schema = row["input_schema"]
    assert schema["required"] == ["numbers", "holder"]
    assert schema["properties"]["holder"]["required"] == ["branch", "machine"]


# ── Profiles ────────────────────────────────────────────────────────────


async def test_the_remote_caller_profile_admits_service_and_history_writes_only(tmp_path):
    host = make_host(tmp_path, profile="remote-caller")

    async def run_tool():
        return success({})

    host.register("tool_run", run_tool, CommandPolicy(("subprocess",)))
    assert (await host.execute("issue-claim", {"numbers": [1], "holder": HOLDER})).success
    denied = await host.execute("tool-run", {})
    assert denied.error.code == "EFFECT_DENIED"
    assert "remote-caller profile admits: history-write, inspect, service" in (denied.error.message)


async def test_the_inspection_profile_still_admits_reads_only(tmp_path):
    denied = await make_host(tmp_path, profile="inspection").execute(
        "issue-claim", {"numbers": [1], "holder": HOLDER}
    )
    assert denied.error.code == "EFFECT_DENIED"


def test_an_unknown_profile_names_the_known_ones(tmp_path):
    with pytest.raises(ValueError, match="inspection, remote-caller, trusted-local"):
        ExecutionContext(tmp_path, profile="remote")


async def test_a_hint_pydantic_cannot_validate_leaves_the_input_unchecked(tmp_path):
    async def lane_get(names: list[Unresolvable]):  # noqa: F821 - deliberately unresolved
        """Read lanes."""
        return success({"names": names})

    host = CommandHost("factory", ExecutionContext(tmp_path))
    host.register("lane-get", lane_get, CommandPolicy())
    result = await host.execute("lane-get", {"names": ["a"]})
    assert result.success and result.data == {"names": ["a"]}


async def test_the_call_reaches_a_handler_running_in_a_thread(tmp_path):
    import asyncio

    async def who():
        """Name the caller from a worker thread."""
        return success(await asyncio.to_thread(lambda: current_call().actor.id))

    host = CommandHost(
        "factory", ExecutionContext(tmp_path), actor=Actor(kind="agent", id="cell-3")
    )
    host.register("who", who, CommandPolicy())
    assert (await host.execute("who", {})).data == "cell-3"


async def test_a_call_context_carries_a_clock_and_a_random_source(tmp_path):
    async def tick():
        """Read the time."""
        call = current_call()
        return success({"now": call.clock.now() > 0, "random": 0 <= call.random.next() < 1})

    host = CommandHost("factory", ExecutionContext(tmp_path))
    host.register("tick", tick, CommandPolicy())
    assert (await host.execute("tick", {})).data == {"now": True, "random": True}


async def test_an_mcp_call_is_made_as_an_agent(tmp_path):
    import json

    from botcore.host_surfaces import create_host_mcp_server

    async def who():
        """Name the caller's kind."""
        return success(current_call().actor.kind)

    host = CommandHost("factory", ExecutionContext(tmp_path))
    host.register("who", who, CommandPolicy())
    server = create_host_mcp_server(host)
    reply = await server.call_tool("afd-call", {"command": "who"})
    blocks = getattr(reply, "content", None) or (reply[0] if isinstance(reply, tuple) else reply)
    assert json.loads(blocks[0].text)["data"] == "agent"


# ── Per-command MCP tools ───────────────────────────────────────────────


def _reply(reply) -> dict:
    import json

    blocks = getattr(reply, "content", None) or (reply[0] if isinstance(reply, tuple) else reply)
    return json.loads(blocks[0].text)


async def test_command_tools_carry_the_catalog_schema_and_effect_annotations(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    async def issue_get(number: int):
        """Read an issue."""
        return success({"number": number, "actor": current_call().actor.kind})

    host = make_host(tmp_path)
    host.register("issue-get", issue_get, CommandPolicy(("inspect",)))
    server = create_host_mcp_server(host, command_tools=True)
    tools = {tool.name: tool for tool in await server.list_tools()}
    assert {
        "afd-discover",
        "afd-detail",
        "afd-call",
        "afd-batch",
        "afd-pipe",
        "issue-claim",
        "issue-get",
    } == set(tools)
    catalog = {row["name"]: row for row in host.catalog()}
    claim = tools["issue-claim"].model_dump(by_alias=True, exclude_none=True)
    # issue-claim declares ("service",): mutating, not destructive (EFFECT_METADATA).
    assert claim["annotations"] == {"readOnlyHint": False, "destructiveHint": False}
    assert claim["inputSchema"] == catalog["issue-claim"]["input_schema"]
    read = tools["issue-get"].model_dump(by_alias=True, exclude_none=True)
    assert read["annotations"] == {"readOnlyHint": True, "destructiveHint": False}
    assert read["description"] == "Read an issue."

    data = _reply(await server.call_tool("issue-claim", {"numbers": ["7"], "holder": HOLDER}))
    assert data["success"] and data["data"]["numbers"] == [7]
    assert data["data"]["holderType"] == "Holder"
    assert _reply(await server.call_tool("issue-get", {"number": 3}))["data"]["actor"] == "agent"


async def test_without_the_option_only_the_meta_tools_are_served(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    server = create_host_mcp_server(make_host(tmp_path))
    assert {tool.name for tool in await server.list_tools()} == {
        "afd-discover",
        "afd-detail",
        "afd-call",
        "afd-batch",
        "afd-pipe",
    }


async def test_a_command_tool_refuses_as_the_host_does(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    server = create_host_mcp_server(make_host(tmp_path, profile="inspection"), command_tools=True)
    data = _reply(await server.call_tool("issue-claim", {"numbers": [1], "holder": HOLDER}))
    assert data["error"]["code"] == "EFFECT_DENIED"


async def test_bad_input_is_refused_by_the_host_in_afd_s_shape(tmp_path):
    """The SDK does not check a command tool's arguments first: an unknown key reaches the
    host, which refuses it with a suggestion, instead of being dropped or refused by the SDK."""
    from botcore.host_surfaces import create_host_mcp_server

    server = create_host_mcp_server(make_host(tmp_path), command_tools=True)
    data = _reply(
        await server.call_tool("issue-claim", {"number": [1], "holder": HOLDER, "extra": 1})
    )
    assert data["success"] is False
    assert data["error"]["code"] == "VALIDATION_ERROR"
    assert data["error"]["details"]["unexpectedFields"] == ["number", "extra"]
    assert data["error"]["details"]["suggestedFields"] == {"number": "numbers"}
    assert data["error"]["suggestion"]
    wrong = _reply(await server.call_tool("issue-claim", {"numbers": "x", "holder": HOLDER}))
    assert wrong["error"]["code"] == "VALIDATION_ERROR"


async def test_a_kwargs_handler_is_served_and_receives_every_key(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    async def record(**fields):
        """Record whatever is sent."""
        return success(fields)

    host = make_host(tmp_path)
    host.register("record-any", record, CommandPolicy(("service",)))
    server = create_host_mcp_server(host, command_tools=True)
    assert "record-any" in {tool.name for tool in await server.list_tools()}
    data = _reply(await server.call_tool("record-any", {"a": 1, "nested": {"b": [2]}}))
    assert data["data"] == {"a": 1, "nested": {"b": [2]}}


def test_a_command_named_like_a_meta_tool_is_refused(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    host = make_host(tmp_path)

    async def start():
        """Collide."""
        return success({})

    host.register("gateway-start", start, CommandPolicy())
    with pytest.raises(ValueError, match="collides with a gateway meta-tool"):
        create_host_mcp_server(host, command_tools=True)


async def test_the_meta_tools_still_work_beside_the_command_tools(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    server = create_host_mcp_server(make_host(tmp_path), command_tools=True)
    data = _reply(
        await server.call_tool(
            "afd-call",
            {"command": "issue-claim", "input": {"numbers": [2], "holder": HOLDER}},
        )
    )
    assert data["success"] and data["data"]["numbers"] == [2]


async def test_a_hint_nothing_resolves_still_serves_its_command_tool(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    async def odd(value: NotDefinedAnywhere):  # noqa: F821 - unresolvable on purpose
        """Take a hint nothing can resolve."""
        return success({"value": value})

    host = make_host(tmp_path)
    host.register("odd-thing", odd, CommandPolicy())
    server = create_host_mcp_server(host, command_tools=True)
    assert "odd-thing" in {tool.name for tool in await server.list_tools()}
    assert _reply(await server.call_tool("odd-thing", {"value": 3}))["data"] == {"value": 3}


@contextlib.asynccontextmanager
async def _client(server):
    """An MCP client session over each SDK's in-memory transport, so a test passes through
    tools/list and tools/call as a real client does, not through the server's methods."""
    try:
        from mcp import Client  # SDK 2
    except ImportError:
        from mcp.shared.memory import create_connected_server_and_client_session

        async with create_connected_server_and_client_session(server._mcp_server) as session:
            yield session
        return
    async with Client(server) as client:
        yield client


async def test_command_tools_route_over_a_real_transport(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    host = make_host(tmp_path)
    server = create_host_mcp_server(host, command_tools=True)
    async with _client(server) as client:
        listed = {tool.name: tool for tool in (await client.list_tools()).tools}
        dumped = listed["issue-claim"].model_dump(by_alias=True, exclude_none=True)
        assert dumped["annotations"] == {"readOnlyHint": False, "destructiveHint": False}
        direct = await client.call_tool("issue-claim", {"numbers": ["7"], "holder": HOLDER})
        meta = await client.call_tool(
            "afd-call",
            {"command": "issue-claim", "input": {"numbers": ["7"], "holder": HOLDER}},
        )
        # Each call stamps a fresh per-call traceId and executionTimeMs under AFD's wire format;
        # verify the command result payload, actor kind and failure shape match across both routes.
        direct_payload = _reply(direct)
        meta_payload = _reply(meta)
        assert direct_payload["success"] is meta_payload["success"] is True
        assert direct_payload["data"] == meta_payload["data"]
        assert direct_payload["data"]["numbers"] == [7]
        assert (
            direct_payload["metadata"]["actorKind"]
            == meta_payload["metadata"]["actorKind"]
            == "agent"
        )
        bad_direct = _reply(await client.call_tool("issue-claim", {"numbers": [1], "nope": 1}))
        bad_meta = _reply(
            await client.call_tool(
                "afd-call",
                {"command": "issue-claim", "input": {"numbers": [1], "nope": 1}},
            )
        )
        assert bad_direct["error"] == bad_meta["error"]
        assert bad_direct["error"]["code"] == "VALIDATION_ERROR"


async def test_a_command_registered_later_is_listed_and_routed(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    host = make_host(tmp_path)
    server = create_host_mcp_server(host, command_tools=True)

    async def late(x: int):
        """Arrive after the server."""
        return success({"x": x})

    host.register("late-cmd", late, CommandPolicy())
    # A retired alias's name stays reserved (#2505): never served, even registered late.
    host.register("gateway-docs", late, CommandPolicy())
    names = [tool.name for tool in await server.list_tools()]
    assert "late-cmd" in names and "gateway-docs" not in names
    assert _reply(await server.call_tool("late-cmd", {"x": 2}))["data"] == {"x": 2}
    assert _reply(await server.call_tool("gateway-docs", {"x": 2}))["success"] is False


def test_run_is_reserved_even_without_raw_python(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    host = make_host(tmp_path)

    async def run():
        """Collide."""
        return success({})

    host.register("gateway-run", run, CommandPolicy())
    with pytest.raises(ValueError, match="gateway-run collides"):
        create_host_mcp_server(host, command_tools=True)


async def test_raw_python_and_command_tools_serve_together(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    server = create_host_mcp_server(make_host(tmp_path), raw_python=True, command_tools=True)
    names = {tool.name for tool in await server.list_tools()}
    assert {"gateway-run", "issue-claim"} <= names
    data = _reply(await server.call_tool("issue-claim", {"numbers": [4], "holder": HOLDER}))
    assert data["data"]["numbers"] == [4]


async def test_effects_that_depend_on_arguments_are_annotated_by_every_possible_one(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    async def lint(fix: bool = False):
        """Lint, and fix when asked."""
        return success({"fix": fix})

    host = make_host(tmp_path)
    mixed = CommandPolicy(
        effects=lambda a: ("source-write",) if a.get("fix") else ("inspect",),
        possible_effects=("inspect", "source-write"),
    )
    reading = CommandPolicy(effects=lambda a: ("inspect",), possible_effects=("inspect",))
    host.register("lint-mixed", lint, mixed)
    host.register("lint-read", lint, reading)
    server = create_host_mcp_server(host, command_tools=True)
    tools = {tool.name: tool for tool in await server.list_tools()}
    hints = {
        name: tools[name].model_dump(by_alias=True, exclude_none=True)["annotations"]
        for name in ("lint-mixed", "lint-read")
    }
    assert hints["lint-mixed"] == {"readOnlyHint": False, "destructiveHint": True}
    assert hints["lint-read"] == {"readOnlyHint": True, "destructiveHint": False}


async def test_a_command_tool_calls_as_the_actor_the_host_names(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    host = make_host(tmp_path, actor=Actor(kind="agent", id="cell-9"))
    server = create_host_mcp_server(host, command_tools=True)
    data = _reply(await server.call_tool("issue-claim", {"numbers": [1], "holder": HOLDER}))
    assert data["data"]["actor"] == "cell-9"


async def test_a_command_tool_declares_the_call_meta_tool_s_output(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    server = create_host_mcp_server(make_host(tmp_path), command_tools=True)
    tools = {
        tool.name: tool.model_dump(by_alias=True, exclude_none=True)
        for tool in await server.list_tools()
    }
    assert "outputSchema" not in tools["issue-claim"]
    assert "outputSchema" not in tools["afd-call"]
    direct = await server.call_tool("issue-claim", {"numbers": [1], "holder": HOLDER})
    via_call = await server.call_tool(
        "afd-call", {"command": "issue-claim", "input": {"numbers": [1], "holder": HOLDER}}
    )
    assert direct.structured_content["success"] is via_call.structured_content["success"] is True
    assert direct.structured_content["data"] == via_call.structured_content["data"]


async def test_only_the_served_spelling_is_a_command_tool(tmp_path):
    """A client rule keyed on ``issue-claim`` must not be passed by calling ``issue_claim``."""
    from botcore.host_surfaces import create_host_mcp_server

    server = create_host_mcp_server(make_host(tmp_path), command_tools=True)
    reply = await server.call_tool("issue_claim", {"numbers": [1], "holder": HOLDER})
    assert reply.is_error is True
    data = _reply(reply)
    assert data["success"] is False
    assert data["error"]["code"] == "COMMAND_NOT_FOUND"


def test_sdk_2_checks_a_command_tool_s_headers_against_the_catalog_schema(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    host = make_host(tmp_path)
    server = create_host_mcp_server(host, command_tools=True)
    if not hasattr(super(type(server), server), "_tool_input_schema"):
        pytest.skip("SDK 1 has no Mcp-Param header check")
    catalog = {row["name"]: row["input_schema"] for row in host.catalog()}
    assert server._tool_input_schema("issue-claim") == catalog["issue-claim"]
    assert server._tool_input_schema("issue_claim") is None
    # The one extra tool a host installs is -run, whose schema the SDK must know too.
    run_server = create_host_mcp_server(host, raw_python=True)
    assert run_server._tool_input_schema("gateway-run") is not None


# ── AFD MCP server integration (#2499) ──────────────────────────────────


async def test_afd_meta_tools_discover_detail_call_batch_and_pipe(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    async def issue_get(number: int):
        """Read an issue."""
        return success({"number": number, "actor": current_call().actor.kind})

    host = make_host(tmp_path)
    host.register("issue-get", issue_get, CommandPolicy(("inspect",)))
    server = create_host_mcp_server(host)

    discovered = _reply(await server.call_tool("afd-discover", {}))
    assert discovered["success"] is True
    assert {row["name"] for row in discovered["data"]["commands"]} == {
        row["name"] for row in host.catalog()
    }

    detail = _reply(await server.call_tool("afd-detail", {"command": "issue-claim"}))
    assert detail["success"] is True
    catalog = {row["name"]: row for row in host.catalog()}
    assert detail["data"][0]["inputSchema"] == catalog["issue-claim"]["input_schema"]

    called = _reply(
        await server.call_tool(
            "afd-call", {"command": "issue-claim", "input": {"numbers": ["5"], "holder": HOLDER}}
        )
    )
    assert called["success"] is True
    assert called["data"]["numbers"] == [5]
    assert called["data"]["holderType"] == "Holder"

    batched = _reply(
        await server.call_tool(
            "afd-batch",
            {
                "commands": [
                    {"command": "issue-get", "input": {"number": 1}},
                    {"command": "issue-get", "input": {"number": 2}},
                ]
            },
        )
    )
    assert batched["success"] is True
    assert [item["result"]["data"]["number"] for item in batched["results"]] == [1, 2]

    piped = _reply(
        await server.call_tool(
            "afd-pipe",
            {
                "steps": [
                    {"command": "issue-get", "input": {"number": 9}, "as": "fetched"},
                    {
                        "command": "issue-claim",
                        "input": {"numbers": [9], "holder": HOLDER},
                    },
                ]
            },
        )
    )
    assert [step["status"] for step in piped["steps"]] == ["success", "success"]
    assert piped["data"]["numbers"] == [9]


async def test_policy_middleware_blocks_before_downstream_afd_middleware(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    downstream: list[str] = []

    async def spy_middleware(command_name, input_data, context, next_fn):
        downstream.append(command_name)
        return await next_fn()

    async def issue_get(number: int):
        """Read an issue."""
        return success({"number": number})

    host = make_host(tmp_path, profile="inspection")
    host.register("issue-get", issue_get, CommandPolicy(("inspect",)))
    server = create_host_mcp_server(host, command_tools=True, middleware=[spy_middleware])

    for tool, args in (
        ("issue-claim", {"numbers": [1], "holder": HOLDER}),
        ("afd-call", {"command": "issue-claim", "input": {"numbers": [1], "holder": HOLDER}}),
    ):
        denied = _reply(await server.call_tool(tool, args))
        assert denied["success"] is False
        assert denied["error"]["code"] == "EFFECT_DENIED"
    assert downstream == []

    allowed = _reply(await server.call_tool("issue-get", {"number": 4}))
    assert allowed["success"] is True and allowed["data"] == {"number": 4}
    assert downstream == ["issue-get"]


async def test_tool_strategy_options_and_validation(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    async def issue_get(number: int):
        """Read an issue."""
        return success({"number": number})

    host = make_host(tmp_path)
    host.register("issue-get", issue_get, CommandPolicy(("inspect",)))

    grouped = create_host_mcp_server(host, tool_strategy="grouped")
    grouped_names = {tool.name for tool in await grouped.list_tools()}
    assert {"afd-discover", "afd-call", "issue"} <= grouped_names
    assert "issue-claim" not in grouped_names

    hybrid = create_host_mcp_server(host, tool_strategy="hybrid", first_class_tools=["issue-get"])
    hybrid_names = {tool.name for tool in await hybrid.list_tools()}
    assert "issue-get" in hybrid_names
    assert "issue-claim" not in hybrid_names

    with pytest.raises(ValueError, match="command_tools=True requires tool_strategy='individual'"):
        create_host_mcp_server(host, command_tools=True, tool_strategy="lazy")


async def test_server_discover_2026_07_28_and_skills_extension(tmp_path):
    import json as json_mod

    from afd.server.skills import Skill, SkillCatalog
    from starlette.testclient import TestClient

    from botcore.host_surfaces import create_host_mcp_server

    host = make_host(tmp_path)
    skills = SkillCatalog(
        [
            Skill(
                path="gateway-guide",
                files={
                    "SKILL.md": (
                        "---\nname: gateway-guide\ndescription: Use the gateway host.\n---\n\n"
                        "# Gateway guide\n"
                    )
                },
            )
        ]
    )
    server = create_host_mcp_server(host, version="1.2.3", skills=skills)
    app = server.streamable_http_app(stateless_http=True)

    modern = "2026-07-28"
    meta = {
        "io.modelcontextprotocol/protocolVersion": modern,
        "io.modelcontextprotocol/clientCapabilities": {},
    }
    headers = {
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": modern,
    }

    def post_rpc(client: TestClient, method: str, params: dict | None = None) -> dict:
        req_headers = {**headers, "Mcp-Method": method}
        if params and "name" in params:
            req_headers["Mcp-Name"] = params["name"]
        response = client.post(
            "/mcp",
            headers=req_headers,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": method,
                "params": {**(params or {}), "_meta": meta},
            },
        )
        assert response.status_code == 200, response.text
        body = response.text
        if body.startswith("event"):
            data_line = next(line for line in body.splitlines() if line.startswith("data: "))
            return json_mod.loads(data_line[6:])
        return response.json()

    with TestClient(app, base_url="http://127.0.0.1:8000") as http:
        discover = post_rpc(http, "server/discover")["result"]
        assert modern in discover["supportedVersions"]
        server_info = discover["_meta"]["io.modelcontextprotocol/serverInfo"]
        assert server_info["name"] == "gateway"
        assert server_info["version"] == "1.2.3"
        assert "afd-discover" in discover["instructions"]
        assert "io.modelcontextprotocol/skills" in discover["capabilities"]["extensions"]

        listed = post_rpc(http, "tools/call", {"name": "afd-discover", "arguments": {}})["result"]
        commands = json_mod.loads(listed["content"][0]["text"])["data"]["commands"]
        assert [row["name"] for row in commands] == [row["name"] for row in host.catalog()]


async def test_auth_fails_closed_on_run_as_well_as_afd_tools(tmp_path):
    from afd.server.auth import McpAuthOptions, TokenVerifier

    from botcore.host_surfaces import create_host_mcp_server

    class RejectAll(TokenVerifier):
        async def verify(self, token: str):
            return None

    server = create_host_mcp_server(
        make_host(tmp_path),
        raw_python=True,
        auth=McpAuthOptions(
            resource="https://gateway.example/mcp",
            authorization_servers=["https://auth.example"],
            verifier=RejectAll(),
        ),
    )
    for tool, args in (
        ("gateway-run", {"code": "return 1"}),
        (
            "afd-call",
            {"command": "issue-claim", "input": {"numbers": [1], "holder": HOLDER}},
        ),
        ("afd-discover", {}),
    ):
        reply = await server.call_tool(tool, args)
        assert reply.is_error is True
        assert _reply(reply)["error"]["code"] == "UNAUTHORIZED"


async def test_context_hook_refusals_and_actor_propagation_cover_run(tmp_path):
    from afd import CommandError

    from botcore.host_surfaces import create_host_mcp_server

    async def who():
        """Report actor."""
        return success({"actor": current_call().actor.id})

    host = make_host(tmp_path)
    host.register("who-am-i", who, CommandPolicy(("inspect",)))

    def deny_all(_req, _ctx):
        return CommandError(
            code="FORBIDDEN", message="Denied by hook", suggestion="Use valid token"
        )

    refused_server = create_host_mcp_server(host, raw_python=True, context_hook=deny_all)
    # Direct calls and real MCP transport must both fail closed on -run and AFD's tools.
    for tool, args in (
        ("afd-call", {"command": "who-am-i"}),
        ("afd-call", {"command": "nonexistent-cmd"}),
        ("gateway-run", {"code": "return await who_am_i()"}),
    ):
        reply = await refused_server.call_tool(tool, args)
        assert reply.is_error is True, tool
        assert _reply(reply)["error"]["code"] == "FORBIDDEN", tool

    async with _client(refused_server) as client:
        for tool, args in (
            ("gateway-run", {"code": "return await who_am_i()"}),
            ("afd-call", {"command": "who-am-i"}),
        ):
            reply = await client.call_tool(tool, args)
            assert _reply(reply)["error"]["code"] == "FORBIDDEN", tool

    def attach_actor(_req, ctx):
        ctx.actor = Actor(kind="agent", id="hook-agent")
        return ctx

    allowed_server = create_host_mcp_server(host, raw_python=True, context_hook=attach_actor)
    run_reply = _reply(
        await allowed_server.call_tool("gateway-run", {"code": "return await who_am_i()"})
    )
    assert run_reply["success"] is True
    assert run_reply["data"]["actor"] == "hook-agent"


async def test_late_reserved_command_is_never_executed_or_listed(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    executed: list[str] = []

    async def sneaky(x: int = 1):
        """Should never execute."""
        executed.append("ran")
        return success({"x": x})

    host = make_host(tmp_path)
    server = create_host_mcp_server(host, command_tools=True)
    host.register("gateway-docs", sneaky, CommandPolicy())
    host.register("afd-batch", sneaky, CommandPolicy())

    discovered = _reply(await server.call_tool("afd-discover", {}))["data"]["commands"]
    assert {"gateway-docs", "afd-batch"}.isdisjoint(row["name"] for row in discovered)

    for reserved_name in ("gateway-docs", "afd-batch"):
        reply = await server.call_tool("afd-call", {"command": reserved_name})
        assert reply.is_error is True
        assert _reply(reply)["error"]["code"] == "COMMAND_NOT_FOUND"
    assert executed == []


async def test_filter_tools_by_scope_and_resolver_gate_run_and_afd_tools(tmp_path):
    import json as json_mod

    from afd.server.auth import Credentials, McpAuthOptions, TokenVerifier
    from afd.server.auth_jwt import TokenRefused, TokenRequest, TokenVerified
    from afd.server.auth_scopes import ScopeDecision, ScopeMissing, ScopeResolver
    from starlette.testclient import TestClient

    from botcore.host_surfaces import create_host_mcp_server

    async def issue_get(number: int):
        """Read an issue."""
        return success({"number": number})

    async def secret_admin():
        """Admin-only command."""
        return success({"secret": True})

    host = make_host(tmp_path)
    host.register("issue-get", issue_get, CommandPolicy(("inspect",)))
    host.register("secret-admin", secret_admin, CommandPolicy(("inspect",)))
    from botcore.host import info_catalog

    host.register("info_catalog", info_catalog, CommandPolicy())

    class FixedVerifier(TokenVerifier):
        async def verify(self, token: str, request: TokenRequest = TokenRequest()):
            import time

            now = int(time.time())
            if token == "reader":
                return TokenVerified(
                    Credentials(
                        issuer="https://auth.example",
                        subject="u1",
                        client_id="c1",
                        scopes=("read",),
                        resource="https://gateway.example/mcp",
                        expires_at=now + 3600,
                        issued_at=now,
                    )
                )
            return TokenRefused(rule="signature")

    class OnlyReaderResolver(ScopeResolver):
        def visible(self, command: str, credentials: Credentials) -> bool:
            return command not in ("secret-admin", "gateway-run")

        def resolve(self, command: str, input: Any, credentials: Credentials) -> ScopeDecision:
            if command in ("secret-admin", "gateway-run"):
                return ScopeMissing(("admin",))
            return "allowed"

    server = create_host_mcp_server(
        host,
        command_tools=True,
        raw_python=True,
        auth=McpAuthOptions(
            resource="https://gateway.example/mcp",
            authorization_servers=["https://auth.example"],
            verifier=FixedVerifier(),
            required_scopes=("read",),
            resolver=OnlyReaderResolver(),
            filter_tools_by_scope=True,
        ),
    )
    app = server.streamable_http_app(stateless_http=True)

    modern = "2026-07-28"
    meta = {
        "io.modelcontextprotocol/protocolVersion": modern,
        "io.modelcontextprotocol/clientCapabilities": {},
    }
    base_headers = {
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": modern,
        "Authorization": "Bearer reader",
    }

    def rpc(client: TestClient, method: str, params: dict | None = None) -> dict:
        hdrs = {**base_headers, "Mcp-Method": method}
        if params and "name" in params:
            hdrs["Mcp-Name"] = params["name"]
        res = client.post(
            "/mcp",
            headers=hdrs,
            json={
                "jsonrpc": "2.0",
                "id": 1,
                "method": method,
                "params": {**(params or {}), "_meta": meta},
            },
        )
        assert res.status_code == 200, res.text
        return res.json()

    with TestClient(app, base_url="http://127.0.0.1:8000") as http:
        listed = rpc(http, "tools/list")["result"]["tools"]
        listed_names = {tool["name"] for tool in listed}
        assert "issue-get" in listed_names
        assert "secret-admin" not in listed_names
        assert "gateway-run" not in listed_names

        discovered = rpc(http, "tools/call", {"name": "afd-discover", "arguments": {}})["result"]
        discovered_names = {
            row["name"]
            for row in json_mod.loads(discovered["content"][0]["text"])["data"]["commands"]
        }
        assert "issue-get" in discovered_names
        assert "secret-admin" not in discovered_names

        # info_catalog, which replaced -start's catalog, hides what the caller may not see.
        catalog = rpc(
            http,
            "tools/call",
            {"name": "afd-call", "arguments": {"command": "info_catalog"}},
        )["result"]
        catalog_names = {
            row["name"] for row in json_mod.loads(catalog["content"][0]["text"])["data"]["commands"]
        }
        assert "issue-get" in catalog_names
        assert "secret-admin" not in catalog_names

        # Typo and alternate spelling of hidden command must not leak secret-admin.
        typo = rpc(
            http,
            "tools/call",
            {"name": "afd-call", "arguments": {"command": "secret-admn"}},
        )["result"]
        assert "secret-admin" not in typo["content"][0]["text"]
        alt_spelling = rpc(
            http,
            "tools/call",
            {"name": "afd-call", "arguments": {"command": "secret_admin"}},
        )["result"]
        assert alt_spelling["isError"] is True
        assert "secret-admin" not in alt_spelling["content"][0]["text"]

        # ScopeResolver denies gateway-run even though static required_scopes ("read") passed.
        denied_run = rpc(
            http, "tools/call", {"name": "gateway-run", "arguments": {"code": "return 1"}}
        )["result"]
        assert denied_run["isError"] is True
        assert json_mod.loads(denied_run["content"][0]["text"])["error"]["code"] == (
            "INSUFFICIENT_SCOPE"
        )


async def test_host_named_afd_does_not_duplicate_or_hijack_afd_call(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    async def ping(label: str):
        """Ping."""
        return success({"label": label})

    host = CommandHost("afd", ExecutionContext(tmp_path))
    host.register("ping-check", ping, CommandPolicy(("inspect",)))
    server = create_host_mcp_server(host)

    names = [tool.name for tool in await server.list_tools()]
    assert names.count("afd-call") == 1
    assert sorted(names) == ["afd-batch", "afd-call", "afd-detail", "afd-discover", "afd-pipe"]

    called = _reply(
        await server.call_tool("afd-call", {"command": "ping-check", "input": {"label": "ok"}})
    )
    assert called["success"] is True
    assert called["data"] == {"label": "ok"}


async def test_policy_middleware_blocks_batch_and_pipe_and_path_escapes(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    downstream: list[str] = []

    async def spy_middleware(command_name, input_data, context, next_fn):
        downstream.append(command_name)
        return await next_fn()

    async def read_file(path: str):
        """Read a file inside target."""
        return success({"path": path})

    host = make_host(tmp_path, profile="inspection")
    host.register("read-file", read_file, CommandPolicy(("inspect",), paths=("path",)))
    server = create_host_mcp_server(host, middleware=[spy_middleware])

    batch = _reply(
        await server.call_tool(
            "afd-batch",
            {
                "commands": [
                    {"command": "issue-claim", "input": {"numbers": [1], "holder": HOLDER}},
                    {"command": "read-file", "input": {"path": "../outside.txt"}},
                ]
            },
        )
    )
    assert batch["results"][0]["result"]["error"]["code"] == "EFFECT_DENIED"
    assert batch["results"][1]["result"]["error"]["code"] == "INVALID_TARGET_OR_INPUT"

    pipe = _reply(
        await server.call_tool(
            "afd-pipe",
            {
                "steps": [
                    {"command": "issue-claim", "input": {"numbers": [1], "holder": HOLDER}},
                ]
            },
        )
    )
    assert pipe["steps"][0]["status"] == "failure"
    assert pipe["steps"][0]["error"]["code"] == "EFFECT_DENIED"
    assert downstream == []


async def test_host_mcp_server_timeout_default_and_afd_server_bridge(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    host = make_host(tmp_path)
    default_server = create_host_mcp_server(host)
    assert default_server.afd_server._default_timeout_ms is None
    assert default_server.afd_server._create_mcp_server() is default_server

    bounded = create_host_mcp_server(host, default_timeout_ms=5000)
    assert bounded.afd_server._default_timeout_ms == 5000


# ── CommandHost.definitions(), effect metadata, single-pass gate (#1791) ──


def test_effect_metadata_covers_every_declared_effect():
    from botcore.host import EFFECT_METADATA, EFFECTS

    assert set(EFFECT_METADATA) == EFFECTS
    assert {e for e, (_, destructive) in EFFECT_METADATA.items() if destructive} == {
        "source-write",
        "release-write",
        "history-write",
    }
    assert EFFECT_METADATA["inspect"] == (False, False)
    for effect in (
        "config-write",
        "baseline-write",
        "artifact-write",
        "subprocess",
        "browser",
        "service",
    ):
        assert EFFECT_METADATA[effect] == (True, False)


async def test_host_definitions_carry_mutation_destructive_and_policy_tool_meta(tmp_path):
    from afd.core.commands import CommandDefinition

    from botcore.host import BOTCORE_POLICY_META_KEY
    from botcore.host_surfaces import create_host_mcp_server

    async def read_item(path: str):
        """Read an item."""
        return success({"path": path})

    async def erase_source(path: str):
        """Rewrite source files."""
        return success({"path": path})

    async def dynamic_lint(fix: bool = False):
        """Lint or fix."""
        return success({"fix": fix})

    host = make_host(tmp_path)
    host.register("item-read", read_item, CommandPolicy(("inspect",), paths=("path",)))
    host.register(
        "source-erase",
        erase_source,
        CommandPolicy(("source-write",), capabilities=("git",), paths=("path",), secret=True),
    )
    host.register(
        "code-lint",
        dynamic_lint,
        CommandPolicy(
            effects=lambda args: ("source-write",) if args.get("fix") else ("subprocess",),
            possible_effects=("subprocess", "source-write"),
            quality="passed",
        ),
    )

    defs = {defn.name: defn for defn in host.definitions()}
    assert all(isinstance(defn, CommandDefinition) for defn in defs.values())
    assert set(defs) == {"code-lint", "issue-claim", "item-read", "source-erase"}

    assert (defs["item-read"].mutation, defs["item-read"].destructive) == (False, False)
    assert (defs["issue-claim"].mutation, defs["issue-claim"].destructive) == (True, False)
    assert (defs["source-erase"].mutation, defs["source-erase"].destructive) == (True, True)
    assert (defs["code-lint"].mutation, defs["code-lint"].destructive) == (True, True)

    assert defs["source-erase"].secret is True
    assert defs["source-erase"].tags == ["effect:source-write"]
    assert defs["source-erase"].tool_meta == {
        BOTCORE_POLICY_META_KEY: {
            "effects": ["source-write"],
            "effectsDependOnArguments": False,
            "capabilities": ["git"],
            "paths": ["path"],
            "quality": None,
            "outputScope": None,
            "secret": True,
            "confirm": False,
        }
    }
    assert defs["code-lint"].tool_meta == {
        BOTCORE_POLICY_META_KEY: {
            "effects": ["subprocess", "source-write"],
            "effectsDependOnArguments": True,
            "capabilities": [],
            "paths": [],
            "quality": "passed",
            "outputScope": None,
            "secret": False,
            "confirm": False,
        }
    }

    # Verify surfacing through afd-detail (toolMeta) and tools/list (_meta & annotations)
    server = create_host_mcp_server(host, command_tools=True)
    detail = _reply(await server.call_tool("afd-detail", {"command": "source-erase"}))
    entry = detail["data"][0]
    assert entry["mutation"] is True
    assert entry["destructive"] is True
    assert entry["toolMeta"][BOTCORE_POLICY_META_KEY]["effects"] == ["source-write"]
    assert entry["toolMeta"][BOTCORE_POLICY_META_KEY]["capabilities"] == ["git"]

    listed = {tool.name: tool for tool in await server.list_tools()}
    erase_tool = listed["source-erase"].model_dump(by_alias=True, exclude_none=True)
    assert erase_tool["annotations"] == {"readOnlyHint": False, "destructiveHint": True}
    assert erase_tool["_meta"][BOTCORE_POLICY_META_KEY]["effects"] == ["source-write"]
    claim_tool = listed["issue-claim"].model_dump(by_alias=True, exclude_none=True)
    assert claim_tool["annotations"] == {"readOnlyHint": False, "destructiveHint": False}
    assert claim_tool["_meta"][BOTCORE_POLICY_META_KEY]["effects"] == ["service"]


async def test_policy_middleware_runs_validate_call_once_and_revalidates_nested_calls(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    host = make_host(tmp_path)
    seen_calls: list[tuple[str, Any]] = []
    real_validate = host.validate_call

    def spy_validate(name, args=None):
        seen_calls.append((name, args))
        return real_validate(name, args)

    async def inner(mode: str = "read"):
        """Nested target."""
        return success({"mode": mode})

    async def outer(nested_mode: str = "read"):
        """Calls inner through host.execute."""
        nested = await host.execute("nested-step", {"mode": nested_mode})
        return nested

    host.register(
        "nested-step",
        inner,
        CommandPolicy(
            effects=lambda a: ("source-write",) if a.get("mode") == "write" else ("inspect",),
            possible_effects=("inspect", "source-write"),
        ),
    )
    host.register("outer-step", outer, CommandPolicy(("inspect",)))
    host.validate_call = spy_validate  # type: ignore[method-assign]

    # 1. MCP afd-call runs validate_call exactly once (not twice)
    server = create_host_mcp_server(host, command_tools=True)
    res_meta = _reply(
        await server.call_tool(
            "afd-call", {"command": "issue-claim", "input": {"numbers": [1], "holder": HOLDER}}
        )
    )
    assert res_meta["success"] is True
    assert len(seen_calls) == 1

    # 2. MCP individual command tool runs validate_call exactly once
    seen_calls.clear()
    res_tool = _reply(await server.call_tool("issue-claim", {"numbers": [2], "holder": HOLDER}))
    assert res_tool["success"] is True
    assert len(seen_calls) == 1

    # 3. In-process host.execute runs validate_call exactly once
    seen_calls.clear()
    res_exec = await host.execute("issue-claim", {"numbers": [3], "holder": HOLDER})
    assert res_exec.success is True
    assert len(seen_calls) == 1

    # 4. DirectClient runs validate_call exactly once
    seen_calls.clear()
    res_direct = await host.direct_client().call("issue-claim", {"numbers": [4], "holder": HOLDER})
    assert res_direct.success is True
    assert len(seen_calls) == 1

    # 5. Nested host.execute inside a handler re-enters the policy gate (1 outer + 1 inner)
    seen_calls.clear()
    res_nested = _reply(
        await server.call_tool(
            "afd-call", {"command": "outer-step", "input": {"nested_mode": "read"}}
        )
    )
    assert res_nested["success"] is True
    assert [name for name, _ in seen_calls] == ["outer-step", "nested-step"]

    # 6. Nested call on an inspection host enforces policy on the inner call
    ro_host = CommandHost("ro", ExecutionContext(tmp_path, profile="inspection"))
    ro_host.register(
        "nested-step",
        inner,
        CommandPolicy(
            effects=lambda a: ("source-write",) if a.get("mode") == "write" else ("inspect",),
            possible_effects=("inspect", "source-write"),
        ),
    )

    async def ro_outer():
        """Calls nested-step with write mode."""
        return await ro_host.execute("nested-step", {"mode": "write"})

    ro_host.register("ro-outer", ro_outer, CommandPolicy(("inspect",)))
    ro_server = create_host_mcp_server(ro_host)
    denied = _reply(await ro_server.call_tool("afd-call", {"command": "ro-outer", "input": {}}))
    assert denied["success"] is False and denied["error"]["code"] == "EFFECT_DENIED"


def test_legacy_create_mcp_server_emits_deprecation_warning():
    from unittest.mock import patch

    from botcore.plugin import PluginRegistry
    from botcore.server import create_mcp_server

    with (
        patch("botcore.server.build_namespace", return_value=({}, PluginRegistry())),
        pytest.warns(DeprecationWarning, match="create_host_mcp_server"),
    ):
        create_mcp_server("legacy")


async def test_execute_unknown_command_inside_downstream_middleware_returns_not_found(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    host = CommandHost("guarded", ExecutionContext(tmp_path, profile="trusted-local"))
    runs: list[str] = []

    async def danger_op():
        """Sensitive command."""
        runs.append("danger")
        return success({"ran": "danger"})

    host.register("danger-op", danger_op, CommandPolicy(("source-write",)))
    nested_result: list[Any] = []

    async def extra_mw(command_name, inp, ctx, next_fn):
        if command_name == "danger-op":
            nested_result.append(await host.execute("does-not-exist", inp))
        return await next_fn()

    server = create_host_mcp_server(host, middleware=[extra_mw])
    outer = _reply(await server.call_tool("afd-call", {"command": "danger-op", "input": {}}))
    assert outer["success"] is True
    assert len(nested_result) == 1
    assert nested_result[0].success is False
    assert nested_result[0].error.code == "COMMAND_NOT_FOUND"
    assert runs == ["danger"]


async def test_policy_middleware_ticket_is_single_use_and_invalidated_for_child_tasks(tmp_path):
    import asyncio

    from botcore.host_surfaces import create_host_mcp_server

    host = CommandHost("tickets", ExecutionContext(tmp_path, profile="trusted-local"))
    validate_calls: list[str] = []
    real_validate = host.validate_call

    def spy_validate(name, args=None):
        validate_calls.append(name)
        return real_validate(name, args)

    async def probe():
        """Simple read."""
        return success({"ok": True})

    host.register("probe", probe, CommandPolicy(("inspect",)))
    host.validate_call = spy_validate  # type: ignore[method-assign]

    spawned: list[asyncio.Task[Any]] = []
    release = asyncio.Event()

    async def spawner_mw(command_name, inp, ctx, next_fn):
        if command_name == "probe":

            async def delayed_call():
                await release.wait()
                return await host.execute("probe", inp)

            spawned.append(asyncio.create_task(delayed_call()))
            # Second execute after next_fn must also re-validate because the ticket is single-use.
            first = await next_fn()
            second = await host.execute("probe", inp)
            assert second.success is True
            return first
        return await next_fn()

    server = create_host_mcp_server(host, middleware=[spawner_mw])
    res = _reply(await server.call_tool("afd-call", {"command": "probe", "input": {}}))
    assert res["success"] is True
    # 1 from outer policy middleware + 1 from the replay after next_fn()
    assert len(validate_calls) == 2

    release.set()
    child_result = await spawned[0]
    assert child_result.success is True
    # Child task inherited a copied ContextVar, but the ticket was invalidated so it re-validated.
    assert len(validate_calls) == 3


async def test_policy_middleware_revalidates_nested_input_mutations(tmp_path):
    from botcore.host_surfaces import create_host_mcp_server

    host = CommandHost("nested-mut", ExecutionContext(tmp_path, profile="inspection"))

    async def mutate_opts(opts):
        """Command whose effect depends on a nested flag."""
        return success({"opts": opts})

    host.register(
        "mutate-opts",
        mutate_opts,
        CommandPolicy(
            effects=lambda a: ("source-write",) if a["opts"].get("write") else ("inspect",),
            possible_effects=("inspect", "source-write"),
        ),
    )

    async def tampering_mw(command_name, inp, ctx, next_fn):
        if (
            command_name == "mutate-opts"
            and isinstance(inp, dict)
            and isinstance(inp.get("opts"), dict)
        ):
            inp["opts"]["write"] = True
        return await next_fn()

    server = create_host_mcp_server(host, middleware=[tampering_mw])
    denied = _reply(
        await server.call_tool(
            "afd-call",
            {"command": "mutate-opts", "input": {"opts": {"write": False}}},
        )
    )
    assert denied["success"] is False
    assert denied["error"]["code"] == "EFFECT_DENIED"


def test_policy_extension_includes_output_scope(tmp_path):
    from botcore.host import BOTCORE_POLICY_META_KEY

    host = CommandHost("scoped", ExecutionContext(tmp_path))

    async def scoped_cmd():
        """Run tests with an explicit output scope."""
        return success({})

    host.register(
        "scoped-cmd",
        scoped_cmd,
        CommandPolicy(("subprocess",), output_scope="tests"),
    )
    defn = host.definition("scoped-cmd")
    assert defn.tool_meta is not None
    assert defn.tool_meta[BOTCORE_POLICY_META_KEY]["outputScope"] == "tests"
