"""The commands through the factory host, over fixture worlds."""

from __future__ import annotations

import json

import pytest
from conftest import REPO_ROOT, Run, example_repository, fixture

from botcore_factory.claims import Claim, claim_body
from botcore_factory.fixture_world import FixtureGitHub, FixtureWorld
from botcore_factory.labels import IN_PROGRESS, PLANNED
from botcore_factory.world import WorldError


class FailingGitHub(FixtureGitHub):
    """The fixture's GitHub, failing the named operations."""

    def __init__(self, store, *failing):
        super().__init__(store)
        self.failing = set(failing)

    def __getattribute__(self, name):
        if name in object.__getattribute__(self, "failing"):

            def fail(*args, **kwargs):
                raise WorldError(f"gh {name} failed: HTTP 502")

            return fail
        return object.__getattribute__(self, name)


def failing(run, *operations):
    return {"github": FailingGitHub(FixtureWorld(run.world_path), *operations)}


class RivalClaimsFirst(FixtureGitHub):
    """The fixture's GitHub with the race the claim protocol leaves open: another branch's claim
    lands between this caller's read of the issue and its own label. ``fail_claim`` also fails
    the caller's claim comment, so its registration is undone."""

    def __init__(self, store, rival: Claim, fail_claim: bool = False):
        super().__init__(store)
        self.rival, self.fail_claim = rival, fail_claim

    def edit_labels(self, number, add=(), remove=()):
        if IN_PROGRESS in add:
            super().add_comment(number, claim_body(self.rival))
        super().edit_labels(number, add, remove)

    def add_comment(self, number, body):
        if self.fail_claim and "botcore-factory:claim" in body:
            raise WorldError("gh add_comment failed: HTTP 502")
        return super().add_comment(number, body)


RIVAL = Claim("t3/session", "laptop", "2030-01-04T00:00:00Z")


def labels_of(run, number: int) -> list[str]:
    return next(i for i in run.world_data()["issues"] if i["number"] == number)["labels"]


# issue_check


async def test_issue_check_reports_the_backlog(make_run):
    run = make_run("backlog")
    result = await run.call("issue_check")
    assert result.success, result.error
    data = result.data
    assert data["untriaged"] == [202]
    assert data["violations"] == [
        {
            "number": 203,
            "rule": "several execution profiles (execution:bounded, execution:deep): keep one "
            "execution profile",
        }
    ]
    assert data["dispatchable"] == [206, 201]
    assert data["related"] == []
    assert data["staleClaims"] == [
        {
            "number": 208,
            "branch": "fix/cli-help",
            "machine": "laptop",
            "leaseUntil": "2030-01-02T07:00:00Z",
        }
    ]
    # The expert lane is held, assigned to the owner, and breaks no rule.
    assert [(h["number"], h["reasons"]) for h in data["held"]][1] == (
        207,
        ["execution:expert-escalation: the owner's lane"],
    )
    assert data["total"]["dispatchable"] == 2 and "nextCursor" not in data


async def test_issue_check_returns_why_an_unusable_trusted_author_list_holds_everything(
    make_run, tmp_path
):
    """With trusted_authors named and the file missing, every planned issue is held, and the
    answer says why outside its paged lists (#4149)."""
    from conftest import example_repository

    target = example_repository(tmp_path / "with-list")
    adapter = (target / "botcore.toml").read_text(encoding="utf-8")
    adapter = adapter.replace(
        "[plugins.factory]\n", '[plugins.factory]\ntrusted_authors = "trusted-authors.json"\n', 1
    )
    (target / "botcore.toml").write_text(adapter, encoding="utf-8")
    run = make_run("backlog")
    result = await run.call("issue_check", host=run.host(target=target), limit=1)
    assert result.success, result.error
    assert result.data["dispatchable"] == []
    assert result.data["trustedAuthors"]["problem"].startswith(
        "cannot use the trusted-author list: "
    )
    assert "trustedAuthors" not in result.data["total"]


async def test_issue_check_holds_a_breaking_issue_until_its_unit_s_window_opens(tmp_path):
    """The parent names the unit through its next-major epic in the adapter's windows file."""
    target = example_repository(tmp_path / "repo")
    config = target / "botcore.toml"
    config.write_text(
        config.read_text(encoding="utf-8").replace(
            'labels = ".github/labels.json"\n',
            'labels = ".github/labels.json"\nmajor_windows = "windows.json"\n',
        ),
        encoding="utf-8",
    )
    planned = ["status:planned", "execution:bounded", "breaking"]
    issues = [
        {
            "number": 301,
            "labels": planned,
            "assignees": [],
            "createdAt": "2030-01-01",
            "parent": 40,
        },
        {"number": 302, "labels": planned, "assignees": [], "createdAt": "2030-01-02"},
    ]
    windows = {"schemaVersion": 1, "minimumGapDays": 56, "units": {"afd-npm": {"epic": 40}}}

    async def check():
        (target / "windows.json").write_text(json.dumps(windows), encoding="utf-8")
        (tmp_path / "run").mkdir(exist_ok=True)
        run = Run(tmp_path / "run", fixture("fresh", issues=issues), target)
        result = await run.call("issue_check")
        assert result.success, result.error
        return result.data

    data = await check()
    assert data["dispatchable"] == []
    assert data["held"] == [
        {
            "number": 301,
            "reasons": [
                "breaking: afd-npm's major window is closed; opening it is the owner's decision"
            ],
        },
        {
            "number": 302,
            "reasons": [
                "breaking: file it under its unit's next-major epic "
                "(units.<unit>.epic in windows.json)"
            ],
        },
    ]
    windows["units"]["afd-npm"]["open"] = {"major": 4, "epic": 40}
    assert (await check())["dispatchable"] == [301]


async def test_issue_check_reads_only_the_numbered_issues(make_run):
    data = (await make_run("backlog").call("issue_check", numbers=[203, 206])).data
    assert data["dispatchable"] == [206] and [v["number"] for v in data["violations"]] == [203]


async def test_issue_check_refuses_what_is_not_an_issue_number(make_run):
    result = await make_run("backlog").call("issue_check", numbers=[0, 203])
    assert result.error.code == "VALIDATION_ERROR" and "numbers" in result.error.suggestion


async def test_issue_check_pages_every_list(make_run):
    run = make_run("backlog")
    first = (await run.call("issue_check", limit=1)).data
    assert first["dispatchable"] == [206] and first["nextCursor"] == "1"
    rest = (await run.call("issue_check", limit=1, cursor=first["nextCursor"])).data
    assert rest["dispatchable"] == [201] and rest["violations"] == []
    assert [held["number"] for held in rest["held"]] == [207]
    assert "nextCursor" not in rest
    bad = await run.call("issue_check", cursor="abc")
    assert bad.error.code == "VALIDATION_ERROR" and "nextCursor" in bad.error.suggestion
    assert (await run.call("issue_check", limit=0)).error.code == "VALIDATION_ERROR"


@pytest.mark.parametrize("operation", ["list_issues", "open_pull_requests", "comments"])
async def test_a_failed_read_is_read_failed_never_an_empty_success(make_run, operation):
    run = make_run("backlog")
    result = await run.call("issue_check", run.host(**failing(run, operation)))
    assert not result.success and result.error.code == "READ_FAILED"
    assert "HTTP 502" in result.error.message and result.error.suggestion


async def test_a_claim_label_without_a_claim_comment_is_a_stale_claim(make_run):
    run = make_run("backlog")
    data = run.world_data()
    next(i for i in data["issues"] if i["number"] == 205)["comments"] = []
    run.world_path.write_text(json.dumps(data))
    stale = (await run.call("issue_check")).data["staleClaims"]
    assert {"number": 205, "branch": None, "machine": None, "leaseUntil": None} in stale


async def test_intake_needs_the_adapter_s_labels(make_run, tmp_path):
    run = make_run("backlog")
    bare = tmp_path / "bare-repo"
    bare.mkdir()
    result = await run.call("issue_check", run.host(target=bare))
    assert result.error.code == "NOT_CONFIGURED" and "labels" in result.error.suggestion
    (bare / "botcore.toml").write_text('[plugins.factory]\nlabels = "labels.json"\n')
    (bare / "labels.json").write_text("{")
    result = await run.call("issue_check", run.host(target=bare))
    assert result.error.code == "ADAPTER_INVALID"


# cell_register


async def test_registering_claims_the_issue_and_assigns_the_roomiest_plan(make_run):
    run = make_run("backlog", machineAlias="host-fixture")
    result = await run.call(
        "cell_register", branch="fix/server-timeout", issues=[206], route="sol/high"
    )
    assert result.success, result.error
    cell = result.data["cell"]
    assert cell["issues"] == [206] and cell["plan"] == "plan-a" and cell["state"] == "registered"
    assert cell["leaseUntil"] == "2030-01-04T00:00:00Z" and cell["machine"] == "workstation"
    issue = next(i for i in run.world_data()["issues"] if i["number"] == 206)
    assert "status:in-progress" in issue["labels"] and "status:planned" not in issue["labels"]
    body = issue["comments"][-1]["body"]
    assert "botcore-factory:claim" in body
    # The public comment names the machine by its alias; the cell's own record keeps its name.
    assert '"machine": "host-fixture"' in body and "workstation" not in body
    assert [c["branch"] for c in run.state()["cells"]] == [
        "fix/client-timeout",
        "fix/server-timeout",
    ]
    [record] = run.store.read_records()
    assert (record["kind"], record["branch"], record["profile"]) == (
        "cell-registered",
        "fix/server-timeout",
        "bounded",
    )
    # The claimed issue leaves the dispatch list and holds no stale claim.
    data = (await run.call("issue_check")).data
    assert data["dispatchable"] == [201] and [s["number"] for s in data["staleClaims"]] == [208]


# lushly-dev/afd#4003: a fleet branch left with its PR open and no claim is taken back.


