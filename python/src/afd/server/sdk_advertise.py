"""Adjust what the SDK's low-level server advertises: capabilities and ``server/discover``.

Both wrap a handler of the SDK's low-level server once, after the AFD server builds it
(``afd.server.sdk_server.create_sdk_server``), and mark it so a second call does nothing.
"""

from __future__ import annotations

import copy
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from pydantic import BaseModel

from afd.server.context_fields import (
    AFD_CONTEXT_FIELDS_META_KEY,
    ContextField,
    describe_context_fields,
)
from afd.server.sdk_internals import lowlevel_server
from afd.server.sdk_server import CURRENT_REQUEST
from afd.server.session_context import is_modern_protocol
from afd.server.tasks import TASKS_EXTENSION_ID


def advertise_fixed_tools_list(
    mcp_server: Any,
    declares_tasks_for: Callable[[Any], bool],
    declares_resource_subscriptions_for: Callable[[Any, str | None], bool] | None = None,
) -> None:
    """Report ``capabilities.tools.listChanged`` as false, as the spec says (H6), and keep
    ``capabilities.resources.subscribe`` true only when opted in on a supported transport/era (RS1, RS2).

    No AFD server sends ``notifications/tools/list_changed`` or ``notifications/resources/list_changed``,
    but the SDK derives those flags from ``subscriptions/listen`` on 2026-07-28, which would
    promise notifications that never come.
    """
    lowlevel = lowlevel_server(mcp_server)
    if lowlevel is None:
        return
    # SDK internal GET_CAPABILITIES (afd.server.sdk_internals).
    get_capabilities = getattr(lowlevel, "get_capabilities", None)
    if get_capabilities is None or getattr(lowlevel, "_afd_fixed_tools_list", False):
        return

    def fixed(*args: Any, **kwargs: Any) -> Any:
        capabilities = get_capabilities(*args, **kwargs)
        req_ctx = CURRENT_REQUEST.get()
        protocol_version = kwargs.get("protocol_version")
        if protocol_version is None and req_ctx is not None:
            protocol_version = getattr(req_ctx, "protocol_version", None)
        updates: dict[str, Any] = {}
        if capabilities.tools is not None:
            updates["tools"] = capabilities.tools.model_copy(update={"list_changed": False})
        if capabilities.prompts is not None:
            updates["prompts"] = None
        if capabilities.resources is not None:
            subscribe = (
                bool(declares_resource_subscriptions_for(req_ctx, protocol_version))
                if declares_resource_subscriptions_for is not None
                else False
            )
            updates["resources"] = capabilities.resources.model_copy(
                update={"subscribe": subscribe, "list_changed": False}
            )
        if updates:
            capabilities = capabilities.model_copy(update=updates)
        if is_modern_protocol(protocol_version) and declares_tasks_for(req_ctx):
            exts = dict(capabilities.extensions or {})
            exts[TASKS_EXTENSION_ID] = {}
            capabilities = capabilities.model_copy(update={"extensions": exts})
        elif capabilities.extensions and TASKS_EXTENSION_ID in capabilities.extensions:
            exts = {
                key: value
                for key, value in capabilities.extensions.items()
                if key != TASKS_EXTENSION_ID
            }
            capabilities = capabilities.model_copy(update={"extensions": exts or None})
        return capabilities

    lowlevel.get_capabilities = fixed
    lowlevel._afd_fixed_tools_list = True


def advertise_context_fields(mcp_server: Any, context_fields: Sequence[ContextField]) -> None:
    """List the declared context fields in ``server/discover`` (``spec/context-fields.md``).

    The SDK answers ``server/discover`` with the low-level server's registered handler
    (by default ``Server._handle_discover``, derived from server state per request). This
    wraps that entry, through the SDK's own ``get_request_handler`` and
    ``add_request_handler``, and adds ``_meta["dev.afd/context-fields"]`` to its result.
    ``tests/test_context_fields_mcp.py`` fails if an SDK upgrade serves discover another way.
    """
    if not context_fields:
        return
    lowlevel = lowlevel_server(mcp_server)
    if lowlevel is None:
        return
    get_handler = getattr(lowlevel, "get_request_handler", None)
    entry = get_handler("server/discover") if get_handler is not None else None
    if entry is None or getattr(lowlevel, "_afd_context_fields_discover", False):
        return
    described = describe_context_fields(context_fields)
    discover = entry.handler

    async def discover_with_fields(ctx: Any, params: Any) -> Any:
        result = await discover(ctx, params)
        # A copy per answer, so a response never aliases the server's description.
        listed = {AFD_CONTEXT_FIELDS_META_KEY: copy.deepcopy(described)}
        if isinstance(result, BaseModel):
            meta = getattr(result, "meta", None)
            return result.model_copy(update={"meta": {**(meta or {}), **listed}})
        if isinstance(result, Mapping):
            meta = result.get("_meta")
            return {
                **result,
                "_meta": {**(meta if isinstance(meta, Mapping) else {}), **listed},
            }
        return result

    lowlevel.add_request_handler("server/discover", entry.params_type, discover_with_fields)
    lowlevel._afd_context_fields_discover = True
