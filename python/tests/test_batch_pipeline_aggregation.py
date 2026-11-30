"""Batch and pipeline aggregation never raises after side effects (review finding H8).

Every item is coerced to a CommandResult, built-in tools cannot run inside a
batch or pipeline, malformed ``when`` conditions are rejected before any step
runs, and a batch failure drains its in-flight commands while a deadline cancels them.
"""

import asyncio
import logging
import time

import pytest
from pydantic import BaseModel

from afd import ExposeOptions, success
from afd.core import command_execution
from afd.core.batch import BatchResult
from afd.core.pipeline import (
    PipelineRequest,
    PipelineResult,
    PipelineStep,
    StepStatus,
    execute_pipeline,
)
from afd.core.result import CommandResult, coerce_command_result, error
from afd.server import create_server
from afd.server.factory import DEFAULT_MAX_BATCH_PARALLELISM, DEFAULT_MAX_BATCH_SIZE

MCP = ExposeOptions(mcp=True)


class SleepInput(BaseModel):
    seconds: float = 0
    fail: bool = False


def _server(writes: list, **kwargs):
    """A server whose commands record their side effects in ``writes``."""
    server = create_server("aggregation", **kwargs)

    @server.command(name="todo-create", description="Create", expose=MCP)
    async def todo_create(input):
        writes.append(("create", input))
        return success({"ok": True})

    @server.command(name="todo-slow", description="Slow write", input_schema=SleepInput, expose=MCP)
    async def todo_slow(input: SleepInput):
        await asyncio.sleep(input.seconds)
        writes.append(("slow", input.seconds))
        if input.fail:
            return error("WRITE_FAILED", "The write failed", suggestion="Retry later")
        return success({"slept": input.seconds})

    @server.command(name="todo-raw", description="Returns a plain dict", expose=MCP)
    async def todo_raw(input):
        writes.append(("raw", input))
        return {"id": "raw-1"}

    @server.command(name="todo-rawresult", description="Returns a result dict", expose=MCP)
    async def todo_rawresult(input):
        return {"success": True, "data": {"id": "dict-1"}, "reasoning": "Created"}

    return server


class TestCoerceCommandResult:
    def test_command_result_is_returned_unchanged(self):
        result = success({"a": 1})
        assert coerce_command_result(result, "x") is result

    def test_result_shaped_dict_is_parsed_in_either_case(self):
        camel = coerce_command_result({"success": True, "data": 1, "undoCommand": "u"}, "x")
        snake = coerce_command_result({"success": True, "data": 1, "undo_command": "u"}, "x")
        assert camel.undo_command == snake.undo_command == "u"

    @pytest.mark.parametrize("value", [{"id": 1}, None, [1, 2], "text", {"success": "yes"}])
    def test_anything_else_is_a_non_retryable_failure(self, value):
        result = coerce_command_result(value, "todo-raw")
        assert result.success is False
        assert result.error.code == "INVALID_COMMAND_RESULT"
        assert result.error.retryable is False
        assert "todo-raw" in result.error.message
        assert result.error.suggestion


