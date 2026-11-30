"""The gateway's two command lines.

- ``factory-gateway``: what scripts and agents run anywhere on the tailnet. It calls one route
  with one token (``FACTORY_GATEWAY_URL``, ``FACTORY_GATEWAY_ROUTE``, ``FACTORY_GATEWAY_TOKEN``
  or ``FACTORY_GATEWAY_TOKEN_FILE``) and reports ``GATEWAY_UNAVAILABLE`` when it cannot reach
  the gateway. Never fall back to ``gh`` for a write.
- ``factory-gateway-admin``: the operator's, on the gateway's machine only: ``serve`` and
  ``token issue|list|revoke``. It is not served over any route.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import click
from botcore.host_client import create_remote_cli

from botcore_factory.gateway.commands import ROUTES
from botcore_factory.gateway.config import GatewayConfig
from botcore_factory.gateway.github import GitHub

client_cli = create_remote_cli(
    "factory-gateway",
    env_prefix="FACTORY_GATEWAY",
    unavailable_code="GATEWAY_UNAVAILABLE",
    setup_doc="docs/operations/factory-gateway.md",
)

_data_option = click.option(
    "--data",
    "data_dir",
    required=True,
    type=click.Path(file_okay=False, path_type=Path),
    help="The gateway's data directory (state, journal, tokens, uploads, mirrors)",
)


@click.group("factory-gateway-admin")
def admin_cli() -> None:
    """Run the factory gateway and manage its tokens, on the gateway's machine."""


@admin_cli.command("serve")
@_data_option
@click.option(
    "--config",
    "config_file",
    required=True,
    type=click.Path(exists=True, dir_okay=False, path_type=Path),
    help="The gateway's configuration (gateway.json)",
)
@click.option("--address", required=True, help="`tailscale ip -4`, or 127.0.0.1 behind serve")
@click.option("--port", default=8787, show_default=True, type=int)
@click.option(
    "--fake-github",
    type=click.Path(exists=True, dir_okay=False, path_type=Path),
    default=None,
    help="Serve against a fake GitHub file (local testing only)",
)
@click.option(
    "--app-key",
    type=click.Path(exists=True, dir_okay=False, path_type=Path),
    default=None,
    help="The App's private key (.pem), readable by the service user only",
)
@click.option(
    "--read-only-token",
    type=click.Path(exists=True, dir_okay=False, path_type=Path),
    default=None,
    help=(
        "The cells' read-only GitHub token file, readable by the service user only "
        "(reports ages.readOnlyToken)"
    ),
)
@click.option("--allow-any-address", is_flag=True, help="Bind beyond loopback and the tailnet")
def serve(
    data_dir: Path,
    config_file: Path,
    address: str,
    port: int,
    fake_github: Path | None,
    app_key: Path | None,
    read_only_token: Path | None,
    allow_any_address: bool,
) -> None:
    """Serve every route from one process, as the App named in the configuration."""
    from botcore.host_http import serve_hosts

    from botcore_factory.gateway.server import build_gateway_app

    config = GatewayConfig.model_validate_json(config_file.read_text(encoding="utf-8"))
    github = _github(config, data_dir, fake_github, app_key, read_only_token=read_only_token)
    _prime_mirrors(github, config)
    app = build_gateway_app(data_dir, config, github)
    try:
        serve_hosts(app, address, port, allow_any=allow_any_address)
    except ValueError as exc:
        raise click.UsageError(str(exc)) from None


def _github(
    config: GatewayConfig,
    data_dir: Path,
    fake: Path | None,
    key: Path | None,
    *,
    read_only_token: Path | None = None,
) -> GitHub:
    """The fake GitHub for local testing, or the App with its key; never both, never neither."""
    if fake is not None and key is not None:
        raise click.UsageError("Pass --fake-github or --app-key, not both")
    read_only_token_mtime: float | None = None
    if read_only_token is not None:
        from botcore_factory.gateway.github_app import read_private_file_mtime

        try:
            read_only_token_mtime = read_private_file_mtime(read_only_token)
        except (OSError, ValueError) as exc:
            raise click.UsageError(str(exc)) from None
    if fake is not None:
        from botcore_factory.gateway.github import FakeGitHub

        return FakeGitHub(
            fake,
            bot=config.bot,
            read_only_token_mtime=read_only_token_mtime,
            read_only_token_path=read_only_token,
        )
    if key is None or config.github_app is None:
        raise click.UsageError(
            "Writing to GitHub needs githubApp {appId, installationId} in the configuration and "
            "--app-key <the App's .pem>; pass --fake-github instead to test locally"
        )
    from botcore_factory.gateway.github_app import GitHubApp, read_private_key_with_mtime

    try:
        private_key, key_mtime = read_private_key_with_mtime(key)
    except (OSError, ValueError) as exc:
        raise click.UsageError(str(exc)) from None
    return GitHubApp(
        app_id=config.github_app.app_id,
        installation_id=config.github_app.installation_id,
        private_key=private_key,
        bot=config.bot,
        data_dir=data_dir,
        key_mtime=key_mtime,
        read_only_token_mtime=read_only_token_mtime,
        read_only_token_path=read_only_token,
    )


def _prime_mirrors(github: GitHub, config: GatewayConfig) -> None:
    """Fetch each repository's main into its mirror before serving, so the first upload is
    not the one that waits for a whole history. A failure is reported, not fatal: an upload
    fetches again."""
    fetch = getattr(github, "fetch_main", None)
    if fetch is None:
        return
    from botcore_factory.gateway.github import GitHubRefused, GitHubUnavailable

    for repo in config.repositories:
        try:
            fetch(repo)
        except (GitHubRefused, GitHubUnavailable) as exc:
            click.secho(f"Could not fetch {repo}'s main yet: {exc}", fg="yellow", err=True)


@admin_cli.group("token")
def token() -> None:
    """Issue, list and revoke callers' tokens. Each opens one route and names one actor."""


@token.command("issue")
@_data_option
@click.option("--route", required=True, type=click.Choice(list(ROUTES)))
@click.option(
    "--kind", required=True, type=click.Choice(["human", "agent", "service"]), help="Actor kind"
)
@click.option("--actor", "actor_id", required=True, help="Such as lane@<host> or cell-3")
@click.option("--label", default=None)
def token_issue(data_dir: Path, route: str, kind: str, actor_id: str, label: str | None) -> None:
    """Issue a token; it is printed once and only its digest is kept."""
    from botcore_factory.gateway.server import token_store

    head, at, host = actor_id.rpartition("@")
    if route == "heartbeat" and not (head and at and host):
        raise click.BadParameter(
            "A heartbeat token reports for one host: name it as lane-heartbeat@<host>",
            param_hint="--actor",
        )
    record, secret = token_store(data_dir).issue(route, kind, actor_id, label)
    click.echo(json.dumps({**record.public(), "token": secret}, indent=2))


@token.command("list")
@_data_option
def token_list(data_dir: Path) -> None:
    """List tokens without their secrets."""
    from botcore_factory.gateway.server import token_store

    click.echo(json.dumps([r.public() for r in token_store(data_dir).list()], indent=2))


@token.command("revoke")
@_data_option
@click.argument("token_id")
def token_revoke(data_dir: Path, token_id: str) -> None:
    """Revoke TOKEN_ID from the gateway's next call."""
    from botcore_factory.gateway.server import token_store

    record = token_store(data_dir).revoke(token_id)
    if record is None:
        click.secho(f"No token {token_id}", fg="red", err=True)
        sys.exit(1)
    click.echo(json.dumps(record.public(), indent=2))
