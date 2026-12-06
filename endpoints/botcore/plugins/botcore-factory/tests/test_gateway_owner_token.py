"""`factory-gateway-admin token owner`: the owner's token is never issued by an install or an
import, and the owner's own run hands it over on the terminal, once, kept nowhere on the host
(#4169, #4175)."""

from __future__ import annotations

import os
import select
import sys
from pathlib import Path

import pytest
from click.testing import CliRunner

pytest.importorskip("starlette")

from botcore.host_tokens import TokenStore  # noqa: E402

from botcore_factory.gateway.cli import admin_cli  # noqa: E402

posix_only = pytest.mark.skipif(sys.platform == "win32", reason="pseudo-terminals are POSIX")
CLEAR = "\033[2J\033[3J\033[H"


def _owner(data: Path, *flags: str, terminal: str = "/nonexistent/terminal") -> tuple[int, str]:
    done = CliRunner().invoke(
        admin_cli,
        ["token", "owner", "--data", str(data), "--label", "owner here", "--terminal", terminal]
        + list(flags),
    )
    return done.exit_code, done.output


def _drain(fd: int) -> str:
    out = b""
    while select.select([fd], [], [], 0.2)[0]:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
    return out.decode("utf-8")


def _on_a_terminal(data: Path, typed: bytes, *flags: str) -> tuple[int, str, str]:
    """Runs `token owner` on a pseudo-terminal where ``typed`` is waiting; returns its exit code,
    its output and what the terminal showed."""
    import pty

    leader, follower = pty.openpty()
    try:
        os.write(leader, typed)
        code, output = _owner(data, *flags, terminal=os.ttyname(follower))
        shown = _drain(leader)
    finally:
        os.close(leader)
        os.close(follower)
    return code, output, shown


def _files(directory: Path) -> list[str]:
    return sorted(str(p.relative_to(directory)) for p in directory.rglob("*"))


def _active_owners(data: Path) -> list[str]:
    return [
        r.id for r in TokenStore(data / "tokens.json").list() if r.route == "owner" and r.active
    ]


def test_without_a_flag_nothing_is_issued_and_the_store_is_made(tmp_path):
    data = tmp_path / "data"
    code, output = _owner(data)
    assert code == 0, output
    assert output.startswith("none: this gateway has no active owner token, and none is issued")
    assert "--issue" in output
    # A fresh install's store exists, empty, so its data imports elsewhere.
    assert (data / "tokens.json").is_file() and TokenStore(data / "tokens.json").list() == []


@posix_only
def test_without_a_flag_nothing_is_issued_even_on_a_terminal(tmp_path):
    # An install or import an agent runs in a pseudo-terminal of its own: whatever reaches that
    # terminal reaches the agent's transcript, so nothing is shown there and none is issued.
    data = tmp_path / "data"
    code, output, shown = _on_a_terminal(data, b"\n")
    assert code == 0, output
    assert output.startswith("none:")
    assert "bct_" not in shown + output
    assert TokenStore(data / "tokens.json").list() == []


def test_without_a_flag_active_owner_tokens_are_reported(tmp_path):
    data = tmp_path / "data"
    record, _ = TokenStore(data / "tokens.json").issue("owner", "human", "owner")
    code, output = _owner(data)
    assert code == 0, output
    assert output == f"kept: 1 active owner token(s), none issued ({record.id})\n"
    assert _active_owners(data) == [record.id]


def test_a_revoked_owner_token_counts_as_none(tmp_path):
    data = tmp_path / "data"
    store = TokenStore(data / "tokens.json")
    record, _ = store.issue("owner", "human", "owner")
    store.revoke(record.id)
    code, output = _owner(data)
    assert code == 0 and output.startswith("none:"), output


@posix_only
def test_issue_shows_the_token_on_the_terminal_and_writes_it_nowhere(tmp_path):
    data = tmp_path / "data"
    TokenStore(data / "tokens.json").issue("lane", "service", "lane@host")
    before = _files(tmp_path)
    code, output, shown = _on_a_terminal(data, b"\n", "--issue")
    assert code == 0, output
    store = TokenStore(data / "tokens.json")
    (owner,) = [r for r in store.list() if r.route == "owner"]
    assert output == f"issued {owner.id}: shown on the terminal and cleared, never written\n"
    secret = shown.split("host:", 1)[1].split()[0]
    assert store.verify(secret) == owner and owner.label == "owner here"
    assert secret not in output
    # Cleared once Enter is pressed, scrollback included.
    assert shown.rstrip().endswith(CLEAR)
    # Only the store changed: no file appeared.
    assert _files(tmp_path) == before


@posix_only
def test_a_token_not_acknowledged_with_enter_is_revoked_and_cleared(tmp_path):
    data = tmp_path / "data"
    TokenStore(data / "tokens.json").ensure()
    # Ctrl-D at the start of a line: end of input, not Enter.
    code, output, shown = _on_a_terminal(data, b"\x04", "--issue")
    assert code == 1
    assert "Not acknowledged with Enter" in output
    assert shown.rstrip().endswith(CLEAR)
    owners = [r for r in TokenStore(data / "tokens.json").list() if r.route == "owner"]
    assert len(owners) == 1 and not owners[0].active


