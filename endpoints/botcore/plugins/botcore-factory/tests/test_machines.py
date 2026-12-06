"""Choosing the lane host: probing, listing by record age, and moving safely."""

from __future__ import annotations

import pytest

ISSUE = {"assignees": [], "openPrs": [], "createdAt": "2030-01-01T12:00:00Z"}
OFFLINE = {
    "now": "2030-01-02T12:00:00Z",
    "issues": [
        {"number": 104, "labels": ["status:in-progress", "execution:bounded"], **ISSUE},
        {"number": 105, "labels": ["status:in-progress", "execution:bounded"], **ISSUE},
    ],
}


async def test_a_probe_publishes_this_machine_s_readiness_and_keeps_its_measurements(make_run):
    run = make_run()
    record = (await run.call("lane_host_probe")).data["record"]
    assert (record["id"], record["cores"], record["memoryGb"], record["missing"]) == (
        "workstation",
        16,
        64,
        [],
    )
    assert (record["measured"], record["suggestedSlots"]) == (True, 4)
    assert record["probedAt"] == "2030-01-01T00:00:00Z"
    published = run.world_data()["machines"][0]
    assert published["id"] == "workstation" and published["probedAt"] == record["probedAt"]


ALIAS = "host-1a2b3c4d"


async def test_a_probe_moves_this_machine_s_record_and_the_lane_host_to_its_alias(make_run):
    # Before aliases the record and FACTORY_LANE_HOST held the machine's own name.
    run = make_run(machineAlias=ALIAS, laneHost="workstation")
    before = (await run.call("lane_status")).data["host"]
    assert before == {"id": ALIAS, "isLaneHost": True, "laneHost": "workstation"}
    result = (await run.call("lane_host_probe")).data
    record = result["record"]
    assert record["id"] == ALIAS and record["name"] == "Workstation"  # a display name stays
    assert (record["measured"], record["suggestedSlots"]) == (True, 4)  # measurements carry
    assert result["moved"] == {
        "records": ["workstation"],
        "laneHost": {"from": "workstation", "to": ALIAS},
    }
    world = run.world_data()
    assert [m["id"] for m in world["machines"]] == ["mini", "laptop", ALIAS]
    assert world["laneHost"] == ALIAS
    after = (await run.call("lane_status")).data["host"]
    assert after == {"id": ALIAS, "isLaneHost": True, "laneHost": ALIAS}
    # A second probe has nothing left to move.
    again = await run.call("lane_host_probe")
    assert again.success, again.error
    assert "moved" not in again.data


async def test_a_record_s_name_that_was_only_its_host_name_is_not_carried_over(make_run):
    machines = [
        {"id": "workstation", "name": "workstation", "cores": 16, "memoryGb": 64, "freeDiskGb": 500}
    ]
    run = make_run(machineAlias=ALIAS, machines=machines)
    record = (await run.call("lane_host_probe")).data["record"]
    assert record["name"] == ALIAS
    assert "workstation" not in str(run.world_data()["machines"])


async def test_a_probe_leaves_another_machine_s_lane_host_alone(make_run):
    run = make_run(machineAlias=ALIAS, laneHost="mini")
    result = (await run.call("lane_host_probe")).data
    assert result["moved"] == {"records": ["workstation"]}
    assert run.world_data()["laneHost"] == "mini"
    status = (await run.call("lane_status")).data["host"]
    assert status["isLaneHost"] is False


async def test_a_probe_moves_the_lane_host_off_an_alias_the_machine_replaced(make_run):
    machines = [{"id": "host-0ld0ld00", "cores": 16, "memoryGb": 64, "freeDiskGb": 500}]
    run = make_run(
        machineAlias=ALIAS,
        previousAliases=["host-0ld0ld00"],
        laneHost="host-0ld0ld00",
        machines=machines,
    )
    assert (await run.call("lane_status")).data["host"]["isLaneHost"] is True
    result = (await run.call("lane_host_probe")).data
    assert result["moved"] == {
        "laneHost": {"from": "host-0ld0ld00", "to": ALIAS},
        "records": ["host-0ld0ld00"],
    }
    world = run.world_data()
    assert [m["id"] for m in world["machines"]] == [ALIAS]
    # Moved over, the old alias is forgotten: another machine may take it.
    assert "previousAliases" not in world


async def test_an_old_alias_another_machine_now_holds_is_not_this_machine_s(make_run):
    # mini once went by "host-0ld0ld00"; it probed since, so that alias is free, and the
    # workstation took it. mini no longer answers to it.
    machines = [{"id": "host-0ld0ld00", "cores": 16, "memoryGb": 64, "freeDiskGb": 500}]
    run = make_run(
        thisMachine="mini",
        machineAlias="host-m1n1m1n1",
        previousAliases=["host-0ld0ld00"],
        machines=machines,
    )
    assert (await run.call("lane_host_probe")).success  # forgets host-0ld0ld00 ...
    run.change_world(laneHost="host-0ld0ld00")  # ... which the workstation now holds
    status = (await run.call("lane_status")).data["host"]
    assert status["isLaneHost"] is False
    again = (await run.call("lane_host_probe")).data
    assert "moved" not in again and run.world_data()["laneHost"] == "host-0ld0ld00"


