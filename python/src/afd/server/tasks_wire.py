"""MCP Tasks wire helpers, protocol errors, and lazy ``mcp_types`` models."""

from __future__ import annotations

import copy
import json
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal

from afd.core.errors import CommandError, ErrorCodes, Recovery
from afd.core.result import failure
from afd.core.similarity import truncate_name
from afd.server.auth_view import ScopeView, insufficient_scope_scopes
from afd.server.session_context import is_modern_protocol
from afd.server.tasks import (
    TASKS_EXTENSION_ID,
    TaskChange,
    TaskCompletedChange,
    TaskFailedChange,
    TaskRecord,
    TaskRpcError,
    TaskStatus,
    task_tool_result,
)
from afd.server.tasks_input_runner import StopReason, StopStage


@dataclass
class _CreatedTaskSentinel:
    """Returned through the tool router when ``tools/call`` started an MCP task."""

    wire_result: Any


@dataclass
class _TaskCallSlot:
    """Per-request slot shared between ``TasksExtension.intercept_tool_call`` and ``TaskRuntime``."""

    request_context: Any
    created_task: Any = None


_TASK_CALL_SLOT: ContextVar[_TaskCallSlot | None] = ContextVar("afd_task_call_slot", default=None)


@contextmanager
def bind_task_slot(slot: _TaskCallSlot | None) -> Iterator[None]:
    token = _TASK_CALL_SLOT.set(slot)
    try:
        yield
    finally:
        _TASK_CALL_SLOT.reset(token)


def current_task_slot() -> _TaskCallSlot | None:
    return _TASK_CALL_SLOT.get()


def is_created_task_sentinel(value: Any) -> bool:
    return isinstance(value, _CreatedTaskSentinel)


# ═══════════════════════════════════════════════════════════════════════════════
# WIRE HELPERS & PROTOCOL ERRORS
# ═══════════════════════════════════════════════════════════════════════════════


def iso_timestamp(ms: int) -> str:
    """Format epoch milliseconds as UTC ISO-8601 with millisecond precision (``...Z``)."""
    seconds, millis = divmod(int(ms), 1000)
    dt = datetime.fromtimestamp(seconds, tz=UTC)
    return f"{dt.strftime('%Y-%m-%dT%H:%M:%S')}.{millis:03d}Z"


def _request_client_capabilities(request_context: Any) -> Any:
    """Extract client capabilities from a request's ``_meta`` (MCP 2026-07-28), falling back to
    session capabilities only when the request did not carry ``_meta`` capabilities."""
    if request_context is None:
        return None
    params = getattr(request_context, "params", None)
    if isinstance(params, Mapping):
        meta = params.get("_meta")
        if isinstance(meta, Mapping) and "io.modelcontextprotocol/clientCapabilities" in meta:
            return meta.get("io.modelcontextprotocol/clientCapabilities")
    session = getattr(request_context, "session", None)
    return getattr(session, "client_capabilities", None) if session is not None else None


def request_declares_tasks(request_context: Any) -> bool:
    """Whether ``request_context`` is an MCP 2026-07-28 request declaring the Tasks extension.

    A 2025-era request never does, whatever its session declared at ``initialize``.
    """
    if request_context is None:
        return False
    if not is_modern_protocol(getattr(request_context, "protocol_version", None)):
        return False
    params = getattr(request_context, "params", None)
    if isinstance(params, Mapping):
        meta = params.get("_meta")
        if isinstance(meta, Mapping):
            caps = meta.get("io.modelcontextprotocol/clientCapabilities")
            if isinstance(caps, Mapping):
                extensions = caps.get("extensions")
                return isinstance(extensions, Mapping) and isinstance(
                    extensions.get(TASKS_EXTENSION_ID), Mapping
                )
    session = getattr(request_context, "session", None)
    capabilities = getattr(session, "client_capabilities", None) if session is not None else None
    extensions = getattr(capabilities, "extensions", None) if capabilities is not None else None
    return isinstance(extensions, Mapping) and isinstance(
        extensions.get(TASKS_EXTENSION_ID), Mapping
    )


