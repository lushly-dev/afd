"""Tests for factory cell read-only token environment setup (botcore_factory.cell_env)."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest

from botcore_factory import cells
from botcore_factory.cell_env import (
    CELL_BRANCH_ENV,
    CELL_FLAG_ENV,
    CELL_GATEWAY_TOKEN_FILE_ENV,
    CELL_MARKER_RELPATH,
    READ_ONLY_TOKEN_ENV,
    READ_ONLY_TOKEN_FILE_ENV,
    bind_cell_gateway_env,
    build_cell_env,
    default_read_only_token_path,
    load_cell_read_only_token,
    write_cell_marker,
)


def _set_private(path: Path, *, shared: bool) -> None:
    if os.name == "nt":
        pytest.skip("POSIX mode test; Windows ACL checks are covered in test_github_app.py")
    os.chmod(path, stat.S_IRUSR | stat.S_IWUSR | (stat.S_IRGRP if shared else 0))


def test_build_cell_env_clears_parent_credentials_and_binds_cell_tokens(tmp_path):
    token_file = tmp_path / "read-only.token"
    secret = "github_pat_cell_readonly_123"
    token_file.write_text(f"{secret}\n", encoding="utf-8")
    gw_token_file = tmp_path / "cell-gateway.token"
    gw_token_file.write_text("gw_cell_bearer_token\n", encoding="utf-8")
    if os.name != "nt":
        _set_private(token_file, shared=False)
        _set_private(gw_token_file, shared=False)

    env = build_cell_env(
        "cell/issue-3465",
        base_env={
            "PATH": "/usr/bin",
            "GH_TOKEN": "owner_write_pat",
            "GITHUB_TOKEN": "owner_write_pat",
            "GH_HOST": "ghe.example",
            "GH_ENTERPRISE_TOKEN": "enterprise-secret",
            "GITHUB_ENTERPRISE_TOKEN": "enterprise-secret-2",
            "FACTORY_GATEWAY_ROUTE": "foreman",
            "FACTORY_GATEWAY_TOKEN": "foreman_bearer",
            "FACTORY_GATEWAY_TOKEN_FILE": "/tmp/foreman.token",
            READ_ONLY_TOKEN_FILE_ENV: str(token_file),
        },
        gateway_token_file=gw_token_file,
    )
    assert env[CELL_FLAG_ENV] == "1"
    assert env[CELL_BRANCH_ENV] == "cell/issue-3465"
    assert env["GH_TOKEN"] == secret
    assert env["GITHUB_TOKEN"] == secret
    assert env[READ_ONLY_TOKEN_FILE_ENV] == str(token_file)
    assert env["FACTORY_GATEWAY_ROUTE"] == "cell"
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(gw_token_file)
    assert "FACTORY_GATEWAY_TOKEN" not in env
    assert "GH_HOST" not in env
    assert "GH_ENTERPRISE_TOKEN" not in env
    assert "GITHUB_ENTERPRISE_TOKEN" not in env

    # Without gateway_token_file, inherited parent gateway route and tokens are stripped too.
    stripped = build_cell_env(
        "cell/issue-3465",
        base_env={
            "FACTORY_GATEWAY_ROUTE": "owner",
            "FACTORY_GATEWAY_TOKEN": "owner_bearer",
            "FACTORY_GATEWAY_TOKEN_FILE": "/tmp/owner.token",
            READ_ONLY_TOKEN_FILE_ENV: str(token_file),
        },
    )
    assert "FACTORY_GATEWAY_ROUTE" not in stripped
    assert "FACTORY_GATEWAY_TOKEN" not in stripped
    assert "FACTORY_GATEWAY_TOKEN_FILE" not in stripped


def test_build_cell_env_refuses_missing_token_rather_than_falling_back_to_owner(tmp_path):
    missing = tmp_path / "missing.token"
    with pytest.raises(FileNotFoundError, match="never fall back"):
        build_cell_env(
            "cell/issue-3465",
            base_env={READ_ONLY_TOKEN_FILE_ENV: str(missing)},
        )


def test_load_cell_read_only_token_refuses_shared_symlink_empty_and_multiline(tmp_path):
    secret = "github_pat_do_not_leak"
    token_file = tmp_path / "read-only.token"
    token_file.write_text(f"{secret}\nsecond-line\n", encoding="utf-8")
    if os.name != "nt":
        _set_private(token_file, shared=False)
    with pytest.raises(ValueError, match="single-line") as multiline_exc:
        load_cell_read_only_token(token_file)
    assert secret not in str(multiline_exc.value)

    empty_file = tmp_path / "empty.token"
    empty_file.write_text("   \n", encoding="utf-8")
    if os.name != "nt":
        _set_private(empty_file, shared=False)
    with pytest.raises(ValueError, match="empty"):
        load_cell_read_only_token(empty_file)

    if os.name != "nt":
        token_file.write_text(f"{secret}\n", encoding="utf-8")
        _set_private(token_file, shared=True)
        with pytest.raises(ValueError, match="the cell user") as perm_exc:
            load_cell_read_only_token(token_file)
        assert secret not in str(perm_exc.value)

        _set_private(token_file, shared=False)
        link = tmp_path / "link.token"
        link.symlink_to(token_file)
        with pytest.raises(ValueError, match="symlink") as link_exc:
            load_cell_read_only_token(link)
        assert secret not in str(link_exc.value)


def test_load_cell_read_only_token_supports_inline_env_and_default_home(tmp_path):
    secret = "github_pat_inline_readonly"
    token, resolved, mtime = load_cell_read_only_token(env={READ_ONLY_TOKEN_ENV: secret})
    assert token == secret
    assert resolved is None
    assert mtime is None

    default_path = default_read_only_token_path({"HOME": str(tmp_path)})
    assert default_path == tmp_path / ".config" / "factory-gateway" / "read-only.token"


def test_write_cell_marker_writes_branch_without_any_secret(tmp_path):
    marker = write_cell_marker(tmp_path, "cell/issue-3465")
    assert marker == tmp_path / CELL_MARKER_RELPATH
    payload = json.loads(marker.read_text(encoding="utf-8"))
    assert payload == {"branch": "cell/issue-3465", "readOnlyToken": True}


def test_write_cell_marker_refuses_symlinks_without_overwriting_outside_target(tmp_path):
    if os.name == "nt":
        pytest.skip("POSIX symlink test")
    outside = tmp_path / "outside.txt"
    outside.write_text("KEEP ME\n", encoding="utf-8")

    # Symlinked .factory/cell.json must be refused without touching outside file
    wt1 = tmp_path / "wt1"
    (wt1 / ".factory").mkdir(parents=True)
    (wt1 / ".factory" / "cell.json").symlink_to(outside)
    with pytest.raises(ValueError, match="symlink"):
        write_cell_marker(wt1, "cell/issue-3465")
    assert outside.read_text(encoding="utf-8") == "KEEP ME\n"

    # Symlinked .factory directory must be refused too
    wt2 = tmp_path / "wt2"
    wt2.mkdir()
    outside_dir = tmp_path / "outside-dir"
    outside_dir.mkdir()
    (wt2 / ".factory").symlink_to(outside_dir)
    with pytest.raises(ValueError, match="symlink"):
        write_cell_marker(wt2, "cell/issue-3465")
    assert not (outside_dir / "cell.json").exists()


def test_write_cell_marker_does_not_truncate_hard_linked_file(tmp_path):
    outside = tmp_path / "hardlink-target.txt"
    outside.write_text("DO NOT OVERWRITE\n", encoding="utf-8")
    wt = tmp_path / "wt-hardlink"
    (wt / ".factory").mkdir(parents=True)
    marker = wt / ".factory" / "cell.json"
    os.link(outside, marker)

    write_cell_marker(wt, "cell/issue-3465")
    # Atomic replace must swap `cell.json` to a new inode, leaving the hard-linked file untouched.
    assert outside.read_text(encoding="utf-8") == "DO NOT OVERWRITE\n"
    assert json.loads(marker.read_text(encoding="utf-8")) == {
        "branch": "cell/issue-3465",
        "readOnlyToken": True,
    }


def test_build_cell_env_clears_inherited_inline_token_when_explicit_token_file_wins(tmp_path):
    token_file = tmp_path / "read-only.token"
    secret = "github_pat_file_token"
    token_file.write_text(f"{secret}\n", encoding="utf-8")
    if os.name != "nt":
        _set_private(token_file, shared=False)
    env = build_cell_env(
        "cell/issue-3465",
        base_env={READ_ONLY_TOKEN_ENV: "stale_inline_token"},
        token_file=token_file,
    )
    assert env["GH_TOKEN"] == secret
    assert READ_ONLY_TOKEN_ENV not in env
    assert env[READ_ONLY_TOKEN_FILE_ENV] == str(token_file)


def test_cell_attach_with_worktree_records_path_and_writes_cell_marker(tmp_path):
    from types import SimpleNamespace

    from botcore_factory.real_system import OsProcesses, SystemClock
    from botcore_factory.state import StateStore

    worktree = tmp_path / "wt"
    worktree.mkdir()

    store = StateStore(tmp_path / "state", OsProcesses(), SystemClock())
    with store.update("seed") as state:
        state["cells"].append(
            {
                "branch": "cell/issue-3465",
                "issues": [3465],
                "route": "opus",
                "thread": None,
                "threads": [],
                "state": "registered",
            }
        )

    issued = {"id": "tok_w1", "token": "bct_writer_secret"}
    github = SimpleNamespace(issue_writer=lambda branch: issued)
    factory = SimpleNamespace(store=store, world=SimpleNamespace(github=github))
    updated = cells.attach(factory, "cell/issue-3465", "thread-1", worktree=str(worktree))
    # The cell's own writer token, bound to its branch, lands beside the marker (#4365).
    assert updated["writer"] == "tok_w1" and "writerRefused" not in updated
    writer = worktree / ".factory" / "cell.token"
    assert writer.read_text(encoding="utf-8") == "bct_writer_secret\n"
    assert os.name == "nt" or writer.stat().st_mode & 0o777 == 0o600  # No mode bits on Windows.
    assert "bct_writer_secret" not in json.dumps(updated)
    assert updated["worktree"] == str(worktree.resolve())
    assert updated["state"] == "working"
    marker = worktree / CELL_MARKER_RELPATH
    assert marker.exists()
    assert json.loads(marker.read_text(encoding="utf-8")) == {
        "branch": "cell/issue-3465",
        "readOnlyToken": True,
    }


def test_build_cell_env_strips_heartbeat_credentials(tmp_path):
    """Astra Pass 1 B13 (#3467): build_cell_env clears inherited heartbeat bearer/file/host
    environment variables so cells never inherit /heartbeat credentials."""
    ro = tmp_path / "read-only.token"
    ro.write_text("ghp_readonly_test_token\n", encoding="utf-8")
    ro.chmod(0o600)
    env = build_cell_env(
        "fix/cell-branch",
        base_env={
            "PATH": "/usr/bin",
            "FACTORY_GATEWAY_HEARTBEAT_TOKEN": "hb-inline-secret",
            "FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE": "/tmp/heartbeat.token",
            "FACTORY_GATEWAY_HEARTBEAT_HOST": "build-mac",
        },
        token_file=ro,
    )
    assert "FACTORY_GATEWAY_HEARTBEAT_TOKEN" not in env
    assert "FACTORY_GATEWAY_HEARTBEAT_TOKEN_FILE" not in env
    assert "FACTORY_GATEWAY_HEARTBEAT_HOST" not in env


def test_base_install_imports_cells_and_runs_cell_env_without_gateway_extras(tmp_path):
    """Regression test for #3605: base installs lack the gateway/dev extras (httpx, pyjwt,
    starlette, uvicorn, mcp), so importing botcore_factory.cells and reading a private token
    via cell_env must not pull in botcore_factory.gateway.github_app or any extra-only dep."""
    token_file = tmp_path / "read-only.token"
    secret = "github_pat_base_install_test"
    token_file.write_text(f"{secret}\n", encoding="utf-8")
    if os.name != "nt":
        os.chmod(token_file, stat.S_IRUSR | stat.S_IWUSR)

    probe = """
