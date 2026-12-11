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


def _trusting_owner(tmp_path):
    """The example repository with a trusted-author list naming only example-owner."""
    import json

    from conftest import example_repository

    target = example_repository(tmp_path / "with-list")
    adapter = (target / "botcore.toml").read_text(encoding="utf-8")
    adapter = adapter.replace(
        "[plugins.factory]\n", '[plugins.factory]\ntrusted_authors = "trusted-authors.json"\n', 1
    )
    (target / "botcore.toml").write_text(adapter, encoding="utf-8")
    listed = {
        "schemaVersion": 1,
        "issues": [{"kind": "user", "login": "example-owner", "id": 501}],
    }
    (target / "trusted-authors.json").write_text(json.dumps(listed), encoding="utf-8")
    return target


LABELS = ["status:in-progress", "execution:bounded"]
#: What the gateway's session route writes on a hand-off request, which ingest checks for.
SESSION_REQUEST = {"session": True, "gatewayRoute": "session", "machine": "laptop"}


def _published_sessions(*branches):
    """A hand-off status snapshot naming ``branches`` as sessions' cells, which recovery
    rebuilds as session cells."""
    return {
        "cells": [
            {"branch": b, "session": True, "state": "queued", "machine": "laptop"} for b in branches
        ]
    }


# An author is trusted by kind, login and account id together (#4168).
STRANGER = {"login": "example-stranger", "type": "User", "id": 777}
OWNER = {"login": "example-owner", "type": "User", "id": 501}


def _recovering(make_run, author_104=STRANGER, **more):
    """host-offline with #104 by ``author_104`` (no intake:accepted), #105 and #106 by others."""
    return make_run(
        "host-offline",
        now=OFFLINE["now"],
        issues=[
            {"number": 104, "labels": LABELS, "author": author_104, **ISSUE},
            {"number": 105, "labels": LABELS, "author": OWNER, **ISSUE},
            {"number": 106, "labels": ["status:triage"], "author": STRANGER, **ISSUE},
        ],
        **more,
    )


async def test_recovery_leaves_out_a_queued_branch_whose_acceptance_no_longer_stands(
    make_run, tmp_path
):
    """#4343: recovery rebuilds the queue from refs, so it judges each entry's issues again,
    as lane-enqueue would. Outside work the owner no longer accepts is not queued, and its
    queue ref goes, so no later recovery queues it again."""
    run = _recovering(make_run)
    host = run.host(target=_trusting_owner(tmp_path))
    data = (await run.call("lane_host_set", host=host, id="mini", recover=True)).data
    assert data["rebuilt"]["queue"] == 1
    [refused] = data["rebuilt"]["refused"]
    assert refused["branch"] == "feat/export-csv"
    assert "#104 is from outside account user example-stranger" in refused["reasons"][0]
    state = run.state()
    assert [e["branch"] for e in state["queue"]] == ["fix/retry-backoff"]
    cells = {c["branch"]: c["state"] for c in state["cells"]}
    assert cells == {"feat/export-csv": "working", "fix/retry-backoff": "queued"}
    assert [r["branch"] for r in run.world_data()["originQueueRefs"]] == ["fix/retry-backoff"]


async def test_recovery_judges_the_issues_a_pending_hand_off_and_an_open_pr_name(
    make_run, tmp_path
):
    """The ref may hold a newer head whose hand-off names an issue no claim does."""
    run = _recovering(
        make_run,
        author_104=OWNER,
        handoffInbox={
            "req-new": {
                "id": "req-new",
                "branch": "fix/retry-backoff",
                "head": "c3d4e5f",
                "issues": [106],
                **SESSION_REQUEST,
            }
        },
        handoffStatus=_published_sessions("fix/retry-backoff"),
        pullRequests=[{"number": 9, "branch": "feat/export-csv", "closes": [106]}],
        prs={"9": {"number": 9, "branch": "feat/export-csv", "state": "OPEN", "head": "b2c3d4e"}},
    )
    host = run.host(target=_trusting_owner(tmp_path))
    result = await run.call("lane_host_set", host=host, id="mini", recover=True)
    assert result.success, result.error
    data = result.data
    assert sorted(r["branch"] for r in data["rebuilt"]["refused"]) == [
        "feat/export-csv",
        "fix/retry-backoff",
    ]
    assert run.state()["queue"] == []