def missing_tasks_capability() -> Exception:
    """JSON-RPC ``-32021`` naming ``io.modelcontextprotocol/tasks``."""
    from mcp import MCPError
    from mcp_types import (
        MISSING_REQUIRED_CLIENT_CAPABILITY,
        ClientCapabilities,
        MissingRequiredClientCapabilityErrorData,
    )

    data = MissingRequiredClientCapabilityErrorData(
        required_capabilities=ClientCapabilities(extensions={TASKS_EXTENSION_ID: {}})
    ).model_dump(by_alias=True, mode="json", exclude_none=True)
    return MCPError(
        code=MISSING_REQUIRED_CLIENT_CAPABILITY,
        message=f"Client does not declare required capability: {TASKS_EXTENSION_ID}",
        data=data,
    )


def _method_not_found(method: str) -> Exception:
    from mcp import MCPError
    from mcp_types import METHOD_NOT_FOUND

    return MCPError(code=METHOD_NOT_FOUND, message="Method not found", data=method)


def _task_not_found() -> Exception:
    from mcp import MCPError
    from mcp_types import INVALID_PARAMS

    return MCPError(code=INVALID_PARAMS, message="Task not found")


def _internal_rpc_error() -> Exception:
    from mcp import MCPError
    from mcp_types import INTERNAL_ERROR

    return MCPError(code=INTERNAL_ERROR, message="Internal error")


def _internal_error_object() -> TaskRpcError:
    return TaskRpcError(code=-32603, message="Internal error")


def _insufficient_scope_rpc_error(view: ScopeView, forbidden: Sequence[str]) -> Exception:
    from mcp import MCPError
    from mcp_types import INVALID_REQUEST

    err = view.insufficient_scope(forbidden)
    return MCPError(
        code=INVALID_REQUEST,
        message=err.message,
        data={
            "code": err.code,
            "suggestion": err.suggestion,
            "scopes": insufficient_scope_scopes(err, forbidden),
            "retryable": False,
        },
    )


def _task_input_disabled_rpc_error() -> Exception:
    from mcp import MCPError
    from mcp_types import INVALID_REQUEST

    return MCPError(
        code=INVALID_REQUEST,
        message="This server process does not accept task input responses (tasks 1.0)",
        data={
            "code": ErrorCodes.UNSUPPORTED_OPTION,
            "suggestion": (
                "The answer was not recorded and the question remains outstanding. "
                "Route tasks/update to a server process configured for tasks 1.1, or enable "
                "TaskOptions.allow_input consistently across every process sharing this TaskStore."
            ),
            "retryable": False,
        },
    )


def task_limit_error() -> CommandError:
    return CommandError(
        code=ErrorCodes.RATE_LIMITED,
        message="The task could not start: a task limit was reached, so nothing ran",
        suggestion="Wait for one of your tasks to finish or expire, then call again.",
        retryable=True,
        recovery=Recovery(kind="retry"),
    )


def composite_task_error(tool: Literal["afd-batch", "afd-pipe"], command_name: str) -> CommandError:
    shown = truncate_name(command_name)
    return CommandError(
        code=(
            ErrorCodes.INVALID_BATCH_REQUEST
            if tool == "afd-batch"
            else ErrorCodes.INVALID_PIPELINE_REQUEST
        ),
        message=f"Command '{shown}' requires MCP Tasks and cannot run inside {tool}",
        suggestion=(
            f"Call '{shown}' directly or through afd-call on an MCP 2026-07-28 client "
            f"declaring {TASKS_EXTENSION_ID}"
        ),
        retryable=False,
    )


def unidentified_callers_error(command_name: str) -> CommandError:
    shown = truncate_name(command_name)
    return CommandError(
        code=ErrorCodes.UNAUTHORIZED,
        message=(
            f"Command '{shown}' runs only as a task, and this server cannot tell its callers "
            "apart, so it starts no task"
        ),
        suggestion=(
            "Nothing ran. The server's operator must configure authorization, or declare that "
            "the server's context hook identifies every caller; calling again will not help "
            "until then."
        ),
        retryable=False,
        recovery=Recovery(kind="external"),
    )


