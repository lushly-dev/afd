"""Helpers for asking a person in an MCP task (``spec/tasks.md``, "Asking a person in a task",
pending ``tasks`` profile 1.1; #2507): question keys, response validation, capability checks,
approver token stripping, and host-verified relay helpers.
"""

from __future__ import annotations

import base64
import copy
import inspect
import json
import math
import os
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

from afd.core.actor import Actor
from afd.core.commands import CommandDefinition
from afd.core.errors import CommandError, ErrorCodes, Recovery
from afd.server.approval import _actor_json
from afd.server.confirmations import ConfirmationMode
from afd.server.human_relay import (
    HumanRelay,
    RelayCall,
    RelayPendingDecision,
    RelayPrompt,
    _filter_approved_extra,
    _relay_internal_error,
    _url_elicitation_id,
    allows_url_elicitation,
    is_decision_id,
    is_relay_url,
)
from afd.server.relay_evidence import RelayEvidence

_ALLOWED_ELICIT_RESULT_KEYS = frozenset({"action", "content", "_meta"})


def new_question_key(
    gate: Literal["confirm", "approval", "relay"],
    used: set[str] | None = None,
) -> str:
    """Generate a unique question key: ``<gate>-<128 random bits in unpadded base64url>``."""
    while True:
        token = base64.urlsafe_b64encode(os.urandom(16)).rstrip(b"=").decode("ascii")
        key = f"{gate}-{token}"
        if used is None or key not in used:
            if used is not None:
                used.add(key)
            return key


def allows_form_elicitation(capabilities: Any) -> bool:
    """Whether declared client capabilities allow form elicitation (``{}`` or ``{"form": ...}``)."""
    if capabilities is None:
        return False
    if isinstance(capabilities, Mapping):
        elicitation = capabilities.get("elicitation")
        if not isinstance(elicitation, Mapping):
            return False
        return len(elicitation) == 0 or "form" in elicitation
    elicitation = getattr(capabilities, "elicitation", None)
    if elicitation is None:
        return False
    if isinstance(elicitation, Mapping):
        return len(elicitation) == 0 or "form" in elicitation
    return (
        getattr(elicitation, "form", None) is not None or getattr(elicitation, "url", None) is None
    )


def allows_request_elicitation_mode(request: Mapping[str, Any], capabilities: Any) -> bool:
    """Whether ``capabilities`` declares the elicitation mode required by ``request``."""
    params = request.get("params")
    mode = params.get("mode") if isinstance(params, Mapping) else None
    if mode == "url":
        return allows_url_elicitation(capabilities)
    return allows_form_elicitation(capabilities)


def missing_elicitation_capability(mode: Literal["form", "url"]) -> Exception:
    """JSON-RPC ``-32021`` naming the missing elicitation mode (``spec/tasks.md``)."""
    from mcp import MCPError
    from mcp_types import MISSING_REQUIRED_CLIENT_CAPABILITY

    return MCPError(
        code=MISSING_REQUIRED_CLIENT_CAPABILITY,
        message=f"Client does not declare required capability: elicitation.{mode}",
        data={"requiredCapabilities": {"elicitation": {mode: {}}}},
    )


def _is_valid_elicit_content_value(value: Any) -> bool:
    if isinstance(value, (str, bool)):
        return True
    if isinstance(value, int):
        return True
    if isinstance(value, float):
        return math.isfinite(value)
    if isinstance(value, list):
        return all(isinstance(item, str) for item in value)
    return False


def validate_task_input_response(
    request: Mapping[str, Any],
    raw: Any,
) -> dict[str, Any] | None:
    """Validate a ``tasks/update`` entry under the outstanding question's key (``spec/tasks.md``,
    "Recording an answer"). Returns the normalized elicitation response, or ``None`` when the
    entry is another response kind or malformed (in which case nothing is recorded and the question
    stays outstanding).
    """
    if not isinstance(raw, Mapping):
        return None
    for key in raw:
        if not isinstance(key, str) or key not in _ALLOWED_ELICIT_RESULT_KEYS:
            return None
    if "_meta" in raw and not isinstance(raw["_meta"], Mapping):
        return None
    action = raw.get("action")
    if action not in ("accept", "decline", "cancel"):
        return None
    if action in ("decline", "cancel"):
        if "content" in raw:
            return None
        return {"action": action}
    params = request.get("params")
    if not isinstance(params, Mapping):
        return None
    if params.get("mode") == "url":
        # A relay `accept` carries no form content (spec/tasks.md, "Recording an answer").
        if "content" in raw:
            return None
        return {"action": "accept"}
    content = raw.get("content")
    if not isinstance(content, Mapping):
        return None
    for val in content.values():
        if not _is_valid_elicit_content_value(val):
            return None
    schema = params.get("requestedSchema")
    required = schema.get("required") if isinstance(schema, Mapping) else None
    field_name = (
        required[0]
        if isinstance(required, list) and required and isinstance(required[0], str)
        else None
    )
    if field_name is None:
        return None
    # Enforce the requested form's exact field set (no unexpected extra keys).
    if set(content.keys()) != {field_name}:
        return None
    answer_val = content.get(field_name)
    if not isinstance(answer_val, bool):
        return None
    return {"action": "accept", "content": {field_name: answer_val}}


