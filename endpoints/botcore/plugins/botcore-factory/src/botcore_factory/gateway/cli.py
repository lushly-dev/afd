"""The gateway's two command lines.

- ``factory-gateway``: what scripts and agents run anywhere on the tailnet. It calls one route
  with one token (``FACTORY_GATEWAY_URL``, ``FACTORY_GATEWAY_ROUTE``, ``FACTORY_GATEWAY_TOKEN``
  or ``FACTORY_GATEWAY_TOKEN_FILE``) and reports ``GATEWAY_UNAVAILABLE`` when it cannot reach
  the gateway. Never fall back to ``gh`` for a write.
- ``factory-gateway-admin``: the operator's, on the gateway's machine only: ``serve``,
  ``token issue|owner|list|revoke`` and ``maintenance hold|release|status|wait``. It is not
  served over any route.
"""

from __future__ import annotations

import contextlib
import json
import os
import signal
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import NoReturn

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
        from botcore_factory.private_files import read_private_file_mtime

        try:
            read_only_token_mtime = read_private_file_mtime(read_only_token)
        except (OSError, ValueError) as exc:
            raise click.UsageError(str(exc)) from None
    if fake is not None:
        from botcore_factory.gateway.github import FakeGitHub

        return FakeGitHub(
            fake,
            bot=config.bot,
            app_id=config.github_app.app_id if config.github_app is not None else None,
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
        owner=config.owner,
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
@click.option(
    "--actor",
    "actor_id",
    required=True,
    help="Such as lane@<host> or cell@<host>; a cell or foreman token names its host",
)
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


#: Clears the screen and, where the terminal supports it, its scrollback, then homes the cursor.
_CLEAR = "\033[2J\033[3J\033[H"


class _Interrupted(Exception):
    """A signal arrived while the token was on the screen."""


@token.command("owner")
@_data_option
@click.option("--label", default=None)
@click.option(
    "--issue",
    "action",
    flag_value="issue",
    help="Issue the first owner token and show it on your terminal (none may be active)",
)
@click.option(
    "--rotate",
    "action",
    flag_value="rotate",
    help="Issue a new owner token, show it, and once you press Enter revoke every other one",
)
@click.option(
    "--terminal",
    default="/dev/tty",
    show_default=True,
    type=click.Path(dir_okay=False, path_type=Path),
    hidden=True,
    help="The terminal to hand the token over on (tests pass a pseudo-terminal)",
)
def token_owner(data_dir: Path, label: str | None, action: str | None, terminal: Path) -> None:
    """Report the gateway's owner tokens, or hand a new one to the owner on the terminal.

    The owner keeps the owner token in a password manager, never in a file on a host (#4169).
    Without --issue or --rotate nothing is issued: it says which owner tokens are active, and
    creates the store, empty, if there is none. Install and import run it so. --issue and
    --rotate are run by the owner, from a terminal no agent records: the token is shown there
    once, never on standard output, standard error or in a file, and the screen is cleared when
    Enter is pressed. A token not acknowledged with Enter (end of input, an error, a signal) is
    revoked, so nobody holds a token nobody saved.
    """
    from botcore_factory.gateway.server import token_store

    store = token_store(data_dir)
    store.ensure()
    active = [r for r in store.list() if r.route == "owner" and r.active]
    ids = ", ".join(r.id for r in active)
    if action is None:
        if active:
            click.echo(f"kept: {len(active)} active owner token(s), none issued ({ids})")
        else:
            click.echo(
                "none: this gateway has no active owner token, and none is issued here. From "
                "your own terminal on this host, not an agent's, run this command with --issue."
            )
        return
    if action == "issue" and active:
        _refuse(
            f"This gateway already has {len(active)} active owner token(s) ({ids}); "
            "--rotate replaces them"
        )
    fd = _open_terminal(terminal)
    with _signals_noted() as noted:
        record = None
        acknowledged = False
        try:
            # A signal here is only noted: the token is issued whole, shown and cleared, and
            # revoked below unless Enter was pressed with no signal before it.
            if action == "issue":
                issued = store.issue_first("owner", "human", "owner", label)
            else:
                issued = store.issue("owner", "human", "owner", label)
            if issued is not None:
                record, secret = issued
                acknowledged = _hand_over(fd, secret, noted)
        finally:
            # The revoke first: a failure to close the terminal must not keep the token active.
            try:
                if record is not None and (not acknowledged or noted.signals):
                    store.revoke(record.id)
            finally:
                os.close(fd)
    if record is None:
        _refuse("Another run issued an owner token first; --rotate replaces it")
    if not acknowledged or noted.signals:
        _refuse(
            f"Not acknowledged with Enter, so {record.id} is revoked and nothing else changed; "
            "run it again from your own terminal"
        )
    replaced = []
    if action == "rotate":
        for old in active:
            store.revoke(old.id)
            replaced.append(old.id)
    tail = f"; revoked {', '.join(replaced)}" if replaced else ""
    click.echo(f"issued {record.id}: shown on the terminal and cleared, never written{tail}")


def _refuse(message: str) -> NoReturn:
    click.secho(message, fg="red", err=True)
    sys.exit(1)


def _open_terminal(terminal: Path) -> int:
    try:
        # O_NOCTTY is POSIX's; Windows has no controlling terminal to take.
        fd = os.open(terminal, os.O_RDWR | getattr(os, "O_NOCTTY", 0))
    except OSError:
        _refuse("No terminal to show the token on: run this from your own terminal on this host")
    if not os.isatty(fd):
        os.close(fd)
        _refuse(f"{terminal} is not a terminal: run this from your own terminal on this host")
    return fd


class _Noted:
    """The signals that arrived while the owner token was being handed over. ``armed`` is set
    only while the handover waits for Enter: there, the first signal ends the wait."""

    def __init__(self) -> None:
        self.signals: list[int] = []
        self.armed = False


#: What a person can send from the terminal, or a system to end a run: Ctrl-C, Ctrl-\, a
#: hang-up, a termination (SIGTERM). Ctrl-\ would otherwise end it with the token on the screen
#: and in a core. Ctrl-Z (SIGTSTP) is not watched: it suspends the run, token still shown.
_WATCHED = tuple(
    getattr(signal, name)
    for name in ("SIGINT", "SIGQUIT", "SIGTERM", "SIGHUP")
    if hasattr(signal, name)
)


@contextlib.contextmanager
def _signals_noted() -> Iterator[_Noted]:
    """While the token exists unacknowledged, a watched signal never ends the process: it is
    noted, and raised only where the handover waits for Enter, so the cleanup and the revoke
    always run. No core is written meanwhile: it would hold the token."""
    noted = _Noted()

    def note(signum: int, frame: object) -> None:
        noted.signals.append(signum)
        if noted.armed:
            noted.armed = False
            raise _Interrupted

    if sys.platform != "win32":  # Windows has no resource module and writes no core
        with contextlib.suppress(ImportError, ValueError, OSError):
            import resource

            resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    previous = {signum: signal.signal(signum, note) for signum in _WATCHED}
    try:
        yield noted
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)


