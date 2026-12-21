"""
The CLI's agent contract: the default output format and the exit codes.

``AFD_FORMAT=json`` or ``AFD_FORMAT=text`` opts in. It sets the default format, and
every command then exits with :data:`EXIT_CODES` and reports each failure, the
CLI's own included, as a ``CommandResult`` failure with a ``code`` and a
``suggestion`` (on stdout with JSON, on stderr with text). Without it the CLI
behaves as before: text output, and the exit codes each command always had. The
same contract as the TypeScript CLI's (``packages/cli/src/output.ts``).
"""

from __future__ import annotations

import asyncio
import os
import sys
from collections.abc import Mapping, Sequence
from typing import Any, Literal, NoReturn

import click

FORMAT_ENV = "AFD_FORMAT"
"""Environment variable that sets the default output format (``json`` or ``text``)."""

ExitKind = Literal["success", "failure", "usage", "not_connected", "outcome_unknown"]

EXIT_CODES: Mapping[ExitKind, int] = {
    # The command ran and succeeded.
    "success": 0,
    # The command ran and failed, or a batch had a failed command.
    "failure": 1,
    # The arguments or options were refused before anything was sent.
    "usage": 2,
    # No server is saved, or the CLI could not connect to it.
    "not_connected": 3,
    # The request may have been applied (OUTCOME_UNKNOWN): check before repeating it.
    "outcome_unknown": 4,
}
"""The exit codes with ``AFD_FORMAT`` set, the same for every command. A stream
stopped with Ctrl+C exits 130."""

LEGACY_EXIT_CODES: Mapping[ExitKind, int] = {
    "success": 0,
    "failure": 1,
    "usage": 1,
    "not_connected": 1,
    "outcome_unknown": 1,
}
"""Without ``AFD_FORMAT``: the CLI's own failures exit 1, as before the contract."""


def format_from_env() -> Literal["json", "text"] | None:
    """``AFD_FORMAT`` when it is ``json`` or ``text``."""
    value = os.environ.get(FORMAT_ENV, "").strip().lower()
    if value == "json":
        return "json"
    if value == "text":
        return "text"
    return None


def opted_in() -> bool:
    """Whether the caller set ``AFD_FORMAT``, which turns on :data:`EXIT_CODES`."""
    return format_from_env() is not None


def default_format() -> Literal["json", "text"]:
    """The default output format: ``AFD_FORMAT`` when it is set, otherwise ``text``."""
    return format_from_env() or "text"


def wants_json(ctx: click.Context, output_format: str | None) -> bool:
    """JSON for a command with its own ``--format``: the global ``--json`` flag, else
    ``--format``, else the default (``AFD_FORMAT``, or text)."""
    if (ctx.find_root().obj or {}).get("json_flag"):
        return True
    if output_format is not None:
        return output_format == "json"
    return default_format() == "json"


def headers_option(func: Any) -> Any:
    """``-H/--header``, repeatable: request headers that are never saved."""
    return click.option(
        "--header",
        "-H",
        "headers",
        multiple=True,
        help="Request header 'Name: value', repeatable (never saved; also read from AFD_HEADERS)",
    )(func)


def format_option(func: Any) -> Any:
    """``-f/--format json|text``, unset unless given, for :func:`wants_json`."""
    return click.option(
        "--format",
        "-f",
        "output_format",
        type=click.Choice(["json", "text"]),
        default=None,
        help=f"Output format, text unless {FORMAT_ENV} sets it (--json also selects json)",
    )(func)


def exit_code(kind: ExitKind) -> int:
    """The exit code in force for ``kind``."""
    return (EXIT_CODES if opted_in() else LEGACY_EXIT_CODES)[kind]


def result_kind(result: Any) -> ExitKind:
    """The exit kind of a command's result: a ``CommandResult`` or its wire dict, a
    PipelineResult (failed when a step failed), or a tool's other content, which a
    call that did not fail returned, so a success (as ``McpClient.call`` wraps it)."""
    if isinstance(result, Mapping):
        success = result.get("success")
        error = result.get("error")
        if not isinstance(success, bool):
            steps = result.get("steps")
            if isinstance(steps, list):
                failed = any(
                    isinstance(step, Mapping) and step.get("status") == "failure" for step in steps
                )
                return "failure" if failed else "success"
            return "success"
    elif hasattr(result, "success"):
        success = getattr(result, "success", None)
        error = getattr(result, "error", None)
    else:
        return "success"
    if success is True:
        return "success"
    code = error.get("code") if isinstance(error, Mapping) else getattr(error, "code", None)
    if code == "OUTCOME_UNKNOWN":
        return "outcome_unknown"
    if code == "NOT_CONNECTED":
        return "not_connected"
    return "failure"