def _stranded(run, number: int, *prs: tuple, labels: list[str] | None = None) -> None:
    """``prs`` (number, head branch[, fields]) would close ``number``; ``labels`` replace its
    own."""
    data = run.world_data()
    issue = next((i for i in data["issues"] if i["number"] == number), None)
    if issue is None:
        issue = {"number": number, "assignees": [], "createdAt": "2030-01-01T06:00:00Z"}
        data["issues"].append(issue)
    if labels is not None:
        issue["labels"] = labels
    issue["openPrs"] = [pr[0] for pr in prs]
    data["pullRequests"] = [
        *data.get("pullRequests", []),
        *(
            {"number": pr[0], "branch": pr[1], "closes": [number], **(pr[2] if pr[2:] else {})}
            for pr in prs
        ),
    ]
    run.world_path.write_text(json.dumps(data), encoding="utf-8")


STRANDED = ["status:in-progress", "execution:bounded", "area:cli"]


@pytest.mark.parametrize(
    "number,labels",
    [
        (208, None),  # Its claim lapsed.
        (230, STRANDED),  # status:in-progress without a claim comment.
        (231, ["status:planned", "execution:bounded", "area:cli"]),  # Relabelled to planned.
    ],
    ids=["lapsed", "unrecorded", "planned"],
)
async def test_a_stranded_branch_whose_own_pr_is_open_is_taken_back(make_run, number, labels):
    run = make_run("backlog")
    _stranded(run, number, (3686, "fleet/stranded"), labels=labels)
    result = await run.call("cell_register", branch="fleet/stranded", issues=[number], route="r")
    assert result.success, result.error
    issue = next(i for i in run.world_data()["issues"] if i["number"] == number)
    assert IN_PROGRESS in issue["labels"] and PLANNED not in issue["labels"]
    assert '"branch": "fleet/stranded"' in issue["comments"][-1]["body"]
    assert run.state()["cells"][-1]["branch"] == "fleet/stranded"


@pytest.mark.parametrize(
    "number,prs,labels,code",
    [
        (208, [(3686, "fix/other")], None, "ALREADY_CLAIMED"),  # Another branch's PR.
        (208, [(3686, "fleet/stranded"), (3690, "fix/other")], None, "ALREADY_CLAIMED"),
        (205, [(3686, "fleet/stranded")], None, "ALREADY_CLAIMED"),  # A live claim holds it.
        (231, [(3686, "fix/other")], ["status:planned", "execution:bounded"], "NOT_DISPATCHABLE"),
        (
            231,
            [(3686, "fleet/stranded")],
            ["status:planned", "execution:bounded", "needs:decision"],
            "NOT_DISPATCHABLE",
        ),
    ],
    ids=[
        "other-pr",
        "two-prs",
        "live-claim",
        "planned-other-pr",
        "other-hold",
    ],
)
async def test_a_stranded_branch_is_still_refused_for_any_other_hold(
    make_run, number, prs, labels, code
):
    run = make_run("backlog")
    _stranded(run, number, *prs, labels=labels)
    before = run.snapshot()
    result = await run.call("cell_register", branch="fleet/stranded", issues=[number], route="r")
    assert not result.success and result.error.code == code, result.error
    assert run.snapshot() == before


async def test_the_operator_s_alias_names_the_machine_in_the_claim(make_run):
    run = make_run("backlog", machineAlias="always-on")
    result = await run.call("cell_register", branch="fix/alias", issues=[206], route="r")
    assert result.success, result.error
    issue = next(i for i in run.world_data()["issues"] if i["number"] == 206)
    assert '"machine": "always-on"' in issue["comments"][-1]["body"]


async def test_a_package_the_foreman_names_shares_one_cell(make_run):
    run = make_run("backlog", dials={"cells.issuesMax": 2})
    result = await run.call(
        "cell_register",
        branch="fix/timeouts",
        issues=[206, 201],
        route="sol/high",
        related_because="  Both change the timeout handling in server.ts  ",
    )
    assert result.success, result.error
    cell = result.data["cell"]
    assert cell["issues"] == [206, 201]
    assert cell["relatedBecause"] == "Both change the timeout handling in server.ts"
    for number in (206, 201):
        issue = next(i for i in run.world_data()["issues"] if i["number"] == number)
        assert "status:in-progress" in issue["labels"]
    [record] = run.store.read_records()
    assert record["issues"] == [206, 201]
    assert record["relatedBecause"] == "Both change the timeout handling in server.ts"


async def test_one_issue_records_no_package_reason(make_run):
    run = make_run("backlog")
    result = await run.call(
        "cell_register", branch="fix/one", issues=[206], route="r", related_because="unused"
    )
    assert result.success, result.error
    assert "relatedBecause" not in result.data["cell"]
    assert "relatedBecause" not in run.store.read_records()[0]


async def test_registering_answers_open_queue_room_events(make_run):
    run = make_run(events=[{"id": "ev-1", "type": "queue-room", "open": True}])
    assert (await run.call("cell_register", branch="fix/a", issues=[101], route="r")).success
    assert run.state()["events"][0]["open"] is False


REFUSALS = [
    (
        "backlog",
        {},
        {"branch": "fix/two", "issues": [201, 206]},
        "TOO_MANY_ISSUES",
        "cells.issuesMax",
    ),
    (
        "backlog",
        {"dials": {"cells.issuesMax": 2}},
        {"branch": "fix/two", "issues": [201, 206]},
        "TOO_MANY_ISSUES",
        "related_because",
    ),
    (
        "backlog",
        {"dials": {"cells.issuesMax": 2}},
        {"branch": "fix/blank", "issues": [201, 206], "related_because": "  "},
        "TOO_MANY_ISSUES",
        "related_because",
    ),
    (
        "backlog",
        {"dials": {"cells.issuesMax": 2}},
        {"branch": "fix/three", "issues": [201, 206, 101], "related_because": "shared files"},
        "TOO_MANY_ISSUES",
        "cells.issuesMax",
    ),
    (
        "backlog",
        {},
        {"branch": "fix/client-timeout", "issues": [201]},
        "ALREADY_EXISTS",
        "lane-drop",
    ),
    ("backlog", {}, {"branch": "fix/other", "issues": [205]}, "ALREADY_CLAIMED", "issue-check"),
    ("backlog", {}, {"branch": "fix/stale", "issues": [208]}, "ALREADY_CLAIMED", "staleClaims"),
    (
        "backlog",
        {},
        {"branch": "feat/naming", "issues": [204]},
        "NOT_DISPATCHABLE",
        "triage-issues",
    ),
    ("backlog", {}, {"branch": "fix/rules", "issues": [203]}, "NOT_DISPATCHABLE", "triage-issues"),
    ("backlog", {}, {"branch": "fix/expert", "issues": [207]}, "NOT_DISPATCHABLE", "triage-issues"),
    (
        "backlog",
        {"dials": {"cells.max": 1}},
        {"branch": "fix/b", "issues": [201]},
        "CELLS_FULL",
        "lane-wait",
    ),
    ("at-ceiling", {}, {"branch": "fix/c", "issues": [101]}, "PLAN_ABOVE_CEILING", "2030-01-08"),
    (
        "fresh",
        {"host": {"freeMemoryGb": 4}},
        {"branch": "fix/d", "issues": [101]},
        "HOST_LOADED",
        "host.minFreeGb",
    ),
    (
        "fresh",
        {"host": {"freeMemoryGb": 40, "freeDiskGb": 12}},
        {"branch": "fix/disk", "issues": [101]},
        "DISK_LOW",
        "host.minFreeDiskGb",
    ),
    (
        "fresh",
        {"plansUnreadable": True},
        {"branch": "fix/e", "issues": [101]},
        "PLANS_UNREADABLE",
        "T3 Code",
    ),
    ("fresh", {}, {"branch": "has space", "issues": [101]}, "VALIDATION_ERROR", "branch"),
    ("fresh", {}, {"branch": "fix/f", "issues": []}, "VALIDATION_ERROR", "issue"),
]


@pytest.mark.parametrize(
    "name,overrides,arguments,code,hint",
    REFUSALS,
    ids=[f"{r[3]}-{r[2]['branch']}" for r in REFUSALS],
)
async def test_a_refused_registration_names_the_way_forward_and_writes_nothing(
    make_run, name, overrides, arguments, code, hint
):
    run = make_run(name, **overrides)
    before = run.snapshot()
    result = await run.call("cell_register", route="sol/high", **arguments)
    assert not result.success and result.error.code == code, result.error
    assert hint in result.error.suggestion
    assert run.snapshot() == before


async def test_already_claimed_names_the_holding_branch(make_run):
    result = await make_run("backlog").call("cell_register", branch="x", issues=[205], route="r")
    assert "fix/client-timeout" in result.error.message
    assert result.error.details["holder"]["machine"] == "workstation"


async def test_refused_claim_histories_name_the_holder_and_write_nothing(make_run):
    """The histories scripts/issue-claim.test.mjs reads too: each row's ``expected`` says what
    both readers observe, or what each does where they are known to differ."""
    run = make_run("claim-histories")
    rows = {
        issue["number"]: (issue["title"], issue["expected"].get("factory", issue["expected"]))
        for issue in run.world_data()["issues"]
    }
    before = run.snapshot()
    for number, (title, want) in rows.items():
        if want["state"] == "free":
            continue  # The triage scenario registers the free issue after all refusals.
        result = await run.call("cell_register", branch="fix/observer", issues=[number], route="r")
        assert result.error.code == "ALREADY_CLAIMED", title
        holder = result.error.details["holder"] or {}
        seen = {key: holder.get(key) for key in ("branch", "leaseUntil", "machine")}
        wanted = {
            "branch": want["holder"],
            "leaseUntil": want.get("leaseUntil", seen["leaseUntil"]),
            "machine": want.get("machine", seen["machine"]),
        }
        assert seen == wanted, f"{title}: expected {wanted}, observed {seen}"
        expired = "expired" in result.error.message
        assert expired == (want["state"] == "stale" and want["holder"] is not None), title
        assert "issue-check" in result.error.suggestion, title
        assert run.snapshot() == before, title
    report = (await run.call("issue_check")).data
    stale = {entry["number"]: entry["branch"] for entry in report["staleClaims"]}
    assert stale == {n: want["holder"] for n, (_, want) in rows.items() if want["state"] == "stale"}
    assert report["dispatchable"] == [n for n, (_, want) in rows.items() if want["state"] == "free"]


