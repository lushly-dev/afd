"""Tests for pipeline types and execution."""

import asyncio
from typing import Any

import pytest
from pydantic import ValidationError

from afd import CommandResult, error, success
from afd.core.metadata import Source, Warning
from afd.core.pipeline import (
    PipelineContext,
    PipelineMetadata,
    PipelineOptions,
    # Types
    PipelineRequest,
    PipelineResult,
    PipelineStep,
    StepResult,
    StepStatus,
    aggregate_pipeline_confidence,
    aggregate_pipeline_reasoning,
    aggregate_pipeline_sources,
    aggregate_pipeline_warnings,
    build_confidence_breakdown,
    create_pipeline,
    evaluate_condition,
    execute_pipeline,
    get_nested_value,
    is_pipeline_condition,
    # Type guards
    is_pipeline_request,
    is_pipeline_result,
    is_pipeline_step,
    resolve_variable,
    resolve_variables,
)
from afd.core.result import ResultMetadata
from afd.core.wire import WIRE_ENVELOPE, to_wire
from tests.vector_support import load as load_vectors

# ═══════════════════════════════════════════════════════════════════════════════
# TYPE TESTS
# ═══════════════════════════════════════════════════════════════════════════════


class TestPipelineStep:
    """Tests for PipelineStep type."""

    def test_basic_step(self):
        step = PipelineStep(command="user-get", input={"id": 123})
        assert step.command == "user-get"
        assert step.input == {"id": 123}
        assert step.as_ is None
        assert step.when is None

    def test_step_with_alias(self):
        step = PipelineStep(command="user-get", input={"id": 123}, as_="user")
        assert step.as_ == "user"

    def test_step_with_condition(self):
        step = PipelineStep(
            command="order-list",
            input={"userId": "$prev.id"},
            when={"$exists": "$prev.id"},
        )
        # When using a dict as condition, it's stored as-is
        assert step.when is not None

    @pytest.mark.parametrize("name", ["", " ", "\t"])
    def test_blank_command_name_is_rejected(self, name):
        with pytest.raises(ValidationError, match="nonempty command name"):
            PipelineStep(command=name)

    @pytest.mark.parametrize("stream", ["true", 1, 0])
    def test_stream_accepts_only_a_boolean(self, stream):
        with pytest.raises(ValidationError):
            PipelineStep.model_validate({"command": "x", "stream": stream})

    def test_array_input_is_rejected(self):
        with pytest.raises(ValidationError):
            PipelineStep.model_validate({"command": "x", "input": []})


class TestPipelineRequest:
    """Tests for PipelineRequest type."""

    def test_basic_request(self):
        request = PipelineRequest(
            steps=[
                PipelineStep(command="user-get", input={"id": 123}),
                PipelineStep(command="order-list", input={"userId": "$prev.id"}),
            ]
        )
        assert len(request.steps) == 2
        assert request.options is None
        assert request.input is None

    def test_request_with_options(self):
        request = PipelineRequest(
            steps=[PipelineStep(command="test")],
            options=PipelineOptions(continue_on_failure=True, timeout_ms=5000),
        )
        assert request.options.continue_on_failure is True
        assert request.options.timeout_ms == 5000

    def test_request_with_input(self):
        request = PipelineRequest(
            steps=[PipelineStep(command="test", input={"param": "$input.userId"})],
            input={"userId": 456},
        )
        assert request.input == {"userId": 456}

    @pytest.mark.parametrize(
        "options",
        [
            {"continueOnFailure": "false"},
            {"parallel": 1},
            {"timeoutMs": True},
            {"timeoutMs": "50"},
            {"timeoutMs": -5},
            {"onProgress": 1},
        ],
    )
    def test_options_are_not_coerced(self, options):
        with pytest.raises(ValidationError):
            PipelineOptions.model_validate(options)

    @pytest.mark.parametrize(
        ("payload", "path"),
        [
            ({"id": None, "steps": []}, ("id",)),
            ({"steps": [], "options": None}, ("options",)),
            ({"steps": [], "options": {"timeoutMs": None}}, ("options", "timeoutMs")),
            ({"steps": [{"command": "x", "as": None}]}, ("steps", 0, "as")),
            ({"steps": [{"command": "x", "input": None}]}, ("steps", 0, "input")),
            ({"steps": [{"command": "x", "when": None}]}, ("steps", 0, "when")),
            ({"steps": [{"command": "x", "stream": None}]}, ("steps", 0, "stream")),
        ],
    )
    def test_null_is_rejected_in_a_wire_envelope(self, payload, path):
        # As in TypeScript's isPipelineRequest: omit an optional field, never send null.
        with pytest.raises(ValidationError) as caught:
            PipelineRequest.model_validate(payload, context=WIRE_ENVELOPE)
        assert caught.value.errors()[0]["loc"] == path

    def test_null_request_input_is_accepted_in_a_wire_envelope(self):
        request = PipelineRequest.model_validate(
            {"steps": [], "input": None}, context=WIRE_ENVELOPE
        )
        assert request.input is None

    def test_python_callers_may_pass_none(self):
        request = PipelineRequest(
            id=None,
            steps=[PipelineStep(command="x", input=None, as_=None, when=None, stream=None)],
            options=None,
        )
        assert request.steps[0].as_ is None
        assert create_pipeline([PipelineStep(command="x")]).options is None


