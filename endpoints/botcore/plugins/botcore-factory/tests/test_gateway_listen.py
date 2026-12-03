"""The launch daemon's bind address comes from the host's listen file, never the repository.

Run as a normal user: the file's owner check takes the test's own uid, and the command line,
which always wants root, is shown refusing a file this user owns.
"""

from __future__ import annotations

import os
import plistlib
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest
from click.testing import CliRunner

from botcore_factory.gateway import listen
from botcore_factory.gateway.listen import Listen, ListenError

REPO_ROOT = Path(__file__).resolve().parents[5]
GATEWAY_DOCS = REPO_ROOT / "docs" / "operations" / "factory-gateway"
TRACKED_PLIST = GATEWAY_DOCS / "dev.lushly.factory-gateway.plist"
ME = os.getuid() if hasattr(os, "getuid") else 0
posix_only = pytest.mark.skipif(not hasattr(os, "getuid"), reason="file ownership is POSIX")


def _write(tmp_path, text: str, mode: int = 0o644):
    path = tmp_path / "listen"
    path.write_text(text, encoding="ascii")
    path.chmod(mode)
    return path


def _args(data: bytes) -> list[str]:
    return plistlib.loads(data)["ProgramArguments"]


def _value(args: list[str], flag: str) -> str:
    return args[args.index(flag) + 1]


# --- the file's contents


@pytest.mark.parametrize(
    ("text", "want"),
    [
        ("100.64.0.1 8787\n", Listen("100.64.0.1", 8787)),
        ("127.0.0.1 9000", Listen("127.0.0.1", 9000)),
        ("  ::1   8787  \n\n", Listen("::1", 8787)),
        ("fd7a:115c:a1e0::5 8787\n", Listen("fd7a:115c:a1e0::5", 8787)),
    ],
)
def test_a_loopback_or_tailnet_address_and_a_port_are_read(text, want):
    assert listen.parse_listen(text.encode(), "f") == want


@pytest.mark.parametrize(
    ("text", "says"),
    [
        ("", "one line"),
        ("100.64.0.1 8787\n100.64.0.1 8788\n", "one line"),
        ("100.64.0.1\n", "'<address> <port>'"),
        ("100.64.0.1 8787 extra\n", "'<address> <port>'"),
        ("gateway.local 8787\n", "Bind to an IP address"),
        ("192.168.1.10 8787\n", "neither loopback nor a tailnet address"),
        ("0.0.0.0 8787\n", "neither loopback nor a tailnet address"),
        ("100.128.0.1 8787\n", "neither loopback nor a tailnet address"),
        ("100.64.0.1 0\n", "not a port"),
        ("100.64.0.1 65536\n", "not a port"),
        ("100.64.0.1 -1\n", "not a port"),
        ("100.64.0.1 87a7\n", "not a port"),
    ],
)
def test_a_file_the_daemon_would_not_bind_is_refused(text, says):
    with pytest.raises(ListenError, match=says):
        listen.parse_listen(text.encode(), "f")


def test_a_file_that_is_not_ascii_is_refused():
    with pytest.raises(ListenError, match="ASCII"):
        listen.parse_listen("100.64.0.1 8787 \n".encode(), "f")


# --- who could have written it


@posix_only
def test_a_file_only_its_owner_can_write_is_read(tmp_path):
    path = _write(tmp_path, "100.64.0.1 8787\n")
    assert listen.read_listen(path, ME) == Listen("100.64.0.1", 8787)


@posix_only
def test_a_missing_file_says_how_to_create_it(tmp_path):
    with pytest.raises(ListenError, match="missing: create it as root"):
        listen.read_listen(tmp_path / "listen", ME)


@posix_only
@pytest.mark.parametrize("mode", [0o664, 0o646, 0o666])
def test_a_file_group_or_others_can_write_is_refused(tmp_path, mode):
    path = _write(tmp_path, "100.64.0.1 8787\n", mode)
    with pytest.raises(ListenError, match="writable by group or others"):
        listen.read_listen(path, ME)