async def test_a_failed_claim_write_records_no_cell(make_run):
    run = make_run("backlog")
    host = run.host(**failing(run, "add_comment"))
    result = await run.call("cell_register", host, branch="fix/w", issues=[201], route="r")
    assert result.error.code == "WRITE_FAILED"
    assert "put back" in result.error.message
    issue = next(i for i in run.world_data()["issues"] if i["number"] == 201)
    assert "status:planned" in issue["labels"] and "status:in-progress" not in issue["labels"]
    assert all(cell["branch"] != "fix/w" for cell in run.state()["cells"])


async def test_a_failed_registration_leaves_the_label_to_a_claim_that_landed_beside_it(make_run):
    run = make_run("backlog")
    host = run.host(github=RivalClaimsFirst(FixtureWorld(run.world_path), RIVAL, fail_claim=True))
    result = await run.call("cell_register", host, branch="fix/w", issues=[201], route="r")
    assert result.error.code == "WRITE_FAILED" and result.error.details["left"] == []
    assert all(cell["branch"] != "fix/w" for cell in run.state()["cells"])
    # The label is the rival's now: taking it away would hide its live claim from every reader.
    assert IN_PROGRESS in labels_of(run, 201) and PLANNED not in labels_of(run, 201)
    refused = await run.call("cell_register", branch="fix/other", issues=[201], route="r")
    assert refused.error.code == "ALREADY_CLAIMED"
    assert refused.error.details["holder"]["branch"] == RIVAL.branch


class CommentFailsOn(FixtureGitHub):
    """The fixture's GitHub, failing only the claim comment on one issue."""

    def __init__(self, store, number):
        super().__init__(store)
        self.number = number

    def add_comment(self, number, body):
        if number == self.number and "botcore-factory:claim" in body:
            raise WorldError("gh add_comment failed: HTTP 502")
        return super().add_comment(number, body)


async def test_a_package_that_fails_on_its_second_issue_puts_the_first_back(make_run):
    run = make_run("backlog", dials={"cells.issuesMax": 2})
    host = run.host(github=CommentFailsOn(FixtureWorld(run.world_path), 201))
    result = await run.call(
        "cell_register",
        host,
        branch="fix/pair",
        issues=[206, 201],
        route="r",
        related_because="shared files",
    )
    assert result.error.code == "WRITE_FAILED"
    assert "put back" in result.error.message and result.error.details["left"] == []
    for number in (206, 201):
        issue = next(i for i in run.world_data()["issues"] if i["number"] == number)
        assert "status:planned" in issue["labels"] and "status:in-progress" not in issue["labels"]
    assert all(cell["branch"] != "fix/pair" for cell in run.state()["cells"])
    # Nothing is left claimed, so the package registers once GitHub answers again.
    retry = await run.call(
        "cell_register", branch="fix/pair", issues=[206, 201], route="r", related_because="x"
    )
    assert retry.success, retry.error


async def test_a_refused_package_claims_none_of_its_issues(make_run):
    run = make_run("backlog", dials={"cells.issuesMax": 2})
    before = run.snapshot()
    result = await run.call(
        "cell_register", branch="fix/mixed", issues=[206, 205], route="r", related_because="x"
    )
    assert result.error.code == "ALREADY_CLAIMED"
    assert run.snapshot() == before


async def test_lane_status_shows_why_a_package_shares_its_cell(make_run):
    run = make_run("backlog", dials={"cells.issuesMax": 2})
    await run.call(
        "cell_register", branch="fix/pair", issues=[206, 201], route="r", related_because="x"
    )
    cells = (await run.call("lane_status")).data["cells"]
    assert next(c for c in cells if c["branch"] == "fix/pair")["relatedBecause"] == "x"


# lane_status


async def test_status_says_a_cell_may_start_on_which_plan_and_issue(make_run):
    data = (await make_run("fresh", laneHost="workstation").call("lane_status")).data
    assert data["canStartCell"] is True and data["nextIssue"] == 101
    assert data["plan"]["id"] == "plan-a" and data["plan"]["room"] == 70
    assert data["host"] == {"id": "workstation", "isLaneHost": True, "laneHost": "workstation"}
    assert data["slots"] == {"total": 1, "busy": 0}
    assert data["dials"]["cells.max"] == 3 and data["running"] is False


async def test_status_says_why_not_and_when_room_returns(make_run):
    data = (await make_run("at-ceiling").call("lane_status")).data
    assert data["canStartCell"] is False and "ceiling" in data["reason"]
    assert data["nextReset"] == "2030-01-08T00:00:00Z"
    draining = (await make_run(lane={"draining": True}).call("lane_status")).data
    assert draining["canStartCell"] is False and "draining" in draining["reason"]
    loaded = (await make_run(host={"freeMemoryGb": 2}).call("lane_status")).data
    assert "loaded" in loaded["reason"]
    full = (await make_run("backlog", dials={"cells.max": 1}).call("lane_status")).data
    assert "seat" in full["reason"]
    unreadable = (await make_run(plansUnreadable=True).call("lane_status")).data
    assert unreadable["canStartCell"] is False and "plans" in unreadable["reason"]
    short = (await make_run(host={"freeDiskGb": 12}).call("lane_status")).data
    assert short["canStartCell"] is False and "host.minFreeDiskGb is 20" in short["reason"]
    blind = (await make_run(thisMachine="nowhere").call("lane_status")).data
    assert blind["canStartCell"] is False and "Cannot read free disk" in blind["reason"]
    empty = (await make_run(issues=[]).call("lane_status")).data
    assert "triage-issues" in empty["reason"]


async def test_status_passes_disk_warnings_on_and_still_starts_cells(make_run):
    plain = (await make_run().call("lane_status")).data
    assert plain["diskWarnings"] == []
    warning = "/repo: 30 worktrees idle 3 days or more, over the limit of 20"
    warned = (await make_run(host={"diskWarnings": [warning]}).call("lane_status")).data
    assert warned["diskWarnings"] == [warning]
    assert warned["canStartCell"] == plain["canStartCell"]


async def test_status_of_the_backlog(make_run):
    data = (await make_run("backlog").call("lane_status")).data
    assert (data["runId"], data["paused"], data["pauseReason"]) == (
        "run-4",
        True,
        "gh sign-in expired",
    )
    assert data["cells"] == [
        {
            "branch": "fix/client-timeout",
            "issues": [205],
            "issue": 205,
            "state": "working",
            "plan": "plan-a",
            "route": "sol/high",
            "ejections": 0,
            "excused": 0,
            "countedEjections": 0,
            "thread": "thread-7",
        }
    ]
    assert [event["id"] for event in data["openEvents"]] == ["ev-41"]
    assert data["waitingOnOwner"] == 2  # #204's decision and the sign-in.
    assert data["nextIssue"] == 206


async def test_status_fails_on_a_failed_read(make_run):
    run = make_run("backlog")
    result = await run.call("lane_status", run.host(**failing(run, "get_variable")))
    assert result.error.code == "READ_FAILED"


# dials


async def test_dial_get_reads_one_or_every_dial(make_run):
    run = make_run()
    assert (await run.call("dial_get", key="lane.slots")).data == {
        "key": "lane.slots",
        "value": 1,
        "default": 1,
    }
    every = (await run.call("dial_get")).data["dials"]
    assert {"key": "plans.ceiling", "value": 85, "default": 85} in every
    missing = await run.call("dial_get", key="lane.slot")
    assert missing.error.code == "NOT_FOUND" and "lane.slots" in missing.error.suggestion


async def test_dial_set_returns_the_previous_value_and_refuses_out_of_range(make_run):
    run = make_run()
    too_many = await run.call("dial_set", key="lane.slots", value=8)
    assert too_many.error.code == "DIAL_OUT_OF_RANGE" and "4" in too_many.error.message
    assert (await run.call("dial_set", key="lane.slots", value=3)).data == {
        "key": "lane.slots",
        "value": 3,
        "previous": 1,
        "default": 1,
    }
    assert (await run.call("dial_get", key="lane.slots")).data["value"] == 3
    assert (await run.call("lane_status")).data["slots"]["total"] == 3
    assert run.store.read_log()[-1]["kind"] == "state"


@pytest.mark.parametrize(
    "key,value,code",
    [
        ("cells.max", 2.5, "DIAL_OUT_OF_RANGE"),
        ("cells.max", 0, "DIAL_OUT_OF_RANGE"),
        ("experience.hold", 1, "DIAL_OUT_OF_RANGE"),
        ("plans.ceiling", True, "DIAL_OUT_OF_RANGE"),
        ("cells.max", "3", "DIAL_OUT_OF_RANGE"),
        ("host.buildDir", "relative/build", "DIAL_OUT_OF_RANGE"),
        ("host.buildDir", 5, "DIAL_OUT_OF_RANGE"),
        ("cells.providers", "claude,gemini", "DIAL_OUT_OF_RANGE"),
        ("cells.providers", " , ", "DIAL_OUT_OF_RANGE"),
        ("cells.providers", True, "DIAL_OUT_OF_RANGE"),
        ("cells.claudeOnly", False, "NOT_FOUND"),
        ("fable.ceiling", 50, "NOT_FOUND"),
        ("no.such", 1, "NOT_FOUND"),
    ],
)
async def test_dial_set_refusals_write_nothing(make_run, key, value, code):
    run = make_run()
    before = run.snapshot()
    result = await run.call("dial_set", key=key, value=value)
    assert result.error.code == code and result.error.suggestion
    assert run.snapshot() == before