class TestBatchItemsAreCoerced:
    @pytest.mark.asyncio
    async def test_plain_dict_handler_is_a_failed_item_not_an_exception(self, caplog):
        writes: list = []
        server = _server(writes)

        with caplog.at_level(logging.WARNING, logger="afd.server"):
            result = await server.call_tool(
                "afd-batch",
                {
                    "commands": [
                        {"command": "todo-raw", "input": {}},
                        {"command": "todo-create", "input": {"title": "after"}},
                        {"command": "todo-rawresult", "input": {}},
                    ]
                },
            )

        assert result.success is True
        raw, created, parsed = result.results
        assert raw.result.error.code == "INVALID_COMMAND_RESULT"
        assert created.result.success is True
        assert parsed.result.success is True
        assert parsed.result.data == {"id": "dict-1"}
        assert result.summary.failure_count == 1
        assert [kind for kind, _ in writes] == ["raw", "create"]
        assert any("todo-raw" in record.getMessage() for record in caplog.records)

    @pytest.mark.asyncio
    async def test_plain_dict_step_in_pipeline_is_a_failed_step(self):
        writes: list = []
        server = _server(writes)

        result = await server.call_tool(
            "afd-pipe",
            {
                "steps": [
                    {"command": "todo-create"},
                    {"command": "todo-raw"},
                    {"command": "todo-create"},
                ]
            },
        )

        assert [step.status for step in result.steps] == [
            StepStatus.SUCCESS,
            StepStatus.FAILURE,
            StepStatus.SKIPPED,
        ]
        assert result.steps[1].error.code == "INVALID_COMMAND_RESULT"

    @pytest.mark.asyncio
    async def test_core_pipeline_coerces_whatever_the_executor_returns(self):
        async def executor(command, payload):
            if command == "dict":
                return {"success": True, "data": {"n": 1}, "confidence": 0.5}
            return {"n": 2}

        result = await execute_pipeline(
            PipelineRequest(steps=[PipelineStep(command="dict"), PipelineStep(command="raw")]),
            executor,
        )

        assert result.steps[0].status == StepStatus.SUCCESS
        assert result.steps[0].data == {"n": 1}
        assert result.metadata.confidence == 0.5
        assert result.steps[1].status == StepStatus.FAILURE
        assert result.steps[1].error.code == "INVALID_COMMAND_RESULT"

    @pytest.mark.asyncio
    async def test_direct_client_pipe_coerces_plain_dict_handlers(self):
        from afd.direct import DirectClient, SimpleRegistry

        registry = SimpleRegistry()

        @registry.command(name="raw-get")
        async def raw_get():
            return {"id": 1}

        result = await DirectClient(registry).pipe([{"command": "raw-get"}])

        assert result.success is False
        assert result.steps[0].result.error.code == "INVALID_COMMAND_RESULT"

    @pytest.mark.asyncio
    async def test_timeout_error_raised_by_a_step_is_not_the_pipeline_deadline(self):
        async def executor(command, payload):
            raise TimeoutError("upstream timed out")

        result = await execute_pipeline(
            PipelineRequest(
                steps=[PipelineStep(command="a"), PipelineStep(command="b")],
                options={"timeout_ms": 60_000, "continue_on_failure": True},
            ),
            executor,
        )

        assert [step.error.code for step in result.steps] == [
            "COMMAND_EXECUTION_ERROR",
            "COMMAND_EXECUTION_ERROR",
        ]


class TestBuiltInToolsCannotBeNested:
    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "tool", ["afd-batch", "afd-pipe", "afd-call", "afd-discover", "afd-detail"]
    )
    async def test_batch_rejects_built_in_tools_before_running_anything(self, tool):
        writes: list = []
        server = _server(writes)

        result = await server.call_tool(
            "afd-batch",
            {
                "commands": [
                    {"command": "todo-create", "input": {"title": "first"}},
                    {"command": tool, "input": {"commands": [{"command": "todo-create"}]}},
                ]
            },
        )

        assert result.success is False
        assert result.error.code == "INVALID_BATCH_REQUEST"
        assert result.error.details["errors"] == [
            {
                "path": "commands.1.command",
                "message": f"'{tool}' is a built-in tool, not a command, and cannot run inside a batch",
                "code": "reserved_tool",
            }
        ]
        assert tool in result.error.suggestion
        assert writes == []

    @pytest.mark.asyncio
    @pytest.mark.parametrize("tool", ["afd-batch", "afd-pipe", "afd-call"])
    async def test_pipeline_rejects_built_in_tools_before_running_anything(self, tool):
        writes: list = []
        server = _server(writes)

        result = await server.call_tool(
            "afd-pipe",
            {
                "steps": [
                    {"command": "todo-create"},
                    {"command": tool, "input": {"commands": [{"command": "todo-create"}]}},
                ]
            },
        )

        assert result.steps[0].index == -1
        assert result.steps[0].error.code == "INVALID_PIPELINE_REQUEST"
        assert result.steps[0].error.details["errors"][0]["path"] == "steps.1.command"
        assert writes == []

    @pytest.mark.asyncio
    async def test_bootstrap_commands_still_run_inside_a_batch(self):
        server = _server([], bootstrap=True)

        result = await server.call_tool("afd-batch", {"commands": [{"command": "afd-help"}]})

        assert result.results[0].result.success is True

    def test_commands_cannot_use_a_built_in_tool_name(self):
        server = create_server("reserved")

        with pytest.raises(ValueError, match="reserved"):

            @server.command(name="afd-batch", description="Shadow the batch tool")
            async def shadow(input):
                return success({})