@posix_only
def test_a_file_another_account_owns_is_refused(tmp_path):
    path = _write(tmp_path, "100.64.0.1 8787\n")
    with pytest.raises(ListenError, match=f"owned by uid {ME}, not {ME + 1}"):
        listen.read_listen(path, ME + 1)


@posix_only
def test_a_link_is_refused_even_to_a_good_file(tmp_path):
    good = _write(tmp_path, "100.64.0.1 8787\n")
    link = tmp_path / "link"
    link.symlink_to(good)
    with pytest.raises(ListenError, match="is a link"):
        listen.read_listen(link, ME)


@posix_only
def test_a_directory_or_fifo_is_refused(tmp_path):
    (tmp_path / "dir").mkdir()
    with pytest.raises(ListenError, match="not a regular file"):
        listen.read_listen(tmp_path / "dir", owner_uid=ME)
    fifo = tmp_path / "fifo"
    os.mkfifo(fifo, 0o644)
    with pytest.raises(ListenError, match="not a regular file"):
        listen.read_listen(fifo, owner_uid=ME)


def _add_acl_the_mode_does_not_show(path) -> None:
    """Add an ACL entry while the mode still reads 0644, so only the ACL check can refuse it.

    On macOS that is a write grant to everyone: ACLs there sit beside the mode. On Linux a
    write grant raises the mode's group bits (the ACL mask), which the mode check already
    refuses, so the entry the mode cannot show is a read grant to another user.
    """
    # Under CI the runner has the tools, so a skip there would drop the coverage unseen.
    give_up = pytest.fail if os.environ.get("CI") else pytest.skip
    if sys.platform == "darwin":
        command = ["chmod", "+a", "everyone allow write", str(path)]
    elif shutil.which("setfacl"):
        command = ["setfacl", "-m", "u:nobody:r", str(path)]
    else:
        give_up("no ACL tool on this system")
    done = subprocess.run(command, capture_output=True, text=True, check=False)  # noqa: S603
    if done.returncode != 0:
        give_up(f"this filesystem takes no ACL: {done.stderr.strip()}")


@posix_only
def test_a_file_with_an_acl_the_mode_does_not_show_is_refused(tmp_path):
    path = _write(tmp_path, "100.64.0.1 8787\n")
    _add_acl_the_mode_does_not_show(path)
    assert stat.S_IMODE(path.stat().st_mode) == 0o644, "the mode alone would pass"
    with pytest.raises(ListenError, match="carries an access control list"):
        listen.read_listen(path, ME)


@posix_only
def test_a_file_with_no_acl_has_none(tmp_path):
    path = _write(tmp_path, "100.64.0.1 8787\n")
    fd = os.open(path, os.O_RDONLY)
    try:
        assert listen.has_extended_acl(fd) is False
    finally:
        os.close(fd)


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS reads ACLs through libSystem")
@pytest.mark.parametrize(
    ("acl", "errno_after", "says"), [(None, 0, "cannot be read"), (None, 13, "cannot be read")]
)
def test_an_acl_that_cannot_be_read_is_refused(tmp_path, monkeypatch, acl, errno_after, says):
    """Only "no ACL" (ENOENT) passes; a NULL with any other errno, 0 included, is refused."""

    class FakeFunction:
        def __init__(self, result):
            self.result = result

        def __call__(self, *_args):
            if errno_after:
                listen.ctypes.set_errno(errno_after)
            return self.result

    class FakeLibSystem:
        def __init__(self, path, use_errno):
            assert path == "/usr/lib/libSystem.B.dylib" and use_errno
            self.acl_get_fd_np = FakeFunction(acl)
            self.acl_free = FakeFunction(None)

    monkeypatch.setattr(listen.ctypes, "CDLL", FakeLibSystem)
    path = _write(tmp_path, "100.64.0.1 8787\n")
    fd = os.open(path, os.O_RDONLY)
    try:
        with pytest.raises(ListenError, match=says):
            listen.has_extended_acl(fd, str(path))
    finally:
        os.close(fd)


