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
        "botcore_factory.gateway.listen url",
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