def _has_approval_token_obj(value: Any) -> bool:
    if not isinstance(value, Mapping):
        return False
    err = value.get("error")
    if not isinstance(err, Mapping):
        return False
    details = err.get("details")
    return isinstance(details, Mapping) and "approvalToken" in details


def has_approval_token_in_result(result: Mapping[str, Any] | None) -> bool:
    """Whether ``result`` carries ``error.details.approvalToken`` in ``structuredContent`` or text JSON."""
    if not isinstance(result, Mapping):
        return False
    if _has_approval_token_obj(result.get("structuredContent")):
        return True
    content = result.get("content")
    if isinstance(content, list):
        for item in content:
            if (
                isinstance(item, Mapping)
                and item.get("type") == "text"
                and isinstance(item.get("text"), str)
            ):
                try:
                    if _has_approval_token_obj(json.loads(item["text"])):
                        return True
                except ValueError:
                    pass
    return False


def strip_approval_token_from_result(result: dict[str, Any]) -> dict[str, Any]:
    """Clone ``result`` with ``error.details.approvalToken`` removed from both
    ``structuredContent`` and any JSON text inside ``content[].text`` (``spec/tasks.md``, "Asking").
    """
    cloned = copy.deepcopy(result)

    def _strip_obj(value: Any) -> bool:
        if not isinstance(value, dict):
            return False
        err = value.get("error")
        if not isinstance(err, dict):
            return False
        details = err.get("details")
        if not isinstance(details, dict) or "approvalToken" not in details:
            return False
        del details["approvalToken"]
        return True

    _strip_obj(cloned.get("structuredContent"))
    content = cloned.get("content")
    if isinstance(content, list):
        for item in content:
            if (
                isinstance(item, dict)
                and item.get("type") == "text"
                and isinstance(item.get("text"), str)
            ):
                try:
                    parsed = json.loads(item["text"])
                except ValueError:
                    continue
                if _strip_obj(parsed):
                    item["text"] = json.dumps(parsed)
    return cloned


def confirm_unanswered_error(command_name: str) -> CommandError:
    """``CONFIRMATION_REQUIRED`` when a task's confirmation or relay wait expired unanswered."""
    return CommandError(
        code=ErrorCodes.CONFIRMATION_REQUIRED,
        message=f"'{command_name}' was not confirmed in time",
        suggestion=(
            "No one answered the confirmation in time; start the task again once the person "
            "is ready."
        ),
        retryable=False,
        recovery=Recovery(kind="external"),
        details={"commands": [command_name], "reason": "unanswered"},
    )


def confirm_declined_error(command_name: str) -> CommandError:
    """``CONFIRMATION_DECLINED`` when a person declined or cancelled confirmation."""
    return CommandError(
        code=ErrorCodes.CONFIRMATION_DECLINED,
        message=f"The user did not confirm '{command_name}'",
        suggestion=(
            "Do not run this again without asking the user first; the user chose not to proceed."
        ),
        retryable=False,
        recovery=Recovery(kind="stop"),
        details={"commands": [command_name]},
    )


def confirm_required_error(
    command: CommandDefinition,
    mode: ConfirmationMode | str,
    how_to_acknowledge: str,
) -> CommandError:
    """Inline ``CONFIRMATION_REQUIRED`` when a confirm-gated call cannot elicit."""
    return CommandError(
        code=ErrorCodes.CONFIRMATION_REQUIRED,
        message=f"'{command.name}' needs confirmation: {command.confirm_prompt or ''}",
        suggestion=(
            f"Make sure the user intends this, then {how_to_acknowledge}."
            if mode == "enforce"
            else "This server accepts only a confirmation from the user: "
            "use an MCP client that supports elicitation."
        ),
        retryable=False,
        recovery=Recovery(kind="external"),
        details={"commands": [command.name]},
    )


