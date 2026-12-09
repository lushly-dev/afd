"""
AFD CLI main module.

Provides the Click-based command-line interface.
"""

import asyncio
import contextlib
import importlib.util
import json
import math
import os
import sys
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import click
from rich.text import Text

from afd.cli.agent_contract import (
    FORMAT_ENV,
    AgentGroup,
    CliFailure,
    ExitKind,
    default_format,
    exit_code,
    failure_from_exception,
    opted_in,
    result_kind,
    usage_failure,
    wants_json,
)
from afd.cli.auth_commands import auth_group
from afd.cli.connection import (
    ConnectedTransport,
    connect_with_auth,
    infer_transport,
    refresh_shell_oauth_if_needed,
    resolve_connection_auth,
    run_with_oauth_retry,
)
from afd.cli.credentials import (
    redact_url,
    strip_oauth_url_credentials,
    url_has_credentials,
)
from afd.cli.elicitation import interactive_elicitation, terminal_yes
from afd.cli.failures import (
    _ARGS_SUGGESTION,
    _MODULE_FAILURE,
    _call_failure,
    _check_json_args,
    _connection_failure,
    _exit_error,
    _exit_usage,
    _fail,
    _fail_with_hint,
    retryable_if_read_only,
)
from afd.cli.oauth_client import OAuthFlowError
from afd.cli.output import (
    console,
    plain,
    print_connecting,
    print_disconnecting,
    print_error,
    print_info,
    print_result,
    print_success,
    print_tool_detail,
    print_tools,
    print_warning,
)
from afd.cli.request_meta import confirm_option, meta_options, resolve_meta
from afd.cli.surface_commands import (
    approval_policy_warnings,
)
from afd.cli.surface_commands import (
    load_surface_commands as _load_surface_commands,
)
from afd.cli.surface_report import report_surface
from afd.cli.terminal import configure_stdio, terminal_text
from afd.cli.token_store import (
    TOKEN_DIR_MODE,
    TokenStoreError,
    restrict_state_file,
)
from afd.transports import (
    ElicitationHandler,
    HttpTransport,
    MockTransport,
    SseTransport,
    StreamableHttpTransport,
    Transport,
)
from afd.transports._mcp_protocol import is_afd_result

# State file for persistent connection info (restricted/verified strictly in _load_state/_save_state)
STATE_FILE = Path.home() / ".afd" / "state.json"


def validate_command_surface(commands: list[Any], options: Any = None) -> Any:
    """Run surface validation from ``afd.testing``.

    Imported on first use: ``afd.testing`` needs the ``testing`` extra (pytest),
    which the CLI does not otherwise require.
    """
    from afd.testing.surface.validate import validate_command_surface as _validate

    return _validate(commands, options)


def _load_state() -> dict[str, Any]:
    """Load CLI state from disk after verifying/restricting private permissions."""
    if STATE_FILE.exists():
        restrict_state_file(STATE_FILE)
        try:
            return json.loads(STATE_FILE.read_text())
        except (json.JSONDecodeError, OSError):
            pass
    return {}


def _save_state(state: dict[str, Any]) -> None:
    """Atomically save CLI state to disk with owner-only permissions established before writing."""
    import secrets

    from afd.cli.token_store import open_private_exclusive_file

    STATE_FILE.parent.mkdir(mode=TOKEN_DIR_MODE, parents=True, exist_ok=True)
    restrict_state_file(STATE_FILE)
    temp_path = STATE_FILE.parent / f".state.{secrets.token_hex(8)}.tmp"
    fd: int | None = None
    try:
        fd = open_private_exclusive_file(temp_path)
        payload = json.dumps(state, indent=2).encode("utf-8")
        view = memoryview(payload)
        written = 0
        while written < len(payload):
            n = os.write(fd, view[written:])
            if n <= 0:
                raise OSError("Short write to CLI state file")
            written += n
        os.close(fd)
        fd = None
        os.replace(temp_path, STATE_FILE)
    except Exception:
        if fd is not None:
            with contextlib.suppress(OSError):
                os.close(fd)
        with contextlib.suppress(OSError):
            temp_path.unlink()
        raise


def _get_transport(
    server: str | None = None,
    *,
    on_elicitation: ElicitationHandler | None = None,
    timeout: float | None = None,
    headers: dict[str, str] | None = None,
) -> Transport:
    """
    Get a transport instance.

    Args:
        server: Server URL, or a special value:
            - "mock" or a "mock:" prefix for MockTransport
            - an http(s) URL ending in /sse for SseTransport (deprecated)
            - an http(s) URL ending in /message or /messages for HttpTransport (deprecated)
            - any other http(s) URL (such as /mcp) for StreamableHttpTransport
        on_elicitation: Answers server elicitations on a Streamable HTTP transport.
        timeout: Request timeout in seconds; the transport's default when omitted.
        headers: Request headers sent with every request.

    Returns:
        Configured transport instance

    Raises:
        click.ClickException: If no server is given or saved, or the target is
            not a URL. The CLI has no stdio or named-server transport, so it
            refuses rather than "connecting" to an empty in-process server.
    """
    if server is None:
        # Load from state
        state = _load_state()
        server = state.get("server")
    if not server:
        raise CliFailure(
            "not_connected",
            "NOT_CONNECTED",
            "No server connected. Use 'afd connect <url>' first.",
            'Run "afd connect <url>" first, or pass --server <url>',
        )

    # Check for mock transport
    if server == "mock" or server.startswith("mock:"):
        return MockTransport()

    try:
        parsed = urlparse(server)
    except ValueError:  # such as "http://[", an unclosed IPv6 host
        parsed = urlparse("")
    if parsed.scheme in {"http", "https"} and parsed.netloc:
        options: dict[str, Any] = {} if timeout is None else {"timeout": timeout}
        if headers:
            options["headers"] = headers
        normalized_path = parsed.path.rstrip("/")
        if normalized_path.endswith("/message") or normalized_path.endswith("/messages"):
            return HttpTransport(server, **options)
        if normalized_path.endswith("/sse"):
            return SseTransport(server, **options)
        return StreamableHttpTransport(server, on_elicitation=on_elicitation, **options)

    raise usage_failure(
        f"'{server}' is not a server URL. Connect to a running server by URL, for example "
        "'afd connect http://localhost:3100/mcp' (MCP Streamable HTTP), or use 'afd connect mock' "
        "for testing. Named and stdio servers are not supported by the CLI.",
        "Give an http(s) URL of the server's MCP endpoint, such as http://localhost:3100/mcp",
    )


