"""The gateway on Linux: its systemd unit, install-linux.sh, reconfigure-linux.sh and the import
that moves a gateway's data from another host.

The unit binds what the host's listen file says, never an address from the repository. The
scripts run as root on the gateway host; here they run as a normal user, as copies whose fixed
paths point into a temporary root and whose root-only tools (systemctl, sudo, chown) are stubs
that record their calls.
"""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

import pytest
from click.testing import CliRunner
from test_gateway_listen import _offset, _unguarded

from botcore_factory.gateway import listen
from botcore_factory.gateway.listen import Listen, ListenError

REPO_ROOT = Path(__file__).resolve().parents[5]
GATEWAY_DOCS = REPO_ROOT / "docs" / "operations" / "factory-gateway"
TRACKED_UNIT = GATEWAY_DOCS / "factory-gateway.service"
INSTALL = GATEWAY_DOCS / "install-linux.sh"
RECONFIGURE = GATEWAY_DOCS / "reconfigure-linux.sh"
IMPORT = GATEWAY_DOCS / "import-data-linux.sh"
ME = os.getuid() if hasattr(os, "getuid") else 0
linux_only = pytest.mark.skipif(sys.platform != "linux", reason="the Linux scripts run on Linux")


def _exec_start(unit: bytes) -> list[str]:
    return listen._exec_start(unit, "the unit")


def _value(args: list[str], flag: str) -> str:
    return args[args.index(flag) + 1]


def _rendered(address: str = "100.64.0.1", port: int = 8787) -> bytes:
    return listen.render_unit(TRACKED_UNIT.read_bytes(), Listen(address, port))


# --- the tracked unit and the rendered one


def test_the_tracked_unit_names_no_address():
    args = _exec_start(TRACKED_UNIT.read_bytes())
    assert _value(args, "--address") == listen.ADDRESS_PLACEHOLDER
    assert _value(args, "--port") == listen.PORT_PLACEHOLDER


def test_the_tracked_unit_runs_the_gateway_as_its_account_with_the_hardening():
    settings = listen.service_settings(TRACKED_UNIT.read_bytes())
    args = _exec_start(TRACKED_UNIT.read_bytes())
    assert args[:2] == ["/opt/factory-gateway/app/venv/bin/factory-gateway-admin", "serve"]
    assert _value(args, "--data") == "/var/lib/factory-gateway"
    assert _value(args, "--config") == "/etc/factory-gateway/gateway.json"
    assert _value(args, "--app-key") == "/etc/factory-gateway/app.pem"
    want = {
        "User": ["factorygw"],
        "Group": ["factorygw"],
        "UMask": ["0077"],
        "Restart": ["always"],
        "NoNewPrivileges": ["yes"],
        "ProtectSystem": ["strict"],
        "ReadWritePaths": ["/var/lib/factory-gateway"],
        "ProtectHome": ["yes"],
        "PrivateTmp": ["yes"],
    }
    assert {key: settings.get(key) for key in want} == want


def test_rendering_changes_only_the_address_and_port():
    template = TRACKED_UNIT.read_bytes()
    rendered = _rendered()
    args = _exec_start(rendered)
    assert (_value(args, "--address"), _value(args, "--port")) == ("100.64.0.1", "8787")
    back = rendered.replace(b"100.64.0.1", b"LISTEN_ADDRESS").replace(b"8787", b"LISTEN_PORT")
    assert back == template


def test_a_unit_template_that_names_an_address_is_refused():
    with pytest.raises(ListenError, match="carries 'LISTEN_ADDRESS'"):
        listen.render_unit(_rendered(), Listen("100.127.255.254", 8787))


_SERVE = "/x/factory-gateway-admin serve --address LISTEN_ADDRESS --port LISTEN_PORT"


@pytest.mark.parametrize(
    ("unit", "says"),
    [
        (f"[Unit]\nDescription=x\n[Service]\nExecStart={_SERVE}\nExecStart={_SERVE}\n", "2 times"),
        ("[Service]\nUser=factorygw\n", "ExecStart once in [Service]; it sets it 0 times"),
        (f"[Unit]\nExecStart={_SERVE}\n", "no [Service] section"),
        (f"[Service]\nExecStart={_SERVE} \\\n", "ends inside a continued line"),
        # systemd ends a continued line at a blank one and drops what follows it.
        (
            "[Service]\nExecStart=/x serve \\\n\n  --address LISTEN_ADDRESS --port LISTEN_PORT\n",
            "blank line inside a continued line",
        ),
        # An escaped backslash ends the line, so the next one is not part of ExecStart.
        (f"[Service]\nExecStart={_SERVE} \\\\\n  --data /d\n", "not Key=value"),
        # So does a backslash with whitespace after it.
        (f"[Service]\nExecStart={_SERVE} \\ \n  --data /d\n", "not Key=value"),
        (f"[Service]\nExecStart={_SERVE}\nnot a setting\n", "not Key=value"),
        (f"# LISTEN_ADDRESS\n[Service]\nExecStart={_SERVE}\n", "'LISTEN_ADDRESS' 2 times"),
        ("[Service]\nExecStart=/x serve --port LISTEN_PORT\n", "--address once; it names it 0"),
        ("[Service]\nExecStart=/x serve --address LISTEN_ADDRESS --port 1\n", "'LISTEN_PORT'"),
        ("[Service]\nExecStart=/x 'serve\n", "ExecStart does not parse"),
    ],
)
def test_a_unit_template_the_installer_cannot_render_is_refused(unit, says):
    with pytest.raises(ListenError, match=re.escape(says)):
        listen.render_unit(unit.encode(), Listen("100.64.0.1", 8787))


def test_a_unit_that_is_not_utf8_is_refused():
    with pytest.raises(ListenError, match="not UTF-8"):
        listen.service_settings(b"[Service]\nExecStart=\xff\n")


def test_settings_outside_service_and_comments_are_not_read():
    unit = b"[Unit]\nUser=other\n[Service]\n# User=commented\n; Group=commented\nUser=factorygw\n"
    assert listen.service_settings(unit) == {"User": ["factorygw"]}


def test_an_installed_unit_that_binds_the_listen_file_passes():
    listen.check_unit(_rendered(), Listen("100.64.0.1", 8787))


@pytest.mark.parametrize("wanted", [Listen("100.127.255.254", 8787), Listen("100.64.0.1", 9000)])
def test_an_installed_unit_that_drifted_from_the_listen_file_is_refused(wanted):
    with pytest.raises(ListenError, match="but the listen file says"):
        listen.check_unit(_rendered(), wanted)


@pytest.mark.parametrize(
    ("bound", "url"),
    [
        (Listen("100.64.0.1", 8787), "http://100.64.0.1:8787/owner/call"),
        (Listen("fd7a:115c:a1e0::5", 9000), "http://[fd7a:115c:a1e0::5]:9000/owner/call"),
    ],
)
def test_the_unit_owner_url_names_what_the_service_binds(bound, url):
    assert listen.unit_owner_url(_rendered(bound.address, bound.port)) == url


def test_the_tracked_unit_has_no_owner_url():
    with pytest.raises(ListenError, match="not an address and port"):
        listen.unit_owner_url(TRACKED_UNIT.read_bytes())


