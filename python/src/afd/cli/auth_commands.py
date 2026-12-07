"""``afd auth`` commands: OAuth 2.1 login, status, refresh and logout (``spec/authorization.md``, M9).

Mirrors ``packages/cli/src/commands/auth.ts``.
"""

from __future__ import annotations

import asyncio
import json
import signal
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, NoReturn

import click

from afd.cli.agent_contract import (
    FORMAT_ENV,
    CliFailure,
    SubcommandGroup,
    failure_from_exception,
    opted_in,
    usage_failure,
    wants_json,
)
from afd.cli.credentials import redact_url
from afd.cli.oauth_client import (
    DEFAULT_LOGIN_TIMEOUT_S,
    OAUTH_CLIENT_ID_ENV,
    OAUTH_CLIENT_SECRET_ENV,
    OAUTH_ISSUER_ENV,
    OAuthFlowError,
    login_with_oauth,
    resolve_oauth_bearer_token,
)
from afd.cli.oauth_protocol import (
    EXPIRY_SKEW_SECONDS,
    canonical_resource_uri,
    is_token_expiring,
)
from afd.cli.output import print_info, print_success, print_warning
from afd.cli.terminal import terminal_text
from afd.cli.token_store import (
    StoredOAuthTokenSummary,
    TokenStoreError,
    clear_stored_tokens,
    delete_stored_token,
    get_token_store_path,
    list_stored_tokens,
)

TokenState = Literal["valid", "expiring", "expired", "no-expiry"]


def _resolve_target_url(url_arg: str | None) -> str:
    if url_arg:
        return url_arg
    main_mod = sys.modules.get("afd.cli.main")
    state = main_mod._load_state() if main_mod is not None else {}
    saved = state.get("server")
    if not saved:
        if opted_in():
            raise usage_failure(
                "Server URL required, and no connection is saved",
                'Pass <url>, or run "afd connect <url>" first',
            )
        click.echo(
            f"{click.style('✗ Error:', fg='red')} "
            'Server URL required. Pass <url> or run "afd connect <url>" first.',
            err=True,
        )
        sys.exit(1)
    return str(saved)


def _exit_oauth_failure(prefix: str, exc: Exception) -> NoReturn:
    """Report an OAuth failure and exit 1: a ``CommandResult`` failure with ``AFD_FORMAT``."""
    if opted_in():
        raise failure_from_exception(
            "failure",
            prefix,
            exc,
            "TOKEN_STORE_ERROR" if isinstance(exc, TokenStoreError) else "OAUTH_FAILED",
            'Run "afd auth status" to inspect stored sessions, or "afd auth login <url>" to '
            "sign in again",
        ) from exc
    _print_oauth_failure(prefix, exc)
    sys.exit(1)


def _exit_usage(message: str) -> NoReturn:
    """A refused option: ``INVALID_COMMAND_ARGS`` (2) with ``AFD_FORMAT``, else exit 1."""
    if opted_in():
        raise usage_failure(message)
    click.echo(f"{click.style('✗ Error:', fg='red')} {message}.", err=True)
    sys.exit(1)


def _print_oauth_failure(prefix: str, exc: Exception) -> None:
    if isinstance(exc, (OAuthFlowError, TokenStoreError)):
        click.echo(
            f"{click.style('✗ Error:', fg='red')} {terminal_text(f'{prefix}: {exc.message}')}",
            err=True,
        )
        if exc.suggestion:
            click.echo(
                f"{click.style('Suggestion:', dim=True)} {terminal_text(exc.suggestion)}",
                err=True,
            )
        return
    click.echo(
        f"{click.style('✗ Error:', fg='red')} {terminal_text(f'{prefix}: {exc}')}",
        err=True,
    )


def _token_state(expires_at: int | None, now_seconds: int | None = None) -> TokenState:
    if expires_at is None:
        return "no-expiry"
    now = int(time.time()) if now_seconds is None else now_seconds
    if now >= expires_at:
        return "expired"
    if is_token_expiring(expires_at, now, EXPIRY_SKEW_SECONDS):
        return "expiring"
    return "valid"


def _format_expiry_iso(expires_at: int) -> str:
    return datetime.fromtimestamp(expires_at, tz=UTC).isoformat().replace("+00:00", "Z")


def _print_summary_text(summary: StoredOAuthTokenSummary) -> None:
    state = _token_state(summary.expires_at)
    if state == "valid":
        state_label = click.style("valid", fg="green")
    elif state == "expiring":
        state_label = click.style("expiring soon", fg="yellow")
    elif state == "expired":
        state_label = click.style("expired", fg="red")
    else:
        state_label = click.style("no expiry", dim=True)

    click.echo(
        f"  {click.style(terminal_text(redact_url(summary.resource)), bold=True)} ({state_label})"
    )
    click.echo(
        f"    {click.style('Issuer:', dim=True)}        {terminal_text(redact_url(summary.issuer))}"
    )
    click.echo(
        f"    {click.style('Client ID:', dim=True)}     {terminal_text(redact_url(summary.client_id))}"
    )
    if summary.scope:
        click.echo(f"    {click.style('Scopes:', dim=True)}        {terminal_text(summary.scope)}")
    if summary.expires_at is not None:
        click.echo(
            f"    {click.style('Expires:', dim=True)}       {terminal_text(_format_expiry_iso(summary.expires_at))}"
        )
    click.echo(
        f"    {click.style('Refresh token:', dim=True)} {'yes' if summary.has_refresh_token else 'no'}"
    )


