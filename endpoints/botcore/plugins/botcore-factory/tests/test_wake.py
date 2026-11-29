"""The webhook wake: the lane posts open events to the foreman's webhook (lushly-dev/afd#3277)."""

from __future__ import annotations

import dataclasses
import hashlib
import hmac
import json
import os

import pytest
from test_lane_process import lock_of

from botcore_factory import wake
from botcore_factory.fixture_world import FIXTURE_LANE_PID
from botcore_factory.lane_process import post_events, run_loop
from botcore_factory.real_system import HttpWebhook
from botcore_factory.world import WorldError

URL = "https://t3.example/hooks/token-abc123"
SECRET = "s3cret-signing-key-0123456789"
NOW = "2030-01-02T00:00:00Z"


def configure(run, *, url: str = URL, secret: str = SECRET, mode: int = 0o600) -> None:
    root = run.factory().store.root
    root.mkdir(parents=True, exist_ok=True)
    path = root / wake.CONFIG_FILE
    path.write_text(json.dumps({"url": url, "secret": secret}), encoding="utf-8")
    path.chmod(mode)


async def webhook_run(make_run, name: str = "ejected", **world):
    run = make_run(name)
    run.change_world(now=NOW, **world)
    configure(run)
    assert (await run.call("dial_set", key="foreman.webhook", value=True)).success
    return run


def posts(run) -> list[dict]:
    return run.world_data().get("webhookPosts", [])


async def test_the_dial_is_off_by_default_and_nothing_is_posted(make_run):
    run = make_run("ejected")
    configure(run)
    assert post_events(run.factory()) == []
    assert posts(run) == []
    status = (await run.call("lane_status")).data
    assert status["webhook"]["enabled"] is False and status["webhook"]["configured"] is True


async def test_each_open_event_is_posted_once_signed_and_compact(make_run):
    run = await webhook_run(make_run)

    assert post_events(run.factory()) == ["webhook posted ev-7"]

    [post] = posts(run)
    body = post["body"]
    assert body["kind"] == "factory-lane-event" and body["eventId"] == "ev-7"
    assert body["event"] == {
        "id": "ev-7",
        "type": "ejected",
        "branch": "fix/parser-empty-input",
        "reason": "final-failed",
    }
    assert body["openEvents"] == 1 and body["status"]["queueLength"] == 1
    assert body["repository"] and body["host"] == "workstation"
    # The details stay on the host, in lane-status.
    assert "detail" not in json.dumps(body) and "attempts/" not in json.dumps(body)
    assert post["headers"][wake.EVENT_HEADER] == "ejected"
    raw = json.dumps(body, sort_keys=True, separators=(",", ":")).encode()
    expected = hmac.new(SECRET.encode(), raw, hashlib.sha256).hexdigest()
    assert post["headers"][wake.SIGNATURE_HEADER] == f"sha256={expected}"

    # Posted once; posting answers nothing and delivers nothing to lane-wait's consumers.
    assert post_events(run.factory()) == []
    [event] = run.state()["events"]
    assert event["open"] is True and event["webhook"]["postedAt"]
    assert "foreman" not in event.get("deliveredTo", [])
    waited = (await run.call("lane_wait", consumer="foreman", timeout_ms=1)).data
    assert [e["id"] for e in waited["events"]] == ["ev-7"]
    # Posting records no wake (T3 Code may coalesce posts); the woken session's lane-wait does.
    wakes = [r for r in run.store.read_records() if r.get("kind") == "wake"]
    assert [w["consumer"] for w in wakes] == ["foreman"]