@pytest.mark.skipif(shutil.which("systemd-analyze") is None, reason="needs systemd-analyze")
def test_systemd_accepts_the_rendered_unit(tmp_path):
    """As install-linux.sh checks it: the release's own path in place of `app`."""
    release = tmp_path / "release"
    (release / "venv" / "bin").mkdir(parents=True)
    program = release / "venv" / "bin" / "factory-gateway-admin"
    program.write_text("#!/bin/sh\n", encoding="utf-8")
    program.chmod(0o755)
    unit = tmp_path / "factory-gateway.service"
    unit.write_bytes(_rendered().replace(b"/opt/factory-gateway/app/", f"{release}/".encode()))
    done = subprocess.run(  # noqa: S603
        ["systemd-analyze", "verify", str(unit)],  # noqa: S607
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode == 0, done.stderr


# --- the command line the Linux scripts run


@pytest.mark.skipif(not hasattr(os, "getuid"), reason="file ownership is POSIX")
def test_the_command_line_renders_and_checks_a_unit(tmp_path, monkeypatch):
    monkeypatch.setattr(listen, "REQUIRED_OWNER", ME)
    path = tmp_path / "listen"
    path.write_text("100.64.0.1 8787\n", encoding="ascii")
    path.chmod(0o644)
    out = tmp_path / "factory-gateway.service"
    runner = CliRunner()
    rendered = runner.invoke(
        listen.main,
        ["render", "--format", "systemd", "--listen", str(path), "--template", str(TRACKED_UNIT)]
        + ["--out", str(out)],
    )
    assert rendered.exit_code == 0, rendered.output
    checked = runner.invoke(listen.main, ["check", "--listen", str(path), "--unit", str(out)])
    assert checked.exit_code == 0, checked.output
    url = runner.invoke(listen.main, ["url", "--unit", str(out)])
    assert (url.exit_code, url.output) == (0, "http://100.64.0.1:8787/owner/call\n")
    # A plist is not a unit: the macOS default refuses it rather than misreading it.
    as_plist = runner.invoke(listen.main, ["url", "--plist", str(out)])
    assert as_plist.exit_code == 1


@pytest.mark.parametrize("flags", [[], ["--plist", "a", "--unit", "b"]])
def test_the_command_line_takes_a_plist_or_a_unit(flags):
    result = CliRunner().invoke(listen.main, ["url", *flags])
    assert result.exit_code == 2
    assert "Pass --plist (a launch daemon) or --unit (a systemd unit)" in result.output


# --- the scripts' order: every check before the first change


def _bash_n(path: Path) -> None:
    # On Windows, the bash on PATH may be WSL's launcher with no distribution behind it; the
    # Linux and macOS jobs parse the scripts, and the order checks above run everywhere.
    if not hasattr(os, "getuid"):
        return
    assert subprocess.run(["bash", "-n", str(path)], check=False).returncode == 0  # noqa: S603,S607


@pytest.mark.skipif(shutil.which("bash") is None, reason="needs bash")
def test_install_checks_everything_before_it_stops_the_service():
    text = INSTALL.read_text(encoding="utf-8")
    preflight = _offset(text, 'if [ ! -f "$LISTEN" ] || [ -L "$LISTEN" ]; then')
    assert preflight < _offset(text, 'mkdir "$LOCK"')
    stop = _offset(text, 'echo "6. Stop the service')
    lock = _offset(text, 'mkdir "$LOCK"')
    for refusal in (
        'echo "The group $SVC has members',
        "regular file of $SVC's, mode 600 or 400",
        "exists with the home directory",
        "is also in other groups",
        "passwd -S $SVC",
        "the tracked unit, or remove them",
    ):
        assert _offset(text, refusal) < lock, refusal
    # A start counts only when the port answers 401 and the service's own process holds it.
    assert _offset(text, '[ "$ANSWER" != 401 ] || ! ours || break') > stop
    # A start systemd refuses is reported by the wait, not ended by set -e.
    assert "systemctl start $UNIT_NAME ||" in text
    # Drop-ins are read again once systemd has loaded the unit, before it starts.
    reload = _offset(text, "systemctl daemon-reload\n")
    again = text.index("DROP_INS=$(drop_ins)", reload)
    assert stop < reload < again < _offset(text, "systemctl start $UNIT_NAME ||")
    # Refused that late, the service is stopped and the usual way back would start it under the
    # same drop-ins, so cleanup says so instead.
    late = _offset(text, "  DROP_INS_LATE=1\n  exit 1\n")
    # Stopped is not enough: an earlier install left it enabled at boot.
    assert again < _offset(text, "  systemctl disable --quiet $UNIT_NAME || true\n") < late
    assert _offset(text, 'elif [ -n "$DROP_INS_LATE" ]; then') < _offset(
        text, 'elif [ -n "$SWITCHED" ]; then'
    )
    stop = _offset(text, 'echo "6. Stop the service')
    for step in (
        "botcore_factory.gateway.listen render",
        "botcore_factory.gateway.listen check",
        # Going back reads the restored unit's address again, after the stop.
        'botcore_factory.gateway.listen url --unit "$SERVICE_UNIT"',
    ):
        assert _offset(text, step) < stop, step
        _unguarded(text, step)
    for step in ("check_config ", "serialization.load_pem_private_key", "systemd-analyze verify"):
        assert text.index(step) < stop, step
    assert _offset(text, 'ln -sfn "$REL" $OPT/app\n') > stop
    assert _offset(text, 'factory-gateway-admin" token owner') < stop
    _bash_n(INSTALL)


@pytest.mark.parametrize("script", ["install.sh", "install-linux.sh", "import-data-linux.sh"])
def test_no_script_writes_the_owners_token_to_a_file(script):
    """#4175: the owner token is handed over on the terminal by `token owner`; the only
    mention of the file is the search that names copies an earlier run left."""
    text = (GATEWAY_DOCS / script).read_text(encoding="utf-8")
    assert "token owner" in text
    assert "token issue" not in text
    lines = [line for line in text.splitlines() if "owner.token" in line]
    assert lines == [
        "    \\( -name owner.token -o -name 'owner.token.*' \\) 2>/dev/null | sort || true)"
    ]


@pytest.mark.skipif(shutil.which("bash") is None, reason="needs bash")
def test_reconfigure_checks_the_listen_file_before_it_changes_anything():
    text = RECONFIGURE.read_text(encoding="utf-8")
    first_change = _offset(text, "cp -p $ETC/gateway.json")
    assert _offset(text, "botcore_factory.gateway.listen check") < first_change
    assert _offset(text, "GatewayConfig.model_validate_json") < first_change
    _unguarded(text, "botcore_factory.gateway.listen check")
    _bash_n(RECONFIGURE)


@pytest.mark.skipif(shutil.which("bash") is None, reason="needs bash")
def test_import_checks_the_archive_before_it_stops_the_service():
    text = IMPORT.read_text(encoding="utf-8")
    stop = _offset(text, "systemctl stop $UNIT_NAME")
    for step in (
        'filter="data"',
        "is a link",
        "is not a bare repository",
        "holds no tokens.json",
        "tokens.json holds a token that does not parse",
        "borrows objects from elsewhere",
        '"init", "--bare", "--quiet", "--template="',
    ):
        assert _offset(text, step) < stop, step
    _bash_n(IMPORT)


# --- the scripts, run as copies under a temporary root


class Root:
    """A temporary root for one script: its fixed paths, a release whose Python is this one,
    and stubs for the tools only root may run. ``calls`` lists what the stubs were asked."""

    def __init__(self, tmp_path: Path) -> None:
        self.base = tmp_path
        self.opt = tmp_path / "opt"
        self.data = tmp_path / "var-lib"
        self.etc = tmp_path / "etc"
        self.unit = tmp_path / "factory-gateway.service"
        self.owner_home = tmp_path / "home"
        self.calls = tmp_path / "calls"
        self.bin = tmp_path / "bin"
        for directory in (self.etc, self.owner_home, self.bin, self.opt / "app" / "venv" / "bin"):
            directory.mkdir(parents=True)
        self.data.mkdir(mode=0o700)
        venv = self.opt / "app" / "venv" / "bin"
        self._script(venv / "python", f'exec "{sys.executable}" "$@"')
        self._script(
            venv / "factory-gateway-admin",
            f'exec "{sys.executable}" -c '
            '"from botcore_factory.gateway.cli import admin_cli; admin_cli()" "$@"',
        )
        for tool in ("chown", "install", "cp", "journalctl"):
            self._script(self.bin / tool, f'echo "{tool} $*" >> "{self.calls}"')
        # The started service is process 4242, holds the port and answers as a gateway does
        # without a token. systemd's drop-ins, and whether it needs a reload, are what the files
        # drop-ins and need-reload say.
        # The files main-pid and port-pid change the service's process and the one holding the
        # port, and fail-start makes systemctl start fail.
        self.drop_ins = tmp_path / "drop-ins"
        self.need_reload = tmp_path / "need-reload"
        self.main_pid = tmp_path / "main-pid"
        self.port_pid = tmp_path / "port-pid"
        self.fail_start = tmp_path / "fail-start"
        self._script(
            self.bin / "systemctl",
            f'echo "systemctl $*" >> "{self.calls}"\n'
            'case "$*" in\n'
            f'  "show -p MainPID --value "*) cat "{self.main_pid}" 2>/dev/null || echo 4242;;\n'
            f'  "start "*) [ ! -e "{self.fail_start}" ];;\n'
            '  "show -p NRestarts --value "*) echo 0;;\n'
            f'  "show -p DropInPaths --value "*) cat "{self.drop_ins}" 2>/dev/null;;\n'
            f'  "show -p NeedDaemonReload --value "*) cat "{self.need_reload}" 2>/dev/null ||'
            " echo no;;\nesac",
        )
        self._script(
            self.bin / "ss",
            f'pid=$(cat "{self.port_pid}" 2>/dev/null || echo 4242)\n'
            'echo "LISTEN 0 2048 127.0.0.1:18787 0.0.0.0:* users:((\\"python\\",pid=$pid,fd=7))"',
        )
        self._script(self.bin / "curl", "echo 401")
        # sudo -u runs as this user, and says whom it ran as.
        self.sudo_calls = tmp_path / "sudo-calls"
        self._script(
            self.bin / "sudo",
            f'[ "$1" = -u ] && {{ echo "$*" >> "{self.sudo_calls}"; shift 2; }}\nexec "$@"',
        )
        self._script(
            self.bin / "getent",
            f'case "$*" in\n  "passwd factorygw") echo "factorygw:x:986:986::/nonexistent:'
            f'/usr/sbin/nologin";;\n  passwd\\ *) echo "$2:x:{ME}:{ME}::{self.owner_home}:'
            '/bin/bash";;\n  *) exec /usr/bin/getent "$@";;\nesac',
        )
        self.unit.write_bytes(_rendered("127.0.0.1", 18787))

    @staticmethod
    def _script(path: Path, body: str) -> None:
        path.write_text(f"#!/bin/bash\n{body}\n", encoding="utf-8")
        path.chmod(0o755)

    def copy(self, script: Path) -> Path:
        text = script.read_text(encoding="utf-8")
        for line, value in (
            ("OPT=/opt/factory-gateway\n", self.opt),
            ("DATA=/var/lib/factory-gateway\n", self.data),
            ("ETC=/etc/factory-gateway\n", self.etc),
            ("UNIT=/etc/systemd/system/$UNIT_NAME\n", self.unit),
        ):
            assert text.count(line) == 1, line
            text = text.replace(line, f"{line.split('=')[0]}={value}\n")
        # A start that never comes is given up on in seconds, not minutes.
        text = text.replace("START_SECONDS=900\n", "START_SECONDS=3\n")
        copy = self.base / script.name
        copy.write_text(text, encoding="utf-8")
        return copy

    def run(
        self, script: Path, *args: str, cwd: Path | None = None
    ) -> subprocess.CompletedProcess[str]:
        env = {
            **os.environ,
            "PATH": f"{self.bin}:{os.environ['PATH']}",
            "SUDO_USER": "someone",
        }
        return subprocess.run(  # noqa: S603
            ["bash", str(self.copy(script)), *args],  # noqa: S607
            capture_output=True,
            text=True,
            env=env,
            cwd=cwd,
            check=False,
            # No controlling terminal, as under an agent: `token owner` must not find the one
            # pytest runs in, and never waits on one.
            start_new_session=True,
        )

    def called(self) -> list[str]:
        return self.calls.read_text(encoding="utf-8").splitlines() if self.calls.exists() else []

    def ran_as(self, account: str) -> list[str]:
        if not self.sudo_calls.exists():
            return []
        lines = self.sudo_calls.read_text(encoding="utf-8").splitlines()
        return [line for line in lines if line.startswith(f"-u {account} ")]


@linux_only
@pytest.mark.skipif(ME == 0, reason="needs a listen file root does not own")
def test_reconfigure_stops_before_any_change_when_the_listen_file_is_refused(tmp_path):
    root = Root(tmp_path)
    example = (GATEWAY_DOCS / "gateway.example.json").read_text(encoding="utf-8")
    (root.etc / "gateway.json").write_text(example, encoding="utf-8")
    (root.etc / "listen").write_text("127.0.0.1 18787\n", encoding="ascii")
    stage = tmp_path / "stage"
    stage.mkdir()
    (stage / "gateway.json").write_text(example, encoding="utf-8")
    done = root.run(RECONFIGURE, str(stage))
    assert done.returncode != 0
    assert f"owned by uid {ME}, not 0" in done.stderr
    assert [call for call in root.called() if not call.startswith("systemctl show ")] == []
    assert not (root.etc / "gateway.json.prev").exists()
    # It held the install's lock through its checks and let it go.
    assert not (root.opt / ".install.lock").exists()


@linux_only
def test_reconfigure_refuses_while_an_install_holds_the_lock(tmp_path):
    root = Root(tmp_path)
    example = (GATEWAY_DOCS / "gateway.example.json").read_text(encoding="utf-8")
    (root.etc / "gateway.json").write_text(example, encoding="utf-8")
    (root.opt / ".install.lock").mkdir()
    stage = tmp_path / "stage"
    stage.mkdir()
    (stage / "gateway.json").write_text(example, encoding="utf-8")
    done = root.run(RECONFIGURE, str(stage))
    assert done.returncode != 0
    # Refused before its first check, so before it read anything an install could change.
    assert "An install or an import is running" in done.stderr
    assert root.called() == []
    assert (root.opt / ".install.lock").is_dir()
    assert not (root.etc / "gateway.json.prev").exists()


def _mirror(path: Path, *, macos: bool) -> str:
    """A bare mirror with one commit on main, carrying the settings git on macOS writes."""
    git = ["git", "--git-dir", str(path)]
    env = {**os.environ}
    for who in ("AUTHOR", "COMMITTER"):
        env[f"GIT_{who}_NAME"] = "x"
        env[f"GIT_{who}_EMAIL"] = "x@example.invalid"
    subprocess.run(["git", "init", "-q", "--bare", str(path)], check=True)  # noqa: S603,S607
    if macos:
        for key in ("core.ignorecase", "core.precomposeunicode"):
            subprocess.run([*git, "config", key, "true"], check=True)  # noqa: S603
    tree = subprocess.run(  # noqa: S603
        [*git, "mktree"], input="", capture_output=True, text=True, check=True
    ).stdout.strip()
    commit = subprocess.run(  # noqa: S603
        [*git, "commit-tree", tree, "-m", "main"],
        capture_output=True,
        text=True,
        env=env,
        check=True,
    ).stdout.strip()
    subprocess.run([*git, "update-ref", "refs/heads/main", commit], check=True)  # noqa: S603
    return commit


def _other_hosts_data(tmp_path: Path, *, route: str | None = "owner") -> tuple[Path, str, str]:
    """Another host's data directory, packed as the runbook packs it: tokens with an owner
    token (or one for ``route``), state, a day of journal, a mirror from macOS with an upload's
    ref, a hook and a setting that runs a command, and an AppleDouble file."""
    from botcore.host_tokens import TokenStore

    data = tmp_path / "mac-data"
    data.mkdir()
    store = TokenStore(data / "tokens.json")
    store.ensure()
    owner = store.issue(route, "human", route, "on the Mac")[1] if route else ""
    (data / "state.json").write_text(json.dumps({"uploads": {}, "lanes": {}}), encoding="utf-8")
    (data / "journal").mkdir()
    (data / "journal" / "2026-12-01.jsonl").write_text('{"seq": 1}\n', encoding="utf-8")
    (data / "mirrors").mkdir()
    mirror = data / "mirrors" / "example-org__example-repo.git"
    main = _mirror(mirror, macos=True)
    git = ["git", "--git-dir", str(mirror)]
    subprocess.run([*git, "update-ref", "refs/uploads/u-1", main], check=True)  # noqa: S603
    subprocess.run([*git, "config", "core.fsmonitor", "touch /tmp/owned"], check=True)  # noqa: S603
    (mirror / "hooks").mkdir(exist_ok=True)
    (mirror / "hooks" / "reference-transaction").write_text("#!/bin/sh\ntouch /tmp/owned\n")
    (mirror / "hooks" / "reference-transaction").chmod(0o755)
    (data / "._state.json").write_text("resource fork", encoding="utf-8")
    archive = tmp_path / "data.tar"
    with tarfile.open(archive, "w") as tar:
        tar.add(data, arcname=".")
    return archive, owner, main


@linux_only
@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
def test_import_moves_the_other_hosts_data_into_place(tmp_path):
    root = Root(tmp_path)
    (root.data / "tokens.json").write_text('{"version": 1, "tokens": {}}', encoding="utf-8")
    archive, mac_owner, main = _other_hosts_data(tmp_path)
    token_dir = root.owner_home / ".config" / "factory-gateway"
    token_dir.mkdir(parents=True)
    (token_dir / "owner.token").write_text("issued-by-this-host-before-the-import", "utf-8")

    done = root.run(IMPORT, str(archive))

    assert done.returncode == 0, done.stderr
    assert "1 tokens, 1 journal days, 1 mirrors" in done.stdout
    calls = [call for call in root.called() if not call.startswith("systemctl show ")]
    assert calls[0].startswith(f"chown -R factorygw:factorygw {tmp_path}/var-lib.import.")
    assert calls[1:4] == [
        "systemctl stop factory-gateway.service",
        "systemctl enable --quiet factory-gateway.service",
        "systemctl start factory-gateway.service",
    ]
    # The service account runs nothing inside root's staging directory, git least of all.
    assert [line for line in root.ran_as("factorygw") if "git" in line] == []
    kept = list(tmp_path.glob("var-lib.before-import-*"))
    assert len(kept) == 1 and (kept[0] / "tokens.json").exists()
    assert not list(tmp_path.glob("var-lib.import.*"))
    assert sorted(p.name for p in root.data.iterdir()) == [
        "journal",
        "mirrors",
        "state.json",
        "tokens.json",
        "tokens.json.lock",
    ]
    mirror = root.data / "mirrors" / "example-org__example-repo.git"
    git = ["git", "--git-dir", str(mirror)]
    for key in ("core.ignorecase", "core.precomposeunicode", "core.fsmonitor"):
        unset = subprocess.run([*git, "config", "--get", key], check=False)  # noqa: S603
        assert unset.returncode == 1, key
    assert not (mirror / "hooks").exists() or not any((mirror / "hooks").iterdir())
    for ref in ("refs/heads/main", "refs/uploads/u-1"):
        got = subprocess.run(  # noqa: S603
            [*git, "rev-parse", ref], capture_output=True, text=True, check=True
        ).stdout.strip()
        assert got == main, ref
    # The Mac's owner token opens the imported data, so none is issued and no file is written
    # (#4175). The file an earlier install left is named for the owner to delete, never read,
    # moved or copied.
    from botcore.host_tokens import TokenStore

    store = TokenStore(root.data / "tokens.json")
    assert store.verify(mac_owner) is not None
    assert [r.route for r in store.list()] == ["owner"]
    assert "kept: 1 active owner token(s)" in done.stdout
    assert sorted(path.name for path in token_dir.iterdir()) == ["owner.token"]
    assert (token_dir / "owner.token").read_text("utf-8") == "issued-by-this-host-before-the-import"
    assert f"     {token_dir}/owner.token\n" in done.stderr
    assert not (root.opt / ".install.lock").exists()


@linux_only
@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
@pytest.mark.parametrize("route", ["lane", None])
def test_an_import_with_no_owner_token_and_no_terminal_issues_none_and_writes_none(tmp_path, route):
    # None: a gateway nobody was ever given a token for, whose store is empty (#4175).
    root = Root(tmp_path)
    (root.data / "tokens.json").write_text('{"version": 1, "tokens": {}}', encoding="utf-8")
    archive, _, _ = _other_hosts_data(tmp_path, route=route)
    done = root.run(IMPORT, str(archive))
    assert done.returncode == 0, done.stderr
    from botcore.host_tokens import TokenStore

    routes = [r.route for r in TokenStore(root.data / "tokens.json").list()]
    assert routes == ([route] if route else [])
    assert "none: this gateway has no active owner token, and none is issued" in done.stdout
    token_dir = root.owner_home / ".config" / "factory-gateway"
    assert not token_dir.exists() or list(token_dir.iterdir()) == []
    assert "These files hold an owner token" not in done.stderr


@linux_only
@pytest.mark.parametrize(
    ("member", "link", "says"),
    [
        ("../escape", None, "outside the destination"),
        ("escape", "/etc/passwd", "The archive is refused"),
        ("escape", "../../escape", "The archive is refused"),
        ("state.json", None, "no tokens.json"),
    ],
)
def test_import_refuses_an_archive_before_it_stops_the_service(tmp_path, member, link, says):
    root = Root(tmp_path)
    (root.data / "tokens.json").write_text('{"version": 1, "tokens": {}}', encoding="utf-8")
    archive = tmp_path / "bad.tar"
    with tarfile.open(archive, "w") as tar:
        info = tarfile.TarInfo(member)
        if link is None:
            info.size = 2
            tar.addfile(info, io.BytesIO(b"{}"))
        else:
            info.type, info.linkname = tarfile.SYMTYPE, link
            tar.addfile(info)
    done = root.run(IMPORT, str(archive))
    assert done.returncode != 0
    assert says in done.stderr
    assert "Failed before anything changed" in done.stderr
    assert not any("systemctl stop" in call for call in root.called())
    assert (root.data / "tokens.json").exists()
    assert not list(tmp_path.glob("var-lib.*"))
    assert not (tmp_path / "escape").exists()


def _archive(tmp_path: Path, files: dict[str, bytes]) -> Path:
    archive = tmp_path / "bad.tar"
    with tarfile.open(archive, "w") as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return archive


_MIRROR = "mirrors/example-org__example-repo.git"


@linux_only
@pytest.mark.parametrize(
    ("files", "says"),
    [
        ({"tokens.json": b'{"tokens": []}'}, "holds no map of tokens"),
        ({"tokens.json": b'{"tokens": {"d": {"id": "x"}}}'}, "does not parse"),
        ({"tokens.json": b"[1]"}, "tokens.json is not an object"),
        ({"tokens.json": b"{"}, "tokens.json does not parse"),
    ],
)
def test_import_refuses_a_token_store_the_gateway_would_not_read(tmp_path, files, says):
    root = Root(tmp_path)
    (root.data / "tokens.json").write_text('{"version": 1, "tokens": {}}', encoding="utf-8")
    done = root.run(IMPORT, str(_archive(tmp_path, files)))
    assert done.returncode != 0
    assert says in done.stderr
    assert not any("systemctl stop" in call for call in root.called())
    assert (root.data / "tokens.json").read_text("utf-8") == '{"version": 1, "tokens": {}}'


@linux_only
@pytest.mark.parametrize(
    ("files", "says"),
    [
        ({f"{_MIRROR}/HEAD": b"ref: refs/heads/main\n"}, "is not a bare repository"),
        (
            {f"{_MIRROR}/HEAD": b"../../x\n", f"{_MIRROR}/objects/.keep": b""},
            "is not a bare repository",
        ),
        (
            {
                f"{_MIRROR}/HEAD": b"ref: refs/heads/main\n",
                f"{_MIRROR}/objects/info/alternates": b"/elsewhere/objects\n",
            },
            "borrows objects from elsewhere",
        ),
        ({"mirrors/other.git/HEAD": b"ref: refs/heads/main\n"}, "not a mirror the gateway"),
    ],
)
def test_import_refuses_a_mirror_it_cannot_rebuild(tmp_path, files, says):
    from botcore.host_tokens import TokenStore

    store = tmp_path / "source" / "tokens.json"
    TokenStore(store).issue("owner", "human", "owner", None)
    root = Root(tmp_path)
    (root.data / "tokens.json").write_text('{"version": 1, "tokens": {}}', encoding="utf-8")
    done = root.run(IMPORT, str(_archive(tmp_path, {"tokens.json": store.read_bytes(), **files})))
    assert done.returncode != 0
    assert says in done.stderr
    assert not any("systemctl stop" in call for call in root.called())


def _refused_before_anything(root: Root, done: subprocess.CompletedProcess[str], says: str) -> None:
    assert done.returncode != 0
    assert says in done.stderr
    assert [call for call in root.called() if not call.startswith("systemctl show ")] == []


@linux_only
def test_import_refuses_a_release_without_token_owner_before_anything_changes(tmp_path):
    root = Root(tmp_path)
    # An admin from before #4175: it has no `token owner`, as click answers an unknown command.
    admin = root.opt / "app" / "venv" / "bin" / "factory-gateway-admin"
    Root._script(admin, "echo \"Error: No such command 'owner'.\" >&2; exit 2")
    archive, _, _ = _other_hosts_data(tmp_path)
    done = root.run(IMPORT, str(archive))
    _refused_before_anything(root, done, "The installed gateway has no `token owner` (#4175)")
    assert not list(tmp_path.glob("var-lib.before-import-*"))
    assert not (root.opt / ".install.lock").exists()


def _token_step(script: Path) -> str:
    """The install script's owner-token step, from its echo to the next step's."""
    text = script.read_text(encoding="utf-8")
    start = text.index("echo \"5. The owner's token")
    return text[start : text.index('echo "6. ', start)]


def _owner_functions(script: Path) -> str:
    text = script.read_text(encoding="utf-8")
    start = text.index("as_owner() {")
    return text[start : text.index("\n}\n", start) + 3]


@linux_only
@pytest.mark.parametrize(
    ("script", "data"), [(INSTALL, "DATA"), (GATEWAY_DOCS / "install.sh", "ROOT")]
)
@pytest.mark.parametrize("left", [False, True])
def test_a_fresh_install_leaves_no_owner_token_on_disk(tmp_path, script, data, left):
    """#4175's acceptance: the install's token step, run in the fixture home, issues no token
    and writes no file; a file an earlier install left is named, not read or removed."""
    root = Root(tmp_path)
    token_dir = root.owner_home / ".config" / "factory-gateway"
    if left:
        token_dir.mkdir(parents=True)
        (token_dir / "owner.token.prev").write_text("left-by-an-older-install", "utf-8")
    store_dir = root.data if data == "DATA" else root.data.parent / "data"
    step = root.base / "token-step.sh"
    step.write_text(
        "set -euo pipefail\n"
        f"SVC=factorygw REL={root.opt / 'app'} OWNER_USER=someone OWNER_HOME={root.owner_home}\n"
        f"DATA={root.data} ROOT={root.data.parent}\n"
        + _owner_functions(script)
        + _token_step(script),
        encoding="utf-8",
    )
    done = subprocess.run(  # noqa: S603
        ["bash", str(step)],  # noqa: S607
        capture_output=True,
        text=True,
        env={**os.environ, "PATH": f"{root.bin}:{os.environ['PATH']}"},
        check=False,
        start_new_session=True,
    )
    assert done.returncode == 0, done.stderr
    assert "none: this gateway has no active owner token, and none is issued" in done.stdout
    from botcore.host_tokens import TokenStore

    assert TokenStore(store_dir / "tokens.json").list() == []
    if left:
        assert sorted(p.name for p in token_dir.iterdir()) == ["owner.token.prev"]
        assert f"     {token_dir}/owner.token.prev\n" in done.stderr
    else:
        assert not token_dir.exists()
        assert "These files hold an owner token" not in done.stderr


@linux_only
def test_import_refuses_while_an_install_holds_the_lock(tmp_path):
    root = Root(tmp_path)
    (root.opt / ".install.lock").mkdir()
    archive = tmp_path / "data.tar"
    archive.write_bytes(b"")
    done = root.run(IMPORT, str(archive))
    _refused_before_anything(root, done, "An install is running")
    # The lock is the install's, so the refused import leaves it.
    assert (root.opt / ".install.lock").is_dir()
    assert not list(tmp_path.glob("var-lib.import.*"))


@linux_only
@pytest.mark.parametrize("script", ["import", "reconfigure"])
@pytest.mark.parametrize(
    ("drop_ins", "need_reload", "says"),
    [
        (
            "/usr/lib/systemd/system/service.d/10-timeout-abort.conf "
            "/etc/systemd/system/factory-gateway.service.d/override.conf",
            "no",
            "with drop-ins: /etc/systemd/system/factory-gateway.service.d/override.conf",
        ),
        ("", "yes", "changed since systemd loaded it"),
    ],
)
def test_a_unit_systemd_would_run_differently_is_refused(
    tmp_path, script, drop_ins, need_reload, says
):
    root = Root(tmp_path)
    root.drop_ins.write_text(drop_ins + "\n", encoding="utf-8")
    root.need_reload.write_text(need_reload + "\n", encoding="utf-8")
    example = (GATEWAY_DOCS / "gateway.example.json").read_text(encoding="utf-8")
    (root.etc / "gateway.json").write_text(example, encoding="utf-8")
    if script == "import":
        archive = tmp_path / "data.tar"
        archive.write_bytes(b"")
        done = root.run(IMPORT, str(archive))
    else:
        stage = tmp_path / "stage"
        stage.mkdir()
        (stage / "gateway.json").write_text(example, encoding="utf-8")
        done = root.run(RECONFIGURE, str(stage))
    _refused_before_anything(root, done, says)
    assert not (root.opt / ".install.lock").exists()


@linux_only
@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
@pytest.mark.parametrize(
    ("main_pid", "port_pid", "fail_start"),
    [
        # Another process holds the port and answers 401; the service's own has not started.
        ("0", "999", False),
        ("4242", "999", False),
        # systemd could not start the service at all: the wait reports it.
        ("0", "999", True),
    ],
)
def test_import_counts_only_the_services_own_answer(tmp_path, main_pid, port_pid, fail_start):
    root = Root(tmp_path)
    (root.data / "tokens.json").write_text('{"version": 1, "tokens": {}}', encoding="utf-8")
    archive, _, _ = _other_hosts_data(tmp_path)
    root.main_pid.write_text(main_pid + "\n", encoding="ascii")
    root.port_pid.write_text(port_pid + "\n", encoding="ascii")
    if fail_start:
        root.fail_start.touch()
    done = root.run(IMPORT, str(archive))
    assert done.returncode == 1, done.stdout + done.stderr
    assert "did not answer from the service" in done.stderr
    assert "Failed after the imported data was moved into place" in done.stderr
    assert "answers (401 without a token)" not in done.stdout
    assert not (root.opt / ".install.lock").exists()


@linux_only
@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
def test_import_reads_an_archive_named_from_where_it_ran(tmp_path):
    root = Root(tmp_path)
    (root.data / "tokens.json").write_text('{"version": 1, "tokens": {}}', encoding="utf-8")
    archive, _, _ = _other_hosts_data(tmp_path)
    done = root.run(IMPORT, archive.name, cwd=archive.parent)
    assert done.returncode == 0, done.stderr
    assert f"1. Unpack, check and rebuild {archive}" in done.stdout


@linux_only
@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
def test_a_failed_import_points_back_to_the_data_alone(tmp_path):
    root = Root(tmp_path)
    (root.data / "tokens.json").write_text('{"version": 1, "tokens": {}}', encoding="utf-8")
    archive, _, _ = _other_hosts_data(tmp_path)
    root.main_pid.write_text("0\n", encoding="ascii")
    done = root.run(IMPORT, str(archive))
    assert done.returncode == 1, done.stdout + done.stderr
    # The data kept holds the tokens that opened it, so there is no token file to move back.
    assert "to go back, stop the service" in done.stderr
    assert "The owner's token for that data" not in done.stderr
    token_dir = root.owner_home / ".config" / "factory-gateway"
    assert not token_dir.exists() or list(token_dir.iterdir()) == []


# --- first gateway switch exclusion and interruption recovery offline (#5016)

PRIOR_REV = "cb243290c"
TARGET_REV = "7f3a19e2b"
BOTH_REPOS = ("lushly-dev/afd", "lushly-dev/lushly")
BOT_IDENTITY = "lushly-factory-gateway[bot]"
OLD_CAPABILITIES = frozenset({"branch-push", "pr-open", "review-record", "claim-list"})
NEW_CAPABILITIES = OLD_CAPABILITIES | frozenset(
    {
        "issue-reserve",
        "issue-reservation-get",
        "issue-reservation-verify",
        "issue-reservation-release",
    }
)


class _SwitchClock:
    """Deterministic fake clock for hold TTL, ack freshness and recovery."""

    def __init__(self, now: float = 1_800_000_000.0) -> None:
        self.now = now

    def advance(self, seconds: float) -> float:
        self.now += seconds
        return self.now


def _certify_live_coverage(report: dict[str, object]) -> dict[str, object]:
    """Explicit certification gate: offline fixture success can never certify live coverage."""
    if report.get("mode") != "live" or not report.get("liveHostEvidence"):
        return {
            "certified": False,
            "reason": "OFFLINE_FIXTURE_CANNOT_CERTIFY_LIVE",
            "mode": report.get("mode"),
        }
    return {"certified": True, "mode": "live"}


class _SwitchWorld:
    """Offline temporary-root filesystem, fake GitHub, fake daemon, and persisted GatewayState.

    Shared on disk under ``tmp_path`` so a brand-new ``_SwitchController`` can attach after real
    controller loss with zero in-memory controller state carried over.
    """

    def __init__(self, tmp_path: Path) -> None:
        from botcore_factory.gateway.state import GatewayState

        self.root = Root(tmp_path)
        self.clock = _SwitchClock()
        self.listen = Listen("127.0.0.1", 18787)
        self.releases_dir = self.root.opt / "releases"
        self.releases_dir.mkdir(parents=True, exist_ok=True)
        shutil.rmtree(self.root.opt / "app")
        self.prior_release = self.make_release(PRIOR_REV, OLD_CAPABILITIES)
        self.app_link = self.root.opt / "app"
        self.last_good_link = self.root.opt / "app.last-good"
        self.app_link.symlink_to(self.prior_release)
        self.last_good_link.symlink_to(self.prior_release)
        self.prior_unit_bytes = self.root.unit.read_bytes()
        listen.check_unit(self.prior_unit_bytes, self.listen)

        # Persisted gateway state (holds, fences, used maintenance IDs, recovery owner, receipts).
        self.gateway_state = GatewayState(self.root.data)
        self.gateway_state.put(
            "switch",
            {
                "fence": None,
                "externalHolds": [],
                "usedMaintenanceIds": [],
                "recoveryOwner": None,
                "queueReceipts": {},
            },
        )
        self.journal_path = self.root.data / "journal" / "2026-12-12.jsonl"
        self.journal_path.parent.mkdir(parents=True, exist_ok=True)
        self.journal_path.write_text("", encoding="utf-8")

        # Fake GitHub state kept separate from gateway state.json (gateway/state.py:7).
        self.github_path = tmp_path / "fake-github.json"
        self.github_path.write_text(
            json.dumps({"claims": {}, "remoteHeads": {}, "prs": {}}),
            encoding="utf-8",
        )

        self.release_health: dict[str, dict[str, object]] = {
            PRIOR_REV: {
                "revision": PRIOR_REV,
                "identity": BOT_IDENTITY,
                "repos": list(BOTH_REPOS),
                "capabilities": set(OLD_CAPABILITIES),
                "healthy": True,
                "answers401": True,
                "pidMatches": True,
            },
            TARGET_REV: {
                "revision": TARGET_REV,
                "identity": BOT_IDENTITY,
                "repos": list(BOTH_REPOS),
                "capabilities": set(NEW_CAPABILITIES),
                "healthy": True,
                "answers401": True,
                "pidMatches": True,
            },
        }
        self.daemon_up = True
        self.service_revision = PRIOR_REV
        self.lanes: dict[str, dict[str, object]] = {
            repo: {"busy": 0, "pending": [], "validationsStarted": 0} for repo in BOTH_REPOS
        }
        self.writers: dict[str, dict[str, object]] = {
            "writer@shadow-1": {"busy": 0, "pending": []},
            "writer@shadow-2": {"busy": 0, "pending": []},
        }
        self.in_flight: dict[str, dict[str, object]] = {}
        self.write_side_effects: list[dict[str, object]] = []
        self.push_calls: list[tuple[str, str, str]] = []
        self.enqueue_calls: list[tuple[str, str, str]] = []
        self.pr_calls: list[tuple[str, str, str]] = []

    def make_release(self, revision: str, capabilities: frozenset[str]) -> Path:
        rel = self.releases_dir / f"{revision}-20261212T000000Z"
        rel.mkdir(parents=True, exist_ok=True)
        (rel / "REVISION").write_text(f"{revision}\n", encoding="utf-8")
        (rel / "CAPABILITIES").write_text(",".join(sorted(capabilities)), encoding="utf-8")
        return rel

    def switch_state(self) -> dict[str, object]:
        from botcore_factory.gateway.state import GatewayState

        # Reload fresh from disk so persisted state is always authoritative.
        self.gateway_state = GatewayState(self.root.data)
        return dict(self.gateway_state.get("switch") or {})

    def save_switch_state(self, data: dict[str, object]) -> None:
        self.gateway_state.put("switch", data)

    def github_state(self) -> dict[str, dict[str, object]]:
        return json.loads(self.github_path.read_text(encoding="utf-8"))

    def save_github_state(self, data: dict[str, dict[str, object]]) -> None:
        self.github_path.write_text(json.dumps(data, sort_keys=True), encoding="utf-8")

    def append_journal(self, entry: dict[str, object]) -> None:
        with self.journal_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, sort_keys=True) + "\n")

    def journal_entries(self) -> list[dict[str, object]]:
        text = self.journal_path.read_text(encoding="utf-8").strip()
        return [json.loads(line) for line in text.splitlines() if line.strip()]

    def running_revision(self) -> str:
        return (self.app_link.resolve() / "REVISION").read_text(encoding="utf-8").strip()

    def is_protected(self) -> bool:
        sw = self.switch_state()
        return sw.get("fence") is not None or bool(sw.get("externalHolds"))

    def add_external_hold(self, hold_id: str) -> None:
        sw = self.switch_state()
        holds = list(sw.get("externalHolds") or [])
        if hold_id not in holds:
            holds.append(hold_id)
        sw["externalHolds"] = holds
        self.save_switch_state(sw)

    def clear_external_holds(self) -> None:
        sw = self.switch_state()
        sw["externalHolds"] = []
        self.save_switch_state(sw)

    def set_claim(self, repo: str, branch: str, owner: str) -> None:
        gh = self.github_state()
        gh["claims"][f"{repo}:{branch}"] = {"owner": owner, "active": True}
        self.save_github_state(gh)

    def read_only_health(self) -> dict[str, object]:
        if not self.daemon_up:
            return {"reachable": False, "status": 0}
        profile = self.release_health[self.service_revision]
        return {
            "reachable": True,
            "status": 401 if profile["answers401"] else 503,
            "pidMatches": profile["pidMatches"],
            "revision": profile["revision"],
            "identity": profile["identity"],
            "repos": list(profile["repos"]),  # type: ignore[arg-type]
            "capabilities": set(profile["capabilities"]),  # type: ignore[arg-type]
            "healthy": profile["healthy"],
        }

    def _record_pending(self, kind: str, pending: dict[str, object]) -> None:
        repo = str(pending["repo"])
        actor = str(pending["actor"])
        if kind in ("handoff", "base-rerun"):
            self.lanes[repo]["pending"].append(pending)  # type: ignore[attr-defined]
        else:
            self.writers[actor]["pending"].append(pending)  # type: ignore[attr-defined]

    def attempt_operation(  # noqa: PLR0913 - offline switch fixture operation parameters
        self,
        kind: str,
        *,
        repo: str = "lushly-dev/afd",
        actor: str = "writer@shadow-1",
        branch: str = "fleet/5016",
        head: str = "a" * 40,
        request_id: str | None = None,
        drop_reply: bool = False,
        unsent: bool = False,
        stay_in_flight: bool = False,
        steps: tuple[str, ...] = ("push", "enqueue", "pr"),
    ) -> dict[str, object]:
        """Attempt a lane or gateway-writer action; tracks in-flight busy work and split effects."""
        pending = {"kind": kind, "repo": repo, "actor": actor, "branch": branch, "head": head}
        if self.is_protected():
            self._record_pending(kind, pending)
            return {"admitted": False, "code": "MAINTENANCE_HELD", "preserved": True}
        if not self.daemon_up:
            self._record_pending(kind, pending)
            return {"admitted": False, "code": "GATEWAY_UNAVAILABLE", "preserved": True}
        if unsent:
            return {"admitted": False, "code": "TRANSPORT_LOST_BEFORE_SEND", "replyLost": True}

        req_id = request_id or f"req-{len(self.write_side_effects) + len(self.in_flight) + 1}"
        if stay_in_flight:
            participant = repo if kind in ("handoff", "base-rerun") else actor
            if participant in self.lanes:
                self.lanes[participant]["busy"] = int(self.lanes[participant]["busy"]) + 1  # type: ignore[arg-type]
                self.lanes[participant]["validationsStarted"] = (
                    int(self.lanes[participant]["validationsStarted"]) + 1  # type: ignore[arg-type]
                )
            else:
                self.writers[participant]["busy"] = int(self.writers[participant]["busy"]) + 1  # type: ignore[arg-type]
            self.in_flight[req_id] = {
                "participant": participant,
                "kind": kind,
                "repo": repo,
                "actor": actor,
                "branch": branch,
                "head": head,
                "steps": steps,
            }
            return {"admitted": True, "inFlight": True, "workId": req_id}

        return self._commit_operation(
            kind=kind,
            repo=repo,
            actor=actor,
            branch=branch,
            head=head,
            req_id=req_id,
            drop_reply=drop_reply,
            steps=steps,
        )

    def complete_in_flight(self, work_id: str) -> dict[str, object]:
        """Drain an admitted in-flight lane or writer job to completion."""
        work = self.in_flight.pop(work_id)
        participant = str(work["participant"])
        if participant in self.lanes:
            self.lanes[participant]["busy"] = max(0, int(self.lanes[participant]["busy"]) - 1)  # type: ignore[arg-type]
        else:
            self.writers[participant]["busy"] = max(0, int(self.writers[participant]["busy"]) - 1)  # type: ignore[arg-type]
        return self._commit_operation(
            kind=str(work["kind"]),
            repo=str(work["repo"]),
            actor=str(work["actor"]),
            branch=str(work["branch"]),
            head=str(work["head"]),
            req_id=work_id,
            drop_reply=False,
            steps=tuple(work["steps"]),  # type: ignore[arg-type]
            count_validation=False,
        )

    def _commit_operation(  # noqa: PLR0913 - offline switch fixture commit parameters
        self,
        *,
        kind: str,
        repo: str,
        actor: str,
        branch: str,
        head: str,
        req_id: str,
        drop_reply: bool,
        steps: tuple[str, ...],
        count_validation: bool = True,
    ) -> dict[str, object]:
        if count_validation and kind in ("handoff", "base-rerun"):
            self.lanes[repo]["validationsStarted"] = int(self.lanes[repo]["validationsStarted"]) + 1  # type: ignore[arg-type]
        effect = {
            "kind": kind,
            "repo": repo,
            "actor": actor,
            "branch": branch,
            "head": head,
            "requestId": req_id,
            "steps": list(steps),
            "revision": self.service_revision,
            "at": self.clock.now,
        }
        self.write_side_effects.append(effect)
        self.append_journal(effect)
        if kind in ("branch-push", "retry"):
            gh = self.github_state()
            sw = self.switch_state()
            if "push" in steps:
                gh["remoteHeads"][f"{repo}:refs/factory/queue/{branch}"] = head
                self.push_calls.append((repo, branch, head))
            if "enqueue" in steps:
                sw["queueReceipts"][req_id] = {
                    "repo": repo,
                    "actor": actor,
                    "branch": branch,
                    "head": head,
                    "committed": True,
                }
                self.enqueue_calls.append((repo, branch, head))
            if "pr" in steps:
                gh["prs"][f"{repo}:{branch}"] = {"head": head, "actor": actor}
                self.pr_calls.append((repo, branch, head))
            self.save_github_state(gh)
            self.save_switch_state(sw)
        if drop_reply:
            return {"admitted": False, "code": "REPLY_LOST_AFTER_COMMIT", "replyLost": True}
        return {"admitted": True, "effect": effect}