@posix_only
def test_a_file_longer_than_a_line_is_refused(tmp_path):
    path = _write(tmp_path, "100.64.0.1 8787" + " " * listen.MAX_BYTES + "\n")
    with pytest.raises(ListenError, match="longer than one line"):
        listen.read_listen(path, ME)


# --- the tracked plist and the rendered one


def test_the_tracked_launch_daemon_names_no_address():
    args = _args(TRACKED_PLIST.read_bytes())
    assert _value(args, "--address") == listen.ADDRESS_PLACEHOLDER
    assert _value(args, "--port") == listen.PORT_PLACEHOLDER


def test_rendering_changes_only_the_address_and_port():
    template = TRACKED_PLIST.read_bytes()
    rendered = listen.render(template, Listen("100.64.0.1", 8787))
    before, after = plistlib.loads(template), plistlib.loads(rendered)
    assert _value(after["ProgramArguments"], "--address") == "100.64.0.1"
    assert _value(after["ProgramArguments"], "--port") == "8787"
    for key in ("--address", "--port"):
        index = before["ProgramArguments"].index(key) + 1
        before["ProgramArguments"][index] = after["ProgramArguments"][index]
    assert before == after


def test_a_template_that_names_an_address_is_refused():
    with_address = listen.render(TRACKED_PLIST.read_bytes(), Listen("100.64.0.1", 8787))
    with pytest.raises(ListenError, match="carries 'LISTEN_ADDRESS'"):
        listen.render(with_address, Listen("100.127.255.254", 8787))


@pytest.mark.parametrize(
    ("arguments", "says"),
    [
        (["serve", "--port", "LISTEN_PORT"], "--address once; it names it 0"),
        (
            [
                "serve",
                "--address",
                "LISTEN_ADDRESS",
                "--address",
                "LISTEN_ADDRESS",
                "--port",
                "LISTEN_PORT",
            ],
            "--address once; it names it 2",
        ),
        (["serve", "--port", "LISTEN_PORT", "--address"], "--address with no value"),
        (["serve", "--address", "LISTEN_ADDRESS", "--port", "8787"], "carries 'LISTEN_PORT'"),
    ],
)
def test_a_template_without_one_placeholder_for_each_is_refused(arguments, says):
    template = plistlib.dumps({"Label": "x", "ProgramArguments": arguments})
    with pytest.raises(ListenError, match=says):
        listen.render(template, Listen("100.64.0.1", 8787))


def test_a_template_that_does_not_parse_is_refused():
    with pytest.raises(ListenError, match="does not parse"):
        listen.render(b"<plist>", Listen("100.64.0.1", 8787))


def test_an_installed_plist_that_binds_the_listen_file_passes():
    installed = listen.render(TRACKED_PLIST.read_bytes(), Listen("100.64.0.1", 8787))
    listen.check(installed, Listen("100.64.0.1", 8787))


@pytest.mark.parametrize("wanted", [Listen("100.127.255.254", 8787), Listen("100.64.0.1", 8788)])
def test_an_installed_plist_that_drifted_from_the_listen_file_is_refused(wanted):
    installed = listen.render(TRACKED_PLIST.read_bytes(), Listen("100.64.0.1", 8787))
    with pytest.raises(ListenError, match="but the listen file says"):
        listen.check(installed, wanted)


# --- the command line the installer runs


@posix_only
@pytest.mark.skipif(ME == 0, reason="shows the root-only check refusing a normal user's file")
def test_the_command_line_wants_the_file_to_be_roots(tmp_path):
    path = _write(tmp_path, "100.64.0.1 8787\n")
    result = CliRunner().invoke(
        listen.main,
        [
            "render",
            "--listen",
            str(path),
            "--template",
            str(TRACKED_PLIST),
            "--out",
            str(tmp_path / "out.plist"),
        ],
    )
    assert result.exit_code == 1
    assert f"owned by uid {ME}, not 0" in result.output
    assert not (tmp_path / "out.plist").exists()