class TestPipelineConditionsAreValidatedUpFront:
    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("when", "problem"),
        [
            ({"$exist": "$prev.id"}, "unknown operator '$exist'"),
            ({"$eq": "$prev.id"}, "$eq takes [reference, value]"),
            ({"$eq": ["$prev.id", 1, 2]}, "$eq takes [reference, value]"),
            ({"$and": {"$exists": "$prev"}}, "$and takes a list of conditions"),
            ({"$and": [{"$exists": "$prev"}, {"$exist": "$prev"}]}, "unknown operator '$exist'"),
            ({"$not": {"$gt": ["$prev.n", "5"]}}, "$gt takes [reference, finite number]"),
            ({"$gt": ["$prev.n", True]}, "$gt takes [reference, finite number]"),
            ({"$exists": "$prev", "$eq": ["$prev", 1]}, "exactly one operator"),
        ],
    )
    async def test_malformed_condition_rejects_the_pipeline_before_any_step(self, when, problem):
        writes: list = []
        server = _server(writes)

        result = await server.call_tool(
            "afd-pipe",
            {"steps": [{"command": "todo-create"}, {"command": "todo-create", "when": when}]},
        )

        assert writes == []
        failure = result.steps[0]
        assert failure.index == -1
        assert failure.error.code == "INVALID_PIPELINE_REQUEST"
        error_detail = failure.error.details["errors"][0]
        assert error_detail["path"] == "steps.1.when"
        assert problem in error_detail["message"]

    def test_condition_union_has_no_catch_all_branch(self):
        with pytest.raises(ValueError, match="unknown operator"):
            PipelineStep(command="x", when={"$exist": "$prev.id"})

    @pytest.mark.asyncio
    async def test_valid_conditions_still_run(self):
        writes: list = []
        server = _server(writes)

        result = await server.call_tool(
            "afd-pipe",
            {
                "steps": [
                    {"command": "todo-create", "as": "a"},
                    {
                        "command": "todo-create",
                        "when": {"$and": [{"$exists": "$steps.a.ok"}, {"$eq": ["$prev.ok", True]}]},
                    },
                    {"command": "todo-create", "when": {"$not": {"$exists": "$prev.ok"}}},
                ]
            },
        )

        assert [step.status for step in result.steps] == [
            StepStatus.SUCCESS,
            StepStatus.SUCCESS,
            StepStatus.SKIPPED,
        ]


class TestStreamingStepsAreRejected:
    """``stream: true`` is not implemented, so it is rejected before any step runs (as in TS)."""

    @pytest.mark.asyncio
    async def test_afd_pipe_rejects_a_streaming_step_with_unsupported_option(self):
        writes: list = []
        server = _server(writes)

        result = await server.call_tool(
            "afd-pipe",
            {"steps": [{"command": "todo-create"}, {"command": "todo-create", "stream": True}]},
        )

        assert writes == []
        assert [step.status for step in result.steps] == [
            StepStatus.SKIPPED,
            StepStatus.FAILURE,
        ]
        assert result.steps[1].error.code == "UNSUPPORTED_OPTION"
        assert "step 1" in result.steps[1].error.message
        assert result.steps[1].error.suggestion.startswith("Remove stream")

    @pytest.mark.asyncio
    async def test_afd_pipe_accepts_stream_false(self):
        writes: list = []
        server = _server(writes)

        result = await server.call_tool(
            "afd-pipe", {"steps": [{"command": "todo-create", "stream": False}]}
        )

        assert [step.status for step in result.steps] == [StepStatus.SUCCESS]
        assert len(writes) == 1

    @pytest.mark.asyncio
    async def test_direct_client_pipe_rejects_a_streaming_step(self):
        from afd.direct import DirectClient, SimpleRegistry
        from afd.direct import DirectPipelineStep as DirectStep

        calls: list = []
        registry = SimpleRegistry()

        @registry.command(name="item-get")
        async def item_get():
            calls.append("item-get")
            return success({"id": 1})

        client = DirectClient(registry)
        result = await client.pipe(
            [{"command": "item-get", "as": "item"}, {"command": "item-get", "stream": True}]
        )

        assert calls == []
        assert result.success is False
        assert [step.skipped for step in result.steps] == [True, False]
        assert result.steps[0].alias == "item"
        assert result.steps[1].result.error.code == "UNSUPPORTED_OPTION"
        assert "step 1" in result.steps[1].result.error.message
        assert result.final.error.code == "UNSUPPORTED_OPTION"
        assert result.outputs == {}

        typed = await client.pipe([DirectStep(command="item-get", stream=True)])
        assert calls == []
        assert typed.steps[0].result.error.code == "UNSUPPORTED_OPTION"

        accepted = await client.pipe([{"command": "item-get", "stream": False}])
        assert accepted.success is True
        assert calls == ["item-get"]


