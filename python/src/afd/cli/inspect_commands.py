"""``afd status`` and ``afd validate``: commands that inspect a server and report on it.

Both reach the server through :mod:`afd.cli.main`'s connection helpers, looked up on that
module when they run, so a test that patches ``afd.cli.main`` reaches them too.
"""

from __future__ import annotations

import asyncio
import importlib
import sys
from types import ModuleType
from typing import Any, NoReturn

import click

from afd.cli.agent_contract import (
    CliFailure,
    failure_from_exception,
    format_option,
    headers_option,
    opted_in,
    print_failure,
    usage_failure,
    wants_json,
)
from afd.cli.connection import ConnectedTransport, infer_transport, run_with_oauth_retry
from afd.cli.connection_results import connection_data, echo_success
from afd.cli.credentials import redact_urls_in_text
from afd.cli.failures import _connection_failure, _exit_error, _fail_with_hint
from afd.cli.output import print_error, print_info, print_success
from afd.cli.surface_report import report_surface
from afd.transports.base import ToolExecutionError, Transport, TransportError


def _main() -> ModuleType:
    return importlib.import_module("afd.cli.main")


@click.command()
@headers_option
@format_option
@click.pass_context
def status(ctx: click.Context, headers: tuple[str, ...], output_format: str | None) -> None:
    """
    Show current connection status.

    Connects to the saved server to check that it answers. A server that cannot
    be reached is reported, not a failure: it exits 0. With JSON, data is
    {connected, url, transport, serverInfo}; {connected: false} when no server is
    saved; and {connected: false, url, transport, error: {code, message,
    suggestion, retryable}} when the saved server cannot be reached.
    """
    json_result = wants_json(ctx, output_format)
    request_headers = _main()._resolve_headers(headers)

    server = _main()._load_state().get("server")
    if not isinstance(server, str) or not server:
        if json_result:
            echo_success({"connected": False})
        else:
            print_info("Not connected to any server")
            print_info("Use 'afd connect <server>' to connect")
        return

    async def _check() -> dict[str, Any]:
        conn, _factory = await _main()._connect_transport(server, headers=request_headers)
        try:
            return connection_data(
                connected=True,
                url=server,
                transport_kind=conn.transport_kind,
                transport=conn.transport,
            )
        finally:
            await conn.transport.disconnect()

    try:
        data = asyncio.run(_check())
    except Exception as e:
        failure = e if isinstance(e, CliFailure) else _connection_failure(e, server)
        data = connection_data(
            connected=False,
            url=server,
            transport_kind=infer_transport(server) if _main()._is_http_url(server) else None,
        )
        data["error"] = {
            **failure.error,
            "message": redact_urls_in_text(failure.error["message"]),
            "suggestion": redact_urls_in_text(failure.error["suggestion"]),
        }

    if json_result:
        echo_success(data)
        return
    shown = data["url"]
    if data["connected"]:
        info = data.get("serverInfo")
        if info:
            named = " ".join([info["name"], *([info["version"]] if "version" in info else [])])
            print_success(f"Connected to: {shown} ({named})")
        else:
            print_success(f"Connected to: {shown}")
        return
    error = data["error"]
    print_error(error["message"])
    print_info(f"Suggestion: {error['suggestion']}")