import importlib
import sys
from pathlib import Path

BLOCKED = frozenset({"httpx", "jwt", "starlette", "uvicorn", "mcp", "cryptography"})

class _BlockExtras:
    def find_spec(self, fullname, path, target=None):
        if fullname.split(".", 1)[0] in BLOCKED:
            raise ModuleNotFoundError(f"No module named {fullname!r}", name=fullname)
        return None

sys.meta_path.insert(0, _BlockExtras())

try:
    importlib.import_module("httpx")
except ModuleNotFoundError:
    pass
else:
    raise AssertionError("extra blocker did not block httpx")

for mod_name in (
    "botcore_factory",
    "botcore_factory.cells",
    "botcore_factory.cell_env",
    "botcore_factory.cli",
    "botcore_factory.lane",
    "botcore_factory.real_world",
):
    importlib.import_module(mod_name)

from botcore_factory.cell_env import build_cell_env

env = build_cell_env("fix/issue-3605", base_env={}, token_file=Path(sys.argv[1]))
assert env["GH_TOKEN"] == sys.argv[2]
assert env["GITHUB_TOKEN"] == sys.argv[2]
"""
    proc = subprocess.run(
        [sys.executable, "-c", probe, str(token_file), secret],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"


def _home_with_cell_token(tmp_path: Path) -> tuple[Path, Path]:
    home = tmp_path / "home"
    token = home / ".config" / "factory-gateway" / "cell.token"
    token.parent.mkdir(parents=True)
    token.write_text("gw_cell_bearer_token\n", encoding="utf-8")
    return home, token


def test_bind_cell_gateway_env_moves_an_inherited_foreman_route_onto_cell(tmp_path):
    """#3921: a cell started under the lane host's T3 service inherits the foreman's route and
    token; factory-cell drops both and runs on /cell with the cell token."""
    home, cell_token = _home_with_cell_token(tmp_path)
    env = {
        "HOME": str(home),
        "FACTORY_GATEWAY_URL": "http://127.0.0.1:8787",
        "FACTORY_GATEWAY_ROUTE": "foreman",
        "FACTORY_GATEWAY_TOKEN": "foreman-inline",
        "FACTORY_GATEWAY_TOKEN_FILE": str(tmp_path / "foreman.token"),
    }
    bind_cell_gateway_env(env)
    assert env["FACTORY_GATEWAY_ROUTE"] == "cell"
    assert "FACTORY_GATEWAY_TOKEN" not in env
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(cell_token)
    assert env["FACTORY_GATEWAY_URL"] == "http://127.0.0.1:8787"


def test_bind_cell_gateway_env_points_at_a_missing_cell_token_instead_of_falling_back(tmp_path):
    """With no cell token, an inherited foreman token is still cleared: the gateway client then
    refuses for the missing file rather than sending the foreman's token to /cell."""
    home = tmp_path / "empty-home"
    home.mkdir()
    env = {
        "HOME": str(home),
        "FACTORY_GATEWAY_ROUTE": "foreman",
        "FACTORY_GATEWAY_TOKEN_FILE": str(tmp_path / "foreman.token"),
    }
    bind_cell_gateway_env(env)
    assert env["FACTORY_GATEWAY_ROUTE"] == "cell"
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(
        home / ".config" / "factory-gateway" / "cell.token"
    )