async def test_recovery_ignores_the_issues_of_a_request_ingest_would_drop(make_run, tmp_path):
    """#4673: recovery reads issues only from requests ingest would take with them. A session's
    request on a fleet cell's branch, or one without the session route, names issues ingest
    never judges, so they cannot make recovery refuse the branch's valid ref."""
    fleet = {"cells": [{"branch": "fix/retry-backoff", "issues": [105], "state": "queued"}]}
    for request in (
        SESSION_REQUEST,  # On fix/retry-backoff, a published fleet cell's branch.
        {"session": True, "gatewayRoute": "cell"},
        {**SESSION_REQUEST, "issues": [106, {"bad": 1}]},
    ):
        run = _recovering(
            make_run,
            author_104=OWNER,
            handoffStatus=fleet,
            handoffInbox={
                "req-x": {
                    "issues": [106],
                    **request,
                    "id": "req-x",
                    "branch": "fix/retry-backoff",
                    "head": "c3d4e5f",
                }
            },
        )
        host = run.host(target=_trusting_owner(tmp_path))
        result = await run.call("lane_host_set", host=host, id="mini", recover=True)
        assert result.success, result.error
        assert "refused" not in result.data["rebuilt"], request
        queued = {e["branch"]: e["issues"] for e in run.state()["queue"]}
        assert queued == {"feat/export-csv": [104], "fix/retry-backoff": [105]}, request
    # Known only by its claim, the branch may be a session's (sessions claim as cells do), so
    # an authenticated session request's issues are judged.
    request = {**SESSION_REQUEST, "id": "req-x", "branch": "fix/retry-backoff", "head": "c3d4e5f"}
    run = _recovering(
        make_run, author_104=OWNER, handoffInbox={"req-x": {**request, "issues": [106]}}
    )
    host = run.host(target=_trusting_owner(tmp_path))
    result = await run.call("lane_host_set", host=host, id="mini", recover=True)
    assert [r["branch"] for r in result.data["rebuilt"]["refused"]] == ["fix/retry-backoff"]


async def test_recovery_takes_a_refused_branch_s_pr_out_of_the_merge_queue(make_run, tmp_path):
    pr = {"number": 9, "branch": "feat/export-csv", "state": "OPEN", "head": "b2c3d4e"}
    queued = {**pr, "queue": {"state": "QUEUED", "position": 1, "groupHead": "f" * 7}}
    run = _recovering(
        make_run,
        pullRequests=[{"number": 9, "branch": "feat/export-csv", "closes": [104]}],
        prs={"9": queued},
        mergeQueue={"entries": [{"pr": 9}]},
    )
    host = run.host(target=_trusting_owner(tmp_path))
    assert (await run.call("lane_host_set", host=host, id="mini", recover=True)).success
    assert run.world_data()["dequeued"] == [{"pr": 9, "head": "b2c3d4e"}]


async def test_recovery_takes_a_refused_pr_off_auto_merge(make_run, tmp_path):
    """The gateway's pr-dequeue turns auto-merge off as well, so a refused branch's PR set to
    auto-merge is taken out as a queued one is, and its ref goes."""
    pr = {"number": 9, "branch": "feat/export-csv", "state": "OPEN", "head": "b2c3d4e"}
    run = _recovering(
        make_run,
        pullRequests=[{"number": 9, "branch": "feat/export-csv", "closes": [104]}],
        prs={"9": {**pr, "autoMerge": True}},
    )
    host = run.host(target=_trusting_owner(tmp_path))
    result = await run.call("lane_host_set", host=host, id="mini", recover=True)
    assert result.success, result.error
    assert "autoMerge" not in run.world_data()["prs"]["9"]
    assert [r["branch"] for r in run.world_data()["originQueueRefs"]] == ["fix/retry-backoff"]