@click.group(name="auth", cls=SubcommandGroup)
def auth_group() -> None:
    """Authenticate with OAuth 2.1 MCP servers (PKCE S256)."""


@auth_group.command("login")
@click.argument("url", required=False, default=None)
@click.option(
    "--client-id",
    default=None,
    help=(
        "OAuth client ID or Client ID Metadata Document HTTPS URL "
        f"(also read from {OAUTH_CLIENT_ID_ENV})"
    ),
)
@click.option(
    "--client-secret-file",
    type=click.Path(dir_okay=False, path_type=Path),
    default=None,
    help=(
        f"Owner-only file holding a pre-registered client secret (or set {OAUTH_CLIENT_SECRET_ENV})"
    ),
)
@click.option("--scope", default=None, help="Space-separated OAuth scopes to request")
@click.option(
    "--issuer",
    default=None,
    help=(
        "Authorization server issuer (required when using a client secret; "
        f"also read from {OAUTH_ISSUER_ENV})"
    ),
)
@click.option(
    "--redirect-port",
    type=int,
    default=None,
    help="Loopback callback port on 127.0.0.1 (default: ephemeral port)",
)
@click.option(
    "--browser/--no-browser",
    default=True,
    help="Open the system browser automatically (use --no-browser to print URL only)",
)
@click.option(
    "--offline/--no-offline",
    default=True,
    help="Automatically request offline_access when advertised by the server",
)
@click.option(
    "--timeout",
    type=int,
    default=int(DEFAULT_LOGIN_TIMEOUT_S * 1000),
    show_default=True,
    help="Maximum time to wait for browser authorization in milliseconds",
)
@click.option(
    "-f",
    "--format",
    "output_format",
    type=click.Choice(["json", "text"]),
    default=None,
    help=f"Output format, text unless {FORMAT_ENV} sets it (--json also selects json)",
)
@click.pass_context
def auth_login(
    ctx: click.Context,
    url: str | None,
    client_id: str | None,
    client_secret_file: Path | None,
    scope: str | None,
    issuer: str | None,
    redirect_port: int | None,
    browser: bool,
    offline: bool,
    timeout: int,
    output_format: str | None,
) -> None:
    """Sign in to a protected MCP server via OAuth 2.1 authorization code + PKCE (S256)."""
    json_output = wants_json(ctx, output_format)
    target_url = _resolve_target_url(url)

    if timeout <= 0:
        _exit_usage("Invalid --timeout: must be a positive integer in milliseconds")

    if redirect_port is not None and (redirect_port < 1 or redirect_port > 65535):
        _exit_usage("Invalid --redirect-port: must be an integer between 1 and 65535")

    no_browser = (not browser) or (not sys.stdin.isatty()) or (not sys.stdout.isatty())

    def on_auth_url(auth_url: str) -> None:
        if json_output:
            # Keep stdout clean JSON; print the interactive URL to stderr.
            click.echo(
                f"Open this URL in your browser to authorize:\n{terminal_text(auth_url)}",
                err=True,
            )
        else:
            print_info("Open this URL in your browser to authorize:")
            click.echo(f"  {terminal_text(auth_url)}")
            click.echo()

    async def _run_login() -> Any:
        cancel_event = asyncio.Event()
        loop = asyncio.get_running_loop()
        installed: list[signal.Signals] = []
        for signum in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(signum, cancel_event.set)
                installed.append(signum)
            except (NotImplementedError, RuntimeError, ValueError):
                pass
        try:
            return await login_with_oauth(
                target_url,
                client_id=client_id,
                client_secret_file=client_secret_file,
                scope=scope,
                issuer=issuer,
                redirect_port=redirect_port,
                no_browser=no_browser,
                offline=offline,
                login_timeout_s=timeout / 1000.0,
                cancel_event=cancel_event,
                on_authorization_url=on_auth_url,
            )
        finally:
            for signum in installed:
                loop.remove_signal_handler(signum)

    try:
        result = asyncio.run(_run_login())
    except KeyboardInterrupt:
        _exit_oauth_failure(
            "OAuth login failed",
            OAuthFlowError(
                "OAUTH_LOGIN_CANCELLED",
                "OAuth authorization was cancelled.",
                'Run "afd auth login" when you are ready to sign in.',
            ),
        )
    except Exception as exc:
        _exit_oauth_failure("OAuth login failed", exc)

    store_path = str(get_token_store_path())
    if json_output:
        payload = {
            "success": True,
            "registrationMode": result.registration_mode,
            "tokenStore": store_path,
            **result.summary.to_wire(),
        }
        click.echo(json.dumps(payload, indent=2))
    else:
        print_success("Authorized")
        click.echo()
        _print_summary_text(result.summary)
        click.echo()
        print_info(f"Tokens stored separately from config in {store_path}.")


