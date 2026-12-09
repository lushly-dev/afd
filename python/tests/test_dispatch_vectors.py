"""Single-command dispatch-order vectors (spec/dispatch.md, spec/vectors/dispatch.json).

Drives ``create_server`` through every registry and MCP case in ``spec/vectors/dispatch.json``
and validates every returned ``CommandResult`` against ``spec/schema/result.json``.

The ``registry`` surface has no tool surface, so it serves no meta-tool: it runs through the
server's command path (``_execute_command``), the path ``server.execute`` takes for a command,
with the same middleware, approval and context-field checks, but without the meta-tool routing
that makes ``afd-discover`` callable from ``server.execute`` itself.
"""

from __future__ import annotations

import json
from typing import Annotated, Any

import jsonschema
import pytest
import referencing
from pydantic import StringConstraints
from referencing.jsonschema import DRAFT202012

from afd import Actor, ExposeOptions, success
from afd.core.commands import CommandContext
from afd.core.wire import to_wire
from afd.server import (
    ContextConfig,
    ContextField,
    create_approval_middleware,
    create_server,
)
from tests.vector_support import SPEC, assert_result, cases, load, load_for, python_gap

VECTORS = load("dispatch.json")
# The file as an implementation of the core alone runs it (#2904, #4414).
CORE_VECTORS = load_for("dispatch.json")
# The cases the core leaves out: the contexts, approvals and confirmations profiles' (registry.json).
PROFILE_CASES = {
    "out-of-context",
    "out-of-context-before-validation",
    "approval-required",
    "mcp-confirmation-required",
    "mcp-confirmation-acknowledged",
}
GAPS = python_gap(VECTORS) or {}


def _result_validator():
    schema_dir = SPEC / "schema"
    registry = referencing.Registry()
    result_schema = None
    for name in ("error.json", "result.json"):
        schema = json.loads((schema_dir / name).read_text(encoding="utf-8"))
        if name == "result.json":
            result_schema = schema
        registry = registry.with_resource(
            schema["$id"],
            referencing.Resource.from_contents(schema, default_specification=DRAFT202012),
        )
    return jsonschema.Draft202012Validator(result_schema, registry=registry)


def _pydantic_schema_for(schema: dict[str, Any]) -> Any:
    if schema.get("type") == "string":
        min_length = schema.get("minLength")
        if min_length is not None:
            return Annotated[str, StringConstraints(min_length=min_length)]
        return str
    return Any


def _build_server(
    case: dict[str, Any],
    hooks: list[str],
    on_command_calls: list[tuple[str, Any, Any]],
    on_error_calls: list[Exception],
    vectors: dict[str, Any] = VECTORS,
    *,
    core_alone: bool = False,
):
    middleware = []
    if case.get("middleware") == "throw":

        async def throwing_mw(name: str, input: Any, context: Any, next_fn: Any):
            hooks.append("mw1:before")
            raise RuntimeError("sensitive middleware crash at /srv/secret")

        middleware = [throwing_mw]
    else:

        async def mw1(name: str, input: Any, context: Any, next_fn: Any):
            hooks.append("mw1:before")
            res = await next_fn()
            hooks.append("mw1:after")
            return res

        async def mw2(name: str, input: Any, context: Any, next_fn: Any):
            hooks.append("mw2:before")
            res = await next_fn()
            hooks.append("mw2:after")
            return res

        if case.get("withApprovalMiddleware"):
            approval = create_approval_middleware(secret="dispatch-vector-test-secret-key-32b")
            middleware = [mw1, approval, mw2]
        else:
            middleware = [mw1, mw2]

    context_fields = (
        [
            ContextField(
                name=field["name"],
                meta=field["meta"],
                schema=_pydantic_schema_for(field["schema"]),
                required=field.get("required", False),
            )
            for field in vectors["setup"]["contextFields"]
        ]
        if case.get("withContextFields")
        else None
    )

    def on_command(name: str, raw_input: Any, result: Any) -> None:
        on_command_calls.append((name, raw_input, result))
        if case.get("onCommandThrows"):
            raise RuntimeError("onCommand observer boom")

    def on_error(exc: Exception) -> None:
        on_error_calls.append(exc)

    server = create_server(
        "dispatch-vectors",
        contexts=[ContextConfig(name=name) for name in vectors["setup"].get("contexts", [])],
        context_fields=context_fields,
        middleware=middleware,
        # Enforcing confirmPrompt is the confirmations profile's.
        confirmations="enforce" if case["surface"] == "mcp" and not core_alone else "off",
        dev_mode=case.get("devMode", False),
        on_command=on_command,
        on_error=on_error,
    )

    for cmd in vectors["setup"]["commands"]:
        behavior = cmd["behavior"]

        def make_handler(cmd_behavior: str):
            async def handler(input: Any, context: Any = None):
                hooks.append("handler")
                if cmd_behavior == "throw":
                    raise RuntimeError("sensitive handler crash at /srv/secret")
                return success(input)

            return handler

        expose = ExposeOptions(**cmd["expose"])
        server.command(
            name=cmd["name"],
            description=cmd["description"],
            version=cmd["version"],
            expose=expose,
            contexts=cmd.get("contexts"),
            confirm_prompt=cmd.get("confirmPrompt"),
            approval=cmd.get("approval"),
            input_schema=cmd["input"],
        )(make_handler(behavior))

    return server