async def test_recovery_changes_nothing_when_it_cannot_judge(make_run, tmp_path):
    """A failed read, or a trusted-authors list that cannot be read (which trusts no one and
    would refuse the owner's own work), stops the recovery with nothing changed."""
    target = _trusting_owner(tmp_path)
    unreadable = tmp_path / "unreadable"
    import shutil

    shutil.copytree(target, unreadable)
    (unreadable / "trusted-authors.json").write_text("{not json", encoding="utf-8")
    for more, where in (
        ({"outcomes": {"handoffInboxRead": "fail: origin did not answer"}}, target),
        ({}, unreadable),
    ):
        run = _recovering(make_run, author_104=OWNER, **more)
        before = run.state()
        result = await run.call(
            "lane_host_set", host=run.host(target=where), id="mini", recover=True
        )
        assert result.error.code == "READ_FAILED", result.error
        assert run.state() == before
        assert len(run.world_data()["originQueueRefs"]) == 2


async def test_recovery_gives_a_stale_local_cell_of_a_refused_branch_its_issues(make_run, tmp_path):
    """A local cell left from before keeps a list without the refused issue: the recovered
    cell, with every issue the branch may close, replaces it, so its next hand-off is judged."""
    run = _recovering(make_run)
    with run.store.update("stale cell") as state:
        state["cells"].append({"branch": "feat/export-csv", "issues": [105], "state": "working"})
    host = run.host(target=_trusting_owner(tmp_path))
    assert (await run.call("lane_host_set", host=host, id="mini", recover=True)).success
    [cell] = [c for c in run.state()["cells"] if c["branch"] == "feat/export-csv"]
    assert cell["issues"] == [104, 105]


async def test_recovery_judges_the_issues_local_and_published_cells_name(make_run, tmp_path):
    """A claim can lapse while a cell still names the branch's issue: recovery judges the
    lane host's own cells and the published snapshot's, fleet cells as well as sessions'."""
    target = _trusting_owner(tmp_path)
    run = _recovering(make_run, author_104=OWNER)
    with run.store.update("local cell") as state:
        state["cells"].append({"branch": "fix/retry-backoff", "issues": [106], "state": "working"})
    data = (
        await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    ).data
    assert [r["branch"] for r in data["rebuilt"]["refused"]] == ["fix/retry-backoff"]
    published = {"cells": [{"branch": "feat/export-csv", "issues": [106], "state": "queued"}]}
    run = _recovering(make_run, author_104=OWNER, handoffStatus=published)
    data = (
        await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    ).data
    assert [r["branch"] for r in data["rebuilt"]["refused"]] == ["feat/export-csv"]


async def test_recovery_keeps_the_issues_of_a_hand_off_for_the_head_it_queues(make_run, tmp_path):
    """A request for the head the ref holds is the one ingest would take: its issues stay
    on the queued entry, which the lane's closing references come from. A request for another
    head is superseded and judges nothing; a fork's PR of the same branch name is not the
    branch's."""
    request = {**SESSION_REQUEST, "issues": [106]}
    run = _recovering(
        make_run,
        author_104=OWNER,
        handoffStatus=_published_sessions("feat/export-csv", "fix/retry-backoff"),
        handoffInbox={
            "req-same": {
                **request,
                "id": "req-same",
                "branch": "feat/export-csv",
                "head": "b2c3d4e",
                "issues": [105],
            },
            "req-old": {
                **request,
                "id": "req-old",
                "branch": "fix/retry-backoff",
                "head": "a1a1a1a",
            },
        },
        pullRequests=[
            {"number": 9, "branch": "fix/retry-backoff", "closes": [106], "crossRepository": True}
        ],
        prs={"9": {"number": 9, "branch": "fix/retry-backoff", "state": "OPEN", "head": "f" * 7}},
    )
    host = run.host(target=_trusting_owner(tmp_path))
    result = await run.call("lane_host_set", host=host, id="mini", recover=True)
    assert result.success, result.error
    assert "refused" not in result.data["rebuilt"]
    issues = {e["branch"]: e["issues"] for e in run.state()["queue"]}
    assert issues == {"feat/export-csv": [104, 105], "fix/retry-backoff": [105]}