async def test_a_probe_rewrites_the_lane_host_before_it_deletes_the_old_record(make_run):
    run = make_run(
        machineAlias=ALIAS, laneHost="workstation", outcomes={"deleteHostRecord": "fail"}
    )
    assert not (await run.call("lane_host_probe")).success
    world = run.world_data()
    assert world["laneHost"] == ALIAS  # never naming a record that is already gone
    assert {m["id"] for m in world["machines"]} >= {"workstation", ALIAS}


async def test_an_offline_host_is_recovered_onto_this_machine_under_its_alias(make_run):
    run = make_run("host-offline", **OFFLINE, machineAlias=ALIAS)
    assert (await run.call("lane_host_probe")).success  # mini's record moves to its alias
    assert run.world_data()["laneHost"] == "workstation"  # another machine's, left alone
    data = (await run.call("lane_host_set", id=ALIAS, recover=True)).data
    assert data["rebuilt"] == {"queue": 2, "claims": 2}
    status = (await run.call("lane_status")).data
    assert status["host"] == {"id": ALIAS, "isLaneHost": True, "laneHost": ALIAS}


async def test_setting_this_machine_s_alias_over_its_old_name_is_a_rename(make_run):
    run = make_run("running", machineAlias=ALIAS)
    assert (await run.call("lane_host_probe")).success
    run.change_world(laneHost="workstation")  # as if set before the probe
    result = await run.call("lane_host_set", id=ALIAS)
    assert result.success, result.error  # not LANE_BUSY, though the lane is busy
    assert result.data == {"host": {"id": ALIAS}, "previous": "workstation"}
    assert not run.state()["lane"].get("draining")
    # Never back to the host name, even with a record still under it: a move, refused while
    # the lane is busy.
    machines = run.world_data()["machines"]
    run.change_world(machines=[*machines, {**machines[-1], "id": "workstation"}])
    back = await run.call("lane_host_set", id="workstation")
    assert back.error.code == "LANE_BUSY" and run.world_data()["laneHost"] == ALIAS


async def test_a_probe_names_what_a_machine_lacks(make_run):
    run = make_run(thisMachine="laptop")
    missing = (await run.call("lane_host_probe")).data["record"]["missing"]
    assert missing == ["gh sign-in"]


async def test_a_probe_names_each_owner_token_file_left_on_the_machine(make_run):
    # #4175: the owner keeps the gateway's owner token in a password manager. A file holding
    # it, or an install's or import's copy, makes the machine unfit to host the lane.
    files = ["~/.config/factory-gateway/owner.token", "~/.config/factory-gateway/owner.token.prev"]
    run = make_run(host={"ownerTokenFiles": files})
    missing = (await run.call("lane_host_probe")).data["record"]["missing"]
    assert missing == [f"the owner token off disk ({name} holds one)" for name in files]
    unlisted = make_run(host={"ownerTokenFiles": ["~/.config/factory-gateway"]})
    missing = (await unlisted.call("lane_host_probe")).data["record"]["missing"]
    assert missing == ["the owner token off disk (~/.config/factory-gateway cannot be listed)"]
    refused = await run.call("lane_host_set", id="workstation")
    assert not refused.success and refused.error.code == "HOST_NOT_READY"
    assert "~/.config/factory-gateway/owner.token holds one" in refused.error.message


async def test_the_list_decides_reachable_by_a_record_s_age(make_run):
    run = make_run("host-offline", **OFFLINE)
    machines = (await run.call("lane_host_list")).data["machines"]
    assert [(m["id"], m["reachable"], m["ready"]) for m in machines] == [
        ("workstation", False, False),
        ("mini", True, True),
    ]


@pytest.mark.parametrize(
    "arguments,code,hint",
    [
        ({"id": "no-such-machine"}, "NOT_FOUND", "lane-host-list"),
        ({"id": "laptop"}, "HOST_NOT_READY", "lane-host-probe"),
        ({"id": "mini", "drain": True, "recover": True}, "VALIDATION_ERROR", "drain"),
    ],
)
async def test_a_move_is_refused_with_the_way_forward(make_run, arguments, code, hint):
    run = make_run()
    before = run.snapshot()
    result = await run.call("lane_host_set", **arguments)
    assert result.error.code == code and hint in result.error.suggestion
    assert run.snapshot() == before


async def test_a_first_host_is_set_for_every_machine(make_run):
    run = make_run()
    data = (await run.call("lane_host_set", id="workstation")).data
    assert data == {"host": {"id": "workstation"}, "previous": None}
    assert run.world_data()["laneHost"] == "workstation"
    same = (await run.call("lane_host_set", id="workstation")).data
    assert same["previous"] == "workstation"