def test_python_has_no_dispatch_gaps():
    assert GAPS == {}


async def _run_registry(server: Any, name: str, input: Any, context: CommandContext) -> Any:
    """One call on the registry surface: the command path, which routes no meta-tool."""
    return await server._execute_command(name, input, context)


@pytest.mark.asyncio
async def test_registry_surface_registers_the_context_commands_as_plain_commands():
    # setup.contextCommands "plain": the registry surface reaches afd-context-list,
    # afd-context-enter and afd-context-exit as commands, with no bootstrap or help commands, so
    # afd-context-list is callable there and afd-help is not (afd-discover is a meta-tool, which
    # this surface does not route).
    assert VECTORS["setup"]["contextCommands"] == "plain"
    server = _build_server({"surface": "registry"}, [], [], [])
    names = {command.name for command in server.list_commands(include_bootstrap=True)}
    assert {"afd-context-list", "afd-context-enter", "afd-context-exit"} <= names
    assert names.isdisjoint({"afd-help", "afd-docs", "afd-schema", "afd-discover"})
    server._context_state.enter("combat")
    listed = await _run_registry(
        server, "afd-context-list", {}, CommandContext(extra={"interface": "mcp"})
    )
    assert listed.success is True, listed.error
    assert {item.name for item in listed.data.contexts} == set(VECTORS["setup"]["contexts"])
    assert listed.data.active_context == "combat"
    discover = await _run_registry(
        server, "afd-discover", {}, CommandContext(extra={"interface": "mcp"})
    )
    assert discover.error is not None and discover.error.code == "COMMAND_NOT_FOUND"


@pytest.mark.asyncio
@pytest.mark.parametrize("case", cases(VECTORS["cases"], name="id"))
async def test_dispatch_vector(case: dict[str, Any]):
    await _run_case(VECTORS, case, core_alone=False)


def test_the_core_alone_leaves_out_every_contexts_and_profile_case():
    setup = CORE_VECTORS["setup"]
    assert "contexts" not in setup
    assert "contextCommands" not in setup
    assert not any("contexts" in command for command in setup["commands"])
    assert not any("activeContext" in case["call"] for case in CORE_VECTORS["cases"])
    ids = {case["id"] for case in CORE_VECTORS["cases"]}
    assert ids.isdisjoint(PROFILE_CASES)
    assert len(CORE_VECTORS["cases"]) == len(VECTORS["cases"]) - len(PROFILE_CASES)
    # The file on disk is not changed.
    assert load("dispatch.json") == VECTORS


@pytest.mark.asyncio
@pytest.mark.parametrize("case", cases(CORE_VECTORS["cases"], name="id"))
async def test_dispatch_vector_core_alone(case: dict[str, Any]):
    """Each core case keeps its expected result with the profiles' setup removed (#4414)."""
    await _run_case(CORE_VECTORS, case, core_alone=True)


