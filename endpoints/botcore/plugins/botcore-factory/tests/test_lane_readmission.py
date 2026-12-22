"""Run 26, ev-107. Only the GitHub and git ports are fixtures, including after a restart."""

from __future__ import annotations

import pytest

from botcore_factory.fixture_parts import FixtureGitHub
from botcore_factory.lane import step
from botcore_factory.lane_process import resume, run_loop
from botcore_factory.world import GatewayError, WorldError

BRANCH = "t3/align-memory-selection"
HEAD = "aa3829043eb34dfefb9788e0390a7420117d833e"
INPUT = "f" * 40
GROUP = "b4973a6b1ceecb8f2019e64db66420ee8254c0a9"
AT = "2026-12-15T21:26:00Z"
PG = "Umbel backends (ubuntu-latest, PostgreSQL 19)"
TEST = "state_authority::fence_retry_bounds_lock_wait_to_verify_deadline"
LOG = f"""test {TEST} ... FAILED
---- {TEST} stdout ----
thread '{TEST}' (44120) panicked at store-postgres/tests/it/state_authority.rs:1363:5:
retry lock wait must be bounded by 2s verify deadline, not 4-5s lock_timeout (elapsed=3.377592s)
failures:
    {TEST}
test result: FAILED. 310 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out; finished in 16.1s
error: test failed, to rerun pass `-p umbel-store-postgres --test it`
error: 1 target failed:
##[error]Process completed with exit code 101."""
VERDICT = """FAILED Umbel: failure https://github.com/lushly-dev/afd/actions/runs/49638259577
##[error]Process completed with exit code 1."""


def failed(run, workflow, job, name, step_name):
    return dict(
        id=run,
        name=workflow,
        conclusion="failure",
        event="merge_group",
        head=GROUP,
        jobs=[dict(id=job, name=name, conclusion="failure", steps=[step_name])],
    )


@pytest.fixture
def lane(make_run):
    run = make_run("fresh", repository="lushly-dev/afd", laneHost="workstation", now=AT)
    run.change_world(
        main={"head": "a" * 40},
        mergeQueue={"required": True},
        prs={
            "5296": dict(
                branch=BRANCH,
                state="OPEN",
                head=HEAD,
                removedCommit=GROUP,
                removedAt=AT,
                removalReason="failed_checks",
            )
        },
        pullRequests=[dict(number=5296, branch=BRANCH, base="main")],
        requiredChecks=["ci-ok", "author"],
        mainChecks={
            HEAD: {"ci-ok": "success", "author": "success"},
            GROUP: {
                PG: "failure",
                PG.replace("19", "16"): "success",
                PG.replace("19", "18"): "success",
                "workflow: Umbel": "failure",
                "ci-ok": "failure",
                "workflow: CI verdict": "failure",
            },
        },
        reviews={
            INPUT: dict(
                head=INPUT,
                branch=BRANCH,
                verdict="pass",
                lanes=[{"lane": "general", "verdict": "pass"}],
            )
        },
        failedRuns={
            GROUP: [
                failed(49638259577, "Umbel", 152878136321, PG, "Test"),
                failed(
                    49638259370,
                    "CI verdict",
                    152877770013,
                    "ci-ok",
                    "Wait for the head commit's workflows",
                ),
            ]
        },
        jobLogs={"152878136321": LOG, "152877770013": VERDICT},
    )
    detail = f"ci-ok failed on {GROUP}, the commit the merge queue built for PR 5296"
    with run.store.update("historical ejection") as state:
        state["cells"] = [
            dict(
                branch=BRANCH,
                head=INPUT,
                issues=[],
                session=True,
                state="ejected",
                pushedHead=HEAD,
                ejections=1,
                lastEjection=dict(cause="ci-failed", attempt=2, at=AT),
            )
        ]
        state["events"] = [
            dict(
                id="ev-107",
                type="ejected",
                open=True,
                branch=BRANCH,
                at=AT,
                reason="ci-failed",
                detail=detail,
                lines=[detail],
            )
        ]
    common = dict(branch=BRANCH, attempt=2, runId="run-26", at=AT)
    run.store.append_record(dict(common, kind="enqueued", head=INPUT, issues=[]))
    run.store.append_record(
        dict(common, kind="validated", head=HEAD, outcome="passed", base="a" * 40)
    )
    run.store.append_record(
        dict(common, kind="ejected", head=INPUT, cause="ci-failed", detail=detail)
    )
    return run