@click.command()
@click.option("--server", "-s", help="Server to validate")
@click.option(
    "--category",
    "-c",
    default=None,
    help='Validate only tools in this category (_meta.category, or "<name>-" name prefix)',
)
@click.option(
    "--execute",
    is_flag=True,
    help=(
        "Also call read-only tools and validate their CommandResult; "
        "skips mutation/destructive and unmarked tools"
    ),
)
@click.option("--surface", is_flag=True, help="Run cross-command surface validation")
@click.option(
    "--similarity-threshold",
    type=float,
    default=0.7,
    show_default=True,
    help="Similarity threshold for surface validation",
)
@click.option(
    "--skip-category",
    multiple=True,
    help="Skip a category during surface validation (repeatable)",
)
@click.option(
    "--suppress",
    multiple=True,
    help="Suppress a surface validation rule, rule:command pair, or skill rule:skill (repeatable)",
)
@click.option("--strict", is_flag=True, help="Treat warnings as errors in validation")
@click.option("--verbose", "-v", is_flag=True, help="Show detailed validation output")
@headers_option
@format_option
@click.pass_context
def validate(
    ctx: click.Context,
    server: str | None,
    category: str | None,
    execute: bool,
    surface: bool,
    similarity_threshold: float,
    skip_category: tuple[str, ...],
    suppress: tuple[str, ...],
    strict: bool,
    verbose: bool,
    headers: tuple[str, ...],
    output_format: str | None,
) -> None:
    """
    Validate the server's tool listing against AFD standards, or run surface validation.

    By default, validate inspects tools/list: names, descriptions, input schemas,
    _meta.examples and approval policies. No tool is executed. A mutation or
    destructive tool whose _meta has no approval policy gets a
    MISSING_APPROVAL_POLICY warning (an error with --strict).

    With --execute, only tools positively marked read-only
    (annotations.readOnlyHint: true or _meta.mutation: false) are called and
    their CommandResult validated. Tools marked mutation: true or destructive:
    true, or carrying no read-only marker, are never called; they are reported
    as skipped. Each call uses _meta.examples[0].input when advertised, else {}.

    With JSON, a pass is a CommandResult whose data is the report ({mode:
    "commands", valid, executed, strict, category?, summary, results}, or mode
    "surface"); a fail is VALIDATION_FAILED (exit 1) with the report in
    error.details.
    """
    json_output = wants_json(ctx, output_format)

    if surface and execute:
        conflict = usage_failure(
            "--surface and --execute cannot be used together",
            "Run afd validate --surface to lint the surface, "
            "or afd validate --execute to call read-only tools",
        )
        if opted_in():
            raise conflict
        print_failure(conflict.error, json_output=json_output)
        sys.exit(1)

    request_headers = _main()._resolve_headers(headers)
    target_url = _main()._resolve_target_url(server)

    def _validation_error(exc: Exception, connected: bool, prefix: str, rerun: str) -> NoReturn:
        """Report a validation that could not complete and exit 1 (3 for a failed
        connection with ``AFD_FORMAT``), as a ``CommandResult`` failure with JSON."""
        failure = (
            failure_from_exception(
                "failure",
                prefix,
                exc,
                "COMMAND_EXECUTION_ERROR",
                f'Check the connection with "afd status", then run "{rerun}" again',
            )
            if connected
            else _connection_failure(exc, target_url)
        )
        if opted_in():
            raise failure from exc
        if json_output:
            print_failure(failure.error, json_output=True)
        else:
            _fail_with_hint(exc, url=target_url, prefix=prefix)
        sys.exit(1)

    async def _validate_commands() -> None:
        from afd._client_errors import _classify_call_exception
        from afd.cli.command_validation import (
            ToolValidation,
            get_execution_input,
            get_execution_skip_reason,
            matches_category,
            report_command_validation,
            validate_tool_listing,
            validate_tool_result,
        )
        from afd.testing.validators import ValidationResult

        conn: ConnectedTransport | None = None
        try:
            conn, factory = await _main()._open_connected_transport(server, headers=request_headers)
            tools, conn = await run_with_oauth_retry(conn, lambda t: t.list_tools(), factory)

            if category:
                tools = [tool for tool in tools if matches_category(tool, category)]

            results: list[ToolValidation] = []
            for tool in tools:
                listing = validate_tool_listing(tool)
                if not execute:
                    results.append(ToolValidation(name=tool.name, validation=listing))
                    continue

                skipped = get_execution_skip_reason(tool)
                if skipped is not None:
                    results.append(
                        ToolValidation(name=tool.name, validation=listing, skipped=skipped)
                    )
                    continue

                exec_input = get_execution_input(tool)
                tool_name = tool.name

                async def _invoke(
                    transport: Transport,
                    *,
                    name: str = tool_name,
                    args: dict[str, Any] = exec_input,
                ) -> Any:
                    return await transport.call_tool(name, args)

                try:
                    raw, conn = await run_with_oauth_retry(conn, _invoke, factory)
                    called = validate_tool_result(raw)
                except ToolExecutionError as exc:
                    called = validate_tool_result(
                        {
                            "success": False,
                            "error": {
                                "code": "TOOL_ERROR",
                                "message": redact_urls_in_text(str(exc)) or "Tool execution failed",
                                "suggestion": "Check the tool arguments and try again",
                            },
                        }
                    )
                except (TransportError, TimeoutError, OSError) as exc:
                    cause, _ = _classify_call_exception(exc)
                    called = validate_tool_result(cause)
                except Exception as exc:
                    results.append(
                        ToolValidation(
                            name=tool.name,
                            validation=listing,
                            error=redact_urls_in_text(str(exc) or type(exc).__name__),
                        )
                    )
                    continue
                results.append(
                    ToolValidation(
                        name=tool.name,
                        validation=ValidationResult(
                            valid=listing.valid and called.valid,
                            errors=[*listing.errors, *called.errors],
                            warnings=[*listing.warnings, *called.warnings],
                        ),
                    )
                )

            if not report_command_validation(
                results,
                execute=execute,
                strict=strict,
                category=category,
                json_output=json_output,
                verbose=verbose,
            ):
                sys.exit(1)

        except click.ClickException:
            raise
        except Exception as e:
            _validation_error(e, conn is not None, "Validation failed", "afd validate")
        finally:
            if conn is not None:
                await conn.transport.disconnect()

    async def _validate_surface() -> None:
        from afd.cli.surface_skills import check_skill_catalog
        from afd.testing.surface.types import SurfaceValidationOptions

        conn: ConnectedTransport | None = None
        try:
            conn, factory = await _main()._open_connected_transport(server, headers=request_headers)
            loaded, conn = await run_with_oauth_retry(conn, _main()._load_surface_commands, factory)
            commands, configured_contexts, source_warnings = loaded
            result = _main().validate_command_surface(
                commands,
                SurfaceValidationOptions(
                    similarity_threshold=similarity_threshold,
                    skip_categories=list(skip_category),
                    suppressions=list(suppress),
                    strict=strict,
                    configured_contexts=configured_contexts or None,
                ),
            )
            skill_check, conn = await run_with_oauth_retry(
                conn, lambda t: check_skill_catalog(t, suppress), factory
            )
            if not report_surface(
                result,
                skill_check,
                source_warnings,
                strict=strict,
                json_output=json_output,
                verbose=verbose,
            ):
                sys.exit(1)
        except click.ClickException:
            raise
        except Exception as e:
            _validation_error(
                e, conn is not None, "Surface validation failed", "afd validate --surface"
            )
        finally:
            if conn is not None:
                await conn.transport.disconnect()

    try:
        asyncio.run(_validate_surface() if surface else _validate_commands())
    except click.ClickException:
        raise
    except Exception as e:
        _exit_error(e, url=target_url)