def due_task_stop(
    token_deadline_ms: int | None,
    ttl_deadline_ms: int,
    now_ms: int,
    run_deadline_ms: int | None = None,
) -> StopReason | None:
    """What deadline is due at ``now_ms``: token expiry first, then TTL, then optional run budget."""
    if token_deadline_ms is not None and now_ms >= token_deadline_ms:
        return "token-expired"
    if now_ms >= ttl_deadline_ms:
        return "ttl-ended"
    if run_deadline_ms is not None and now_ms >= run_deadline_ms:
        return "run-timeout"
    return None


def task_run_timeout_error(stage: StopStage, mutation: bool) -> CommandError:
    """Build ``TIMEOUT`` for a task whose run budget elapsed, retryable unless a mutation may have run."""
    if stage == "not-started":
        return CommandError(
            code=ErrorCodes.TIMEOUT,
            message="The task did not start before its run budget elapsed",
            suggestion=(
                "Nothing ran. Increase the task run budget or simplify the request and start it again."
            ),
            retryable=True,
            recovery=Recovery(kind="retry"),
        )
    return CommandError(
        code=ErrorCodes.TIMEOUT,
        message="The task stopped because its run budget elapsed",
        suggestion=(
            "The command may have made part of its change before it stopped: check its effect "
            "before starting it again."
            if mutation
            else "Simplify or narrow the request, or increase the task run budget, and start it again."
        ),
        retryable=not mutation,
        recovery=Recovery(kind="external"),
    )


def token_expired_error(stage: StopStage, mutation: bool) -> CommandError:
    """Build ``TASK_TOKEN_EXPIRED``, retryable unless a mutation may have started."""
    if stage == "not-started":
        message = "The task did not start: the access token that started it had expired"
        suggestion = "Nothing ran. Obtain a new access token and start the task again."
    elif stage == "running":
        message = "The task stopped because the access token that started it expired"
        suggestion = (
            "The command may have made part of its change before it stopped: check its effect, "
            "then start it again with a new access token if it is still needed."
            if mutation
            else "Obtain a new access token and start the task again."
        )
    else:
        message = (
            "The task finished after the access token that started it expired, so its result "
            "is not delivered"
        )
        suggestion = (
            "The command ran to the end and made its change: check its effect before starting "
            "it again with a new access token."
            if mutation
            else "Obtain a new access token and start the task again."
        )
    return CommandError(
        code=ErrorCodes.TASK_TOKEN_EXPIRED,
        message=message,
        suggestion=suggestion,
        retryable=stage == "not-started" or not mutation,
        recovery=Recovery(kind="external"),
    )


def completion_change(
    result: Any,
    max_result_bytes: int,
    at: int,
    ttl_ms: int | None = None,
    *,
    approval_refusal: bool = False,
) -> TaskChange:
    """Build a ``TaskCompletedChange`` (or ``TaskFailedChange`` / size-capped failure)."""
    try:
        tool_result = task_tool_result(result)
        serialized = json.dumps(tool_result)
    except Exception:
        return TaskFailedChange(error=_internal_error_object(), at=at, ttl_ms=ttl_ms)
    size = len(serialized.encode("utf-8"))
    if size <= max_result_bytes:
        return TaskCompletedChange(
            result=tool_result,
            at=at,
            ttl_ms=ttl_ms,
            approval_refusal=approval_refusal,
        )
    too_large = CommandError(
        code=ErrorCodes.INTERNAL_ERROR,
        message="The command ran, but its result is larger than this server keeps for a task",
        suggestion=(
            "The command ran: check its effect before running it again. For a read, ask for "
            "less (narrow the request or set an output budget)."
        ),
        details={"limitBytes": max_result_bytes, "actualBytes": size},
        retryable=False,
    )
    return TaskCompletedChange(
        result=task_tool_result(failure(too_large), is_error=True), at=at, ttl_ms=ttl_ms
    )