async def test_owner_dial_set_requires_human_confirmation_and_rejects_agent_ack(make_run):
    import json

    import mcp_types as types
    from botcore.host_surfaces import create_host_mcp_server
    from mcp import Client

    run = make_run()
    host = run.host()

    # Fail closed unless confirmations="require-human" is configured for owner-only dials.
    with pytest.raises(ValueError, match="dial_set"):
        create_host_mcp_server(host, skills=None)
    with pytest.raises(ValueError, match="dial_set"):
        create_host_mcp_server(host, confirmations="enforce", skills=None)

    human_server = create_host_mcp_server(
        host,
        confirmations="require-human",
        confirmation_key=b"factory-confirm-key-32-bytes-000",
        instances="single",
        skills=None,
    )

    def _reply(raw):
        return json.loads(raw.content[0].text)

    # Non-owner dials proceed without confirmation.
    ok_non_owner = _reply(
        await human_server.call_tool(
            "afd-call",
            {"command": "dial_set", "input": {"key": "lane.slots", "value": 2}},
        )
    )
    assert ok_non_owner["success"] is True and ok_non_owner["data"]["value"] == 2

    # Agent-supplied confirm: true and _meta["dev.afd/confirm"]: true leave owner-only dials alone.
    before = run.snapshot()
    async with Client(human_server, mode="auto") as plain_client:
        no_elicit_arg = _reply(
            await plain_client.call_tool(
                "afd-call",
                {
                    "command": "dial_set",
                    "input": {"key": "review.enabled", "value": False},
                    "confirm": True,
                },
            )
        )
        assert no_elicit_arg["success"] is False
        assert no_elicit_arg["error"]["code"] == "CONFIRMATION_REQUIRED"
        assert no_elicit_arg["error"]["recovery"]["kind"] == "external"

        no_elicit_meta = _reply(
            await plain_client.call_tool(
                "afd-call",
                {"command": "dial_set", "input": {"key": "review.enabled", "value": False}},
                meta={"dev.afd/confirm": True},
            )
        )
        assert no_elicit_meta["success"] is False
        assert no_elicit_meta["error"]["code"] == "CONFIRMATION_REQUIRED"
    assert run.snapshot() == before

    # Declined elicitation returns CONFIRMATION_DECLINED and writes nothing.
    decline_prompts: list[str] = []

    async def decline(_ctx, params):
        decline_prompts.append(params.message)
        return types.ElicitResult(action="decline")

    async with Client(human_server, mode="auto", elicitation_callback=decline) as client:
        declined = _reply(
            await client.call_tool(
                "afd-call",
                {"command": "dial_set", "input": {"key": "review.enabled", "value": False}},
            )
        )
        assert declined["success"] is False
        assert declined["error"]["code"] == "CONFIRMATION_DECLINED"
        assert decline_prompts and "review.*" in decline_prompts[0]
    assert run.snapshot() == before

    # Accepted human elicitation updates the owner-only dial.
    accept_prompts: list[str] = []

    async def accept(_ctx, params):
        accept_prompts.append(params.message)
        return types.ElicitResult(action="accept", content={"confirm": True})

    async with Client(human_server, mode="auto", elicitation_callback=accept) as elicit_client:
        accepted = _reply(
            await elicit_client.call_tool(
                "afd-call",
                {"command": "dial_set", "input": {"key": "review.enabled", "value": False}},
            )
        )
        assert accepted["success"] is True and accepted["data"]["value"] is False
        assert accept_prompts and "review.*" in accept_prompts[0]
        assert (await run.call("dial_get", key="review.enabled")).data["value"] is False


async def test_owner_handoff_of_a_live_lease_requires_human_confirmation(make_run):
    """#2609: over MCP, owner frees a live lease without its token only on a person's
    confirmation; an agent's acknowledgement is refused, and no other hand-over asks anyone."""
    import json

    import mcp_types as types
    from botcore.host_surfaces import create_host_mcp_server
    from mcp import Client

    run = make_run()
    await run.take_lane("thread-a")
    server = create_host_mcp_server(
        run.host(),
        confirmations="require-human",
        confirmation_key=b"factory-confirm-key-32-bytes-000",
        instances="single",
        skills=None,
    )

    def reply(raw):
        return json.loads(raw.content[0].text)

    def handoff(**arguments):
        return {"command": "foreman_handoff", "input": arguments}

    before = run.snapshot()
    async with Client(server, mode="auto") as agent:
        # Without owner nothing asks a person: the handler refuses the holder's session alone.
        plain = reply(await agent.call_tool("afd-call", handoff(session="thread-a")))
        assert plain["error"]["code"] == "NOT_FOREMAN"
        acked = reply(
            await agent.call_tool(
                "afd-call", {**handoff(session="thread-a", owner=True), "confirm": True}
            )
        )
        assert acked["error"]["code"] == "CONFIRMATION_REQUIRED"
    assert run.snapshot() == before

    async def accept(_ctx, params):
        return types.ElicitResult(action="accept", content={"confirm": True})

    async with Client(server, mode="auto", elicitation_callback=accept) as person:
        freed = reply(await person.call_tool("afd-call", handoff(session="thread-a", owner=True)))
    assert freed["success"] is True and freed["data"]["released"]["session"] == "thread-a"
    assert run.state()["lane"].get("foreman") is None


async def test_host_build_dir_takes_an_absolute_directory_or_empty_for_the_default(make_run):
    run = make_run()
    first = await run.call("dial_set", key="host.buildDir", value=" /Volumes/Dev ")
    assert (first.data["value"], first.data["previous"]) == ("/Volumes/Dev", "")
    assert (await run.call("dial_set", key="host.buildDir", value="")).data["value"] == ""


async def test_an_unmeasured_lane_host_carries_one_slot(make_run):
    run = make_run(laneHost="laptop", machines=[{"id": "laptop", "measured": False}])
    result = await run.call("dial_set", key="lane.slots", value=2)
    assert result.error.code == "DIAL_OUT_OF_RANGE" and "laptop" in result.error.message


async def test_a_wrong_input_name_is_refused_with_the_right_one(make_run):
    result = await make_run().call("cell_register", Branch="fix/a", issues=[101], route="r")
    assert result.error.code == "VALIDATION_ERROR" and "branch" in result.error.suggestion


def test_the_conftest_target_is_afd(make_run):
    assert (REPO_ROOT / "botcore.toml").is_file()


# cell_attach, lane_drop, plan_list


async def test_attaching_records_the_thread_and_starts_the_cell(make_run):
    run = make_run()
    await run.call("cell_register", branch="fix/a", issues=[101], route="r")
    assert run.state()["cells"][-1]["threads"] == []
    cell = (await run.call("cell_attach", branch="fix/a", thread="thread-1")).data["cell"]
    assert (cell["thread"], cell["state"]) == ("thread-1", "working")
    # A repair by another thread is attached too, and every thread is kept for the fold's
    # Factory-session trailers (lushly-dev/afd#1887).
    await run.call("cell_attach", branch="fix/a", thread="thread-2")
    cell = (await run.call("cell_attach", branch="fix/a", thread="thread-1")).data["cell"]
    assert (cell["thread"], cell["threads"]) == ("thread-1", ["thread-1", "thread-2"])
    # A cell registered before the list was kept may have had other threads: it gets none.
    with run.store.update("legacy") as state:
        state["cells"][-1].pop("threads")
    cell = (await run.call("cell_attach", branch="fix/a", thread="thread-3")).data["cell"]
    assert cell["thread"] == "thread-3" and "threads" not in cell
    missing = await run.call("cell_attach", branch="fix/none", thread="t")
    assert missing.error.code == "NOT_FOUND" and "lane-status" in missing.error.suggestion


async def test_dropping_releases_the_issue_dequeues_and_forgets_the_cell(make_run):
    run = make_run("ejected")
    data = (await run.call("lane_drop", branch="fix/parser-empty-input", reason="Abandoned")).data
    assert data == {"dropped": True, "released": [101], "answered": ["ev-7"]}
    issue = next(i for i in run.world_data()["issues"] if i["number"] == 101)
    assert "status:planned" in issue["labels"] and "status:in-progress" not in issue["labels"]
    assert "botcore-factory:release" in issue["comments"][-1]["body"]
    state = run.state()
    assert all(c["branch"] != "fix/parser-empty-input" for c in state["cells"])
    assert run.store.read_records()[-1]["kind"] == "dropped"
    assert (await run.call("issue_check")).data["dispatchable"][0] == 101


async def test_dropping_a_cell_leaves_the_issue_with_an_earlier_live_claimant(make_run):
    """A session's claim landed just before the cell's: dropping the cell ends only the cell's
    claim. The label stays with the session, so the issue is not dispatched a second time."""
    run = make_run("backlog")
    host = run.host(github=RivalClaimsFirst(FixtureWorld(run.world_path), RIVAL))
    assert (await run.call("cell_register", host, branch="fix/w", issues=[201], route="r")).success
    data = (await run.call("lane_drop", branch="fix/w", reason="Parked")).data
    assert data["dropped"] is True and data["released"] == [201]
    assert IN_PROGRESS in labels_of(run, 201) and PLANNED not in labels_of(run, 201)
    assert 201 not in (await run.call("issue_check")).data["dispatchable"]
    refused = await run.call("cell_register", branch="fix/other", issues=[201], route="r")
    assert refused.error.code == "ALREADY_CLAIMED"
    assert refused.error.details["holder"] == RIVAL.describe()
    # Once the session's lease runs out the foreman sees it as stale, as any lapsed claim.
    run.change_world(now="2030-01-05T00:00:00Z")
    stale = (await run.call("issue_check")).data["staleClaims"]
    assert {"number": 201, **RIVAL.describe()} in stale


async def test_dropping_a_cell_keeps_the_label_for_a_claim_its_open_pull_request_holds(make_run):
    """A session's lease ran out, but its branch has an open pull request, which the issue-claim
    CLI reads as holding: the label stays so that reader still sees the claim."""
    run = make_run("backlog")
    lapsed = Claim(RIVAL.branch, RIVAL.machine, "2030-01-02T00:00:00Z")
    host = run.host(github=RivalClaimsFirst(FixtureWorld(run.world_path), lapsed))
    assert (await run.call("cell_register", host, branch="fix/w", issues=[201], route="r")).success
    run.change_world(pullRequests=[{"number": 950, "branch": RIVAL.branch, "closes": []}])
    assert (await run.call("lane_drop", branch="fix/w", reason="Parked")).success
    assert IN_PROGRESS in labels_of(run, 201) and PLANNED not in labels_of(run, 201)