# ═══════════════════════════════════════════════════════════════════════════════
# TYPE GUARD TESTS
# ═══════════════════════════════════════════════════════════════════════════════


class TestTypeGuards:
    """Tests for type guard functions."""

    def test_is_pipeline_request_with_object(self):
        request = PipelineRequest(steps=[PipelineStep(command="test")])
        assert is_pipeline_request(request) is True

    def test_is_pipeline_request_with_dict(self):
        assert is_pipeline_request({"steps": [{"command": "test"}]}) is True
        assert is_pipeline_request({"data": "not a request"}) is False
        assert is_pipeline_request({"steps": "not a list"}) is False

    def test_is_pipeline_step_with_object(self):
        step = PipelineStep(command="test")
        assert is_pipeline_step(step) is True

    def test_is_pipeline_step_with_dict(self):
        assert is_pipeline_step({"command": "test"}) is True
        assert is_pipeline_step({"name": "not a step"}) is False

    def test_is_pipeline_result_with_object(self):
        result = PipelineResult(
            data={"test": True},
            metadata=PipelineMetadata(),
            steps=[],
        )
        assert is_pipeline_result(result) is True

    def test_is_pipeline_result_with_dict(self):
        assert is_pipeline_result({"data": {}, "metadata": {}, "steps": []}) is True
        assert is_pipeline_result({"only_data": {}}) is False

    def test_is_pipeline_condition(self):
        assert is_pipeline_condition({"$exists": "$prev.id"}) is True
        assert is_pipeline_condition({"$eq": ["$prev.type", "admin"]}) is True
        assert is_pipeline_condition({"$and": [{"$exists": "$prev.id"}]}) is True
        assert is_pipeline_condition({"random": "data"}) is False
        assert is_pipeline_condition({"$exists": "x", "$eq": ["y", 1]}) is False


# ═══════════════════════════════════════════════════════════════════════════════
# VARIABLE RESOLUTION TESTS
# ═══════════════════════════════════════════════════════════════════════════════


class TestGetNestedValue:
    """Tests for get_nested_value function."""

    def test_simple_path(self):
        obj = {"user": {"name": "Alice"}}
        assert get_nested_value(obj, "user.name") == "Alice"

    def test_array_index(self):
        obj = {"items": [1, 2, 3]}
        assert get_nested_value(obj, "items[1]") == 2

    def test_missing_path(self):
        obj = {"user": {"name": "Alice"}}
        assert get_nested_value(obj, "user.email") is None
        assert get_nested_value(obj, "missing.path") is None

    def test_none_object(self):
        assert get_nested_value(None, "any.path") is None

    def test_nested_array_access(self):
        obj = {"data": {"items": [{"id": 1}, {"id": 2}]}}
        assert get_nested_value(obj, "data.items[0].id") == 1


class TestResolveVariable:
    """Tests for resolve_variable function."""

    def test_non_variable_returns_as_is(self):
        context = PipelineContext()
        assert resolve_variable("plain string", context) == "plain string"

    def test_prev_variable(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"id": 123, "name": "Test"},
            )
        )
        assert resolve_variable("$prev", context) == {"id": 123, "name": "Test"}
        assert resolve_variable("$prev.id", context) == 123
        assert resolve_variable("$prev.name", context) == "Test"

    def test_first_variable(self):
        context = PipelineContext(
            steps=[
                StepResult(
                    index=0,
                    command="first",
                    status=StepStatus.SUCCESS,
                    data={"value": "first-value"},
                ),
                StepResult(
                    index=1,
                    command="second",
                    status=StepStatus.SUCCESS,
                    data={"value": "second-value"},
                ),
            ]
        )
        assert resolve_variable("$first", context) == {"value": "first-value"}
        assert resolve_variable("$first.value", context) == "first-value"

    def test_input_variable(self):
        context = PipelineContext(pipeline_input={"userId": 456, "action": "create"})
        assert resolve_variable("$input", context) == {"userId": 456, "action": "create"}
        assert resolve_variable("$input.userId", context) == 456

    def test_steps_index_variable(self):
        context = PipelineContext(
            steps=[
                StepResult(
                    index=0,
                    command="step0",
                    status=StepStatus.SUCCESS,
                    data={"x": 10},
                ),
                StepResult(
                    index=1,
                    command="step1",
                    status=StepStatus.SUCCESS,
                    data={"y": 20},
                ),
            ]
        )
        assert resolve_variable("$steps[0]", context) == {"x": 10}
        assert resolve_variable("$steps[1].y", context) == 20

    def test_steps_alias_variable(self):
        context = PipelineContext(
            steps=[
                StepResult(
                    index=0,
                    alias="user",
                    command="user-get",
                    status=StepStatus.SUCCESS,
                    data={"id": 1, "name": "Alice"},
                ),
            ]
        )
        assert resolve_variable("$steps.user", context) == {"id": 1, "name": "Alice"}
        assert resolve_variable("$steps.user.name", context) == "Alice"