# ═══════════════════════════════════════════════════════════════════════════════
# WIRE MODELS (LAZY IMPORT OF OPTIONAL `mcp_types`)
# ═══════════════════════════════════════════════════════════════════════════════


_WIRE_MODELS: tuple[Any, ...] | None = None


def _get_wire_models() -> tuple[Any, Any, Any, Any]:
    global _WIRE_MODELS
    if _WIRE_MODELS is None:
        from mcp_types import RequestParams, Result
        from pydantic import ConfigDict, Field

        class TaskIdParams(RequestParams):
            model_config = ConfigDict(populate_by_name=True, extra="ignore")
            task_id: str = Field(alias="taskId")

        class UpdateTaskParams(RequestParams):
            model_config = ConfigDict(populate_by_name=True, extra="ignore")
            task_id: str = Field(alias="taskId")
            input_responses: dict[str, Any] | None = Field(default=None, alias="inputResponses")

        class WireCreateTaskResult(Result):
            model_config = ConfigDict(populate_by_name=True, extra="allow")
            result_type: Literal["task"] = Field(default="task", alias="resultType")
            task_id: str = Field(alias="taskId")
            status: Literal["working"] = "working"
            status_message: str | None = Field(default=None, alias="statusMessage")
            created_at: str = Field(alias="createdAt")
            last_updated_at: str = Field(alias="lastUpdatedAt")
            ttl_ms: int = Field(alias="ttlMs")
            poll_interval_ms: int = Field(alias="pollIntervalMs")

        class WireDetailedTask(Result):
            model_config = ConfigDict(populate_by_name=True, extra="allow")
            task_id: str = Field(alias="taskId")
            status: TaskStatus
            status_message: str | None = Field(default=None, alias="statusMessage")
            created_at: str = Field(alias="createdAt")
            last_updated_at: str = Field(alias="lastUpdatedAt")
            ttl_ms: int = Field(alias="ttlMs")
            poll_interval_ms: int = Field(alias="pollIntervalMs")
            input_requests: dict[str, Any] | None = Field(default=None, alias="inputRequests")
            result: dict[str, Any] | None = None
            error: dict[str, Any] | None = None

        _WIRE_MODELS = (TaskIdParams, UpdateTaskParams, WireCreateTaskResult, WireDetailedTask)
    return _WIRE_MODELS


def _wire_create_task(record: TaskRecord) -> Any:
    _, _, wire_create_task_result, _ = _get_wire_models()
    return wire_create_task_result(
        taskId=record.id,
        status="working",
        statusMessage=record.status_message,
        createdAt=iso_timestamp(record.created_at),
        lastUpdatedAt=iso_timestamp(record.last_updated_at),
        ttlMs=record.ttl_ms,
        pollIntervalMs=record.poll_interval_ms,
    )


def _wire_detailed_task(record: TaskRecord) -> Any:
    _, _, _, wire_detailed_task = _get_wire_models()
    input_requests_payload: dict[str, Any] | None = None
    result_payload: dict[str, Any] | None = None
    error_payload: dict[str, Any] | None = None
    if record.status == "input_required" and record.pending_input is not None:
        input_requests_payload = {
            record.pending_input.key: copy.deepcopy(record.pending_input.request)
        }
    elif record.status == "completed":
        result_payload = (
            copy.deepcopy(record.result)
            if record.result is not None
            else {"content": [], "isError": False}
        )
    elif record.status == "failed":
        error_payload = (
            record.error.to_wire()
            if record.error is not None
            else _internal_error_object().to_wire()
        )
    return wire_detailed_task(
        taskId=record.id,
        status=record.status,
        statusMessage=record.status_message,
        createdAt=iso_timestamp(record.created_at),
        lastUpdatedAt=iso_timestamp(record.last_updated_at),
        ttlMs=record.ttl_ms,
        pollIntervalMs=record.poll_interval_ms,
        inputRequests=input_requests_payload,
        result=result_payload,
        error=error_payload,
    )