async def test_a_busy_lane_moves_only_by_draining(make_run):
    run = make_run("running")
    busy = await run.call("lane_host_set", id="mini")
    assert busy.error.code == "LANE_BUSY" and "drain" in busy.error.suggestion
    data = (await run.call("lane_host_set", id="mini", drain=True)).data
    assert data == {"host": {"id": "workstation"}, "draining": True, "moveTo": "mini"}
    assert run.world_data()["laneHost"] == "workstation"
    assert run.state()["lane"]["drainTo"] == "mini"


async def test_a_drain_off_the_lane_host_is_refused_and_writes_nothing(make_run):
    """#3937: only the lane on the current host acts on a drain, so elsewhere it never moves."""
    run = make_run(
        thisMachine="laptop",
        laneHost="workstation",
        originQueueRefs=[{"branch": "feat/export-csv", "head": "b2c3d4e"}],
    )
    before = run.snapshot()
    refused = await run.call("lane_host_set", id="mini", drain=True)
    assert refused.error.code == "NOT_LANE_HOST"
    assert "on workstation" in refused.error.suggestion
    assert run.snapshot() == before
    assert not run.state()["lane"].get("draining")


async def test_a_drain_off_the_lane_host_refuses_even_when_it_looks_idle_here(make_run):
    """This machine's store cannot tell whether the lane elsewhere is busy, so a drain from here
    never moves the host at once (#3937)."""
    run = make_run(thisMachine="laptop", laneHost="workstation")
    before = run.snapshot()
    refused = await run.call("lane_host_set", id="mini", drain=True)
    assert refused.error.code == "NOT_LANE_HOST"
    assert run.snapshot() == before
    assert run.world_data()["laneHost"] == "workstation"


async def test_a_drain_toward_an_offline_host_s_replacement_points_to_recover(make_run):
    """A drain cannot run on an unreachable lane host, so the refusal names recover instead."""
    run = make_run("host-offline", **OFFLINE)
    before = run.snapshot()
    refused = await run.call("lane_host_set", id="mini", drain=True)
    assert refused.error.code == "NOT_LANE_HOST"
    assert "recover" in refused.error.suggestion
    assert run.snapshot() == before


async def test_an_offline_host_is_replaced_by_recovering_from_origin_and_github(make_run):
    run = make_run("host-offline", **OFFLINE)
    busy = await run.call("lane_host_set", id="mini")
    assert busy.error.code == "LANE_BUSY" and "recover" in busy.error.suggestion
    data = (await run.call("lane_host_set", id="mini", recover=True)).data
    assert data["rebuilt"] == {"queue": 2, "claims": 2}
    state = run.state()
    assert [(e["branch"], e["head"]) for e in state["queue"]] == [
        ("feat/export-csv", "b2c3d4e"),
        ("fix/retry-backoff", "c3d4e5f"),
    ]
    assert {(c["branch"], tuple(c["issues"]), c["state"]) for c in state["cells"]} == {
        ("feat/export-csv", (104,), "queued"),
        ("fix/retry-backoff", (105,), "queued"),
    }
    status = (await run.call("lane_status")).data
    assert status["host"] == {"id": "mini", "isLaneHost": True, "laneHost": "mini"}


async def test_dropped_queue_work_is_not_recovered_and_does_not_block_an_idle_move(make_run):
    run = make_run("running")
    with run.store.update("one queued cell") as state:
        state["queue"] = [{"branch": "fix/parser-empty-input", "head": "a1b2c3d"}]
        state["held"] = []
        state["cells"] = [c for c in state["cells"] if c["branch"] == "fix/parser-empty-input"]
    run.change_world(originQueueRefs=[{"branch": "fix/parser-empty-input", "head": "a1b2c3d"}])
    assert (
        await run.call("lane_drop", branch="fix/parser-empty-input", reason="Abandoned")
    ).success
    assert run.world_data()["originQueueRefs"] == []
    assert (await run.call("lane_stop")).success
    assert (await run.call("lane_host_set", id="mini")).success
    recovered = await run.call("lane_host_set", id="workstation", recover=True)
    assert recovered.data["rebuilt"]["queue"] == 0


async def test_a_merged_queue_ref_does_not_block_an_idle_host_move(make_run):
    from botcore_factory.lane import step

    run = make_run("running", originQueueRefs=[{"branch": "feat/export-csv", "head": "b2c3d4e"}])
    with run.store.update("one queued cell") as state:
        state["queue"] = state["queue"][:1]
        state["held"] = []
        state["cells"] = [c for c in state["cells"] if c["branch"] == "feat/export-csv"]
    for _ in range(3):
        step(run.factory())
    assert run.world_data()["originQueueRefs"] == []
    assert (await run.call("lane_stop")).success
    assert (await run.call("lane_host_set", id="mini")).success


def test_a_newer_queue_ref_cannot_be_deleted_by_an_older_attempt(make_run):
    from botcore_factory.world import WorldError

    run = make_run(originQueueRefs=[{"branch": "fix/a", "head": "new"}])
    with pytest.raises(WorldError, match="changed"):
        run.factory().world.git.delete_queue_ref("fix/a", "old")
    assert run.world_data()["originQueueRefs"] == [{"branch": "fix/a", "head": "new"}]