@auth_group.command("status")
@click.argument("url", required=False, default=None)
@click.option(
    "-f",
    "--format",
    "output_format",
    type=click.Choice(["json", "text"]),
    default=None,
    help=f"Output format, text unless {FORMAT_ENV} sets it (--json also selects json)",
)
@click.pass_context
def auth_status(ctx: click.Context, url: str | None, output_format: str | None) -> None:
    """Show stored OAuth sessions (never prints token values)."""
    json_output = wants_json(ctx, output_format)
    try:
        all_entries = list_stored_tokens()
        if url is not None:
            try:
                canonical = canonical_resource_uri(url)
            except ValueError:
                canonical = url
            entries = [e for e in all_entries if e.resource == canonical]
        else:
            entries = all_entries

        if json_output:
            now = int(time.time())
            payload = {
                "tokenStore": str(get_token_store_path()),
                "sessions": [
                    {**entry.to_wire(), "state": _token_state(entry.expires_at, now)}
                    for entry in entries
                ],
            }
            click.echo(json.dumps(payload, indent=2))
            return

        if not entries:
            print_info(
                f"No stored OAuth session for {redact_url(url)}."
                if url
                else "No stored OAuth sessions."
            )
            return

        click.echo(click.style(f"Stored OAuth Sessions ({len(entries)}):", bold=True))
        click.echo()
        for entry in entries:
            _print_summary_text(entry)
            click.echo()
    except Exception as exc:
        _exit_oauth_failure("Could not read OAuth status", exc)


@auth_group.command("refresh")
@click.argument("url", required=False, default=None)
@click.option(
    "--client-secret-file",
    type=click.Path(dir_okay=False, path_type=Path),
    default=None,
    help=(
        f"Owner-only file holding a pre-registered client secret (or set {OAUTH_CLIENT_SECRET_ENV})"
    ),
)
@click.option(
    "--issuer",
    default=None,
    help=(
        "Expected authorization server issuer (required for confidential clients; "
        f"also read from {OAUTH_ISSUER_ENV})"
    ),
)
@click.option(
    "-f",
    "--format",
    "output_format",
    type=click.Choice(["json", "text"]),
    default=None,
    help=f"Output format, text unless {FORMAT_ENV} sets it (--json also selects json)",
)
@click.pass_context
def auth_refresh(
    ctx: click.Context,
    url: str | None,
    client_secret_file: Path | None,
    issuer: str | None,
    output_format: str | None,
) -> None:
    """Refresh the stored OAuth access token for an MCP server."""
    json_output = wants_json(ctx, output_format)
    target_url = _resolve_target_url(url)

    try:
        resolved = asyncio.run(
            resolve_oauth_bearer_token(
                target_url,
                force_refresh=True,
                client_secret_file=client_secret_file,
                issuer=issuer,
            )
        )
    except Exception as exc:
        _exit_oauth_failure("Could not refresh OAuth token", exc)

    if resolved is None:
        if opted_in():
            shown = redact_url(target_url)
            raise CliFailure(
                "failure",
                "NOT_FOUND",
                f"No stored OAuth session for {shown}",
                f'Run "afd auth login {shown}" first',
            )
        click.echo(
            f"{click.style('✗ Error:', fg='red')} "
            f"No stored OAuth session for {terminal_text(redact_url(target_url))}.",
            err=True,
        )
        print_info(f'Run "afd auth login {redact_url(target_url)}" first.')
        sys.exit(1)

    summary = resolved.entry.to_summary()
    if json_output:
        click.echo(json.dumps({"success": True, **summary.to_wire()}, indent=2))
    else:
        print_success("Token refreshed")
        click.echo()
        _print_summary_text(summary)


@auth_group.command("logout")
@click.argument("url", required=False, default=None)
@click.option("--all", "clear_all", is_flag=True, help="Remove all stored OAuth sessions")
def auth_logout(url: str | None, clear_all: bool) -> None:
    """Remove stored OAuth tokens for a server (or --all)."""
    try:
        if clear_all:
            count = clear_stored_tokens()
            if count == 0:
                print_warning("No stored OAuth sessions to clear.")
            else:
                print_success(f"Cleared {count} stored OAuth session(s).")
            return
        target_url = _resolve_target_url(url)
        removed = delete_stored_token(target_url)
        if removed:
            print_success(f"Removed stored OAuth session for {redact_url(target_url)}.")
        else:
            print_warning(f"No stored OAuth session found for {redact_url(target_url)}.")
    except click.ClickException:
        raise
    except Exception as exc:
        _exit_oauth_failure("Could not remove OAuth session", exc)
