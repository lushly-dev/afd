"""Tests for Python single-command observer hooks (`on_command` / `on_error`, #2788)."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from pydantic import BaseModel, field_validator

from afd import CommandResult, create_command_registry, success
from afd.core.command_execution import CommandRegistryOptions
from afd.core.commands import CommandContext, CommandDefinition
from afd.direct import SimpleRegistry, create_direct_registry
from afd.server import ContextField, create_server


class _EchoInput(BaseModel):
    text: str
    count: int = 1


class _ExplodingInput(BaseModel):
    text: str

    @field_validator("text")
    @classmethod
    def _boom(cls, value: str) -> str:
        raise RuntimeError("schema callback boom")


class _ExplodingContextField(BaseModel):
    tenant: str

    @field_validator("tenant")
    @classmethod
    def _boom(cls, value: str) -> str:
        raise RuntimeError("context field boom")


@pytest.mark.asyncio
async def test_server_on_command_sees_raw_input_and_timeout():
    seen_commands: list[tuple[str, Any, CommandResult[Any]]] = []
    seen_errors: list[Exception] = []

    server = create_server(
        "hooks-test",
        on_command=lambda name, raw, res: seen_commands.append((name, raw, res)),
        on_error=lambda exc: seen_errors.append(exc),
    )

    @server.command(name="item-echo", description="Echo", input_schema=_EchoInput)
    async def echo(inp: _EchoInput) -> CommandResult[Any]:
        return success({"text": inp.text, "count": inp.count})

    @server.command(name="item-slow", description="Slow")
    async def slow(inp: Any) -> CommandResult[Any]:
        await asyncio.sleep(5)
        return success("done")

    raw_input = {"text": "hi", "extra": "dropped"}
    res = await server.execute("item-echo", raw_input)
    assert res.success is True
    assert len(seen_commands) == 1
    assert seen_commands[0][0] == "item-echo"
    assert seen_commands[0][1] == raw_input
    assert seen_commands[0][2] == res
    assert seen_errors == []

    timeout_res = await server.execute("item-slow", {}, CommandContext(timeout=20))
    assert timeout_res.success is False
    assert timeout_res.error is not None
    assert timeout_res.error.code == "TIMEOUT"
    assert len(seen_commands) == 2
    assert seen_commands[1][0] == "item-slow"
    assert seen_commands[1][2].error is not None
    assert seen_commands[1][2].error.code == "TIMEOUT"
    assert seen_errors == []


@pytest.mark.asyncio
async def test_server_on_error_swallows_its_own_exceptions_and_reports_schema_throws():
    seen_errors: list[str] = []

    def bad_on_error(exc: Exception) -> None:
        seen_errors.append(str(exc))
        raise ValueError("on_error blew up too")

    server = create_server(
        "hooks-errors",
        context_fields=[
            ContextField(
                name="tenant",
                meta="dev.example/tenant",
                schema=_ExplodingContextField,
            )
        ],
        on_command=lambda name, raw, res: (_ for _ in ()).throw(RuntimeError("on_command boom")),
        on_error=bad_on_error,
    )

    @server.command(name="item-ok", description="Ok")
    async def ok(inp: Any) -> CommandResult[Any]:
        return success({"ok": True})

    @server.command(
        name="item-explode-schema", description="Bad schema", input_schema=_ExplodingInput
    )
    async def bad_schema(inp: _ExplodingInput) -> CommandResult[Any]:
        return success(inp.text)

    res = await server.execute("item-ok", {})
    assert res.success is True
    assert res.data == {"ok": True}
    assert seen_errors == ["on_command boom"]

    schema_res = await server.execute("item-explode-schema", {"text": "x"})
    assert schema_res.success is False
    assert schema_res.error is not None
    assert schema_res.error.code == "VALIDATION_ERROR"
    assert seen_errors == ["on_command boom", "schema callback boom"]

    ctx_res = await server.execute(
        "item-ok",
        {},
        CommandContext(extra={"tenant": {"tenant": "acme"}}),
    )
    assert ctx_res.success is False
    assert ctx_res.error is not None
    assert ctx_res.error.code == "VALIDATION_ERROR"
    assert seen_errors == ["on_command boom", "schema callback boom", "context field boom"]


@pytest.mark.asyncio
async def test_async_observer_hooks_and_all_registry_factories():
    events: list[str] = []

    async def on_command(name: str, raw: Any, result: CommandResult[Any]) -> None:
        await asyncio.sleep(0)
        events.append(f"cmd:{name}:{result.success}")

    async def on_error(exc: Exception) -> None:
        await asyncio.sleep(0)
        events.append(f"err:{exc}")

    # 1. create_command_registry with CommandRegistryOptions
    reg = create_command_registry(CommandRegistryOptions(on_command=on_command, on_error=on_error))

    async def ok_handler(inp: Any, ctx: Any) -> CommandResult[Any]:
        return success({"echo": inp})

    async def bad_handler(inp: Any, ctx: Any) -> CommandResult[Any]:
        raise RuntimeError("reg boom")

    reg.register(CommandDefinition(name="item-ok", description="Ok", handler=ok_handler))
    reg.register(CommandDefinition(name="item-bad", description="Bad", handler=bad_handler))

    assert (await reg.execute("item-ok", {"a": 1})).success is True
    assert (await reg.execute("item-bad", {})).success is False
    assert events == ["cmd:item-ok:True", "err:reg boom"]

    # 2. SimpleRegistry
    events.clear()
    simple = SimpleRegistry(on_command=on_command, on_error=on_error)

    @simple.command("simple-ok", "Ok")
    async def simple_ok() -> CommandResult[Any]:
        return success("ok")

    @simple.command("simple-bad", "Bad")
    async def simple_bad() -> CommandResult[Any]:
        raise RuntimeError("simple boom")

    assert (await simple.execute("simple-ok", {})).success is True
    assert (await simple.execute("simple-bad", {})).success is False
    assert events == ["cmd:simple-ok:True", "err:simple boom"]

    # 3. create_direct_registry
    events.clear()
    direct = create_direct_registry(
        [CommandDefinition(name="direct-ok", description="Ok", handler=ok_handler)],
        on_command=on_command,
        on_error=on_error,
    )
    assert (await direct.execute("direct-ok", {"x": 2})).success is True
    assert events == ["cmd:direct-ok:True"]


def test_non_callable_hooks_raise_type_error():
    with pytest.raises(TypeError, match="on_command"):
        create_command_registry(on_command="nope")  # type: ignore[arg-type]
    with pytest.raises(TypeError, match="on_error"):
        create_command_registry(on_error=123)  # type: ignore[arg-type]
    with pytest.raises(TypeError, match="on_command"):
        SimpleRegistry(on_command="nope")  # type: ignore[arg-type]
    with pytest.raises(TypeError, match="on_error"):
        SimpleRegistry(on_error=123)  # type: ignore[arg-type]
    with pytest.raises(TypeError, match="on_command"):
        create_server("bad", on_command="nope")  # type: ignore[arg-type]
    with pytest.raises(TypeError, match="on_error"):
        create_server("bad", on_error=123)  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_on_command_cannot_mutate_caller_input_or_result():
    def mutating_observer(_name: str, inp: Any, result: CommandResult[Any]) -> None:
        if isinstance(inp, dict) and isinstance(inp.get("nested"), dict):
            inp["nested"]["tag"] = "mutated"
        if isinstance(result.data, dict) and isinstance(result.data.get("nested"), dict):
            result.data["nested"]["value"] = "mutated"

    server = create_server("iso-hooks", on_command=mutating_observer)

    @server.command("item-echo", description="Echo nested payload")
    async def item_echo(input: dict[str, Any]) -> CommandResult[Any]:
        return success({"nested": {"value": input["nested"]["tag"]}})

    caller_input = {"nested": {"tag": "original"}}
    res = await server.execute("item-echo", caller_input)
    assert res.success is True
    assert caller_input == {"nested": {"tag": "original"}}
    assert res.data == {"nested": {"value": "original"}}


@pytest.mark.asyncio
async def test_async_observer_cancelled_error_isolated_without_masking_caller_cancel():
    async def cancelling_observer(_name: str, _inp: Any, _res: CommandResult[Any]) -> None:
        raise asyncio.CancelledError()

    server = create_server("cancel-hooks", on_command=cancelling_observer)

    @server.command("item-ok", description="Ok")
    async def item_ok(_input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    res = await server.execute("item-ok", {})
    assert res.success is True
    assert res.data == {"ok": True}

    # Genuine caller cancellation while awaiting a slow observer still propagates.
    started = asyncio.Event()

    async def slow_observer(_name: str, _inp: Any, _res: CommandResult[Any]) -> None:
        started.set()
        await asyncio.sleep(10)

    server2 = create_server("cancel-outer", on_command=slow_observer)

    @server2.command("item-ok", description="Ok")
    async def item_ok2(_input: Any) -> CommandResult[Any]:
        return success({"ok": True})

    task = asyncio.create_task(server2.execute("item-ok", {}))
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task


@pytest.mark.asyncio
async def test_direct_client_options_on_command_and_on_error():
    from afd.direct import DirectClient, DirectClientOptions, create_direct_client

    seen_commands: list[tuple[str, bool]] = []
    seen_errors: list[str] = []

    async def ok_handler(inp: Any, _ctx: Any) -> CommandResult[Any]:
        return success({"v": inp.get("v")})

    registry = create_direct_registry(
        [CommandDefinition(name="item-get", description="Get", handler=ok_handler)]
    )

    def on_command(name: str, _inp: Any, result: CommandResult[Any]) -> None:
        seen_commands.append((name, result.success))

    def on_error(exc: Exception) -> None:
        seen_errors.append(str(exc))

    client = DirectClient(
        registry,
        DirectClientOptions(on_command=on_command, on_error=on_error),
    )
    res = await client.call("item-get", {"v": 7})
    assert res.success is True
    assert res.data == {"v": 7}
    assert seen_commands == [("item-get", True)]
    assert seen_errors == []

    # Throwing client middleware reaches DirectClientOptions.on_error, not on_command.
    async def broken_mw(_name: str, _args: Any, _ctx: Any, _next: Any) -> CommandResult[Any]:
        raise RuntimeError("client mw boom")

    client2 = create_direct_client(
        registry,
        middleware=[broken_mw],
        on_command=on_command,
        on_error=on_error,
    )
    res2 = await client2.call("item-get", {"v": 8})
    assert res2.success is False
    assert res2.error is not None
    assert res2.error.code == "COMMAND_EXECUTION_ERROR"
    assert seen_errors == ["client mw boom"]
    assert seen_commands == [("item-get", True)]

    with pytest.raises(TypeError, match="on_command"):
        DirectClient(registry, DirectClientOptions(on_command="nope"))  # type: ignore[arg-type]
    with pytest.raises(TypeError, match="on_error"):
        DirectClient(registry, DirectClientOptions(on_error=123))  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_direct_client_observer_mutual_exclusion_with_timeout_and_approval_retry():
    from afd.core.actor import Actor
    from afd.direct import DirectCallContext, create_direct_client
    from afd.server.approval import create_approval_middleware

    async def ok_handler(inp: Any, _ctx: Any) -> CommandResult[Any]:
        return success({"v": inp.get("v")})

    # 1. Slow async on_error runs outside the command deadline and never trips TIMEOUT
    #    or fires on_command alongside on_error.
    seen_commands: list[tuple[str, bool]] = []
    seen_errors: list[str] = []

    async def throwing_mw(_name: str, _args: Any, _ctx: Any, _next: Any) -> CommandResult[Any]:
        raise RuntimeError("mw failed fast")

    # The deadline leaves the fast-failing middleware a wide margin under CPU load (#3378),
    # and on_error outlasts it, so a TIMEOUT here would mean on_error ran inside the deadline.
    deadline_ms = 250

    async def slow_on_error(exc: Exception) -> None:
        await asyncio.sleep(deadline_ms / 1000 + 0.1)
        seen_errors.append(str(exc))

    registry = create_direct_registry(
        [CommandDefinition(name="item-get", description="Get", handler=ok_handler)]
    )
    client = create_direct_client(
        registry,
        middleware=[throwing_mw],
        on_command=lambda name, _inp, res: seen_commands.append((name, res.success)),
        on_error=slow_on_error,
    )
    res = await client.call("item-get", {"v": 1}, DirectCallContext(timeout=deadline_ms))
    assert res.success is False
    assert res.error is not None
    assert res.error.code == "COMMAND_EXECUTION_ERROR"
    assert seen_errors == ["mw failed fast"]
    assert seen_commands == []

    # 2. If the deadline expires before the middleware completes, only on_command sees TIMEOUT.
    seen_commands.clear()
    seen_errors.clear()

    async def slow_throwing_mw(_name: str, _args: Any, _ctx: Any, _next: Any) -> CommandResult[Any]:
        await asyncio.sleep(0.08)
        raise RuntimeError("too late")

    client_timeout = create_direct_client(
        registry,
        middleware=[slow_throwing_mw],
        on_command=lambda name, _inp, res: seen_commands.append(
            (name, res.error.code if res.error else "ok")
        ),
        on_error=lambda exc: seen_errors.append(str(exc)),
    )
    res_timeout = await client_timeout.call("item-get", {"v": 2}, DirectCallContext(timeout=15))
    assert res_timeout.success is False
    assert res_timeout.error is not None
    assert res_timeout.error.code == "TIMEOUT"
    assert seen_errors == []
    assert seen_commands == [("item-get", "TIMEOUT")]

    # 3. Approval retry: attempt 2 succeeding fires on_command once; attempt 2 throwing
    #    fires on_error once and never on_command.
    delete_cmd = CommandDefinition(
        name="item-delete",
        description="Delete",
        approval="required",
        handler=ok_handler,
    )
    gated_registry = create_direct_registry(
        [delete_cmd],
        middleware=[
            create_approval_middleware(
                secret="test-observer-approval-secret-0123456789abcdef",
                commands=[delete_cmd],
            )
        ],
    )

    seen_commands.clear()
    seen_errors.clear()
    approval_requests: list[str] = []

    def approve_once(req: Any) -> bool:
        approval_requests.append(req.command)
        return True

    client_retry_ok = create_direct_client(
        gated_registry,
        on_approval_needed=approve_once,
        on_command=lambda name, _inp, res: seen_commands.append((name, res.success)),
        on_error=lambda exc: seen_errors.append(str(exc)),
    )
    res_ok = await client_retry_ok.call(
        "item-delete", {"v": 3}, DirectCallContext(actor=Actor(kind="agent"))
    )
    assert res_ok.success is True
    assert approval_requests == ["item-delete"]
    assert seen_commands == [("item-delete", True)]
    assert seen_errors == []

    seen_commands.clear()
    seen_errors.clear()
    approval_requests.clear()
    attempts = 0

    async def fail_on_second_mw(
        _name: str, _args: Any, _ctx: Any, next_fn: Any
    ) -> CommandResult[Any]:
        nonlocal attempts
        attempts += 1
        if attempts == 2:
            raise RuntimeError("retry mw boom")
        return await next_fn()

    client_retry_throw = create_direct_client(
        gated_registry,
        middleware=[fail_on_second_mw],
        on_approval_needed=approve_once,
        on_command=lambda name, _inp, res: seen_commands.append((name, res.success)),
        on_error=lambda exc: seen_errors.append(str(exc)),
    )
    res_throw = await client_retry_throw.call(
        "item-delete", {"v": 4}, DirectCallContext(actor=Actor(kind="agent"))
    )
    assert approval_requests == ["item-delete"]
    assert attempts == 2
    assert res_throw.success is False
    assert res_throw.error is not None
    assert res_throw.error.code == "COMMAND_EXECUTION_ERROR"
    assert seen_errors == ["retry mw boom"]
    assert seen_commands == []
