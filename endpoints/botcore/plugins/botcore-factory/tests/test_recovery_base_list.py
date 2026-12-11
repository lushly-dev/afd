"""#4164: lane-host recovery judges a queue by the base's trusted-author list, never the
checkout's, and a base it cannot fetch stops it with nothing changed."""

from __future__ import annotations

import json

from test_machines import OWNER, _recovering, _trusting_owner


async def test_recovery_stops_when_it_cannot_fetch_the_base(make_run, tmp_path):
    """Unfetched, the base's list judges nothing: no ref is dropped as outside work."""
    run = _recovering(make_run, author_104=OWNER, outcomes={"fetch": "fail: origin unreachable"})
    before = run.state()
    result = await run.call(
        "lane_host_set", host=run.host(target=_trusting_owner(tmp_path)), id="mini", recover=True
    )
    assert result.error.code == "READ_FAILED", result.error
    assert "origin unreachable" in result.error.message
    assert "check the network and origin" in result.error.suggestion
    assert run.state() == before
    assert len(run.world_data()["originQueueRefs"]) == 2


async def test_recovery_judges_by_the_base_s_list_not_the_checkout_s(make_run, tmp_path):
    """A checkout whose list also names the stranger still refuses the stranger's #104: the
    base's list names only the owner."""
    target = _trusting_owner(tmp_path)
    base = {
        name: (target / name).read_text(encoding="utf-8")
        for name in ("botcore.toml", "trusted-authors.json")
    }
    listed = json.loads(base["trusted-authors.json"])
    listed["issues"].append({"kind": "user", "login": "example-stranger", "id": 777})
    (target / "trusted-authors.json").write_text(json.dumps(listed), encoding="utf-8")
    run = _recovering(make_run, baseFiles=base)
    data = (
        await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    ).data
    [refused] = data["rebuilt"]["refused"]
    assert refused["branch"] == "feat/export-csv"
    assert "#104 is from outside account user example-stranger" in refused["reasons"][0]
    assert "(judged by the trusted-author list on main at " in refused["reasons"][0]


async def test_recover_on_the_lane_host_stops_when_it_cannot_fetch_the_base(make_run, tmp_path):
    """Retrying a kept ref judges it by the base's list too: unfetched, it keeps the ref."""
    from test_machines import _published_sessions

    target = _trusting_owner(tmp_path)
    run = _recovering(
        make_run,
        outcomes={"deleteQueue": {"feat/export-csv": "fail: gateway refused"}},
        handoffStatus=_published_sessions("feat/export-csv"),
    )
    first = await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    assert first.success, first.error
    kept = [{"branch": "feat/export-csv", "head": "b2c3d4e"}]
    assert run.state()["lane"]["keptRefs"] == kept
    refs = run.world_data()["originQueueRefs"]
    run.change_world(
        outcomes={"deleteQueue": {"feat/export-csv": "ok"}, "fetch": "fail: origin unreachable"}
    )
    again = await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    assert again.error.code == "READ_FAILED", again.error
    assert "check the network and origin" in again.error.suggestion
    assert run.state()["lane"]["keptRefs"] == kept
    assert run.world_data()["originQueueRefs"] == refs