class _SwitchController:
    """Stateless-on-restart switch controller reading/writing all fences via ``GatewayState``."""

    ack_ttl_seconds = 30.0
    hold_ttl_seconds = 120.0

    def __init__(self, world: _SwitchWorld, owner_id: str = "controller-1") -> None:
        self.world = world
        self.owner_id = owner_id

    def make_ack(
        self,
        participant: str,
        *,
        revision: str,
        maintenance_id: str,
        issued_at: float | None = None,
        busy: int | None = None,
    ) -> dict[str, object]:
        live_busy = (
            int(self.world.lanes[participant]["busy"])  # type: ignore[arg-type]
            if participant in self.world.lanes
            else int(self.world.writers[participant]["busy"])  # type: ignore[arg-type]
        )
        return {
            "participant": participant,
            "revision": revision,
            "maintenanceId": maintenance_id,
            "issuedAt": self.world.clock.now if issued_at is None else issued_at,
            "busy": live_busy if busy is None else busy,
        }

    def fresh_acks(self, maintenance_id: str, revision: str = TARGET_REV) -> dict[str, dict]:
        return {
            p: self.make_ack(p, revision=revision, maintenance_id=maintenance_id)
            for p in (*self.world.lanes, *self.world.writers)
        }

    def verify_authenticated_health(
        self, expected_revision: str, required_capabilities: frozenset[str]
    ) -> str | None:
        health = self.world.read_only_health()
        if not health["reachable"] or health["status"] != 401 or not health["pidMatches"]:
            return "LISTENER_UNVERIFIED"
        if not health["healthy"]:
            return "UNHEALTHY_RELEASE"
        if health["revision"] != expected_revision:
            return "WRONG_REVISION"
        if health["identity"] != BOT_IDENTITY:
            return "WRONG_IDENTITY"
        if set(health["repos"]) != set(BOTH_REPOS):  # type: ignore[arg-type]
            return "MISSING_REPOSITORY"
        if not required_capabilities.issubset(health["capabilities"]):  # type: ignore[arg-type]
            return "MISSING_CAPABILITY"
        return None

    def _validate_acks(
        self,
        *,
        revision: str,
        maintenance_id: str,
        fence_created_at: float,
        acks: dict[str, dict[str, object]],
    ) -> str | None:
        sw = self.world.switch_state()
        required = set(self.world.lanes) | set(self.world.writers)
        if maintenance_id in set(sw.get("usedMaintenanceIds") or ()):
            return "REUSED_MAINTENANCE_ID"
        missing = sorted(required - set(acks))
        if missing:
            return f"MISSING_ACK:{','.join(missing)}"
        for participant in sorted(required):
            ack = acks[participant]
            if ack.get("participant") != participant:
                return f"MISMATCHED_PARTICIPANT:{participant}"
            if ack.get("revision") != revision or ack.get("maintenanceId") != maintenance_id:
                return f"MISMATCHED_ACK:{participant}"
            issued_at = float(ack.get("issuedAt", -1.0))  # type: ignore[arg-type]
            if issued_at < fence_created_at:
                return f"PRE_FENCE_ACK:{participant}"
            if issued_at > self.world.clock.now:
                return f"FUTURE_ACK:{participant}"
            if self.world.clock.now - issued_at > self.ack_ttl_seconds:
                return f"STALE_ACK:{participant}"
            live_busy = (
                int(self.world.lanes[participant]["busy"])  # type: ignore[arg-type]
                if participant in self.world.lanes
                else int(self.world.writers[participant]["busy"])  # type: ignore[arg-type]
            )
            if int(ack.get("busy", 0)) > 0 or live_busy > 0:  # type: ignore[arg-type]
                return f"BUSY:{participant}"
        return None

    def _unwind_owned_fence_before_stop(self, saved_prior_rev: str) -> bool:
        """Unwind ONLY a pre-stop fence owned by this controller against a healthy old service."""
        sw = self.world.switch_state()
        fence = sw.get("fence")
        if (
            not isinstance(fence, dict)
            or fence.get("stopped")
            or fence.get("owner") != self.owner_id
        ):
            return False
        if self.verify_authenticated_health(saved_prior_rev, OLD_CAPABILITIES) is not None:
            return False
        sw["fence"] = None
        self.world.save_switch_state(sw)
        return True

    def sweep_expired_holds(self) -> dict[str, object]:
        """Explicit expiry sweeper: post-stop fences NEVER timer-reopen; pre-stop expired fences
        can only be unwound by their owner against a healthy old service."""
        sw = self.world.switch_state()
        fence = sw.get("fence")
        if not isinstance(fence, dict):
            return {"expired": False, "unwound": False, "protected": self.world.is_protected()}
        expires_at = float(fence["expiresAt"])
        if self.world.clock.now < expires_at:
            return {"expired": False, "unwound": False, "protected": self.world.is_protected()}
        if fence.get("stopped"):
            return {
                "expired": True,
                "unwound": False,
                "reason": "NO_TIMER_REOPEN",
                "protected": self.world.is_protected(),
            }
        if fence.get("owner") != self.owner_id:
            return {
                "expired": True,
                "unwound": False,
                "reason": "NOT_HOLD_OWNER",
                "protected": self.world.is_protected(),
            }
        unwound = self._unwind_owned_fence_before_stop(str(fence["savedPriorRev"]))
        return {
            "expired": True,
            "unwound": unwound,
            "reason": None if unwound else "OLD_SERVICE_UNHEALTHY",
            "protected": self.world.is_protected(),
        }

    def unprotected_switch(self, *, inject_before_stop: object | None = None) -> dict[str, object]:
        """Unprotected control: old service with no guard lets writes race check->stop."""
        assert all(int(lane["busy"]) == 0 for lane in self.world.lanes.values())  # type: ignore[arg-type]
        assert all(int(w["busy"]) == 0 for w in self.world.writers.values())  # type: ignore[arg-type]
        raced: list[dict[str, object]] = []
        if callable(inject_before_stop):
            res = inject_before_stop(self.world)
            if isinstance(res, dict) and res.get("admitted"):
                raced.append(res)
        self.world.daemon_up = False
        target = self.world.make_release(TARGET_REV, NEW_CAPABILITIES)
        self.world.app_link.unlink()
        self.world.app_link.symlink_to(target)
        self.world.service_revision = TARGET_REV
        self.world.daemon_up = True
        return {"switched": True, "racedAdmissionsBeforeStop": raced}

    def protected_switch(
        self,
        *,
        maintenance_id: str,
        target_rev: str = TARGET_REV,
        ack_factory: object | None = None,
        change_unit: bool = False,
        advance_last_good_early: bool = False,
        interrupt_at: str | None = None,
        race_hooks: dict[str, object] | None = None,
    ) -> dict[str, object]:
        hooks = race_hooks or {}
        saved_prior_release = self.world.app_link.resolve()
        saved_prior_rev = self.world.running_revision()
        saved_prior_unit = self.world.root.unit.read_bytes()

        # Phase 1: Build beside running old service (old service keeps serving).
        staged_release = self.world.make_release(target_rev, NEW_CAPABILITIES)
        if callable(hooks.get("during_build")):
            hooks["during_build"](self.world)

        # Phase 2: Persist controller-owned maintenance fence before stop.
        fence_created_at = self.world.clock.now
        sw = self.world.switch_state()
        if sw.get("fence") is not None:
            return {
                "switched": False,
                "stopped": False,
                "reason": "FENCE_ALREADY_ACTIVE",
                "protected": True,
            }
        sw["fence"] = {
            "maintenanceId": maintenance_id,
            "revision": target_rev,
            "owner": self.owner_id,
            "createdAt": fence_created_at,
            "expiresAt": fence_created_at + self.hold_ttl_seconds,
            "stopped": False,
            "savedPriorRelease": str(saved_prior_release),
            "savedPriorRev": saved_prior_rev,
            "savedPriorUnit": saved_prior_unit.decode("utf-8"),
            "unitChanged": False,
        }
        self.world.save_switch_state(sw)
        if callable(hooks.get("before_stop")):
            hooks["before_stop"](self.world)

        if interrupt_at == "before-stop":
            unwound = self._unwind_owned_fence_before_stop(saved_prior_rev)
            return {
                "switched": False,
                "interrupted": "before-stop",
                "unwoundOwnedHold": unwound,
                "protected": self.world.is_protected(),
            }

        acks = (
            ack_factory(self)
            if callable(ack_factory)
            else self.fresh_acks(maintenance_id, target_rev)
        )
        ack_error = self._validate_acks(
            revision=target_rev,
            maintenance_id=maintenance_id,
            fence_created_at=fence_created_at,
            acks=acks,
        )
        if ack_error is not None:
            unwound = self._unwind_owned_fence_before_stop(saved_prior_rev)
            return {
                "switched": False,
                "stopped": False,
                "reason": ack_error,
                "unwoundOwnedHold": unwound,
                "protected": self.world.is_protected(),
            }

        sw = self.world.switch_state()
        used = list(sw.get("usedMaintenanceIds") or [])
        used.append(maintenance_id)
        sw["usedMaintenanceIds"] = used
        assert isinstance(sw["fence"], dict)
        sw["fence"]["stopped"] = True
        self.world.save_switch_state(sw)

        # Phase 3: Stop old service.
        self.world.daemon_up = False
        if interrupt_at == "after-stop":
            return {
                "switched": False,
                "interrupted": "after-stop",
                "protected": self.world.is_protected(),
            }

        # Phase 4: Switch app symlink (and optional unit) across restart.
        if callable(hooks.get("across_restart")):
            hooks["across_restart"](self.world)
        self.world.app_link.unlink()
        self.world.app_link.symlink_to(staged_release)
        if change_unit:
            (self.world.root.base / "factory-gateway.service.prev").write_bytes(saved_prior_unit)
            self.world.root.unit.write_bytes(saved_prior_unit + b"\n# staged-unit-change\n")
            sw = self.world.switch_state()
            assert isinstance(sw["fence"], dict)
            sw["fence"]["unitChanged"] = True
            self.world.save_switch_state(sw)
        if advance_last_good_early:
            self.world.last_good_link.unlink()
            self.world.last_good_link.symlink_to(staged_release)
        if interrupt_at == "mid-switch":
            return {
                "switched": False,
                "interrupted": "mid-switch",
                "protected": self.world.is_protected(),
            }

        # Phase 5: Start new release, check 401+PID, then authenticated health.
        self.world.service_revision = target_rev
        self.world.daemon_up = True
        probe = self.world.read_only_health()
        if interrupt_at == "after-401-before-health":
            assert probe["status"] == 401 and probe["pidMatches"] is True
            return {
                "switched": False,
                "interrupted": "after-401-before-health",
                "protected": self.world.is_protected(),
            }

        verify_error = self.verify_authenticated_health(target_rev, NEW_CAPABILITIES)
        if verify_error is None:
            self.world.last_good_link.unlink()
            self.world.last_good_link.symlink_to(staged_release)
            sw = self.world.switch_state()
            sw["fence"] = None
            self.world.save_switch_state(sw)
            return {"switched": True, "revision": target_rev, "mode": "offline-fixture"}

        # Phase 6: Verification failed -> roll back using persisted fence metadata.
        return self.rollback_from_persisted_fence(verify_error, race_hooks=hooks)

    def rollback_from_persisted_fence(
        self, reason: str, *, race_hooks: dict[str, object] | None = None
    ) -> dict[str, object]:
        """Restore saved prior revision & unit from persisted fence even after controller loss."""
        hooks = race_hooks or {}
        sw = self.world.switch_state()
        fence = sw.get("fence")
        assert isinstance(fence, dict)
        saved_prior_release = Path(str(fence["savedPriorRelease"]))
        saved_prior_rev = str(fence["savedPriorRev"])
        saved_prior_unit = str(fence["savedPriorUnit"]).encode("utf-8")

        if callable(hooks.get("during_rollback_up")):
            hooks["during_rollback_up"](self.world)
        self.world.daemon_up = False
        if callable(hooks.get("during_rollback_stopped")):
            hooks["during_rollback_stopped"](self.world)

        self.world.app_link.unlink()
        self.world.app_link.symlink_to(saved_prior_release)
        self.world.last_good_link.unlink()
        self.world.last_good_link.symlink_to(saved_prior_release)
        if fence.get("unitChanged"):
            self.world.root.unit.write_bytes(saved_prior_unit)
            listen.check_unit(self.world.root.unit.read_bytes(), self.world.listen)
        self.world.service_revision = saved_prior_rev
        self.world.daemon_up = True

        old_check = self.verify_authenticated_health(saved_prior_rev, OLD_CAPABILITIES)
        sw = self.world.switch_state()
        if old_check is not None:
            sw["recoveryOwner"] = "IT"
            self.world.save_switch_state(sw)
            return {
                "switched": False,
                "rolledBack": False,
                "reason": reason,
                "rollbackError": old_check,
                "recoveryOwner": "IT",
                "protected": self.world.is_protected(),
            }
        sw["fence"] = None
        self.world.save_switch_state(sw)
        return {
            "switched": False,
            "rolledBack": True,
            "reason": reason,
            "revision": saved_prior_rev,
            "protected": self.world.is_protected(),
        }

    def complete_verified_recovery(
        self, *, expected_revision: str, required_capabilities: frozenset[str]
    ) -> dict[str, object]:
        """Lift a retained fence ONLY after verified authenticated health (never external holds)."""
        sw = self.world.switch_state()
        if sw.get("externalHolds"):
            return {"recovered": False, "reason": "EXTERNAL_HOLD_PRESENT", "protected": True}
        err = self.verify_authenticated_health(expected_revision, required_capabilities)
        if err is not None:
            return {"recovered": False, "reason": err, "protected": True}
        sw["fence"] = None
        self.world.save_switch_state(sw)
        return {
            "recovered": True,
            "revision": expected_revision,
            "protected": self.world.is_protected(),
        }

    def reconcile_interrupted_push(
        self,
        *,
        repo: str,
        branch: str,
        head: str,
        owner: str,
        request_id: str,
        expected_prior_head: str | None = None,
    ) -> dict[str, object]:
        """Reconcile journal, remote heads, claims, state and queue receipts after a lost reply."""
        gh = self.world.github_state()
        sw = self.world.switch_state()
        claim = gh["claims"].get(f"{repo}:{branch}")
        if not isinstance(claim, dict) or not claim.get("active") or claim.get("owner") != owner:
            return {
                "action": "fail-closed",
                "reason": "OWNERSHIP_CHANGED",
                "holdsPreserved": True,
                "resumed": False,
            }
        if self.world.is_protected():
            return {
                "action": "hold",
                "reason": "MAINTENANCE_HELD",
                "holdsPreserved": True,
                "resumed": False,
            }

        journal_matches = [
            e
            for e in self.world.journal_entries()
            if e.get("repo") == repo
            and e.get("branch") == branch
            and (e.get("requestId") == request_id or e.get("head") == head)
        ]
        remote_head = gh["remoteHeads"].get(f"{repo}:refs/factory/queue/{branch}")
        receipts = sw.get("queueReceipts") or {}
        assert isinstance(receipts, dict)
        receipt = receipts.get(request_id) or next(
            (
                r
                for r in receipts.values()
                if isinstance(r, dict)
                and r.get("repo") == repo
                and r.get("branch") == branch
                and r.get("head") == head
            ),
            None,
        )
        pr_record = gh["prs"].get(f"{repo}:{branch}")
        push_done = remote_head == head and any(
            e.get("head") == head and "push" in (e.get("steps") or ()) for e in journal_matches
        )
        enqueue_done = (
            isinstance(receipt, dict)
            and receipt.get("committed") is True
            and receipt.get("actor") == owner
            and receipt.get("head") == head
        )
        pr_done = (
            isinstance(pr_record, dict)
            and pr_record.get("head") == head
            and pr_record.get("actor") == owner
        )

        # Remote head moved to an unexpected different commit -> fail closed (never overwrite!).
        if remote_head is not None and remote_head not in (expected_prior_head, head):
            return {
                "action": "fail-closed",
                "reason": "REMOTE_HEAD_MOVED",
                "holdsPreserved": True,
                "resumed": False,
            }
        if push_done and enqueue_done and pr_done:
            return {
                "action": "already-committed",
                "resumed": False,
                "duplicatePrevented": True,
            }
        if push_done and (not enqueue_done or not pr_done):
            # Partial commit: push landed, resume ONLY the proven missing steps (never re-push).
            missing = tuple(
                step for step, done in (("enqueue", enqueue_done), ("pr", pr_done)) if not done
            )
            resumed = self.world.attempt_operation(
                "branch-push",
                repo=repo,
                actor=owner,
                branch=branch,
                head=head,
                request_id=request_id,
                steps=missing,
            )
            return {
                "action": "resumed-partial",
                "resumed": bool(resumed.get("admitted")),
                "resumedSteps": list(missing),
            }
        if (
            not journal_matches
            and remote_head == expected_prior_head
            and receipt is None
            and pr_record is None
        ):
            resumed = self.world.attempt_operation(
                "branch-push",
                repo=repo,
                actor=owner,
                branch=branch,
                head=head,
                request_id=request_id,
            )
            return {
                "action": "resumed-unsent",
                "resumed": bool(resumed.get("admitted")),
                "result": resumed,
            }
        return {
            "action": "fail-closed",
            "reason": "INCONSISTENT_EVIDENCE",
            "holdsPreserved": True,
            "resumed": False,
        }