async def _run_case(vectors: dict[str, Any], case: dict[str, Any], *, core_alone: bool) -> None:
    gap = case.get("gap")
    if gap and gap in GAPS:
        pytest.skip(f"dispatch {gap}: documented Python gap, {GAPS[gap]}")

    hooks: list[str] = []
    on_command_calls: list[tuple[str, Any, Any]] = []
    on_error_calls: list[Exception] = []
    server = _build_server(
        case, hooks, on_command_calls, on_error_calls, vectors, core_alone=core_alone
    )
    call = case["call"]

    if case["surface"] == "mcp":
        args: dict[str, Any] = {"command": call["command"], "input": call["input"]}
        if "confirm" in call:
            args["confirm"] = call["confirm"]
        result = await server.call_tool("afd-call", args)
    else:
        extra: dict[str, Any] = {}
        if "interface" in call:
            extra["interface"] = call["interface"]
        if "contextFields" in call:
            extra.update(call["contextFields"])
        if "activeContext" in call:
            server._context_state.enter(call["activeContext"])
        actor = Actor(kind=call["actorKind"]) if "actorKind" in call else None
        ctx = CommandContext(trace_id=call.get("traceId"), actor=actor, extra=extra)
        result = await _run_registry(server, call["command"], call["input"], ctx)

    wire = to_wire(result)
    _result_validator().validate(wire)

    expected = case["expect"]
    # A null recovery in the vector: the error carries none (spec/recovery.md, Engine errors).
    assert_result(wire, expected, case["id"], require=("success",))
    assert hooks == expected["hooks"]

    if "onCommand" in expected:
        if expected["onCommand"]:
            assert len(on_command_calls) == 1
            seen_name, seen_input, seen_result = on_command_calls[0]
            assert seen_name == call["command"]
            assert seen_result == result
            if expected.get("onCommandSeesRawInput"):
                assert seen_input == call["input"]
        else:
            assert on_command_calls == []

    if "onError" in expected:
        if expected["onError"]:
            assert len(on_error_calls) == 1
        else:
            assert on_error_calls == []

    if "stamped" in expected:
        meta = wire.get("metadata", {})
        for field in expected["stamped"]:
            assert field in meta, f"missing stamped metadata.{field}"
        if "traceId" in call:
            assert meta["traceId"] == call["traceId"]
        if "actorKind" in call:
            assert meta["actorKind"] == call["actorKind"]
        cmd = next(c for c in vectors["setup"]["commands"] if c["name"] == call["command"])
        assert meta["commandVersion"] == cmd["version"]


TRACE_SECTION = VECTORS["traceId"]


def _assert_well_formed_trace(value: Any, case_id: str) -> None:
    import re

    fmt = TRACE_SECTION["format"]
    assert isinstance(value, str), f"{case_id}: traceId must be str, got {value!r}"
    assert len(value) == fmt["length"], f"{case_id}: bad length for {value}"
    assert re.fullmatch(fmt["pattern"], value), f"{case_id}: bad pattern for {value}"
    if fmt.get("nonZero"):
        assert value != "0" * fmt["length"], f"{case_id}: traceId must be non-zero"


def test_trace_id_vectors_present():
    assert len(TRACE_SECTION["cases"]) >= 6