def _is_http_url(server: str | None) -> bool:
    if not server or server == "mock" or server.startswith("mock:"):
        return False
    try:
        parsed = urlparse(server)
    except ValueError:  # such as "http://[", which _get_transport refuses as no URL
        return False
    return parsed.scheme in {"http", "https"} and bool(parsed.netloc)


def _resolve_target_url(server: str | None) -> str | None:
    return server if server is not None else _load_state().get("server")


async def _open_connected_transport(
    server: str | None,
    *,
    on_elicitation: ElicitationHandler | None = None,
    timeout: float | None = None,
    headers: dict[str, str] | None = None,
    derived_route: bool = False,
) -> tuple[ConnectedTransport, Callable[[dict[str, str] | None], Transport]]:
    """Connect as :func:`_connect_transport` does. With ``AFD_FORMAT`` a failure to
    connect is ``CONNECTION_ERROR`` or ``UNAUTHORIZED`` (exit 3)."""
    try:
        return await _connect_transport(
            server,
            on_elicitation=on_elicitation,
            timeout=timeout,
            headers=headers,
            derived_route=derived_route,
        )
    except click.ClickException:
        raise
    except Exception as exc:
        if not opted_in():
            raise
        raise _connection_failure(exc, _resolve_target_url(server)) from exc


async def _connect_transport(
    server: str | None,
    *,
    on_elicitation: ElicitationHandler | None = None,
    timeout: float | None = None,
    headers: dict[str, str] | None = None,
    derived_route: bool = False,
) -> tuple[ConnectedTransport, Callable[[dict[str, str] | None], Transport]]:
    """Build and connect a transport, attaching and refreshing stored OAuth tokens for Streamable HTTP."""
    # Capture the resolved target URL once so concurrent `afd connect` calls cannot redirect
    # a stored bearer token or explicit headers to a different server during connect, refresh,
    # or retry. Pass `""` (not `None`) when empty so `_get_transport` never re-reads state.json.
    target = _resolve_target_url(server)
    pinned_target = target or ""

    def _factory(resolved_headers: dict[str, str] | None) -> Transport:
        kwargs: dict[str, Any] = {}
        if on_elicitation is not None:
            kwargs["on_elicitation"] = on_elicitation
        if timeout is not None:
            kwargs["timeout"] = timeout
        if resolved_headers is not None:
            kwargs["headers"] = resolved_headers
        return _get_transport(pinned_target, **kwargs)

    if not _is_http_url(target):
        transport = _factory(headers)
        await transport.connect()
        return (
            ConnectedTransport(
                transport=transport,
                url=target or "",
                transport_kind=None,
                explicit_headers=headers,
                store_path=None,
                used_oauth=False,
                has_refresh_token=False,
            ),
            _factory,
        )

    assert target is not None
    conn = await connect_with_auth(
        target,
        _factory,
        explicit_headers=headers,
        transport_kind=infer_transport(target),
        derived_route=derived_route,
    )
    return conn, _factory


def _headers_option(func: Any) -> Any:
    return click.option(
        "--header",
        "-H",
        "headers",
        multiple=True,
        help="Request header 'Name: value', repeatable (never saved; also read from AFD_HEADERS)",
    )(func)


def _resolve_headers(flags: tuple[str, ...]) -> dict[str, str]:
    """Headers from ``AFD_HEADERS`` and ``-H``; a malformed one is a usage error (2 with
    ``AFD_FORMAT``, else 1), as in TypeScript."""
    from afd.cli.args import resolve_headers

    try:
        return resolve_headers(flags)
    except ValueError as e:
        _exit_usage(str(e), 'Pass each header as "Name: value" in --header or AFD_HEADERS')


@click.group(cls=AgentGroup)
@click.version_option(package_name="afd")
@click.option("--json", "json_output", is_flag=True, help="Output raw JSON")
@click.option("--quiet", "-q", is_flag=True, help="Suppress non-essential output")
@click.pass_context
def cli(ctx: click.Context, json_output: bool, quiet: bool) -> None:
    """
    AFD - Agent-First Development CLI.

    Interact with MCP servers using the AFD command pattern.

    \b
    Examples:
        afd connect http://localhost:3100/mcp
        afd tools
        afd call user.create '{"name": "Alice"}'

    \b
    Output and exit codes:
        Text by default. AFD_FORMAT=json or AFD_FORMAT=text sets the default
        format and turns on these exit codes for every command, so an agent sets
        AFD_FORMAT=json once; each failure the CLI raises itself is then a
        CommandResult failure with a code and a suggestion:
          0  success
          1  the command failed (a batch with any failed command too)
          2  usage: an argument or option was refused (INVALID_COMMAND_ARGS)
          3  not connected (NOT_CONNECTED, CONNECTION_ERROR, UNAUTHORIZED)
          4  OUTCOME_UNKNOWN: the request may have been applied
        130  stream cancelled with Ctrl+C
        Without AFD_FORMAT each command keeps its earlier exit codes.
    """
    configure_stdio()
    ctx.ensure_object(dict)
    ctx.obj["json_flag"] = json_output
    ctx.obj["json_output"] = json_output or default_format() == "json"
    ctx.obj["quiet"] = quiet