@posix_only
def test_the_installer_runs_the_module_as_its_python_will(tmp_path):
    """``python -I -m`` is how install.sh and reconfigure.sh call it; a missing file says why."""
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-m",
            "botcore_factory.gateway.listen",
            "check",
            "--listen",
            str(tmp_path / "listen"),
            "--plist",
            str(TRACKED_PLIST),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert "missing: create it as root" in result.stderr


@posix_only
def test_the_command_line_renders_and_checks_a_roots_file(tmp_path, monkeypatch):
    """The whole path install.sh takes, with this user standing in for root."""
    monkeypatch.setattr(listen, "REQUIRED_OWNER", ME)
    path = _write(tmp_path, "100.64.0.1 8787\n")
    out = tmp_path / "out.plist"
    runner = CliRunner()
    rendered = runner.invoke(
        listen.main,
        ["render", "--listen", str(path), "--template", str(TRACKED_PLIST), "--out", str(out)],
    )
    assert rendered.exit_code == 0, rendered.output
    args = _args(out.read_bytes())
    assert (_value(args, "--address"), _value(args, "--port")) == ("100.64.0.1", "8787")
    checked = runner.invoke(listen.main, ["check", "--listen", str(path), "--plist", str(out)])
    assert checked.exit_code == 0, checked.output
    url = runner.invoke(listen.main, ["url", "--plist", str(out)])
    assert (url.exit_code, url.output) == (0, "http://100.64.0.1:8787/owner/call\n")
    path.chmod(0o644)
    path.write_text("100.127.255.254 8787\n", encoding="ascii")
    drifted = runner.invoke(listen.main, ["check", "--listen", str(path), "--plist", str(out)])
    assert drifted.exit_code == 1
    assert "but the listen file says 100.127.255.254 8787" in drifted.output


@pytest.mark.parametrize(
    ("bound", "url"),
    [
        (Listen("100.64.0.1", 8787), "http://100.64.0.1:8787/owner/call"),
        (Listen("::1", 8787), "http://[::1]:8787/owner/call"),
        (Listen("fd7a:115c:a1e0::5", 9000), "http://[fd7a:115c:a1e0::5]:9000/owner/call"),
    ],
)
def test_the_owner_url_names_what_the_daemon_binds(bound, url):
    assert listen.owner_url(listen.render(TRACKED_PLIST.read_bytes(), bound)) == url


def test_the_tracked_plist_has_no_owner_url():
    with pytest.raises(ListenError, match="not an address and port"):
        listen.owner_url(TRACKED_PLIST.read_bytes())


#: How each validation line may begin: the release's Python, run as a plain command.
_PLAIN_STARTS = (
    "$PY -I -m ",
    "URL=$($PY -I -m ",
    "$ROOT/app/venv/bin/python -I -m ",
    "$OPT/app/venv/bin/python -I -m ",
)


def _unguarded(text: str, needle: str) -> None:
    """The command's failure must end the script: set -e on, and nothing swallowing its status."""
    assert "set -euo pipefail" in text
    assert "set +e" not in text and "set +o errexit" not in text
    start = _offset(text, needle)
    line_start = text.rfind("\n", 0, start) + 1
    end = text.index("\n", start)
    while text[end - 1] == "\\":
        end = text.index("\n", end + 1)
    command = text[line_start:end]
    assert command.lstrip().startswith(_PLAIN_STARTS), command
    assert "||" not in command and "&&" not in command and ";" not in command, command
    before = text[: line_start - 1].rstrip()
    assert not before.endswith(("||", "&&", "|", "\\")), command


def _offset(text: str, needle: str) -> int:
    assert text.count(needle) == 1, f"{needle!r} appears {text.count(needle)} times"
    return text.index(needle)