class TestBatchStopsDrainSiblings:
    @pytest.mark.asyncio
    async def test_stop_on_error_finishes_in_flight_and_skips_queued(self):
        server = create_server("drain")
        sibling_started = asyncio.Event()
        failure_returned = asyncio.Event()
        release_sibling = asyncio.Event()
        calls = []

        @server.command(name="work-fail", description="Fail after sibling starts", expose=MCP)
        async def fail(input):
            await sibling_started.wait()
            calls.append("failed")
            failure_returned.set()
            return error("WRITE_FAILED", "The write failed")

        @server.command(name="work-finish", description="Finish in flight", expose=MCP)
        async def finish(input):
            sibling_started.set()
            await release_sibling.wait()
            calls.append("finished")
            return success({"finished": True})

        @server.command(name="work-queued", description="Must remain queued", expose=MCP)
        async def queued(input):
            calls.append("queued")
            return success({})

        task = asyncio.create_task(
            server.call_tool(
                "afd-batch",
                {
                    "commands": [
                        {"command": "work-fail"},
                        {"command": "work-finish"},
                        {"command": "work-queued"},
                    ],
                    "options": {"parallelism": 2, "stopOnError": True},
                },
            )
        )
        await asyncio.wait_for(failure_returned.wait(), 1)
        # Let asyncio.wait observe the completed failure while the sibling stays
        # blocked. No queued command may start when the slot becomes available.
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert calls == ["failed"]
        assert not task.done()
        release_sibling.set()
        result = await asyncio.wait_for(task, 1)
        failed, finished, skipped = result.results
        assert failed.result.error.code == "WRITE_FAILED"
        assert finished.result.data == {"finished": True}
        assert skipped.result.error.code == "COMMAND_SKIPPED"
        assert calls == ["failed", "finished"]

    @pytest.mark.asyncio
    async def test_deadline_still_cancels_while_draining_after_failure(self, monkeypatch):
        server = create_server("drain-deadline")
        sibling_started = asyncio.Event()
        sibling_cancelled = asyncio.Event()
        failure_returned = False

        # The deadline is too long for any runner stall to reach in wall-clock time, so the
        # failure is always recorded first. Once work-fail returns, the batch clock jumps past
        # the deadline, which then expires while work-block is still draining (#2940). The
        # non-integer timeoutMs checks that a fractional deadline is kept as sent. The patch works
        # because execute_batch reads time.perf_counter at each call; the durations it reports
        # after the jump include the skew, so do not assert on them.
        timeout_ms = 60_000.5
        real_perf_counter = time.perf_counter

        def controlled_perf_counter() -> float:
            skew = timeout_ms / 1000 if failure_returned else 0.0
            return real_perf_counter() + skew

        monkeypatch.setattr(command_execution.time, "perf_counter", controlled_perf_counter)

        @server.command(name="work-fail", description="Fail after sibling starts", expose=MCP)
        async def fail(input):
            nonlocal failure_returned
            await sibling_started.wait()
            failure_returned = True
            return error("WRITE_FAILED", "The write failed")

        @server.command(name="work-block", description="Wait until cancelled", expose=MCP)
        async def block(input):
            sibling_started.set()
            try:
                await asyncio.Event().wait()
            finally:
                sibling_cancelled.set()

        result = await asyncio.wait_for(
            server.call_tool(
                "afd-batch",
                {
                    "commands": [
                        {"command": "work-fail"},
                        {"command": "work-block"},
                        {"command": "work-block"},
                    ],
                    "options": {
                        "parallelism": 2,
                        "stopOnError": True,
                        "timeoutMs": timeout_ms,
                    },
                },
            ),
            5,
        )
        assert [item.result.error.code for item in result.results] == [
            "WRITE_FAILED",
            "BATCH_TIMEOUT",
            "BATCH_TIMEOUT",
        ]
        assert "60000.5ms" in result.results[1].result.error.message
        assert sibling_cancelled.is_set()

    @pytest.mark.asyncio
    async def test_deadline_cancels_in_flight_commands(self, monkeypatch):
        writes: list = []
        started: list[int] = []
        cancelled: list[int] = []
        server = _server(writes)

        # Keep the batch clock at 0 until both handlers are scheduled and running, so validation or
        # scheduling latency under load cannot expire the 50 ms deadline before items 0 and 1 start.
        real_perf_counter = time.perf_counter
        clock_origin: float | None = None

        def controlled_perf_counter() -> float:
            nonlocal clock_origin
            if len(started) < 2:
                return 0.0
            if clock_origin is None:
                clock_origin = real_perf_counter()
            return real_perf_counter() - clock_origin

        monkeypatch.setattr(command_execution.time, "perf_counter", controlled_perf_counter)

        @server.command(name="todo-block", description="Wait until cancelled", expose=MCP)
        async def todo_block(input):
            slot = len(started)
            started.append(slot)
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.append(slot)
                raise
            writes.append(("block", slot))
            return success({"slot": slot})

        result = await asyncio.wait_for(
            server.call_tool(
                "afd-batch",
                {
                    "commands": [
                        {"command": "todo-block", "input": {}},
                        {"command": "todo-block", "input": {}},
                        {"command": "todo-create", "input": {}},
                    ],
                    "options": {"parallelism": 2, "timeout": 50},
                },
            ),
            5,
        )

        assert [item.result.error.code for item in result.results] == ["BATCH_TIMEOUT"] * 3
        assert len(started) == 2
        assert sorted(cancelled) == [0, 1]
        assert result.timing.total_ms >= 0
        assert writes == []

    @pytest.mark.asyncio
    async def test_cancelling_the_batch_cancels_its_commands(self):
        writes: list = []
        server = _server(writes)

        task = asyncio.ensure_future(
            server.call_tool(
                "afd-batch",
                {
                    "commands": [{"command": "todo-slow", "input": {"seconds": 0.2}}] * 3,
                    "options": {"parallelism": 3},
                },
            )
        )
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.sleep(0.3)

        assert writes == []

    @pytest.mark.asyncio
    async def test_parallel_items_all_finish_before_the_batch_returns(self):
        writes: list = []
        server = _server(writes)

        result = await server.call_tool(
            "afd-batch",
            {
                "commands": [
                    {"command": "todo-raw", "input": {}},
                    {"command": "todo-slow", "input": {"seconds": 0.1}},
                ],
                "options": {"parallelism": 2},
            },
        )
        writes_at_return = list(writes)
        await asyncio.sleep(0.2)

        assert result.results[1].result.success is True
        assert writes == writes_at_return


