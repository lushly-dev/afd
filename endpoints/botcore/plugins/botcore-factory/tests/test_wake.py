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
    assert (await run.hand_over("thread-wakes")).success

    again = await run.call("lane_wait", consumer="foreman", timeout_ms=1, session="thread-wakes")

    assert again.success, again.error
    run.tokens["thread-wakes"] = again.data["foremanToken"]  # A new lease, a new token.
    assert "thread-wakes" not in run.state()["lane"].get("supersededForemen", {})
    # Another task run in a new thread takes the lane once it is handed back, and the old
    # thread is then superseded: a late wake of it does nothing.
    assert (await run.hand_over("thread-wakes")).success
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
    assert (await run.hand_over("thread-old-wake")).success
    await run.take_lane("thread-new-wake")
    assert (await run.hand_over("thread-new-wake")).success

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


# ── plan-capacity-restored (lushly-dev/afd#5010) ──────────────────────────


def _capacity_plan(
    used: float,
    *,
    plan_id: str = "plan-a",
    provider: str = "anthropic",
    stale: str | None = None,
) -> dict:
    plan: dict = {
        "id": plan_id,
        "provider": provider,
        "used": used,
        "elapsed": 60,
        "resetsAt": "2030-01-08T00:00:00Z",
    }
    if stale is not None:
        plan["stale"] = stale
    return plan


def _delivered_event(event_id: str, kind: str, **extra) -> dict:
    return {
        "id": event_id,
        "type": kind,
        "at": "2030-01-01T23:00:00Z",
        "open": True,
        "deliveredTo": ["foreman"],
        "webhook": {"attempts": 1, "postedAt": "2030-01-01T23:00:05Z"},
        **extra,
    }


async def _capacity_run(make_run, *, plans: list[dict], **overrides):
    default_issues = [
        {
            "number": 101,
            "labels": ["status:planned", "execution:bounded", "area:core"],
            "assignees": [],
            "openPrs": [],
            "createdAt": "2030-01-01T09:00:00Z",
        }
    ]
    # An already-idle lane has already emitted and delivered its open queue-empty event.
    base_events = [_delivered_event("ev-1", "queue-empty")]
    events = overrides.pop("events", None)
    issues = overrides.pop("issues", None)
    dials = overrides.pop("dials", None)
    lane = overrides.pop("lane", None)
    run = make_run(
        "fresh",
        laneHost="workstation",
        now=NOW,
        dials={"cells.max": 1, "plans.ceiling": 85, **(dials or {})},
        plans=plans,
        issues=default_issues if issues is None else issues,
        cells=overrides.pop("cells", []),
        held=overrides.pop("held", []),
        events=list(events) if events is not None else base_events,
        lane={"running": False, "paused": False, "runId": None, **(lane or {})},
        outcomes=overrides.pop("outcomes", {}),
        **overrides,
    )
    configure(run)
    assert (await run.call("dial_set", key="foreman.webhook", value=True)).success
    return run


def _tick_lane(run, *, steps: int = 1) -> None:
    """Drive the real lane loop with a fresh Factory (reloading persisted state from disk)."""
    run_loop(run.factory(), steps=steps, sleep=lambda _: None, poll=0)