@cli.command()
@click.argument("server")
@click.option(
    "--timeout",
    "-t",
    type=click.FloatRange(min=0, min_open=True),
    default=30.0,
    show_default=True,
    help="Connection timeout in seconds",
)
@_headers_option
@click.pass_context
def connect(ctx: click.Context, server: str, timeout: float, headers: tuple[str, ...]) -> None:
    """
    Connect to an MCP server.

    SERVER is the server's URL, or a special value:
    \b
    - http(s)://host/mcp       MCP Streamable HTTP endpoint (2026-07-28 or 2025)
    - http(s)://host/sse       Deprecated SSE endpoint of an AFD server
    - http(s)://host/message   Deprecated HTTP message endpoint
    - mock                     Use mock transport for testing

    Headers from -H and AFD_HEADERS are sent to check the connection and are
    never saved; give them again to each later command.

    \b
    Examples:
        afd connect http://localhost:3100/mcp
        afd connect http://localhost:3100/mcp -H "Authorization: Bearer $TOKEN"
        afd connect mock
    """
    # With AFD_FORMAT and JSON, stdout holds only the JSON result.
    json_result = opted_in() and ctx.obj.get("json_output", False)
    quiet = ctx.obj.get("quiet", False) or json_result
    if not math.isfinite(timeout):
        raise click.UsageError("--timeout must be finite")

    # Rejects a non-URL target before claiming to connect to it.
    request_headers = _resolve_headers(headers)
    if not _is_http_url(server) and server != "mock" and not server.startswith("mock:"):
        _get_transport(server, timeout=timeout, headers=request_headers)

    display_url = redact_url(server)
    if not quiet:
        print_connecting(display_url)

    async def _connect() -> None:
        conn, factory = await _open_connected_transport(
            server, timeout=timeout, headers=request_headers
        )
        try:
            # Strip OAuth query/fragment credentials before saving to state.json (M9.5).
            sanitized = strip_oauth_url_credentials(server)
            _save_state({"server": sanitized.url})

            if not quiet:
                print_success(f"Connected to {display_url}")

                # List available tools
                tools, conn = await run_with_oauth_retry(conn, lambda t: t.list_tools(), factory)
                if tools:
                    print_info(f"Available tools: {len(tools)}")
                if sanitized.stripped:
                    print_warning(
                        "OAuth credentials in the URL were stripped and not saved to state.json. "
                        'Use "afd auth login <url>" instead.'
                    )
                if url_has_credentials(sanitized.url):
                    print_warning(
                        f"The URL contains credentials and is saved in {STATE_FILE} "
                        '(readable only by you). Prefer --header "Authorization: Bearer <token>" '
                        "or AFD_HEADERS."
                    )
            if json_result:
                # Stdout holds only the result, so the warnings go to stderr.
                if sanitized.stripped:
                    click.echo(
                        "Warning: OAuth credentials in the URL were stripped and not saved to "
                        'state.json. Use "afd auth login <url>" instead.',
                        err=True,
                    )
                if url_has_credentials(sanitized.url):
                    click.echo(
                        f"Warning: the URL contains credentials and is saved in {STATE_FILE} "
                        '(readable only by you). Prefer --header "Authorization: Bearer <token>" '
                        "or AFD_HEADERS.",
                        err=True,
                    )
                click.echo(
                    json.dumps({"success": True, "data": {"server": redact_url(sanitized.url)}})
                )
            if request_headers:
                click.echo(
                    "Request headers are not saved. Pass --header again or set AFD_HEADERS "
                    "for later commands.",
                    err=True,
                )
        finally:
            await conn.transport.disconnect()

    try:
        asyncio.run(_connect())
    except click.ClickException:
        raise
    except Exception as e:
        if opted_in():
            raise _connection_failure(e, server) from e
        _fail_with_hint(e, url=server)
        sys.exit(1)


@cli.command()
@click.pass_context
def disconnect(ctx: click.Context) -> None:
    """
    Disconnect from the current server.

    Clears the saved connection state.
    """
    quiet = ctx.obj.get("quiet", False)

    state = _load_state()
    server = state.get("server")

    if not server:
        if not quiet:
            print_info("No active connection")
        return

    if not quiet:
        print_disconnecting()

    # Clear state
    _save_state({})

    if not quiet:
        print_success(f"Disconnected from {redact_url(server)}")