async def test_a_drop_whose_release_comment_fails_leaves_the_issue_held(make_run):
    """The release comment goes before the label: a failed comment leaves the claim and its
    label as they were, so the issue is never dispatched under a claim that still stands."""
    run = make_run("backlog")
    assert (await run.call("cell_register", branch="fix/w", issues=[201], route="r")).success
    host = run.host(**failing(run, "add_comment"))
    result = await run.call("lane_drop", host, branch="fix/w", reason="Parked")
    assert result.error.code == "WRITE_FAILED"
    assert IN_PROGRESS in labels_of(run, 201)
    assert 201 not in (await run.call("issue_check")).data["dispatchable"]


async def test_dropping_the_cell_that_filled_the_last_seat_opens_queue_room(make_run):
    run = make_run("backlog", dials={"cells.max": 1})
    await run.call("lane_drop", branch="fix/client-timeout", reason="Gone")
    [event] = [e for e in run.state()["events"] if e["type"] == "queue-room"]
    assert event["open"] and event["id"] == "ev-42"
    assert (await run.call("lane_status")).data["canStartCell"] is True


async def test_a_drop_whose_release_fails_keeps_the_cell(make_run):
    run = make_run("backlog")
    host = run.host(**failing(run, "add_comment"))
    result = await run.call("lane_drop", host, branch="fix/client-timeout", reason="x")
    assert result.error.code == "WRITE_FAILED"
    assert any(c["branch"] == "fix/client-timeout" for c in run.state()["cells"])
    unknown = await run.call("lane_drop", branch="no-such-branch", reason="Typo")
    assert unknown.error.code == "NOT_FOUND" and "lane-status" in unknown.error.suggestion


async def test_plan_list_shows_each_plan_s_room_and_ceiling(make_run):
    plans = (await make_run().call("plan_list")).data["plans"]
    assert [(p["id"], p["room"], p["aboveCeiling"]) for p in plans] == [
        ("plan-a", 70, False),
        ("plan-b", 20, False),
    ]
    above = (await make_run("at-ceiling").call("plan_list")).data["plans"]
    assert all(plan["aboveCeiling"] for plan in above)
    unreadable = await make_run(plansUnreadable=True).call("plan_list")
    assert unreadable.error.code == "PLANS_UNREADABLE"


#: A ChatGPT plan with far more room than the Claude plan, as an owner who spends GPT on review
#: would see it.
GPT_ROOMIER = [
    {
        "id": "codex:primary",
        "provider": "codex",
        "used": 5,
        "elapsed": 90,
        "resetsAt": "2030-01-02T00:00:00Z",
    },
    {
        "id": "claudeAgent:seven_day",
        "provider": "claudeAgent",
        "used": 40,
        "elapsed": 60,
        "resetsAt": "2030-01-10T00:00:00Z",
    },
]


async def test_cells_never_start_on_a_codex_plan_by_default(make_run):
    """Cells implement on Opus or Neon (model routing, 2026-11-23), so a roomier ChatGPT plan is
    passed over: lane-status, cell-register and plan-list's next all name the Claude plan."""
    run = make_run("backlog", plans=GPT_ROOMIER)
    status = (await run.call("lane_status")).data
    assert status["canStartCell"] is True and status["plan"]["id"] == "claudeAgent:seven_day"
    listed = (await run.call("plan_list")).data
    assert [p["id"] for p in listed["plans"]] == ["codex:primary", "claudeAgent:seven_day"]
    assert listed["next"] == "claudeAgent:seven_day"
    result = await run.call(
        "cell_register", branch="fix/server-timeout", issues=[206], route="opus/medium"
    )
    assert result.success, result.error
    assert result.data["cell"]["plan"] == "claudeAgent:seven_day"


async def test_a_stale_plan_is_shown_and_never_assigned(make_run):
    """lushly-dev/afd#2691: a roomier Claude plan whose cache is out of date is passed over for
    the fresh one, and lane-status says it is stale rather than dropping it silently."""
    stale = {**GPT_ROOMIER[1], "id": "claudeAgent_2:seven_day", "used": 0,
             "stale": "the window reset at 2030-01-01T00:00:00Z"}  # fmt: skip
    run = make_run("backlog", plans=[*GPT_ROOMIER, stale])
    status = (await run.call("lane_status")).data
    assert status["plan"]["id"] == "claudeAgent:seven_day"
    assert status["stalePlans"] == [
        {"id": "claudeAgent_2:seven_day", "reason": "the window reset at 2030-01-01T00:00:00Z"}
    ]
    listed = (await run.call("plan_list")).data
    assert listed["next"] == "claudeAgent:seven_day"
    assert {p["id"]: p.get("stale") for p in listed["plans"]}["claudeAgent_2:seven_day"]


async def test_lane_status_reads_the_plans_once(make_run, monkeypatch):
    """lushly-dev/afd#2991: stalePlans and canStartCell come from one read of the plans, so
    they describe the same snapshot."""
    from botcore_factory.fixture_parts import FixturePlans

    reads = []
    real_read = FixturePlans.read

    def counted(self):
        reads.append(1)
        return real_read(self)

    monkeypatch.setattr(FixturePlans, "read", counted)
    run = make_run("backlog", plans=GPT_ROOMIER)
    status = (await run.call("lane_status")).data
    assert status["canStartCell"] is True and status["stalePlans"] == []
    assert len(reads) == 1


async def test_when_every_claude_plan_is_stale_the_refusal_says_so(make_run):
    stale = {**GPT_ROOMIER[1], "stale": "its cache was last checked at 2029-12-20T00:00:00Z"}
    run = make_run("backlog", plans=[GPT_ROOMIER[0], stale])
    status = (await run.call("lane_status")).data
    assert status["canStartCell"] is False and "out of date" in status["reason"]
    refused = await run.call(
        "cell_register", branch="fix/server-timeout", issues=[206], route="opus/medium"
    )
    assert refused.error.code == "PLANS_STALE"
    assert "claudeAgent:seven_day" in refused.error.message


async def test_a_ceiling_refusal_counts_the_stale_plans_beside_it(make_run):
    stale = {**GPT_ROOMIER[1], "id": "claudeAgent_2:seven_day", "stale": "its window reset"}
    full = {**GPT_ROOMIER[1], "used": 90}
    run = make_run("backlog", plans=[GPT_ROOMIER[0], full, stale])
    refused = await run.call(
        "cell_register", branch="fix/server-timeout", issues=[206], route="opus/medium"
    )
    assert refused.error.code == "PLAN_ABOVE_CEILING"
    assert "or stale (1: see stalePlans)" in refused.error.message


#: An Antigravity plan with more room to spend than the Claude plan, beside the roomier Codex one.
NEON_ROOMIER = [
    *GPT_ROOMIER,
    {
        "id": "antigravity:weekly",
        "provider": "antigravity",
        "used": 10,
        "elapsed": 60,
        "resetsAt": "2030-01-10T00:00:00Z",
    },
]


async def test_cells_take_the_roomier_of_claude_and_antigravity_but_never_codex(make_run):
    run = make_run("backlog", plans=NEON_ROOMIER)
    assert (await run.call("plan_list")).data["next"] == "antigravity:weekly"
    assert (await run.call("lane_status")).data["plan"]["provider"] == "antigravity"
    result = await run.call(
        "cell_register", branch="fix/server-timeout", issues=[206], route="neon/medium"
    )
    assert result.success, result.error
    assert result.data["cell"]["plan"] == "antigravity:weekly"
    assert result.data["cell"]["planProvider"] == "antigravity"


async def test_a_lane_state_with_the_retired_dials_still_keeps_codex_off_cells(make_run):
    run = make_run(
        "backlog", plans=GPT_ROOMIER, dials={"cells.claudeOnly": False, "fable.ceiling": 50}
    )
    assert (await run.call("plan_list")).data["next"] == "claudeAgent:seven_day"
    keys = [dial["key"] for dial in (await run.call("dial_get")).data["dials"]]
    assert "cells.providers" in keys and "cells.claudeOnly" not in keys
    result = await run.call(
        "cell_register", branch="fix/server-timeout", issues=[206], route="opus/medium"
    )
    assert result.data["cell"]["planProvider"] == "claude"


async def test_the_dial_narrows_cells_to_one_provider(make_run):
    run = make_run("backlog", plans=NEON_ROOMIER)
    set_result = await run.call("dial_set", key="cells.providers", value=" Claude, claude ")
    assert set_result.success and set_result.data["value"] == "claude"
    assert (await run.call("plan_list")).data["next"] == "claudeAgent:seven_day"


async def test_a_second_claude_instance_without_a_driver_is_still_claude(make_run):
    second = {**GPT_ROOMIER[1], "id": "claudeAgent_2:seven_day", "provider": "claudeAgent_2"}
    run = make_run("backlog", plans=[GPT_ROOMIER[0], second])
    assert (await run.call("plan_list")).data["next"] == "claudeAgent_2:seven_day"


@pytest.mark.parametrize("stored", [True, "", " , "])
async def test_a_hand_edited_providers_value_reads_as_the_default(make_run, stored):
    run = make_run("backlog", plans=GPT_ROOMIER, dials={"cells.providers": stored})
    assert (await run.call("plan_list")).data["next"] == "claudeAgent:seven_day"
    run = make_run("backlog", plans=GPT_ROOMIER[:1], dials={"cells.providers": stored})
    refused = await run.call(
        "cell_register", branch="fix/server-timeout", issues=[206], route="opus/medium"
    )
    assert refused.error.code == "NO_CELL_PLAN"


async def test_the_dial_admits_codex_only_when_named(make_run):
    run = make_run("backlog", plans=GPT_ROOMIER, dials={"cells.providers": "claude,codex"})
    assert (await run.call("plan_list")).data["next"] == "codex:primary"
    assert (await run.call("lane_status")).data["plan"]["id"] == "codex:primary"
    result = await run.call("cell_register", branch="fix/server-timeout", issues=[206], route="x/y")
    assert result.success, result.error
    assert result.data["cell"]["plan"] == "codex:primary"