@posix_only
def test_a_token_the_terminal_failed_to_show_is_revoked(tmp_path, monkeypatch):
    from botcore_factory.gateway import cli

    def broken(fd: int, text: str) -> None:
        raise OSError("the terminal went away")

    monkeypatch.setattr(cli, "_write_all", broken)
    data = tmp_path / "data"
    code, output, shown = _on_a_terminal(data, b"\n", "--issue")
    assert code == 1 and "Not acknowledged with Enter" in output, output
    assert "bct_" not in output + shown
    owners = [r for r in TokenStore(data / "tokens.json").list() if r.route == "owner"]
    assert len(owners) == 1 and not owners[0].active


@posix_only
def test_a_token_whose_handover_failed_unexpectedly_is_revoked(tmp_path, monkeypatch):
    from botcore_factory.gateway import cli

    def broken(fd: int, secret: str, noted: object) -> bool:
        raise RuntimeError("an error nobody expected")

    monkeypatch.setattr(cli, "_hand_over", broken)
    data = tmp_path / "data"
    code, output, shown = _on_a_terminal(data, b"\n", "--issue")
    assert code == 1, output
    assert "bct_" not in output + shown
    owners = [r for r in TokenStore(data / "tokens.json").list() if r.route == "owner"]
    assert len(owners) == 1 and not owners[0].active


SIGNALS = [
    ("SIGINT",),
    ("SIGQUIT",),
    ("SIGHUP",),
    ("SIGTERM",),
    # Two close together: the second lands while the first is being handled.
    ("SIGINT", "SIGINT"),
    ("SIGHUP", "SIGTERM"),
]


@posix_only
@pytest.mark.parametrize("names", SIGNALS, ids=["+".join(names) for names in SIGNALS])
def test_a_signal_while_the_token_is_shown_revokes_it_and_clears_the_screen(tmp_path, names):
    import pty
    import signal
    import subprocess
    import time

    data = tmp_path / "data"
    leader, follower = pty.openpty()
    try:
        run = subprocess.Popen(  # noqa: S603
            [
                sys.executable,
                "-c",
                "from botcore_factory.gateway.cli import admin_cli; admin_cli()",
                *("token", "owner", "--data", str(data), "--issue"),
                *("--terminal", os.ttyname(follower)),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        shown = ""
        deadline = time.monotonic() + 60
        while "press Enter" not in shown and time.monotonic() < deadline:
            shown += _drain(leader)
        assert "press Enter" in shown, shown
        for name in names:
            os.kill(run.pid, getattr(signal, name))
        out, err = run.communicate(timeout=60)
        shown += _drain(leader)
    finally:
        os.close(leader)
        os.close(follower)
    assert run.returncode == 1, err
    assert b"Not acknowledged with Enter" in err
    assert b"bct_" not in out + err
    assert shown.rstrip().endswith(CLEAR)
    owners = [r for r in TokenStore(data / "tokens.json").list() if r.route == "owner"]
    assert len(owners) == 1 and not owners[0].active


def test_issue_without_a_terminal_issues_none(tmp_path):
    data = tmp_path / "data"
    code, output = _owner(data, "--issue", terminal=str(tmp_path / "no-terminal"))
    assert code == 1
    assert "No terminal to show the token on" in output
    assert TokenStore(data / "tokens.json").list() == []


def test_issue_refuses_a_file_that_is_not_a_terminal(tmp_path):
    data = tmp_path / "data"
    plain = tmp_path / "plain"
    plain.write_text("", encoding="utf-8")
    code, output = _owner(data, "--issue", terminal=str(plain))
    assert code == 1 and "is not a terminal" in output, output
    assert plain.read_text(encoding="utf-8") == ""
    assert TokenStore(data / "tokens.json").list() == []


def test_issue_refuses_while_an_owner_token_is_active(tmp_path):
    data = tmp_path / "data"
    record, _ = TokenStore(data / "tokens.json").issue("owner", "human", "owner")
    code, output = _owner(data, "--issue")
    assert code == 1
    assert f"already has 1 active owner token(s) ({record.id}); --rotate replaces them" in output
    assert _active_owners(data) == [record.id]


@posix_only
def test_rotate_revokes_the_old_tokens_only_once_the_new_one_is_acknowledged(tmp_path):
    data = tmp_path / "data"
    store = TokenStore(data / "tokens.json")
    old = sorted(store.issue("owner", "human", "owner")[0].id for _ in range(2))

    code, output, _ = _on_a_terminal(data, b"\x04", "--rotate")
    assert code == 1, output
    assert sorted(_active_owners(data)) == old  # not acknowledged: nothing changed

    code, output, shown = _on_a_terminal(data, b"\n", "--rotate")
    assert code == 0, output
    (new,) = _active_owners(data)
    assert new not in old
    assert sorted(output.rstrip().rsplit("revoked ", 1)[1].split(", ")) == old
    assert shown.rstrip().endswith(CLEAR)