class TestResolveVariables:
    """Tests for resolve_variables function."""

    def test_resolve_in_dict(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"id": 123},
            )
        )
        result = resolve_variables(
            {"userId": "$prev.id", "active": True},
            context,
        )
        assert result == {"userId": 123, "active": True}

    def test_resolve_in_list(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"ids": [1, 2, 3]},
            )
        )
        result = resolve_variables(["$prev.ids", "static"], context)
        assert result == [[1, 2, 3], "static"]

    def test_nested_resolution(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"user": {"id": 1}},
            )
        )
        result = resolve_variables(
            {"data": {"userId": "$prev.user.id"}},
            context,
        )
        assert result == {"data": {"userId": 1}}


# ═══════════════════════════════════════════════════════════════════════════════
# CONDITION EVALUATION TESTS
# ═══════════════════════════════════════════════════════════════════════════════


class TestEvaluateCondition:
    """Tests for evaluate_condition function."""

    def test_exists_condition_true(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"id": 123},
            )
        )
        assert evaluate_condition({"$exists": "$prev.id"}, context) is True

    def test_exists_condition_false(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"name": "test"},
            )
        )
        assert evaluate_condition({"$exists": "$prev.id"}, context) is False

    def test_eq_condition(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"type": "admin"},
            )
        )
        assert evaluate_condition({"$eq": ["$prev.type", "admin"]}, context) is True
        assert evaluate_condition({"$eq": ["$prev.type", "user"]}, context) is False

    def test_ne_condition(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"status": "active"},
            )
        )
        assert evaluate_condition({"$ne": ["$prev.status", "deleted"]}, context) is True
        assert evaluate_condition({"$ne": ["$prev.status", "active"]}, context) is False

    def test_numeric_conditions(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"count": 5},
            )
        )
        assert evaluate_condition({"$gt": ["$prev.count", 3]}, context) is True
        assert evaluate_condition({"$gt": ["$prev.count", 5]}, context) is False
        assert evaluate_condition({"$gte": ["$prev.count", 5]}, context) is True
        assert evaluate_condition({"$lt": ["$prev.count", 10]}, context) is True
        assert evaluate_condition({"$lte": ["$prev.count", 5]}, context) is True

    def test_and_condition(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"active": True, "count": 5},
            )
        )
        condition = {
            "$and": [
                {"$eq": ["$prev.active", True]},
                {"$gt": ["$prev.count", 0]},
            ]
        }
        assert evaluate_condition(condition, context) is True

    def test_or_condition(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"type": "guest"},
            )
        )
        condition = {
            "$or": [
                {"$eq": ["$prev.type", "admin"]},
                {"$eq": ["$prev.type", "guest"]},
            ]
        }
        assert evaluate_condition(condition, context) is True

    def test_not_condition(self):
        context = PipelineContext(
            previous_result=StepResult(
                index=0,
                command="test",
                status=StepStatus.SUCCESS,
                data={"deleted": False},
            )
        )
        condition = {"$not": {"$eq": ["$prev.deleted", True]}}
        assert evaluate_condition(condition, context) is True


# ═══════════════════════════════════════════════════════════════════════════════
# AGGREGATION TESTS
# ═══════════════════════════════════════════════════════════════════════════════


class TestAggregation:
    """Tests for aggregation helper functions."""

    def test_aggregate_confidence_weakest_link(self):
        steps = [
            StepResult(
                index=0,
                command="a",
                status=StepStatus.SUCCESS,
                metadata=ResultMetadata(confidence=0.95),
            ),
            StepResult(
                index=1,
                command="b",
                status=StepStatus.SUCCESS,
                metadata=ResultMetadata(confidence=0.87),
            ),
            StepResult(
                index=2,
                command="c",
                status=StepStatus.SUCCESS,
                metadata=ResultMetadata(confidence=0.99),
            ),
        ]
        assert aggregate_pipeline_confidence(steps) == 0.87

    def test_aggregate_confidence_skips_failures(self):
        steps = [
            StepResult(
                index=0,
                command="a",
                status=StepStatus.SUCCESS,
                metadata=ResultMetadata(confidence=0.9),
            ),
            StepResult(
                index=1,
                command="b",
                status=StepStatus.FAILURE,
                metadata=ResultMetadata(confidence=0.5),
            ),
        ]
        assert aggregate_pipeline_confidence(steps) == 0.9

    def test_aggregate_confidence_empty(self):
        assert aggregate_pipeline_confidence([]) == 0.0

    def test_aggregate_reasoning(self):
        steps = [
            StepResult(
                index=0,
                command="fetch",
                status=StepStatus.SUCCESS,
                metadata=ResultMetadata(reasoning="Used cache"),
            ),
            StepResult(
                index=1,
                command="transform",
                status=StepStatus.SUCCESS,
                metadata=ResultMetadata(reasoning="Applied normalization"),
            ),
        ]
        reasoning = aggregate_pipeline_reasoning(steps)
        assert len(reasoning) == 2
        assert reasoning[0].command == "fetch"
        assert reasoning[0].reasoning == "Used cache"

    def test_aggregate_warnings(self):
        steps = [
            StepResult(
                index=0,
                alias="step1",
                command="test",
                status=StepStatus.SUCCESS,
                metadata=ResultMetadata(
                    warnings=[
                        Warning(code="DEPRECATED", message="API deprecated"),
                    ]
                ),
            ),
        ]
        warnings = aggregate_pipeline_warnings(steps)
        assert len(warnings) == 1
        assert warnings[0].code == "DEPRECATED"
        assert warnings[0].step_index == 0
        assert warnings[0].step_alias == "step1"

    def test_aggregate_sources(self):
        steps = [
            StepResult(
                index=0,
                command="fetch",
                status=StepStatus.SUCCESS,
                metadata=ResultMetadata(
                    sources=[
                        Source(type="api", id="api-1", title="User API"),
                    ]
                ),
            ),
        ]
        sources = aggregate_pipeline_sources(steps)
        assert len(sources) == 1
        assert sources[0].type == "api"
        assert sources[0].step_index == 0

    def test_build_confidence_breakdown(self):
        step_defs = [
            PipelineStep(command="a", **{"as": "step_a"}),
            PipelineStep(command="b"),
        ]
        steps = [
            StepResult(
                index=0,
                command="a",
                status=StepStatus.SUCCESS,
                metadata=ResultMetadata(confidence=0.95, reasoning="High confidence"),
            ),
            StepResult(
                index=1,
                command="b",
                status=StepStatus.SUCCESS,
                metadata=ResultMetadata(confidence=0.8),
            ),
        ]
        breakdown = build_confidence_breakdown(steps, step_defs)
        assert len(breakdown) == 2
        assert breakdown[0].alias == "step_a"
        assert breakdown[0].confidence == 0.95
        assert breakdown[0].reasoning == "High confidence"