def factory(run):
    f = run.factory()
    f.config = f.config.model_copy(update={"review_source": "gateway"})
    return f


def retry(run, event="ev-107"):
    return run_loop(factory(run), steps=1, poll=0, readmit_event=event)["readmission"]


def test_readmission_tracks_the_same_attempt_through_landing(lane):
    receipt = retry(lane)
    assert receipt["outcome"] == "queued"
    assert receipt["sourceEvent"] == "ev-107" and receipt["originalRun"] == "run-26"
    assert (receipt["attempt"], receipt["pr"], receipt["head"]) == (2, 5296, HEAD)
    assert receipt["flake"] == "#4647" and receipt["group"] == GROUP
    assert receipt in lane.state()["events"]
    assert not lane.state()["events"][0]["open"]
    assert lane.state()["queue"][0]["state"] == "merge-queued"
    assert lane.world_data()["prs"]["5296"]["queuedHead"] == HEAD
    assert not lane.world_data().get("pushed")
    lane.change_world(mergeQueue={"outcomes": {BRANCH: "merge"}})
    resume(factory(lane))
    assert not lane.state()["queue"]
    assert any(r["kind"] == "merged" and r["attempt"] == 2 for r in lane.store.read_records())


def refused(lane):
    receipt = retry(lane)
    assert receipt["outcome"] == "refused" and receipt["detail"]
    assert lane.state()["events"][0]["open"]
    assert not lane.state()["queue"]
    assert not lane.world_data()["prs"]["5296"].get("queuedHead")
    assert not lane.state()["lane"].get("readmitted")


@pytest.mark.parametrize(
    "pr",
    [
        {"head": "a" * 40},
        {"state": "CLOSED"},
        {"state": "MERGED"},
        {"queue": {"state": "QUEUED"}},
        {"autoMerge": True},
        {"removedCommit": "b" * 40},
        {"removalReason": "removed"},
        {"removedAt": ""},
        {"closes": [4540]},
        {"closesTruncated": True},
        {"foreignCloses": ["other/repo#1"]},
    ],
)
def test_pr_or_queue_drift(lane, pr):
    lane.change_world(prs={"5296": pr})
    refused(lane)


@pytest.mark.parametrize(
    "change",
    [
        {"pullRequests": [dict(number=5296, branch=BRANCH, base="release")]},
        {"pullRequests": []},
        {"mergeQueue": {"required": False}},
        {"mainChecks": {HEAD: {"author": "failure"}}},
        {"mainChecks": {HEAD: {"ci-ok": "pending"}}},
        {"mainChecks": {HEAD: {"ci-ok": "skipped"}}},
        {"requiredChecks": ["ci-ok", "missing"]},
        {"outcomes": {"checksByHead": {HEAD: "failure"}}},
        {"reviews": {INPUT: {"verdict": "fail"}}},
        {"reviews": {INPUT: {"lanes": [{"lane": "self", "verdict": "pass"}]}}},
        {"mainChecks": {GROUP: {"other": "failure"}}},
        {"mainChecks": {GROUP: {PG.replace("19", "16"): "cancelled"}}},
        {"outcomes": {"jobLog": "fail: logs expired"}},
        {"jobLogs": {"152877770013": VERDICT.replace("59577", "59576")}},
        {"jobLogs": {"152877770013": VERDICT + "\nFAILED other"}},
    ],
)
def test_missing_or_contradictory_evidence(lane, change):
    lane.change_world(**change)
    refused(lane)


@pytest.mark.parametrize(
    "log",
    [
        "",
        LOG.replace(TEST, "other_test"),
        LOG.replace("3.377592s", "2s"),
        LOG.replace("retry lock wait", "expected Busy"),
        LOG.split("error:")[0],
        LOG.replace("1 failed", "2 failed"),
        LOG + "\ntest another ... FAILED",
        LOG + "\nthread 'unrelated' panicked at other.rs:1:2:",
        LOG + "\nerror: compilation failed",
    ],
)
def test_only_the_documented_timing_panic(lane, log):
    lane.change_world(jobLogs={"152878136321": log})
    refused(lane)


@pytest.mark.parametrize("case", ["workflow", "job", "step", "pg18", "event", "sha", "missing"])
def test_rejects_mixed_or_unbound_runs(lane, case):
    runs = lane.world_data()["failedRuns"][GROUP]
    run = runs[0]
    job = run["jobs"][0]
    if case == "workflow":
        runs.append(failed(3, "other", 4, "lint", "Lint"))
    elif case == "job":
        run["jobs"].append(dict(job, name="Other"))
    elif case == "step":
        job["steps"].append("Clippy")
    elif case == "pg18":
        job["name"] = PG.replace("19", "18")
    elif case == "event":
        run["event"] = "pull_request"
    elif case == "sha":
        run["head"] = HEAD
    else:
        runs.pop()
    lane.change_world(failedRuns={GROUP: runs})
    refused(lane)