def test_bind_cell_gateway_env_moves_a_session_route_onto_cell_where_a_cell_token_exists(tmp_path):
    """On an agent runner (session route, cell token present) a cell's call goes to /cell."""
    home, cell_token = _home_with_cell_token(tmp_path)
    env = {
        "HOME": str(home),
        "FACTORY_GATEWAY_ROUTE": "session",
        "FACTORY_GATEWAY_TOKEN_FILE": str(tmp_path / "session.token"),
    }
    bind_cell_gateway_env(env)
    assert env["FACTORY_GATEWAY_ROUTE"] == "cell"
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(cell_token)


def test_bind_cell_gateway_env_keeps_session_for_session_hand_offs_and_cell_less_machines(
    tmp_path,
):
    """An interactive session's hand-off ("session": true) stays on /session, and so does any
    call on a machine with no cell token, where only interactive sessions run."""
    home, _ = _home_with_cell_token(tmp_path)
    session_token = str(tmp_path / "session.token")
    hand_off = {
        "HOME": str(home),
        "FACTORY_GATEWAY_ROUTE": "session",
        "FACTORY_GATEWAY_TOKEN_FILE": session_token,
    }
    bind_cell_gateway_env(hand_off, session_call=True)
    assert hand_off["FACTORY_GATEWAY_ROUTE"] == "session"
    assert hand_off["FACTORY_GATEWAY_TOKEN_FILE"] == session_token

    empty_home = tmp_path / "empty-home"
    empty_home.mkdir()
    no_cell_token = {
        "HOME": str(empty_home),
        "FACTORY_GATEWAY_ROUTE": "owner",
        "FACTORY_GATEWAY_TOKEN": "owner-inline",
    }
    bind_cell_gateway_env(no_cell_token)
    assert no_cell_token == {
        "HOME": str(empty_home),
        "FACTORY_GATEWAY_ROUTE": "owner",
        "FACTORY_GATEWAY_TOKEN": "owner-inline",
    }