def confirm_input_not_canonical_error(command_name: str) -> CommandError:
    """Inline ``VALIDATION_ERROR`` (``input-not-canonical``) when a confirmation cannot bind input."""
    return CommandError(
        code=ErrorCodes.VALIDATION_ERROR,
        message="Confirmation input cannot be encoded as canonical JSON",
        suggestion=(
            "Send plain JSON input using only finite numbers representable as exact JSON numbers "
            "(within ±(2^53 - 1) for integers), then repeat the call."
        ),
        retryable=False,
        details={"commands": [command_name], "reason": "input-not-canonical"},
    )


def relay_url_required_error(command_name: str) -> CommandError:
    """Inline ``CONFIRMATION_REQUIRED`` when a host-verified prompt cannot be sent (no URL mode)."""
    return CommandError(
        code=ErrorCodes.CONFIRMATION_REQUIRED,
        message=f"'{command_name}' needs a person's confirmation through the host",
        suggestion=(
            "Use an MCP client that supports URL-mode elicitation: only a person, through the "
            f"link the host sends, can confirm '{command_name}'."
        ),
        retryable=False,
        details={"commands": [command_name]},
        recovery=Recovery(kind="external"),
    )


def relay_pending_list_refusal(command_name: str, pending: Any) -> CommandError:
    """Validate and format a ``HumanRelay.pending_list`` ``Pending`` refusal (``spec/confirmations.md``)."""
    if (
        not isinstance(pending, RelayPendingDecision)
        or not is_decision_id(pending.decision)
        or not is_relay_url(pending.url)
        or not is_relay_url(pending.list)
    ):
        raise _relay_internal_error()
    return CommandError(
        code=ErrorCodes.CONFIRMATION_REQUIRED,
        message=f"'{command_name}' needs a person's confirmation through the host",
        suggestion=(
            f"Ask the person to open their pending decisions at {pending.list} "
            f"(or this one at {pending.url}), check that it is decision {pending.decision} "
            f"for '{command_name}', and decide there; then send this same call again."
        ),
        retryable=True,
        recovery=Recovery(kind="external"),
        details={
            "commands": [command_name],
            "reason": "pending-list",
            "decision": pending.decision,
            "url": pending.url,
            "list": pending.list,
        },
    )


def build_relay_prompt_request(prompt: Any) -> tuple[RelayPrompt, dict[str, Any]]:
    """Validate a :class:`RelayPrompt` and convert it to a wire URL-mode ``TaskInputRequest``."""
    if (
        not isinstance(prompt, RelayPrompt)
        or not is_relay_url(prompt.url)
        or not isinstance(prompt.message, str)
        or not isinstance(prompt.state, str)
        or len(prompt.state) == 0
    ):
        raise _relay_internal_error()
    elicitation_id = _url_elicitation_id(prompt.url)
    return (
        prompt,
        {
            "method": "elicitation/create",
            "params": {
                "mode": "url",
                "message": prompt.message,
                "url": prompt.url,
                "elicitationId": elicitation_id,
            },
        },
    )


@dataclass(frozen=True)
class PreparedRelayApproval:
    """Prepared relay approval context extras, private evidence and canonical validated input."""

    extra: dict[str, Any]
    evidence: RelayEvidence
    command_name: str
    validated_canonical: str


async def prepare_relay_approval(
    relay: HumanRelay,
    decision_id: Any,
    call: RelayCall,
    command_name: str,
    digest: str,
    actor: Actor | None,
    creds_binding: str,
    validated_canonical: str,
    *,
    use_sdk_credentials: bool = False,
) -> PreparedRelayApproval:
    """Validate a relay ``RelayApproved`` outcome and build its private evidence and extras."""
    if not is_decision_id(decision_id):
        raise _relay_internal_error()
    approved_ctx_fn = getattr(relay, "approved_context", None)
    if approved_ctx_fn is not None and not callable(approved_ctx_fn):
        raise _relay_internal_error()
    raw_extra: Any = None
    if approved_ctx_fn is not None:
        try:
            raw_extra = approved_ctx_fn(decision_id, call)
            if inspect.isawaitable(raw_extra):
                raw_extra = await raw_extra
        except Exception:
            raise _relay_internal_error() from None
    extra = _filter_approved_extra(raw_extra)
    return PreparedRelayApproval(
        extra=extra,
        evidence=RelayEvidence(
            command=command_name,
            input_digest=digest,
            actor=_actor_json(actor),
            credentials_binding=creds_binding,
            decision_id=decision_id,
            use_sdk_credentials=use_sdk_credentials,
        ),
        command_name=command_name,
        validated_canonical=validated_canonical,
    )