@cli.command()
@click.option("--server", "-s", help="Server to query (uses saved connection if omitted)")
@click.option("--filter", "-f", "pattern", help="Filter tools by name pattern")
@click.option("--detail", "-d", "tool_name", help="Show detailed info for a specific tool")
@_headers_option
@click.pass_context
def tools(
    ctx: click.Context,
    server: str | None,
    pattern: str | None,
    tool_name: str | None,
    headers: tuple[str, ...],
) -> None:
    """
    List available tools from the connected server.

    \b
    Examples:
        afd tools
        afd tools --filter user
        afd tools --detail user.create
    """
    json_output = ctx.obj.get("json_output", False)
    request_headers = _resolve_headers(headers)
    target_url = _resolve_target_url(server)

    async def _list_tools() -> None:
        conn, factory = await _open_connected_transport(server, headers=request_headers)
        try:
            tool_list, conn = await run_with_oauth_retry(conn, lambda t: t.list_tools(), factory)

            # Filter if pattern provided
            if pattern:
                tool_list = [t for t in tool_list if pattern.lower() in t.name.lower()]

            # Show detail for specific tool
            if tool_name:
                matching = [t for t in tool_list if t.name == tool_name]
                if not matching:
                    raise CliFailure(
                        "failure",
                        "COMMAND_NOT_FOUND",
                        f"Tool '{tool_name}' not found",
                        'Run "afd tools" to list the tools the server offers',
                    )

                if json_output:
                    import json as json_module

                    click.echo(
                        json_module.dumps(
                            {
                                "name": matching[0].name,
                                "description": matching[0].description,
                                "input_schema": matching[0].input_schema,
                            },
                            indent=2,
                        )
                    )
                else:
                    print_tool_detail(matching[0])
                return

            # List all tools
            if json_output:
                import json as json_module

                click.echo(
                    json_module.dumps(
                        [{"name": t.name, "description": t.description} for t in tool_list],
                        indent=2,
                    )
                )
            else:
                print_tools(tool_list)
        finally:
            await conn.transport.disconnect()

    try:
        asyncio.run(_list_tools())
    except click.ClickException:
        raise
    except Exception as e:
        _exit_error(e, url=target_url)


@cli.command()
@click.argument("tool")
@click.argument("args", required=False, default="")
@click.option("--server", "-s", help="Server to use (uses saved connection if omitted)")
@click.option(
    "--module",
    "module_path",
    type=click.Path(exists=True, dir_okay=False, path_type=Path),
    help="Load a Python file exporting registry for an in-process call",
)
@click.option("--approve", is_flag=True, help="Explicitly approve one in-process retry")
@click.option(
    "--timeout", type=click.FloatRange(min=0, min_open=True), help="Total in-process deadline in ms"
)
@click.option(
    "--idempotency-key",
    "idempotency_key",
    help=(
        "The call's idempotency key (1 to 200 of A-Z a-z 0-9 . _ ~ -): repeat a call with the "
        "same key and input and a server with the idempotency step answers it from the first"
    ),
)
@meta_options
@_headers_option
@click.pass_context
def call(
    ctx: click.Context,
    tool: str,
    args: str,
    server: str | None,
    module_path: Path | None,
    approve: bool,
    timeout: float | None,
    idempotency_key: str | None,
    meta_flags: tuple[str, ...],
    context: str | None,
    headers: tuple[str, ...],
) -> None:
    """
    Call a tool on the connected server.

    TOOL is the name of the tool to call.
    ARGS is one argument: a JSON object or key=value pairs (quote the whole
    argument when it holds several pairs or spaces). Empty means {}. A value is
    parsed as JSON when it can be (count=2, done=true) and kept as a string
    otherwise (title=milk).

    \b
    Examples:
        afd call user.list
        afd call user.create '{"name": "Alice", "email": "alice@example.com"}'
        afd call user.create 'name="Alice Smith" email=alice@example.com'
        afd call doc.get id=123 -H "Authorization: Bearer $TOKEN"
        afd call order-place sku=a --idempotency-key order-2026-11-27-1
        afd call invoice-list --context billing --meta tenant=acme
    """
    from afd.cli.args import describe_args_error, parse_tool_args
    from afd.core.idempotency import AFD_IDEMPOTENCY_KEY_META_KEY, is_idempotency_key

    json_output = ctx.obj.get("json_output", False)

    try:
        parsed_args = parse_tool_args(args)
    except ValueError as e:
        _exit_usage(describe_args_error(e), _ARGS_SUGGESTION)

    if module_path is not None and server is not None:
        raise click.UsageError("--module and --server cannot be combined")
    if module_path is not None and headers:
        raise click.UsageError("--header needs a server; --module calls run in process")
    if module_path is not None and (meta_flags or context is not None):
        raise click.UsageError("--meta and --context need a server; --module calls run in process")
    if module_path is None and (approve or timeout is not None):
        raise click.UsageError(
            "--approve and --timeout require --module; remote approval belongs to the server"
        )
    if timeout is not None and not math.isfinite(timeout):
        raise click.UsageError("--timeout must be finite")
    if idempotency_key is not None and not is_idempotency_key(idempotency_key):
        raise click.UsageError(
            "--idempotency-key must be 1 to 200 characters, each one of A-Z a-z 0-9 . _ ~ -"
        )
    request_headers = _resolve_headers(headers) if module_path is None else {}
    request_meta = resolve_meta(meta_flags, context)
    if idempotency_key is not None:
        # The key wins over a --meta entry for it, as McpClient's idempotency_key does.
        request_meta[AFD_IDEMPOTENCY_KEY_META_KEY] = idempotency_key
    if module_path is None:
        _check_json_args({"args": parsed_args, "meta": request_meta})

    async def _call_module() -> Any:
        from afd.direct import DirectCallContext, DirectClient, DirectClientOptions

        spec = importlib.util.spec_from_file_location(f"_afd_call_{uuid.uuid4().hex}", module_path)
        if spec is None or spec.loader is None:
            raise CliFailure("usage", "MODULE_LOAD_FAILED", *_MODULE_FAILURE)
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        try:
            try:
                spec.loader.exec_module(module)
            except Exception as exc:
                if not opted_in():
                    raise
                raise failure_from_exception(
                    "usage",
                    _MODULE_FAILURE[0],
                    exc,
                    "MODULE_LOAD_FAILED",
                    _MODULE_FAILURE[1],
                ) from exc
            registry = getattr(module, "registry", None)
            if registry is None:
                raise CliFailure(
                    "usage",
                    "MODULE_LOAD_FAILED",
                    "The module must export registry",
                    "Export the CommandRegistry as `registry` from the module",
                )

            async def decide(request):
                # JSON escaping keeps command-provided control characters out of the terminal.
                def plain(value):
                    return json.dumps(value, ensure_ascii=True)[1:-1]

                click.echo(
                    f"{plain(request.command)} needs approval before it runs.\n"
                    f"Action: {plain(request.summary)}\n"
                    f"Approval expires: {plain(request.expires_at)}",
                    err=True,
                )
                if approve:
                    return True
                if json_output or not sys.stdin.isatty() or not sys.stderr.isatty():
                    return False
                return await terminal_yes("Approve? [y/N] ")

            client = DirectClient(registry, DirectClientOptions(on_approval_needed=decide))
            result = await client.call(
                tool,
                parsed_args,
                DirectCallContext(timeout=timeout, idempotency_key=idempotency_key),
            )
            print_result(result, json_output=json_output)
            return result
        finally:
            if sys.modules.get(spec.name) is module:
                del sys.modules[spec.name]

    target_url = _resolve_target_url(server) if module_path is None else None

    async def _call_tool() -> Any:
        conn, factory = await _open_connected_transport(
            server,
            on_elicitation=interactive_elicitation(terminal_yes),
            headers=request_headers,
        )

        async def _invoke(transport: Transport) -> Any:
            if not request_meta:
                return await transport.call_tool(tool, parsed_args)
            # Every built-in transport sends `meta` as the request's `_meta` (K1).
            with_meta: Any = transport
            return await with_meta.call_tool(tool, parsed_args, meta=request_meta)

        try:
            try:
                result, conn = await run_with_oauth_retry(conn, _invoke, factory)
            except Exception as exc:
                if not opted_in():
                    raise
                failure = _call_failure(exc, tool, conn.url or target_url)

                async def _list_tools() -> Any:
                    nonlocal conn
                    listed, conn = await run_with_oauth_retry(
                        conn, lambda t: t.list_tools(), factory
                    )
                    return listed

                raise await retryable_if_read_only(_list_tools, tool, failure) from exc
            if opted_in() and not is_afd_result(result):
                # A tool's other content, as McpClient.call and TypeScript's client wrap it.
                result = {"success": True, "data": result}
            print_result(result, json_output=json_output)
            return result
        finally:
            await conn.transport.disconnect()

    try:
        result = asyncio.run(_call_module() if module_path is not None else _call_tool())
    except click.ClickException:
        raise
    except Exception as e:
        _exit_error(e, url=target_url)
    # Without AFD_FORMAT a failed result exits 0, as before the contract.
    if opted_in():
        code = exit_code(result_kind(result))
        if code:
            sys.exit(code)