def test_bind_cell_gateway_env_keeps_a_usable_cell_credential(tmp_path):
    """An environment build_cell_env put on /cell keeps its own token file."""
    home, _ = _home_with_cell_token(tmp_path)
    launcher_token = tmp_path / "launcher-cell.token"
    launcher_token.write_text("gw_cell_launcher_token\n", encoding="utf-8")
    env = {
        "HOME": str(home),
        "FACTORY_GATEWAY_ROUTE": "/cell",
        "FACTORY_GATEWAY_TOKEN_FILE": str(launcher_token),
    }
    bind_cell_gateway_env(env)
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(launcher_token)


def test_bind_cell_gateway_env_rebinds_a_cell_route_without_a_usable_token(tmp_path):
    """The old brief's prefix (an empty inline token) or a stale token file on /cell falls back
    to the cell token, never to nothing."""
    home, cell_token = _home_with_cell_token(tmp_path)
    env = {
        "HOME": str(home),
        "FACTORY_GATEWAY_ROUTE": "cell",
        "FACTORY_GATEWAY_TOKEN": "",
        "FACTORY_GATEWAY_TOKEN_FILE": str(tmp_path / "gone.token"),
    }
    bind_cell_gateway_env(env)
    assert env["FACTORY_GATEWAY_ROUTE"] == "cell"
    assert "FACTORY_GATEWAY_TOKEN" not in env
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(cell_token)


