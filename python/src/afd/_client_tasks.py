"""Internal MCP Tasks polling and ``input_required`` elicitation loop for :class:`McpClient`."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import math
from collections.abc import Callable, Sequence
from typing import TYPE_CHECKING, Any

from afd.transports.base import JsonRpcError, TransportError
from afd.transports.http import _HttpBasedTransport
from afd.transports.streamable_http import (
    ElicitationHandler,
    ElicitationRequest,
    ElicitationResponse,
)

if TYPE_CHECKING:
    from afd.client import DetailedTask, McpClient, TaskInfo, TaskProgressCallback


def normalize_poll_interval(poll_interval_ms: int | None) -> float:
    if (
        isinstance(poll_interval_ms, (int, float))
        and not isinstance(poll_interval_ms, bool)
        and math.isfinite(poll_interval_ms)
        and poll_interval_ms > 0
    ):
        return max(0.01, poll_interval_ms / 1000.0)
    return 0.25


def parse_task_info(raw: dict[str, Any], task_info_cls: type[TaskInfo]) -> TaskInfo:
    raw_ttl = raw.get("ttlMs") if raw.get("ttlMs") is not None else raw.get("ttl_ms", 0)
    return task_info_cls(
        task_id=str(raw.get("taskId") or raw.get("task_id") or ""),
        status=raw.get("status", "working"),
        status_message=raw.get("statusMessage", raw.get("status_message")),
        created_at=str(raw.get("createdAt") or raw.get("created_at") or ""),
        last_updated_at=str(raw.get("lastUpdatedAt") or raw.get("last_updated_at") or ""),
        ttl_ms=int(raw_ttl if raw_ttl is not None else 0),
        poll_interval_ms=raw.get("pollIntervalMs", raw.get("poll_interval_ms")),
    )


def parse_detailed_task(
    raw: dict[str, Any],
    task_info_cls: type[TaskInfo],
    detailed_task_cls: type[DetailedTask],
) -> DetailedTask:
    base = parse_task_info(raw, task_info_cls)
    return detailed_task_cls(
        task_id=base.task_id,
        status=base.status,
        status_message=base.status_message,
        created_at=base.created_at,
        last_updated_at=base.last_updated_at,
        ttl_ms=base.ttl_ms,
        poll_interval_ms=base.poll_interval_ms,
        result=raw.get("result"),
        error=raw.get("error"),
        input_requests=raw.get("inputRequests", raw.get("input_requests")),
    )


async def poll_mcp_task(
    client: McpClient,
    initial: dict[str, Any],
    *,
    tool_name: str,
    deadline: float,
    total_timeout: float,
    cancel: asyncio.Event | None,
    on_task_progress: TaskProgressCallback | None,
    task_info_cls: type[TaskInfo],
    mark_poll_failed: Callable[[], None],
) -> Any:
    """Poll an MCP task until terminal status, answering ``input_required`` form prompts via
    ``client._config.on_elicitation`` and ``tasks/update`` once per question key."""
    loop = asyncio.get_running_loop()
    disconnect_abort = asyncio.Event()
    client._active_task_polls.add(disconnect_abort)

    info = parse_task_info(initial, task_info_cls)
    task_id = info.task_id
    poll_interval_s = normalize_poll_interval(info.poll_interval_ms)
    last_status = info.status
    last_message = info.status_message
    answered_keys: set[str] = set()

    def cancelled_payload() -> dict[str, Any]:
        return {
            "success": False,
            "error": {
                "code": "COMMAND_CANCELLED",
                "message": "Task was cancelled",
                "suggestion": "Start the command again if the work is still needed",
                "retryable": False,
            },
        }

    def input_required_payload(input_requests: dict[str, Any]) -> dict[str, Any]:
        return {
            "success": False,
            "error": {
                "code": "INPUT_REQUIRED",
                "message": "The server needs input from the user before it can run this call",
                "suggestion": (
                    "Create the client with on_elicitation to answer the server, "
                    "or use a client that supports elicitation"
                ),
                "retryable": False,
            },
            "data": {"taskId": task_id, "inputRequests": input_requests},
        }

    def cancel_best_effort() -> None:
        if not client.is_connected():
            return

        async def _send_cancel() -> None:
            with contextlib.suppress(Exception):
                await client.cancel_task(task_id, timeout=5.0)

        task = asyncio.create_task(_send_cancel())
        task.add_done_callback(lambda done: done.cancelled() or done.exception())

    def _cleanup_tasks(tasks: Sequence[asyncio.Task[Any]]) -> None:
        for item in tasks:
            if not item.done():
                item.cancel()
                item.add_done_callback(lambda done: done.cancelled() or done.exception())
            elif not item.cancelled():
                with contextlib.suppress(Exception):
                    item.exception()

    try:
        if on_task_progress is not None:
            on_task_progress(info)

        while True:
            if disconnect_abort.is_set():
                mark_poll_failed()
                raise TransportError("Client disconnected")
            if cancel is not None and cancel.is_set():
                cancel_best_effort()
                return cancelled_payload()

            remaining_before_wait = deadline - loop.time()
            if remaining_before_wait <= 0:
                cancel_best_effort()
                mark_poll_failed()
                raise TimeoutError(f"MCP task '{task_id}' timed out after {total_timeout}s")

            wait_s = min(poll_interval_s, remaining_before_wait)
            waiters = [asyncio.create_task(disconnect_abort.wait())]
            if cancel is not None:
                waiters.append(asyncio.create_task(cancel.wait()))
            try:
                await asyncio.wait(waiters, timeout=wait_s, return_when=asyncio.FIRST_COMPLETED)
            finally:
                _cleanup_tasks(waiters)

            if disconnect_abort.is_set():
                mark_poll_failed()
                raise TransportError("Client disconnected")
            if cancel is not None and cancel.is_set():
                cancel_best_effort()
                return cancelled_payload()

            remaining = deadline - loop.time()
            if remaining <= 0:
                cancel_best_effort()
                mark_poll_failed()
                raise TimeoutError(f"MCP task '{task_id}' timed out after {total_timeout}s")

            poll_task: asyncio.Task[DetailedTask] = asyncio.create_task(
                client.get_task(task_id, timeout=remaining)
            )
            abort_waiter = asyncio.create_task(disconnect_abort.wait())
            cancel_waiter = asyncio.create_task(cancel.wait()) if cancel is not None else None
            race: list[asyncio.Task[Any]] = [poll_task, abort_waiter]
            if cancel_waiter is not None:
                race.append(cancel_waiter)
            done: set[asyncio.Task[Any]] = set()
            try:
                done, _ = await asyncio.wait(
                    race, timeout=remaining, return_when=asyncio.FIRST_COMPLETED
                )
            finally:
                to_clean: list[asyncio.Task[Any]] = [
                    w for w in (abort_waiter, cancel_waiter) if w is not None
                ]
                if poll_task not in done:
                    to_clean.append(poll_task)
                _cleanup_tasks(to_clean)

            if poll_task not in done:
                if cancel is not None and cancel.is_set():
                    cancel_best_effort()
                    return cancelled_payload()
                if disconnect_abort.is_set():
                    mark_poll_failed()
                    raise TransportError("Client disconnected")
                cancel_best_effort()
                mark_poll_failed()
                raise TimeoutError(f"MCP task '{task_id}' timed out after {total_timeout}s")

            try:
                detailed = poll_task.result()
            except TimeoutError:
                cancel_best_effort()
                mark_poll_failed()
                raise TimeoutError(
                    f"MCP task '{task_id}' timed out after {total_timeout}s"
                ) from None
            except TransportError as exc:
                if isinstance(exc.cause, asyncio.TimeoutError):
                    cancel_best_effort()
                    mark_poll_failed()
                    raise TimeoutError(
                        f"MCP task '{task_id}' timed out after {total_timeout}s"
                    ) from exc
                if cancel is not None and cancel.is_set():
                    cancel_best_effort()
                    return cancelled_payload()
                if disconnect_abort.is_set():
                    mark_poll_failed()
                    raise TransportError("Client disconnected") from exc
                mark_poll_failed()
                raise
            except Exception:
                if cancel is not None and cancel.is_set():
                    cancel_best_effort()
                    return cancelled_payload()
                mark_poll_failed()
                raise

            if detailed.status != last_status or detailed.status_message != last_message:
                last_status = detailed.status
                last_message = detailed.status_message
                if on_task_progress is not None:
                    on_task_progress(
                        task_info_cls(
                            task_id=detailed.task_id,
                            status=detailed.status,
                            status_message=detailed.status_message,
                            created_at=detailed.created_at,
                            last_updated_at=detailed.last_updated_at,
                            ttl_ms=detailed.ttl_ms,
                            poll_interval_ms=detailed.poll_interval_ms,
                        )
                    )

            if detailed.status == "completed":
                if not isinstance(detailed.result, dict):
                    mark_poll_failed()
                    raise TransportError(
                        f"MCP task '{task_id}' completed without a valid tool result"
                    )
                validator = getattr(client._transport, "validate_tool_result", None)
                if callable(validator):
                    try:
                        await validator(tool_name, detailed.result)
                    except Exception:
                        mark_poll_failed()
                        raise
                return _HttpBasedTransport._extract_content(detailed.result)
            if detailed.status == "failed":
                err = detailed.error or {}
                code = err.get("code", -32603)
                message = err.get("message", "Task failed")
                raise JsonRpcError(
                    code if isinstance(code, int) and not isinstance(code, bool) else -32603,
                    str(message),
                    err.get("data"),
                )
            if detailed.status == "cancelled":
                return cancelled_payload()
            if detailed.status == "input_required":
                requests = (
                    detailed.input_requests if isinstance(detailed.input_requests, dict) else None
                )
                if requests:
                    pending = [
                        (key, req) for key, req in requests.items() if key not in answered_keys
                    ]
                    if pending:
                        handler = client._config.on_elicitation
                        all_form = all(
                            isinstance(req, dict)
                            and req.get("method") == "elicitation/create"
                            and (
                                not isinstance(req.get("params"), dict)
                                or req["params"].get("mode") in (None, "form")
                            )
                            for _, req in pending
                        )
                        if handler is None or not all_form:
                            return input_required_payload(requests)

                        responses: dict[str, Any] = {}
                        for key, req in pending:
                            if disconnect_abort.is_set():
                                mark_poll_failed()
                                raise TransportError("Client disconnected")
                            if cancel is not None and cancel.is_set():
                                cancel_best_effort()
                                return cancelled_payload()
                            rem_prompt = deadline - loop.time()
                            if rem_prompt <= 0:
                                cancel_best_effort()
                                mark_poll_failed()
                                raise TimeoutError(
                                    f"MCP task '{task_id}' timed out after {total_timeout}s"
                                )

                            raw_params = req.get("params")
                            req_params = raw_params if isinstance(raw_params, dict) else {}
                            raw_schema = req_params.get("requestedSchema")
                            elicit_req = ElicitationRequest(
                                message=str(req_params.get("message") or ""),
                                requested_schema=(
                                    raw_schema if isinstance(raw_schema, dict) else {}
                                ),
                            )

                            async def _invoke_handler(
                                _h: ElicitationHandler = handler,
                                _req: ElicitationRequest = elicit_req,
                            ) -> Any:
                                res = _h(_req)
                                return await res if inspect.isawaitable(res) else res

                            elicit_task: asyncio.Task[Any] = asyncio.create_task(_invoke_handler())
                            e_abort = asyncio.create_task(disconnect_abort.wait())
                            e_cancel = (
                                asyncio.create_task(cancel.wait()) if cancel is not None else None
                            )
                            e_race: list[asyncio.Task[Any]] = [elicit_task, e_abort]
                            if e_cancel is not None:
                                e_race.append(e_cancel)
                            e_done: set[asyncio.Task[Any]] = set()
                            try:
                                e_done, _ = await asyncio.wait(
                                    e_race,
                                    timeout=rem_prompt,
                                    return_when=asyncio.FIRST_COMPLETED,
                                )
                            finally:
                                e_clean: list[asyncio.Task[Any]] = [
                                    w for w in (e_abort, e_cancel) if w is not None
                                ]
                                if elicit_task not in e_done:
                                    e_clean.append(elicit_task)
                                _cleanup_tasks(e_clean)

                            if elicit_task not in e_done:
                                if cancel is not None and cancel.is_set():
                                    cancel_best_effort()
                                    return cancelled_payload()
                                if disconnect_abort.is_set():
                                    mark_poll_failed()
                                    raise TransportError("Client disconnected")
                                cancel_best_effort()
                                mark_poll_failed()
                                raise TimeoutError(
                                    f"MCP task '{task_id}' timed out after {total_timeout}s"
                                )

                            try:
                                answer = elicit_task.result()
                            except Exception:
                                if disconnect_abort.is_set():
                                    mark_poll_failed()
                                    raise TransportError("Client disconnected") from None
                                if cancel is not None and cancel.is_set():
                                    cancel_best_effort()
                                    return cancelled_payload()
                                cancel_best_effort()
                                raise

                            # Recheck disconnect/cancel after callback settles (e.g. if the
                            # callback itself set `cancel` before returning an answer).
                            if disconnect_abort.is_set():
                                mark_poll_failed()
                                raise TransportError("Client disconnected")
                            if cancel is not None and cancel.is_set():
                                cancel_best_effort()
                                return cancelled_payload()

                            if isinstance(answer, ElicitationResponse):
                                wire_answer: dict[str, Any] = {"action": answer.action}
                                if answer.content is not None:
                                    wire_answer["content"] = answer.content
                                responses[key] = wire_answer
                            elif isinstance(answer, dict):
                                responses[key] = answer
                            else:
                                cancel_best_effort()
                                raise TypeError(
                                    "on_elicitation must return ElicitationResponse or dict"
                                )

                        if disconnect_abort.is_set():
                            mark_poll_failed()
                            raise TransportError("Client disconnected")
                        if cancel is not None and cancel.is_set():
                            cancel_best_effort()
                            return cancelled_payload()

                        rem_update = deadline - loop.time()
                        if rem_update <= 0:
                            cancel_best_effort()
                            mark_poll_failed()
                            raise TimeoutError(
                                f"MCP task '{task_id}' timed out after {total_timeout}s"
                            )

                        update_task: asyncio.Task[None] = asyncio.create_task(
                            client.update_task(task_id, responses, timeout=rem_update)
                        )
                        u_abort = asyncio.create_task(disconnect_abort.wait())
                        u_cancel = (
                            asyncio.create_task(cancel.wait()) if cancel is not None else None
                        )
                        u_race: list[asyncio.Task[Any]] = [update_task, u_abort]
                        if u_cancel is not None:
                            u_race.append(u_cancel)
                        u_done: set[asyncio.Task[Any]] = set()
                        try:
                            u_done, _ = await asyncio.wait(
                                u_race,
                                timeout=rem_update,
                                return_when=asyncio.FIRST_COMPLETED,
                            )
                        finally:
                            u_clean: list[asyncio.Task[Any]] = [
                                w for w in (u_abort, u_cancel) if w is not None
                            ]
                            if update_task not in u_done:
                                u_clean.append(update_task)
                            _cleanup_tasks(u_clean)

                        if update_task not in u_done:
                            if cancel is not None and cancel.is_set():
                                cancel_best_effort()
                                return cancelled_payload()
                            if disconnect_abort.is_set():
                                mark_poll_failed()
                                raise TransportError("Client disconnected")
                            cancel_best_effort()
                            mark_poll_failed()
                            raise TimeoutError(
                                f"MCP task '{task_id}' timed out after {total_timeout}s"
                            )

                        try:
                            update_task.result()
                        except TimeoutError:
                            cancel_best_effort()
                            mark_poll_failed()
                            raise TimeoutError(
                                f"MCP task '{task_id}' timed out after {total_timeout}s"
                            ) from None
                        except TransportError as exc:
                            if isinstance(exc.cause, asyncio.TimeoutError):
                                cancel_best_effort()
                                mark_poll_failed()
                                raise TimeoutError(
                                    f"MCP task '{task_id}' timed out after {total_timeout}s"
                                ) from exc
                            if cancel is not None and cancel.is_set():
                                cancel_best_effort()
                                return cancelled_payload()
                            if disconnect_abort.is_set():
                                mark_poll_failed()
                                raise TransportError("Client disconnected") from exc
                            mark_poll_failed()
                            raise
                        except Exception:
                            if cancel is not None and cancel.is_set():
                                cancel_best_effort()
                                return cancelled_payload()
                            if disconnect_abort.is_set():
                                mark_poll_failed()
                                raise TransportError("Client disconnected") from None
                            mark_poll_failed()
                            raise

                        answered_keys.update(responses.keys())

            if (
                isinstance(detailed.poll_interval_ms, (int, float))
                and not isinstance(detailed.poll_interval_ms, bool)
                and math.isfinite(detailed.poll_interval_ms)
                and detailed.poll_interval_ms > 0
            ):
                poll_interval_s = max(0.01, detailed.poll_interval_ms / 1000.0)
    finally:
        client._active_task_polls.discard(disconnect_abort)