@cli.command()
@click.argument("commands")
@click.option("--server", help="Server to use (uses saved connection if omitted)")
@click.option("--stop-on-error", "-s", is_flag=True, help="Stop execution on first error")
@click.option(
    "--timeout",
    "-t",
    type=click.IntRange(min=0),
    default=30000,
    show_default=True,
    help="Timeout for the entire batch in milliseconds",
)
@click.option(
    "--parallel",
    "-p",
    type=click.IntRange(min=1),
    default=1,
    show_default=True,
    help="Maximum parallel commands (1 = sequential)",
)
@click.option(
    "--format",
    "-f",
    "output_format",
    type=click.Choice(["json", "text"]),
    default=None,
    help=f"Output format, text unless {FORMAT_ENV} sets it (--json also selects json)",
)
@click.option("--verbose", "-v", is_flag=True, help="Show detailed output for each command")
@_headers_option
@click.pass_context
def batch(
    ctx: click.Context,
    commands: str,
    server: str | None,
    stop_on_error: bool,
    timeout: int,
    parallel: int,
    output_format: str | None,
    verbose: bool,
    headers: tuple[str, ...],
) -> None:
    """
    Execute multiple commands in a single batch request.

    COMMANDS is a JSON array, [{"command":"name","input":{}},...], or the path
    of a .json file holding one. With AFD_FORMAT set it exits 1 when any
    command fails and 4 when the batch's outcome is unknown; without it, 1 when
    the batch fails and 2 when some of its commands fail.

    \b
    Examples:
        afd batch '[{"command":"todo-create","input":{"title":"Task 1"}}]'
        afd batch ./commands.json --stop-on-error --verbose
    """
    from afd.cli.batch_stream import (
        SERVER_DEADLINE_MARGIN_S,
        batch_exit_code,
        batch_text,
        parse_batch_commands,
        run_batch,
    )

    json_output = wants_json(ctx, output_format)
    request_headers = _resolve_headers(headers)
    try:
        parsed = parse_batch_commands(commands)
    except (ValueError, OSError) as e:
        if opted_in():
            raise usage_failure(
                f"Invalid commands format: {e}",
                'Pass a JSON array, [{"command":"name","input":{}},...], or the path of a '
                ".json file holding one",
            ) from e
        _fail(f"Invalid commands format: {e}")
        click.echo(
            '\nExpected format:\n  [{"command":"todo-create","input":{"title":"Task 1"}},...]'
            "\n\nOr provide a JSON file path:\n  afd batch ./commands.json",
            err=True,
        )
        sys.exit(1)
    _check_json_args(parsed)

    # The batch deadline runs on the server: wait a margin past it for the answer, and
    # never less than the default request timeout, as TypeScript's client does.
    batch_timeout = max(30.0, timeout / 1000 + SERVER_DEADLINE_MARGIN_S)
    target_url = _resolve_target_url(server)

    async def _batch() -> dict[str, Any]:
        conn, factory = await _open_connected_transport(
            server,
            on_elicitation=interactive_elicitation(terminal_yes),
            timeout=batch_timeout,
            headers=request_headers,
        )
        try:

            async def _call_batch_tool(tool_name: str, tool_args: dict[str, Any]) -> Any:
                nonlocal conn
                res, conn = await run_with_oauth_retry(
                    conn,
                    lambda t: t.call_tool(tool_name, tool_args),
                    factory,
                )
                return res

            return await run_batch(
                _call_batch_tool,
                parsed,
                {
                    "stopOnError": stop_on_error,
                    "timeout": timeout,
                    "parallelism": parallel,
                },
                server_url=conn.url,
            )
        finally:
            await conn.transport.disconnect()

    try:
        result = asyncio.run(_batch())
    except click.ClickException:
        raise
    except Exception as e:
        _exit_error(
            e,
            url=target_url,
            prefix="Batch execution error",
            code="COMMAND_EXECUTION_ERROR",
            suggestion='Check the connection with "afd status" before repeating the batch',
        )

    if json_output:
        click.echo(json.dumps(result, indent=2, ensure_ascii=False))
    else:
        click.echo("\n".join(batch_text(result, verbose=verbose)))
    code = batch_exit_code(result)
    if code:
        sys.exit(code)