async def test_plan_capacity_restored_emits_once_after_ceiling_and_stale_and_survives_reload(
    make_run,
):
    """lushly-dev/afd#5010 first offline proof: delivered open queue-room, ceiling -> stale ->
    below ceiling emits one event, survives state reload without replay or claim/cell mutation,
    and rearms only after a second confirmed ceiling block."""
    delivered_empty = _delivered_event("ev-1", "queue-empty")
    delivered_room = _delivered_event(
        "ev-2",
        "queue-room",
        detail="A seat is free: feat/prior merged",
    )
    run = await _capacity_run(
        make_run,
        plans=[_capacity_plan(90)],
        events=[delivered_empty, delivered_room],
    )

    # Step 1: confirmed plan-ceiling block (arms; silent).
    _tick_lane(run)
    assert posts(run) == []
    assert [e["id"] for e in run.state()["events"]] == ["ev-1", "ev-2"]

    # Step 2: stale reading cannot clear or trigger the armed transition (silent).
    run.change_world(
        now="2030-01-02T00:05:00Z",
        plans=[_capacity_plan(10, stale="its cache is 2 hours old")],
    )
    _tick_lane(run)
    assert posts(run) == []
    assert [e["id"] for e in run.state()["events"]] == ["ev-1", "ev-2"]

    # Step 3: fresh eligible reading below ceiling -> emits exactly one new logical event.
    run.change_world(now="2030-01-02T00:10:00Z", plans=[_capacity_plan(40)])
    _tick_lane(run)
    assert len(posts(run)) == 1
    first_post = posts(run)[0]
    assert first_post["headers"][wake.EVENT_HEADER] == "plan-capacity-restored"
    assert first_post["body"]["eventId"] == "ev-3"
    assert first_post["body"]["event"]["type"] == "plan-capacity-restored"
    assert first_post["body"]["status"]["canStartCell"] is True
    assert first_post["body"]["status"]["nextIssue"] == 101

    # Step 4: repeat healthy step after reloading state -> no second event, no replay, no mutations.
    run.change_world(now="2030-01-02T00:15:00Z", plans=[_capacity_plan(38)])
    _tick_lane(run)
    assert len(posts(run)) == 1
    assert [e["id"] for e in run.state()["events"]] == ["ev-1", "ev-2", "ev-3"]
    assert run.state()["cells"] == []
    assert not (run.factory().world.github.list_claims() or {})
    assert "status:in-progress" not in run.world_data()["issues"][0]["labels"]
    assert run.world_data()["issues"][0].get("comments", []) == []

    # Step 5: second confirmed block -> rearms even while ev-3 is delivered and still open.
    run.change_world(now="2030-01-02T00:20:00Z", plans=[_capacity_plan(88)])
    _tick_lane(run)
    assert len(posts(run)) == 1

    # Step 6: second recovery -> emits one new event (ev-4); delivered ev-1..ev-3 do not suppress.
    run.change_world(now="2030-01-02T00:25:00Z", plans=[_capacity_plan(30)])
    _tick_lane(run)
    assert len(posts(run)) == 2
    assert posts(run)[1]["body"]["eventId"] == "ev-4"
    assert posts(run)[1]["body"]["event"]["type"] == "plan-capacity-restored"


async def test_plan_capacity_restored_retains_event_id_across_retry_and_reload(make_run):
    """A failed webhook post persists the event and retries the same eventId after reload."""
    run = await _capacity_run(
        make_run,
        plans=[_capacity_plan(90)],
        outcomes={"webhook": "status: 503"},
    )
    _tick_lane(run)
    assert posts(run) == []

    run.change_world(now="2030-01-02T00:05:00Z", plans=[_capacity_plan(35)])
    _tick_lane(run)
    assert len(posts(run)) == 1
    first_id = posts(run)[0]["body"]["eventId"]
    assert first_id == "ev-2"
    restored = [e for e in run.state()["events"] if e["id"] == first_id][0]
    assert "postedAt" not in restored["webhook"]

    # After reload and retry backoff, webhook succeeds with the exact same eventId.
    run.change_world(now="2030-01-02T00:06:00Z", outcomes={"webhook": "ok"})
    _tick_lane(run)
    assert len(posts(run)) == 2
    assert [p["body"]["eventId"] for p in posts(run)] == [first_id, first_id]
    assert [e["id"] for e in run.state()["events"]] == ["ev-1", first_id]
    restored = [e for e in run.state()["events"] if e["id"] == first_id][0]
    assert restored["webhook"].get("postedAt")