# ═══════════════════════════════════════════════════════════════════════════════
# PIPELINE EXECUTION TESTS
# ═══════════════════════════════════════════════════════════════════════════════


class TestExecutePipeline:
    """Tests for execute_pipeline function."""

    @pytest.mark.asyncio
    async def test_simple_pipeline(self):
        """Test a basic two-step pipeline."""
        call_log = []

        async def mock_executor(command: str, input: dict):
            call_log.append((command, input))
            if command == "user-get":
                return success({"id": 123, "name": "Alice"})
            if command == "order-list":
                return success([{"orderId": 1}, {"orderId": 2}])
            return error("UNKNOWN", f"Unknown command: {command}")

        request = PipelineRequest(
            steps=[
                PipelineStep(command="user-get", input={"id": 123}, as_="user"),
                PipelineStep(command="order-list", input={"userId": "$prev.id"}),
            ]
        )

        result = await execute_pipeline(request, mock_executor)

        assert len(call_log) == 2
        assert call_log[0] == ("user-get", {"id": 123})
        assert call_log[1] == ("order-list", {"userId": 123})
        assert result.data == [{"orderId": 1}, {"orderId": 2}]
        assert result.metadata.completed_steps == 2
        assert result.metadata.total_steps == 2

    @pytest.mark.asyncio
    async def test_pipeline_with_failure(self):
        """Test pipeline stops on failure by default."""
        call_log = []

        async def mock_executor(command: str, input: dict):
            call_log.append(command)
            if command == "step1":
                return success({"value": 1})
            if command == "step2":
                return error("FAILED", "Step 2 failed")
            if command == "step3":
                return success({"value": 3})
            return error("UNKNOWN", "Unknown command")

        request = PipelineRequest(
            steps=[
                PipelineStep(command="step1"),
                PipelineStep(command="step2"),
                PipelineStep(command="step3"),
            ]
        )

        result = await execute_pipeline(request, mock_executor)

        assert call_log == ["step1", "step2"]  # step3 was not called
        assert result.steps[0].status == StepStatus.SUCCESS
        assert result.steps[1].status == StepStatus.FAILURE
        assert result.steps[2].status == StepStatus.SKIPPED
        assert result.metadata.completed_steps == 1

    @pytest.mark.asyncio
    async def test_pipeline_continue_on_failure(self):
        """Test pipeline continues when continue_on_failure is set."""
        call_log = []

        async def mock_executor(command: str, input: dict):
            call_log.append(command)
            if command == "step1":
                return success({"value": 1})
            if command == "step2":
                return error("FAILED", "Step 2 failed")
            if command == "step3":
                return success({"value": 3})
            return error("UNKNOWN", "Unknown command")

        request = PipelineRequest(
            steps=[
                PipelineStep(command="step1"),
                PipelineStep(command="step2"),
                PipelineStep(command="step3"),
            ],
            options=PipelineOptions(continue_on_failure=True),
        )

        result = await execute_pipeline(request, mock_executor)

        assert call_log == ["step1", "step2", "step3"]  # all steps called
        assert result.data == {"value": 3}  # last successful step's data
        assert result.metadata.completed_steps == 2  # step1 and step3 succeeded

    @pytest.mark.asyncio
    async def test_pipeline_with_conditional_step(self):
        """Test conditional step execution."""
        call_log = []

        async def mock_executor(command: str, input: dict):
            call_log.append(command)
            if command == "check-premium":
                return success({"isPremium": False})
            if command == "apply-discount":
                return success({"discount": 0.1})
            if command == "calculate-total":
                return success({"total": 100})
            return error("UNKNOWN", "Unknown command")

        request = PipelineRequest(
            steps=[
                PipelineStep(command="check-premium", as_="premium"),
                PipelineStep(
                    command="apply-discount",
                    when={"$eq": ["$prev.isPremium", True]},
                ),
                PipelineStep(command="calculate-total"),
            ]
        )

        result = await execute_pipeline(request, mock_executor)

        # apply-discount should be skipped because isPremium is False
        assert call_log == ["check-premium", "calculate-total"]
        assert result.steps[1].status == StepStatus.SKIPPED
        assert result.data == {"total": 100}

    @pytest.mark.asyncio
    async def test_pipeline_with_alias_reference(self):
        """Test referencing previous steps by alias."""
        call_log = []

        async def mock_executor(command: str, input: dict):
            call_log.append((command, input))
            if command == "get-user":
                return success({"id": 1, "name": "Alice"})
            if command == "get-preferences":
                return success({"theme": "dark"})
            if command == "combine":
                return success(input)
            return error("UNKNOWN", "Unknown command")

        request = PipelineRequest(
            steps=[
                PipelineStep(command="get-user", as_="user"),
                PipelineStep(command="get-preferences", as_="prefs"),
                PipelineStep(
                    command="combine",
                    input={
                        "userName": "$steps.user.name",
                        "theme": "$steps.prefs.theme",
                    },
                ),
            ]
        )

        result = await execute_pipeline(request, mock_executor)

        assert result.data == {"userName": "Alice", "theme": "dark"}

    @pytest.mark.asyncio
    async def test_pipeline_with_input(self):
        """Test using pipeline input in steps."""
        call_log = []

        async def mock_executor(command: str, input: dict):
            call_log.append((command, input))
            return success(input)

        request = PipelineRequest(
            steps=[
                PipelineStep(
                    command="process",
                    input={"userId": "$input.userId", "action": "$input.action"},
                ),
            ],
            input={"userId": 999, "action": "create"},
        )

        await execute_pipeline(request, mock_executor)

        assert call_log[0] == ("process", {"userId": 999, "action": "create"})

    @pytest.mark.asyncio
    async def test_pipeline_metadata_aggregation(self):
        """Test that metadata is properly aggregated."""

        async def mock_executor(command: str, input: dict):
            if command == "step1":
                return success(
                    {"value": 1},
                    confidence=0.95,
                    reasoning="Step 1 reasoning",
                )
            if command == "step2":
                return success(
                    {"value": 2},
                    confidence=0.87,
                    reasoning="Step 2 reasoning",
                )
            return error("UNKNOWN", "Unknown command")

        request = PipelineRequest(
            steps=[
                PipelineStep(command="step1"),
                PipelineStep(command="step2"),
            ]
        )

        result = await execute_pipeline(request, mock_executor)

        # Confidence should be minimum (weakest link)
        assert result.metadata.confidence == 0.87
        assert len(result.metadata.confidence_breakdown) == 2
        assert len(result.metadata.reasoning_steps) == 2

    @pytest.mark.asyncio
    async def test_pipeline_timeout_interrupts_current_step(self):
        cancelled = False

        async def slow_executor(command: str, input: dict):
            nonlocal cancelled
            try:
                await asyncio.sleep(1)
            except asyncio.CancelledError:
                cancelled = True
                raise
            return success({"late": True})

        result = await execute_pipeline(
            PipelineRequest(
                steps=[PipelineStep(command="slow-step")],
                options=PipelineOptions(timeout_ms=5),
            ),
            slow_executor,
        )

        assert cancelled is True
        assert result.steps[0].error.code == "PIPELINE_TIMEOUT"

    @pytest.mark.asyncio
    async def test_parallel_pipeline_rejected_before_execution(self):
        calls = 0

        async def executor(command: str, input: dict):
            nonlocal calls
            calls += 1
            return success({})

        result = await execute_pipeline(
            PipelineRequest(
                steps=[PipelineStep(command="never-run")],
                options=PipelineOptions(parallel=True),
            ),
            executor,
        )

        assert calls == 0
        assert result.steps[0].error.code == "UNSUPPORTED_OPTION"

    @pytest.mark.asyncio
    async def test_streaming_step_rejected_before_execution(self):
        """A step with stream: true fails with UNSUPPORTED_OPTION, as in TypeScript."""
        calls = 0

        async def executor(command: str, input: dict):
            nonlocal calls
            calls += 1
            return success({})

        result = await execute_pipeline(
            PipelineRequest.model_validate(
                {
                    "steps": [
                        {"command": "one", "as": "first"},
                        {"command": "two", "stream": True},
                        {"command": "three", "stream": True},
                    ]
                }
            ),
            executor,
        )

        assert calls == 0
        assert [step.status for step in result.steps] == [
            StepStatus.SKIPPED,
            StepStatus.FAILURE,
            StepStatus.SKIPPED,
        ]
        assert result.steps[0].index == 0
        assert result.steps[0].alias == "first"
        assert result.steps[0].command == "one"
        assert result.steps[0].error is None
        error = result.steps[1].error
        assert error.code == "UNSUPPORTED_OPTION"
        assert error.message == (
            "Streaming pipeline steps are not supported (step 1 sets stream: true)"
        )
        assert error.suggestion.startswith("Remove stream or set it to false")
        assert result.steps[2].error is None
        assert result.data is None
        assert result.metadata.completed_steps == 0
        assert result.metadata.total_steps == 3

    @pytest.mark.asyncio
    async def test_stream_false_is_accepted(self):
        result = await execute_pipeline(
            PipelineRequest(steps=[PipelineStep(command="one", stream=False)]),
            lambda command, input: _async_value(success([1, 2])),
        )

        assert result.steps[0].status == StepStatus.SUCCESS
        assert result.data == [1, 2]

    @pytest.mark.asyncio
    async def test_parallel_is_blamed_on_step_zero_even_when_a_step_streams(self):
        result = await execute_pipeline(
            PipelineRequest(
                steps=[PipelineStep(command="one"), PipelineStep(command="two", stream=True)],
                options=PipelineOptions(parallel=True),
            ),
            lambda command, input: _async_value(success({})),
        )

        assert result.steps[0].error.message == "Parallel pipeline execution is not supported"
        assert result.steps[1].status == StepStatus.SKIPPED


