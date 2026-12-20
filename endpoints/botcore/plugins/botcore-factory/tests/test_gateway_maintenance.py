"""The maintenance hold an update places on the gateway's writes (#5040).

A held gateway refuses every write before it reads or changes anything, keeps answering reads,
pauses its own background GitHub writes, and acknowledges the hold, its process, its revision
and the writes in flight, so ``install-linux.sh`` can stop it only once nothing is in flight
and lift the hold only once the new release has proved itself.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from click.testing import CliRunner

pytest.importorskip("starlette")

import test_gateway_server  # noqa: E402
from starlette.testclient import TestClient  # noqa: E402
from test_gateway_server import FIXTURES, REPO, call  # noqa: E402

from botcore_factory.gateway import maintenance, server, service_merge  # noqa: E402
from botcore_factory.gateway.cli import admin_cli  # noqa: E402
from botcore_factory.gateway.harness import _CONFIG_KEYS as CONFIG_KEYS  # noqa: E402
from botcore_factory.gateway.maintenance import (  # noqa: E402
    Held,
    HoldConflict,
    Maintenance,
    acknowledged,
    place_hold,
    read_ack,
    read_hold,
    release_hold,
)

#: The server tests' gateway: its routes behind tokens, over a fake GitHub.
gateway = test_gateway_server.gateway

REV = "7f3a19e2b"
HOLDER = {"branch": "fix/parser", "machine": "workstation"}


def _config(**extra):
    from botcore_factory.gateway import GatewayConfig

    fixture = json.loads((FIXTURES / "gateway.json").read_text(encoding="utf-8"))
    keys = {k: v for k, v in fixture.items() if k in CONFIG_KEYS and k != "journal"}
    return GatewayConfig(**{**keys, **extra})


def _claim(client, tokens, number: int = 101):
    return call(
        client,
        tokens["session"],
        "session",
        "issue-claim",
        repo=REPO,
        numbers=[number],
        holder=HOLDER,
    )


def _claim_comments(github_file: Path, number: int = 101) -> list[str]:
    world = json.loads(github_file.read_text(encoding="utf-8"))
    issues = world["repos"][REPO]["issues"] if "repos" in world else world["issues"]
    issue = (
        issues[str(number)]
        if isinstance(issues, dict)
        else next(i for i in issues if i["number"] == number)
    )
    return [c["body"] for c in issue.get("comments", []) if "botcore-factory:claim" in c["body"]]


# ── The hold file ───────────────────────────────────────────────────────


def test_a_hold_is_one_run_s_and_never_another_s(tmp_path):
    hold = place_hold(tmp_path, "run-1", REV, now=100.0)
    assert hold == {"id": "run-1", "revision": REV, "createdAt": 100.0}
    # Placing it again is the same hold, not a second one.
    assert place_hold(tmp_path, "run-1", REV, now=200.0)["createdAt"] == 100.0
    with pytest.raises(HoldConflict, match="run-1"):
        place_hold(tmp_path, "run-2", REV)
    with pytest.raises(HoldConflict, match="not run-2"):
        release_hold(tmp_path, "run-2")
    assert read_hold(tmp_path)["id"] == "run-1"
    assert release_hold(tmp_path, "run-1") is True
    assert release_hold(tmp_path, "run-1") is False
    assert read_hold(tmp_path) is None
    assert not list((tmp_path / "maintenance").glob("*.partial"))


@pytest.mark.parametrize("bad", [("run 1", REV), ("run-1", "main"), ("", REV)])
def test_a_hold_names_a_plain_id_and_a_commit(tmp_path, bad):
    with pytest.raises(ValueError):
        place_hold(tmp_path, *bad)
    assert read_hold(tmp_path) is None


@pytest.mark.parametrize("text", [b"", b"{", b"[]", b'{"id": 3}', b'{"id": "\xff"}'])
def test_a_hold_that_cannot_be_read_still_holds(tmp_path, text):
    path = maintenance.hold_path(tmp_path)
    path.parent.mkdir()
    path.write_bytes(text)
    assert read_hold(tmp_path) == {"id": "unreadable"}
    with pytest.raises(Held), Maintenance(tmp_path).admit():
        pass
    with pytest.raises(HoldConflict):
        place_hold(tmp_path, "run-1", REV)


def test_an_acknowledgment_survives_a_reader_blocking_replacement(tmp_path, monkeypatch):
    service = Maintenance(tmp_path)
    before = service.acknowledge()
    place_hold(tmp_path, "run-1", REV)
    replace = os.replace

    def busy_once(source, target):
        # Windows refuses replacement while the admin CLI has the old file open.
        monkeypatch.setattr(os, "replace", replace)
        assert read_ack(tmp_path) == before
        raise PermissionError("ack.json is open for reading")

    monkeypatch.setattr(os, "replace", busy_once)
    after = service.acknowledge()
    assert read_ack(tmp_path) == after and after["holdId"] == "run-1"
    assert not list((tmp_path / "maintenance").glob("*.partial"))


@pytest.mark.parametrize(
    ("kind", "step"), [("ack", "fsync"), ("ack", "replace"), ("hold", "fsync"), ("hold", "link")]
)
def test_a_write_that_fails_leaves_no_partial_and_changes_nothing(
    tmp_path, monkeypatch, kind, step
):
    held = Maintenance(tmp_path)
    before = held.acknowledge()
    during: list[list[str]] = []

    def names() -> list[str]:
        return sorted(p.name for p in (tmp_path / "maintenance").iterdir())

    def write() -> None:
        held.acknowledge() if kind == "ack" else place_hold(tmp_path, "run-1", REV)

    def fail(*_args) -> None:
        during.append(names())
        raise OSError("disk full")

    with monkeypatch.context() as patch:
        patch.setattr(maintenance.os, step, fail)
        with pytest.raises(OSError, match="disk full"):
            write()
    [[partial, *rest]] = during
    assert partial.startswith(f".{kind}.json.") and rest == ["ack.json"]
    assert names() == ["ack.json"]
    assert read_ack(tmp_path) == before and read_hold(tmp_path) is None
    # The next one goes through, and leaves no partial either.
    write()
    assert names() == (["ack.json"] if kind == "ack" else ["ack.json", "hold.json"])


# ── Writes under a hold ─────────────────────────────────────────────────


def test_a_held_gateway_refuses_writes_before_doing_any_and_keeps_answering_reads(gateway):
    client, tokens, data, _clock, github_file = gateway
    before = github_file.read_bytes()
    place_hold(data, "run-1", REV)

    refused = _claim(client, tokens)
    assert refused["success"] is False
    error = refused["error"]
    assert error["code"] == "GATEWAY_UNAVAILABLE"
    assert error["retryable"] is True
    assert error["details"] == {"reason": "maintenance", "holdId": "run-1", "outcomeKnown": True}
    assert "nothing was written" in error["message"]
    # Nothing reached GitHub, so the same call is safe to repeat.
    assert github_file.read_bytes() == before

    status = call(client, tokens["session"], "session", "gateway-status")
    assert status["success"], status
    assert status["data"]["maintenance"] == {"held": True, "holdId": "run-1"}
    read = call(client, tokens["session"], "session", "issue-get", repo=REPO, number=101)
    assert read["success"], read

    # Once the hold lifts, the caller's retry is delivered once.
    release_hold(data, "run-1")
    assert "maintenance" not in call(client, tokens["session"], "session", "gateway-status")["data"]
    claimed = _claim(client, tokens)
    assert claimed["success"], claimed
    assert len(_claim_comments(github_file)) == 1


def test_a_held_gateway_stores_no_upload(gateway, tmp_path):
    """An upload writes a bundle and the mirror's refs: under the hold it is refused before any
    of it, and the same upload is taken once the hold lifts."""
    from test_gateway_server import OWNER, make_bundle, upload

    client, tokens, data, *_ = gateway
    bundle, _head = make_bundle(tmp_path, [OWNER])
    place_hold(data, "run-1", REV)
    refused = upload(client, tokens["cell"], bundle)
    assert refused["error"]["code"] == "GATEWAY_UNAVAILABLE", refused
    assert refused["error"]["details"]["reason"] == "maintenance"
    assert not (data / "uploads").exists() or list((data / "uploads").iterdir()) == []
    state = data / "state.json"
    assert not state.exists() or not json.loads(state.read_text("utf-8")).get("uploads")
    release_hold(data, "run-1")
    assert upload(client, tokens["cell"], bundle)["success"]


def test_a_held_gateway_moves_no_consumer_cursor(gateway, monkeypatch):
    """gateway-wait records what it delivered: under the hold it refuses, so a reply the stop
    cuts off never leaves events marked delivered, and the retry gets them."""
    from botcore_factory.gateway import records

    client, tokens, data, *_ = gateway
    event = {"id": "e-1", "kind": "pr-merged", "repo": REPO}
    monkeypatch.setattr(records, "events", lambda *_args, **_kwargs: [dict(event)])

    def wait(**arguments):
        return call(
            client,
            tokens["owner"],
            "owner",
            "gateway-wait",
            repo=REPO,
            consumer="c",
            timeout_ms=0,
            **arguments,
        )

    place_hold(data, "run-1", REV)
    for arguments in ({}, {"ack_ids": ["e-0"], "peek": True}):
        refused = wait(**arguments)
        assert refused["error"]["code"] == "GATEWAY_UNAVAILABLE", refused
        assert refused["error"]["details"]["reason"] == "maintenance"
    state = data / "state.json"
    assert not state.exists() or not json.loads(state.read_text("utf-8")).get("delivered")
    release_hold(data, "run-1")
    assert [row["id"] for row in wait()["data"]["events"]] == ["e-1"]
    assert wait()["data"].get("timedOut") is True


def test_a_write_counts_as_in_flight_until_it_returns(tmp_path):
    held = Maintenance(tmp_path)
    entered, finish = threading.Event(), threading.Event()

    def write() -> None:
        with held.admit():
            entered.set()
            finish.wait(5)

    worker = threading.Thread(target=write)
    worker.start()
    assert entered.wait(5)
    place_hold(tmp_path, "run-1", REV)
    ack = held.acknowledge()
    assert ack["holdId"] == "run-1" and ack["held"] and ack["inFlight"] == 1
    assert (
        acknowledged(
            ack,
            hold_id="run-1",
            pid=os.getpid(),
            revision=None,
            drained=True,
            since=0,
            now=ack["at"],
        )
        == "1 writes are still in flight"
    )
    # A write arriving now is refused, not admitted behind the one in flight.
    with pytest.raises(Held), held.admit():
        pass
    finish.set()
    worker.join(5)
    ack = held.acknowledge()
    assert ack["inFlight"] == 0
    assert (
        acknowledged(
            ack,
            hold_id="run-1",
            pid=os.getpid(),
            revision=None,
            drained=True,
            since=0,
            now=ack["at"],
        )
        is None
    )


def test_a_write_racing_the_hold_is_either_refused_or_counted(tmp_path):
    """The write is counted before it reads the hold: an ack that saw the hold and nothing in
    flight cannot have missed a write that read no hold."""
    held = Maintenance(tmp_path)
    admitted: list[int] = []
    misses: list[dict] = []
    stop = threading.Event()

    def writer() -> None:
        while not stop.is_set():
            try:
                with held.admit():
                    admitted.append(1)
                    hold = read_hold(tmp_path)
                    ack = read_ack(tmp_path)
                    if hold and ack and ack["holdId"] == hold["id"] and ack["inFlight"] == 0:
                        # Only possible if the ack was written before this write was counted
                        # and after the hold: then the ack must predate the count.
                        misses.append(ack)
            except Held:
                return

    workers = [threading.Thread(target=writer) for _ in range(4)]
    for worker in workers:
        worker.start()
    time.sleep(0.05)
    place_hold(tmp_path, "run-1", REV)
    deadline = time.time() + 5
    while time.time() < deadline:
        ack = held.acknowledge()
        if ack["inFlight"] == 0:
            break
    stop.set()
    for worker in workers:
        worker.join(5)
    assert admitted
    assert ack["inFlight"] == 0 and ack["holdId"] == "run-1"
    # After a drained ack no write can start.
    with pytest.raises(Held), held.admit():
        pass
    assert misses == []


def test_work_put_off_under_a_hold_runs_once_after_it_lifts(tmp_path):
    held = Maintenance(tmp_path)
    ran: list[int] = []
    place_hold(tmp_path, "run-1", REV)
    held.when_released(lambda: ran.append(1))
    assert ran == []
    assert held.acknowledge()["deferred"] == 1
    assert held.acknowledge()["deferred"] == 1
    release_hold(tmp_path, "run-1")
    ack = held.acknowledge()
    assert ran == [1] and ack["deferred"] == 0 and ack["held"] is False
    held.acknowledge()
    assert ran == [1]


def test_the_startup_replay_waits_for_the_hold(tmp_path, monkeypatch, gateway):
    _client, _tokens, data, _clock, github_file = gateway
    from botcore_factory.gateway.github import FakeGitHub

    replays: list[str] = []
    monkeypatch.setattr(
        server, "reconcile_pending_security_reviews", lambda gw: replays.append(gw.route)
    )
    config = _config()
    place_hold(data, "run-1", REV)
    app = server.build_gateway_app(data, config, FakeGitHub(github_file, bot=config.bot))
    assert replays == []
    with TestClient(app):
        ack = _wait_for_ack(data, lambda a: a["holdId"] == "run-1")
        assert ack["pid"] == os.getpid() and ack["deferred"] == 1
        release_hold(data, "run-1")
        _wait_for_ack(data, lambda a: not a["held"] and a["deferred"] == 0)
    assert replays == ["owner"]


def test_the_wake_loop_puts_off_merge_reconciles_under_a_hold(tmp_path, monkeypatch, gateway):
    _client, _tokens, data, _clock, github_file = gateway
    from botcore_factory.gateway.github import FakeGitHub
    from botcore_factory.gateway.service import Gateway
    from botcore_factory.gateway.state import GatewayState
    from botcore_factory.gateway.wake import GatewayWake

    reconciles: list[str] = []
    monkeypatch.setattr(
        service_merge, "reconcile_pending_merges_safe", lambda gw, repo: reconciles.append(repo)
    )
    config = _config(wake={"enabled": True, "kinds": ["pr-merged"]})
    state = GatewayState(tmp_path / "wake-data")
    wake = GatewayWake(
        Gateway(FakeGitHub(github_file, bot=config.bot), config, state, "owner"),
        tmp_path / "wake-data",
        poster=lambda *a, **k: None,
    )
    place_hold(state.directory, "run-1", REV)
    wake.tick()
    assert reconciles == []
    release_hold(state.directory, "run-1")
    wake.tick()
    assert reconciles == [REPO]


def _wait_for_ack(data: Path, ready, timeout: float = 10.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        ack = read_ack(data)
        if ack and ready(ack):
            return ack
        time.sleep(0.05)
    raise AssertionError(f"no acknowledgment: {read_ack(data)}")


# ── What the updater accepts ────────────────────────────────────────────


def _ack(**fields):
    return {
        "holdId": "run-1",
        "held": True,
        "inFlight": 0,
        "deferred": 0,
        "pid": 42,
        "revision": REV,
        "at": 100.0,
        **fields,
    }


@pytest.mark.parametrize(
    ("ack", "wanted", "reason"),
    [
        (None, {}, "no acknowledgment yet"),
        (_ack(pid=41), {}, "from process 41, not 42"),
        (_ack(at=49.0), {}, "predates this wait"),
        (_ack(at=50.0), {"now": 61.0}, "11 seconds old"),
        (_ack(holdId="run-0"), {}, "sees the hold run-0, not run-1"),
        (_ack(held=False, holdId=None), {}, "sees the hold None, not run-1"),
        (_ack(revision="cb243290c"), {"revision": REV}, "runs cb243290c, not 7f3a19e2b"),
        (_ack(revision=None), {"revision": REV}, "runs None"),
        (_ack(inFlight=2), {"drained": True}, "2 writes are still in flight"),
        (_ack(), {"hold_id": None}, "still sees the hold run-1"),
    ],
)
def test_the_updater_accepts_only_a_fresh_matching_ack(ack, wanted, reason):
    args = {
        "hold_id": "run-1",
        "pid": 42,
        "revision": None,
        "drained": False,
        "since": 50.0,
        "now": 100.0,
        **wanted,
    }
    assert reason in str(acknowledged(ack, **args))


def test_a_matching_ack_is_accepted():
    base = {"pid": 42, "since": 50.0, "now": 100.0}
    assert acknowledged(_ack(), hold_id="run-1", revision=REV, drained=True, **base) is None
    released = _ack(held=False, holdId=None)
    assert acknowledged(released, hold_id=None, revision=None, drained=False, **base) is None


def test_the_service_reads_its_revision_beside_its_environment(tmp_path, monkeypatch):
    revision = tmp_path / "REVISION"
    revision.write_text(f"{REV}\n", encoding="ascii")
    monkeypatch.setenv(maintenance.REVISION_FILE_ENV, str(revision))
    assert maintenance.running_revision() == REV
    revision.write_text("not a commit\n", encoding="ascii")
    assert maintenance.running_revision() is None
    monkeypatch.setenv(maintenance.REVISION_FILE_ENV, str(tmp_path / "missing"))
    assert maintenance.running_revision() is None


def test_the_service_acknowledges_the_revision_it_started_as(tmp_path, monkeypatch):
    """`app` switched by hand under a running process does not change the code it runs, so its
    acknowledgments keep naming the revision it loaded."""
    revision = tmp_path / "REVISION"
    revision.write_text(f"{REV}\n", encoding="ascii")
    monkeypatch.setenv(maintenance.REVISION_FILE_ENV, str(revision))
    service = Maintenance(tmp_path / "data")
    revision.write_text("0123456789\n", encoding="ascii")
    assert service.acknowledge()["revision"] == REV


# ── The admin command line ──────────────────────────────────────────────


@pytest.mark.parametrize(
    ("arrival", "misses_first_wait"),
    [
        pytest.param(100.19, False, id="before-second-poll"),
        pytest.param(100.25, False, id="seen-at-final-poll"),
        pytest.param(100.41, True, id="after-final-poll"),
    ],
)
def test_wait_reports_the_last_acknowledgment_it_could_observe(
    tmp_path, monkeypatch, arrival, misses_first_wait
):
    path = maintenance.ack_path(tmp_path)
    path.parent.mkdir()
    path.write_text(json.dumps(_ack(at=99.0)), encoding="utf-8")
    now = 100.0

    def advance(seconds):
        nonlocal now
        if now < arrival <= now + seconds:
            path.write_text(json.dumps(_ack(at=arrival, revision="cb243290c")), encoding="utf-8")
        now += seconds

    def wait():
        started = now
        # maintenance_wait imports time locally. Leave the process clock untouched.
        with monkeypatch.context() as patch:
            patch.setitem(sys.modules, "time", SimpleNamespace(time=lambda: now, sleep=advance))
            result = CliRunner().invoke(
                admin_cli,
                [
                    "maintenance",
                    "wait",
                    "--data",
                    str(tmp_path),
                    "--id",
                    "run-1",
                    "--pid",
                    "42",
                    "--revision",
                    REV,
                    "--timeout",
                    "0.3",
                ],
            )
        assert result.exit_code == 1, result.output
        assert "no acknowledgment within 0.3 seconds" in result.output
        assert now - started >= 0.3
        return result.output

    output = wait()
    stale = "predates this wait"
    mismatch = f"runs cb243290c, not {REV}"
    if misses_first_wait:
        # The first poll past the deadline is at 100.4. The next wait sees the update.
        assert stale in output and mismatch not in output
        output = wait()
    assert mismatch in output and stale not in output


def test_the_admin_cli_holds_waits_and_releases(tmp_path, monkeypatch):
    runner = CliRunner()
    data = ["--data", str(tmp_path)]
    placed = runner.invoke(
        admin_cli, ["maintenance", "hold", "--id", "run-1", "--revision", REV, *data]
    )
    assert placed.exit_code == 0 and json.loads(placed.output)["id"] == "run-1"
    other = runner.invoke(
        admin_cli, ["maintenance", "hold", "--id", "run-2", "--revision", REV, *data]
    )
    assert other.exit_code == 1 and "already in place: run-1" in other.output

    # No service has acknowledged it: the wait gives up and says why.
    waited = runner.invoke(
        admin_cli,
        ["maintenance", "wait", "--id", "run-1", "--pid", "42", "--timeout", "0.3", *data],
    )
    assert waited.exit_code == 1 and "no acknowledgment yet" in waited.output

    revision = tmp_path / "REVISION"
    revision.write_text(REV, encoding="ascii")
    monkeypatch.setenv(maintenance.REVISION_FILE_ENV, str(revision))
    service = Maintenance(tmp_path)
    beat = threading.Event()

    def acknowledging() -> None:
        while not beat.is_set():
            service.acknowledge()
            time.sleep(0.05)

    ticker = threading.Thread(target=acknowledging)
    ticker.start()
    try:
        held = runner.invoke(
            admin_cli,
            [
                "maintenance",
                "wait",
                "--id",
                "run-1",
                "--pid",
                str(os.getpid()),
                "--revision",
                REV,
                "--drained",
                "--timeout",
                "5",
                *data,
            ],
        )
        assert held.exit_code == 0, held.output
        wrong = runner.invoke(
            admin_cli,
            [
                "maintenance",
                "wait",
                "--id",
                "run-1",
                "--pid",
                str(os.getpid()),
                "--revision",
                "cb243290c",
                "--timeout",
                "0.3",
                *data,
            ],
        )
        assert wrong.exit_code == 1 and f"runs {REV}, not cb243290c" in wrong.output
        refused = runner.invoke(admin_cli, ["maintenance", "release", "--id", "run-2", *data])
        assert refused.exit_code == 1
        released = runner.invoke(admin_cli, ["maintenance", "release", "--id", "run-1", *data])
        assert released.exit_code == 0 and json.loads(released.output) == {"released": True}
        lifted = runner.invoke(
            admin_cli,
            [
                "maintenance",
                "wait",
                "--released",
                "--pid",
                str(os.getpid()),
                "--timeout",
                "5",
                *data,
            ],
        )
        assert lifted.exit_code == 0, lifted.output
    finally:
        beat.set()
        ticker.join(5)
    status = runner.invoke(admin_cli, ["maintenance", "status", *data])
    assert json.loads(status.output)["hold"] is None

    both = runner.invoke(
        admin_cli,
        ["maintenance", "wait", "--id", "x", "--released", "--pid", "1", "--timeout", "1", *data],
    )
    assert both.exit_code == 2
