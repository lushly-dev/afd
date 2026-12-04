"""`github.call` against a stand-in `gh`: the one place the collection runs `gh api`.

gh 2.104 and later refuse to print a response that holds terminal escape sequences, such as
a job's coloured log, unless `--allow-escape-sequences` is passed; earlier versions do not
know the flag. `call` asks again with it only when gh asks for it, then keeps passing it.
"""

from __future__ import annotations

import subprocess

import pytest

from botcore.commands.gate_outcome import github

REFUSAL = (
    b"the response contains terminal escape sequences; "
    b"pass --allow-escape-sequences to output it anyway\n"
)
LOG = b"\x1b[36;1m##[group]Run pnpm test\x1b[0m\nok\n"


class FakeGh:
    """Answers like gh 2.104: a log is refused unless the flag is passed. With `knows_flag`
    False, like an earlier gh: the flag is an unknown one and the log prints as it is."""

    def __init__(self, *, knows_flag: bool = True) -> None:
        self.knows_flag = knows_flag
        self.calls: list[list[str]] = []

    def __call__(self, args: list[str], **_: object) -> subprocess.CompletedProcess:
        self.calls.append(list(args))
        flagged = "--allow-escape-sequences" in args
        if not self.knows_flag:
            if flagged:
                return subprocess.CompletedProcess(args, 1, b"", b"unknown flag\n")
            return subprocess.CompletedProcess(args, 0, LOG, b"")
        if args[-1].endswith("/logs") and not flagged:
            return subprocess.CompletedProcess(args, 1, b"", REFUSAL)
        body = LOG if args[-1].endswith("/logs") else b'{"ok": true}'
        return subprocess.CompletedProcess(args, 0, body, b"")


@pytest.fixture(autouse=True)
def _fresh(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(github, "_allow_escapes", False, raising=False)


def test_a_log_gh_refuses_is_asked_for_again_with_the_flag(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    gh = FakeGh()
    monkeypatch.setattr(github.subprocess, "run", gh)
    answer = github.call("repos/o/n/actions/jobs/1/logs")
    assert answer.status == 200  # noqa: PLR2004
    assert answer.text == LOG.decode()
    assert len(gh.calls) == 2  # noqa: PLR2004 - refused, then asked with the flag
    assert "--allow-escape-sequences" not in gh.calls[0]
    assert gh.calls[1][:3] == ["gh", "api", "--allow-escape-sequences"]


def test_once_gh_asked_for_the_flag_every_later_call_passes_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    gh = FakeGh()
    monkeypatch.setattr(github.subprocess, "run", gh)
    github.call("repos/o/n/actions/jobs/1/logs")
    github.call("repos/o/n/actions/jobs/2/logs")
    github.call("rate_limit")
    assert len(gh.calls) == 4  # noqa: PLR2004 - one refusal in all
    assert all("--allow-escape-sequences" in args for args in gh.calls[1:])


def test_a_gh_that_never_asks_is_never_given_the_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    gh = FakeGh(knows_flag=False)
    monkeypatch.setattr(github.subprocess, "run", gh)
    answer = github.call("repos/o/n/actions/jobs/1/logs")
    assert answer.status == 200  # noqa: PLR2004
    assert answer.text == LOG.decode()
    assert len(gh.calls) == 1
    assert "--allow-escape-sequences" not in gh.calls[0]