@pytest.mark.asyncio
@pytest.mark.parametrize("case", TRACE_SECTION["cases"], ids=lambda case: case["id"])
async def test_trace_id_vector(case: dict[str, Any]):
    from afd import create_command_registry, execute_pipeline
    from afd.core.batch import BatchCommand, BatchRequest
    from afd.core.commands import CommandDefinition
    from afd.core.pipeline import PipelineRequest, PipelineStep
    from afd.server import create_auto_trace_id_middleware, create_server

    case_id = case["id"]
    run = case["run"]
    expected = case["expect"]
    kind = run["kind"]
    draws: list[float] = []

    class _ScriptedRandom:
        def __init__(self, values: list[float]) -> None:
            self._values = list(values)
            self._index = 0

        def next(self) -> float:
            val = self._values[self._index]
            self._index += 1
            return val

    registry = create_command_registry()
    mw = create_auto_trace_id_middleware()

    async def echo_handler(input: Any, context: CommandContext) -> Any:
        if kind == "batch-random":
            assert context.random is not None
            draws.append(context.random.next())
        return success({"traceId": context.trace_id})

    registry.register(
        CommandDefinition(
            name="item-echo",
            description="Echo trace id",
            handler=echo_handler,
            expose=ExposeOptions(mcp=True),
        )
    )
    server = create_server("trace-vectors", middleware=[mw])

    @server.command(name="item-echo", description="Echo trace id", expose=ExposeOptions(mcp=True))
    async def server_echo(input: Any, context: CommandContext | None = None) -> Any:
        assert context is not None
        return success({"traceId": context.trace_id})

    seen: list[str] = []
    metadata_trace: str | None = None

    if kind == "calls":
        for _ in range(run["count"]):
            res = await server.execute("item-echo", {}, CommandContext())
            assert res.success is True
            handler_trace = res.data["traceId"]
            assert res.metadata is not None and res.metadata.trace_id == handler_trace
            seen.append(handler_trace)
    elif kind == "call":
        res = await server.execute("item-echo", {}, CommandContext(trace_id=run["traceId"]))
        assert res.success is True
        handler_trace = res.data["traceId"]
        assert res.metadata is not None and res.metadata.trace_id == handler_trace
        seen.append(handler_trace)
    elif kind in ("batch", "batch-random"):
        commands = [BatchCommand(command="item-echo", input={}) for _ in range(run["count"])]
        ctx_kwargs: dict[str, Any] = {}
        if "traceId" in run:
            ctx_kwargs["trace_id"] = run["traceId"]
        if "random" in run:
            ctx_kwargs["random"] = _ScriptedRandom(run["random"])
        batch = await registry.execute_batch(
            BatchRequest(commands=commands),
            CommandContext(**ctx_kwargs),
        )
        assert batch.success is True
        metadata_trace = batch.metadata.trace_id if batch.metadata else None
        seen.extend(entry.result.data["traceId"] for entry in batch.results)
    elif kind == "pipeline":
        req = PipelineRequest(
            id=run.get("id"),
            steps=[PipelineStep(command="item-echo", input={}) for _ in range(run["count"])],
        )
        ctx = CommandContext(trace_id=run.get("traceId"))
        pipe = await execute_pipeline(req, server.execute, ctx)
        seen.extend(step.data["traceId"] for step in pipe.steps)
    else:
        raise AssertionError(f"{case_id}: unknown kind {kind}")

    if "traceId" in expected:
        assert seen == [expected["traceId"]]
    if "metadataTraceId" in expected:
        assert metadata_trace == expected["metadataTraceId"]
    if expected.get("metadataWellFormed"):
        _assert_well_formed_trace(metadata_trace, case_id)
    if expected.get("metadataDistinctFromItems"):
        assert metadata_trace not in seen
    if expected.get("wellFormed"):
        for trace in seen:
            _assert_well_formed_trace(trace, case_id)
    if "distinctIds" in expected:
        assert len(set(seen)) == expected["distinctIds"]
    if "neverContains" in expected:
        for trace in seen:
            for needle in expected["neverContains"]:
                assert needle not in trace, f"{case_id}: {trace!r} must not contain {needle!r}"
    if "handlerDraws" in expected:
        assert draws == expected["handlerDraws"]