async def test_recovery_drops_a_refused_head_s_requests_and_judges_entries_already_queued(
    make_run, tmp_path
):
    """Once a refused ref is gone, its head's hand-off requests go too, so ingest cannot queue
    the head. An issue kept only on an entry already queued here is judged as well."""
    request = {"session": True, "branch": "feat/export-csv", "head": "b2c3d4e", "issues": [104]}
    run = _recovering(make_run, handoffInbox={"req-1": {**request, "id": "req-1"}})
    data = (
        await run.call(
            "lane_host_set",
            host=run.host(target=_trusting_owner(tmp_path)),
            id="mini",
            recover=True,
        )
    ).data
    assert [r["branch"] for r in data["rebuilt"]["refused"]] == ["feat/export-csv"]
    assert run.world_data()["handoffInbox"] == {}
    # An older head's request goes too; while the ref has to stay, every request stays, since
    # the next recovery reads the issues from them.
    older = {**request, "head": "a1a1a1a", "issues": []}
    for outcomes, left in (
        ({}, []),
        ({"deleteQueue": {"feat/export-csv": "fail: gateway refused"}}, ["req-0", "req-1"]),
    ):
        run = _recovering(
            make_run,
            handoffInbox={"req-1": {**request, "id": "req-1"}, "req-0": {**older, "id": "req-0"}},
            outcomes=outcomes,
        )
        host = run.host(target=_trusting_owner(tmp_path))
        assert (await run.call("lane_host_set", host=host, id="mini", recover=True)).success
        assert sorted(run.world_data()["handoffInbox"]) == left, outcomes
    run = _recovering(make_run, author_104=OWNER)
    with run.store.update("queued here") as state:
        state["queue"].append({"branch": "fix/retry-backoff", "head": "c3d4e5f", "issues": [106]})
    data = (
        await run.call(
            "lane_host_set",
            host=run.host(target=_trusting_owner(tmp_path)),
            id="mini",
            recover=True,
        )
    ).data
    assert [r["branch"] for r in data["rebuilt"]["refused"]] == ["fix/retry-backoff"]


SESSION_HEAD = "d" * 40


def _refused_session_branch(make_run, outcomes):
    """host-offline plus a session branch queued at SESSION_HEAD whose open PR closes #106
    (unaccepted) while its pending request names no issues."""
    return _recovering(
        make_run,
        originQueueRefs=[
            {"branch": "feat/export-csv", "head": "b2c3d4e"},
            {"branch": "fix/retry-backoff", "head": "c3d4e5f"},
            {"branch": "feat/session", "head": SESSION_HEAD},
        ],
        pullRequests=[{"number": 9, "branch": "feat/session", "closes": [106]}],
        prs={"9": {"number": 9, "branch": "feat/session", "state": "OPEN", "head": SESSION_HEAD}},
        handoffInbox={
            "req-s": {
                "id": "req-s",
                "session": True,
                "gatewayRoute": "session",
                "machine": "laptop",
                "branch": "feat/session",
                "head": SESSION_HEAD,
                "issues": [],
            }
        },
        outcomes=outcomes,
    )


