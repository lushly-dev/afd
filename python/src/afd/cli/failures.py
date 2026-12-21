"""
How the CLI's commands report a failure.

With ``AFD_FORMAT`` set (``afd.cli.agent_contract``) each helper raises a
:class:`CliFailure` that the root group reports as a ``CommandResult`` failure
with a code and a suggestion; without it, each prints and exits as the CLI did
before the contract.
"""

import asyncio
import sys
from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import NoReturn

import click

from afd.cli.agent_contract import CliFailure, failure_from_exception, opted_in, usage_failure
from afd.cli.connection import format_auth_failure_hint
from afd.cli.credentials import redact_url
from afd.cli.oauth_client import OAuthFlowError
from afd.cli.terminal import terminal_text
from afd.cli.token_store import TokenStoreError
from afd.transports.base import ToolInfo


def _exception_detail(exc: BaseException) -> str:
    """Return a concise description of ``exc``, unwrapping any ``ExceptionGroup`` wrappers."""
    leaves: list[BaseException] = []
    seen: set[int] = set()

    def _collect(node: BaseException) -> None:
        node_id = id(node)
        if node_id in seen:
            return
        seen.add(node_id)

        if isinstance(node, BaseExceptionGroup):
            for sub in node.exceptions:
                _collect(sub)
            return

        text = str(node).strip()
        for attr in ("cause", "__cause__"):
            inner = getattr(node, attr, None)
            if not isinstance(inner, BaseException) or id(inner) in seen:
                continue
            if not text:
                if isinstance(inner, asyncio.CancelledError):
                    continue
                _collect(inner)
                return
            if isinstance(inner, BaseExceptionGroup):
                inner_text = str(inner).strip()
                inner_msg = getattr(inner, "message", "")
                inner_msg_text = inner_msg.strip() if isinstance(inner_msg, str) else ""
                if text == inner_text or (
                    inner_msg_text and (text == inner_msg_text or inner_text in text)
                ):
                    _collect(inner)
                    return
            elif text == str(inner).strip():
                _collect(inner)
                return

        leaves.append(node)

    _collect(exc)

    preferred = [leaf for leaf in leaves if not isinstance(leaf, asyncio.CancelledError)]
    candidates = preferred or leaves
    for leaf in candidates:
        text = str(leaf).strip()
        if text:
            return text
    if candidates:
        return type(candidates[0]).__name__
    return str(exc).strip() or type(exc).__name__


def _fail(message: str) -> None:
    """Print an error that may carry server text: URL credentials redacted, escapes stripped, no Rich markup."""
    from afd.cli.credentials import redact_urls_in_text

    click.echo(
        f"{click.style('✗ Error:', fg='red')} {terminal_text(redact_urls_in_text(message))}",
        err=True,
    )


def _fail_with_hint(exc: Exception, *, url: str | None = None, prefix: str | None = None) -> None:
    """Print an error and any actionable OAuth suggestion or 401/403 step-up hint."""
    from afd.cli.credentials import redact_urls_in_text

    if isinstance(exc, (OAuthFlowError, TokenStoreError)):
        msg = redact_urls_in_text(exc.message)
        _fail(f"{prefix}: {msg}" if prefix else msg)
        if exc.suggestion:
            click.echo(
                f"{click.style('Suggestion:', dim=True)} {terminal_text(redact_urls_in_text(exc.suggestion))}",
                err=True,
            )
        return
    redacted_exc = redact_urls_in_text(_exception_detail(exc))
    _fail(f"{prefix}: {redacted_exc}" if prefix else redacted_exc)
    if url:
        hint = format_auth_failure_hint(url, exc)
        if hint:
            click.echo(f"{click.style('ℹ', fg='blue')} {terminal_text(hint)}", err=True)


_ARGS_SUGGESTION = "Pass the arguments as a JSON object or as key=value pairs"
_MODULE_FAILURE = (
    "Could not load the command module",
    "Check that --module names a Python file that exports a CommandRegistry as `registry`",
)


def _call_failure(exc: Exception, tool: str, url: str | None) -> CliFailure:
    """The failure of a call that raised after connecting (only with ``AFD_FORMAT``):
    a refusal the server certainly did not run is a failure (1), and a lost answer is
    ``OUTCOME_UNKNOWN`` (4), since the server may have run it."""
    from afd.cli.batch_stream import failure_cause, refusal
    from afd.cli.credentials import redact_urls_in_text
    from afd.transports.base import ToolExecutionError

    if isinstance(exc, (OAuthFlowError, TokenStoreError)):
        return _connection_failure(exc, url)
    if isinstance(exc, ToolExecutionError):
        return failure_from_exception(
            "failure",
            f"{tool} failed",
            exc,
            "COMMAND_FAILED",
            f'Check the arguments against "afd tools --detail {tool}" and try again',
        )
    error = refusal(exc, server_url=url)
    if error is not None:
        if error["code"] == "COMMAND_NOT_FOUND":
            error["suggestion"] = 'Run "afd tools" to list the tools the server offers'
        return CliFailure(
            "failure",
            error["code"],
            error["message"],
            error["suggestion"],
            retryable=bool(error.get("retryable")),
            details=error.get("details"),
        )
    detail = redact_urls_in_text(_exception_detail(exc))
    return CliFailure(
        "outcome_unknown",
        "OUTCOME_UNKNOWN",
        f"No result was received for {tool} ({detail}). The server may have run it.",
        "Check whether the call took effect before repeating it, or repeat it with the same "
        "--idempotency-key",
        details=failure_cause(exc),
    )