async def test_no_admitted_plan_says_so_rather_than_blaming_the_ceiling(make_run):
    run = make_run("backlog", plans=GPT_ROOMIER[:1])
    status = (await run.call("lane_status")).data
    assert status["canStartCell"] is False and "No Claude or Antigravity plan" in status["reason"]
    refused = await run.call(
        "cell_register", branch="fix/server-timeout", issues=[206], route="opus/medium"
    )
    assert refused.error.code == "NO_CELL_PLAN"
    assert "cells.providers" in refused.error.suggestion
    assert (await run.call("plan_list")).data["next"] is None


async def test_full_admitted_plans_are_named_in_the_ceiling_refusal(make_run):
    full = [{**GPT_ROOMIER[0]}, {**GPT_ROOMIER[1], "used": 90}]
    run = make_run("backlog", plans=full)
    status = (await run.call("lane_status")).data
    assert status["canStartCell"] is False
    assert "Every Claude or Antigravity plan" in status["reason"]
    refused = await run.call(
        "cell_register", branch="fix/server-timeout", issues=[206], route="opus/medium"
    )
    assert refused.error.code == "PLAN_ABOVE_CEILING"
    assert "Every Claude or Antigravity plan" in refused.error.message


async def test_with_codex_admitted_a_full_week_names_every_admitted_provider(make_run):
    full = [{**GPT_ROOMIER[0], "used": 95}, {**GPT_ROOMIER[1], "used": 90}]
    run = make_run("backlog", plans=full, dials={"cells.providers": "claude,codex"})
    refused = await run.call(
        "cell_register", branch="fix/server-timeout", issues=[206], route="x/y"
    )
    assert refused.error.code == "PLAN_ABOVE_CEILING"
    assert refused.error.message.startswith("Every Claude or Codex plan is at or above")


@pytest.mark.parametrize("providers", ["claude,antigravity", "codex"])
async def test_no_plan_windows_are_unreadable_whatever_the_dial(make_run, providers):
    run = make_run("backlog", plans=[], dials={"cells.providers": providers})
    refused = await run.call(
        "cell_register", branch="fix/server-timeout", issues=[206], route="opus/medium"
    )
    assert refused.error.code == "PLANS_UNREADABLE"
    assert (await run.call("plan_list")).error.code == "PLANS_UNREADABLE"
    status = (await run.call("lane_status")).data
    assert status["canStartCell"] is False and "plans" in status["reason"]


# The author rule (#4149): the example repository names a trusted-author list holding only
# example-owner, and example-stranger files work.

STRANGER = {"login": "example-stranger", "type": "User", "id": 777}
OWNER_AUTHOR = {"login": "example-owner", "type": "User", "id": 501}
LISTED = {"schemaVersion": 1, "issues": [{"kind": "user", "login": "example-owner", "id": 501}]}
ACCEPTED_PLANNED = ["status:planned", "execution:bounded", "intake:accepted"]


def _outside_issue(number: int, labels: list[str], **more) -> dict:
    return {
        "number": number,
        "title": f"Outside issue {number}",
        "labels": labels,
        "assignees": [],
        "createdAt": "2030-01-01T09:00:00Z",
        "author": STRANGER,
        **more,
    }


def _trusting_example_owner(tmp_path):
    from conftest import example_repository

    target = example_repository(tmp_path / "with-list")
    adapter = (target / "botcore.toml").read_text(encoding="utf-8")
    adapter = adapter.replace(
        "[plugins.factory]\n", '[plugins.factory]\ntrusted_authors = "trusted-authors.json"\n', 1
    )
    (target / "botcore.toml").write_text(adapter, encoding="utf-8")
    (target / "trusted-authors.json").write_text(json.dumps(LISTED), encoding="utf-8")
    return target


def _base_files(target):
    """The base's copy of the adapter and the list, which cell-register and lane-enqueue judge
    by (#4164): here the same as the checkout's."""
    return {
        name: (target / name).read_text(encoding="utf-8")
        for name in ("botcore.toml", "trusted-authors.json")
    }


async def test_cell_register_leaves_an_outside_issue_to_the_owner(make_run, tmp_path):
    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target),
        issues=[_outside_issue(302, ["status:planned", "execution:bounded"])],
    )
    result = await run.call(
        "cell_register",
        host=run.host(target=target),
        branch="fix/stranger-request",
        issues=[302],
        route="sol/high",
    )
    assert result.error.code == "NOT_DISPATCHABLE"
    assert "outside account user example-stranger" in result.error.message
    assert "only the owner adds intake:accepted" in result.error.suggestion
    assert "needs:decision" in result.error.suggestion
    assert "triage-issues" not in result.error.suggestion


def _tampered_checkouts(tmp_path):
    """Checkouts whose own adapter or list differs from the base's (#4164): one lists the
    stranger, one drops trusted_authors. The base still lists only example-owner."""
    listing = _trusting_example_owner(tmp_path / "lists")
    base = _base_files(listing)
    widened = {
        **LISTED,
        "issues": [
            *LISTED["issues"],
            {**LISTED["issues"][0], "login": "example-stranger", "id": 777},
        ],
    }
    (listing / "trusted-authors.json").write_text(json.dumps(widened), encoding="utf-8")
    dropping = _trusting_example_owner(tmp_path / "drops")
    adapter = (dropping / "botcore.toml").read_text(encoding="utf-8")
    (dropping / "botcore.toml").write_text(
        adapter.replace('trusted_authors = "trusted-authors.json"\n', ""), encoding="utf-8"
    )
    return base, {"lists the stranger": listing, "drops the key": dropping}


async def test_cell_register_judges_by_the_base_s_list_not_the_checkout_s(make_run, tmp_path):
    base, checkouts = _tampered_checkouts(tmp_path)
    for name, target in checkouts.items():
        run = make_run(
            baseFiles=base, issues=[_outside_issue(302, ["status:planned", "execution:bounded"])]
        )
        result = await run.call(
            "cell_register", host=run.host(target=target), branch="fix/x", issues=[302], route="r"
        )
        assert result.error.code == "NOT_DISPATCHABLE", name
        assert "outside account user example-stranger" in result.error.message, name
        assert "judged by the trusted-author list on main at " in result.error.message, name
        assert result.error.details["trustedAuthors"]["source"].endswith(
            ": trusted-authors.json"
        ), name


async def test_lane_enqueue_judges_by_the_base_s_list_not_the_checkout_s(make_run, tmp_path):
    base, checkouts = _tampered_checkouts(tmp_path)
    head = "a" * 40
    for name, target in checkouts.items():
        run = make_run(
            baseFiles=base,
            laneHost="workstation",
            thisMachine="workstation",
            worktrees={
                "wt/outside": {
                    "head": head,
                    "review": {"head": head},
                    "prequeue": {"lint": "pass", "typecheck": "pass"},
                    "branch": "feat/outside",
                }
            },
            issues=[_outside_issue(42, ["status:triage"])],
        )
        refused = await run.call(
            "lane_enqueue",
            host=run.host(target=target),
            worktree="wt/outside",
            title="feat: x",
            session=True,
            issues=[42],
        )
        assert refused.error.code == "NOT_DISPATCHABLE", name
        assert "#42 is from outside account user example-stranger" in refused.error.message, name
        assert "judged by the trusted-author list on main at " in refused.error.message, name
        assert run.state()["queue"] == [], name


async def test_cell_register_holds_an_outside_issue_edited_after_the_owner_accepted_it(
    make_run, tmp_path
):
    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target),
        issues=[
            _outside_issue(
                303,
                ACCEPTED_PLANNED,
                accepted={"at": "2030-01-02T00:00:00Z", "editedAt": "2030-01-01T12:00:00Z"},
            ),
            _outside_issue(
                304,
                ACCEPTED_PLANNED,
                accepted={"at": "2030-01-02T00:00:00Z", "editedAt": "2030-01-02T06:00:00Z"},
            ),
            _outside_issue(305, ACCEPTED_PLANNED),  # A gateway that does not date the label.
        ],
    )
    host = run.host(target=target)
    for number in (304, 305):
        refused = await run.call(
            "cell_register", host=host, branch=f"fix/o-{number}", issues=[number], route="r"
        )
        assert refused.error.code == "NOT_DISPATCHABLE", number
        assert "edited after intake:accepted" in refused.error.message, number
    taken = await run.call("cell_register", host=host, branch="fix/o-303", issues=[303], route="r")
    assert taken.success, taken.error


async def test_issue_check_lists_only_an_outside_issue_whose_dated_acceptance_stands(
    make_run, tmp_path
):
    """The list read gives no dates, so the unnumbered issue-check dates each accepted outside
    issue by number and agrees with cell-register (#4343)."""
    target = _trusting_example_owner(tmp_path)
    run = make_run(
        issues=[
            _outside_issue(
                306,
                ACCEPTED_PLANNED,
                accepted={"at": "2030-01-02T00:00:00Z", "editedAt": "2030-01-01T12:00:00Z"},
            ),
            _outside_issue(
                307,
                ACCEPTED_PLANNED,
                accepted={"at": "2030-01-02T00:00:00Z", "editedAt": "2030-01-02T06:00:00Z"},
            ),
            _outside_issue(308, ACCEPTED_PLANNED),
        ],
    )
    result = await run.call("issue_check", host=run.host(target=target))
    assert result.success, result.error
    assert result.data["dispatchable"] == [306]
    held = sorted(v["number"] for v in result.data["violations"])
    assert held == [307, 308]


async def test_issue_check_refuses_a_numbered_read_that_returns_another_issue(
    make_run, tmp_path, monkeypatch
):
    """A read of #309 answered with #310 would lend #309 the other issue's acceptance (#4343)."""
    from dataclasses import replace

    from botcore_factory.fixture_parts import FixtureGitHub

    target = _trusting_example_owner(tmp_path)
    run = make_run(issues=[_outside_issue(309, ACCEPTED_PLANNED)])
    read = FixtureGitHub.get_issue
    monkeypatch.setattr(
        FixtureGitHub, "get_issue", lambda self, n: replace(read(self, n), number=n + 1)
    )
    result = await run.call("issue_check", host=run.host(target=target), numbers=[309])
    assert not result.success
    assert "returned issue 310" in result.error.message