async def _async_value(value):
    return value


# ═══════════════════════════════════════════════════════════════════════════════
# HELPER FUNCTION TESTS
# ═══════════════════════════════════════════════════════════════════════════════


class TestCreatePipeline:
    """Tests for create_pipeline helper function."""

    def test_create_simple_pipeline(self):
        pipeline = create_pipeline(
            steps=[
                PipelineStep(command="a"),
                PipelineStep(command="b"),
            ]
        )
        assert len(pipeline.steps) == 2
        assert pipeline.options is None

    def test_create_pipeline_with_options(self):
        pipeline = create_pipeline(
            steps=[PipelineStep(command="test")],
            options=PipelineOptions(timeout_ms=10000),
        )
        assert pipeline.options.timeout_ms == 10000

    def test_create_pipeline_with_input(self):
        pipeline = create_pipeline(
            steps=[PipelineStep(command="test")],
            input={"key": "value"},
        )
        assert pipeline.input == {"key": "value"}


# ═══════════════════════════════════════════════════════════════════════════════
# REQUESTED STEP INSPECTION (packages/core/README.md EXAMPLES & VECTORS)
# ═══════════════════════════════════════════════════════════════════════════════


def _assert_exact_value(actual: Any, expected: Any) -> None:
    assert type(actual) is type(expected)
    assert actual == expected