class TestBatchCaps:
    @pytest.mark.asyncio
    async def test_defaults(self):
        assert DEFAULT_MAX_BATCH_SIZE == 500
        assert DEFAULT_MAX_BATCH_PARALLELISM == 16

    @pytest.mark.asyncio
    async def test_too_many_commands_is_rejected_before_running_anything(self):
        writes: list = []
        server = _server(writes, max_batch_size=3)

        result = await server.call_tool("afd-batch", {"commands": [{"command": "todo-create"}] * 4})

        assert result.error.code == "INVALID_BATCH_REQUEST"
        assert result.error.details["errors"][0]["path"] == "commands"
        assert "at most 3" in result.error.details["errors"][0]["message"]
        assert writes == []

    @pytest.mark.asyncio
    async def test_default_size_cap(self):
        writes: list = []
        server = _server(writes)

        result = await server.call_tool(
            "afd-batch", {"commands": [{"command": "todo-create"}] * (DEFAULT_MAX_BATCH_SIZE + 1)}
        )

        assert result.error.code == "INVALID_BATCH_REQUEST"
        assert writes == []

    @pytest.mark.asyncio
    async def test_parallelism_above_the_cap_is_rejected(self):
        writes: list = []
        server = _server(writes, max_batch_parallelism=4)

        result = await server.call_tool(
            "afd-batch",
            {"commands": [{"command": "todo-create"}], "options": {"parallelism": 5}},
        )

        assert result.error.code == "INVALID_BATCH_REQUEST"
        assert result.error.details["errors"][0]["path"] == "options.parallelism"
        assert writes == []

    @pytest.mark.asyncio
    async def test_empty_batch_is_rejected(self):
        result = await _server([]).call_tool("afd-batch", {"commands": []})

        assert result.error.code == "INVALID_BATCH_REQUEST"

    def test_caps_must_be_positive(self):
        with pytest.raises(ValueError):
            create_server("bad", max_batch_size=0)