def is_read_only_listed_tool(tools: Sequence[ToolInfo], name: str) -> bool:
    """Whether ``tools`` marks ``name`` read-only, with no contradicting marker.

    Mirrors ``isReadOnlyListedTool`` in ``packages/cli/src/connection.ts``.
    """
    tool = next((item for item in tools if item.name == name), None)
    if tool is None:
        return False
    meta = tool.meta if isinstance(tool.meta, Mapping) else None
    annotations = tool.annotations if isinstance(tool.annotations, Mapping) else None
    if (meta is not None and (meta.get("mutation") is True or meta.get("destructive") is True)) or (
        annotations is not None
        and (annotations.get("destructiveHint") is True or annotations.get("readOnlyHint") is False)
    ):
        return False
    return (annotations is not None and annotations.get("readOnlyHint") is True) or (
        meta is not None and meta.get("mutation") is False
    )


async def retryable_if_read_only(
    list_tools: Callable[[], Awaitable[Sequence[ToolInfo]]],
    tool: str,
    failure: CliFailure,
) -> CliFailure:
    """List the tools after a lost ``afd call`` result and, for a read-only tool, report
    the transport's error as retryable (exit 1) instead of ``OUTCOME_UNKNOWN`` (exit 4).

    Mirrors ``retryableIfReadOnly`` in ``packages/cli/src/commands/call.ts``. If the tools
    cannot be listed, ``failure`` stays ``OUTCOME_UNKNOWN``.
    """
    if failure.error.get("code") != "OUTCOME_UNKNOWN":
        return failure
    details = failure.error.get("details")
    cause = details.get("cause") if isinstance(details, Mapping) else None
    if isinstance(cause, str) and cause:
        code: str | None = cause
    elif isinstance(cause, Mapping) and isinstance(cause.get("code"), str) and cause["code"]:
        code = cause["code"]
    else:
        code = None
    if code is None:
        return failure
    try:
        tools = await list_tools()
    except Exception:
        return failure
    if not is_read_only_listed_tool(tools, tool):
        return failure
    message = str(failure.error.get("message", "")).removesuffix(" The server may have run it.")
    return CliFailure(
        "failure",
        code,
        message,
        f"{tool} is read-only, so repeating the call is safe",
        retryable=True,
        details=details if isinstance(details, Mapping) else None,
    )


def _exit_usage(message: str, suggestion: str) -> NoReturn:
    """Refuse an argument: ``INVALID_COMMAND_ARGS`` (2) with ``AFD_FORMAT``, else as before."""
    if opted_in():
        raise usage_failure(message, suggestion)
    _fail(message)
    sys.exit(1)


def _exit_error(
    exc: Exception,
    *,
    url: str | None,
    prefix: str | None = None,
    code: str = "COMMAND_FAILED",
    suggestion: str | None = None,
) -> NoReturn:
    """A command that failed after connecting: a ``CommandResult`` failure, exit 1, with
    ``AFD_FORMAT``; otherwise the error and any hint, exit 1, as before."""
    if opted_in():
        if suggestion is None:
            suggestion = (url and format_auth_failure_hint(url, exc)) or (
                'Check the connection with "afd status", then repeat the command'
            )
        raise failure_from_exception(
            "failure", prefix or "Command failed", exc, code, suggestion
        ) from exc
    _fail_with_hint(exc, url=url, prefix=prefix)
    sys.exit(1)


def _connection_failure(exc: Exception, url: str | None) -> CliFailure:
    """``CONNECTION_ERROR`` or ``UNAUTHORIZED`` (exit 3) for a failed connection."""
    from afd.cli.connection import is_unauthorized_error
    from afd.cli.credentials import redact_urls_in_text

    shown = redact_url(url) if url else "the server"
    oauth = isinstance(exc, (OAuthFlowError, TokenStoreError))
    unauthorized = oauth or is_unauthorized_error(exc)
    message = getattr(exc, "message", None) if oauth else None
    detail = redact_urls_in_text(message or _exception_detail(exc))
    hint = format_auth_failure_hint(url, exc) if url else None
    exc_suggestion = getattr(exc, "suggestion", None) if oauth else None
    if isinstance(exc_suggestion, str) and exc_suggestion:
        suggestion = redact_urls_in_text(exc_suggestion)
    elif hint:
        suggestion = hint
    elif unauthorized:
        suggestion = (
            f'Run "afd auth login {shown}", pass --header "Name: value", or set AFD_HEADERS'
        )
    else:
        suggestion = (
            f"Check that the server is running at {shown}. If it requires authentication, "
            f'run "afd auth login {shown}", pass --header "Name: value", or set AFD_HEADERS'
        )
    return CliFailure(
        "not_connected",
        "UNAUTHORIZED" if unauthorized else "CONNECTION_ERROR",
        f"Could not connect to {shown}: {detail}",
        suggestion,
        retryable=not unauthorized,
    )


def _check_json_args(args: object) -> None:
    """With ``AFD_FORMAT``, refuse arguments JSON cannot carry (``1e999`` parses to
    infinity) as a usage error before anything is sent, so the failure of encoding them
    is never taken for a lost answer."""
    import json

    if not opted_in():
        return
    try:
        json.dumps(args, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise usage_failure(
            f"The arguments cannot be sent as JSON: {exc}",
            "Use finite numbers: JSON has no infinity or NaN",
        ) from exc