@linux_only
def test_switch_unprotected_race_fails_and_guarded_switch_drains_and_checks_acks(tmp_path):
    """#5016 criterion 1: demonstrate the unprotected check-to-stop race (including confirming
    install-linux.sh itself stops with no pre-stop maintenance fence), keep serving during build,
    drain admitted in-flight work, require fresh post-fence single-use acks from both lanes and
    all writers, and unwind controller-owned holds automatically on pre-stop refusal."""
    install_text = INSTALL.read_text(encoding="utf-8")
    assert "systemctl stop $UNIT_NAME" in install_text
    assert "maintenanceId" not in install_text

    # Unprotected control: old service with no guard lets a concurrent write slip in before stop.
    control_world = _SwitchWorld(tmp_path / "control")
    control = _SwitchController(control_world)
    control_result = control.unprotected_switch(
        inject_before_stop=lambda w: w.attempt_operation(
            "branch-push", actor="writer@shadow-1", branch="fleet/raced", head="1" * 40
        )
    )
    assert len(control_result["racedAdmissionsBeforeStop"]) == 1
    assert len(control_world.write_side_effects) == 1

    # Guarded switch: bad evidence cases prevent stop AND auto-unwind controller-owned fence.
    world = _SwitchWorld(tmp_path / "guarded")
    ctrl = _SwitchController(world)
    sw = world.switch_state()
    sw["usedMaintenanceIds"] = ["maint-prior"]
    world.save_switch_state(sw)
    pre_fence_ts = world.clock.now - 1.0

    bad_cases: list[tuple[str, str, object]] = [
        (
            "MISSING_ACK:lushly-dev/lushly",
            "maint-1",
            lambda c: {
                k: v for k, v in c.fresh_acks("maint-1").items() if k != "lushly-dev/lushly"
            },
        ),
        (
            "MISSING_ACK:writer@shadow-2",
            "maint-2",
            lambda c: {k: v for k, v in c.fresh_acks("maint-2").items() if k != "writer@shadow-2"},
        ),
        (
            "PRE_FENCE_ACK:lushly-dev/afd",
            "maint-pre-fence",
            lambda c: {
                **c.fresh_acks("maint-pre-fence"),
                "lushly-dev/afd": c.make_ack(
                    "lushly-dev/afd",
                    revision=TARGET_REV,
                    maintenance_id="maint-pre-fence",
                    issued_at=pre_fence_ts,
                ),
            },
        ),
        (
            "FUTURE_ACK:writer@shadow-1",
            "maint-future",
            lambda c: {
                **c.fresh_acks("maint-future"),
                "writer@shadow-1": c.make_ack(
                    "writer@shadow-1",
                    revision=TARGET_REV,
                    maintenance_id="maint-future",
                    issued_at=world.clock.now + 10.0,
                ),
            },
        ),
        (
            "STALE_ACK:lushly-dev/afd",
            "maint-stale",
            lambda c: (
                world.clock.advance(60.0),
                {
                    **c.fresh_acks("maint-stale"),
                    "lushly-dev/afd": c.make_ack(
                        "lushly-dev/afd",
                        revision=TARGET_REV,
                        maintenance_id="maint-stale",
                        issued_at=world.clock.now - 45.0,
                    ),
                },
            )[1],
        ),
        ("REUSED_MAINTENANCE_ID", "maint-prior", lambda c: c.fresh_acks("maint-prior")),
        (
            "MISMATCHED_ACK:writer@shadow-1",
            "maint-bad-rev",
            lambda c: {
                **c.fresh_acks("maint-bad-rev"),
                "writer@shadow-1": c.make_ack(
                    "writer@shadow-1", revision="deadbeef0", maintenance_id="maint-bad-rev"
                ),
            },
        ),
        (
            "MISMATCHED_ACK:lushly-dev/lushly",
            "maint-bad-id",
            lambda c: {
                **c.fresh_acks("maint-bad-id"),
                "lushly-dev/lushly": c.make_ack(
                    "lushly-dev/lushly", revision=TARGET_REV, maintenance_id="other-id"
                ),
            },
        ),
        (
            "MISMATCHED_PARTICIPANT:writer@shadow-2",
            "maint-bad-who",
            lambda c: {
                **c.fresh_acks("maint-bad-who"),
                "writer@shadow-2": {
                    **c.make_ack(
                        "writer@shadow-2", revision=TARGET_REV, maintenance_id="maint-bad-who"
                    ),
                    "participant": "writer@shadow-1",
                },
            },
        ),
        (
            "BUSY:writer@shadow-2",
            "maint-ack-busy",
            lambda c: {
                **c.fresh_acks("maint-ack-busy"),
                "writer@shadow-2": c.make_ack(
                    "writer@shadow-2", revision=TARGET_REV, maintenance_id="maint-ack-busy", busy=1
                ),
            },
        ),
    ]
    for expected_reason, maint_id, factory in bad_cases:
        res = ctrl.protected_switch(maintenance_id=maint_id, ack_factory=factory)
        assert res["switched"] is False and res["stopped"] is False
        assert res["reason"] == expected_reason, res
        assert res["unwoundOwnedHold"] is True and world.is_protected() is False
        assert world.daemon_up is True and world.running_revision() == PRIOR_REV

    # Admitted in-flight work during build (both a lane handoff and a writer push) prevents stop
    # until drained; once drained and fresh busy=0 acks arrive, the switch succeeds cleanly.
    in_flight_ids: list[str] = []

    def admit_during_build(w: _SwitchWorld) -> None:
        h_res = w.attempt_operation("handoff", repo="lushly-dev/afd", stay_in_flight=True)
        w_res = w.attempt_operation("branch-push", actor="writer@shadow-1", stay_in_flight=True)
        assert h_res["inFlight"] is True and w_res["inFlight"] is True
        in_flight_ids.extend([str(h_res["workId"]), str(w_res["workId"])])

    refused_busy = ctrl.protected_switch(
        maintenance_id="maint-drain-1",
        race_hooks={"during_build": admit_during_build},
    )
    assert refused_busy["switched"] is False and refused_busy["stopped"] is False
    assert str(refused_busy["reason"]).startswith("BUSY:")
    assert refused_busy["unwoundOwnedHold"] is True and world.is_protected() is False

    # Drain both in-flight jobs to completion, then switch cleanly.
    for work_id in in_flight_ids:
        drained = world.complete_in_flight(work_id)
        assert drained["admitted"] is True
    assert world.lanes["lushly-dev/afd"]["busy"] == 0
    assert world.writers["writer@shadow-1"]["busy"] == 0

    done = ctrl.protected_switch(maintenance_id="maint-clean")
    assert done["switched"] is True and done["revision"] == TARGET_REV
    assert world.running_revision() == TARGET_REV
    # Reusing the now-consumed maintenanceId on a later switch is refused.
    replay = ctrl.protected_switch(maintenance_id="maint-clean")
    assert replay["switched"] is False and replay["reason"] == "REUSED_MAINTENANCE_ID"
    # Offline fixture success actively fails live-coverage certification.
    assert _certify_live_coverage(done) == {
        "certified": False,
        "reason": "OFFLINE_FIXTURE_CANNOT_CERTIFY_LIVE",
        "mode": "offline-fixture",
    }
    assert _certify_live_coverage({"mode": "live", "liveHostEvidence": True})["certified"] is True