def _hand_over(fd: int, secret: str, noted: _Noted) -> bool:
    """Show ``secret`` on the terminal ``fd`` until Enter, then clear the screen. False when
    it was not acknowledged: end of input, an error or a signal. The screen is cleared on every
    way out. Raw reads and writes: a terminal is not seekable, so it cannot be one buffered
    read-write file."""
    acknowledged = False
    try:
        _write_all(
            fd,
            "\nThe owner's token for this gateway, shown once and kept nowhere on this host:"
            f"\n\n  {secret}\n\nSave it in your password manager now, then press Enter to "
            "clear it from the screen. ",
        )
        if not noted.signals:
            noted.armed = True
            while True:
                key = os.read(fd, 1)
                if key in (b"\n", b"\r"):
                    acknowledged = True
                    break
                if not key:
                    break
            noted.armed = False
    except (OSError, _Interrupted):
        noted.armed = False
        acknowledged = False
    finally:
        noted.armed = False
        with contextlib.suppress(OSError):
            _write_all(fd, _CLEAR)
    return acknowledged


def _write_all(fd: int, text: str) -> None:
    data = text.encode("utf-8")
    while data:
        data = data[os.write(fd, data) :]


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


@admin_cli.group("maintenance")
def maintenance_group() -> None:
    """Hold the gateway's writes for an update, and see the service acknowledge it (#5040).

    Run as the service's account, on the gateway's machine; install-linux.sh does."""


@maintenance_group.command("hold")
@_data_option
@click.option("--id", "hold_id", required=True, help="This run's own id")
@click.option("--revision", required=True, help="The revision the update installs")
def maintenance_hold(data_dir: Path, hold_id: str, revision: str) -> None:
    """Place the hold HOLD_ID; refused when another run's hold is in place."""
    from botcore_factory.gateway import maintenance

    try:
        hold = maintenance.place_hold(data_dir, hold_id, revision)
    except (maintenance.HoldConflict, ValueError) as exc:
        _refuse(str(exc))
    click.echo(json.dumps(hold, sort_keys=True))


@maintenance_group.command("release")
@_data_option
@click.option("--id", "hold_id", required=True, help="The id the hold was placed with")
def maintenance_release(data_dir: Path, hold_id: str) -> None:
    """Lift the hold HOLD_ID; another run's hold is never lifted."""
    from botcore_factory.gateway import maintenance

    try:
        released = maintenance.release_hold(data_dir, hold_id)
    except maintenance.HoldConflict as exc:
        _refuse(str(exc))
    click.echo(json.dumps({"released": released}))


@maintenance_group.command("status")
@_data_option
def maintenance_status(data_dir: Path) -> None:
    """Print the hold in place and the service's last acknowledgment."""
    from botcore_factory.gateway import maintenance

    click.echo(
        json.dumps(
            {"hold": maintenance.read_hold(data_dir), "ack": maintenance.read_ack(data_dir)},
            sort_keys=True,
        )
    )


@maintenance_group.command("wait")
@_data_option
@click.option("--id", "hold_id", default=None, help="Wait for the service to see this hold")
@click.option("--released", is_flag=True, help="Wait for the service to see no hold")
@click.option("--pid", required=True, type=int, help="The service's process (MainPID)")
@click.option("--revision", default=None, help="The revision the service must run")
@click.option("--drained", is_flag=True, help="And no write in flight")
@click.option("--timeout", "timeout_seconds", required=True, type=float)
def maintenance_wait(
    data_dir: Path,
    hold_id: str | None,
    released: bool,
    pid: int,
    revision: str | None,
    drained: bool,
    timeout_seconds: float,
) -> None:
    """Wait for an acknowledgment from process PID written after the wait began; exit 1 with
    the reason when none comes within TIMEOUT seconds."""
    import time

    from botcore_factory.gateway import maintenance

    if (hold_id is None) == (not released):
        raise click.UsageError("pass exactly one of --id and --released")
    since = time.time()
    while True:
        now = time.time()
        reason = maintenance.acknowledged(
            maintenance.read_ack(data_dir),
            hold_id=hold_id,
            pid=pid,
            revision=revision,
            drained=drained,
            since=since,
            now=now,
        )
        if reason is None:
            click.echo(json.dumps(maintenance.read_ack(data_dir), sort_keys=True))
            return
        if now - since >= timeout_seconds:
            _refuse(f"no acknowledgment within {timeout_seconds:g} seconds: {reason}")
        time.sleep(0.2)