async def test_a_failed_post_leaves_the_event_open_and_tries_again_after_a_backoff(make_run):
    run = await webhook_run(make_run, outcomes={"webhook": "status: 503"})

    assert post_events(run.factory()) == ["webhook failed ev-7: HTTP 503"]
    [event] = run.state()["events"]
    assert event["open"] is True and "postedAt" not in event["webhook"]
    assert event["webhook"]["nextAt"] == "2030-01-02T00:00:30Z"
    status = (await run.call("lane_status")).data
    assert status["webhook"]["failing"] == ["ev-7"] and status["webhook"]["lastError"] == "HTTP 503"
    assert status["running"] is True and status["paused"] is False  # Nothing stops the lane.

    assert post_events(run.factory()) == []  # Before the backoff ends.
    run.change_world(now="2030-01-02T00:00:31Z", outcomes={"webhook": "fail: connection refused"})
    assert post_events(run.factory()) == ["webhook failed ev-7: connection refused"]
    assert run.state()["events"][0]["webhook"]["nextAt"] == "2030-01-02T00:01:31Z"

    run.change_world(now="2030-01-02T00:02:00Z", outcomes={"webhook": "ok"})
    assert post_events(run.factory()) == ["webhook posted ev-7"]
    record = run.state()["events"][0]["webhook"]
    assert record["attempts"] == 3 and "lastError" not in record and len(posts(run)) == 3
    cleared = (await run.call("lane_status")).data["webhook"]
    assert cleared["failing"] == [] and "lastError" not in cleared


async def test_answered_events_are_not_posted(make_run):
    run = await webhook_run(make_run)
    assert (await run.call("event_resolve", id="ev-7", note="Handled by hand")).success
    assert post_events(run.factory()) == []
    assert posts(run) == []


@pytest.mark.parametrize(
    ("content", "problem"),
    [
        (None, "is not in the lane's state directory"),
        ("not json", "is not JSON"),
        (json.dumps({"url": "file:///etc/passwd", "secret": SECRET}), "no http(s) url"),
        (json.dumps({"url": URL, "secret": "short"}), "no secret of at least"),
    ],
)
async def test_an_unusable_configuration_posts_nothing_and_says_why(make_run, content, problem):
    run = make_run("ejected")
    assert (await run.call("dial_set", key="foreman.webhook", value=True)).success
    if content is not None:
        root = run.factory().store.root
        (root / wake.CONFIG_FILE).write_text(content, encoding="utf-8")
        (root / wake.CONFIG_FILE).chmod(0o600)

    [line] = post_events(run.factory())

    # The lane's line is fixed; the reason is lane-status's alone (CodeQL, #3286).
    assert line == "webhook not configured: lane-status names the problem" and posts(run) == []
    status = (await run.call("lane_status")).data["webhook"]
    assert status["configured"] is False and problem in status["problem"]
    assert run.state()["events"][0]["open"] is True


@pytest.mark.skipif(os.name == "nt", reason="POSIX permission bits")
async def test_a_configuration_others_can_read_is_refused(make_run):
    run = make_run("ejected")
    configure(run, mode=0o644)
    assert "readable by others" in wake.summary(run.factory(), run.state())["problem"]


async def test_neither_the_url_nor_the_secret_reaches_the_state_log_or_lane_status(make_run):
    run = await webhook_run(make_run, outcomes={"webhook": "status: 500"})
    post_events(run.factory())
    run.change_world(now="2030-01-02T01:00:00Z", outcomes={"webhook": "ok"})
    post_events(run.factory())

    status = json.dumps((await run.call("lane_status")).data)
    _, state, log = run.snapshot()
    records = json.dumps(run.store.read_records())
    for text in (status, state, json.dumps(log), records):
        assert "token-abc123" not in text and SECRET not in text
    assert repr(wake.read_config(run.factory().store.root)) == "Config(<redacted>)"


async def test_webhook_trouble_never_stops_the_lane_loop(make_run, monkeypatch):
    run = await webhook_run(make_run)

    class Broken:
        def post(self, url, body, headers, timeout):
            raise RuntimeError(f"boom at {url}")

    factory = run.factory()
    factory.world = dataclasses.replace(factory.world, webhook=Broken())
    assert post_events(factory) == ["webhook failed ev-7: RuntimeError"]
    assert run.state()["events"][0]["open"] is True
    assert "token-abc123" not in json.dumps(run.state())

    def fails(*_):
        raise RuntimeError(f"boom at {URL}")

    monkeypatch.setattr(wake, "deliver", fails)
    assert post_events(run.factory()) == ["webhook delivery failed: RuntimeError"]