def test_bind_cell_gateway_env_explicit_cell_token_file_wins(tmp_path):
    """FACTORY_GATEWAY_CELL_TOKEN_FILE names the cell token even over a usable cell credential."""
    home, _ = _home_with_cell_token(tmp_path)
    launcher_token = tmp_path / "launcher-cell.token"
    launcher_token.write_text("gw_cell_launcher_token\n", encoding="utf-8")
    explicit = tmp_path / "explicit-cell.token"
    explicit.write_text("gw_cell_explicit_token\n", encoding="utf-8")
    env = {
        "HOME": str(home),
        "FACTORY_GATEWAY_ROUTE": "cell",
        "FACTORY_GATEWAY_TOKEN_FILE": str(launcher_token),
        CELL_GATEWAY_TOKEN_FILE_ENV: str(explicit),
    }
    bind_cell_gateway_env(env)
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(explicit)


def test_factory_cell_reaches_the_gateway_on_cell_under_an_inherited_foreman_route(
    tmp_path, monkeypatch
):
    """#3921's done-when: factory-cell in a shell carrying the foreman's route resolves the
    gateway client on /cell with the cell token, while a session hand-off keeps /session."""
    import botcore_factory.cli as cli
    import botcore_factory.real_gateway as rg
    from botcore_factory.real_gateway import GatewayBridge
    from botcore_factory.world import GatewayUnavailable

    home, cell_token = _home_with_cell_token(tmp_path)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv(CELL_GATEWAY_TOKEN_FILE_ENV, raising=False)
    monkeypatch.delenv("FACTORY_CELL", raising=False)
    monkeypatch.delenv("FACTORY_CELL_BRANCH", raising=False)

    seen: list[tuple[str | None, str | None, str | None]] = []

    def fake_resolve(name, env_prefix, code, doc, *, url, route, token):
        env = os.environ
        seen.append(
            (route, env.get("FACTORY_GATEWAY_TOKEN"), env.get("FACTORY_GATEWAY_TOKEN_FILE"))
        )
        return {"success": False, "error": {"code": code, "message": "not configured"}}

    def fake_cli(host):
        def run(*, args, prog_name):
            assert prog_name == "factory-cell"
            with pytest.raises(GatewayUnavailable):
                GatewayBridge(default_route="cell").call("lane-status")

        return run

    monkeypatch.setattr(rg, "resolve_remote_client", fake_resolve)
    monkeypatch.setattr(cli, "build_factory_host", lambda name, context: object())
    # test_cell_credentials.py covers the GitHub token; here it would stay in os.environ.
    monkeypatch.setattr(cli, "bind_cell_github_env", lambda **_: None)
    monkeypatch.setattr(cli, "create_host_cli", fake_cli)

    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "foreman")
    monkeypatch.setenv("FACTORY_GATEWAY_TOKEN", "foreman-inline")
    monkeypatch.setenv("FACTORY_GATEWAY_TOKEN_FILE", str(tmp_path / "foreman.token"))
    monkeypatch.setattr(sys, "argv", ["factory-cell", "call", "lane-enqueue", "{}"])
    cli.cell_cli()
    assert seen == [("cell", None, str(cell_token))]

    session_token = str(tmp_path / "session.token")
    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "session")
    monkeypatch.setenv("FACTORY_GATEWAY_TOKEN_FILE", session_token)
    monkeypatch.setattr(sys, "argv", ["factory-cell", "call", "lane-handoff", '{"session": true}'])
    cli.cell_cli()
    assert seen[1] == ("session", None, session_token)