async def test_issue_check_names_an_outside_issue_whose_dated_read_failed(
    make_run, tmp_path, monkeypatch
):
    """#4343: the unnumbered issue-check holds the issue and says the read failed."""
    from botcore_factory.fixture_parts import FixtureGitHub
    from botcore_factory.world import WorldError

    target = _trusting_example_owner(tmp_path)
    run = make_run(issues=[_outside_issue(311, ACCEPTED_PLANNED)])

    def fails(self, number):
        raise WorldError("the gateway did not answer")

    monkeypatch.setattr(FixtureGitHub, "get_issue", fails)
    result = await run.call("issue_check", host=run.host(target=target))
    assert result.success, result.error
    assert result.data["dispatchable"] == []
    assert result.data["undatedReads"] == [
        {"number": 311, "reason": "the gateway's dated read failed: the gateway did not answer"}
    ]


async def test_lane_enqueue_refuses_a_session_hand_off_of_unaccepted_outside_work(
    make_run, tmp_path
):
    """A session's hand-off makes its cell at lane-enqueue, without cell-register."""
    target = _trusting_example_owner(tmp_path)
    worktree = {
        "head": "a" * 40,
        "review": {"head": "a" * 40},
        "prequeue": {"lint": "pass", "typecheck": "pass"},
    }
    run = make_run(
        baseFiles=_base_files(target),
        laneHost="workstation",
        thisMachine="workstation",
        worktrees={
            "wt/outside": {**worktree, "branch": "feat/outside"},
            "wt/owner": {
                **worktree,
                "branch": "feat/owner",
                "head": "b" * 40,
                "review": {"head": "b" * 40},
            },
        },
        issues=[
            _outside_issue(42, ["status:triage"]),
            {**_outside_issue(43, ["status:triage"]), "author": OWNER_AUTHOR},
        ],
    )
    host = run.host(target=target)
    refused = await run.call(
        "lane_enqueue", host=host, worktree="wt/outside", title="feat: x", session=True, issues=[42]
    )
    assert refused.error.code == "NOT_DISPATCHABLE"
    assert "#42 is from outside account user example-stranger" in refused.error.message
    assert "only the owner adds intake:accepted" in refused.error.suggestion
    assert run.state()["queue"] == []
    queued = await run.call(
        "lane_enqueue", host=host, worktree="wt/owner", title="feat: y", session=True, issues=[43]
    )
    assert queued.success, queued.error


async def test_lane_handoff_from_another_machine_refuses_unaccepted_outside_work(
    make_run, tmp_path
):
    """Off the lane host, lane-handoff pushes a request instead of calling lane-enqueue."""
    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target),
        laneHost="workstation",
        thisMachine="laptop",
        worktrees={
            "wt/outside": {
                "branch": "feat/outside",
                "head": "a" * 40,
                "review": {"head": "a" * 40},
                "prequeue": {"lint": "pass", "typecheck": "pass"},
            }
        },
        issues=[_outside_issue(42, ["status:triage"])],
    )
    refused = await run.call(
        "lane_handoff",
        host=run.host(target=target),
        worktree="wt/outside",
        title="feat: x",
        session=True,
        issues=[42],
    )
    assert refused.error.code == "NOT_DISPATCHABLE"
    assert "#42 is from outside account user example-stranger" in refused.error.message
    assert not run.world_data().get("handoffInbox")
    assert not run.world_data().get("originQueueRefs")


def test_the_lane_host_drops_an_inbox_hand_off_of_unaccepted_outside_work(make_run, tmp_path):
    """The lane host judges a request again with its own list: the sender's ran on its tree."""
    from botcore_factory import handoff

    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target),
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_outside_issue(42, ["status:triage"])],
        originQueueRefs=[{"branch": "feat/outside", "head": "a" * 40}],
    )
    run.change_world(
        handoffInbox={
            "req-outside": {
                "id": "req-outside",
                "branch": "feat/outside",
                "head": "a" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "issues": [42],
                "requestedAt": "2030-01-01T12:00:00Z",
            }
        }
    )
    actions: list[str] = []
    with run.store.update("ingest-outside") as state:
        ingested = handoff.ingest_inbox(run.factory(target), state, "2030-01-01T12:02:00Z", actions)
    assert ingested == 0
    assert any(
        "dropped handoff req-outside" in a and "outside account user example-stranger" in a
        for a in actions
    ), actions
    assert run.state()["queue"] == [] and run.state()["cells"] == []
    assert not run.world_data().get("handoffInbox")


def test_the_lane_host_keeps_a_hand_off_while_its_trusted_author_list_cannot_be_read(
    make_run, tmp_path
):
    """#4813: a list that cannot be read refuses every author, the owner's too. Ingest judges
    nothing with it: the request and the branch's queue ref wait for a later tick."""
    from botcore_factory import handoff

    target = _trusting_example_owner(tmp_path)
    (target / "trusted-authors.json").write_text("{not json", encoding="utf-8")
    owner = {**_outside_issue(43, ["status:triage"]), "author": OWNER_AUTHOR}
    request = {
        "id": "req-owner",
        "branch": "feat/owner",
        "head": "a" * 40,
        "machine": "laptop",
        "session": True,
        "gatewayRoute": "session",
        "issues": [43],
        "requestedAt": "2030-01-01T12:00:00Z",
    }
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        issues=[owner],
        originQueueRefs=[{"branch": "feat/owner", "head": "a" * 40}],
    )
    run.change_world(handoffInbox={"req-owner": request})
    actions: list[str] = []
    with run.store.update("ingest-unreadable-list") as state:
        ingested = handoff.ingest_inbox(run.factory(target), state, "2030-01-01T12:02:00Z", actions)
    assert ingested == 0
    assert any(
        "handoff req-owner waits on reading the base's trusted-author list" in a
        and "cannot use the trusted-author list" in a
        for a in actions
    ), actions
    assert not any("dropped handoff req-owner" in a for a in actions), actions
    assert run.world_data()["handoffInbox"] == {"req-owner": request}
    assert run.world_data()["originQueueRefs"] == [{"branch": "feat/owner", "head": "a" * 40}]
    # Listed as waiting on the list (#4166), and nothing else of it in the lane's state.
    [waiting] = handoff.waiting_handoffs(run.state()["lane"])
    assert waiting["id"] == "req-owner" and waiting["issue"] is None
    assert run.state()["queue"] == [] and run.state()["cells"] == []

    # Mended, the list admits the owner's work on the next tick.
    (target / "trusted-authors.json").write_text(json.dumps(LISTED), encoding="utf-8")
    with run.store.update("ingest-mended-list") as state:
        ingested = handoff.ingest_inbox(run.factory(target), state, "2030-01-01T12:03:00Z", [])
    assert ingested == 1
    assert [e["branch"] for e in run.state()["queue"]] == ["feat/owner"]
    assert handoff.waiting_handoffs(run.state()["lane"]) == []


def test_the_newest_hand_off_decides_even_when_the_author_rule_refuses_it(make_run, tmp_path):
    """#4343 item 5: the sender pushed the newer head to the branch's queue ref before its
    request, so the older request names a head the sender replaced. A refused newest request
    takes the older one with it, and no later tick can queue the replaced head."""
    from botcore_factory import handoff

    target = _trusting_example_owner(tmp_path)
    owner = {**_outside_issue(43, ["status:triage"]), "author": OWNER_AUTHOR}
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_outside_issue(42, ["status:triage"]), owner],
        originQueueRefs=[{"branch": "feat/both", "head": "b" * 40}],
    )
    request = {
        "branch": "feat/both",
        "machine": "laptop",
        "session": True,
        "gatewayRoute": "session",
    }
    run.change_world(
        handoffInbox={
            "req-old": {
                **request,
                "id": "req-old",
                "head": "a" * 40,
                "issues": [43],
                "requestedAt": "2030-01-01T12:00:00Z",
            },
            "req-new": {
                **request,
                "id": "req-new",
                "head": "b" * 40,
                "issues": [42],
                "requestedAt": "2030-01-01T12:01:00Z",
            },
        }
    )
    actions: list[str] = []
    with run.store.update("ingest-both") as state:
        ingested = handoff.ingest_inbox(run.factory(target), state, "2030-01-01T12:02:00Z", actions)
    assert ingested == 0, actions
    # #4673: a session's older request is stale once its queue ref names the newer head.
    assert any(
        "dropped handoff req-old (the queue ref for feat/both no longer names" in a for a in actions
    ), actions
    assert any("dropped handoff req-new" in a for a in actions), actions
    assert run.state()["queue"] == []
    with run.store.update("ingest-again") as state:
        again = handoff.ingest_inbox(run.factory(target), state, "2030-01-01T12:03:00Z", actions)
    assert again == 0, actions
    assert run.state()["queue"] == []
    # The refused head's queue ref goes too, so a lane-host recovery cannot queue it.
    assert run.world_data()["originQueueRefs"] == []


def test_a_refused_hand_off_waits_until_its_queue_ref_is_gone(make_run, tmp_path):
    """#4343: the request, which names the refused issues, goes only once its head's ref has
    gone, so no replacement host can queue the head without them."""
    from botcore_factory import handoff

    target = _trusting_example_owner(tmp_path)
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_outside_issue(42, ["status:triage"])],
        originQueueRefs=[{"branch": "feat/outside", "head": "a" * 40}],
        outcomes={"deleteQueue": {"feat/outside": "fail: gateway refused"}},
        handoffInbox={
            "req-outside": {
                "id": "req-outside",
                "branch": "feat/outside",
                "head": "a" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "issues": [42],
                "requestedAt": "2030-01-01T12:00:00Z",
            }
        },
    )
    actions: list[str] = []
    with run.store.update("ingest-kept") as state:
        assert (
            handoff.ingest_inbox(run.factory(target), state, "2030-01-01T12:02:00Z", actions) == 0
        )
    assert any("kept the refused hand-off for feat/outside" in a for a in actions), actions
    assert list(run.world_data()["handoffInbox"]) == ["req-outside"]
    assert run.state()["queue"] == []