@posix_only
def test_install_checks_the_listen_file_before_it_changes_anything():
    text = (GATEWAY_DOCS / "install.sh").read_text(encoding="utf-8")
    preflight = _offset(text, 'if [ ! -f "$LISTEN" ] || [ -L "$LISTEN" ]; then')
    assert preflight < _offset(text, 'mkdir "$LOCK"')
    stop = _offset(text, 'echo "6. Stop the daemon')
    for step in (
        "botcore_factory.gateway.listen render",
        "botcore_factory.gateway.listen check",
        "botcore_factory.gateway.listen url",
    ):
        assert _offset(text, step) < stop, step
        _unguarded(text, step)
    result = subprocess.run(["bash", "-n", str(GATEWAY_DOCS / "install.sh")], check=False)  # noqa: S607
    assert result.returncode == 0


@posix_only
def test_reconfigure_checks_the_listen_file_before_it_changes_anything():
    text = (GATEWAY_DOCS / "reconfigure.sh").read_text(encoding="utf-8")
    first_change = _offset(text, "cp -p $ROOT/etc/gateway.json")
    assert _offset(text, "botcore_factory.gateway.listen check") < first_change
    assert _offset(text, 'find_spec("botcore_factory.gateway.listen")') < first_change
    _unguarded(text, "botcore_factory.gateway.listen check")
    result = subprocess.run(["bash", "-n", str(GATEWAY_DOCS / "reconfigure.sh")], check=False)  # noqa: S607
    assert result.returncode == 0


@posix_only
@pytest.mark.skipif(ME == 0, reason="needs a listen file root does not own")
@pytest.mark.skipif(shutil.which("bash") is None, reason="needs bash")
def test_reconfigure_stops_before_any_change_when_the_listen_file_is_refused(tmp_path):
    """A copy of reconfigure.sh, its root moved to a temporary one and its tools stubbed.

    The listen file is this user's, which the release's check refuses as not root's, so the
    script must end there: no gateway.json.prev, no new gateway.json and no restart.
    """
    root = tmp_path / "root"
    (root / "etc").mkdir(parents=True)
    (root / "app" / "venv" / "bin").mkdir(parents=True)
    python = root / "app" / "venv" / "bin" / "python"
    python.write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n', encoding="utf-8")
    python.chmod(0o755)
    example = (GATEWAY_DOCS / "gateway.example.json").read_text(encoding="utf-8")
    (root / "etc" / "gateway.json").write_text(example, encoding="utf-8")
    (root / "etc" / "listen").write_text("100.64.0.1 8787\n", encoding="ascii")
    plist = tmp_path / "daemon.plist"
    plist.write_bytes(listen.render(TRACKED_PLIST.read_bytes(), Listen("100.64.0.1", 8787)))
    stage = tmp_path / "stage"
    stage.mkdir()
    (stage / "gateway.json").write_text(example, encoding="utf-8")
    calls = tmp_path / "calls"
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for tool in ("launchctl", "install", "cp"):
        stub = bin_dir / tool
        stub.write_text(f'#!/bin/sh\necho "{tool} $*" >> "{calls}"\n', encoding="utf-8")
        stub.chmod(0o755)
    sudo = bin_dir / "sudo"
    sudo.write_text('#!/bin/sh\n[ "$1" = -u ] && shift 2\nexec "$@"\n', encoding="utf-8")
    sudo.chmod(0o755)
    script = (GATEWAY_DOCS / "reconfigure.sh").read_text(encoding="utf-8")
    assert script.count("ROOT=/Library/FactoryGateway\n") == 1
    assert script.count("/Library/LaunchDaemons/$LABEL.plist") == 1
    script = script.replace("ROOT=/Library/FactoryGateway\n", f"ROOT={root}\n").replace(
        "/Library/LaunchDaemons/$LABEL.plist", str(plist)
    )
    copy = tmp_path / "reconfigure.sh"
    copy.write_text(script, encoding="utf-8")
    env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "SUDO_USER": "someone"}
    done = subprocess.run(  # noqa: S603
        ["bash", str(copy), str(stage)],  # noqa: S607
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert done.returncode != 0
    assert f"owned by uid {ME}, not 0" in done.stderr
    assert not calls.exists(), calls.read_text(encoding="utf-8")
    assert not (root / "etc" / "gateway.json.prev").exists()