@linux_only
def test_switch_blocks_concurrent_races_across_both_repos_and_all_windows(tmp_path):
    """#5016 criterion 2: race handoffs, base reruns, independent pushes and retries on both repos
    before stop, across restart and during rollback (both while up and while stopped)."""
    world = _SwitchWorld(tmp_path)
    ctrl = _SwitchController(world)
    world.release_health[TARGET_REV]["healthy"] = False
    observed_health: dict[str, dict[str, object]] = {}

    def race_all(w: _SwitchWorld, phase: str) -> None:
        observed_health[phase] = w.read_only_health()
        for repo in BOTH_REPOS:
            for kind in ("handoff", "base-rerun"):
                r = w.attempt_operation(kind, repo=repo, branch=f"fleet/{phase}-{kind}")
                assert r["admitted"] is False and r["preserved"] is True
        for kind, actor in (("branch-push", "writer@shadow-1"), ("retry", "writer@shadow-2")):
            r = w.attempt_operation(kind, actor=actor, branch=f"fleet/{phase}-{kind}")
            assert r["admitted"] is False and r["preserved"] is True

    res = ctrl.protected_switch(
        maintenance_id="maint-races",
        race_hooks={
            "before_stop": lambda w: race_all(w, "before_stop"),
            "across_restart": lambda w: race_all(w, "across_restart"),
            "during_rollback_up": lambda w: race_all(w, "during_rollback_up"),
            "during_rollback_stopped": lambda w: race_all(w, "during_rollback_stopped"),
        },
    )
    assert res["switched"] is False and res["rolledBack"] is True
    assert world.write_side_effects == []
    assert world.journal_entries() == []
    assert all(lane["validationsStarted"] == 0 for lane in world.lanes.values())
    # 2 lane ops x 4 phases = 8 preserved per repo; 1 writer op x 4 phases = 4 per writer.
    for repo in BOTH_REPOS:
        assert len(world.lanes[repo]["pending"]) == 8  # type: ignore[arg-type]
    assert len(world.writers["writer@shadow-1"]["pending"]) == 4  # type: ignore[arg-type]
    assert len(world.writers["writer@shadow-2"]["pending"]) == 4  # type: ignore[arg-type]
    # Read-only health stays available whenever daemon is up, unreachable only while stopped.
    assert observed_health["before_stop"]["reachable"] is True
    assert observed_health["across_restart"]["reachable"] is False
    assert observed_health["during_rollback_up"]["reachable"] is True
    assert observed_health["during_rollback_stopped"]["reachable"] is False


