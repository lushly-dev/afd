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


def test_gate_outcome_github_allowance_stop_persists_across_subsequent_calls() -> None:
    """#6033 (1): _allowance_due must not mark checked_at before check_allowance succeeds."""
    gh = github.GitHub("o/r", limit=100)
    calls: list[str] = []

    def fake_request(endpoint: str, query: str | None = None) -> github.Answer:
        calls.append(endpoint)
        gh.used += 1
        if endpoint == "rate_limit":
            return github.Answer(
                200,
                {"resources": {"core": {"remaining": 2500, "limit": 5000}}},
                "",
            )
        return github.Answer(200, {"workflow_runs": []}, "")

    gh._request = fake_request  # type: ignore[method-assign]

    with pytest.raises(github.Stop, match="allowance"):
        gh.get("pulls")
    with pytest.raises(github.Stop, match="allowance"):
        gh.get("actions/runs")
    assert "actions/runs" not in calls


def test_gate_outcome_github_graphql_allowance_stop_persists_across_subsequent_calls() -> None:
    """#6033 (1): graphql_checked_at is only recorded after check_allowance('graphql') succeeds."""
    gh = github.GitHub("o/r", limit=100)
    calls: list[str] = []

    def fake_request(endpoint: str, query: str | None = None) -> github.Answer:
        calls.append(endpoint)
        gh.used += 1
        if endpoint == "rate_limit":
            return github.Answer(
                200,
                {
                    "resources": {
                        "core": {"remaining": 4000, "limit": 5000},
                        "graphql": {"remaining": 2500, "limit": 5000},
                    }
                },
                "",
            )
        return github.Answer(200, {"data": {"ok": True}}, "")

    gh._request = fake_request  # type: ignore[method-assign]

    with pytest.raises(github.Stop, match="allowance"):
        gh.graphql("query { viewer { login } }")
    with pytest.raises(github.Stop, match="allowance"):
        gh.graphql("query { viewer { login } }")
    assert "graphql" not in calls


@pytest.mark.parametrize(
    ("method", "rate_answer"),
    [
        ("get", github.Answer(429, None, "API rate limit exceeded (HTTP 429)")),
        ("log", github.Answer(403, None, "API rate limit exceeded (HTTP 403)")),
        ("graphql_http", github.Answer(403, None, "API rate limit exceeded (HTTP 403)")),
        (
            "graphql_err",
            github.Answer(200, {"errors": [{"type": "RATE_LIMITED"}]}, ""),
        ),
    ],
)
def test_gate_outcome_github_mid_window_rate_limit_rechecks_allowance(
    method: str, rate_answer: github.Answer
) -> None:
    """#6033 (1): a 403/429 or GraphQL RATE_LIMITED response clears the allowance watermark."""
    gh = github.GitHub("o/r", limit=100)
    calls: list[str] = []
    rate_limit_checks = 0

    def fake_request(endpoint: str, query: str | None = None) -> github.Answer:
        nonlocal rate_limit_checks
        calls.append(endpoint)
        gh.used += 1
        if endpoint == "rate_limit":
            rate_limit_checks += 1
            remaining = 4000 if rate_limit_checks == 1 else 2500
            return github.Answer(
                200,
                {
                    "resources": {
                        "core": {"remaining": remaining, "limit": 5000},
                        "graphql": {"remaining": remaining, "limit": 5000},
                    }
                },
                "",
            )
        return rate_answer

    gh._request = fake_request  # type: ignore[method-assign]

    def invoke() -> object:
        if method == "get":
            return gh.get("pulls")
        if method == "log":
            return gh.log(42)
        return gh.graphql("query { viewer { login } }")

    with pytest.raises(github.Stop, match="allowance"):
        invoke()
    calls_after_first = len(calls)
    with pytest.raises(github.Stop, match="allowance"):
        invoke()
    assert rate_limit_checks == 2  # noqa: PLR2004
    assert calls[calls_after_first:] == ["rate_limit"]