@cli.command()
@click.argument("name")
@click.argument("args", required=False, default="")
@click.option("--server", "-s", help="Server to use (uses saved connection if omitted)")
@click.option(
    "--timeout",
    "-t",
    type=click.IntRange(min=0),
    default=60000,
    show_default=True,
    help="Timeout in milliseconds (0: no deadline)",
)
@click.option(
    "--format",
    "-f",
    "output_format",
    type=click.Choice(["json", "text"]),
    default=None,
    help=(
        f"Output format, text unless {FORMAT_ENV} sets it: json prints one chunk per line "
        "(--json also selects it)"
    ),
)
@click.option("--progress/--no-progress", default=True, help="Show or hide progress updates")
@confirm_option
@meta_options
@_headers_option
@click.pass_context
def stream(
    ctx: click.Context,
    name: str,
    args: str,
    server: str | None,
    timeout: int,
    output_format: str | None,
    progress: bool,
    confirm: bool,
    meta_flags: tuple[str, ...],
    context: str | None,
    headers: tuple[str, ...],
) -> None:
    """
    Execute a command with streaming results (Ctrl+C to cancel).

    NAME is the command; ARGS is a JSON object or key=value pairs (quote values
    with spaces). The server must serve AFD's POST /stream/<command> next to its
    MCP endpoint, as the TypeScript server does. Exits 1 on an error chunk (4
    for OUTCOME_UNKNOWN with AFD_FORMAT set) and 130 when cancelled with Ctrl+C
    or SIGTERM. With JSON, a failure before the stream starts is one
    CommandResult failure line with AFD_FORMAT set, else an error chunk.

    \b
    Examples:
        afd stream export-run format=csv
        afd stream export-run '{"format": "csv"}' --format json --no-progress
        afd stream ledger-purge --confirm --context billing
    """
    import signal

    from afd.cli.args import describe_args_error, parse_tool_args
    from afd.cli.batch_stream import EXIT_CANCELLED, StreamPrinter
    from afd.client import McpClient, McpClientConfig
    from afd.client_stream import stream_error_chunk

    json_output = wants_json(ctx, output_format)
    try:
        parsed_args = parse_tool_args(args)
    except ValueError as e:
        _exit_usage(describe_args_error(e), _ARGS_SUGGESTION)
    request_headers = _resolve_headers(headers)
    request_meta = resolve_meta(meta_flags, context)
    _check_json_args({"args": parsed_args, "meta": request_meta})

    url = server or _load_state().get("server")
    if url and (url == "mock" or url.startswith("mock:")):
        raise usage_failure(
            "Streaming needs an HTTP server URL; the mock transport has no stream endpoint.",
            "Connect to a server that serves POST /stream/<command>, or pass --server <url>",
        )
    if _is_http_url(url):
        assert url is not None
        try:
            asyncio.run(
                resolve_connection_auth(
                    url,
                    request_headers,
                    transport=infer_transport(url),
                    derived_route=True,
                )
            )
        except Exception as e:
            from afd.cli.credentials import redact_urls_in_text

            if opted_in():
                raise _connection_failure(e, url) from e
            if json_output:
                click.echo(
                    json.dumps(
                        stream_error_chunk(
                            {
                                "code": e.code
                                if isinstance(e, OAuthFlowError)
                                else "STREAM_FAILED",
                                "message": redact_urls_in_text(str(e)),
                                "suggestion": (
                                    redact_urls_in_text(e.suggestion)
                                    if isinstance(e, (OAuthFlowError, TokenStoreError))
                                    and e.suggestion
                                    else "Check the connection and retry the stream"
                                ),
                            },
                            0,
                            True,
                        ),
                        ensure_ascii=False,
                        separators=(",", ":"),
                    )
                )
            else:
                _fail_with_hint(e, url=url, prefix="Stream failed")
            sys.exit(1)
    transport = _get_transport(url, headers=request_headers)

    def dump(chunk: dict[str, Any]) -> None:
        click.echo(json.dumps(chunk, ensure_ascii=False, separators=(",", ":")))

    printer = StreamPrinter(show_progress=progress, write=lambda text: click.echo(text, nl=False))
    failed = False
    failed_kind: ExitKind = "failure"
    cancel: asyncio.Event | None = None

    async def _stream() -> None:
        nonlocal failed, failed_kind, cancel
        cancel = asyncio.Event()
        loop = asyncio.get_running_loop()
        handled = []
        for signum in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(signum, cancel.set)
                handled.append(signum)
            except (NotImplementedError, RuntimeError, ValueError):
                pass  # Windows: Ctrl+C arrives as KeyboardInterrupt instead.
        client = McpClient(
            McpClientConfig(
                url=str(url or ""),
                auto_reconnect=False,
                headers=request_headers,
                # One request and exit: no tools/list.
                refresh_tools_on_connect=False,
            ),
            transport=transport,
        )
        try:
            try:
                await client.connect()
            except Exception as exc:
                if not opted_in():
                    raise
                raise _connection_failure(exc, url) from exc
            if not json_output and progress:
                click.echo(
                    click.style(f"Streaming {terminal_text(name)}... (Ctrl+C to cancel)", dim=True)
                )
                click.echo()
            async for chunk in client.stream(
                name,
                parsed_args,
                timeout=timeout / 1000 if timeout else None,
                cancel=cancel,
                idle_timeout=None,  # -t bounds the stream, and -t 0 means no limit, as in TypeScript
                meta=request_meta or None,
                confirm=confirm,
            ):
                from afd.cli.batch_stream import redact_stream_chunk

                chunk = redact_stream_chunk(chunk)
                if json_output:
                    dump(chunk)
                    chunk_failed = chunk.get("type") == "error"
                else:
                    chunk_failed = printer.handle(chunk)
                if chunk_failed and not failed:
                    failed = True
                    if chunk.get("type") == "error":
                        failed_kind = result_kind({"success": False, "error": chunk.get("error")})
        finally:
            for signum in handled:
                loop.remove_signal_handler(signum)
            await client.disconnect()

    interrupted = False
    try:
        asyncio.run(_stream())
    except KeyboardInterrupt:
        interrupted = True
    except click.ClickException:
        raise
    except Exception as e:
        from afd.cli.credentials import redact_urls_in_text

        if json_output:
            dump(
                stream_error_chunk(
                    {
                        "code": "STREAM_FAILED",
                        "message": redact_urls_in_text(str(e)),
                        "suggestion": "Check the connection and retry the stream",
                    },
                    0,
                    True,
                )
            )
        else:
            _fail(f"Stream failed: {e}")
        sys.exit(1)
    if interrupted or (cancel is not None and cancel.is_set()):
        printer.clear_progress()
        if not json_output:
            click.echo()
            click.echo(click.style("⚠ Stream cancelled by user", fg="yellow"))
        sys.exit(EXIT_CANCELLED)
    if failed:
        sys.exit(exit_code(failed_kind))


