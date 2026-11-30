"""Tests for Botcore managed-host MCP confirmations (static, conditional, and fail-closed)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import mcp_types as types
import pytest
from afd import success
from mcp import Client

from botcore.context import ExecutionContext
from botcore.host import BOTCORE_POLICY_META_KEY, CommandHost, CommandPolicy, narrow_policy
from botcore.host_surfaces import create_host_mcp_server


def _reply(raw: Any) -> dict[str, Any]:
    return json.loads(raw.content[0].text)


def _answer(action: str, prompts: list[str]) -> Any:
    async def callback(_context: Any, params: Any) -> Any:
        prompts.append(params.message)
        if action == "accept":
            return types.ElicitResult(action="accept", content={"confirm": True})
        if action == "unchecked":
            return types.ElicitResult(action="accept", content={"confirm": False})
        return types.ElicitResult(action=action)

    return callback


def test_command_policy_confirmation_validation_and_narrowing() -> None:
    with pytest.raises(TypeError, match="confirm must be"):
        CommandPolicy(("inspect",), confirm="yes")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="confirm_prompt must be"):
        CommandPolicy(("inspect",), confirm=True, confirm_prompt="   ")
    with pytest.raises(ValueError, match="confirm_prompt requires"):
        CommandPolicy(("inspect",), confirm=False, confirm_prompt="Really?")

    # Unconditional plugin confirmation cannot be relaxed by host policy.
    kept = narrow_policy(
        "erase",
        CommandPolicy(("source-write",), confirm=True, confirm_prompt="Erase?"),
        CommandPolicy(("source-write",)),
    )
    assert kept.confirm is True and kept.confirm_prompt == "Erase?"

    # Conditional plugin + conditional host compose as logical OR (either triggers).
    composed = narrow_policy(
        "dial-set",
        CommandPolicy(("config-write",), confirm=lambda a: a.get("key") == "a"),
        CommandPolicy(("config-write",), confirm=lambda a: a.get("key") == "b"),
    )
    assert callable(composed.confirm)
    assert composed.needs_confirmation({"key": "a"}) is True
    assert composed.needs_confirmation({"key": "b"}) is True
    assert composed.needs_confirmation({"key": "c"}) is False

    # Host can tighten conditional plugin confirmation to unconditional True.
    tightened = narrow_policy(
        "dial-set",
        CommandPolicy(("config-write",), confirm=lambda a: a.get("key") == "a"),
        CommandPolicy(("config-write",), confirm=True, confirm_prompt="Always confirm"),
    )
    assert tightened.confirm is True and tightened.confirm_prompt == "Always confirm"


async def test_confirmations_off_refuses_initial_and_late_confirmed_commands(
    tmp_path: Path,
) -> None:
    host = CommandHost("strict", ExecutionContext(tmp_path, profile="trusted-local"))

    async def danger() -> Any:
        """Delete everything."""
        return success({"deleted": True})

    async def safe() -> Any:
        """Read status."""
        return success({"ok": True})

    host.register("danger", danger, CommandPolicy(("source-write",), confirm=True))
    with pytest.raises(ValueError, match="danger"):
        create_host_mcp_server(host, skills=None)

    # Late registration of a confirmation-gated command also fails closed when confirmations='off'.
    late_host = CommandHost("late", ExecutionContext(tmp_path, profile="trusted-local"))
    late_host.register("safe", safe, CommandPolicy(("inspect",)))
    server = create_host_mcp_server(late_host, skills=None)
    late_host.register(
        "late-danger",
        danger,
        CommandPolicy(("source-write",), confirm=lambda a: bool(a.get("force"))),
    )
    with pytest.raises(ValueError, match="late-danger"):
        await server.list_tools()


async def test_static_and_conditional_confirmations_enforce_direct_meta_batch_pipe_grouped_and_raw(
    tmp_path: Path,
) -> None:
    host = CommandHost("ops", ExecutionContext(tmp_path, profile="trusted-local"))
    ran: list[tuple[str, Any]] = []

    async def item_erase(id: str) -> Any:
        """Erase one item."""
        ran.append(("item-erase", id))
        return success({"erased": id})

    async def item_set(key: str, value: str) -> Any:
        """Set a key; protected keys require confirmation."""
        ran.append(("item-set", (key, value)))
        return success({"key": key, "value": value})

    host.register(
        "item-erase",
        item_erase,
        CommandPolicy(("source-write",), confirm=True, confirm_prompt="Erase this item?"),
    )
    host.register(
        "item-set",
        item_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Change owner.flag?",
        ),
    )

    # Definitions expose confirm metadata cleanly.
    defs = {d.name: d for d in host.definitions()}
    assert defs["item-erase"].confirm_prompt == "Erase this item?"
    assert defs["item-erase"].tool_meta is not None
    assert defs["item-erase"].tool_meta[BOTCORE_POLICY_META_KEY]["confirm"] is True
    assert defs["item-set"].confirm_prompt == "Change owner.flag?"
    assert defs["item-set"].tool_meta is not None
    assert defs["item-set"].tool_meta[BOTCORE_POLICY_META_KEY]["confirm"] == "conditional"
    assert (
        defs["item-set"].tool_meta[BOTCORE_POLICY_META_KEY]["confirmPrompt"] == "Change owner.flag?"
    )

    server = create_host_mcp_server(
        host,
        command_tools=True,
        raw_python=True,
        confirmations="enforce",
        instances="single",
        skills=None,
    )

    # Individual tools advertise the confirm property under confirmations="enforce".
    listed = {
        tool.name: tool.model_dump(by_alias=True, exclude_none=True)
        for tool in await server.list_tools()
    }
    assert "confirm" in listed["item-erase"]["inputSchema"]["properties"]
    assert "confirm" in listed["item-set"]["inputSchema"]["properties"]

    # Non-gated conditional call runs directly without confirmation.
    ok_plain = _reply(await server.call_tool("item-set", {"key": "other", "value": "1"}))
    assert ok_plain["success"] is True

    # Gated conditional direct tool call refuses without confirm: true, succeeds with it.
    refused_direct = _reply(await server.call_tool("item-set", {"key": "owner.flag", "value": "2"}))
    assert refused_direct["success"] is False
    assert refused_direct["error"]["code"] == "CONFIRMATION_REQUIRED"

    ok_direct = _reply(
        await server.call_tool("item-set", {"key": "owner.flag", "value": "2", "confirm": True})
    )
    assert ok_direct["success"] is True and ok_direct["data"] == {"key": "owner.flag", "value": "2"}

    # Mixed static + conditional afd-batch refuses unless both names are confirmed, then runs once.
    batch_cmds = [
        {"command": "item-erase", "input": {"id": "1"}},
        {"command": "item-set", "input": {"key": "owner.flag", "value": "3"}},
    ]
    refused_batch = _reply(await server.call_tool("afd-batch", {"commands": batch_cmds}))
    assert refused_batch["success"] is False
    assert refused_batch["error"]["code"] == "CONFIRMATION_REQUIRED"
    assert set(refused_batch["error"]["details"]["commands"]) == {"item-erase", "item-set"}

    ok_batch = _reply(
        await server.call_tool(
            "afd-batch",
            {"commands": batch_cmds, "confirm": ["item-erase", "item-set"]},
        )
    )
    assert ok_batch["success"] is True

    # Conditional afd-pipe refuses without confirmation and runs with confirm: ["item-set"].
    pipe_steps = [{"command": "item-set", "input": {"key": "owner.flag", "value": "4"}}]
    refused_pipe = _reply(await server.call_tool("afd-pipe", {"steps": pipe_steps}))
    assert refused_pipe["steps"][0]["error"]["code"] == "CONFIRMATION_REQUIRED"

    ok_pipe = _reply(
        await server.call_tool("afd-pipe", {"steps": pipe_steps, "confirm": ["item-set"]})
    )
    assert ok_pipe["steps"][0]["status"] == "success"

    # Trusted-local raw-Python cannot bypass confirmation.
    blocked_raw = _reply(
        await server.call_tool(
            "ops-run", {"code": "return await item_set(key='owner.flag', value='5')"}
        )
    )
    assert blocked_raw["success"] is False
    assert blocked_raw["error"]["code"] == "CONFIRMATION_REQUIRED"

    # Grouped strategy advertises confirm and enforces conditional confirmation.
    grouped_server = create_host_mcp_server(
        host,
        tool_strategy="grouped",
        confirmations="enforce",
        instances="single",
        skills=None,
    )
    grouped_tools = {
        tool.name: tool.model_dump(by_alias=True, exclude_none=True)
        for tool in await grouped_server.list_tools()
    }
    assert "confirm" in grouped_tools["item"]["inputSchema"]["properties"]
    refused_grouped = _reply(
        await grouped_server.call_tool(
            "item", {"action": "set", "params": {"key": "owner.flag", "value": "6"}}
        )
    )
    assert refused_grouped["error"]["code"] == "CONFIRMATION_REQUIRED"
    ok_grouped = _reply(
        await grouped_server.call_tool(
            "item",
            {"action": "set", "params": {"key": "owner.flag", "value": "6"}, "confirm": True},
        )
    )
    assert ok_grouped["success"] is True


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_conditional_confirmation_require_human_elicits_and_handles_decline(
    tmp_path: Path, mode: str
) -> None:
    host = CommandHost("human", ExecutionContext(tmp_path, profile="trusted-local"))
    writes: list[str] = []

    async def flag_set(key: str, value: str) -> Any:
        """Set a flag."""
        writes.append(f"{key}={value}")
        return success({"key": key, "value": value})

    host.register(
        "flag-set",
        flag_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Confirm changing owner.flag?",
        ),
    )

    server = create_host_mcp_server(
        host,
        confirmations="require-human",
        confirmation_key=b"test-confirmation-key-32-bytes!!",
        instances="single",
        skills=None,
    )

    # Without elicitation, even confirm: true is refused under require-human.
    async with Client(server, mode=mode) as plain_client:
        refused = _reply(
            await plain_client.call_tool(
                "afd-call",
                {
                    "command": "flag-set",
                    "input": {"key": "owner.flag", "value": "off"},
                    "confirm": True,
                },
            )
        )
        assert refused["success"] is False
        assert refused["error"]["code"] == "CONFIRMATION_REQUIRED"
        assert writes == []

    # Declining the elicitation returns CONFIRMATION_DECLINED and runs nothing.
    decline_prompts: list[str] = []
    async with Client(
        server, mode=mode, elicitation_callback=_answer("decline", decline_prompts)
    ) as client:
        declined = _reply(
            await client.call_tool(
                "afd-call",
                {"command": "flag-set", "input": {"key": "owner.flag", "value": "off"}},
            )
        )
        assert declined["success"] is False
        assert declined["error"]["code"] == "CONFIRMATION_DECLINED"
        assert declined["error"]["recovery"]["kind"] == "stop"
        assert decline_prompts == ["Confirm changing owner.flag?"]
        assert writes == []

    # Accepting the elicitation executes the command.
    accept_prompts: list[str] = []
    async with Client(
        server, mode=mode, elicitation_callback=_answer("accept", accept_prompts)
    ) as client:
        accepted = _reply(
            await client.call_tool(
                "afd-call",
                {"command": "flag-set", "input": {"key": "owner.flag", "value": "off"}},
            )
        )
        assert accepted["success"] is True
        assert accept_prompts == ["Confirm changing owner.flag?"]
        assert writes == ["owner.flag=off"]


async def test_pipe_conditional_resolves_input_and_fails_closed_on_dynamic_refs(
    tmp_path: Path,
) -> None:
    host = CommandHost("pipeops", ExecutionContext(tmp_path, profile="trusted-local"))
    ran: list[tuple[str, Any]] = []

    async def pick_key() -> Any:
        """Return the protected key."""
        ran.append(("pick-key", None))
        return success({"key": "owner.flag"})

    async def item_set(key: str, value: str) -> Any:
        """Set a key."""
        ran.append(("item-set", (key, value)))
        return success({"key": key, "value": value})

    host.register("pick-key", pick_key, CommandPolicy(("inspect",)))
    host.register(
        "item-set",
        item_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Change owner.flag?",
        ),
    )
    server = create_host_mcp_server(host, confirmations="enforce", instances="single", skills=None)

    # Static $input reference resolving to a safe key runs without confirmation.
    safe_pipe = _reply(
        await server.call_tool(
            "afd-pipe",
            {
                "input": {"key": "safe"},
                "steps": [{"command": "item-set", "input": {"key": "$input.key", "value": "1"}}],
            },
        )
    )
    assert safe_pipe["steps"][0]["status"] == "success"

    # Static $input reference resolving to a protected key refuses before running.
    ran.clear()
    gated_input_pipe = _reply(
        await server.call_tool(
            "afd-pipe",
            {
                "input": {"key": "owner.flag"},
                "steps": [{"command": "item-set", "input": {"key": "$input.key", "value": "2"}}],
            },
        )
    )
    assert gated_input_pipe["steps"][0]["error"]["code"] == "CONFIRMATION_REQUIRED"
    assert ran == []

    # Dynamic $prev reference fails closed up front before earlier steps run.
    dyn_steps = [
        {"command": "pick-key"},
        {"command": "item-set", "input": {"key": "$prev.key", "value": "3"}},
    ]
    refused_dyn = _reply(await server.call_tool("afd-pipe", {"steps": dyn_steps}))
    assert refused_dyn["steps"][0]["error"]["code"] == "CONFIRMATION_REQUIRED"
    assert ran == []

    ok_dyn = _reply(
        await server.call_tool("afd-pipe", {"steps": dyn_steps, "confirm": ["item-set"]})
    )
    assert ok_dyn["steps"][1]["status"] == "success"
    assert ran == [("pick-key", None), ("item-set", ("owner.flag", "3"))]


async def test_conditional_predicate_sees_validated_default_bound_arguments(
    tmp_path: Path,
) -> None:
    host = CommandHost("defaults", ExecutionContext(tmp_path, profile="trusted-local"))
    ran: list[tuple[str, int]] = []

    async def flag_set(key: str = "owner.flag", count: int = 1) -> Any:
        """Set a flag with defaults."""
        ran.append((key, count))
        return success({"key": key, "count": count})

    host.register(
        "flag-set",
        flag_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag" and args.get("count") == 2,
            confirm_prompt="Change default owner.flag twice?",
        ),
    )
    server = create_host_mcp_server(
        host,
        command_tools=True,
        raw_python=True,
        confirmations="enforce",
        instances="single",
        skills=None,
    )

    # Omitted default key + string-coerced count="2" triggers confirmation across MCP & raw Python.
    refused_meta = _reply(
        await server.call_tool("afd-call", {"command": "flag-set", "input": {"count": "2"}})
    )
    assert refused_meta["error"]["code"] == "CONFIRMATION_REQUIRED"

    refused_direct = _reply(await server.call_tool("flag-set", {"count": "2"}))
    assert refused_direct["error"]["code"] == "CONFIRMATION_REQUIRED"

    refused_raw = _reply(
        await server.call_tool("defaults-run", {"code": "return await flag_set(count='2')"})
    )
    assert refused_raw["error"]["code"] == "CONFIRMATION_REQUIRED"
    assert ran == []

    # Non-protected key runs without confirmation.
    ok_safe = _reply(await server.call_tool("flag-set", {"key": "safe", "count": "2"}))
    assert ok_safe["success"] is True and ran == [("safe", 2)]


async def test_grouped_strategy_precedence_checks_group_member_policy(tmp_path: Path) -> None:
    host = CommandHost("grp", ExecutionContext(tmp_path, profile="trusted-local"))
    ran: list[str] = []

    async def item() -> Any:
        """Unrelated top-level command sharing the group name."""
        ran.append("item")
        return success({"top": True})

    async def item_erase(key: str) -> Any:
        """Erase one item conditionally."""
        ran.append(f"item-erase:{key}")
        return success({"erased": key})

    host.register("item", item, CommandPolicy(("inspect",)))
    host.register(
        "item-erase",
        item_erase,
        CommandPolicy(
            ("source-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Erase owner.flag?",
        ),
    )
    server = create_host_mcp_server(
        host, tool_strategy="grouped", confirmations="enforce", instances="single", skills=None
    )

    refused = _reply(
        await server.call_tool("item", {"action": "erase", "params": {"key": "owner.flag"}})
    )
    assert refused["success"] is False
    assert refused["error"]["code"] == "CONFIRMATION_REQUIRED"
    assert ran == []

    confirmed = _reply(
        await server.call_tool(
            "item", {"action": "erase", "params": {"key": "owner.flag"}, "confirm": True}
        )
    )
    assert confirmed["success"] is True
    assert ran == ["item-erase:owner.flag"]


async def test_pipe_context_transition_checks_later_conditional_step_up_front(
    tmp_path: Path,
) -> None:
    from afd.server import ContextConfig

    host = CommandHost("ctxops", ExecutionContext(tmp_path, profile="trusted-local"))
    ran: list[str] = []

    async def admin_set(key: str) -> Any:
        """Admin-only conditional write."""
        ran.append(key)
        return success({"key": key})

    host.register(
        "admin-set",
        admin_set,
        CommandPolicy(
            ("config-write",),
            contexts=("admin",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Modify admin owner.flag?",
        ),
    )
    server = create_host_mcp_server(
        host,
        contexts=[
            ContextConfig(name="user", description="User context"),
            ContextConfig(name="admin", description="Admin context"),
        ],
        confirmations="enforce",
        instances="single",
        skills=None,
    )
    await server.call_tool("afd-context-enter", {"context": "user"})

    steps = [
        {"command": "afd-context-enter", "input": {"context": "admin"}},
        {"command": "admin-set", "input": {"key": "owner.flag"}},
    ]
    refused = _reply(await server.call_tool("afd-pipe", {"steps": steps}))
    assert refused["steps"][0]["error"]["code"] == "CONFIRMATION_REQUIRED"
    assert ran == []


async def test_direct_tool_declared_confirm_input_and_require_human_stripping(
    tmp_path: Path,
) -> None:
    host = CommandHost("confirmarg", ExecutionContext(tmp_path, profile="trusted-local"))
    seen: list[tuple[str, bool]] = []

    async def job_run(key: str, confirm: bool = False) -> Any:
        """Command that declares its own confirm parameter."""
        seen.append((key, confirm))
        return success({"key": key, "confirm": confirm})

    async def flag_set(key: str) -> Any:
        """Command with no confirm parameter."""
        return success({"key": key})

    host.register(
        "job-run",
        job_run,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Run protected job?",
        ),
    )
    host.register(
        "flag-set",
        flag_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Set protected flag?",
        ),
    )

    enforce_server = create_host_mcp_server(
        host, command_tools=True, confirmations="enforce", instances="single", skills=None
    )
    refused = _reply(
        await enforce_server.call_tool("job-run", {"key": "owner.flag", "confirm": False})
    )
    assert refused["error"]["code"] == "CONFIRMATION_REQUIRED"

    ok = _reply(await enforce_server.call_tool("job-run", {"key": "owner.flag", "confirm": True}))
    assert ok["success"] is True and ok["data"] == {"key": "owner.flag", "confirm": True}
    assert seen == [("owner.flag", True)]

    human_server = create_host_mcp_server(
        host,
        command_tools=True,
        confirmations="require-human",
        confirmation_key=b"direct-strip-confirm-key-32bytes",
        instances="single",
        skills=None,
    )
    prompts: list[str] = []
    async with Client(
        human_server, mode="auto", elicitation_callback=_answer("accept", prompts)
    ) as client:
        accepted = _reply(
            await client.call_tool("flag-set", {"key": "owner.flag", "confirm": True})
        )
        assert accepted["success"] is True
        assert prompts == ["Set protected flag?"]


async def test_caller_context_without_scope_view_falls_back_to_request_scope_view(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from afd.core.commands import CommandContext
    from afd.server.auth import McpAuthOptions
    from afd.server.auth_jwt import TokenRequest, TokenVerification, TokenVerified
    from afd.server.auth_rules import Credentials

    creds = Credentials(
        subject="s",
        client_id="c",
        scopes=("read",),
        issuer="https://auth.example.test",
        resource="https://example.test/mcp",
        expires_at=4_102_444_800,
        issued_at=1_700_000_000,
    )

    class _Verifier:
        async def verify(self, _request: TokenRequest) -> TokenVerification:
            return TokenVerified(creds)

    class _Resolver:
        def resolve(self, command: str, _input: Any, credentials: Credentials) -> Any:
            from afd.server.auth_scopes import ScopeMissing

            if command == "secret-set" and "write" not in credentials.scopes:
                return ScopeMissing(("write",))
            return "allowed"

        def visible(self, command: str, credentials: Credentials) -> bool:
            return command != "secret-set" or "write" in credentials.scopes

    host = CommandHost("scoped", ExecutionContext(tmp_path, profile="trusted-local"))

    async def secret_read() -> Any:
        """Read data."""
        return success({"ok": True})

    async def secret_set(key: str) -> Any:
        """Write protected secret."""
        return success({"key": key})

    host.register("secret-read", secret_read, CommandPolicy(("inspect",)))
    host.register(
        "secret-set",
        secret_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="TOP SECRET PROMPT",
        ),
    )

    server = create_host_mcp_server(
        host,
        confirmations="enforce",
        instances="single",
        skills=None,
        auth=McpAuthOptions(
            resource="https://example.test/mcp",
            authorization_servers=["https://auth.example.test"],
            verifier=_Verifier(),
            filter_tools_by_scope=True,
            resolver=_Resolver(),
        ),
    )
    view = server.afd_server._get_scope_authority().view(creds)
    monkeypatch.setattr(server.afd_server, "_current_scope_view", lambda: view)

    # Non-None caller_context without _scope_view must inherit the active request's ScopeView.
    result = await server.afd_server.route_tool_call(
        "afd-call",
        {"command": "secret-set", "input": {"key": "owner.flag"}},
        caller_context=CommandContext(trace_id="t1"),
    )
    assert result.success is False
    assert result.error is not None
    assert result.error.code == "COMMAND_NOT_FOUND"
    assert "TOP SECRET PROMPT" not in result.error.message


async def test_batch_limits_checked_before_conditional_confirmation(tmp_path: Path) -> None:
    host = CommandHost("limits", ExecutionContext(tmp_path, profile="trusted-local"))

    async def item_set(key: str) -> Any:
        """Set a key."""
        return success({"key": key})

    host.register(
        "item-set",
        item_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Change owner.flag?",
        ),
    )
    server = create_host_mcp_server(
        host,
        confirmations="enforce",
        instances="single",
        skills=None,
        max_batch_size=1,
    )
    result = _reply(
        await server.call_tool(
            "afd-batch",
            {
                "commands": [
                    {"command": "item-set", "input": {"key": "owner.flag"}},
                    {"command": "item-set", "input": {"key": "safe"}},
                ]
            },
        )
    )
    assert result["success"] is False
    assert result["error"]["code"] == "INVALID_BATCH_REQUEST"


async def test_alternate_command_spelling_returns_not_found_without_prompting(
    tmp_path: Path,
) -> None:
    host = CommandHost("exact", ExecutionContext(tmp_path, profile="trusted-local"))

    async def dial_set(key: str) -> Any:
        """Set a dial."""
        return success({"key": key})

    host.register(
        "dial-set",
        dial_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Change owner.flag?",
        ),
    )
    server = create_host_mcp_server(host, confirmations="enforce", instances="single", skills=None)

    # Alternate spelling dial_set must fail with COMMAND_NOT_FOUND, never prompt.
    result = _reply(
        await server.call_tool("afd-call", {"command": "dial_set", "input": {"key": "owner.flag"}})
    )
    assert result["success"] is False
    assert result["error"]["code"] == "COMMAND_NOT_FOUND"


async def test_narrow_policy_preserves_per_rule_prompts_and_require_human(
    tmp_path: Path,
) -> None:
    import botcore

    composed = narrow_policy(
        "dial-set",
        CommandPolicy(
            ("config-write",),
            confirm=lambda a: a.get("key") == "a",
            confirm_prompt="Plugin prompt for a?",
        ),
        CommandPolicy(
            ("config-write",),
            confirm=lambda a: a.get("key") == "b",
            confirm_prompt="Host prompt for b?",
        ),
    )
    host = CommandHost("narrow", ExecutionContext(tmp_path, profile="trusted-local"))

    async def dial_set(key: str) -> Any:
        """Set a dial."""
        return success({"key": key, "human": botcore.is_human_confirmed()})

    host.register("dial-set", dial_set, composed)
    server = create_host_mcp_server(host, confirmations="enforce", instances="single", skills=None)

    refused_a = _reply(
        await server.call_tool("afd-call", {"command": "dial-set", "input": {"key": "a"}})
    )
    assert refused_a["error"]["code"] == "CONFIRMATION_REQUIRED"
    assert "Plugin prompt for a?" in refused_a["error"]["message"]

    refused_b = _reply(
        await server.call_tool("afd-call", {"command": "dial-set", "input": {"key": "b"}})
    )
    assert refused_b["error"]["code"] == "CONFIRMATION_REQUIRED"
    assert "Host prompt for b?" in refused_b["error"]["message"]

    # require_human is monotonic under narrow_policy and refuses confirmations="enforce".
    human_only = narrow_policy(
        "dial-set",
        CommandPolicy(("config-write",), confirm=True, require_human=True),
        CommandPolicy(("config-write",)),
    )
    assert human_only.require_human is True
    human_host = CommandHost("humanonly", ExecutionContext(tmp_path, profile="trusted-local"))
    human_host.register("dial-set", dial_set, human_only)
    with pytest.raises(ValueError, match="dial-set"):
        create_host_mcp_server(human_host, confirmations="enforce", skills=None)

    # is_human_confirmed() is True inside an elicited MCP dispatch and False outside it.
    assert botcore.is_human_confirmed() is False
    human_server = create_host_mcp_server(
        human_host,
        confirmations="require-human",
        confirmation_key=b"human-only-confirm-key-32bytes!!",
        instances="single",
        skills=None,
    )
    prompts: list[str] = []
    async with Client(
        human_server, mode="auto", elicitation_callback=_answer("accept", prompts)
    ) as client:
        accepted = _reply(
            await client.call_tool("afd-call", {"command": "dial-set", "input": {"key": "x"}})
        )
        assert accepted["success"] is True and accepted["data"]["human"] is True
    assert botcore.is_human_confirmed() is False


async def test_grouped_tool_hides_confirm_when_only_conditional_member_is_hidden(
    tmp_path: Path,
) -> None:
    from afd.server import ContextConfig

    host = CommandHost("hidden", ExecutionContext(tmp_path, profile="trusted-local"))

    async def item_read() -> Any:
        """Read item."""
        return success({"ok": True})

    async def item_set(key: str) -> Any:
        """Admin-only conditional write."""
        return success({"key": key})

    host.register("item-read", item_read, CommandPolicy(("inspect",)))
    host.register(
        "item-set",
        item_set,
        CommandPolicy(
            ("config-write",),
            contexts=("admin",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Admin set?",
        ),
    )

    server = create_host_mcp_server(
        host,
        tool_strategy="grouped",
        contexts=[
            ContextConfig(name="user", description="User"),
            ContextConfig(name="admin", description="Admin"),
        ],
        confirmations="enforce",
        instances="single",
        skills=None,
    )
    await server.call_tool("afd-context-enter", {"context": "user"})
    before_tools = {
        tool.name: tool.model_dump(by_alias=True, exclude_none=True)
        for tool in await server.list_tools()
    }
    assert "confirm" not in before_tools["item"]["inputSchema"]["properties"]

    await server.call_tool("afd-context-enter", {"context": "admin"})
    after_tools = {
        tool.name: tool.model_dump(by_alias=True, exclude_none=True)
        for tool in await server.list_tools()
    }
    assert "confirm" in after_tools["item"]["inputSchema"]["properties"]


async def test_sdk_tool_schemas_match_list_tools_for_conditional_confirm_and_late_registration(
    tmp_path: Path,
) -> None:
    host = CommandHost("schemas", ExecutionContext(tmp_path, profile="trusted-local"))

    async def item_set(key: str) -> Any:
        """Set a key."""
        return success({"key": key})

    host.register(
        "item-set",
        item_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Change owner.flag?",
        ),
    )
    server = create_host_mcp_server(
        host, command_tools=True, confirmations="enforce", instances="single", skills=None
    )
    await server.list_tools()
    assert "confirm" in server._tool_input_schema("item-set")["properties"]

    host.register(
        "late-set",
        item_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Late change?",
        ),
    )
    await server.list_tools()
    assert "confirm" in server._tool_input_schema("late-set")["properties"]


def test_command_policy_describe_includes_confirm_prompt() -> None:
    policy = CommandPolicy(("config-write",), confirm=True, confirm_prompt="Erase?")
    described = policy.describe()
    assert described["confirm"] is True
    assert described["confirm_prompt"] == "Erase?"
    assert described["require_human"] is False


async def test_mixed_batch_require_human_meta_confirm_and_predicate_exception(
    tmp_path: Path,
) -> None:
    host = CommandHost("mixed", ExecutionContext(tmp_path, profile="trusted-local"))
    ran: list[str] = []

    async def item_erase(id: str) -> Any:
        """Static confirmed erase."""
        ran.append(f"erase:{id}")
        return success({"erased": id})

    async def item_set(key: str) -> Any:
        """Conditional confirmed set."""
        ran.append(f"set:{key}")
        return success({"key": key})

    def broken_predicate(args: dict[str, Any]) -> bool:
        if args.get("key") == "boom":
            raise RuntimeError("predicate failure")
        return False

    async def flaky_set(key: str) -> Any:
        """Command with a failing confirmation predicate."""
        ran.append(f"flaky:{key}")
        return success({"key": key})

    host.register(
        "item-erase",
        item_erase,
        CommandPolicy(("source-write",), confirm=True, confirm_prompt="Erase item?"),
    )
    host.register(
        "item-set",
        item_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Set owner.flag?",
        ),
    )
    host.register(
        "flaky-set",
        flaky_set,
        CommandPolicy(("config-write",), confirm=broken_predicate, confirm_prompt="Flaky?"),
    )

    enforce_server = create_host_mcp_server(
        host, raw_python=True, confirmations="enforce", instances="single", skills=None
    )

    # Partial confirm: [one] in a mixed static+conditional batch is still refused.
    batch_cmds = [
        {"command": "item-erase", "input": {"id": "1"}},
        {"command": "item-set", "input": {"key": "owner.flag"}},
    ]
    partial = _reply(
        await enforce_server.call_tool(
            "afd-batch", {"commands": batch_cmds, "confirm": ["item-erase"]}
        )
    )
    assert partial["error"]["code"] == "CONFIRMATION_REQUIRED"
    assert ran == []

    # _meta["dev.afd/confirm"]: true succeeds under enforce.
    async with Client(enforce_server, mode="auto") as client:
        ok_meta = _reply(
            await client.call_tool(
                "afd-call",
                {"command": "item-set", "input": {"key": "owner.flag"}},
                meta={"dev.afd/confirm": True},
            )
        )
        assert ok_meta["success"] is True

    # Predicate exception fails closed on both MCP and raw Python.
    boom_mcp = _reply(
        await enforce_server.call_tool(
            "afd-call", {"command": "flaky-set", "input": {"key": "boom"}}
        )
    )
    assert boom_mcp["error"]["code"] == "CONFIRMATION_REQUIRED"

    boom_raw = _reply(
        await enforce_server.call_tool("mixed-run", {"code": "return await flaky_set(key='boom')"})
    )
    assert boom_raw["error"]["code"] == "CONFIRMATION_REQUIRED"

    # Mixed static + conditional batch under require-human elicits once and ignores _meta confirm.
    ran.clear()
    human_server = create_host_mcp_server(
        host,
        confirmations="require-human",
        confirmation_key=b"mixed-human-confirm-key-32bytes!",
        instances="single",
        skills=None,
    )
    async with Client(human_server, mode="auto") as plain_client:
        meta_refused = _reply(
            await plain_client.call_tool(
                "afd-call",
                {"command": "item-set", "input": {"key": "owner.flag"}},
                meta={"dev.afd/confirm": True},
            )
        )
        assert meta_refused["error"]["code"] == "CONFIRMATION_REQUIRED"
        assert ran == []

    prompts: list[str] = []
    async with Client(
        human_server, mode="auto", elicitation_callback=_answer("accept", prompts)
    ) as client:
        ok_mixed = _reply(await client.call_tool("afd-batch", {"commands": batch_cmds}))
        assert ok_mixed["success"] is True
        assert len(prompts) == 1
        assert "Erase item?" in prompts[0] and "Set owner.flag?" in prompts[0]
        assert ran == ["erase:1", "set:owner.flag"]


async def test_host_get_router_reinstalls_gate_after_registry_invalidation(
    tmp_path: Path,
) -> None:
    from afd.core.commands import CommandDefinition

    host = CommandHost("inval", ExecutionContext(tmp_path, profile="trusted-local"))

    async def item_set(key: str) -> Any:
        """Conditionally gated write."""
        return success({"key": key})

    host.register(
        "item-set",
        item_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Change owner.flag?",
        ),
    )
    server = create_host_mcp_server(host, confirmations="enforce", instances="single", skills=None)

    # Warm the router, then register directly on afd_server.registry to trigger invalidation
    # inside _check_before_request().
    assert (
        _reply(await server.call_tool("afd-call", {"command": "item-set", "input": {"key": "ok"}}))[
            "success"
        ]
        is True
    )
    server.afd_server.registry.register(
        CommandDefinition(
            name="extra-ping",
            description="Extra direct command",
            handler=lambda _inp, _ctx=None: success({"pong": True}),
        )
    )
    # After router rebuild, conditional gate must still allow non-gated keys without prompting.
    after = _reply(
        await server.call_tool("afd-call", {"command": "item-set", "input": {"key": "ok"}})
    )
    assert after["success"] is True


async def test_human_confirmed_is_scoped_to_gated_step_in_batch(tmp_path: Path) -> None:
    import botcore

    host = CommandHost("stephuman", ExecutionContext(tmp_path, profile="trusted-local"))
    observed: list[tuple[str, bool]] = []

    async def flag_set(key: str) -> Any:
        """Record whether this specific invocation was human-confirmed."""
        observed.append((key, botcore.is_human_confirmed()))
        return success({"key": key})

    host.register(
        "flag-set",
        flag_set,
        CommandPolicy(
            ("config-write",),
            confirm=lambda args: args.get("key") == "owner.flag",
            confirm_prompt="Confirm owner.flag?",
        ),
    )
    server = create_host_mcp_server(
        host,
        confirmations="require-human",
        confirmation_key=b"batch-human-scope-key-32bytes!!!",
        instances="single",
        skills=None,
    )
    prompts: list[str] = []
    async with Client(
        server, mode="auto", elicitation_callback=_answer("accept", prompts)
    ) as client:
        res = _reply(
            await client.call_tool(
                "afd-batch",
                {
                    "commands": [
                        {"command": "flag-set", "input": {"key": "owner.flag"}},
                        {"command": "flag-set", "input": {"key": "safe"}},
                    ]
                },
            )
        )
        assert res["success"] is True
    assert observed == [("owner.flag", True), ("safe", False)]


def test_triggered_prompt_does_not_leak_unfired_host_prompt() -> None:
    composed = narrow_policy(
        "dial-set",
        CommandPolicy(("config-write",), confirm=lambda a: a.get("key") == "a"),
        CommandPolicy(
            ("config-write",),
            confirm=lambda a: a.get("key") == "b",
            confirm_prompt="Host prompt for b?",
        ),
    )
    assert composed.triggered_prompt("dial-set", {"key": "a"}) == "Confirm running dial-set"
    assert composed.triggered_prompt("dial-set", {"key": "b"}) == "Host prompt for b?"


def test_confirmations_off_ignores_non_mcp_exposed_commands(tmp_path: Path) -> None:
    from afd import ExposeOptions

    host = CommandHost("clionly", ExecutionContext(tmp_path, profile="trusted-local"))

    async def local_erase() -> Any:
        """CLI-only confirmed command."""
        return success({"ok": True})

    host.register(
        "local-erase",
        local_erase,
        CommandPolicy(("source-write",), confirm=True, expose=ExposeOptions(mcp=False, cli=True)),
    )
    server = create_host_mcp_server(host, confirmations="off", instances="single", skills=None)
    assert server is not None