@pytest.mark.asyncio
async def test_direct_client_pipe_assigns_independent_step_trace_ids():
    from afd import create_direct_client
    from afd.direct import DirectCallContext, DirectCommandRegistry
    from afd.server import create_server

    seen: list[str | None] = []
    server = create_server("direct-pipe-trace")

    @server.command(name="item-echo", description="Echo trace id", expose=ExposeOptions(agent=True))
    async def item_echo(input: Any, context: CommandContext | None = None) -> Any:
        assert context is not None
        seen.append(context.trace_id)
        return success({"traceId": context.trace_id})

    client = create_direct_client(DirectCommandRegistry(server))
    caller_ctx = DirectCallContext(trace_id="caller-pipe")
    result = await client.pipe(
        [{"command": "item-echo"}, {"command": "item-echo"}],
        context=caller_ctx,
    )

    assert result.success is True
    assert caller_ctx.trace_id == "caller-pipe"
    assert len(seen) == 2
    assert seen[0] != seen[1]
    for trace in seen:
        _assert_well_formed_trace(trace, "direct-client-pipe")
        assert trace != "caller-pipe"


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [OSError, NotImplementedError])
async def test_batch_and_direct_client_fail_closed_on_trace_entropy_error(
    failure: type[Exception],
):
    """``os.urandom``, behind ``secrets``, raises ``OSError`` when the source fails and
    ``NotImplementedError`` when there is none; both fail closed, keeping completed items."""
    from unittest.mock import patch

    from afd import create_direct_client
    from afd.core.batch import BatchCommand, BatchRequest
    from afd.core.command_execution import execute_batch
    from afd.direct import DirectCommandRegistry
    from afd.server import create_server

    ran: list[int] = []

    async def exec_item(name: str, payload: Any, ctx: CommandContext) -> Any:
        ran.append(payload["n"])
        return success({"n": payload["n"], "traceId": ctx.trace_id})

    with patch(
        "afd.core.dispatch_id.secrets.token_bytes",
        side_effect=[b"\x01" * 16, failure("entropy unavailable")],
    ):
        batch = await execute_batch(
            BatchRequest(
                commands=[
                    BatchCommand(id="first", command="item-run", input={"n": 1}),
                    BatchCommand(id="second", command="item-run", input={"n": 2}),
                ]
            ),
            exec_item,
            CommandContext(trace_id="caller-batch"),
        )

    assert ran == [1]
    assert len(batch.results) == 2
    assert batch.results[0].result.success is True
    assert batch.results[0].result.data["n"] == 1
    assert batch.results[1].result.success is False
    assert batch.results[1].result.error is not None
    assert batch.results[1].result.error.code == "COMMAND_EXECUTION_ERROR"

    server = create_server("direct-entropy")

    @server.command(name="item-echo", description="Echo", expose=ExposeOptions(agent=True))
    async def item_echo(input: Any) -> Any:
        return success({"ok": True})

    client = create_direct_client(DirectCommandRegistry(server))
    with patch(
        "afd.core.dispatch_id.secrets.token_bytes",
        side_effect=failure("entropy unavailable"),
    ):
        direct_res = await client.call("item-echo", {})
    assert direct_res.success is False
    assert direct_res.error is not None
    assert direct_res.error.code == "COMMAND_EXECUTION_ERROR"


@pytest.mark.asyncio
async def test_router_and_direct_pipe_fail_closed_on_first_entropy_failure():
    from unittest.mock import patch

    from afd import create_direct_client
    from afd.direct import DirectCommandRegistry
    from afd.server import create_server
    from afd.server.tool_router import ToolRouterDeps, create_tool_router

    calls = 0
    server = create_server("router-entropy")

    @server.command(
        name="item-echo",
        description="Echo",
        expose=ExposeOptions(mcp=True, agent=True),
    )
    async def item_echo(input: Any) -> Any:
        nonlocal calls
        calls += 1
        return success({"ok": True})

    # DirectClient.pipe: fail ONLY the first entropy draw; handler must not run.
    client = create_direct_client(DirectCommandRegistry(server))
    with patch(
        "afd.core.dispatch_id.secrets.token_bytes",
        side_effect=[OSError("entropy unavailable"), b"\x02" * 16, b"\x03" * 16],
    ):
        pipe_res = await client.pipe([{"command": "item-echo", "input": {}}])
    assert calls == 0
    assert pipe_res.success is False
    assert pipe_res.final is not None
    assert pipe_res.final.error is not None
    assert pipe_res.final.error.code == "COMMAND_EXECUTION_ERROR"

    # Tool router afd-batch and afd-pipe: fail the first entropy draw; must return structured error.
    router = create_tool_router(
        ToolRouterDeps(
            commands=server.list_commands(),
            execute_command=server._execute_command,
            execute_batch=server._execute_batch,
            execute_pipeline=server._execute_pipeline,
            tool_strategy="individual",
        )
    )
    with patch(
        "afd.core.dispatch_id.secrets.token_bytes",
        side_effect=OSError("entropy unavailable"),
    ):
        batch_res = await router("afd-batch", {"commands": [{"command": "item-echo", "input": {}}]})
        routed_pipe = await router("afd-pipe", {"steps": [{"command": "item-echo", "input": {}}]})

    assert calls == 0
    assert batch_res.success is False
    assert batch_res.error is not None
    assert batch_res.error.code == "COMMAND_EXECUTION_ERROR"
    assert routed_pipe.steps[0].status == "failure"
    assert routed_pipe.steps[0].error is not None
    assert routed_pipe.steps[0].error.code == "COMMAND_EXECUTION_ERROR"