@cli.command()
@click.pass_context
def status(ctx: click.Context) -> None:
    """
    Show current connection status.

    Displays the currently connected server and connection state.
    """
    json_output = ctx.obj.get("json_output", False)

    state = _load_state()
    server = state.get("server")
    shown_server = redact_url(server) if isinstance(server, str) else server

    if json_output:
        click.echo(
            json.dumps(
                {
                    "connected": server is not None,
                    "server": shown_server,
                },
                indent=2,
            )
        )
        return

    if shown_server:
        print_success(f"Connected to: {shown_server}")
    else:
        print_info("Not connected to any server")
        print_info("Use 'afd connect <server>' to connect")


@cli.command()
@click.option("--server", "-s", help="Server to validate")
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
@_headers_option
@click.pass_context
def validate(
    ctx: click.Context,
    server: str | None,
    surface: bool,
    similarity_threshold: float,
    skip_category: tuple[str, ...],
    suppress: tuple[str, ...],
    strict: bool,
    verbose: bool,
    headers: tuple[str, ...],
) -> None:
    """
    Validate server connection/tools, or run cross-command surface validation.

    A mutation or destructive tool whose _meta has no approval policy gets a
    MISSING_APPROVAL_POLICY warning (an error with --strict).
    """
    json_output = ctx.obj.get("json_output", False)
    request_headers = _resolve_headers(headers)
    target_url = _resolve_target_url(server)

    async def _validate_connection() -> None:
        results: dict[str, Any] = {
            "connection": False,
            "tools_listed": False,
            "tool_count": 0,
            "errors": [],
        }
        conn: ConnectedTransport | None = None
        try:
            conn, factory = await _open_connected_transport(server, headers=request_headers)
            results["connection"] = True

            tools, conn = await run_with_oauth_retry(conn, lambda t: t.list_tools(), factory)
            results["tools_listed"] = True
            results["tool_count"] = len(tools)
            warnings = [
                {"tool": tool.name, **warning}
                for tool in tools
                for warning in approval_policy_warnings(tool)
            ]
            results["warnings"] = warnings
            failed = strict and bool(warnings)

            if json_output:
                click.echo(json.dumps(results, indent=2))
            else:
                print_success("Connection: OK")
                print_success(f"Tools listed: {len(tools)}")
                for warning in warnings:
                    print_warning(f"{warning['tool']} {warning['path']}: {warning['message']}")
                if failed:
                    print_error("Validation failed: warnings are errors with --strict")
                else:
                    print_success("Validation passed!")
            if failed:
                sys.exit(1)

        except click.ClickException:
            raise
        except Exception as e:
            from afd.cli.credentials import redact_urls_in_text

            results["errors"].append(redact_urls_in_text(str(e)))
            if json_output:
                click.echo(json.dumps(results, indent=2))
            else:
                _fail_with_hint(e, url=target_url, prefix="Validation failed")
            sys.exit(1)
        finally:
            if conn is not None:
                await conn.transport.disconnect()

    async def _validate_surface() -> None:
        from afd.cli.surface_skills import check_skill_catalog
        from afd.testing.surface.types import SurfaceValidationOptions

        conn: ConnectedTransport | None = None
        try:
            conn, factory = await _open_connected_transport(server, headers=request_headers)
            loaded, conn = await run_with_oauth_retry(conn, _load_surface_commands, factory)
            commands, configured_contexts, source_warnings = loaded
            result = validate_command_surface(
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
            _fail_with_hint(e, url=target_url, prefix="Surface validation failed")
            sys.exit(1)
        finally:
            if conn is not None:
                await conn.transport.disconnect()

    try:
        asyncio.run(_validate_surface() if surface else _validate_connection())
    except click.ClickException:
        raise
    except Exception as e:
        _exit_error(e, url=target_url)


@cli.command()
@_headers_option
@click.pass_context
def shell(ctx: click.Context, headers: tuple[str, ...]) -> None:
    """
    Start an interactive shell.

    Provides a REPL for calling tools interactively. A call's arguments are a
    JSON object or key=value pairs. Use 'exit' or Ctrl+D to quit.
    """
    from rich.prompt import Prompt

    from afd.cli.args import describe_args_error, parse_tool_args

    request_headers = _resolve_headers(headers)

    state = _load_state()
    server = state.get("server")

    if not server:
        if opted_in():
            raise CliFailure(
                "not_connected",
                "NOT_CONNECTED",
                "No server connected. Use 'afd connect <server>' first.",
                'Run "afd connect <url>" first',
            )
        print_error("No server connected. Use 'afd connect <server>' first.")
        sys.exit(1)

    console.print(
        Text.assemble(("AFD Shell", "bold"), " - Connected to ", plain(redact_url(server), "cyan"))
    )
    console.print("[dim]Type 'help' for commands, 'exit' to quit[/dim]\n")

    async def _shell() -> None:
        conn, factory = await _open_connected_transport(server, headers=request_headers)

        try:
            while True:
                try:
                    line = Prompt.ask("[cyan]afd[/cyan]")
                except EOFError:
                    break

                line = line.strip()
                if not line:
                    continue

                if line in ("exit", "quit"):
                    break

                if line == "help":
                    console.print()
                    console.print(Text("Commands:", style="bold"))
                    console.print(
                        Text(
                            "  tools              List available tools\n"
                            "  call <tool> [args] Call a tool with a JSON object or key=value pairs\n"
                            "  help               Show this help\n"
                            "  exit               Exit the shell\n"
                        )
                    )
                    continue

                # A failed request prints its error and the prompt returns, as in
                # TypeScript's shell; only exit, quit or Ctrl+D end it.
                if line == "tools":
                    try:
                        conn, _ = await refresh_shell_oauth_if_needed(conn, factory)
                        tool_list, conn = await run_with_oauth_retry(
                            conn, lambda t: t.list_tools(), factory
                        )
                        print_tools(tool_list)
                    except Exception as e:
                        _fail_with_hint(e, url=server, prefix="Listing tools failed")
                    continue

                if line.split(maxsplit=1)[0] == "call":
                    parts = line[4:].strip().split(maxsplit=1)
                    if not parts:
                        _fail("Usage: call <name> [args]")
                        continue
                    tool_name = parts[0]
                    try:
                        tool_args = parse_tool_args(parts[1] if len(parts) > 1 else "")
                    except ValueError as e:
                        _fail(describe_args_error(e))
                        continue

                    try:
                        conn, _ = await refresh_shell_oauth_if_needed(conn, factory)

                        async def _shell_call(
                            transport: Transport,
                            _name: str = tool_name,
                            _args: dict[str, Any] = tool_args,
                        ) -> Any:
                            return await transport.call_tool(_name, _args)

                        result, conn = await run_with_oauth_retry(conn, _shell_call, factory)
                        print_result(result)
                    except Exception as e:
                        _fail_with_hint(e, url=server, prefix="Call failed")
                    continue

                console.print(plain(f"Unknown command: {line}", "yellow"))

        finally:
            await conn.transport.disconnect()

    try:
        asyncio.run(_shell())
    except KeyboardInterrupt:
        pass
    except click.ClickException:
        raise
    except Exception as e:
        _fail_with_hint(e, url=server)
        sys.exit(1)

    console.print("\n[dim]Goodbye![/dim]")


cli.add_command(auth_group)


def main() -> None:
    """Entry point for the CLI."""
    configure_stdio()
    cli()


if __name__ == "__main__":
    main()