async def test_plan_capacity_restored_suppressed_by_undelivered_eligibility_event(make_run):
    """An open, undelivered queue-room event already covers recovery; no extra event is emitted."""
    run = await _capacity_run(make_run, plans=[_capacity_plan(90)])
    _tick_lane(run)  # Arms while only the already-delivered queue-empty is open.

    # Seed an undelivered open queue-room event before capacity returns.
    with run.store.update("seed undelivered queue-room") as state:
        state["events"].append(
            {
                "id": "ev-2",
                "type": "queue-room",
                "detail": "A seat is free: feat/other merged",
                "at": "2030-01-02T00:04:00Z",
                "open": True,
                "deliveredTo": [],
            }
        )
        state["eventSeq"] = 2

    run.change_world(now="2030-01-02T00:05:00Z", plans=[_capacity_plan(30)])
    _tick_lane(run)

    # Only the pending queue-room event is posted; no extra plan-capacity-restored event.
    assert [p["body"]["eventId"] for p in posts(run)] == ["ev-2"]
    assert [e["type"] for e in run.state()["events"]] == ["queue-empty", "queue-room"]

    # Next healthy step after reload stays silent (episode already disarmed).
    run.change_world(now="2030-01-02T00:10:00Z", plans=[_capacity_plan(25)])
    _tick_lane(run)
    assert len(posts(run)) == 1
    assert [e["type"] for e in run.state()["events"]] == ["queue-empty", "queue-room"]


async def test_plan_capacity_restored_respects_first_healthy_provider_and_ineligible_conditions(
    make_run,
):
    """First healthy sample stays silent; disallowed providers, unreadable plans, pauses, drains,
    holds, full seats, and empty backlog neither arm nor trigger recovery."""
    # 1. First healthy sample alone stays silent.
    healthy = await _capacity_run(make_run, plans=[_capacity_plan(20)])
    _tick_lane(healthy)
    assert posts(healthy) == []
    assert [e["type"] for e in healthy.state()["events"]] == ["queue-empty"]

    # 2. Disallowed provider (openai / Codex) below ceiling never triggers while allowed is full.
    provider_run = await _capacity_run(
        make_run,
        plans=[
            _capacity_plan(90, plan_id="claude-a", provider="anthropic"),
            _capacity_plan(10, plan_id="codex-a", provider="openai"),
        ],
    )
    _tick_lane(provider_run)  # Arms on allowed provider at ceiling.
    provider_run.change_world(
        now="2030-01-02T00:05:00Z",
        plans=[
            _capacity_plan(90, plan_id="claude-a", provider="anthropic"),
            _capacity_plan(5, plan_id="codex-a", provider="openai"),
        ],
    )
    _tick_lane(provider_run)
    assert posts(provider_run) == []

    # Unreadable plans (empty list -> PLANS_UNREADABLE) cannot clear or trigger.
    provider_run.change_world(now="2030-01-02T00:08:00Z", plans=[])
    _tick_lane(provider_run)
    assert posts(provider_run) == []

    # Once allowed provider drops below ceiling, emits once.
    provider_run.change_world(
        now="2030-01-02T00:10:00Z",
        plans=[
            _capacity_plan(40, plan_id="claude-a", provider="anthropic"),
            _capacity_plan(5, plan_id="codex-a", provider="openai"),
        ],
    )
    _tick_lane(provider_run)
    assert [p["body"]["event"]["type"] for p in posts(provider_run)] == ["plan-capacity-restored"]

    # 3. Ineligible conditions (paused, draining, held, full seat, empty backlog) stay silent.
    ineligible_cases = [
        {"lane": {"paused": True, "pauseReason": "operator pause"}},
        {"lane": {"draining": True}},
        {"held": [{"branch": "feat/held", "state": "held", "holdReason": "gate-change"}]},
        {
            "cells": [
                {
                    "branch": "feat/busy",
                    "issues": [101],
                    "state": "working",
                    "plan": "plan-a",
                }
            ]
        },
        {"issues": []},
    ]
    for overrides in ineligible_cases:
        # Cannot trigger even if previously armed.
        blocked = await _capacity_run(make_run, plans=[_capacity_plan(90)])
        _tick_lane(blocked)  # Armed while eligible.
        if "lane" in overrides or "held" in overrides or "cells" in overrides:
            with blocked.store.update("make ineligible") as state:
                if "lane" in overrides:
                    state["lane"].update(overrides["lane"])
                if "held" in overrides:
                    state["held"] = list(overrides["held"])
                if "cells" in overrides:
                    state["cells"] = list(overrides["cells"])
        if "issues" in overrides:
            blocked.change_world(issues=overrides["issues"])
        blocked.change_world(now="2030-01-02T00:05:00Z", plans=[_capacity_plan(20)])
        _tick_lane(blocked)
        assert posts(blocked) == [], f"unexpected post for {overrides}"

        # Cannot arm while ineligible either (then becoming eligible + healthy stays silent).
        unarmed = await _capacity_run(make_run, plans=[_capacity_plan(90)], **overrides)
        _tick_lane(unarmed)
        if "lane" in overrides or "held" in overrides or "cells" in overrides:
            with unarmed.store.update("make eligible") as state:
                state["lane"]["paused"] = False
                state["lane"]["pauseReason"] = None
                state["lane"]["draining"] = False
                state["held"] = []
                state["cells"] = []
        if "issues" in overrides:
            unarmed.change_world(
                issues=[
                    {
                        "number": 101,
                        "labels": ["status:planned", "execution:bounded", "area:core"],
                        "assignees": [],
                        "openPrs": [],
                        "createdAt": "2030-01-01T09:00:00Z",
                    }
                ]
            )
        unarmed.change_world(now="2030-01-02T00:05:00Z", plans=[_capacity_plan(20)])
        _tick_lane(unarmed)
        assert posts(unarmed) == [], f"ineligible step wrongly armed for {overrides}"