@linux_only
def test_switch_interruptions_expiry_and_real_controller_loss_never_timer_reopen(tmp_path):
    """#5016 criterion 3: interrupt before stop (healthy & unhealthy old service), after stop,
    mid-switch (with last-good advanced), and after 401 before health; exercise persisted expiry
    sweeping and real controller loss with a fresh controller attached to disk."""
    # 1a. Before stop with healthy old service + external hold: unwinds ONLY owned fence.
    pre_world = _SwitchWorld(tmp_path / "pre")
    pre_ctrl = _SwitchController(pre_world, owner_id="ctrl-pre")
    pre_world.add_external_hold("owner-hold-1")
    res_pre = pre_ctrl.protected_switch(maintenance_id="maint-pre", interrupt_at="before-stop")
    assert res_pre["unwoundOwnedHold"] is True
    assert pre_world.switch_state()["fence"] is None
    assert "owner-hold-1" in pre_world.switch_state()["externalHolds"]  # type: ignore[operator]
    pre_world.clock.advance(pre_ctrl.hold_ttl_seconds + 600.0)
    assert pre_world.is_protected() is True
    # Verified recovery cannot clear an external hold either.
    ext = pre_ctrl.complete_verified_recovery(
        expected_revision=PRIOR_REV, required_capabilities=OLD_CAPABILITIES
    )
    assert ext == {"recovered": False, "reason": "EXTERNAL_HOLD_PRESENT", "protected": True}

    # 1b. Before stop against UNHEALTHY old service: owned fence MUST NOT unwind; survives expiry
    # and a different controller running the expiry sweeper.
    unhealthy_world = _SwitchWorld(tmp_path / "pre-unhealthy")
    unhealthy_ctrl = _SwitchController(unhealthy_world, owner_id="ctrl-a")
    unhealthy_world.release_health[PRIOR_REV]["healthy"] = False
    res_unhealthy = unhealthy_ctrl.protected_switch(
        maintenance_id="maint-pre-bad", interrupt_at="before-stop"
    )
    assert res_unhealthy["unwoundOwnedHold"] is False and unhealthy_world.is_protected() is True
    unhealthy_world.clock.advance(unhealthy_ctrl.hold_ttl_seconds + 60.0)
    # Different controller cannot sweep another owner's pre-stop expired fence.
    other_ctrl = _SwitchController(unhealthy_world, owner_id="ctrl-b")
    assert other_ctrl.sweep_expired_holds()["reason"] == "NOT_HOLD_OWNER"
    # Even the original owner cannot unwind while old service remains unhealthy.
    assert unhealthy_ctrl.sweep_expired_holds()["reason"] == "OLD_SERVICE_UNHEALTHY"
    assert unhealthy_world.is_protected() is True
    # Once old service recovers, original owner can cleanly unwind its expired pre-stop fence.
    unhealthy_world.release_health[PRIOR_REV]["healthy"] = True
    assert unhealthy_ctrl.sweep_expired_holds()["unwound"] is True
    assert unhealthy_world.is_protected() is False

    # 2. After stop, mid-switch (with last-good advanced + unit changed), and after 401 before
    # authenticated health: advance past TTL, drop the original controller, attach a fresh
    # controller from disk, and prove NO timer-only reopen and full recovery/rollback from disk.
    for stage in ("after-stop", "mid-switch", "after-401-before-health"):
        world = _SwitchWorld(tmp_path / stage)
        lost_ctrl = _SwitchController(world, owner_id="ctrl-lost")
        interrupted = lost_ctrl.protected_switch(
            maintenance_id=f"maint-{stage}",
            change_unit=(stage == "mid-switch"),
            advance_last_good_early=(stage == "mid-switch"),
            interrupt_at=stage,
        )
        assert interrupted["switched"] is False and interrupted["protected"] is True
        # Lose the original controller and advance far past hold TTL.
        del lost_ctrl
        world.clock.advance(600.0)
        replacement = _SwitchController(world, owner_id="ctrl-recovery")
        swept = replacement.sweep_expired_holds()
        assert swept == {
            "expired": True,
            "unwound": False,
            "reason": "NO_TIMER_REOPEN",
            "protected": True,
        }
        attempt = world.attempt_operation("branch-push", branch=f"fleet/{stage}")
        assert attempt["admitted"] is False and attempt["code"] == "MAINTENANCE_HELD"
        assert world.write_side_effects == []

        if stage == "after-401-before-health":
            rec = replacement.complete_verified_recovery(
                expected_revision=TARGET_REV, required_capabilities=NEW_CAPABILITIES
            )
            assert rec == {"recovered": True, "revision": TARGET_REV, "protected": False}
        elif stage == "mid-switch":
            # New controller rolls back from persisted fence to saved cb243290c + unit
            # even though app.last-good advanced before controller loss.
            rb = replacement.rollback_from_persisted_fence("INTERRUPTED_MID_SWITCH")
            assert rb["rolledBack"] is True and rb["revision"] == PRIOR_REV
            assert world.running_revision() == PRIOR_REV
            assert world.root.unit.read_bytes() == world.prior_unit_bytes
            assert world.is_protected() is False
        else:
            still_down = replacement.complete_verified_recovery(
                expected_revision=TARGET_REV, required_capabilities=NEW_CAPABILITIES
            )
            assert still_down["recovered"] is False and still_down["protected"] is True