def apply_validated_relay_context(
    target_context: Any,
    relay_context: Any,
    approved_extra: Mapping[str, Any],
    context_fields: Any,
    command_name: str,
    *,
    dev_mode: bool = False,
    on_error: Any = None,
) -> CommandError | None:
    """Carry validated ``relay_context.extra`` onto ``target_context.extra``, overlay
    ``approved_extra``, validate any declared ``ContextField`` keys that ``approved_extra``
    replaced (matching inline ``HumanRelayGate``), and mark ``target_context`` context-validated."""
    from afd.server.context_fields import JOURNALED_CONTEXT_FIELDS, apply_context_fields
    from afd.server.context_hook import copy_extra
    from afd.server.relay_evidence import attach_relay_context_validated

    base_extra = (
        copy_extra(relay_context.extra)
        if relay_context is not None and isinstance(relay_context.extra, Mapping)
        else (copy_extra(target_context.extra) if isinstance(target_context.extra, Mapping) else {})
    )
    if approved_extra:
        base_extra.update(approved_extra)
    target_context.extra = base_extra

    if context_fields:
        replaced = [f for f in context_fields if f.name in approved_extra]
        if replaced:
            invalid_replaced = apply_context_fields(
                replaced, target_context, command_name, dev_mode=dev_mode, on_error=on_error
            )
            if invalid_replaced is not None and invalid_replaced.error is not None:
                return invalid_replaced.error
        journaled = (
            getattr(relay_context, JOURNALED_CONTEXT_FIELDS, None)
            if relay_context is not None
            else None
        )
        if journaled is not None:
            setattr(target_context, JOURNALED_CONTEXT_FIELDS, journaled)
        attach_relay_context_validated(target_context)
    return None


def listed_approval_commands(middleware: Any) -> frozenset[str]:
    """Command names gated via ``create_approval_middleware(commands=...)``."""
    from afd.server.instance_state import approval_process_state

    names: set[str] = set()
    for mw in middleware:
        state = approval_process_state(mw)
        if state is not None:
            names.update(state.listed_gated_commands)
    return frozenset(names)


async def check_execution_admission(
    admission_tuple: tuple[Any, Any, Any, Any],
    command: CommandDefinition,
    data: Any,
) -> Any:
    """Enforce approval admission, relay dispatch admission, and the task ``handler-started``
    barrier right before the command handler runs."""
    from afd.core.result import failure
    from afd.server.approval import _canonical_or_none
    from afd.server.approval_admission import admission_required, take_admission
    from afd.server.relay_evidence import clear_task_input_snapshot, task_input_snapshot_of
    from afd.server.tool_results import approval_unavailable as _approval_unavailable

    record, relay_dispatch, before_task_handler, context = admission_tuple
    needs_approval = admission_required(record, getattr(command, "approval", None))
    if needs_approval:
        admission = take_admission(record, command.name, data)
        if admission != "admitted":
            return _approval_unavailable(command.name, admission)
    relay_admitted = False
    if relay_dispatch is not None:
        if relay_dispatch.consume(command.name, data) == "mismatch":
            return _approval_unavailable(command.name, "mismatch")
        relay_admitted = True
    if before_task_handler is not None:
        snap = task_input_snapshot_of(context)
        before_canonical = (
            _canonical_or_none(data)
            if (relay_admitted or needs_approval or snap is not None)
            else None
        )
        clear_task_input_snapshot(context)
        started = before_task_handler()
        if inspect.isawaitable(started):
            started = await started
        if not started:
            return failure(
                CommandError(
                    code=ErrorCodes.COMMAND_CANCELLED,
                    message=f"{command.name} was cancelled before it started",
                    suggestion="Start the task again if the work is still needed.",
                    retryable=False,
                )
            )
        if before_canonical is not None and _canonical_or_none(data) != before_canonical:
            return _approval_unavailable(command.name, "mismatch")
    return None


__all__ = [
    "PreparedRelayApproval",
    "allows_form_elicitation",
    "allows_request_elicitation_mode",
    "apply_validated_relay_context",
    "build_relay_prompt_request",
    "check_execution_admission",
    "confirm_declined_error",
    "confirm_input_not_canonical_error",
    "confirm_required_error",
    "confirm_unanswered_error",
    "has_approval_token_in_result",
    "listed_approval_commands",
    "missing_elicitation_capability",
    "new_question_key",
    "prepare_relay_approval",
    "relay_pending_list_refusal",
    "relay_url_required_error",
    "strip_approval_token_from_result",
    "validate_task_input_response",
]