def _check_requested_step(
    result: PipelineResult[Any],
    alias: str,
    command: str,
) -> dict[str, Any]:
    has_last_successful = "data" in result.model_fields_set
    rejection_error = (
        result.steps[0].error if result.steps and result.steps[0].index == -1 else None
    )
    step = next((s for s in result.steps if s.alias == alias), None)
    if step is None or step.command != command:
        return {
            "outcome": "missing",
            "rejection_error": rejection_error,
            "has_last_successful_data": has_last_successful,
            "last_successful_data": result.data,
        }
    if step.status == StepStatus.SUCCESS:
        return {
            "outcome": "success",
            "has_data": "data" in step.model_fields_set,
            "data": step.data,
        }
    if step.status == StepStatus.SKIPPED:
        return {
            "outcome": "skipped",
            "error": step.error,
            "has_last_successful_data": has_last_successful,
            "last_successful_data": result.data,
        }
    if step.status == StepStatus.FAILURE:
        return {
            "outcome": "failed",
            "error": step.error,
            "has_last_successful_data": has_last_successful,
            "last_successful_data": result.data,
        }
    return {
        "outcome": "missing",
        "rejection_error": rejection_error,
        "has_last_successful_data": has_last_successful,
        "last_successful_data": result.data,
    }


def _make_invoice_stub(
    items: list[dict[str, str]],
    invoice_result: CommandResult[Any] | None = None,
):
    calls: list[dict[str, Any]] = []

    async def stub(name: str, input: dict[str, Any]) -> CommandResult[Any]:
        calls.append({"command": name, "input": input})
        if name == "user-get":
            return success({"id": "u-1", "email": "ada@example.com"})
        if name == "order-list":
            return success({"items": items, "currency": input["currency"]})
        if name == "invoice-send":
            return invoice_result if invoice_result is not None else success({"sent": True})
        return error(
            "COMMAND_NOT_FOUND",
            f"Unknown command: {name}",
            suggestion="Check the step command name and try again",
        )

    return stub, calls


def _invoice_request() -> PipelineRequest:
    return PipelineRequest(
        input={"userId": "u-1"},
        steps=[
            PipelineStep(command="user-get", input={"id": "$input.userId"}, as_="user"),
            PipelineStep(command="order-list", input={"userId": "$prev.id", "currency": "$$USD"}),
            PipelineStep(
                command="invoice-send",
                input={"email": "$steps.user.email"},
                as_="invoice",
                when={"$exists": "$prev.items[0]"},
            ),
        ],
    )