async def test_recovery_keeps_a_refused_branch_s_requests_until_its_ref_goes(make_run, tmp_path):
    """#4343: the ref goes before the requests. While the ref stays, so do the requests, for the
    next recovery to read; a request the gateway will not delete after the ref has gone is
    named in the branch's reasons."""
    target = _trusting_owner(tmp_path)
    for outcomes, why in (
        (
            {"deleteQueue": {"feat/session": "fail: gateway refused"}},
            "its queue ref could not be deleted: gateway refused",
        ),
        (
            {"handoffInboxDelete": {"req-s": "fail: gateway refused"}},
            "hand-off req-s could not be deleted",
        ),
    ):
        run = _refused_session_branch(make_run, outcomes)
        host = run.host(target=target)
        result = await run.call("lane_host_set", host=host, id="mini", recover=True)
        assert result.success, result.error
        reasons = {r["branch"]: r["reasons"] for r in result.data["rebuilt"]["refused"]}
        assert any(why in r for r in reasons["feat/session"]), reasons
        assert list(run.world_data()["handoffInbox"]) == ["req-s"], outcomes
        refs = {r["branch"] for r in run.world_data()["originQueueRefs"]}
        assert ("feat/session" in refs) == ("deleteQueue" in outcomes), outcomes


async def test_recovery_keeps_a_hand_off_sent_while_it_reads(make_run, tmp_path, monkeypatch):
    """#4343: the inbox is read before the refs, and a refused branch's requests go only after
    its ref, so a hand-off sent during recovery, ref then request, is never deleted with the
    refused head's."""
    from botcore_factory.fixture_parts import FixtureGit

    run = _recovering(make_run)
    newer = {
        "id": "req-new",
        "session": True,
        "branch": "feat/export-csv",
        "head": "c" * 40,
        "issues": [105],
    }
    reads = FixtureGit.queue_refs

    def queue_refs(self):
        refs = reads(self)
        if "req-new" not in self.store.data.setdefault("handoffInbox", {}):
            self.store.data["handoffInbox"]["req-new"] = newer
            self.store.data["originQueueRefs"] = [
                {**r, "head": newer["head"]} if r["branch"] == newer["branch"] else r
                for r in self.store.data["originQueueRefs"]
            ]
            self.store.save()
        return refs

    monkeypatch.setattr(FixtureGit, "queue_refs", queue_refs)
    target = _trusting_owner(tmp_path)
    result = await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    assert result.success, result.error
    assert list(run.world_data()["handoffInbox"]) == ["req-new"]


async def test_recovery_judges_a_hand_off_sent_between_its_inbox_and_ref_reads(
    make_run, tmp_path, monkeypatch
):
    """#4343: the inbox is read again after the refs, so a hand-off whose ref and request both
    land between the first inbox read and the ref read is judged with its request's issues."""
    from botcore_factory.fixture_parts import FixtureGit

    run = _recovering(
        make_run, author_104=OWNER, handoffStatus=_published_sessions("fix/retry-backoff")
    )
    newer = {
        "id": "req-new",
        **SESSION_REQUEST,
        "branch": "fix/retry-backoff",
        "head": "e" * 40,
        "issues": [106],
    }
    reads = FixtureGit.queue_refs

    def queue_refs(self):
        if "req-new" not in self.store.data.setdefault("handoffInbox", {}):
            self.store.data["handoffInbox"]["req-new"] = newer
            self.store.data["originQueueRefs"] = [
                {**r, "head": newer["head"]} if r["branch"] == newer["branch"] else r
                for r in self.store.data["originQueueRefs"]
            ]
            self.store.save()
        return reads(self)

    monkeypatch.setattr(FixtureGit, "queue_refs", queue_refs)
    target = _trusting_owner(tmp_path)
    result = await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    assert result.success, result.error
    assert [r["branch"] for r in result.data["rebuilt"]["refused"]] == ["fix/retry-backoff"]