class TestInvalidEnvelopesKeepTheResultShape:
    """An invalid envelope returns a failed BatchResult, or a PipelineResult with one
    synthetic step, before anything runs (spec/vectors/batch-controls.json)."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "args",
        [
            {},
            {"commands": {}},
            [{"command": "todo-create"}],
            {"commands": [{"command": "todo-create"}], "options": "fast"},
            {"commands": [{"command": "todo-create", "id": None}]},
            {"commands": [{"command": "todo-create"}], "options": {"stopOnError": "false"}},
        ],
    )
    async def test_batch(self, args):
        writes: list = []

        result = await _server(writes).call_tool("afd-batch", args)

        assert isinstance(result, BatchResult)
        assert result.success is False
        assert result.results == []
        assert result.error.code == "INVALID_BATCH_REQUEST"
        assert result.error.message == "Invalid batch request envelope"
        assert result.error.details["errors"]
        assert writes == []

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "args",
        [
            {},
            {"steps": {}},
            [{"command": "todo-create"}],
            {"steps": [{"command": "todo-create", "as": None}]},
            {"steps": [{"command": " "}]},
        ],
    )
    async def test_pipeline(self, args):
        writes: list = []

        result = await _server(writes).call_tool("afd-pipe", args)

        assert isinstance(result, PipelineResult)
        (step,) = result.steps
        assert (step.index, step.command, step.status) == (-1, "", StepStatus.FAILURE)
        assert step.error.code == "INVALID_PIPELINE_REQUEST"
        assert step.error.message == "Invalid pipeline request envelope"
        assert writes == []


class TestServerMetadata:
    @pytest.mark.asyncio
    async def test_direct_call_gets_execution_time_and_trace_id(self):
        server = _server([])

        first = await server.call_tool("todo-create", {})
        second = await server.call_tool("todo-create", {})

        assert first.metadata.execution_time_ms >= 0
        assert first.metadata.trace_id
        assert first.metadata.trace_id != second.metadata.trace_id

    @pytest.mark.asyncio
    async def test_handler_result_object_is_not_mutated(self):
        shared = success({"shared": True})
        server = create_server("shared")

        @server.command(name="shared-get", description="Shared result", expose=MCP)
        async def shared_get(input):
            return shared

        result = await server.call_tool("shared-get", {})

        assert result.metadata.trace_id
        assert shared.metadata is None

    @pytest.mark.asyncio
    async def test_batch_items_receive_independent_opaque_trace_ids(self):
        server = _server([])

        result = await server.call_tool(
            "afd-batch", {"commands": [{"command": "todo-create"}, {"command": "todo-create"}]}
        )

        batch_trace = result.metadata.trace_id
        assert batch_trace is not None and len(batch_trace) == 32
        assert all(c in "0123456789abcdef" for c in batch_trace)
        item_traces = [item.result.metadata.trace_id for item in result.results]
        assert len(set(item_traces)) == 2
        for trace in item_traces:
            assert trace is not None and len(trace) == 32
            assert all(c in "0123456789abcdef" for c in trace)
            assert trace != batch_trace

    @pytest.mark.asyncio
    async def test_failures_from_the_handler_get_metadata_too(self):
        server = _server([])

        result = await server.call_tool("todo-slow", {"fail": True})

        assert isinstance(result, CommandResult)
        assert result.metadata.execution_time_ms >= 0


class TestOneRuleForRawReturns:
    """A raw handler return is coerced the same way on every path (#1760).

    ``spec/error-codes.md``: a value that is not a CommandResult is an
    ``INVALID_COMMAND_RESULT`` failure, and a dict with a boolean ``success`` is parsed.
    """

    @staticmethod
    async def _single(server, name):
        return await server.execute(name, {})

    @staticmethod
    async def _tool(server, name):
        return await server.call_tool(name, {})

    @staticmethod
    async def _afd_call(server, name):
        return await server.call_tool("afd-call", {"command": name, "input": {}})

    @staticmethod
    async def _batch(server, name):
        batch = await server.execute_batch({"commands": [{"command": name, "input": {}}]})
        return batch.results[0].result

    @staticmethod
    async def _pipeline(server, name):
        pipeline = await server._execute_pipeline({"steps": [{"command": name}]})
        step = pipeline.steps[0]
        if step.status == StepStatus.SUCCESS:
            return success(step.data)
        return CommandResult(success=False, error=step.error)

    @staticmethod
    async def _stream(server, name):
        chunks = [chunk async for chunk in server.execute_stream(name, {})]
        last = chunks[-1]
        if last.type == "error":
            return CommandResult(success=False, error=last.error)
        data = [chunk.data for chunk in chunks if chunk.type == "data"]
        return success(data[0] if len(data) == 1 else data)

    PATHS = ("_single", "_tool", "_afd_call", "_batch", "_pipeline", "_stream")

    @pytest.mark.asyncio
    @pytest.mark.parametrize("path", PATHS)
    async def test_a_plain_value_is_invalid_command_result_on_every_path(self, path):
        writes: list = []
        server = _server(writes)

        result = await getattr(self, path)(server, "todo-raw")

        assert result.success is False, path
        assert result.error.code == "INVALID_COMMAND_RESULT", path
        assert result.error.retryable is False
        assert "todo-raw" in result.error.message
        assert [kind for kind, _ in writes] == ["raw"]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("path", PATHS)
    async def test_a_result_shaped_dict_is_parsed_on_every_path(self, path):
        server = _server([])

        result = await getattr(self, path)(server, "todo-rawresult")

        assert result.success is True, path
        assert result.data == {"id": "dict-1"}, path

    @pytest.mark.asyncio
    async def test_the_single_call_failure_carries_execution_metadata(self):
        server = _server([])

        result = await server.execute("todo-raw", {})

        assert result.error.code == "INVALID_COMMAND_RESULT"
        assert result.metadata is not None
        assert result.metadata.execution_time_ms is not None

    @pytest.mark.asyncio
    async def test_middleware_sees_the_coerced_result(self):
        seen: list = []

        async def record(name, input, context, next_fn):
            result = await next_fn()
            seen.append(result)
            return result

        server = create_server("aggregation", middleware=[record])

        @server.command(name="todo-raw", description="Returns a plain dict", expose=MCP)
        async def todo_raw(input):
            return {"id": "raw-1"}

        await server.execute("todo-raw", {})

        assert isinstance(seen[0], CommandResult)
        assert seen[0].error.code == "INVALID_COMMAND_RESULT"

    @pytest.mark.asyncio
    async def test_a_middleware_returning_a_plain_value_is_coerced_too(self):
        async def broken(name, input, context, next_fn):
            await next_fn()
            return "not a result"

        server = create_server("aggregation", middleware=[broken])

        @server.command(name="todo-create", description="Create", expose=MCP)
        async def todo_create(input):
            return success({"ok": True})

        result = await server.execute("todo-create", {})

        assert result.success is False
        assert result.error.code == "INVALID_COMMAND_RESULT"


class TestCoreHostsFollowTheSameRule:
    """The core registry and DirectClient share the single-command executor (#1760)."""

    @pytest.mark.asyncio
    async def test_core_registry_single_call(self):
        from afd.core.commands import CommandDefinition, create_command_registry

        async def raw(input, context=None):
            return {"id": 1}

        async def shaped(input, context=None):
            return {"success": True, "data": {"id": 2}}

        registry = create_command_registry()
        registry.register(CommandDefinition(name="raw-get", description="Raw", handler=raw))
        registry.register(
            CommandDefinition(name="shaped-get", description="Shaped", handler=shaped)
        )

        raw_result = await registry.execute("raw-get", {})
        assert raw_result.success is False
        assert raw_result.error.code == "INVALID_COMMAND_RESULT"
        shaped_result = await registry.execute("shaped-get", {})
        assert shaped_result.success is True
        assert shaped_result.data == {"id": 2}

    @pytest.mark.asyncio
    async def test_direct_client_single_call(self):
        from afd.direct import DirectClient, SimpleRegistry

        registry = SimpleRegistry()

        @registry.command(name="raw-get")
        async def raw_get():
            return {"id": 1}

        result = await DirectClient(registry).call("raw-get", {})

        assert result.success is False
        assert result.error.code == "INVALID_COMMAND_RESULT"
