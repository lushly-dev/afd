"""A cell's ``gh`` and ``git`` run on the read-only token or not at all (lushly-dev/afd#4007).

Each test runs the real ``factory-cell`` (or ``factory``) in a process of its own, with a stub
``gh`` that stands in for GitHub: it records the digest of the token it was given, or ``sign-in``
when it was given none, which is when the real ``gh`` uses the account's stored sign-in.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from botcore_factory.cell_env import bind_cell_github_env, build_cell_env, write_cell_marker

pytestmark = pytest.mark.skipif(os.name == "nt", reason="the stub gh is a POSIX shell script")

OWNER = "owner-token-for-tests"
READ_ONLY = "read-only-token-for-tests"
STUB_GH = f"""#!{sys.executable}
import hashlib, os, sys
token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
used = hashlib.sha256(token.encode()).hexdigest() if token else "sign-in"
enterprise = ("GH_HOST", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN")
others = [k for k in enterprise if k in os.environ]
with open(os.environ["STUB_GH_LOG"], "a") as log:
    log.write(" ".join([used, *others]) + "\\n")
print("HTTP 403: Resource not accessible by personal access token", file=sys.stderr)
sys.exit(1)
"""


def digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class CellHost:
    """A machine whose service environment holds the owner's credentials, and one worktree."""

    def __init__(self, root: Path) -> None:
        self.log = root / "gh.log"
        self.home = root / "home"
        self.worktree = root / "wt"
        self.worktree.mkdir()
        self.tokens = self.home / ".config" / "factory-gateway"
        self.tokens.mkdir(parents=True)
        self.write("cell.token", "gateway-cell-token")
        self.write("read-only.token", READ_ONLY)
        (self.worktree / "botcore.toml").write_text(
            '[plugins.factory]\nbase_branch = "main"\n', encoding="utf-8"
        )
        stub = root / "bin" / "gh"
        stub.parent.mkdir()
        stub.write_text(STUB_GH, encoding="utf-8")
        stub.chmod(0o755)
        kept = ("TMPDIR", "LANG", "SYSTEMROOT", "VIRTUAL_ENV")
        self.env = {
            **{k: os.environ[k] for k in kept if k in os.environ},
            "PATH": os.pathsep.join([str(stub.parent), os.environ["PATH"]]),
            "HOME": str(self.home),
            "XDG_DATA_HOME": str(root / "data"),
            "BOTCORE_FACTORY_TARGET": str(self.worktree),
            "STUB_GH_LOG": str(self.log),
            "FACTORY_GATEWAY_URL": "http://127.0.0.1:9",
            "FACTORY_GATEWAY_ROUTE": "foreman",
        }

    def write(self, name: str, token: str, mode: int = 0o600) -> None:
        path = self.tokens / name
        path.write_text(f"{token}\n", encoding="utf-8")
        path.chmod(mode)

    def call(self, entry: str, *args: str, **env: str) -> subprocess.CompletedProcess[str]:
        return self.run(entry, "call", *args, **env)

    def run(self, entry: str, *args: str, **env: str) -> subprocess.CompletedProcess[str]:
        code = f"from botcore_factory.cli import {entry}; {entry}()"
        return subprocess.run(  # noqa: S603 - this interpreter, fixed arguments
            [sys.executable, "-c", code, *args],
            cwd=self.worktree,
            env={**self.env, **env},
            capture_output=True,
            text=True,
            check=False,
        )

    def used(self) -> set[str]:
        return set(self.log.read_text().splitlines()) if self.log.exists() else set()


@pytest.fixture
def machine(tmp_path: Path) -> CellHost:
    return CellHost(tmp_path)


@pytest.mark.parametrize(
    "inherited",
    [
        {},
        {"GH_TOKEN": OWNER},
        {"GITHUB_TOKEN": OWNER},
        {"GH_TOKEN": OWNER, "GH_ENTERPRISE_TOKEN": OWNER, "GH_HOST": "ghe.example"},
    ],
    ids=["gh-sign-in", "GH_TOKEN", "GITHUB_TOKEN", "enterprise"],
)
@pytest.mark.parametrize("marked", [False, True], ids=["first-session", "marked"])
def test_factory_cell_reaches_github_only_with_the_read_only_token(machine, inherited, marked):
    if marked:
        write_cell_marker(machine.worktree, "fix/issue-1")
    done = machine.call("cell_cli", "lane-handoff-status", **inherited)
    assert machine.used() == {digest(READ_ONLY)}, done.stdout + done.stderr


@pytest.mark.parametrize("problem", ["missing", "empty", "shared"])
def test_factory_cell_refuses_before_github_without_a_usable_read_only_token(machine, problem):
    if problem == "missing":
        (machine.tokens / "read-only.token").unlink()
    elif problem == "empty":
        machine.write("read-only.token", "")
    else:
        machine.write("read-only.token", READ_ONLY, mode=0o644)
    done = machine.call("cell_cli", "lane-handoff-status", GH_TOKEN=OWNER)
    assert machine.used() == set()
    assert done.returncode == 1
    error = json.loads(done.stdout)["error"]
    assert error["code"] == "READ_ONLY_TOKEN_UNAVAILABLE"
    assert "read-only.token" in error["message"]
    assert OWNER not in done.stdout + done.stderr
    assert READ_ONLY not in done.stdout + done.stderr


def test_a_call_behind_an_options_end_is_bound_too(machine):
    done = machine.run("cell_cli", "--", "call", "lane-handoff-status", GH_TOKEN=OWNER)
    assert machine.used() == {digest(READ_ONLY)}, done.stdout + done.stderr


@pytest.mark.parametrize("host", ["machine github.com", "machine GitHub.com", "default"])
def test_factory_cell_refuses_where_a_netrc_signs_git_in_to_github(machine, host):
    netrc = machine.home / ".netrc"
    netrc.write_text(f"{host}\n  login owner password {OWNER}\n", encoding="utf-8")
    done = machine.call("cell_cli", "lane-handoff-status")
    assert machine.used() == set()
    error = json.loads(done.stdout)["error"]
    assert error["code"] == "READ_ONLY_TOKEN_UNAVAILABLE" and str(netrc) in error["message"]
    assert OWNER not in done.stdout + done.stderr
    netrc.write_text("machine git.example login owner password x\n", encoding="utf-8")
    machine.call("cell_cli", "lane-handoff-status")
    assert machine.used() == {digest(READ_ONLY)}


def test_a_header_the_checkout_sets_for_one_repository_is_reset(machine):
    """actions/checkout leaves one like this, and git sends it whatever the helper answers."""
    key = "http.https://github.com/o/r.extraheader"

    def git(*args: str, env: dict[str, str]) -> str:
        return subprocess.run(  # noqa: S603 - fixed argument list
            ["git", *args],  # noqa: S607
            env=env,
            cwd=machine.worktree,
            capture_output=True,
            text=True,
            check=True,
        ).stdout

    git("init", "-q", env=machine.env)
    git("config", key, f"AUTHORIZATION: {OWNER}", env=machine.env)
    env = dict(machine.env)
    bind_cell_github_env(env, cwd=machine.worktree)
    # An empty last value empties the list of headers git sends.
    assert git("config", "--get-all", key, env=env) == f"AUTHORIZATION: {OWNER}\n\n"


def test_an_interactive_hand_off_keeps_the_sessions_own_sign_in(machine):
    session = {"FACTORY_GATEWAY_ROUTE": "session", "GH_TOKEN": OWNER}
    arguments = json.dumps({"worktree": str(machine.worktree), "session": True})
    machine.call("cell_cli", "lane-handoff", arguments, **session)
    assert machine.used() == {digest(OWNER)}


def test_a_marked_worktree_cannot_claim_to_be_an_interactive_session(machine):
    write_cell_marker(machine.worktree, "fix/issue-1")
    session = {"FACTORY_GATEWAY_ROUTE": "session", "GH_TOKEN": OWNER}
    arguments = json.dumps({"worktree": str(machine.worktree), "session": True})
    machine.call("cell_cli", "lane-handoff", arguments, **session)
    assert machine.used() == {digest(READ_ONLY)}


def test_factory_run_inside_a_cell_uses_the_read_only_token(machine):
    machine.call("factory_cli", "lane-handoff-status", GH_TOKEN=OWNER)
    assert machine.used() == {digest(OWNER)}  # The foreman's, outside a cell.
    machine.log.unlink()
    write_cell_marker(machine.worktree, "fix/issue-1")
    machine.call("factory_cli", "lane-handoff-status", GH_TOKEN=OWNER)
    assert machine.used() == {digest(READ_ONLY)}


def test_a_cells_git_never_asks_the_owners_credential_helper_or_ssh_key(machine):
    """git signs in to github.com with the read-only token, and to no other host."""
    owner_config = machine.home / ".gitconfig"
    owner_config.write_text(
        f'[credential]\n\thelper = "!f() {{ echo username=owner; echo password={OWNER}; }}; f"\n',
        encoding="utf-8",
    )
    env = build_cell_env("fix/issue-1", base_env={**machine.env, "GH_TOKEN": OWNER})

    def git(*args: str, stdin: str = "", given: dict[str, str] = env) -> str:
        return subprocess.run(  # noqa: S603 - fixed argument list
            ["git", *args],  # noqa: S607
            env=given,
            cwd=machine.home,
            input=stdin,
            capture_output=True,
            text=True,
            check=False,
        ).stdout

    asked = "protocol=https\nhost={}\n\n"
    # The owner's helper is live on this machine, so the checks below can fail.
    assert OWNER in git("credential", "fill", stdin=asked.format("github.com"), given=machine.env)
    assert f"password={READ_ONLY}" in git("credential", "fill", stdin=asked.format("github.com"))
    assert "password=" not in git("credential", "fill", stdin=asked.format("git.example"))
    for url in ("git@github.com:o/r.git", "ssh://git@github.com/o/r.git"):
        assert git("ls-remote", "--get-url", url).strip() == "https://github.com/o/r.git"
    assert env["GIT_SSH_COMMAND"] == "false"