async def test_recovery_keeps_a_refused_ref_it_could_not_take_out_and_says_why(make_run, tmp_path):
    """A PR GitHub still holds queued, or a ref the gateway would not delete, keeps the ref
    for the next recovery to judge again; the recovery itself stands, with the reason."""
    pr = {"number": 9, "branch": "feat/export-csv", "state": "OPEN", "head": "b2c3d4e"}
    queued = {**pr, "queue": {"state": "QUEUED", "position": 1, "groupHead": "f" * 7}}
    target = _trusting_owner(tmp_path)
    for more, why in (
        (
            {
                "pullRequests": [{"number": 9, "branch": "feat/export-csv", "closes": [104]}],
                "prs": {"9": queued},
                "mergeQueue": {"entries": [{"pr": 9}]},
                "outcomes": {"dequeuePr": "gone"},
            },
            "PR #9 is still in GitHub's merge queue or set to auto-merge",
        ),
        (
            {
                "pullRequests": [
                    {"number": 9, "branch": "feat/export-csv", "closes": [104]},
                    {"number": 10, "branch": "feat/export-csv", "closes": []},
                ],
                "prs": {
                    "9": queued,
                    "10": {**pr, "number": 10, "autoMerge": True},
                },
                "mergeQueue": {"entries": [{"pr": 9}]},
                "outcomes": {"dequeuePr": "gone"},
            },
            # The first PR left in the queue does not stop the second being tried and named.
            "PR #10 is still in GitHub's merge queue or set to auto-merge",
        ),
        (
            {"outcomes": {"deleteQueue": {"feat/export-csv": "fail: gateway refused"}}},
            "its queue ref could not be deleted: gateway refused",
        ),
    ):
        run = _recovering(make_run, **more)
        result = await run.call(
            "lane_host_set", host=run.host(target=target), id="mini", recover=True
        )
        assert result.success, result.error
        [refused] = result.data["rebuilt"]["refused"]
        assert why in refused["reasons"][-1], refused
        assert [e["branch"] for e in run.state()["queue"]] == ["fix/retry-backoff"]
        assert len(run.world_data()["originQueueRefs"]) == 2


async def test_recovery_changes_nothing_on_origin_when_the_lane_host_write_fails(
    make_run, tmp_path
):
    """#4673: recovery takes refused refs out only once the lane host variable names this
    machine. A variable write that fails rolls the local state back, and origin, untouched,
    still holds every ref and request for the next try."""
    request = {**SESSION_REQUEST, "id": "req-1", "branch": "feat/export-csv", "head": "b2c3d4e"}
    run = _recovering(
        make_run,
        handoffInbox={"req-1": request},
        outcomes={"setVariable": {"FACTORY_LANE_HOST": "fail: gateway refused"}},
    )
    before = run.state()
    host = run.host(target=_trusting_owner(tmp_path))
    result = await run.call("lane_host_set", host=host, id="mini", recover=True)
    assert not result.success
    assert run.state() == before
    world = run.world_data()
    assert len(world["originQueueRefs"]) == 2
    assert list(world["handoffInbox"]) == ["req-1"]


async def test_recover_on_the_lane_host_retries_a_refused_ref_it_kept(make_run, tmp_path):
    """#4673: a refused ref recovery had to keep can be retried with recover on the host it
    moved to, which judges that head again and takes it out; the lane's own entries are left
    alone. Ingest holds the kept head meanwhile, so an empty-issue request cannot queue it.
    Only the lane host, whose store recorded the kept ref, retries it."""
    from botcore_factory import handoff

    target = _trusting_owner(tmp_path)
    run = _recovering(
        make_run,
        outcomes={"deleteQueue": {"feat/export-csv": "fail: gateway refused"}},
        handoffStatus=_published_sessions("feat/export-csv"),
    )
    first = await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    assert first.success, first.error
    assert run.state()["lane"]["keptRefs"] == [{"branch": "feat/export-csv", "head": "b2c3d4e"}]
    queued = run.state()["queue"]
    request = {**SESSION_REQUEST, "id": "req-k", "branch": "feat/export-csv", "head": "b2c3d4e"}
    run.change_world(handoffInbox={"req-k": {**request, "issues": []}})
    actions: list[str] = []
    with run.store.update("ingest") as state:
        handoff.ingest_inbox(run.factory(target), state, OFFLINE["now"], actions)
    assert run.state()["queue"] == queued
    assert any(a.startswith("held handoff req-k") for a in actions), actions
    run.change_world(outcomes={"deleteQueue": {"feat/export-csv": "ok"}})
    run.change_world(thisMachine="laptop")
    refused = await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    assert refused.error.code == "NOT_LANE_HOST", refused.error
    run.change_world(thisMachine="mini")
    again = await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    assert again.success, again.error
    assert [r["branch"] for r in again.data["retried"]["refused"]] == ["feat/export-csv"]
    assert [r["branch"] for r in run.world_data()["originQueueRefs"]] == ["fix/retry-backoff"]
    assert run.state()["queue"] == queued
    assert run.state()["lane"]["keptRefs"] == []
    # Nothing kept: nothing to judge, and nothing changes.
    last = await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    assert last.data["retried"] == {"judged": 0}