@pytest.mark.parametrize(
    "fields",
    [
        {"state": "held"},
        {"pushedHead": INPUT},
        {"head": HEAD},
        {"issues": [4540]},
        {"lastEjection": {"attempt": 1, "cause": "ci-failed", "at": AT}},
    ],
)
def test_does_not_infer_ejected_values_from_current_pr(lane, fields):
    with lane.store.update("drift") as state:
        state["cells"][0].update(fields)
    refused(lane)


def test_other_routes_cannot_use_the_retry(lane, monkeypatch):
    monkeypatch.setattr(FixtureGitHub, "on_lane_route", lambda self: False)
    refused(lane)


@pytest.mark.parametrize("code", ["VALIDATION_MISSING", "WRITE_BUDGET_EXCEEDED", "SCOPE_PROTECTED"])
def test_gateway_refusal_consumes_the_attempt_even_for_another_event(lane, monkeypatch, code):
    sends = []

    def reject(self, pr, head, *, allowed_closes):
        sends.append((pr, head, allowed_closes))
        raise GatewayError(code, "refused")

    monkeypatch.setattr(FixtureGitHub, "enqueue_pr", reject)
    first = retry(lane)
    assert first["outcome"] == "refused" and code in first["detail"]
    with lane.store.update("redelivery") as state:
        state["events"].append(dict(state["events"][0], id="ev-109"))
        state["events"].remove(first)
    assert retry(lane, "ev-109")["outcome"] == "refused"
    assert retry(lane)["outcome"] == "refused"
    assert sends == [(5296, HEAD, [])]
    assert not lane.state()["queue"]


@pytest.mark.parametrize("accepted", [True, False])
def test_restart_after_checkpoint_only_observes_the_original_send(lane, monkeypatch, accepted):
    enqueue = FixtureGitHub.enqueue_pr

    def crash(self, pr, head, *, allowed_closes):
        assert lane.state()["events"][-1]["outcome"] == "uncertain"
        if accepted:
            enqueue(self, pr, head, allowed_closes=allowed_closes)
        raise RuntimeError("process died")

    monkeypatch.setattr(FixtureGitHub, "enqueue_pr", crash)
    with pytest.raises(RuntimeError, match="process died"):
        retry(lane)
    resume(factory(lane))
    if accepted:
        assert lane.state()["events"][-1]["outcome"] == "queued"
    else:
        assert retry(lane)["outcome"] == "uncertain"
        lane.change_world(prs={"5296": {"removedAt": "2026-12-15T21:30:00Z"}})
        step(factory(lane))
        assert lane.state()["events"][-1]["outcome"] == "removed"
    assert retry(lane)["outcome"] == "refused"


def test_lost_reply_and_failed_status_read_are_reconciled_before_other_work(lane, monkeypatch):
    enqueue = FixtureGitHub.enqueue_pr

    def lost(self, pr, head, *, allowed_closes):
        enqueue(self, pr, head, allowed_closes=allowed_closes)
        self.store.data.setdefault("outcomes", {})["mergeProgress"] = "fail: offline"
        self.store.save()
        raise WorldError("timeout")

    monkeypatch.setattr(FixtureGitHub, "enqueue_pr", lost)
    assert retry(lane)["outcome"] == "uncertain"
    step(factory(lane))
    assert lane.state()["events"][-1]["outcome"] == "uncertain"
    assert "timeout" in lane.state()["events"][-1]["sendError"]
    lane.change_world(outcomes={"mergeProgress": "ok"})
    step(factory(lane))
    assert lane.state()["events"][-1]["outcome"] == "queued"
    assert retry(lane)["outcome"] == "refused"