def test_session_call_reads_the_prepared_arguments():
    from botcore_factory.cli import session_call

    assert session_call(["call", "lane-handoff", '{"session": true}'])
    assert not session_call(["call", "lane-handoff", '{"session": "yes"}'])
    assert not session_call(["call", "lane-enqueue", "{}"])
    assert not session_call(["call", "lane-enqueue", "not json"])
    assert not session_call(["catalog"])
    assert not session_call(["call", "issue-check", '{"session": true}'])
    assert session_call(["call", "lane_enqueue", '{"session": true}'])


@pytest.mark.parametrize("route", ["session", "owner"])
def test_bind_cell_gateway_env_does_not_keep_session_when_the_cell_token_is_unusable(
    tmp_path, route
):
    """A cell token file that exists but cannot be read (empty here) means a cell machine: the
    call binds /cell and the gateway client refuses, rather than sending the session's token."""
    home, cell_token = _home_with_cell_token(tmp_path)
    cell_token.write_text("", encoding="utf-8")
    env = {
        "HOME": str(home),
        "FACTORY_GATEWAY_ROUTE": route,
        "FACTORY_GATEWAY_TOKEN_FILE": str(tmp_path / "session.token"),
    }
    bind_cell_gateway_env(env)
    assert env["FACTORY_GATEWAY_ROUTE"] == "cell"
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(cell_token)


@pytest.mark.parametrize(
    "marker",
    [
        {"FACTORY_CELL": "1"},
        {"FACTORY_CELL_BRANCH": "fix/issue-3921"},
        {CELL_GATEWAY_TOKEN_FILE_ENV: "missing-cell.token"},
    ],
)
def test_bind_cell_gateway_env_binds_cell_for_a_marked_cell_even_on_session(tmp_path, marker):
    """A process marked as a cell, or given an explicit cell token file, never keeps a session
    route: not for a session hand-off, and not when its cell token is missing."""
    home = tmp_path / "empty-home"
    home.mkdir()
    for session_call in (False, True):
        env = {
            "HOME": str(home),
            "FACTORY_GATEWAY_ROUTE": "session",
            "FACTORY_GATEWAY_TOKEN": "session-inline",
            **marker,
        }
        bind_cell_gateway_env(env, session_call=session_call)
        assert env["FACTORY_GATEWAY_ROUTE"] == "cell"
        assert "FACTORY_GATEWAY_TOKEN" not in env
        expected = marker.get(CELL_GATEWAY_TOKEN_FILE_ENV) or str(
            home / ".config" / "factory-gateway" / "cell.token"
        )
        assert env["FACTORY_GATEWAY_TOKEN_FILE"] == expected


