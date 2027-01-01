"""Bind the task runtime to the optional MCP SDK."""

from __future__ import annotations

from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

from afd.server.tasks import TASKS_EXTENSION_ID
from afd.server.tasks_wire import _get_wire_models, _TaskCallSlot, bind_task_slot

if TYPE_CHECKING:
    from afd.server.tasks_runtime import TaskRuntime


def create_tasks_extension(runtime: TaskRuntime) -> Any:
    from mcp.server.extension import Extension, MethodBinding

    task_id_params, update_task_params, _, _ = _get_wire_models()

    class _AfdTasksExtension(Extension):
        identifier = TASKS_EXTENSION_ID

        def methods(self) -> Sequence[MethodBinding]:
            return (
                MethodBinding(
                    method="tasks/get",
                    params_type=task_id_params,
                    handler=runtime.handle_get,
                    protocol_versions=None,
                ),
                MethodBinding(
                    method="tasks/update",
                    params_type=update_task_params,
                    handler=runtime.handle_update,
                    protocol_versions=None,
                ),
                MethodBinding(
                    method="tasks/cancel",
                    params_type=task_id_params,
                    handler=runtime.handle_cancel,
                    protocol_versions=None,
                ),
            )

        async def intercept_tool_call(
            self,
            params: Any,
            ctx: Any,
            call_next: Any,
        ) -> Any:
            slot = _TaskCallSlot(request_context=ctx)
            with bind_task_slot(slot):
                result = await call_next(ctx)
            if slot.created_task is not None:
                return slot.created_task
            return result

    return _AfdTasksExtension()