async def test_plan_capacity_restored_answers_on_cell_register_and_keeps_foreman_lease(make_run):
    """cell-register answers plan-capacity-restored and clears armed state; a racing wake is
    still refused FOREMAN_BUSY while another foreman holds the lease."""
    run = await _capacity_run(make_run, plans=[_capacity_plan(90)])
    _tick_lane(run)
    run.change_world(now="2030-01-02T00:05:00Z", plans=[_capacity_plan(30)])
    _tick_lane(run)
    assert len(posts(run)) == 1
    restored = [e for e in run.state()["events"] if e["type"] == "plan-capacity-restored"]
    assert len(restored) == 1

    await run.take_lane("thread-foreman-a")
    racer = await run.call(
        "lane_wait", consumer="foreman", timeout_ms=0, session="thread-foreman-b"
    )
    assert racer.error.code == "FOREMAN_BUSY"

    registered = await run.call(
        "cell_register",
        issues=[101],
        branch="feat/issue-101",
        route="opus",
        session="thread-foreman-a",
    )
    assert registered.success, registered.error
    restored = [e for e in run.state()["events"] if e["type"] == "plan-capacity-restored"]
    assert restored[0]["open"] is False
    assert restored[0]["resolution"]["by"] == "cell-register"

    # A cell-register racing ahead of the recovery tick clears armed planCapacity so the next
    # tick emits no spurious plan-capacity-restored event even while a second seat and issue wait.
    racing = await _capacity_run(
        make_run,
        plans=[_capacity_plan(90)],
        dials={"cells.max": 2, "plans.ceiling": 85},
        issues=[
            {
                "number": 101,
                "labels": ["status:planned", "execution:bounded", "area:core"],
                "assignees": [],
                "openPrs": [],
                "createdAt": "2030-01-01T09:00:00Z",
            },
            {
                "number": 102,
                "labels": ["status:planned", "execution:bounded", "area:core"],
                "assignees": [],
                "openPrs": [],
                "createdAt": "2030-01-01T10:00:00Z",
            },
        ],
    )
    _tick_lane(racing)
    assert racing.state()["lane"]["planCapacity"]["blocked"] is True
    racing.change_world(now="2030-01-02T00:05:00Z", plans=[_capacity_plan(30)])
    await racing.take_lane("thread-foreman-c")
    reg = await racing.call(
        "cell_register",
        issues=[101],
        branch="feat/issue-101-race",
        route="opus",
        session="thread-foreman-c",
    )
    assert reg.success, reg.error
    assert racing.state()["lane"]["planCapacity"]["blocked"] is False
    _tick_lane(racing)
    assert posts(racing) == []