def test_the_http_webhook_names_neither_the_url_nor_its_token():
    hook = HttpWebhook()
    with pytest.raises(WorldError) as bad_url:
        hook.post("nota://host/token-abc123", b"{}", {}, 1)
    with pytest.raises(WorldError) as refused:
        hook.post("http://127.0.0.1:9/token-abc123", b"{}", {}, 1)
    for failure in (bad_url, refused):
        assert "token-abc123" not in str(failure.value)
        assert failure.value.__cause__ is None


async def test_a_wake_while_another_session_holds_the_lane_is_refused_busy(make_run):
    """The woken session is an ordinary foreman: lane-status first, then the lease decides."""
    run = await webhook_run(make_run)
    await run.take_lane("thread-hand-started")
    assert (await run.call("lane_status")).success  # Reading takes no lease.
    woken = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-wake")
    assert woken.error.code == "FOREMAN_BUSY"


async def test_a_thread_bound_wake_hands_the_lane_back_without_superseding_itself(make_run):
    run = await webhook_run(make_run)
    await run.take_lane("thread-wakes")
    assert (await run.call("foreman_handoff", session="thread-wakes")).success

    again = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-wakes")

    assert again.success, again.error
    assert "thread-wakes" not in run.state()["lane"].get("supersededForemen", {})
    # Another task run in a new thread takes the lane once it is handed back, and the old
    # thread is then superseded: a late wake of it does nothing.
    assert (await run.call("foreman_handoff", session="thread-wakes")).success
    await run.take_lane("thread-next")
    late = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-wakes")
    assert late.error.code == "FOREMAN_STALE"


async def test_the_lane_loop_posts_the_events_its_steps_raise(make_run):
    run = make_run("running", lane={"running": False})
    lock_of(run).release(FIXTURE_LANE_PID)
    configure(run)
    assert (await run.call("dial_set", key="foreman.webhook", value=True)).success

    run_loop(run.factory(), steps=3, sleep=lambda _: None, poll=0)

    posted = {post["body"]["event"]["type"] for post in posts(run)}
    assert "merged" in posted
    assert all(e["webhook"].get("postedAt") for e in run.state()["events"] if "webhook" in e)


def test_the_http_webhook_posts_signed_bytes_and_follows_no_redirect():
    import http.server
    import threading

    seen: list[tuple[str, bytes, str]] = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            length = int(self.headers["Content-Length"])
            seen.append((self.path, self.rfile.read(length), self.headers[wake.SIGNATURE_HEADER]))
            if self.path == "/moved":
                self.send_response(307)
                self.send_header("Location", "/elsewhere")
            else:
                self.send_response(204)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        base = f"http://127.0.0.1:{server.server_port}"
        headers = {wake.SIGNATURE_HEADER: wake.sign(SECRET, b'{"a":1}')}
        assert HttpWebhook().post(f"{base}/hook", b'{"a":1}', headers, 5) == 204
        assert HttpWebhook().post(f"{base}/moved", b'{"a":1}', headers, 5) == 307
    finally:
        server.shutdown()
    assert [path for path, _, _ in seen] == ["/hook", "/moved"]
    assert seen[0][1] == b'{"a":1}' and seen[0][2] == headers[wake.SIGNATURE_HEADER]


async def test_the_body_carries_no_status_text_that_could_name_a_host_path(make_run):
    run = await webhook_run(make_run)
    status = {
        "queueLength": 1,
        "held": 0,
        "canStartCell": False,
        "reason": "The disk is short: /Volumes/Dev/slots has 2 GB free",
        "plan": {"id": "plan-a"},
        "unavailable": "HTTP 502 from https://api.github.com/x",
    }
    factory = run.factory()
    from botcore_factory import wake as wake_module

    assert wake_module.deliver(factory, lambda: status) == ["webhook posted ev-7"]
    [post] = posts(run)
    assert post["body"]["status"] == {
        "queueLength": 1,
        "held": 0,
        "canStartCell": False,
        "unavailable": True,
    }