class TestRequestedStepInspection:
    """Exercise the README conditional invoice-send examples and existing vectors."""

    @pytest.mark.asyncio
    async def test_reports_success_when_aliased_step_succeeds(self):
        stub, calls = _make_invoice_stub(items=[{"id": "ord-1"}])
        result = await execute_pipeline(_invoice_request(), stub)

        assert calls == [
            {"command": "user-get", "input": {"id": "u-1"}},
            {"command": "order-list", "input": {"userId": "u-1", "currency": "$USD"}},
            {"command": "invoice-send", "input": {"email": "ada@example.com"}},
        ]
        assert result.metadata.confidence == 1.0
        assert result.metadata.completed_steps == 3
        assert _check_requested_step(result, "invoice", "invoice-send") == {
            "outcome": "success",
            "has_data": True,
            "data": {"sent": True},
        }

    @pytest.mark.asyncio
    async def test_distinguishes_skipped_step_with_retained_previous_data_and_confidence_one(self):
        stub, calls = _make_invoice_stub(items=[])
        result = await execute_pipeline(_invoice_request(), stub)

        assert [c["command"] for c in calls] == ["user-get", "order-list"]
        assert result.data == {"items": [], "currency": "$USD"}
        assert result.metadata.confidence == 1.0
        assert result.metadata.completed_steps == 2
        assert result.metadata.total_steps == 3
        assert _check_requested_step(result, "invoice", "invoice-send") == {
            "outcome": "skipped",
            "error": None,
            "has_last_successful_data": True,
            "last_successful_data": {"items": [], "currency": "$USD"},
        }

    @pytest.mark.asyncio
    async def test_distinguishes_failed_step_with_retained_previous_data_and_confidence_one(self):
        delivery_failure = error(
            "INVOICE_DELIVERY_FAILED",
            "Mailbox temporarily unavailable",
            suggestion="Retry invoice-send once mail delivery recovers",
            retryable=True,
        )
        stub, _ = _make_invoice_stub(items=[{"id": "ord-1"}], invoice_result=delivery_failure)
        result = await execute_pipeline(_invoice_request(), stub)

        assert result.data == {"items": [{"id": "ord-1"}], "currency": "$USD"}
        assert result.metadata.confidence == 1.0
        assert result.metadata.completed_steps == 2
        assert result.metadata.total_steps == 3
        checked = _check_requested_step(result, "invoice", "invoice-send")
        assert checked["outcome"] == "failed"
        assert checked["error"] is not None
        assert checked["error"].code == "INVOICE_DELIVERY_FAILED"
        assert checked["error"].suggestion == "Retry invoice-send once mail delivery recovers"
        assert checked["has_last_successful_data"] is True
        assert checked["last_successful_data"] == {"items": [{"id": "ord-1"}], "currency": "$USD"}

    @pytest.mark.asyncio
    async def test_reports_missing_for_absent_alias_command_mismatch_and_rejected_envelope(self):
        from afd.server import create_server

        stub, _ = _make_invoice_stub(items=[{"id": "ord-1"}])
        result = await execute_pipeline(_invoice_request(), stub)

        assert _check_requested_step(result, "nonexistent", "invoice-send") == {
            "outcome": "missing",
            "rejection_error": None,
            "has_last_successful_data": True,
            "last_successful_data": {"sent": True},
        }
        assert _check_requested_step(result, "user", "invoice-send") == {
            "outcome": "missing",
            "rejection_error": None,
            "has_last_successful_data": True,
            "last_successful_data": {"sent": True},
        }

        batch_controls = load_vectors("batch-controls.json")
        blank_command = next(
            entry
            for entry in batch_controls["pipeline"]
            if entry["name"] == "invalid envelope: a blank command name; no step runs"
        )
        server = create_server("requested-step-missing")
        rejected = await server.call_tool("afd-pipe", blank_command["request"])
        assert isinstance(rejected, PipelineResult)
        assert rejected.steps[0].index == -1
        assert rejected.steps[0].command == ""
        checked_rejected = _check_requested_step(rejected, "invoice", "invoice-send")
        assert checked_rejected["outcome"] == "missing"
        assert checked_rejected["rejection_error"] is not None
        assert checked_rejected["rejection_error"].code == "INVALID_PIPELINE_REQUEST"
        assert checked_rejected["rejection_error"].suggestion is not None
        assert checked_rejected["has_last_successful_data"] is False
        assert checked_rejected["last_successful_data"] is None

    @pytest.mark.asyncio
    async def test_surfaces_timeout_error_on_skipped_step_and_later_success_in_result_data(self):
        async def timeout_stub(name: str, input: dict[str, Any]) -> CommandResult[Any]:
            if name == "order-list":
                return success({"items": [{"id": "ord-1"}]})
            if name == "slow-prepare":
                await asyncio.Event().wait()
                return success({"prepared": True})
            return success({"sent": True})

        timed_out = await execute_pipeline(
            PipelineRequest(
                steps=[
                    PipelineStep(command="order-list"),
                    PipelineStep(command="slow-prepare"),
                    PipelineStep(command="invoice-send", as_="invoice"),
                ],
                options=PipelineOptions(timeout_ms=50),
            ),
            timeout_stub,
        )
        checked_timeout = _check_requested_step(timed_out, "invoice", "invoice-send")
        assert checked_timeout["outcome"] == "skipped"
        assert checked_timeout["error"] is not None
        assert checked_timeout["error"].code == "PIPELINE_TIMEOUT"
        assert checked_timeout["error"].retryable is True
        assert checked_timeout["has_last_successful_data"] is True
        assert checked_timeout["last_successful_data"] == {"items": [{"id": "ord-1"}]}

        async def continue_stub(name: str, input: dict[str, Any]) -> CommandResult[Any]:
            if name == "order-list":
                return success({"items": []})
            if name == "summary-build":
                return success({"summary": "no-items"})
            return success({"sent": True})

        continued = await execute_pipeline(
            PipelineRequest(
                steps=[
                    PipelineStep(command="order-list"),
                    PipelineStep(
                        command="invoice-send",
                        as_="invoice",
                        when={"$exists": "$prev.items[0]"},
                    ),
                    PipelineStep(command="summary-build"),
                ]
            ),
            continue_stub,
        )
        assert _check_requested_step(continued, "invoice", "invoice-send") == {
            "outcome": "skipped",
            "error": None,
            "has_last_successful_data": True,
            "last_successful_data": {"summary": "no-items"},
        }

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "value",
        [
            pytest.param(False, id="false"),
            pytest.param(0, id="zero"),
            pytest.param(None, id="explicit-null"),
        ],
    )
    async def test_preserves_falsy_and_explicit_null_data_on_success(self, value: Any):
        stub, _ = _make_invoice_stub(items=[{"id": "ord-1"}], invoice_result=success(value))
        result = await execute_pipeline(_invoice_request(), stub)

        checked = _check_requested_step(result, "invoice", "invoice-send")
        assert checked["outcome"] == "success"
        assert checked["has_data"] is True
        _assert_exact_value(checked["data"], value)

        wire = to_wire(result)
        assert "data" in wire["steps"][2]
        _assert_exact_value(wire["steps"][2]["data"], value)

        round_tripped = PipelineResult.model_validate(wire)
        checked_wire = _check_requested_step(round_tripped, "invoice", "invoice-send")
        assert checked_wire["outcome"] == "success"
        assert checked_wire["has_data"] is True
        _assert_exact_value(checked_wire["data"], value)

    @pytest.mark.asyncio
    async def test_distinguishes_omitted_void_data_from_explicit_null(self):
        stub, _ = _make_invoice_stub(
            items=[{"id": "ord-1"}],
            invoice_result=CommandResult(success=True),
        )
        result = await execute_pipeline(_invoice_request(), stub)

        assert _check_requested_step(result, "invoice", "invoice-send") == {
            "outcome": "success",
            "has_data": False,
            "data": None,
        }
        wire = to_wire(result)
        assert "data" not in wire["steps"][2]
        round_tripped = PipelineResult.model_validate(wire)
        assert _check_requested_step(round_tripped, "invoice", "invoice-send") == {
            "outcome": "success",
            "has_data": False,
            "data": None,
        }

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "first_value",
        [
            pytest.param({"ready": False}, id="object"),
            pytest.param(False, id="false"),
            pytest.param(0, id="zero"),
            pytest.param(None, id="explicit-null"),
        ],
    )
    async def test_retains_previous_successful_answer_when_second_step_is_skipped_or_fails(
        self, first_value: Any
    ):
        async def skip_stub(name: str, input: dict[str, Any]) -> CommandResult[Any]:
            if name == "check-ready":
                return success(first_value)
            return success({"sent": True})

        skipped_result = await execute_pipeline(
            PipelineRequest(
                steps=[
                    PipelineStep(command="check-ready", as_="ready"),
                    PipelineStep(
                        command="invoice-send",
                        as_="invoice",
                        when={"$eq": ["$prev", "run-now"]},
                    ),
                ]
            ),
            skip_stub,
        )
        assert skipped_result.metadata.confidence == 1.0
        skipped_checked = _check_requested_step(skipped_result, "invoice", "invoice-send")
        assert skipped_checked["outcome"] == "skipped"
        assert skipped_checked["error"] is None
        assert skipped_checked["has_last_successful_data"] is True
        _assert_exact_value(skipped_checked["last_successful_data"], first_value)

        async def fail_stub(name: str, input: dict[str, Any]) -> CommandResult[Any]:
            if name == "check-ready":
                return success(first_value)
            return error(
                "INVOICE_DELIVERY_FAILED",
                "Delivery failed",
                suggestion="Retry invoice-send",
            )

        failed_result = await execute_pipeline(
            PipelineRequest(
                steps=[
                    PipelineStep(command="check-ready", as_="ready"),
                    PipelineStep(command="invoice-send", as_="invoice"),
                ]
            ),
            fail_stub,
        )
        assert failed_result.metadata.confidence == 1.0
        failed_checked = _check_requested_step(failed_result, "invoice", "invoice-send")
        assert failed_checked["outcome"] == "failed"
        assert failed_checked["error"] is not None
        assert failed_checked["error"].code == "INVOICE_DELIVERY_FAILED"
        assert failed_checked["has_last_successful_data"] is True
        _assert_exact_value(failed_checked["last_successful_data"], first_value)

    def test_matches_existing_pipeline_variables_vector_fixtures(self):
        vectors = load_vectors("pipeline-variables.json")
        steps = [
            StepResult.model_validate(
                {
                    **step,
                    "command": f"step-{step['index']}",
                    "executionTimeMs": 0,
                }
            )
            for step in vectors["context"]["steps"]
        ]
        fixture_result = PipelineResult(
            metadata=PipelineMetadata(
                confidence=1.0,
                completed_steps=4,
                total_steps=len(steps),
            ),
            steps=steps,
        )

        assert _check_requested_step(fixture_result, "empty", "step-3") == {
            "outcome": "success",
            "has_data": True,
            "data": None,
        }
        assert _check_requested_step(fixture_result, "none", "step-4") == {
            "outcome": "success",
            "has_data": False,
            "data": None,
        }
        assert _check_requested_step(fixture_result, "broken", "step-1") == {
            "outcome": "failed",
            "error": None,
            "has_last_successful_data": False,
            "last_successful_data": None,
        }
