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
    CELL_MARKER_RELPATH,
    READ_ONLY_TOKEN_ENV,
    READ_ONLY_TOKEN_FILE_ENV,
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

    factory = SimpleNamespace(store=store)
    updated = cells.attach(factory, "cell/issue-3465", "thread-1", worktree=str(worktree))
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