async def test_a_transport_failure_of_any_kind_backs_off_the_rest_of_the_batch(make_run):
    events = [{"id": "ev-1", "type": "merged"}, {"id": "ev-2", "type": "queue-room"}]
    run = make_run(events=events)
    run.change_world(now=NOW)
    configure(run)
    assert (await run.call("dial_set", key="foreman.webhook", value=True)).success

    class FailsFirst:
        def post(self, url, body, headers, timeout):
            if json.loads(body)["eventId"] == "ev-1":
                raise __import__("http.client").client.BadStatusLine(f"junk from {url}")
            return 200

    factory = run.factory()
    factory.world = dataclasses.replace(factory.world, webhook=FailsFirst())
    # Nothing answered for ev-1, so ev-2 waits out the same backoff instead of its own timeout.
    assert post_events(factory) == [
        "webhook failed ev-1: BadStatusLine",
        "webhook not tried ev-2: BadStatusLine",
    ]
    first, second = run.state()["events"]
    assert (first["webhook"]["attempts"], second["webhook"]["attempts"]) == (1, 0)
    assert first["webhook"]["lastError"] == "BadStatusLine" and first["webhook"]["nextAt"]
    assert second["webhook"]["nextAt"] == first["webhook"]["nextAt"]
    status = (await run.call("lane_status")).data["webhook"]
    assert status["failing"] == ["ev-1", "ev-2"]

    assert post_events(factory) == []  # Both wait out the backoff.


async def test_an_answered_failure_does_not_stop_the_batch(make_run):
    events = [{"id": "ev-1", "type": "merged"}, {"id": "ev-2", "type": "queue-room"}]
    run = make_run(events=events)
    run.change_world(now=NOW, outcomes={"webhook": "status: 500"})
    configure(run)
    assert (await run.call("dial_set", key="foreman.webhook", value=True)).success
    assert post_events(run.factory()) == [
        "webhook failed ev-1: HTTP 500",
        "webhook failed ev-2: HTTP 500",
    ]
    assert len(posts(run)) == 2


async def test_a_configuration_that_is_not_utf8_leaves_lane_status_readable(make_run):
    run = make_run("ejected")
    root = run.factory().store.root
    root.mkdir(parents=True, exist_ok=True)
    (root / wake.CONFIG_FILE).write_bytes(b"\xff\xfe\x00garbage")
    (root / wake.CONFIG_FILE).chmod(0o600)
    status = await run.call("lane_status")
    assert status.success, status.error
    assert "UnicodeDecodeError" in status.data["webhook"]["problem"]


async def test_a_superseded_wake_is_refused_at_its_first_call_before_acting(make_run):
    """run-fleet's order: lane-status, then lane-wait with timeout 0, before any other call."""
    run = await webhook_run(make_run)
    await run.take_lane("thread-old-wake")
    assert (await run.call("foreman_handoff", session="thread-old-wake")).success
    await run.take_lane("thread-new-wake")
    assert (await run.call("foreman_handoff", session="thread-new-wake")).success

    claim = await run.call("lane_wait", consumer="foreman", timeout_ms=0, session="thread-old-wake")

    assert claim.error.code == "FOREMAN_STALE"


def test_the_http_webhook_turns_an_answer_that_is_not_http_into_a_world_error():
    import socket
    import threading

    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)

    def answer_junk():
        connection, _ = listener.accept()
        connection.recv(65536)
        connection.sendall(b"\x16\x03\x01 not http at all\r\n\r\n")
        connection.close()

    threading.Thread(target=answer_junk, daemon=True).start()
    try:
        url = f"http://127.0.0.1:{listener.getsockname()[1]}/token-abc123"
        with pytest.raises(WorldError) as junk:
            HttpWebhook().post(url, b"{}", {}, 5)
    finally:
        listener.close()
    assert "token-abc123" not in str(junk.value) and junk.value.__cause__ is None