def test_factory_cell_binds_cell_in_a_marked_worktree_under_owner(tmp_path, monkeypatch):
    """A T3 Code cell worktree carries .factory/cell.json but no FACTORY_CELL; on a machine
    whose service inherits the owner's route and has no cell token it still binds /cell."""
    import botcore_factory.cli as cli
    from botcore_factory.cell_env import write_cell_marker

    home = tmp_path / "empty-home"
    home.mkdir()
    worktree = tmp_path / "wt"
    worktree.mkdir()
    write_cell_marker(worktree, "fix/issue-3921")
    for key in ("FACTORY_CELL", "FACTORY_CELL_BRANCH", CELL_GATEWAY_TOKEN_FILE_ENV):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("BOTCORE_FACTORY_TARGET", str(worktree))
    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "owner")
    monkeypatch.setenv("FACTORY_GATEWAY_TOKEN", "owner-inline")
    monkeypatch.setattr(cli, "build_factory_host", lambda name, context: object())
    # test_cell_credentials.py covers the GitHub token; here it would stay in os.environ.
    monkeypatch.setattr(cli, "bind_cell_github_env", lambda **_: None)
    monkeypatch.setattr(cli, "create_host_cli", lambda host: lambda *, args, prog_name: None)
    monkeypatch.setattr(sys, "argv", ["factory-cell", "call", "lane-handoff", '{"session": true}'])
    cli.cell_cli()
    assert os.environ["FACTORY_GATEWAY_ROUTE"] == "cell"
    assert "FACTORY_GATEWAY_TOKEN" not in os.environ


def test_bind_cell_gateway_env_keeps_an_inline_session_token_for_a_hand_off(tmp_path):
    home, _ = _home_with_cell_token(tmp_path)
    env = {"HOME": str(home), "FACTORY_GATEWAY_ROUTE": "session", "FACTORY_GATEWAY_TOKEN": "s"}
    bind_cell_gateway_env(env, session_call=True)
    assert env == {
        "HOME": str(home),
        "FACTORY_GATEWAY_ROUTE": "session",
        "FACTORY_GATEWAY_TOKEN": "s",
    }


@pytest.mark.parametrize("route", ["lane", "heartbeat", ""])
def test_bind_cell_gateway_env_moves_other_inherited_routes_onto_cell(tmp_path, route):
    home, cell_token = _home_with_cell_token(tmp_path)
    env = {"HOME": str(home), "FACTORY_GATEWAY_ROUTE": route, "FACTORY_GATEWAY_TOKEN": "x"}
    bind_cell_gateway_env(env)
    assert env["FACTORY_GATEWAY_ROUTE"] == "cell"
    assert "FACTORY_GATEWAY_TOKEN" not in env
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == str(cell_token)


def test_bind_cell_gateway_env_survives_an_unresolvable_home(tmp_path, monkeypatch):
    """When the home directory cannot be found the path is left unexpanded for the gateway
    client to report, instead of the CLI crashing before it can answer."""
    import botcore_factory.cell_env as cell_env

    def no_home(env=None):
        raise RuntimeError("Could not determine home directory.")

    monkeypatch.setattr(cell_env, "default_cell_gateway_token_path", no_home)
    env = {"FACTORY_GATEWAY_ROUTE": "foreman"}
    bind_cell_gateway_env(env)
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == "~/.config/factory-gateway/cell.token"
    env = {"FACTORY_GATEWAY_ROUTE": "foreman", CELL_GATEWAY_TOKEN_FILE_ENV: "~nobody-x/cell.token"}
    bind_cell_gateway_env(env)
    assert env["FACTORY_GATEWAY_TOKEN_FILE"] == "~nobody-x/cell.token"


def test_factory_cell_leaves_the_environment_alone_outside_call(tmp_path, monkeypatch):
    import botcore_factory.cli as cli

    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "foreman")
    monkeypatch.setattr(cli, "build_factory_host", lambda name, context: object())
    # test_cell_credentials.py covers the GitHub token; here it would stay in os.environ.
    monkeypatch.setattr(cli, "bind_cell_github_env", lambda **_: None)
    monkeypatch.setattr(cli, "create_host_cli", lambda host: lambda *, args, prog_name: None)
    monkeypatch.setattr(sys, "argv", ["factory-cell", "catalog"])
    cli.cell_cli()
    assert os.environ["FACTORY_GATEWAY_ROUTE"] == "foreman"