async def test_plan_capacity_throttles_empty_backlog_reads_outside_state_lock(
    make_run, monkeypatch
):
    """lushly-dev/afd#5010: backlog probes run outside state.lock and throttle repeated empty
    reads within the cooldown window instead of hitting GitHub on every 5 s lane tick."""
    from botcore_factory import lane as lane_module

    run = await _capacity_run(make_run, plans=[_capacity_plan(90)], issues=[])
    calls: list[bool] = []
    real_read_backlog = lane_module.read_backlog

    def spy_read_backlog(factory, *args, **kwargs):
        calls.append(factory.store.lock_path.exists())
        return real_read_backlog(factory, *args, **kwargs)

    monkeypatch.setattr(lane_module, "read_backlog", spy_read_backlog)

    # Four consecutive ticks within 60 s read the empty backlog only once, without holding the lock.
    for second in (0, 5, 10, 15):
        run.change_world(now=f"2030-01-02T00:00:{second:02d}Z")
        _tick_lane(run)
    assert calls == [False]

    # After the 60 s cooldown passes, one new probe is allowed.
    run.change_world(now="2030-01-02T00:01:05Z")
    _tick_lane(run)
    assert calls == [False, False]


async def test_plan_capacity_stale_unreadable_and_partly_stale_readings_cannot_arm(make_run):
    """Unarmed stale, unreadable, or partly-stale allowed-plan readings cannot arm the tracker."""
    cases = [
        [_capacity_plan(90, stale="its cache is 2 hours old")],
        [],
        [
            _capacity_plan(90, plan_id="plan-a", provider="anthropic"),
            _capacity_plan(10, plan_id="plan-b", provider="anthropic", stale="cache old"),
        ],
    ]
    for initial_plans in cases:
        run = await _capacity_run(make_run, plans=initial_plans)
        _tick_lane(run)
        assert not (run.state()["lane"].get("planCapacity") or {}).get("blocked")
        run.change_world(
            now="2030-01-02T00:05:00Z",
            plans=[
                _capacity_plan(90, plan_id="plan-a", provider="anthropic"),
                _capacity_plan(10, plan_id="plan-b", provider="anthropic"),
            ],
        )
        _tick_lane(run)
        assert posts(run) == [], f"initial plans wrongly armed: {initial_plans}"


async def test_plan_capacity_treats_memory_read_oserror_as_unknown(make_run):
    """A host memory read raising OSError/ValueError is treated as unknown without failing the
    lane or clearing an armed transition."""
    from botcore_factory.lane import step as lane_step

    run = await _capacity_run(make_run, plans=[_capacity_plan(90)])
    _tick_lane(run)
    assert run.state()["lane"]["planCapacity"]["blocked"] is True

    run.change_world(now="2030-01-02T00:05:00Z", plans=[_capacity_plan(30)])
    factory = run.factory()

    class BrokenMemory:
        def __getattr__(self, name):
            return getattr(factory.world.machine, name)

        def free_memory_gb(self) -> float:
            raise OSError("meminfo unreadable")

    broken = dataclasses.replace(
        factory, world=dataclasses.replace(factory.world, machine=BrokenMemory())
    )
    lane_step(broken)
    assert run.state()["lane"]["paused"] is False
    assert run.state()["lane"]["planCapacity"]["blocked"] is True
    assert [e["type"] for e in run.state()["events"]] == ["queue-empty"]


async def test_plan_capacity_restored_works_in_trunk_mode(make_run):
    """step() runs plan-capacity tracking in trunk mode through the same post-step path."""
    from botcore_factory.lane import step as lane_step

    run = await _capacity_run(
        make_run,
        plans=[_capacity_plan(90)],
        trunk={"main": "a" * 40, "green": "a" * 40},
    )
    assert run.factory().trunk_mode is True

    lane_step(run.factory())
    assert run.state()["lane"]["planCapacity"]["blocked"] is True

    run.change_world(now="2030-01-02T00:05:00Z", plans=[_capacity_plan(30)])
    lane_step(run.factory())
    assert run.state()["lane"]["planCapacity"]["blocked"] is False
    assert [e["type"] for e in run.state()["events"]] == ["queue-empty", "plan-capacity-restored"]