@linux_only
@pytest.mark.parametrize(
    ("mutation", "expected_reason"),
    [
        ({"pidMatches": False}, "LISTENER_UNVERIFIED"),
        ({"revision": "000000000"}, "WRONG_REVISION"),
        ({"identity": "other-app[bot]"}, "WRONG_IDENTITY"),
        ({"repos": ["lushly-dev/afd"]}, "MISSING_REPOSITORY"),
        ({"capabilities": set(OLD_CAPABILITIES)}, "MISSING_CAPABILITY"),
        ({"healthy": False}, "UNHEALTHY_RELEASE"),
    ],
)
def test_switch_rejects_bad_listening_release_and_rolls_back_to_saved_prior(
    tmp_path, mutation, expected_reason
):
    """#5016 criterion 4: a listening (401) wrong/unhealthy release must fail verification and
    restore saved prior revision cb243290c + prior unit even if app.last-good advanced."""
    world = _SwitchWorld(tmp_path)
    ctrl = _SwitchController(world)
    world.release_health[TARGET_REV].update(mutation)

    res = ctrl.protected_switch(
        maintenance_id="maint-bad",
        change_unit=True,
        advance_last_good_early=True,
    )
    assert res["switched"] is False and res["rolledBack"] is True
    assert res["reason"] == expected_reason and res["revision"] == PRIOR_REV
    assert world.running_revision() == PRIOR_REV
    assert world.last_good_link.resolve() == world.prior_release
    assert world.root.unit.read_bytes() == world.prior_unit_bytes
    assert world.is_protected() is False