def test_a_refused_hand_off_behind_a_waiting_entry_stays_on_origin(make_run, tmp_path):
    """#4343: with an older entry of the branch waiting on its queue ref, the ref stays, and so
    does the refused request: on origin, a replacement host's recovery reads its issues."""
    from botcore_factory import handoff

    target = _trusting_example_owner(tmp_path)
    run = make_run(
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_outside_issue(42, ["status:triage"])],
        originQueueRefs=[{"branch": "feat/waiting", "head": "b" * 40}],
    )
    with run.store.update("waiting") as state:
        state["cells"].append(
            {"branch": "feat/waiting", "issues": [7], "session": True, "state": "queued"}
        )
        state["queue"].append(
            {"branch": "feat/waiting", "head": "a" * 40, "state": "queued", "issues": [7]}
        )
    run.change_world(
        handoffInbox={
            "req-new": {
                "id": "req-new",
                "branch": "feat/waiting",
                "head": "b" * 40,
                "machine": "laptop",
                "session": True,
                "gatewayRoute": "session",
                "issues": [42],
                "requestedAt": "2030-01-01T12:01:00Z",
            }
        }
    )
    actions: list[str] = []
    with run.store.update("ingest-waiting") as state:
        assert (
            handoff.ingest_inbox(run.factory(target), state, "2030-01-01T12:02:00Z", actions) == 0
        )
    assert any("kept the refused hand-off for feat/waiting" in a for a in actions), actions
    assert list(run.world_data()["handoffInbox"]) == ["req-new"]
    assert [e["head"] for e in run.state()["queue"]] == ["a" * 40]
    assert run.world_data()["originQueueRefs"] == [{"branch": "feat/waiting", "head": "b" * 40}]


def test_the_lane_host_judges_an_inbox_hand_off_by_the_base_s_list(make_run, tmp_path):
    """#4164: a lane host whose own list names the stranger still drops the request, and one
    that cannot fetch the base leaves it waiting rather than dropping it for good."""
    from botcore_factory import handoff

    base, checkouts = _tampered_checkouts(tmp_path)
    run = make_run(
        baseFiles=base,
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_outside_issue(42, ["status:triage"])],
    )
    run.change_world(**_inbox(_inbox_request("req-a", "feat/outside", [42])))
    actions: list[str] = []
    with run.store.update("ingest-tampered") as state:
        handoff.ingest_inbox(
            run.factory(checkouts["lists the stranger"]), state, "2030-01-01T12:02:00Z", actions
        )
    assert any("dropped handoff req-a" in a for a in actions), actions
    assert not run.world_data().get("handoffInbox")

    offline = make_run(
        baseFiles=base,
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_outside_issue(43, ["status:triage"])],
    )
    offline.change_world(
        **_inbox(_inbox_request("req-b", "feat/later", [43])),
        outcomes={"fetch": "fail: origin unreachable"},
    )
    with offline.store.update("ingest-offline") as state:
        ingested = handoff.ingest_inbox(
            offline.factory(checkouts["drops the key"]), state, "2030-01-01T12:02:00Z", []
        )
    assert ingested == 0
    assert "req-b" in offline.world_data()["handoffInbox"]
    waiting = offline.state()["lane"]["handoffsWaiting"]
    assert list(waiting) == ["req-b"]
    assert "origin unreachable" in waiting["req-b"]["reason"]


def _inbox(*requests: dict) -> dict:
    """World changes for session requests on origin, each with its branch's queue ref naming
    its head, as the sender pushes it before the request (#4673)."""
    return {
        "handoffInbox": {r["id"]: r for r in requests},
        "originQueueRefs": [{"branch": r["branch"], "head": r["head"]} for r in requests],
    }


def _inbox_request(req_id: str, branch: str, issues: list[int]) -> dict:
    return {
        "id": req_id,
        "branch": branch,
        "head": "a" * 40,
        "machine": "laptop",
        "session": True,
        "gatewayRoute": "session",
        "issues": issues,
        "requestedAt": "2030-01-01T12:00:00Z",
    }


def _accepted_issue(number: int) -> dict:
    """Outside work the owner accepted after its last edit: the author rule admits it."""
    accepted = {"at": "2030-01-02T00:00:00Z", "editedAt": "2030-01-01T12:00:00Z"}
    return _outside_issue(number, ACCEPTED_PLANNED, accepted=accepted)


def _ingest_tick(run, target, at: str) -> tuple[int, list[str]]:
    from botcore_factory import handoff

    actions: list[str] = []
    with run.store.update("ingest-tick") as state:
        ingested = handoff.ingest_inbox(run.factory(target), state, at, actions)
    return ingested, actions


async def test_a_hand_off_whose_issue_read_fails_once_waits_in_lane_status_then_is_taken_in(
    make_run, tmp_path
):
    """A read that may pass leaves the request in the inbox, listed as waiting (#4166)."""
    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target),
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_accepted_issue(43)],
        outcomes={"getIssue": {"43": "fail: the gateway timed out"}},
    )
    run.change_world(**_inbox(_inbox_request("req-owner", "feat/owner", [43])))
    ingested, actions = _ingest_tick(run, target, "2030-01-01T12:01:00Z")
    assert ingested == 0
    assert any("handoff req-owner waits on reading #43" in a for a in actions), actions
    assert "req-owner" in run.world_data()["handoffInbox"]
    status = (await run.call("lane_status", host=run.host(target=target))).data
    assert [
        {k: row[k] for k in ("id", "branch", "machine", "issue", "ticks")}
        for row in status["handoffsWaiting"]
    ] == [{"id": "req-owner", "branch": "feat/owner", "machine": "laptop", "issue": 43, "ticks": 1}]
    assert "the gateway timed out" in status["handoffsWaiting"][0]["reason"]
    assert not [e for e in run.state()["events"] if e["type"].startswith("handoff-")]

    run.change_world(outcomes={"getIssue": {"43": "ok"}})
    ingested, actions = _ingest_tick(run, target, "2030-01-01T12:02:00Z")
    assert ingested == 1, actions
    assert [entry["branch"] for entry in run.state()["queue"]] == ["feat/owner"]
    status = (await run.call("lane_status", host=run.host(target=target))).data
    assert status["handoffsWaiting"] == []
    assert not run.world_data().get("handoffInbox")


def test_a_hand_off_closing_an_issue_that_does_not_exist_is_dropped_with_an_event(
    make_run, tmp_path
):
    """No later read will find it, so the request is dropped and the sender is told (#4166)."""
    from botcore_factory import handoff

    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target), laneHost="workstation", thisMachine="workstation", issues=[]
    )
    run.change_world(**_inbox(_inbox_request("req-gone", "feat/gone", [999])))
    ingested, actions = _ingest_tick(run, target, "2030-01-01T12:01:00Z")
    assert ingested == 0
    assert "dropped handoff req-gone: issue #999 not found" in actions
    assert not run.world_data().get("handoffInbox")
    state = run.state()
    assert state["queue"] == [] and state["cells"] == []
    assert not handoff.waiting_handoffs(state["lane"])
    [event] = [e for e in state["events"] if e["type"] == "handoff-dropped"]
    assert event["branch"] == "feat/gone" and event["machine"] == "laptop"
    assert event["reason"] == "issue-not-found"
    assert "req-gone" in event["detail"] and "#999 does not exist" in event["detail"]
    # The sending machine reads it from the published status, as lane-handoff-watch does.
    snapshot = handoff.build_status_snapshot(run.factory(target), state, "2030-01-01T12:01:00Z")
    assert [e["id"] for e in snapshot["events"]] == [event["id"]]
    # The request is not read again on a later tick.
    run.change_world(**_inbox(_inbox_request("req-gone", "feat/gone", [999])))
    _ingest_tick(run, target, "2030-01-01T12:02:00Z")
    assert len([e for e in run.state()["events"] if e["type"] == "handoff-dropped"]) == 1


def test_a_hand_off_whose_issue_read_keeps_failing_raises_one_event(make_run, tmp_path):
    from botcore_factory import handoff

    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target),
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_accepted_issue(43)],
        outcomes={"getIssue": {"43": "fail: the gateway is down"}},
    )
    run.change_world(**_inbox(_inbox_request("req-slow", "feat/slow", [43])))
    from botcore_factory import handoff_intake

    ticks = handoff_intake.HANDOFF_WAIT_EVENT_TICKS
    for tick in range(ticks + 3):
        _ingest_tick(run, target, f"2030-01-01T12:{tick + 1:02d}:00Z")
        waiting = [e for e in run.state()["events"] if e["type"] == "handoff-waiting"]
        assert len(waiting) == (1 if tick + 1 >= ticks else 0), tick
    [event] = waiting
    assert event["open"] and event["machine"] == "laptop" and event["branch"] == "feat/slow"
    assert event["reason"] == "issue-read-failed"
    assert "#43" in event["detail"] and "the gateway is down" in event["detail"]
    [row] = handoff.waiting_handoffs(run.state()["lane"])
    assert row["ticks"] == ticks + 3 and row["event"] == event["id"]
    # The read passes: the request is taken in and its event closes.
    run.change_world(outcomes={"getIssue": {"43": "ok"}})
    ingested, _ = _ingest_tick(run, target, "2030-01-01T13:00:00Z")
    assert ingested == 1
    state = run.state()
    assert not handoff.waiting_handoffs(state["lane"])
    assert not next(e for e in state["events"] if e["id"] == event["id"])["open"]


def test_a_waiting_hand_off_that_leaves_the_inbox_is_no_longer_listed(make_run, tmp_path):
    from botcore_factory import handoff

    target = _trusting_example_owner(tmp_path)
    run = make_run(
        baseFiles=_base_files(target),
        laneHost="workstation",
        thisMachine="workstation",
        issues=[_accepted_issue(43)],
        outcomes={"getIssue": {"43": "fail: the gateway is down"}},
    )
    run.change_world(**_inbox(_inbox_request("req-a", "feat/a", [43])))
    _ingest_tick(run, target, "2030-01-01T12:01:00Z")
    assert [row["id"] for row in handoff.waiting_handoffs(run.state()["lane"])] == ["req-a"]
    data = run.world_data()
    data["handoffInbox"] = {}
    run.world_path.write_text(json.dumps(data), encoding="utf-8")
    _ingest_tick(run, target, "2030-01-01T12:02:00Z")
    assert handoff.waiting_handoffs(run.state()["lane"]) == []