def test_gateway_only_gets_the_original_allow_list(lane, monkeypatch, tmp_path):
    from gateway_test_helper import FakeGatewayHarness
    from test_real_world import FakeRun

    from botcore_factory.real_github import GhGitHub

    repo = "lushly-dev/afd"
    issues = [101, 102]
    with lane.store.update("second attempt") as state:
        cell = state["cells"][0]
        cell["issues"] = issues
        cell["lastEjection"]["attempt"] = 3
    for row in lane.store.read_records():
        if row["kind"] == "enqueued":
            row["issues"] = issues
        lane.store.append_record(dict(row, attempt=3))
    lane.change_world(
        prs={"5296": {"closes": issues}},
        pullRequests=[dict(number=5296, branch=BRANCH, base="main", closes=issues)],
    )
    gw = FakeGatewayHarness(
        tmp_path,
        repo=repo,
        fixture={
            "pullRequests": [
                dict(
                    number=5296,
                    branch=BRANCH,
                    head=HEAD,
                    state="open",
                    base="main",
                    closes=issues,
                    mergeable="MERGEABLE",
                    mergeQueue={"required": True, "queued": False},
                )
            ],
            "checkRuns": {HEAD: [dict(name="ci-ok", status="completed", conclusion="success")]},
        },
    )
    port = GhGitHub(FakeRun(), gateway=gw.client("lane"), repository=repo)
    port.record_verification(HEAD, True, "passed")
    monkeypatch.setattr(FixtureGitHub, "enqueue_pr", port.enqueue_pr)
    original = FixtureGitHub.merge_progress

    def progress(self, pr):
        if any(c[1] == "pr-merge" for c in gw.calls):
            return port.merge_progress(pr)
        return original(self, pr)

    monkeypatch.setattr(FixtureGitHub, "merge_progress", progress)
    assert retry(lane)["outcome"] == "queued"
    assert [call for call in gw.calls if call[1] == "pr-merge"] == [
        (
            "lane",
            "pr-merge",
            dict(repo=repo, number=5296, head=HEAD, enqueue_only=True, allowed_closes=issues),
        )
    ]


@pytest.mark.parametrize("path", ["pnpm-lock.yaml", "docs/guide.md"])
def test_main_advance_respects_local_revalidation(lane, path):
    from test_lane_advance import ADAPTER, UNITS

    lane.change_world(
        units=UNITS, main={"head": "new", "changes": {"new": [path], HEAD: ["packages/a/x.ts"]}}
    )
    f = factory(lane)
    f.config = f.config.model_copy(update=ADAPTER)
    receipt = run_loop(f, readmit_event="ev-107")["readmission"]
    if path == "pnpm-lock.yaml":
        assert receipt["outcome"] == "refused"
        assert "pnpm-lock.yaml" in receipt["detail"]
        assert not lane.state()["queue"]
    else:
        assert receipt["outcome"] == "queued"
        assert lane.state()["queue"][0]["advanced"]


@pytest.mark.parametrize("state", ["CLOSED", "MERGED", "OPEN"])
def test_closed_after_lost_reply_releases_the_lane_even_when_head_moved(lane, state):
    lane.change_world(outcomes={"mergePr": {BRANCH: "fail: timeout"}})
    assert retry(lane)["outcome"] == "uncertain"
    lane.change_world(prs={"5296": {"state": state, "head": "b" * 40}})
    resume(factory(lane))
    assert lane.state()["events"][-1]["outcome"] == "removed"
    assert not lane.state()["queue"]
    assert retry(lane)["outcome"] == "refused"


def test_excuse_does_not_erase_the_original_ejection(lane):
    from botcore_factory.cells import ejection_excuse

    ejection_excuse(factory(lane), BRANCH, "documented timing failure")
    assert retry(lane)["outcome"] == "queued"


def test_resume_lands_a_reconciled_merge(lane):
    lane.change_world(outcomes={"mergePr": {BRANCH: "fail: timeout"}})
    assert retry(lane)["outcome"] == "uncertain"
    lane.change_world(prs={"5296": {"state": "MERGED"}})
    resume(factory(lane))
    assert not lane.state()["queue"]
    assert lane.state()["lane"]["handoffStatusDigest"] == "lane-started"
    assert any(r["kind"] == "merged" for r in lane.store.read_records())


def test_failed_retry_stays_ejected(lane, monkeypatch):
    from test_lane_merge_queue import advance

    from botcore_factory import lane_attribution

    def unexpected(*args):
        pytest.fail("a retry must not reenter attribution")

    monkeypatch.setattr(lane_attribution, "attribute", unexpected)
    assert retry(lane)["outcome"] == "queued"
    advance(lane, 1)
    lane.change_world(mergeQueue={"outcomes": {BRANCH: "remove: failed_checks"}})
    step(factory(lane))
    advance(lane, 2)
    step(factory(lane))
    assert not lane.state()["queue"]
    ejection = [e for e in lane.state()["events"] if e["type"] == "ejected" and e["open"]]
    assert len(ejection) == 1 and ejection[0]["reason"] == "ci-failed"
    assert retry(lane, ejection[0]["id"])["outcome"] == "refused"
    assert lane.state()["lane"]["readmitted"][BRANCH] == 2