class CliFailure(click.ClickException):
    """A failure the CLI raises itself, carrying the ``CommandError`` it reports.

    Without ``AFD_FORMAT`` it prints and exits as a plain ``ClickException`` did
    (``Error: <message>``, exit 1), so commands that raised one before keep their
    output; with it, :class:`AgentGroup` reports ``error`` and exits with ``kind``'s code.
    """

    def __init__(
        self,
        kind: ExitKind,
        code: str,
        message: str,
        suggestion: str,
        *,
        retryable: bool = False,
        details: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.kind: ExitKind = kind
        self.error: dict[str, Any] = {
            "code": code,
            "message": message,
            "suggestion": suggestion,
            "retryable": retryable,
        }
        if details:
            self.error["details"] = dict(details)
        self.exit_code = exit_code(kind)  # type: ignore[misc]


def usage_failure(
    message: str,
    suggestion: str = "Run the command with --help to see its arguments and options",
) -> CliFailure:
    """A refused argument or option: ``INVALID_COMMAND_ARGS``, exit 2 with ``AFD_FORMAT``."""
    return CliFailure("usage", "INVALID_COMMAND_ARGS", message, suggestion)


def _node_text(node: BaseException) -> str:
    """Return a non-group exception's text, preferring a non-blank ``.message``."""
    message = getattr(node, "message", None)
    if isinstance(message, str):
        stripped = message.strip()
        if stripped:
            return stripped
    return str(node).strip()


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

        text = _node_text(node)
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
            elif text == _node_text(inner):
                _collect(inner)
                return

        leaves.append(node)

    _collect(exc)

    preferred = [leaf for leaf in leaves if not isinstance(leaf, asyncio.CancelledError)]
    candidates = preferred or leaves
    for leaf in candidates:
        text = _node_text(leaf)
        if text:
            return text
    if candidates:
        return type(candidates[0]).__name__
    return str(exc).strip() or type(exc).__name__


def failure_from_exception(
    kind: ExitKind,
    prefix: str,
    exc: BaseException,
    fallback_code: str,
    fallback_suggestion: str,
) -> CliFailure:
    """A :class:`CliFailure` for an exception, keeping a ``code`` and ``suggestion`` it
    carries (an OAuth or token store error does), as TypeScript's ``errorFromException``."""
    import re

    from afd.cli.credentials import redact_urls_in_text

    detail = _exception_detail(exc)
    code = getattr(exc, "code", None)
    suggestion = getattr(exc, "suggestion", None)
    return CliFailure(
        kind,
        code if isinstance(code, str) and re.fullmatch(r"[A-Z][A-Z0-9_]*", code) else fallback_code,
        f"{prefix}: {redact_urls_in_text(detail)}",
        redact_urls_in_text(suggestion)
        if isinstance(suggestion, str) and suggestion
        else fallback_suggestion,
    )


def print_failure(error: Mapping[str, Any], *, json_output: bool) -> None:
    """Report a ``CommandError``: a ``CommandResult`` failure on one stdout line with JSON
    (so a reader of ``afd stream``'s line-per-chunk output can parse it too), otherwise
    the message and suggestion on stderr with terminal escapes removed."""
    from afd.cli.credentials import redact_urls_in_text
    from afd.cli.terminal import safe_json, terminal_text

    if json_output:
        redacted = dict(error)
        for key in ("message", "suggestion"):
            if isinstance(redacted.get(key), str):
                redacted[key] = redact_urls_in_text(redacted[key])
        click.echo(safe_json({"success": False, "error": redacted}, ensure_ascii=False))
        return
    message = terminal_text(redact_urls_in_text(str(error.get("message", ""))))
    click.echo(f"{click.style('✗ Error:', fg='red')} {message}", err=True)
    suggestion = error.get("suggestion")
    if suggestion:
        click.echo(
            f"{click.style('Suggestion:', dim=True)} "
            f"{terminal_text(redact_urls_in_text(str(suggestion)))}",
            err=True,
        )


def fail(failure: CliFailure, *, json_output: bool) -> NoReturn:
    """Report ``failure`` and exit with its code (only with ``AFD_FORMAT`` set)."""
    print_failure(failure.error, json_output=json_output)
    sys.exit(EXIT_CODES[failure.kind])


# Subcommands whose own -f is --format; on `tools`, -f is --filter.
_FORMAT_SHORT_FLAG = {"batch", "stream", "auth", "connect", "disconnect", "status", "validate"}


def requested_json(args: Sequence[str]) -> bool:
    """Whether ``args`` ask for JSON: the global ``--json`` wins, as in ``wants_json``;
    then ``--format json`` (or ``-f json`` where ``-f`` is ``--format``); else
    ``AFD_FORMAT``. Used for a failure the root group reports."""
    chosen: str | None = None
    command: str | None = None
    tokens = list(args)
    for i, token in enumerate(tokens):
        if token == "--":
            break
        if command is None and not token.startswith("-"):
            command = token
        if token == "--json":
            return True
        value: str | None = None
        if token == "--format" or (token == "-f" and command in _FORMAT_SHORT_FLAG):
            value = tokens[i + 1] if i + 1 < len(tokens) else None
        elif token.startswith("--format="):
            value = token.split("=", 1)[1]
        elif token.startswith("-f") and len(token) > 2 and command in _FORMAT_SHORT_FLAG:
            value = token[2:]
        if value in ("json", "text"):
            chosen = value
    if chosen is None:
        chosen = default_format()
    return chosen == "json"


class SubcommandGroup(click.Group):
    """A group that, with ``AFD_FORMAT`` set, refuses to run without a subcommand as a
    usage error. Click prints the help and exits 0 there before 8.2 and raises a
    ``UsageError`` holding the whole help from 8.2; both are replaced by a short one."""

    def parse_args(self, ctx: click.Context, args: list[str]) -> list[str]:
        if not args and self.no_args_is_help and not ctx.resilient_parsing and opted_in():
            raise click.UsageError(f'"{ctx.command_path}" needs a subcommand', ctx)
        return super().parse_args(ctx, args)


class AgentGroup(SubcommandGroup):
    """The CLI's root group. With ``AFD_FORMAT`` set it reports every failure Click or a
    command raises as a ``CommandResult`` failure and exits with :data:`EXIT_CODES`:
    a refused argument or option is ``INVALID_COMMAND_ARGS`` (2). Without it, Click's
    own handling applies unchanged."""

    def main(
        self,
        args: Sequence[str] | None = None,
        prog_name: str | None = None,
        complete_var: str | None = None,
        standalone_mode: bool = True,
        **extra: Any,
    ) -> Any:
        if not opted_in() or not standalone_mode:
            return super().main(args, prog_name, complete_var, standalone_mode, **extra)
        argv = list(sys.argv[1:] if args is None else args)
        try:
            rv = super().main(argv, prog_name, complete_var, standalone_mode=False, **extra)
        except CliFailure as failure:
            fail(failure, json_output=requested_json(argv))
        except click.UsageError as error:
            path = error.ctx.command_path if error.ctx is not None else "afd"
            fail(
                usage_failure(
                    error.format_message(),
                    f'Run "{path} --help" to see its arguments, options and subcommands',
                ),
                json_output=requested_json(argv),
            )
        except click.ClickException as error:
            fail(
                CliFailure(
                    "failure",
                    "COMMAND_FAILED",
                    error.format_message(),
                    'Run "afd --help" or the command with --help, and "afd status" to check '
                    "the connection",
                ),
                json_output=requested_json(argv),
            )
        except click.Abort:
            fail(
                CliFailure(
                    "failure",
                    "CANCELLED",
                    "Aborted",
                    "Run the command again, and answer its prompt or pass its options",
                ),
                json_output=requested_json(argv),
            )
        except Exception as error:  # noqa: BLE001 - every failure is a CommandResult here
            fail(
                failure_from_exception(
                    "failure",
                    "Unexpected error",
                    error,
                    "INTERNAL_ERROR",
                    "This is a bug in the afd CLI; report it with the command that was run",
                ),
                json_output=requested_json(argv),
            )
        sys.exit(rv if isinstance(rv, int) else 0)