@linux_only
def test_switch_failed_rollback_stays_held_with_it_recovery_responsibility(tmp_path):
    """#5016 criterion 4: failed rollback persists IT recovery responsibility and stays held."""
    world = _SwitchWorld(tmp_path)
    ctrl = _SwitchController(world)
    world.release_health[TARGET_REV]["healthy"] = False
    world.release_health[PRIOR_REV]["healthy"] = False

    res = ctrl.protected_switch(maintenance_id="maint-double-fail")
    assert res["switched"] is False and res["rolledBack"] is False
    assert res["recoveryOwner"] == "IT" and res["protected"] is True
    assert world.switch_state()["recoveryOwner"] == "IT"
    world.clock.advance(600.0)
    assert _SwitchController(world, owner_id="ctrl-new").sweep_expired_holds()["protected"] is True
    assert world.attempt_operation("branch-push")["admitted"] is False


@linux_only
def test_switch_reconciles_unsent_committed_partial_moved_and_ownership_changed(tmp_path):
    """#5016 criterion 5: distinguish unsent push, committed push with lost reply (including retry
    under a new request_id), partial push needing only enqueue/PR, moved remote head, changed
    ownership, held state, and inconsistent evidence."""
    world = _SwitchWorld(tmp_path)
    ctrl = _SwitchController(world)
    repo = "lushly-dev/afd"

    # Case A: Unsent push -> resumes once; re-reconciling under same or new request_id dedupes.
    world.set_claim(repo, "fleet/unsent", "writer@shadow-1")
    lost = world.attempt_operation(
        "branch-push",
        repo=repo,
        actor="writer@shadow-1",
        branch="fleet/unsent",
        head="a" * 40,
        request_id="req-unsent",
        unsent=True,
    )
    assert lost["replyLost"] is True
    rec = ctrl.reconcile_interrupted_push(
        repo=repo,
        branch="fleet/unsent",
        head="a" * 40,
        owner="writer@shadow-1",
        request_id="req-unsent",
    )
    assert rec["action"] == "resumed-unsent" and rec["resumed"] is True
    assert world.push_calls.count((repo, "fleet/unsent", "a" * 40)) == 1
    assert world.enqueue_calls.count((repo, "fleet/unsent", "a" * 40)) == 1
    assert world.pr_calls.count((repo, "fleet/unsent", "a" * 40)) == 1
    # Retry under a DIFFERENT request_id still recognizes committed (repo, branch, head).
    rec_new_id = ctrl.reconcile_interrupted_push(
        repo=repo,
        branch="fleet/unsent",
        head="a" * 40,
        owner="writer@shadow-1",
        request_id="req-unsent-retry-2",
    )
    assert rec_new_id["action"] == "already-committed" and rec_new_id["duplicatePrevented"] is True
    assert world.push_calls.count((repo, "fleet/unsent", "a" * 40)) == 1

    # Case B: Committed push with lost reply -> zero duplicates.
    world.set_claim(repo, "fleet/committed", "writer@shadow-2")
    world.attempt_operation(
        "branch-push",
        repo=repo,
        actor="writer@shadow-2",
        branch="fleet/committed",
        head="b" * 40,
        request_id="req-committed",
        drop_reply=True,
    )
    rec_committed = ctrl.reconcile_interrupted_push(
        repo=repo,
        branch="fleet/committed",
        head="b" * 40,
        owner="writer@shadow-2",
        request_id="req-committed",
    )
    assert rec_committed["action"] == "already-committed" and rec_committed["resumed"] is False
    assert world.push_calls.count((repo, "fleet/committed", "b" * 40)) == 1
    assert world.enqueue_calls.count((repo, "fleet/committed", "b" * 40)) == 1
    assert world.pr_calls.count((repo, "fleet/committed", "b" * 40)) == 1

    # Case C: Partial commit (push landed, enqueue & PR missing) -> resumes ONLY enqueue & PR.
    world.set_claim(repo, "fleet/partial-push", "writer@shadow-1")
    world.attempt_operation(
        "branch-push",
        repo=repo,
        actor="writer@shadow-1",
        branch="fleet/partial-push",
        head="c" * 40,
        request_id="req-partial-push",
        drop_reply=True,
        steps=("push",),
    )
    assert world.push_calls.count((repo, "fleet/partial-push", "c" * 40)) == 1
    assert world.enqueue_calls.count((repo, "fleet/partial-push", "c" * 40)) == 0
    rec_partial = ctrl.reconcile_interrupted_push(
        repo=repo,
        branch="fleet/partial-push",
        head="c" * 40,
        owner="writer@shadow-1",
        request_id="req-partial-push",
    )
    assert rec_partial == {
        "action": "resumed-partial",
        "resumed": True,
        "resumedSteps": ["enqueue", "pr"],
    }
    assert world.push_calls.count((repo, "fleet/partial-push", "c" * 40)) == 1
    assert world.enqueue_calls.count((repo, "fleet/partial-push", "c" * 40)) == 1
    assert world.pr_calls.count((repo, "fleet/partial-push", "c" * 40)) == 1

    # Case D: Remote head moved to a different commit -> fail closed (never overwrite).
    world.set_claim(repo, "fleet/moved", "writer@shadow-1")
    gh = world.github_state()
    gh["remoteHeads"][f"{repo}:refs/factory/queue/fleet/moved"] = "9" * 40
    world.save_github_state(gh)
    writes_before = len(world.write_side_effects)
    rec_moved = ctrl.reconcile_interrupted_push(
        repo=repo,
        branch="fleet/moved",
        head="d" * 40,
        owner="writer@shadow-1",
        request_id="req-moved",
    )
    assert rec_moved["action"] == "fail-closed" and rec_moved["reason"] == "REMOTE_HEAD_MOVED"
    assert len(world.write_side_effects) == writes_before

    # Case E: Changed ownership -> fail closed, preserve external hold, zero writes.
    world.set_claim(repo, "fleet/stolen", "writer@shadow-2")
    world.add_external_hold("owner-hold-2")
    rec_changed = ctrl.reconcile_interrupted_push(
        repo=repo,
        branch="fleet/stolen",
        head="e" * 40,
        owner="writer@shadow-1",
        request_id="req-stolen",
    )
    assert rec_changed["action"] == "fail-closed" and rec_changed["reason"] == "OWNERSHIP_CHANGED"
    assert "owner-hold-2" in world.switch_state()["externalHolds"]  # type: ignore[operator]
    assert len(world.write_side_effects) == writes_before

    # Case F: Existing hold prevents resuming even for the original owner.
    world.set_claim(repo, "fleet/held", "writer@shadow-1")
    rec_held = ctrl.reconcile_interrupted_push(
        repo=repo,
        branch="fleet/held",
        head="f" * 40,
        owner="writer@shadow-1",
        request_id="req-held",
    )
    assert rec_held["action"] == "hold" and rec_held["holdsPreserved"] is True
    assert len(world.write_side_effects) == writes_before

    # Case G: Inconsistent evidence (journal without remote head) on lushly-dev/lushly fails closed.
    world.clear_external_holds()
    world.set_claim("lushly-dev/lushly", "fleet/inconsistent", "writer@shadow-1")
    world.append_journal(
        {
            "kind": "branch-push",
            "repo": "lushly-dev/lushly",
            "actor": "writer@shadow-1",
            "branch": "fleet/inconsistent",
            "head": "7" * 40,
            "requestId": "req-inconsistent",
            "steps": ["push"],
            "revision": PRIOR_REV,
            "at": world.clock.now,
        }
    )
    rec_inc = ctrl.reconcile_interrupted_push(
        repo="lushly-dev/lushly",
        branch="fleet/inconsistent",
        head="7" * 40,
        owner="writer@shadow-1",
        request_id="req-inconsistent",
    )
    assert rec_inc["action"] == "fail-closed" and rec_inc["reason"] == "INCONSISTENT_EVIDENCE"
    assert len(world.write_side_effects) == writes_before