def test_factory_cell_session_call_resolves_default_session_token_and_preserves_cell_binding(
    tmp_path, monkeypatch
):
    """#5237: an interactive session hand-off with FACTORY_GATEWAY_ROUTE=session and unset token
    vars resolves ~/.config/factory-gateway/session.token through GatewayBridge, while owner
    refuses on-disk defaults and marked cells still bind /cell and refuse WRITER_MISSING."""
    from botcore.host_client import HostClient

    from botcore_factory.real_gateway import GatewayBridge
    from botcore_factory.world import GatewayError, GatewayUnavailable

    home, cell_token = _home_with_cell_token(tmp_path)
    cfg_dir = home / ".config" / "factory-gateway"
    (cfg_dir / "session.token").write_text("bct_default_session_tok\n", encoding="utf-8")
    (cfg_dir / "owner.token").write_text("bct_owner_must_not_load\n", encoding="utf-8")

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("FACTORY_GATEWAY_URL", "http://127.0.0.1:8787")
    for var in (
        "FACTORY_GATEWAY_TOKEN",
        "FACTORY_GATEWAY_TOKEN_FILE",
        "FACTORY_CELL",
        "FACTORY_CELL_BRANCH",
        "FACTORY_CELL_WRITER_FILE",
        CELL_GATEWAY_TOKEN_FILE_ENV,
    ):
        monkeypatch.delenv(var, raising=False)

    # Interactive session call on /session resolves ~/.config/factory-gateway/session.token.
    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "session")
    bind_cell_gateway_env(session_call=True)
    assert os.environ["FACTORY_GATEWAY_ROUTE"] == "session"
    assert "FACTORY_GATEWAY_TOKEN_FILE" not in os.environ
    client = GatewayBridge(default_route="cell")._resolve()
    assert isinstance(client, HostClient)
    assert client.route == "session"
    assert client.token == "bct_default_session_tok"

    # Interactive session call on /owner refuses on-disk owner.token.
    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "owner")
    bind_cell_gateway_env(session_call=True)
    with pytest.raises(GatewayUnavailable):
        GatewayBridge(default_route="cell")._resolve()

    # A marked cell still binds /cell, prefers its writer token over host cell.token, and
    # refuses WRITER_MISSING when neither exists.
    wt = tmp_path / "wt"
    (wt / ".factory").mkdir(parents=True)
    writer_token = wt / ".factory" / "cell.token"
    writer_token.write_text("bct_cell_writer_tok\n", encoding="utf-8")
    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "session")
    bind_cell_gateway_env(session_call=True, cell=True, worktree=wt)
    assert os.environ["FACTORY_GATEWAY_ROUTE"] == "cell"
    assert os.environ["FACTORY_GATEWAY_TOKEN_FILE"] == str(writer_token)
    writer_client = GatewayBridge(default_route="cell")._resolve()
    assert isinstance(writer_client, HostClient)
    assert writer_client.route == "cell"
    assert writer_client.token == "bct_cell_writer_tok"

    writer_token.unlink()
    monkeypatch.delenv("FACTORY_GATEWAY_TOKEN_FILE", raising=False)
    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "session")
    bind_cell_gateway_env(session_call=True, cell=True, worktree=wt)
    assert os.environ["FACTORY_GATEWAY_ROUTE"] == "cell"
    assert os.environ["FACTORY_GATEWAY_TOKEN_FILE"] == str(cell_token)
    cell_client = GatewayBridge(default_route="cell")._resolve()
    assert isinstance(cell_client, HostClient)
    assert cell_client.route == "cell"
    assert cell_client.token == "gw_cell_bearer_token"

    cell_token.unlink()
    monkeypatch.delenv("FACTORY_GATEWAY_TOKEN_FILE", raising=False)
    monkeypatch.setenv("FACTORY_GATEWAY_ROUTE", "session")
    bind_cell_gateway_env(session_call=True, cell=True, worktree=wt)
    with pytest.raises(GatewayError) as missing_writer:
        GatewayBridge(default_route="cell")._resolve()
    assert missing_writer.value.code == "WRITER_MISSING"