def test_status_error_after_send_cannot_release_a_pending_request(lane, monkeypatch):
    def missing(self, pr, head, *, allowed_closes):
        raise GatewayError("NOT_FOUND", "missing after enqueue")

    monkeypatch.setattr(FixtureGitHub, "enqueue_pr", missing)
    receipt = retry(lane)
    assert receipt["outcome"] == "uncertain" and "NOT_FOUND" in receipt["sendError"]
    lane.change_world(prs={"5296": {"head": "b" * 40, "queue": {"state": "QUEUED"}}})
    resume(factory(lane))
    assert lane.state()["events"][-1]["outcome"] == "uncertain"
    assert lane.state()["queue"][0]["pushedHead"] == HEAD
    assert lane.state()["events"][0]["open"]


def test_resume_finishes_startup_after_unavailable_first_read(lane, monkeypatch):
    lane.change_world(outcomes={"mergePr": {BRANCH: "fail: timeout"}})
    assert retry(lane)["outcome"] == "uncertain"
    lane.change_world(prs={"5296": {"state": "MERGED"}})
    progress = FixtureGitHub.merge_progress
    offline = True

    def transient(self, pr):
        nonlocal offline
        if offline:
            offline = False
            raise WorldError("offline at startup")
        return progress(self, pr)

    monkeypatch.setattr(FixtureGitHub, "merge_progress", transient)
    run_loop(factory(lane), steps=1, poll=0)
    assert lane.state()["lane"]["handoffStatusDigest"] == "lane-started"
    assert not lane.state()["queue"]
    assert any(r["kind"] == "merged" for r in lane.store.read_records())


@pytest.mark.parametrize(
    "key,cleanup",
    [("checkpointBuild", False), ("checkpointBuild", True), ("checkpointCleanup", True)],
)
def test_readmission_waits_for_checkpoint_release(lane, monkeypatch, key, cleanup):
    with lane.store.update("checkpoint held") as state:
        state["lane"][key] = {
            "machineId": "m-main",
            **({"cleanup": "lane-stop"} if cleanup else {"machineRun": "r-main"}),
        }
    with monkeypatch.context() as patch:
        patch.setattr(FixtureGitHub, "enqueue_pr", lambda *a, **kw: pytest.fail("sent while held"))
        refused(lane)
    with lane.store.update("confirmed cleanup") as state:
        state["lane"].pop(key)
    assert retry(lane)["outcome"] == "queued"
    assert retry(lane)["outcome"] == "refused"


def test_resume_checkpoint_after_readmission(lane, tmp_path, monkeypatch):
    from test_lane_machine import CheckpointHost, _machine_factory

    lane.change_world(outcomes={"mergePr": {BRANCH: "fail: timeout"}})
    assert retry(lane)["outcome"] == "uncertain"
    host = CheckpointHost(tmp_path)
    f = _machine_factory(lane, host, review_source="gateway")
    mid = host.machine_create(repository="example", branch="main", ttl_minutes=360).data["machine"][
        "id"
    ]
    rid = host.run_start(
        machine=mid,
        head="a" * 40,
        base="a" * 40,
        steps=host.status_data["repositories"][0]["checkpointSteps"],
    ).data["run"]["id"]
    with lane.store.update("saved build before restart") as state:
        state["lane"]["checkpointBuild"] = {
            "machineId": mid,
            "machineRun": rid,
            "main": "a" * 40,
            "parallel": False,
        }

    def offline(*args):
        raise WorldError("offline")

    with monkeypatch.context() as patch:
        patch.setattr(FixtureGitHub, "merge_progress", offline)
        resume(f)
        step(f)
        assert lane.state()["lane"]["checkpointBuild"]["machineRun"] == rid
        assert not host.destroyed and not host.requests("checkpoint-create")
    lane.change_world(prs={"5296": {"state": "MERGED"}})
    f = _machine_factory(lane, host, review_source="gateway")
    resume(f)
    assert not lane.state()["queue"]
    assert any(r["kind"] == "merged" for r in lane.store.read_records())
    step(f)
    assert host.current == "a" * 40 and not host.machines
    assert len(host.requests("run-start")) == len(host.requests("checkpoint-create")) == 1