async def test_recover_names_a_kept_ref_it_now_accepts(make_run, tmp_path):
    """#4673: a kept head the owner has since accepted is released, not dropped, and named:
    ingest takes a request still pending for it, and without one it is handed off again."""
    target = _trusting_owner(tmp_path)
    run = _recovering(
        make_run, outcomes={"deleteQueue": {"feat/export-csv": "fail: gateway refused"}}
    )
    assert (
        await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    ).success
    issues = [
        {**i, "author": OWNER} if i["number"] == 104 else i for i in run.world_data()["issues"]
    ]
    run.change_world(issues=issues, outcomes={"deleteQueue": {"feat/export-csv": "ok"}})
    again = await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    assert again.data["retried"] == {"judged": 1, "released": ["feat/export-csv"]}
    assert run.state()["lane"]["keptRefs"] == []
    assert len(run.world_data()["originQueueRefs"]) == 2


async def test_recover_retries_only_the_head_it_kept(make_run, tmp_path):
    """#4673: once a newer hand-off has moved the ref, the head the recovery kept is gone: the
    retry judges nothing, so the newer head, perhaps naming fewer issues, is left to ingest."""
    target = _trusting_owner(tmp_path)
    run = _recovering(
        make_run, outcomes={"deleteQueue": {"feat/export-csv": "fail: gateway refused"}}
    )
    assert (
        await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    ).success
    refs = [
        {**r, "head": "e" * 40} if r["branch"] == "feat/export-csv" else r
        for r in run.world_data()["originQueueRefs"]
    ]
    run.change_world(originQueueRefs=refs, outcomes={"deleteQueue": {"feat/export-csv": "ok"}})
    again = await run.call("lane_host_set", host=run.host(target=target), id="mini", recover=True)
    assert again.data["retried"] == {"judged": 0}
    assert run.world_data()["originQueueRefs"] == refs


async def test_ingest_judges_a_request_for_a_head_recovery_queued_without_it(make_run, tmp_path):
    """#4673: a recovery between a sender's queue ref and its request queues the head without
    the request's issues. Ingest judges the issues the request adds, with the entry's: refused,
    the entry and its ref go, as for any refused hand-off; accepted, they join the entry."""
    from botcore_factory import handoff

    target = _trusting_owner(tmp_path)
    for issues, queued in (
        ([104, 106], {"feat/export-csv": [104]}),
        ([104], {"feat/export-csv": [104], "fix/retry-backoff": [104, 105]}),
    ):
        run = _recovering(
            make_run, author_104=OWNER, handoffStatus=_published_sessions("fix/retry-backoff")
        )
        host = run.host(target=target)
        assert (await run.call("lane_host_set", host=host, id="mini", recover=True)).success
        late = {**SESSION_REQUEST, "id": "req-late", "branch": "fix/retry-backoff"}
        run.change_world(handoffInbox={"req-late": {**late, "head": "c3d4e5f", "issues": issues}})
        actions: list[str] = []
        with run.store.update("ingest") as state:
            handoff.ingest_inbox(run.factory(target), state, OFFLINE["now"], actions)
        got = {e["branch"]: sorted(e["issues"]) for e in run.state()["queue"]}
        assert got == queued, actions
        refs = sorted(r["branch"] for r in run.world_data()["originQueueRefs"])
        assert refs == sorted(queued), actions
        assert run.world_data()["handoffInbox"] == {}, actions
