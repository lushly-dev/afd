"""The real world, without reaching GitHub, git remotes or T3 Code.

gh and git are answered by a recording fake ``run``: the tests check the exact argument lists
the plugin would run. The clock, this machine's memory and disk, and its processes are real.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path

import pytest

from botcore_factory.real_system import count_runner_jobs, find_node_bin, node_roots
from botcore_factory.real_world import (
    _PLAIN_DIFF,
    CliGit,
    GhGitHub,
    LocalMachine,
    OsProcesses,
    SystemClock,
    T3Plans,
    make_runner,
    real_world,
    resolve_program,
    run_process,
)
from botcore_factory.world import HostRecord, World, WorldError

AUTHOR = "The Owner\nowner@example.org\n"


class FakeRun:
    """Answers argument lists from a table; records every call."""

    def __init__(self, answers=None, fail=None):
        self.answers = answers or {}
        self.fail = fail or {}
        self.calls: list[tuple[list[str], str | None]] = []

    def __call__(self, args, stdin=None, check=True):
        self.calls.append((list(args), stdin))
        key = " ".join(args[:3])
        if key in self.fail and check:
            raise WorldError(self.fail[key])
        return self.answers.get(key, "")


def issue_row(number, labels=(), assignees=()):
    return {
        "number": number,
        "title": f"Issue {number}",
        "state": "OPEN",
        "labels": [{"name": name} for name in labels],
        "assignees": [{"login": login} for login in assignees],
        "createdAt": "2030-01-01T09:00:00Z",
    }


def test_gh_reads_issues_as_argument_lists():
    run = FakeRun({"gh issue list": json.dumps([issue_row(5, ["status:planned"], ["owner"])])})
    # The list names the repository get_issue reads, so GH_REPO cannot point it elsewhere.
    issues = GhGitHub(run, repository="example/repo").list_issues()
    assert issues[0].labels == ("status:planned",) and issues[0].assigned
    assert run.calls == [
        (
            [
                "gh",
                "issue",
                "list",
                "--repo",
                "example/repo",
                "--state",
                "open",
                "--limit",
                "2000",
                "--json",
                "number,title,state,labels,assignees,createdAt,author,url,parent",
            ],
            None,
        )
    ]


def test_gh_and_the_gateway_read_an_issue_s_author_as_a_kind_a_login_and_an_id(tmp_path):
    """The issue list's authors come from GraphQL, with the actor type and numeric id gh leaves
    out (#4168); GraphQL spells a bot's login bare and the gateway (REST) <slug>[bot]. Both
    reduce to the same identity, and an author neither can read is None (#4149)."""
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.labels import Identity

    def row(number):
        return {**issue_row(number), "url": f"https://github.com/lushly-dev/afd/issues/{number}"}

    rows = [
        {**row(1), "author": {"login": "app/factory-bot", "is_bot": True}},
        {**row(2), "author": {"login": "owner-person", "is_bot": False}},
        {**row(3), "author": {"login": "owner-person", "is_bot": False}},
        {**row(4), "author": None},
        {**issue_row(5), "author": {"login": "owner-person", "is_bot": False}},
    ]
    graphql = {
        "data": {
            "repository": {
                "i1": {"author": {"__typename": "Bot", "login": "factory-bot", "databaseId": 2}},
                "i2": {"author": {"__typename": "User", "login": "owner-person", "databaseId": 1}},
                "i3": {"author": {"__typename": "Mannequin", "login": "owner-person"}},
                "i4": {"author": None},
            }
        }
    }
    run = FakeRun({"gh issue list": json.dumps(rows), "gh api graphql": json.dumps(graphql)})
    issues = GhGitHub(run, repository="o/r").list_issues()
    assert [issue.author for issue in issues] == [
        Identity("app", "factory-bot", 2),
        Identity("user", "owner-person", 1),
        None,  # A mannequin, whatever its login.
        None,
        None,  # A row whose URL names no issue is never asked about.
    ]
    query = run.calls[1][0]
    assert query[:3] == ["gh", "api", "graphql"] and query[5:] == [
        "-f",
        "owner=lushly-dev",
        "-f",
        "name=afd",
    ]
    assert re.findall(r"i(\d+): issue", query[4]) == ["1", "2", "3", "4"]
    gw = FakeGatewayHarness(
        tmp_path,
        repo="lushly-dev/afd",
        fixture={
            "issues": [
                {
                    "number": 7,
                    "title": "Issue 7",
                    "state": "open",
                    "author": {
                        "login": "factory-bot[bot]",
                        "type": "Bot",
                        "id": 2,
                        "association": "NONE",
                    },
                },
                {"number": 8, "title": "Issue 8", "state": "open"},
            ]
        },
    )
    run = FakeRun({"gh repo view": json.dumps({"nameWithOwner": "lushly-dev/afd"})})
    github = GhGitHub(run, gateway=gw.client("lane"))
    assert github.get_issue(7).author == Identity("app", "factory-bot", 2)
    assert github.get_issue(8).author is None


def test_a_read_at_the_limit_is_refused_as_possibly_cut():
    rows = json.dumps([issue_row(n) for n in range(1, 2001)])
    with pytest.raises(WorldError, match="read limit"):
        GhGitHub(FakeRun({"gh issue list": rows}), repository="o/r").list_issues()
    with pytest.raises(WorldError, match="read limit"):
        GhGitHub(
            FakeRun({"gh pr list": json.dumps([{"number": n} for n in range(2000)])}),
            repository="o/r",
        ).open_pull_requests()


def test_a_failed_or_garbled_read_raises():
    with pytest.raises(WorldError, match="HTTP 502"):
        GhGitHub(FakeRun(fail={"gh issue list": "HTTP 502"}), repository="o/r").list_issues()
    with pytest.raises(WorldError, match="not JSON"):
        GhGitHub(FakeRun({"gh issue list": "<html>"}), repository="o/r").list_issues()


def test_gh_issue_view_comments_and_prs(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path,
        repo="lushly-dev/afd",
        fixture={
            "issues": [
                {
                    "number": 7,
                    "title": "Issue 7",
                    "state": "open",
                    "comments": [
                        {"id": 1, "body": "hi", "author": "jason", "at": "2030-01-01T09:00:00Z"}
                    ],
                }
            ]
        },
    )
    run = FakeRun(
        {
            "gh pr list": json.dumps(
                [
                    {
                        "number": 9,
                        "headRefName": "fix/a",
                        "closingIssuesReferences": [
                            {
                                "number": 7,
                                "repository": {"name": "afd", "owner": {"login": "Lushly-Dev"}},
                            },
                            # #4673: another repository's issue 8 is not this one's #8.
                            {
                                "number": 8,
                                "repository": {"name": "other", "owner": {"login": "lushly-dev"}},
                            },
                            {"number": 6},
                        ],
                    }
                ]
            ),
            "gh repo view": json.dumps({"nameWithOwner": "lushly-dev/afd"}),
        }
    )
    github = GhGitHub(run, gateway=gw.client("lane"))
    assert github.get_issue(7).number == 7
    assert github.comments(7)[0].author == "jason"
    [pull] = github.open_pull_requests()
    assert pull.closes == (7,)
    assert pull.foreign_closes == ("lushly-dev/other#8", "<unknown>#6")
    assert github.repository() == "lushly-dev/afd" == github.repository()
    assert [args[:3] for args, _ in run.calls].count(["gh", "repo", "view"]) == 1
    assert [cmd for _, cmd, _ in gw.calls] == ["issue-get", "comment-list"]


def test_gh_writes_labels_comments_and_variables(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path,
        repo="o/r",
        fixture={
            "issues": [
                {
                    "number": 7,
                    "title": "Issue 7",
                    "state": "open",
                    "labels": ["status:planned", "status:triage"],
                }
            ]
        },
    )
    run = FakeRun()
    github = GhGitHub(run, gateway=gw.client("owner"), repository="o/r")
    github.edit_labels(7, add=["status:in-progress"], remove=["status:planned", "status:triage"])
    comment = github.add_comment(7, "body text")
    github.set_variable("FACTORY_LANE_HOST", "workstation")
    assert comment.id
    assert run.calls == []
    assert [cmd for _, cmd, _ in gw.calls] == ["issue-label", "issue-comment", "variable-set"]
    issue = gw.raw_github.issue("o/r", 7)
    assert issue is not None and issue["labels"] == ["status:in-progress"]
    assert any(c["body"] == "body text" for c in issue["comments"])
    assert gw.raw_github.variable("o/r", "FACTORY_LANE_HOST") == "workstation"


def test_an_unset_variable_is_none_but_a_failed_read_raises():
    assert (
        GhGitHub(FakeRun({"gh variable get": "workstation\n"})).get_variable("X") == "workstation"
    )
    unset = FakeRun(fail={"gh variable get": "variable X was not found"})
    assert GhGitHub(unset).get_variable("X") is None
    with pytest.raises(WorldError):
        GhGitHub(FakeRun(fail={"gh variable get": "HTTP 401"})).get_variable("X")


def test_git_reads_host_records_from_origin_refs_and_worktrees():
    record = {"id": "workstation", "cores": 16, "suggestedSlots": 4, "missing": ["x"]}
    run = FakeRun(
        {
            "git for-each-ref --format=%(refname)": "refs/factory/hosts/workstation\n",
            "git show refs/factory/hosts/workstation:host.json": json.dumps(record),
            "git -C wt": " M src/a.ts\n?? new.ts\nR  old.ts -> moved.ts\n",
        }
    )
    git = CliGit(run)
    [found] = git.host_records()
    assert (found.id, found.cores, found.suggested_slots, found.missing) == (
        "workstation",
        16,
        4,
        ("x",),
    )
    assert run.calls[0][0] == [
        "git",
        "fetch",
        "--quiet",
        "--no-tags",
        "--prune",
        "origin",
        "+refs/factory/hosts/*:refs/factory/hosts/*",
    ]
    assert git.uncommitted("wt") == ["src/a.ts", "new.ts", "moved.ts"]
    assert CliGit(FakeRun(fail={"git -C wt": "detached"})).branch("wt") is None


def test_git_diffs_and_pushes_the_queue_ref_as_argument_lists(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    run = FakeRun({"git -C wt": "lefthook.yml\nsrc/a.ts\n"})
    git = CliGit(run)
    assert git.changed_files("wt", "abc123") == ["lefthook.yml", "src/a.ts"]
    git.changed_files("wt")
    assert [args for args, _ in run.calls] == [
        ["git", "-C", "wt", *_PLAIN_DIFF, "--name-only", "abc123...HEAD"],
        ["git", "-C", "wt", *_PLAIN_DIFF, "--name-only", "origin/HEAD...HEAD"],
    ]

    # Queue-ref pushes go through gateway branch-push on the cell route, never git push.
    origin = tmp_path / "origin.git"
    repo = tmp_path / "cell"
    repo.mkdir()
    real = make_runner(str(repo))
    real(["git", "init", "--bare", "-q", str(origin)])
    real(["git", "init", "-q", "--initial-branch=main"])
    real(["git", "config", "user.name", "Owner"])
    real(["git", "config", "user.email", "owner@example.org"])
    (repo / "a.txt").write_text("hi\n", encoding="utf-8")
    real(["git", "add", "a.txt"])
    real(["git", "commit", "-q", "-m", "fix: a"])
    head = real(["git", "rev-parse", "HEAD"]).strip()
    real(["git", "remote", "add", "origin", str(origin)])

    gw = FakeGatewayHarness(tmp_path / "gw", origin=origin)
    cell_git = CliGit(real, str(repo), gateway=gw.client("cell"), repository=gw.repo)
    cell_git.push_queue_ref(str(repo), "fix/a", head)
    assert gw.raw_github.ref(gw.repo, "refs/factory/queue/fix/a") == head
    assert gw.calls[-1][0] == "cell" and gw.calls[-1][1] == "branch-push"
    assert gw.calls[-1][2]["ref"] == "refs/factory/queue/fix/a"


def test_the_system_clock_is_utc():
    assert SystemClock().now().tzinfo is not None


def test_this_machine_reports_itself():
    machine = LocalMachine()
    assert machine.id()
    assert machine.cores() >= 1
    assert machine.memory_gb() > 0 and 0 < machine.free_memory_gb() <= machine.memory_gb()
    assert machine.free_disk_gb(".") > 0


def test_runner_jobs_count_runner_worker_processes(tmp_path: Path):
    # A /proc with two runner jobs, the runner's listener, a shell and a non-process entry.
    for pid, comm in (("101", "Runner.Worker"), ("102", "Runner.Listener"), ("103", "bash")):
        (tmp_path / pid).mkdir()
        (tmp_path / pid / "comm").write_text(f"{comm}\n")
    (tmp_path / "104").mkdir()  # Exited while it was read: no comm.
    (tmp_path / "105").mkdir()
    (tmp_path / "105" / "comm").write_text("Runner.Worker\n")
    (tmp_path / "106").mkdir()  # A name that is not UTF-8 does not stop the count.
    (tmp_path / "106" / "comm").write_bytes(b"\xff\xfeodd\n")
    (tmp_path / "107").mkdir()
    (tmp_path / "107" / "comm").write_text("Runner.Worker\n")
    (tmp_path / "meminfo").write_text("MemTotal: 1 kB\n")
    assert count_runner_jobs(tmp_path) == 3
    assert count_runner_jobs(tmp_path / "missing") == 0
    assert LocalMachine().runner_jobs() >= 0


def test_processes_are_alive_until_they_exit():
    processes = OsProcesses()
    me = os.getpid()
    assert processes.alive(me)
    assert processes.alive(me, processes.start_time(me))
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait()
    assert not processes.alive(child.pid)


def test_a_reused_pid_is_not_the_lock_holder():
    processes = OsProcesses()
    me = os.getpid()
    if processes.start_time(me) is None:
        pytest.skip("This platform does not report process start times")
    assert not processes.alive(me, processes.start_time(me) - 3600)


def test_processes_run_argument_lists_without_a_shell(tmp_path):
    done = OsProcesses().run([sys.executable, "-c", "print('ok')"], str(tmp_path))
    assert (done.returncode, done.stdout.strip()) == (0, "ok")
    out = make_runner(str(tmp_path))([sys.executable, "-c", "print('two')"])
    assert out.strip() == "two"
    with pytest.raises(WorldError, match="failed"):
        make_runner(str(tmp_path))([sys.executable, "-c", "import sys; sys.exit('bad')"])


def test_a_missing_program_is_a_world_error():
    with pytest.raises(WorldError, match="not on PATH"):
        resolve_program("botcore-factory-no-such-program")
    with pytest.raises(WorldError):
        run_process(["botcore-factory-no-such-program"])


def test_a_squash_body_reads_every_page_of_commits(tmp_path):
    """Merge runs through gateway pr-merge (which builds the squash body across every page of
    commits in ``GitHubApp._squash_body``)."""
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.squash import squash_body

    page = [{"parents": [{"sha": "p"}], "commit": {"message": f"fix: {n}"}} for n in range(100)]
    body = squash_body([*page, page[0]])
    assert body.count("fix: ") == 101 and body.endswith("fix: 99\n\nfix: 0")

    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path,
        repo="o/r",
        fixture={
            "refs": {"refs/heads/fix/a": head},
            "pullRequests": [
                {
                    "number": 7,
                    "state": "open",
                    "branch": "fix/a",
                    "head": head,
                    "author": "factory-bot[bot]",
                    "mergeable": "MERGEABLE",
                }
            ],
            "checkRuns": {
                head: [{"name": "ci-ok", "status": "completed", "conclusion": "success"}]
            },
        },
    )
    run = FakeRun()
    github = GhGitHub(run, gateway=gw.client("lane"), repository="o/r")
    github.record_verification(head, True, "pnpm verify passed")
    github.merge_pr(7, head)
    assert run.calls == []
    assert gw.calls[-1] == ("lane", "pr-merge", {"repo": "o/r", "number": 7, "head": head})
    assert github.pr_state(7) == "MERGED"


def test_stdin_arrives_as_written_and_output_reads_as_text():
    # A squash body or a blob written through stdin keeps its LF on every platform.
    echo = (
        "import sys; data = sys.stdin.buffer.read(); sys.stdout.buffer.write(repr(data).encode())"
    )
    done = run_process([sys.executable, "-c", echo], stdin="fix: é\n\nAssisted-by: Codex\n")
    assert done.stdout == repr("fix: é\n\nAssisted-by: Codex\n".encode())
    crlf = "import sys; sys.stdout.buffer.write(b'a\\r\\nb\\rc\\n')"
    assert run_process([sys.executable, "-c", crlf]).stdout == "a\nb\nc\n"


class FixedClock:
    def now(self):
        return datetime(2030, 1, 4, tzinfo=UTC)


def test_plans_come_from_t3_code_s_weekly_windows(tmp_path):
    week = {"kind": "weekly", "windowDurationMins": 10080}
    (tmp_path / "claudeAgent.json").write_text(
        json.dumps(
            {
                "usageLimits": {
                    "windows": [
                        {
                            **week,
                            "id": "seven_day",
                            "usedPercent": 40,
                            "resetsAt": "2030-01-07T12:00:00Z",
                        },
                        {"id": "five_hour", "kind": "session", "usedPercent": 90, "resetsAt": "x"},
                        # Only Fable draws on this window, inside seven_day: not a plan.
                        {
                            **week,
                            "id": "seven_day_fable",
                            "usedPercent": 5,
                            "resetsAt": "2030-01-07T12:00:00Z",
                        },
                    ]
                }
            }
        )
    )
    (tmp_path / "codex.json").write_text(json.dumps({"usageLimits": {"windows": []}}))
    (tmp_path / "broken.json").write_text("{")
    [plan] = T3Plans(FixedClock(), tmp_path).read()
    assert (plan.id, plan.provider, plan.used) == ("claudeAgent:seven_day", "claudeAgent", 40)
    assert plan.elapsed == 50.0 and plan.resets_at == "2030-01-07T12:00:00Z"


def _cache(tmp_path, name, used, resets_at, checked_at, driver=None):
    cache = {
        "checkedAt": checked_at,
        "usageLimits": {
            "checkedAt": checked_at,
            "windows": [
                {
                    "id": "seven_day",
                    "kind": "weekly",
                    "windowDurationMins": 10080,
                    "usedPercent": used,
                    "resetsAt": resets_at,
                }
            ],
        },
    }
    if driver is not None:
        cache["driver"] = driver
    (tmp_path / f"{name}.json").write_text(json.dumps(cache))


def test_a_stale_cache_is_listed_as_stale_and_never_fresh(tmp_path):
    """lushly-dev/afd#2691: a removed instance's cache kept 84% used from a week before, past its
    reset. Its window is still listed, marked stale; a fresh one is not."""
    now = "2030-01-04T00:00:00Z"
    _cache(tmp_path, "claudeAgent", 30, "2030-01-07T12:00:00Z", now, driver="claudeAgent")
    # The window reset after the cache was last checked: a removed instance's file.
    _cache(tmp_path, "claudeAgent_2", 84, "2030-01-02T05:00:00Z", "2029-12-27T00:00:00Z",
           driver="claudeAgent")  # fmt: skip
    # Its reset is ahead, but nothing has checked it for longer than the window lasts.
    _cache(tmp_path, "claudeAgent_3", 10, "2030-01-05T00:00:00Z", "2029-12-26T00:00:00Z",
           driver="claudeAgent")  # fmt: skip
    plans = {plan.id: plan for plan in T3Plans(FixedClock(), tmp_path).read()}
    assert plans["claudeAgent:seven_day"].stale is None
    assert "reset at 2030-01-02T05:00:00Z" in plans["claudeAgent_2:seven_day"].stale
    assert "last checked at 2029-12-26T00:00:00Z" in plans["claudeAgent_3:seven_day"].stale


def test_a_cache_with_no_readable_check_time_is_judged_by_its_reset_alone(tmp_path):
    _cache(tmp_path, "claudeAgent", 30, "2030-01-07T12:00:00Z", "not a time")
    _cache(tmp_path, "gone", 30, "2030-01-02T00:00:00Z", None)
    (tmp_path / "list.json").write_text("[1, 2]")  # Not a cache: skipped.
    plans = {plan.id: plan.stale for plan in T3Plans(FixedClock(), tmp_path).read()}
    assert plans["claudeAgent:seven_day"] is None
    assert "reset at 2030-01-02" in plans["gone:seven_day"]
    assert "list:seven_day" not in plans


def test_a_second_claude_instance_takes_its_provider_from_the_driver(tmp_path):
    now = "2030-01-04T00:00:00Z"
    _cache(tmp_path, "claudeAgent_2", 20, "2030-01-07T12:00:00Z", now, driver="claudeAgent")
    _cache(tmp_path, "older", 20, "2030-01-07T12:00:00Z", now)  # no driver: the file's name
    providers = {plan.id: plan.provider for plan in T3Plans(FixedClock(), tmp_path).read()}
    assert providers == {"claudeAgent_2:seven_day": "claudeAgent", "older:seven_day": "older"}


def test_a_removed_or_disabled_instance_s_cache_is_stale_before_its_reset(tmp_path):
    """lushly-dev/afd#2991: a cache checked a day ago, its reset days ahead, is stale once T3
    Code's settings no longer list its instance or turn it off; a built-in instance (named
    after its driver) needs no entry, and unreadable settings judge no instance."""
    caches = tmp_path / "caches"
    caches.mkdir()
    checked, resets = "2030-01-03T00:00:00Z", "2030-01-07T12:00:00Z"
    _cache(caches, "claudeAgent", 30, resets, checked, driver="claudeAgent")
    _cache(caches, "claudeAgent_2", 20, resets, checked, driver="claudeAgent")  # removed
    _cache(caches, "claudeAgent_3", 20, resets, checked, driver="claudeAgent")  # listed
    _cache(caches, "codex", 20, resets, checked, driver="codex")  # listed, turned off
    _cache(caches, "claudeAgent_4", 20, resets, checked)  # removed, and names no driver
    settings = tmp_path / "userdata" / "settings.json"
    settings.parent.mkdir()
    settings.write_text(
        json.dumps(
            {
                "providerInstances": {
                    "claudeAgent_3": {"driver": "claudeAgent"},
                    "codex": {"driver": "codex", "enabled": False},
                }
            }
        )
    )

    def stale(**kwargs):
        return {plan.id: plan.stale for plan in T3Plans(FixedClock(), caches, **kwargs).read()}

    plans = stale()  # The settings beside the caches, as in ~/.t3.
    assert plans["claudeAgent:seven_day"] is None
    assert plans["claudeAgent_3:seven_day"] is None
    assert "no longer list instance claudeAgent_2" in plans["claudeAgent_2:seven_day"]
    assert "turn instance codex off" in plans["codex:seven_day"]
    assert "no longer list instance claudeAgent_4" in plans["claudeAgent_4:seven_day"]

    settings.write_text("{")
    assert set(stale().values()) == {None}
    assert set(stale(settings=tmp_path / "missing.json").values()) == {None}


def test_no_plan_windows_is_unreadable(tmp_path):
    with pytest.raises(WorldError, match="No weekly plan windows"):
        T3Plans(FixedClock(), tmp_path).read()


def test_the_real_world_is_assembled_for_a_target(tmp_path):
    world = real_world(tmp_path, caches=tmp_path)
    assert isinstance(world, World) and isinstance(world.plans, T3Plans)


def test_gh_signs_in_reads_required_checks_and_drives_a_pr(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path,
        repo="o/r",
        fixture={
            "refs": {"refs/heads/fix/a": head},
            "checkRuns": {
                head: [{"name": "ci-ok", "status": "completed", "conclusion": "success"}]
            },
        },
    )
    rules = json.dumps(
        [
            {
                "type": "required_status_checks",
                "parameters": {"required_status_checks": [{"context": "ci-ok"}]},
            }
        ]
    )
    run = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            "gh api repos/o/r/rules/branches/main": rules,
        },
        fail={"gh api repos/o/r/branches/main/protection/required_status_checks": "HTTP 404"},
    )
    github = GhGitHub(run, gateway=gw.client("lane"))
    assert github.signed_in() is True
    assert github.gateway_ready() is True
    assert github.required_checks("main") == ["ci-ok"]
    pr = github.open_pr("fix/a", "Fix a", "Body")
    assert pr >= 1
    gw.edit_world(lambda d: d["pullRequests"][-1].update(mergeable="MERGEABLE"))
    github.record_verification(head, True, "pnpm verify passed")
    github.merge_pr(pr, head)
    assert github.pr_state(pr) == "MERGED"
    assert [cmd for _, cmd, _ in gw.calls] == [
        "gateway-status",
        "pr-open",
        "verification-record",
        "pr-merge",
        "pr-status",
    ]
    assert not any(args[:2] == ["gh", "pr"] for args, _ in run.calls)
    assert GhGitHub(FakeRun(fail={"gh auth status": "not logged in"})).signed_in() is False

    class DownGateway:
        def call(self, command, arguments=None, *, on_behalf_of=None):
            return {"success": False, "error": {"code": "GATEWAY_UNAVAILABLE", "message": "down"}}

        def upload(self, data, params=None):
            return {"success": False, "error": {"code": "GATEWAY_UNAVAILABLE", "message": "down"}}

    assert GhGitHub(FakeRun(), gateway=DownGateway()).gateway_ready() is False


def check_run(conclusion=None, started="2030-01-01T09:00:00Z", name="ci-ok"):
    status = "completed" if conclusion else "in_progress"
    return {"name": name, "status": status, "conclusion": conclusion, "started_at": started}


CHECK_RUNS = [
    ([check_run()], "pending"),
    ([check_run("success")], "success"),
    ([check_run("failure")], "failure"),
    ([check_run("timed_out")], "failure"),
    ([check_run("cancelled")], "cancelled"),
    ([check_run("failure"), check_run("success", "2030-01-01T10:00:00Z")], "success"),
    ([check_run("success", name="other")], "missing"),
]


@pytest.mark.parametrize(
    "runs,expected", CHECK_RUNS, ids=[f"{c[1]}{i}" for i, c in enumerate(CHECK_RUNS)]
)
def test_a_check_is_read_on_the_head_itself(tmp_path, runs, expected):
    """B1: a check is the head's own, never the PR's latest whatever its head."""
    from gateway_test_helper import FakeGatewayHarness

    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path / "same",
        repo="o/r",
        fixture={
            "pullRequests": [{"number": 612, "state": "open", "branch": "fix/a", "head": head}],
            "checkRuns": {head: runs},
        },
    )
    run = FakeRun(
        {
            "gh api repos/o/r/commits/" + head + "/status": json.dumps({"statuses": []}),
        }
    )
    assert (
        GhGitHub(run, gateway=gw.client("lane"), repository="o/r").check_status(612, "ci-ok", head)
        == expected
    )

    # A different head (e.g. a merge-queue group commit) never reads the PR head's checks.
    group_head = "b" * 40
    other_run = FakeRun(
        {
            f"gh api repos/o/r/commits/{group_head}/check-runs?per_page=100": json.dumps(
                {"check_runs": runs}
            ),
            f"gh api repos/o/r/commits/{group_head}/status": json.dumps({"statuses": []}),
        }
    )
    gw_other = FakeGatewayHarness(
        tmp_path / "other",
        repo="o/r",
        fixture={
            "pullRequests": [{"number": 612, "state": "open", "branch": "fix/a", "head": head}],
            "checkRuns": {head: [check_run("failure")]},
        },
    )
    assert (
        GhGitHub(other_run, gateway=gw_other.client("lane"), repository="o/r").check_status(
            612, "ci-ok", group_head
        )
        == expected
    )


def test_a_commit_status_stands_in_for_a_missing_check_run(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path,
        repo="o/r",
        fixture={
            "pullRequests": [{"number": 612, "state": "open", "branch": "fix/a", "head": head}],
            "checkRuns": {head: []},
        },
    )
    run = FakeRun(
        {
            f"gh api repos/o/r/commits/{head}/status": json.dumps(
                {"statuses": [{"context": "ci-ok", "state": "pending"}]}
            ),
        }
    )
    assert (
        GhGitHub(run, gateway=gw.client("lane"), repository="o/r").check_status(612, "ci-ok", head)
        == "pending"
    )


def test_check_status_prefers_queued_run_with_no_started_at_over_older_cancelled(tmp_path):
    """After a re-run, attempt 2's queued check run has started_at=None; it must not be shadowed
    by attempt 1's completed/cancelled check run."""
    from gateway_test_helper import FakeGatewayHarness

    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path,
        repo="o/r",
        fixture={
            "pullRequests": [{"number": 612, "state": "open", "branch": "fix/a", "head": head}],
            "checkRuns": {
                head: [
                    {
                        "id": 10,
                        "name": "ci-ok",
                        "status": "completed",
                        "conclusion": "cancelled",
                        "queuedAt": "2030-01-01T09:00:00Z",
                    },
                    {
                        "id": 11,
                        "name": "ci-ok",
                        "status": "queued",
                        "conclusion": None,
                        "queuedAt": None,
                    },
                ]
            },
        },
    )
    assert (
        GhGitHub(FakeRun(), gateway=gw.client("lane"), repository="o/r").check_status(
            612, "ci-ok", head
        )
        == "pending"
    )

    # Fallback path on a merge-queue group commit (head != PR head) also prefers queued.
    group_head = "b" * 40
    run = FakeRun(
        {
            f"gh api repos/o/r/commits/{group_head}/check-runs?per_page=100": json.dumps(
                {
                    "check_runs": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "cancelled",
                            "started_at": "2030-01-01T09:00:00Z",
                        },
                        {
                            "id": 11,
                            "name": "ci-ok",
                            "status": "queued",
                            "conclusion": None,
                            "started_at": None,
                        },
                    ]
                }
            ),
            f"gh api repos/o/r/commits/{group_head}/status": json.dumps({"statuses": []}),
        }
    )
    assert (
        GhGitHub(run, gateway=gw.client("lane"), repository="o/r").check_status(
            612, "ci-ok", group_head
        )
        == "pending"
    )


class _RerunGatewayStub:
    """Recording GatewayClient stub for unit-testing GitHubRerunMixin's workflow-rerun calls."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, object]]] = []

    def call(
        self,
        command: str,
        arguments: dict[str, object] | None = None,
        *,
        on_behalf_of: str | None = None,
    ) -> dict[str, object]:
        self.calls.append((command, dict(arguments or {})))
        raw_ids = (arguments or {}).get("run_ids", [])
        return {
            "success": True,
            "data": {"rerun": list(raw_ids) if isinstance(raw_ids, list) else []},
        }

    def upload(self, data: bytes, params: dict[str, object] | None = None) -> dict[str, object]:
        return {"id": "unused"}


def test_rerun_check_reruns_other_cancelled_pr_workflows_before_the_required_check():
    """lushly-dev/afd#3292 & #3609: ci.yml and ci-ok.yml both trigger on PR edits; re-run ci.yml
    first so ci-ok sees it queued/running instead of immediately failing on a still-cancelled
    ci.yml. Also skips a superseded cancelled sibling workflow and runs with pull_requests=[]."""
    checks_cmd = "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=1"
    runs_cmd = "gh api repos/o/r/actions/runs?head_sha=abc&event=pull_request&per_page=100&page=1"
    run = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            checks_cmd: json.dumps(
                {
                    "total_count": 1,
                    "check_runs": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "cancelled",
                            "started_at": "2030-01-01T09:00:00Z",
                            "details_url": "https://github.com/o/r/actions/runs/200/job/999",
                        }
                    ],
                }
            ),
            runs_cmd: json.dumps(
                {
                    "total_count": 6,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 160,
                            "workflow_id": 5,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [],
                        },
                        {
                            "id": 170,
                            "workflow_id": 2,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 180,
                            "workflow_id": 2,
                            "status": "completed",
                            "conclusion": "success",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 190,
                            "workflow_id": 4,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 999}],
                        },
                    ],
                }
            ),
        }
    )
    gw = _RerunGatewayStub()
    GhGitHub(run, gateway=gw).rerun_check(612, "ci-ok", "abc")
    assert [args for args, _ in run.calls if "--method" in args and "POST" in args] == []
    assert gw.calls == [
        (
            "workflow-rerun",
            {"repo": "o/r", "number": 612, "head": "abc", "run_ids": [150, 200]},
        )
    ]


def test_rerun_check_deduplicates_target_workflow_and_never_cancels_a_newer_live_run():
    """If ci-ok.yml has two runs on head (R1 cancelled, R2 newer), never double-rerun [R2, R1]
    and never POST R1 while R2 is already queued/in_progress."""
    checks_cmd = "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=1"
    runs_cmd = "gh api repos/o/r/actions/runs?head_sha=abc&event=pull_request&per_page=100&page=1"
    check_payload = json.dumps(
        {
            "total_count": 1,
            "check_runs": [
                {
                    "id": 10,
                    "name": "ci-ok",
                    "status": "completed",
                    "conclusion": "cancelled",
                    "started_at": "2030-01-01T09:00:00Z",
                    "details_url": "https://github.com/o/r/actions/runs/200/job/999",
                }
            ],
        }
    )
    # Case 1: newer run R2 of the same workflow is also cancelled -> re-run ONLY R2.
    both_cancelled = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            checks_cmd: check_payload,
            runs_cmd: json.dumps(
                {
                    "total_count": 2,
                    "workflow_runs": [
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 201,
                            "workflow_id": 3,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 612}],
                        },
                    ],
                }
            ),
        }
    )
    gw_both = _RerunGatewayStub()
    GhGitHub(both_cancelled, gateway=gw_both).rerun_check(612, "ci-ok", "abc")
    assert [args for args, _ in both_cancelled.calls if "POST" in args] == []
    assert gw_both.calls == [
        ("workflow-rerun", {"repo": "o/r", "number": 612, "head": "abc", "run_ids": [201]})
    ]
    # Case 2: newer run R2 is already queued (or R1 itself is in_progress after a crash) ->
    # do NOT POST a rerun for ci-ok.yml (would cancel the live run or error).
    for wf_runs in (
        [
            {
                "id": 200,
                "workflow_id": 3,
                "status": "completed",
                "conclusion": "cancelled",
                "pull_requests": [{"number": 612}],
            },
            {
                "id": 201,
                "workflow_id": 3,
                "status": "queued",
                "conclusion": None,
                "pull_requests": [{"number": 612}],
            },
        ],
        [
            {
                "id": 200,
                "workflow_id": 3,
                "status": "in_progress",
                "conclusion": None,
                "pull_requests": [{"number": 612}],
            }
        ],
    ):
        live = FakeRun(
            {
                "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
                checks_cmd: check_payload,
                runs_cmd: json.dumps({"total_count": len(wf_runs), "workflow_runs": wf_runs}),
            }
        )
        gw_live = _RerunGatewayStub()
        GhGitHub(live, gateway=gw_live).rerun_check(612, "ci-ok", "abc")
        assert [args for args, _ in live.calls if "POST" in args] == []
        assert gw_live.calls == []


def test_rerun_check_pages_across_multiple_pages_of_check_and_workflow_runs():
    run = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=1": json.dumps(
                {
                    "total_count": 2,
                    "check_runs": [
                        {
                            "id": 1,
                            "name": "other",
                            "status": "completed",
                            "conclusion": "success",
                            "started_at": "2030-01-01T09:00:00Z",
                        }
                    ],
                }
            ),
            "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=2": json.dumps(
                {
                    "total_count": 2,
                    "check_runs": [
                        {
                            "id": 2,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "cancelled",
                            "started_at": "2030-01-01T09:01:00Z",
                            "details_url": "https://github.com/o/r/actions/runs/300/job/1",
                        }
                    ],
                }
            ),
            "gh api repos/o/r/actions/runs?head_sha=abc&event=pull_request&per_page=100&page=1": (
                json.dumps(
                    {
                        "total_count": 2,
                        "workflow_runs": [
                            {
                                "id": 300,
                                "workflow_id": 3,
                                "status": "completed",
                                "conclusion": "cancelled",
                                "pull_requests": [{"number": 612}],
                            }
                        ],
                    }
                )
            ),
            "gh api repos/o/r/actions/runs?head_sha=abc&event=pull_request&per_page=100&page=2": (
                json.dumps(
                    {
                        "total_count": 2,
                        "workflow_runs": [
                            {
                                "id": 250,
                                "workflow_id": 1,
                                "status": "completed",
                                "conclusion": "cancelled",
                                "pull_requests": [{"number": 612}],
                            }
                        ],
                    }
                )
            ),
        }
    )
    gw = _RerunGatewayStub()
    GhGitHub(run, gateway=gw).rerun_check(612, "ci-ok", "abc")
    assert [args for args, _ in run.calls if "POST" in args] == []
    assert gw.calls == [
        ("workflow-rerun", {"repo": "o/r", "number": 612, "head": "abc", "run_ids": [250, 300]})
    ]


def test_rerun_check_refuses_skipped_or_non_actions_checks():
    checks_cmd = "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=1"
    for check in (
        {
            "id": 10,
            "name": "ci-ok",
            "status": "completed",
            "conclusion": "skipped",
            "started_at": "2030-01-01T09:00:00Z",
            "details_url": "https://github.com/o/r/actions/runs/200/job/999",
        },
        {
            "id": 11,
            "name": "ci-ok",
            "status": "completed",
            "conclusion": "cancelled",
            "started_at": "2030-01-01T09:00:00Z",
            "details_url": "https://external.example/builds/42",
        },
    ):
        run = FakeRun(
            {
                "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
                checks_cmd: json.dumps({"total_count": 1, "check_runs": [check]}),
            }
        )
        with pytest.raises(WorldError):
            GhGitHub(run).rerun_check(612, "ci-ok", "abc")


def test_rerun_check_if_cancelled_siblings_reruns_cancelled_siblings_before_failed_check():
    """lushly-dev/afd#3501: when ci-ok failed because a sibling pull_request workflow was
    cancelled and all other siblings passed, re-run the cancelled sibling first, then ci-ok."""
    checks_cmd = "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=1"
    runs_cmd = "gh api repos/o/r/actions/runs?head_sha=abc&event=pull_request&per_page=100&page=1"
    run = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            checks_cmd: json.dumps(
                {
                    "total_count": 2,
                    "check_runs": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "started_at": "2030-01-01T09:01:00Z",
                            "check_suite": {"id": 2000},
                            "details_url": "https://github.com/o/r/actions/runs/200/job/999",
                        },
                        {
                            "id": 11,
                            "name": "TypeScript",
                            "status": "completed",
                            "conclusion": "cancelled",
                            "started_at": "2030-01-01T09:00:00Z",
                            "details_url": "https://github.com/o/r/actions/runs/150/job/1",
                        },
                    ],
                }
            ),
            runs_cmd: json.dumps(
                {
                    "total_count": 3,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 180,
                            "workflow_id": 2,
                            "status": "completed",
                            "conclusion": "success",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "check_suite_id": 2000,
                            "status": "completed",
                            "conclusion": "failure",
                            "pull_requests": [{"number": 612}],
                        },
                    ],
                }
            ),
        }
    )
    gw = _RerunGatewayStub()
    assert GhGitHub(run, gateway=gw).rerun_check_if_cancelled_siblings(612, "ci-ok", "abc") is True
    assert [args for args, _ in run.calls if "POST" in args] == []
    assert gw.calls == [
        ("workflow-rerun", {"repo": "o/r", "number": 612, "head": "abc", "run_ids": [150, 200]})
    ]


def test_rerun_check_if_cancelled_siblings_refuses_real_failures_and_missing_cancellations():
    """Never re-run when another sibling workflow failed, when no sibling was cancelled, or when a
    fail-fast/external check run had a real failure inside a cancelled workflow."""
    checks_cmd = "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=1"
    runs_cmd = "gh api repos/o/r/actions/runs?head_sha=abc&event=pull_request&per_page=100&page=1"
    ci_ok_failed = {
        "id": 10,
        "name": "ci-ok",
        "status": "completed",
        "conclusion": "failure",
        "started_at": "2030-01-01T09:01:00Z",
        "details_url": "https://github.com/o/r/actions/runs/200/job/999",
    }
    cases = [
        # Sibling workflow 2 really failed alongside cancelled workflow 1.
        (
            [ci_ok_failed],
            [
                {
                    "id": 150,
                    "workflow_id": 1,
                    "status": "completed",
                    "conclusion": "cancelled",
                    "pull_requests": [{"number": 612}],
                },
                {
                    "id": 180,
                    "workflow_id": 2,
                    "status": "completed",
                    "conclusion": "failure",
                    "pull_requests": [{"number": 612}],
                },
                {
                    "id": 200,
                    "workflow_id": 3,
                    "status": "completed",
                    "conclusion": "failure",
                    "pull_requests": [{"number": 612}],
                },
            ],
        ),
        # No sibling workflow was cancelled (ci-ok failed on its own without any cancelled sibling).
        (
            [ci_ok_failed],
            [
                {
                    "id": 180,
                    "workflow_id": 2,
                    "status": "completed",
                    "conclusion": "success",
                    "pull_requests": [{"number": 612}],
                },
                {
                    "id": 200,
                    "workflow_id": 3,
                    "status": "completed",
                    "conclusion": "failure",
                    "pull_requests": [{"number": 612}],
                },
            ],
        ),
        # Fail-fast job inside a cancelled workflow concluded failure.
        (
            [
                ci_ok_failed,
                {
                    "id": 12,
                    "name": "Unit tests",
                    "status": "completed",
                    "conclusion": "failure",
                    "started_at": "2030-01-01T09:00:00Z",
                    "details_url": "https://github.com/o/r/actions/runs/150/job/2",
                },
            ],
            [
                {
                    "id": 150,
                    "workflow_id": 1,
                    "status": "completed",
                    "conclusion": "cancelled",
                    "pull_requests": [{"number": 612}],
                },
                {
                    "id": 200,
                    "workflow_id": 3,
                    "status": "completed",
                    "conclusion": "failure",
                    "pull_requests": [{"number": 612}],
                },
            ],
        ),
    ]
    for check_runs, wf_runs in cases:
        run = FakeRun(
            {
                "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
                checks_cmd: json.dumps({"total_count": len(check_runs), "check_runs": check_runs}),
                runs_cmd: json.dumps({"total_count": len(wf_runs), "workflow_runs": wf_runs}),
            }
        )
        assert GhGitHub(run).rerun_check_if_cancelled_siblings(612, "ci-ok", "abc") is False
        assert [args for args, _ in run.calls if "POST" in args] == []


def test_rerun_check_if_cancelled_siblings_skips_live_target_and_raises_on_raced_check():
    """Never double-rerun a live target workflow; raise WorldError if ci-ok raced out of failure."""
    checks_cmd = "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=1"
    runs_cmd = "gh api repos/o/r/actions/runs?head_sha=abc&event=pull_request&per_page=100&page=1"
    live_target = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            checks_cmd: json.dumps(
                {
                    "total_count": 1,
                    "check_runs": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "failure",
                            "started_at": "2030-01-01T09:00:00Z",
                            "details_url": "https://github.com/o/r/actions/runs/200/job/999",
                        }
                    ],
                }
            ),
            runs_cmd: json.dumps(
                {
                    "total_count": 3,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "status": "completed",
                            "conclusion": "failure",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 201,
                            "workflow_id": 3,
                            "status": "in_progress",
                            "conclusion": None,
                            "pull_requests": [{"number": 612}],
                        },
                    ],
                }
            ),
        }
    )
    gw_live = _RerunGatewayStub()
    assert (
        GhGitHub(live_target, gateway=gw_live).rerun_check_if_cancelled_siblings(
            612, "ci-ok", "abc"
        )
        is True
    )
    assert [args for args, _ in live_target.calls if "POST" in args] == []
    assert gw_live.calls == [
        ("workflow-rerun", {"repo": "o/r", "number": 612, "head": "abc", "run_ids": [150]})
    ]
    for status, conclusion in (
        ("in_progress", None),
        ("completed", "success"),
        ("completed", "cancelled"),
    ):
        raced = FakeRun(
            {
                "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
                checks_cmd: json.dumps(
                    {
                        "total_count": 1,
                        "check_runs": [
                            {
                                "id": 10,
                                "name": "ci-ok",
                                "status": status,
                                "conclusion": conclusion,
                                "started_at": "2030-01-01T09:00:00Z",
                                "details_url": "https://github.com/o/r/actions/runs/200/job/999",
                            }
                        ],
                    }
                ),
            }
        )
        with pytest.raises(WorldError):
            GhGitHub(raced).rerun_check_if_cancelled_siblings(612, "ci-ok", "abc")


def test_rerun_check_if_cancelled_siblings_does_not_shadow_same_job_name_across_workflows():
    """F1: same-named jobs across workflows (e.g. 'Affected units') must not shadow each other,
    while a later passing retry inside the same workflow run still supersedes an earlier failure."""
    checks_cmd = "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=1"
    runs_cmd = "gh api repos/o/r/actions/runs?head_sha=abc&event=pull_request&per_page=100&page=1"
    ci_ok_failed = {
        "id": 10,
        "name": "ci-ok",
        "status": "completed",
        "conclusion": "failure",
        "started_at": "2030-01-01T09:03:00Z",
        "check_suite": {"id": 2000},
        "details_url": "https://github.com/o/r/actions/runs/200/job/999",
    }
    # loam.yml (run 150) failed Affected units, then violet.yml (run 160) passed Affected units
    # later. Grouping by job name alone would shadow run 150's failure and trigger a false rerun.
    shadowed = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            checks_cmd: json.dumps(
                {
                    "total_count": 3,
                    "check_runs": [
                        ci_ok_failed,
                        {
                            "id": 11,
                            "name": "Affected units",
                            "status": "completed",
                            "conclusion": "failure",
                            "started_at": "2030-01-01T09:00:00Z",
                            "details_url": "https://github.com/o/r/actions/runs/150/job/1",
                        },
                        {
                            "id": 12,
                            "name": "Affected units",
                            "status": "completed",
                            "conclusion": "success",
                            "started_at": "2030-01-01T09:02:00Z",
                            "details_url": "https://github.com/o/r/actions/runs/160/job/2",
                        },
                    ],
                }
            ),
            runs_cmd: json.dumps(
                {
                    "total_count": 3,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 160,
                            "workflow_id": 2,
                            "status": "completed",
                            "conclusion": "success",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "status": "completed",
                            "conclusion": "failure",
                            "pull_requests": [{"number": 612}],
                        },
                    ],
                }
            ),
        }
    )
    assert GhGitHub(shadowed).rerun_check_if_cancelled_siblings(612, "ci-ok", "abc") is False
    assert [args for args, _ in shadowed.calls if "POST" in args] == []

    # Within the SAME workflow run (run 160), attempt 2 passing supersedes attempt 1's failure.
    same_run_retried = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            checks_cmd: json.dumps(
                {
                    "total_count": 3,
                    "check_runs": [
                        ci_ok_failed,
                        {
                            "id": 11,
                            "name": "Affected units",
                            "status": "completed",
                            "conclusion": "failure",
                            "started_at": "2030-01-01T09:00:00Z",
                            "details_url": "https://github.com/o/r/actions/runs/160/job/1",
                        },
                        {
                            "id": 12,
                            "name": "Affected units",
                            "status": "completed",
                            "conclusion": "success",
                            "started_at": "2030-01-01T09:02:00Z",
                            "details_url": "https://github.com/o/r/actions/runs/160/job/2",
                        },
                    ],
                }
            ),
            runs_cmd: json.dumps(
                {
                    "total_count": 3,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 160,
                            "workflow_id": 2,
                            "status": "completed",
                            "conclusion": "success",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "check_suite_id": 2000,
                            "status": "completed",
                            "conclusion": "failure",
                            "pull_requests": [{"number": 612}],
                        },
                    ],
                }
            ),
        }
    )
    gw_retried = _RerunGatewayStub()
    assert (
        GhGitHub(same_run_retried, gateway=gw_retried).rerun_check_if_cancelled_siblings(
            612, "ci-ok", "abc"
        )
        is True
    )
    assert [args for args, _ in same_run_retried.calls if "POST" in args] == []
    assert gw_retried.calls == [
        ("workflow-rerun", {"repo": "o/r", "number": 612, "head": "abc", "run_ids": [150, 200]})
    ]


def test_rerun_check_if_cancelled_siblings_recovers_after_partial_rerun_on_resume():
    """F2: if sibling rerun POST succeeded before ci-ok POST failed with a transient error,
    lane-resume sees the sibling at run_attempt > 1 and re-runs ci-ok instead of ejecting."""
    checks_cmd = "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=1"
    runs_cmd = "gh api repos/o/r/actions/runs?head_sha=abc&event=pull_request&per_page=100&page=1"
    check_payload = json.dumps(
        {
            "total_count": 1,
            "check_runs": [
                {
                    "id": 10,
                    "name": "ci-ok",
                    "status": "completed",
                    "conclusion": "failure",
                    "started_at": "2030-01-01T09:01:00Z",
                    "check_suite": {"id": 2000},
                    "details_url": "https://github.com/o/r/actions/runs/200/job/999",
                }
            ],
        }
    )
    # Case 1: sibling is now in_progress at run_attempt 2; Case 2: sibling finished success at
    # run_attempt 2 after ci-ok started. Both re-run only ci-ok (run 200).
    for sibling in (
        {
            "id": 150,
            "workflow_id": 1,
            "status": "in_progress",
            "conclusion": None,
            "run_attempt": 2,
            "pull_requests": [{"number": 612}],
        },
        {
            "id": 150,
            "workflow_id": 1,
            "status": "completed",
            "conclusion": "success",
            "run_attempt": 2,
            "updated_at": "2030-01-01T09:05:00Z",
            "pull_requests": [{"number": 612}],
        },
    ):
        resumed = FakeRun(
            {
                "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
                checks_cmd: check_payload,
                runs_cmd: json.dumps(
                    {
                        "total_count": 2,
                        "workflow_runs": [
                            sibling,
                            {
                                "id": 200,
                                "workflow_id": 3,
                                "check_suite_id": 2000,
                                "status": "completed",
                                "conclusion": "failure",
                                "pull_requests": [{"number": 612}],
                            },
                        ],
                    }
                ),
            }
        )
        gw_resumed = _RerunGatewayStub()
        assert (
            GhGitHub(resumed, gateway=gw_resumed).rerun_check_if_cancelled_siblings(
                612, "ci-ok", "abc"
            )
            is True
        )
        assert [args for args, _ in resumed.calls if "POST" in args] == []
        assert gw_resumed.calls == [
            ("workflow-rerun", {"repo": "o/r", "number": 612, "head": "abc", "run_ids": [200]})
        ]

    # Case 3: a sibling re-run that finished BEFORE ci-ok started is not a partial rerun.
    stale_attempt = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            checks_cmd: check_payload,
            runs_cmd: json.dumps(
                {
                    "total_count": 2,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "status": "completed",
                            "conclusion": "success",
                            "run_attempt": 2,
                            "updated_at": "2030-01-01T08:50:00Z",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "status": "completed",
                            "conclusion": "failure",
                            "pull_requests": [{"number": 612}],
                        },
                    ],
                }
            ),
        }
    )
    assert GhGitHub(stale_attempt).rerun_check_if_cancelled_siblings(612, "ci-ok", "abc") is False
    assert [args for args, _ in stale_attempt.calls if "POST" in args] == []


def test_rerun_check_if_cancelled_siblings_returns_false_on_neutral_check():
    """F3: check_status maps neutral to failure, so neutral must return False (not raise
    WorldError and loop forever on lane-resume)."""
    checks_cmd = "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=1"
    run = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            checks_cmd: json.dumps(
                {
                    "total_count": 1,
                    "check_runs": [
                        {
                            "id": 10,
                            "name": "ci-ok",
                            "status": "completed",
                            "conclusion": "neutral",
                            "started_at": "2030-01-01T09:00:00Z",
                            "details_url": "https://github.com/o/r/actions/runs/200/job/999",
                        }
                    ],
                }
            ),
        }
    )
    assert GhGitHub(run).rerun_check_if_cancelled_siblings(612, "ci-ok", "abc") is False
    assert [args for args, _ in run.calls if "POST" in args] == []


def test_rerun_check_if_cancelled_siblings_edge_cases():
    """Covers in-progress sibling alongside cancelled sibling, other-PR cancellation ignored,
    non-Actions/empty check runs returning False, and completed-success target raising."""
    checks_cmd = "gh api repos/o/r/commits/abc/check-runs?per_page=100&page=1"
    runs_cmd = "gh api repos/o/r/actions/runs?head_sha=abc&event=pull_request&per_page=100&page=1"
    ci_ok_failed = {
        "id": 10,
        "name": "ci-ok",
        "status": "completed",
        "conclusion": "failure",
        "started_at": "2030-01-01T09:01:00Z",
        "check_suite": {"id": 2000},
        "details_url": "https://github.com/o/r/actions/runs/200/job/999",
    }
    # In-progress sibling alongside cancelled sibling still reruns cancelled sibling + target.
    in_progress = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            checks_cmd: json.dumps({"total_count": 1, "check_runs": [ci_ok_failed]}),
            runs_cmd: json.dumps(
                {
                    "total_count": 3,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 160,
                            "workflow_id": 2,
                            "status": "in_progress",
                            "conclusion": None,
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "check_suite_id": 2000,
                            "status": "completed",
                            "conclusion": "failure",
                            "pull_requests": [{"number": 612}],
                        },
                    ],
                }
            ),
        }
    )
    gw_ip = _RerunGatewayStub()
    assert (
        GhGitHub(in_progress, gateway=gw_ip).rerun_check_if_cancelled_siblings(612, "ci-ok", "abc")
        is True
    )
    assert [args for args, _ in in_progress.calls if "POST" in args] == []
    assert gw_ip.calls == [
        ("workflow-rerun", {"repo": "o/r", "number": 612, "head": "abc", "run_ids": [150, 200]})
    ]

    # Another PR's cancelled workflow on the same SHA is ignored.
    other_pr = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            checks_cmd: json.dumps({"total_count": 1, "check_runs": [ci_ok_failed]}),
            runs_cmd: json.dumps(
                {
                    "total_count": 2,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 999}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "status": "completed",
                            "conclusion": "failure",
                            "pull_requests": [{"number": 612}],
                        },
                    ],
                }
            ),
        }
    )
    assert GhGitHub(other_pr).rerun_check_if_cancelled_siblings(612, "ci-ok", "abc") is False

    # Empty check runs or non-Actions URL return False cleanly.
    for payload in (
        [],
        [
            {
                "id": 10,
                "name": "ci-ok",
                "status": "completed",
                "conclusion": "failure",
                "started_at": "2030-01-01T09:01:00Z",
                "details_url": "https://external.example/build/1",
            }
        ],
    ):
        non_actions = FakeRun(
            {
                "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
                checks_cmd: json.dumps({"total_count": len(payload), "check_runs": payload}),
            }
        )
        assert GhGitHub(non_actions).rerun_check_if_cancelled_siblings(612, "ci-ok", "abc") is False

    # Target workflow already superseded by a newer completed/success run raises WorldError.
    target_succeeded = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            checks_cmd: json.dumps({"total_count": 1, "check_runs": [ci_ok_failed]}),
            runs_cmd: json.dumps(
                {
                    "total_count": 3,
                    "workflow_runs": [
                        {
                            "id": 150,
                            "workflow_id": 1,
                            "status": "completed",
                            "conclusion": "cancelled",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 200,
                            "workflow_id": 3,
                            "status": "completed",
                            "conclusion": "failure",
                            "pull_requests": [{"number": 612}],
                        },
                        {
                            "id": 201,
                            "workflow_id": 3,
                            "status": "completed",
                            "conclusion": "success",
                            "pull_requests": [{"number": 612}],
                        },
                    ],
                }
            ),
        }
    )
    with pytest.raises(WorldError, match="already completed as success"):
        GhGitHub(target_succeeded).rerun_check_if_cancelled_siblings(612, "ci-ok", "abc")


def test_an_open_pr_for_the_branch_is_reused_but_never_a_fork_s(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path / "own",
        repo="o/r",
        fixture={
            "refs": {"refs/heads/fix/a": head},
            "pullRequests": [
                {
                    "number": 77,
                    "state": "open",
                    "branch": "fix/a",
                    "head": head,
                    "title": "t",
                    "body": "b",
                    "author": "factory-bot[bot]",
                }
            ],
        },
    )
    run = FakeRun()
    assert (
        GhGitHub(run, gateway=gw.client("lane"), repository="o/r").open_pr("fix/a", "t", "b") == 77
    )
    assert run.calls == []

    # A fork's branch is recorded as ``fork:<branch>`` by GitHubApp and is never reused.
    fork_gw = FakeGatewayHarness(
        tmp_path / "fork",
        repo="o/r",
        fixture={
            "refs": {"refs/heads/fix/a": head},
            "pullRequests": [
                {
                    "number": 78,
                    "state": "open",
                    "branch": "fork:fix/a",
                    "head": head,
                    "title": "t",
                    "body": "b",
                    "author": "outsider",
                }
            ],
        },
    )
    opened = GhGitHub(FakeRun(), gateway=fork_gw.client("lane"), repository="o/r").open_pr(
        "fix/a", "t", "b"
    )
    assert opened != 78


def test_set_open_pr_body_gives_only_the_branch_s_own_open_pr_the_body(tmp_path):
    """A repair's pull request is never left with an older body (lushly-dev/afd#3187); a branch
    with no open pull request of its own, or only a fork's, is given none."""
    from gateway_test_helper import FakeGatewayHarness

    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path / "own",
        repo="o/r",
        fixture={
            "refs": {"refs/heads/fix/a": head},
            "pullRequests": [
                {
                    "number": 77,
                    "state": "open",
                    "branch": "fix/a",
                    "head": head,
                    "title": "Fix a",
                    "body": "old",
                    "author": "factory-bot[bot]",
                }
            ],
        },
    )
    run = FakeRun(
        {"gh pr list": json.dumps([{"number": 77, "title": "Fix a", "isCrossRepository": False}])}
    )
    github = GhGitHub(run, gateway=gw.client("lane"), repository="o/r")
    assert github.set_open_pr_body("fix/a", "## Review\n\nnew\n") == 77
    assert gw.calls[-1][1] == "pr-open"
    pull = gw.raw_github.pull("o/r", 77)
    assert pull is not None and pull["body"] == "## Review\n\nnew"
    assert not any(args[:3] == ["gh", "pr", "edit"] for args, _ in run.calls)

    for idx, listed in enumerate(([], [{"number": 78, "isCrossRepository": True}])):
        none_gw = FakeGatewayHarness(tmp_path / f"none-{idx}", repo="o/r")
        none = FakeRun({"gh pr list": json.dumps(listed)})
        assert (
            GhGitHub(none, gateway=none_gw.client("lane"), repository="o/r").set_open_pr_body(
                "fix/a", "b"
            )
            is None
        )
        assert none_gw.calls == []


def test_opening_a_pr_never_edits_an_open_one(tmp_path):
    """The body is given before the push; an identical open_pr after it does not edit the PR."""
    from gateway_test_helper import FakeGatewayHarness

    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path,
        repo="o/r",
        fixture={
            "refs": {"refs/heads/fix/a": head},
            "pullRequests": [
                {
                    "number": 77,
                    "state": "open",
                    "branch": "fix/a",
                    "head": head,
                    "title": "t",
                    "body": "b",
                    "author": "factory-bot[bot]",
                }
            ],
        },
    )
    edits: list[int] = []
    original_update = gw.raw_github.update_pull

    def record_update(repo, number, *, title, body):
        edits.append(number)
        original_update(repo, number, title=title, body=body)

    gw.raw_github.update_pull = record_update  # type: ignore[method-assign]
    assert (
        GhGitHub(FakeRun(), gateway=gw.client("lane"), repository="o/r").open_pr("fix/a", "t", "b")
        == 77
    )
    assert edits == []


def test_a_nondefault_base_is_bound_to_pr_lookup_and_creation(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    head = "a" * 40
    gw = FakeGatewayHarness(
        tmp_path,
        repo="o/r",
        fixture={
            "refs": {"refs/heads/fix/a": head},
            "pullRequests": [
                {
                    "number": 79,
                    "state": "open",
                    "branch": "fix/a",
                    "base": "main",
                    "head": head,
                    "title": "main pr",
                    "body": "old",
                    "author": "factory-bot[bot]",
                }
            ],
        },
    )
    run = FakeRun({"gh pr list": "[]"})
    github = GhGitHub(run, gateway=gw.client("lane"), repository="o/r")
    assert github.set_open_pr_body("fix/a", "b", "develop", title="t") is None
    assert run.calls[0][0][run.calls[0][0].index("--base") + 1] == "develop"
    # Creating on base="develop" opens a new PR targeting "develop" instead of reusing #79 on main.
    created = github.open_pr("fix/a", "t", "b", "develop")
    assert created != 79
    pull = gw.raw_github.pull("o/r", created)
    assert pull is not None and pull["base"] == "develop"


def test_queue_ref_retirement_is_idempotent_and_bound_to_the_enqueued_head(tmp_path, monkeypatch):
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.world import GatewayError, GatewayUnavailable

    for var in (
        "FACTORY_GATEWAY_URL",
        "FACTORY_GATEWAY_ROUTE",
        "FACTORY_GATEWAY_TOKEN",
        "FACTORY_GATEWAY_TOKEN_FILE",
    ):
        monkeypatch.delenv(var, raising=False)

    head = "a" * 40
    other = "b" * 40
    ref = "refs/factory/queue/fix/a"
    gw = FakeGatewayHarness(tmp_path / "gw", repo="o/r", fixture={"refs": {ref: head}})
    run = FakeRun({"git -C": "https://github.com/o/r.git\n"})
    git = CliGit(run, str(tmp_path / "repo"), gateway=gw.client("lane"), repository="o/r")

    # Wrong lease refuses without deleting the ref or running git push.
    with pytest.raises(GatewayError) as moved:
        git.delete_queue_ref("fix/a", other)
    assert moved.value.code == "HEAD_MOVED"
    assert gw.raw_github.ref("o/r", ref) == head

    # Matching lease deletes via gateway ref-delete with zero git push calls.
    git.delete_queue_ref("fix/a", head)
    assert gw.raw_github.ref("o/r", ref) is None
    assert not any("push" in args for args, _ in run.calls)

    # Repeating on an absent ref is an idempotent no-op.
    git.delete_queue_ref("fix/a", head)
    assert not any("push" in args for args, _ in run.calls)

    # Unconfigured gateway fails closed with GatewayUnavailable.
    with pytest.raises(GatewayUnavailable):
        CliGit(run, str(tmp_path / "repo"), repository="o/r").delete_queue_ref("fix/a", head)


def test_a_host_record_is_written_through_the_gateway_and_never_pushed(tmp_path, monkeypatch):
    """#3851: publish and delete go through ref-publish and ref-delete, with no git push, and
    with no gateway configured both fail closed."""
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.world import GatewayUnavailable

    for var in (
        "FACTORY_GATEWAY_URL",
        "FACTORY_GATEWAY_ROUTE",
        "FACTORY_GATEWAY_TOKEN",
        "FACTORY_GATEWAY_TOKEN_FILE",
    ):
        monkeypatch.delenv(var, raising=False)
    ref = "refs/factory/hosts/host-1a2b3c4d"
    gw = FakeGatewayHarness(tmp_path / "gw", repo="o/r")
    run = FakeRun()
    git = CliGit(run, str(tmp_path / "repo"), gateway=gw.client("session"), repository="o/r")
    git.publish_host_record(HostRecord(id="host-1a2b3c4d", cores=16))
    assert gw.calls[-1][:2] == ("session", "ref-publish")
    assert json.loads(gw.calls[-1][2]["files"]["host.json"])["cores"] == 16
    assert gw.raw_github.ref("o/r", ref) is not None
    git.delete_host_record("host-1a2b3c4d")
    assert gw.calls[-1][:2] == ("session", "ref-delete")
    assert gw.raw_github.ref("o/r", ref) is None
    git.delete_host_record("host-1a2b3c4d")  # Already gone: nothing to do, no error.
    assert ["git", "update-ref", "-d", ref] in [args for args, _ in run.calls]
    assert not any("push" in args for args, _ in run.calls)

    unconfigured = CliGit(FakeRun(), str(tmp_path / "repo"), repository="o/r")
    with pytest.raises(GatewayUnavailable):
        unconfigured.publish_host_record(HostRecord(id="host-1a2b3c4d"))
    with pytest.raises(GatewayUnavailable):
        unconfigured.delete_host_record("host-1a2b3c4d")


def test_another_machine_s_host_record_is_refused_through_the_client(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    from botcore_factory.world import GatewayError

    gw = FakeGatewayHarness(tmp_path / "gw", repo="o/r")
    mine = CliGit(FakeRun(), str(tmp_path / "repo"), gateway=gw.client("lane"), repository="o/r")
    mine.publish_host_record(HostRecord(id="host-1a2b3c4d"))
    # The foreman's test token names another machine.
    other = CliGit(
        FakeRun(), str(tmp_path / "repo"), gateway=gw.client("foreman"), repository="o/r"
    )
    with pytest.raises(GatewayError) as refused:
        other.publish_host_record(HostRecord(id="host-1a2b3c4d", cores=1))
    assert refused.value.code == "FORBIDDEN"
    with pytest.raises(GatewayError):
        other.delete_host_record("host-1a2b3c4d")
    assert gw.raw_github.ref("o/r", "refs/factory/hosts/host-1a2b3c4d") is not None


def test_the_validated_head_is_pushed_from_its_checkout_by_commit_with_a_lease(tmp_path):
    """B1 and S1: the head pushed is the validated commit, over the lane's own last push."""
    from gateway_test_helper import FakeGatewayHarness

    origin = tmp_path / "origin.git"
    repo = tmp_path / "repo"
    repo.mkdir()
    real = make_runner(str(repo))
    real(["git", "init", "--bare", "-q", str(origin)])
    real(["git", "init", "-q", "--initial-branch=main"])
    real(["git", "config", "user.name", "Owner"])
    real(["git", "config", "user.email", "owner@example.org"])
    (repo / "base.txt").write_text("base\n", encoding="utf-8")
    real(["git", "add", "base.txt"])
    real(["git", "commit", "-q", "-m", "base"])
    base = real(["git", "rev-parse", "HEAD"]).strip()
    real(["git", "remote", "add", "origin", str(origin)])
    real(["git", "push", "-q", "origin", "main"])

    # Sibling folded commits on base: head1 (first fold) and head2 (repaired fold).
    real(["git", "checkout", "-q", "--detach", base])
    (repo / "a.txt").write_text("v1\n", encoding="utf-8")
    real(["git", "add", "a.txt"])
    real(["git", "commit", "-q", "-m", "fix: a v1"])
    head1 = real(["git", "rev-parse", "HEAD"]).strip()

    real(["git", "checkout", "-q", "--detach", base])
    (repo / "a.txt").write_text("v2\n", encoding="utf-8")
    real(["git", "add", "a.txt"])
    real(["git", "commit", "-q", "-m", "fix: a v2"])
    head2 = real(["git", "rev-parse", "HEAD"]).strip()

    gw = FakeGatewayHarness(tmp_path / "gw", origin=origin)
    git = CliGit(real, str(repo), gateway=gw.client("lane"), repository=gw.repo)

    real(["git", "checkout", "-q", "--detach", head1])
    git.push_head(str(repo), "fix/a", head1, None)
    assert gw.calls[-1][2].get("expected_head") is None
    assert gw.raw_github.ref(gw.repo, "refs/heads/fix/a") == head1

    real(["git", "checkout", "-q", "--detach", head2])
    git.push_head(str(repo), "fix/a", head2, head1)
    assert gw.calls[-1][2]["expected_head"] == head1
    assert gw.raw_github.ref(gw.repo, "refs/heads/fix/a") == head2

    with pytest.raises(WorldError, match="HEAD_MOVED"):
        git.push_head(str(repo), "fix/a", head2, "0" * 40)


def test_a_reused_checkout_is_refused_before_pushing():
    run = FakeRun({"git -C slot-a": "another-head\n"})
    with pytest.raises(WorldError, match="no longer holds"):
        CliGit(run).push_head("slot-a", "fix/a", "validated-head", None)
    assert not any("push" in args for args, _ in run.calls)


@pytest.mark.parametrize(
    "stderr,stdout",
    [
        (
            "error: failed to push some refs to 'https://github.com/o/r.git'\n"
            "hint: Updates were rejected because the tip of your current branch is behind\n",
            "",
        ),
        (
            "error: failed to push some refs to 'https://github.com/o/r.git'\n",
            "To https://github.com/o/r.git\n"
            "!\tabc:refs/heads/fix/a\t[rejected] (stale info)\nDone\n",
        ),
    ],
)
def test_git_failures_keep_rejection_diagnostics_from_both_streams(tmp_path, stderr, stdout):
    from botcore_factory.lane_base import NON_FAST_FORWARD

    code = f"import sys; sys.stderr.write({stderr!r}); sys.stdout.write({stdout!r}); sys.exit(1)"
    with pytest.raises(WorldError) as caught:
        make_runner(str(tmp_path))([sys.executable, "-c", code])
    assert NON_FAST_FORWARD.search(str(caught.value))
    assert str(caught.value).endswith((stderr.strip() + "\n" + stdout.strip()).strip())


def test_runner_failure_diagnostics_are_bounded_and_keep_the_tail(tmp_path):
    code = (
        "import sys; sys.stderr.write('noise' * 10000 + '\\n[rejected] (stale info)'); sys.exit(1)"
    )
    with pytest.raises(WorldError) as caught:
        make_runner(str(tmp_path))([sys.executable, "-c", code])
    assert str(caught.value).endswith("[rejected] (stale info)")
    assert len(str(caught.value)) < 12000


def test_the_base_is_fetched_by_the_adapter_s_branch_name():
    run = FakeRun({"git rev-parse refs/remotes/origin/develop": "base1\n"})
    assert CliGit(run).fetch_base("develop") == "base1"
    assert run.calls[0][0] == [
        "git",
        "fetch",
        "--quiet",
        "--no-tags",
        "origin",
        "+refs/heads/develop:refs/remotes/origin/develop",
    ]


def test_a_merge_that_did_not_happen_is_an_error_not_a_clean_merge():
    """S6: no conflict is not a merge; the base must be in the head's history."""

    class Unmerged(FakeRun):
        def __call__(self, args, stdin=None, check=True):
            self.calls.append((list(args), stdin))
            if "merge-base" in args:
                raise WorldError("exit 1")
            if "log" in args:
                return AUTHOR  # The branch's author, whom the lane's merge is authored as.
            return "head1\n" if "rev-parse" in args else ""  # No unmerged paths.

    unmerged = Unmerged()
    with pytest.raises(WorldError, match="did not happen"):
        CliGit(unmerged).merge_main("slot", "main1")
    calls = [args for args, _ in unmerged.calls]
    # The repository's hooks never run on the lane's merge, and a merge that stopped without
    # conflicts (a hook refused it) is aborted, so the slot is not left mid-merge (#4021).
    merge = next(args for args in calls if "merge" in args and "--no-edit" in args)
    assert "--no-verify" in merge
    assert calls[-1] == ["git", "-C", "slot", "merge", "--abort"]

    class Merged(FakeRun):
        def __call__(self, args, stdin=None, check=True):
            self.calls.append((list(args), stdin))
            return AUTHOR if "log" in args else ""

    merged = Merged()
    assert CliGit(merged).merge_main("slot", "main1").clean is True
    assert ["git", "-C", "slot", "merge-base", "--is-ancestor", "main1", "HEAD"] in [
        args for args, _ in merged.calls
    ]


def test_git_lists_queue_refs():
    run = FakeRun(
        {
            "git ls-remote origin": (
                "abc\trefs/factory/queue/fix/a\ndef\trefs/factory/queue/fix/b\n"
            ),
        }
    )
    git = CliGit(run)
    assert git.queue_refs() == [
        {"branch": "fix/a", "head": "abc"},
        {"branch": "fix/b", "head": "def"},
    ]


def test_git_slots_sit_beside_a_bare_repository_and_never_under_git(tmp_path):
    bare = tmp_path / "afd.git"
    run = FakeRun({"git rev-parse --path-format=absolute": str(bare) + "\n"})
    assert CliGit(run, str(bare))._slot_path("2") == str(tmp_path / "afd.git.factory-slots" / "2")
    submodule = tmp_path / "super" / ".git" / "modules" / "afd"
    run = FakeRun({"git rev-parse --path-format=absolute": str(submodule) + "\n"})
    with pytest.raises(WorldError, match="submodule"):
        CliGit(run, str(tmp_path))._slot_path("1")


def test_git_prepares_a_slot_merges_main_and_reports_a_conflict(tmp_path):
    run = FakeRun(
        {
            "git rev-parse --path-format=absolute": str(tmp_path / ".git") + "\n",
            "git -C " + str(tmp_path.with_name(f"{tmp_path.name}.factory-slots") / "1"): "",
        }
    )
    git = CliGit(run, str(tmp_path))
    path = git.prepare_slot("1", "fix/a", "abc")
    # Beside the checkout, never under .git, where TypeScript refuses some declarations.
    assert path == str(tmp_path.with_name(f"{tmp_path.name}.factory-slots") / "1")
    assert ".git" not in Path(path).parts
    calls = [args for args, _ in run.calls]
    assert [
        "git",
        "fetch",
        "--quiet",
        "origin",
        "+refs/factory/queue/fix/a:refs/factory/queue/fix/a",
    ] in calls
    assert ["git", "worktree", "add", "--force", "--detach", path, "abc"] in calls

    class Conflicted(FakeRun):
        def __call__(self, args, stdin=None, check=True):
            self.calls.append((list(args), stdin))
            if args[3:5] == ["diff", "--name-only"]:
                return "src/a.ts\n"
            return AUTHOR if "log" in args else ""

    conflicted = Conflicted()
    outcome = CliGit(conflicted).merge_main("slot", "main1")
    assert (outcome.clean, outcome.conflicts) == (False, ("src/a.ts",))
    assert ["git", "-C", "slot", "merge", "--abort"] in [args for args, _ in conflicted.calls]


def wait_for(predicate, seconds=30):
    import time

    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.05)
    return predicate()


def python(code):
    return [sys.executable, "-c", code]


def test_a_job_runs_its_steps_in_order_and_names_the_one_that_failed(tmp_path):
    processes = OsProcesses()
    steps = [
        {"label": "install", "args": python("print('installed')")},
        {"label": "validate", "args": python("import sys; print('FAIL x'); sys.exit(3)")},
    ]
    handle = processes.start_job(steps, str(tmp_path), str(tmp_path / "j.log"), label="validate")
    done = wait_for(lambda: processes.poll(handle))
    assert (done.returncode, done.step) == (3, "validate")
    assert "installed" in done.stdout and "FAIL x" in done.stdout
    with pytest.raises(WorldError):
        processes.poll(handle)  # Done and collected: a later poll has no such job.
    passed = processes.start_job(steps[:1], str(tmp_path), str(tmp_path / "p.log"), label="v")
    done = wait_for(lambda: processes.poll(passed))
    assert (done.returncode, done.step) == (0, None)


def test_a_failed_job_names_every_failing_test_in_its_own_output_not_only_the_tail(tmp_path):
    """lushly-dev/afd#1607: a failure far above the tail is still named; an earlier job's
    output in the same log is not."""
    log = tmp_path / "f.log"
    log.write_text("test stale ... FAILED\n")  # An earlier attempt's job wrote this.
    code = (
        "import sys; print('test early ... FAILED'); "
        "[print(f'test p{n} ... ok') for n in range(500)]; "
        "print('test late ... FAILED'); sys.exit(101)"
    )
    steps = [{"label": "validate", "args": python(code)}]
    processes = OsProcesses()
    handle = processes.start_job(steps, str(tmp_path), str(log), label="validate")
    done = wait_for(lambda: processes.poll(handle))
    assert done.returncode == 101
    assert "test early" not in done.stdout  # Out of the tail.
    assert "test stale" not in done.stdout  # The earlier job's, in neither.
    assert done.failures == ("early", "late")


def test_an_install_that_hangs_times_out_as_the_job_s_failure(tmp_path):
    """S4: install never blocks the lane: it runs in the job, bounded by its timeout."""
    processes = OsProcesses()
    steps = [
        {"label": "install", "args": python("import time; time.sleep(60)"), "timeout": 1},
        {"label": "validate", "args": python("print('never')")},
    ]
    handle = processes.start_job(steps, str(tmp_path), str(tmp_path / "t.log"), label="validate")
    done = wait_for(lambda: processes.poll(handle))
    assert (done.returncode, done.step) == (124, "install")
    assert '"timedOut": true' in done.stdout and "never" not in done.stdout


def test_a_killed_job_is_gone(tmp_path):
    processes = OsProcesses()
    steps = [{"label": "validate", "args": python("import time; time.sleep(60)")}]
    handle = processes.start_job(steps, str(tmp_path), str(tmp_path / "k.log"), label="validate")
    pid = int(handle.split("@")[0])
    processes.kill(handle)
    assert wait_for(lambda: not processes.alive(pid), 10)
    with pytest.raises(WorldError):
        processes.poll(handle)


def test_killing_another_process_job_waits_for_exit_and_rejects_unknown_handle(tmp_path):
    owner = OsProcesses()
    caller = OsProcesses()
    steps = [{"label": "validate", "args": python("import time; time.sleep(60)")}]
    handle = owner.start_job(steps, str(tmp_path), str(tmp_path / "k2.log"), label="validate")
    pid_text, _, started_text = handle.partition("@")
    pid, started = int(pid_text), float(started_text)
    try:
        # Another OsProcesses instance (e.g. CLI lane-enqueue) kills and waits until exit.
        caller.kill(handle)
        assert not caller.alive(pid, started)
    finally:
        owner.kill(handle)
    with pytest.raises(WorldError, match="Unrecognized job handle"):
        caller.kill("not-a-pid-handle")


@pytest.mark.parametrize("timeout", [False, True], ids=["cancel", "timeout"])
def test_stopping_a_job_kills_steps_and_descendants_in_their_own_sessions(tmp_path, timeout):
    processes = OsProcesses()
    pids = tmp_path / "step-pids.json"
    code = "\n".join(
        [
            "import json, os, subprocess, sys, time",
            "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], "
            "start_new_session=True)",
            f"open({str(pids)!r}, 'w').write(json.dumps([os.getpid(), child.pid]))",
            "time.sleep(60)",
        ]
    )
    steps = [{"label": "install", "args": python(code), "timeout": 2 if timeout else 60}]
    handle = processes.start_job(steps, str(tmp_path), str(tmp_path / "tree.log"), label="v")
    assert wait_for(lambda: pids.exists() and pids.read_text())
    descendants = json.loads(pids.read_text())
    assert all(processes.alive(pid) for pid in descendants)
    if timeout:
        done = wait_for(lambda: processes.poll(handle))
        assert (done.returncode, done.step) == (124, "install")
    else:
        processes.kill(handle)
    assert wait_for(lambda: all(not processes.alive(pid) for pid in descendants), 10)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX sessions")
def test_a_step_whose_leader_dies_by_a_signal_leaves_nothing_running(tmp_path):
    """lushly-dev/afd#4255: a SIGTERM reached only the step's leader, and its tree kept
    running in the slot the lane had handed to the next branch."""
    processes = OsProcesses()
    pids = tmp_path / "step-pids.json"
    code = "\n".join(
        [
            "import json, os, signal, subprocess, sys",
            "sleep = [sys.executable, '-c', 'import time; time.sleep(60)']",
            "child = subprocess.Popen(sleep)",
            "grouped = subprocess.Popen(sleep, process_group=0)",  # Its own group, same session.
            f"open({str(pids)!r}, 'w').write(json.dumps([os.getpid(), child.pid, grouped.pid]))",
            "os.kill(os.getpid(), signal.SIGTERM)",
        ]
    )
    steps = [{"label": "validate", "args": python(code), "timeout": 60}]
    handle = processes.start_job(steps, str(tmp_path), str(tmp_path / "sig.log"), label="v")
    done = wait_for(lambda: processes.poll(handle))
    assert done.step == "validate"
    assert '"code": -15, "timedOut": false' in done.stdout
    leader, *descendants = json.loads(pids.read_text())
    assert not processes.alive(leader)
    assert wait_for(lambda: all(not processes.alive(pid) for pid in descendants), 10)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX sessions")
def test_a_passed_step_whose_processes_survive_cleanup_fails(monkeypatch, capsys):
    """A slot the lane cannot clear is not a pass, and the job says why (#4255)."""
    from botcore_factory import job

    def stuck(leader):
        raise WorldError(f"Session {leader} still has live processes: [1]")

    monkeypatch.setattr(job, "kill_session", stuck)
    assert job.run_step({"label": "validate", "args": python("pass")}) == (job.UNCLEARED, False)
    assert "cannot clear the step's processes" in capsys.readouterr().out
    assert job.run_step({"label": "validate", "args": python("raise SystemExit(3)")}) == (3, False)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX sessions")
def test_without_waitid_as_on_macos_a_signalled_step_still_leaves_nothing(tmp_path, monkeypatch):
    """macOS's Python has no os.waitid, so the step's leader is found exited through ps."""
    from botcore_factory import job

    monkeypatch.delattr(os, "waitid", raising=False)
    pids = tmp_path / "pids.json"
    code = "\n".join(
        [
            "import json, os, signal, subprocess, sys",
            "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])",
            f"open({str(pids)!r}, 'w').write(json.dumps([child.pid]))",
            "os.kill(os.getpid(), signal.SIGTERM)",
        ]
    )
    assert job.run_step({"label": "validate", "args": python(code)}) == (-15, False)
    (grandchild,) = json.loads(pids.read_text())
    assert wait_for(lambda: not OsProcesses().alive(grandchild), 10)
    hung = {"label": "v", "args": python("import time; time.sleep(60)"), "timeout": 1}
    assert job.run_step(hung) == (job.TIMED_OUT, True)


def _within(seconds, call):
    """``call``'s result, or a failure if it has not returned within ``seconds``; what it
    raises is raised here, so a hang and an error read differently."""
    import threading

    outcome = []

    def target():
        try:
            outcome.append((True, call()))
        except BaseException as exc:  # noqa: BLE001 - handed to the test's thread
            outcome.append((False, exc))

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    thread.join(seconds)
    assert outcome, f"still waiting after {seconds} s"
    returned, value = outcome[0]
    if not returned:
        raise value
    return value


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX sessions")
@pytest.mark.parametrize(
    "waitid",
    [
        "without",
        pytest.param(
            "with", marks=pytest.mark.skipif(not hasattr(os, "waitid"), reason="no os.waitid")
        ),
    ],
)
def test_a_leader_reaped_elsewhere_fails_the_step(monkeypatch, capsys, waitid):
    """#4266: ps prints nothing for a reaped pid, which read as running, so the job never
    returned; read as exited instead, it would report a lost exit status as a pass."""
    import signal

    from botcore_factory import job

    if waitid == "without":
        monkeypatch.delattr(os, "waitid", raising=False)
    gone = subprocess.Popen(python("pass"))
    gone.wait()
    with pytest.raises(job.LeaderGone):
        _within(10, lambda: job.exited(gone.pid, None))
    previous = signal.signal(signal.SIGCHLD, signal.SIG_IGN)  # The kernel reaps every child.
    try:
        for timeout in (60, None):  # Polled, and, with waitid, the blocking wait.
            step = {"label": "validate", "args": python("raise SystemExit(7)"), "timeout": timeout}
            assert _within(30, lambda step=step: job.run_step(step)) == (job.UNCLEARED, False)
    finally:
        signal.signal(signal.SIGCHLD, previous)
    assert "was reaped elsewhere; its exit status is lost" in capsys.readouterr().out


def _broken_ps(how, ready=None):
    """A ps that cannot answer, once ``ready`` (a file the step writes) exists."""
    from botcore_factory.world import Completed

    def ps(args, **kwargs):
        if ready is not None:
            wait_for(lambda: ready.exists() and ready.read_text())
        if how == "raises":
            raise WorldError("ps could not run: [Errno 11] Resource temporarily unavailable")
        return Completed(tuple(args), 2, "", "ps could not run: no /proc")

    return ps


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX sessions")
@pytest.mark.parametrize("how", ["raises", "fails"])
def test_without_waitid_a_failing_ps_fails_the_step_and_names_it(
    tmp_path, monkeypatch, capsys, how
):
    """#4266: a ps that could not run raised out of the job, with no step named, and one
    that ran and failed read as the leader having exited."""
    from botcore_factory import job

    monkeypatch.delattr(os, "waitid", raising=False)
    pids = tmp_path / "pids.json"
    monkeypatch.setattr(job, "run_process", _broken_ps(how, pids))
    code = "\n".join(
        [
            "import json, subprocess, sys, time",
            "sleep = [sys.executable, '-c', 'import time; time.sleep(60)']",
            "grouped = subprocess.Popen(sleep, process_group=0)",  # Its own group, same session.
            f"open({str(pids)!r}, 'w').write(json.dumps([grouped.pid]))",
            "time.sleep(60)",
        ]
    )
    # Unwatched, the step is ended, its session cleared and its leader reaped at once, never
    # left running or let pass.
    step = {"label": "validate", "args": python(code), "timeout": 60}
    assert _within(30, lambda: job.main([json.dumps({"steps": [step]})])) == -9
    out = capsys.readouterr().out
    assert "cannot clear the step's processes: " in out and "ps could not run" in out
    assert job.failure(out) == {"failed": "validate", "code": -9, "timedOut": False}
    (grandchild,) = json.loads(pids.read_text())
    assert wait_for(lambda: not OsProcesses().alive(grandchild), 10)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX sessions")
def test_an_unwatched_leader_that_cannot_be_killed_is_left_not_waited_for(
    tmp_path, monkeypatch, capsys
):
    """#4266: with ps failing and killpg refused, the job waited for the leader with no limit."""
    from botcore_factory import job

    def refused(pgid, signal):
        raise PermissionError(1, "Operation not permitted")

    def blind(leader):
        raise WorldError("ps could not run")

    monkeypatch.delattr(os, "waitid", raising=False)
    pid_file = tmp_path / "leader.pid"
    monkeypatch.setattr(job, "run_process", _broken_ps("raises", pid_file))
    monkeypatch.setattr(job, "kill_session", blind)
    monkeypatch.setattr(job.os, "killpg", refused)
    monkeypatch.setattr(job, "REAP_SECONDS", 0.5)
    code = f"import os, time; open({str(pid_file)!r}, 'w').write(str(os.getpid())); time.sleep(60)"
    step = {"label": "validate", "args": python(code), "timeout": 60}
    try:
        assert _within(30, lambda: job.run_step(step)) == (job.UNCLEARED, False)
        assert "outlived its kill" in capsys.readouterr().out
    finally:
        monkeypatch.undo()
        if wait_for(lambda: pid_file.exists() and pid_file.read_text(), 10):
            with contextlib.suppress(ProcessLookupError):
                os.kill(int(pid_file.read_text()), 9)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX sessions")
def test_a_timed_out_step_whose_tree_cannot_be_read_still_leaves_nothing(
    tmp_path, monkeypatch, capsys
):
    """#4266: kill_tree raising on a timeout; the session kill still ends the step's tree."""
    from botcore_factory import job

    def blind(pid):
        raise WorldError("ps could not run")

    monkeypatch.setattr(job, "kill_tree", blind)
    pids = tmp_path / "pids.json"
    code = "\n".join(
        [
            "import json, subprocess, sys, time",
            "sleep = [sys.executable, '-c', 'import time; time.sleep(60)']",
            "grouped = subprocess.Popen(sleep, process_group=0)",  # Its own group, same session.
            f"open({str(pids)!r}, 'w').write(json.dumps([grouped.pid]))",
            "time.sleep(60)",
        ]
    )
    spec = json.dumps({"steps": [{"label": "validate", "args": python(code), "timeout": 5}]})
    assert _within(60, lambda: job.main([spec])) == job.TIMED_OUT
    out = capsys.readouterr().out
    assert "cannot clear the step's processes: ps could not run" in out
    assert job.failure(out) == {"failed": "validate", "code": 124, "timedOut": True}
    (grandchild,) = json.loads(pids.read_text())
    assert wait_for(lambda: not OsProcesses().alive(grandchild), 10)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX sessions")
def test_a_timed_out_leader_that_cannot_be_killed_is_left_not_waited_for(
    tmp_path, monkeypatch, capsys
):
    """#4266: a real EPERM from killpg, as for a setuid leader, waited for it with no deadline."""
    from botcore_factory import job

    def refused(pgid, signal):
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(job, "kill_tree", lambda pid: None)
    monkeypatch.setattr(job.os, "killpg", refused)
    monkeypatch.setattr(job, "REAP_SECONDS", 0.5)
    pid_file = tmp_path / "leader.pid"
    code = f"import os, time; open({str(pid_file)!r}, 'w').write(str(os.getpid())); time.sleep(60)"
    hung = {"label": "validate", "args": python(code), "timeout": 1}
    try:
        assert _within(30, lambda: job.run_step(hung)) == (job.TIMED_OUT, True)
        assert "outlived its kill" in capsys.readouterr().out
    finally:
        monkeypatch.undo()
        if wait_for(lambda: pid_file.exists() and pid_file.read_text(), 10):
            with contextlib.suppress(ProcessLookupError):
                os.kill(int(pid_file.read_text()), 9)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX sessions")
def test_clearing_a_session_fails_only_while_a_member_lives(monkeypatch):
    from botcore_factory import real_system

    absent = 2**22 + 12345  # Above any possible pid (PID_MAX_LIMIT), so nothing it signals exists.
    scans = iter([[absent], []])
    monkeypatch.setattr(real_system, "_session_members", lambda leader: next(scans))
    real_system.kill_session(absent)  # The last scan found none: cleared.
    monkeypatch.setattr(real_system, "_session_members", lambda leader: [absent])
    monkeypatch.setattr(real_system, "SESSION_SECONDS", 0.2)
    with pytest.raises(WorldError, match="still has live processes"):
        real_system.kill_session(absent)


def test_terminate_kills_only_a_verified_process_and_its_whole_tree(tmp_path):
    """B3 and S10: the start time must match, and what the lane started dies with it."""
    processes = OsProcesses()
    assert processes.terminate(os.getpid(), None) is False  # Unverifiable: left alone.
    assert processes.terminate(os.getpid(), 0.0) is False  # Another process's pid.
    child_file = tmp_path / "child.pid"
    code = "\n".join(
        [
            "import subprocess, sys, time",
            "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])",
            f"open({str(child_file)!r}, 'w').write(str(child.pid))",
            "time.sleep(60)",
        ]
    )
    parent = processes.start_detached(python(code), str(tmp_path), str(tmp_path / "d.log"))
    assert wait_for(lambda: child_file.exists() and child_file.read_text())
    child = int(child_file.read_text())
    started = processes.start_time(parent)
    assert started is not None and processes.alive(parent, started)
    assert processes.terminate(parent, started) is True
    assert wait_for(lambda: not processes.alive(parent), 10)
    assert wait_for(lambda: not processes.alive(child), 10)


def test_a_mac_start_time_comes_from_ps(monkeypatch):
    """B3: on macOS a reused pid is told apart by its UTC start time too."""
    import calendar
    import time

    from botcore_factory import real_system
    from botcore_factory.world import Completed

    asked = []
    envs = []

    def ps(args, **kwargs):
        asked.append(list(args))
        envs.append(kwargs.get("env"))
        return Completed(tuple(args), 0, "Fri Nov 13 09:30:05 2026\n", "")

    monkeypatch.setattr(real_system, "run_process", ps)
    monkeypatch.setattr(real_system.sys, "platform", "darwin")
    expected = float(
        calendar.timegm(time.strptime("Fri Nov 13 09:30:05 2026", "%a %b %d %H:%M:%S %Y"))
    )
    assert OsProcesses().start_time(4242) == expected
    assert asked == [["ps", "-o", "lstart=", "-p", "4242"]]
    assert envs[0]["TZ"] == "UTC" and envs[0]["LC_ALL"] == "C"


def test_this_machine_s_programs_symlinks_and_versions():
    machine = LocalMachine()
    assert machine.has_program(sys.executable) is True
    assert machine.has_program("botcore-factory-no-such-program") is False
    assert isinstance(machine.symlinks(), bool)
    assert machine.tool_version(sys.executable).count(".") == 2
    assert machine.tool_version("botcore-factory-no-such-program") is None


def test_this_machine_names_owner_token_files_without_reading_them(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    machine = LocalMachine()
    assert machine.owner_token_files() == []  # no ~/.config/factory-gateway at all
    directory = tmp_path / ".config" / "factory-gateway"
    directory.mkdir(parents=True)
    for name in (
        "owner.token",
        "owner.token.before-import-20261205T000000Z",
        "lane.env",
        "owner.tokens",
    ):
        (directory / name).write_text("x", encoding="utf-8")
    assert machine.owner_token_files() == [
        "~/.config/factory-gateway/owner.token",
        "~/.config/factory-gateway/owner.token.before-import-20261205T000000Z",
    ]
    if hasattr(os, "geteuid") and os.geteuid() != 0:
        # Searchable but not listable: a file in it opens by its known name, so it is named.
        directory.chmod(0o300)
        try:
            assert machine.owner_token_files() == ["~/.config/factory-gateway"]
        finally:
            directory.chmod(0o700)


def suite_run(conclusion, name, suite, started="2030-01-01T09:00:00Z"):
    return {**check_run(conclusion, started, name), "check_suite": {"id": suite}}


def test_main_s_checks_on_a_merge_commit_are_read_by_name():
    runs = [
        suite_run("failure", "CI", 1),
        suite_run("success", "CI", 1, "2030-01-01T10:00:00Z"),  # A re-run: the latest wins.
        suite_run(None, "Botcore", 2),
        suite_run("skipped", "deploy", 3),
        suite_run("timed_out", "Specimen", 4),
        # One name in two workflows: a later success elsewhere never hides a failure.
        suite_run("failure", "Affected units", 5),
        suite_run("success", "Affected units", 6, "2030-01-01T11:00:00Z"),
    ]
    workflows = [
        {"name": "CI", "status": "completed", "conclusion": "success"},
        {"name": "Loam", "status": "queued", "conclusion": None},
    ]
    run = FakeRun(
        {
            "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
            "gh api repos/o/r/commits/m1/check-runs?per_page=100&page=1": json.dumps(
                {"total_count": len(runs), "check_runs": runs}
            ),
            "gh api repos/o/r/commits/m1/status": json.dumps(
                {"statuses": [{"context": "legacy", "state": "error"}]}
            ),
            "gh api repos/o/r/actions/runs?head_sha=m1&per_page=100&page=1": json.dumps(
                {"total_count": 2, "workflow_runs": workflows}
            ),
            "gh pr view": json.dumps({"mergeCommit": {"oid": "m1"}}),
        }
    )
    github = GhGitHub(run)
    assert github.merge_commit(612) == "m1"
    assert github.commit_checks("m1") == {
        "CI": "success",
        "Botcore": "pending",
        "deploy": "skipped",
        "Specimen": "failure",
        "Affected units": "failure",
        "legacy": "failure",
        "workflow: CI": "success",
        "workflow: Loam": "pending",
    }


def test_main_s_checks_are_read_across_pages_and_a_short_read_raises():
    page = [suite_run("success", f"job {n}", n) for n in range(100)]
    answers = {
        "gh repo view": json.dumps({"nameWithOwner": "o/r"}),
        "gh api repos/o/r/commits/m1/check-runs?per_page=100&page=1": json.dumps(
            {"total_count": 101, "check_runs": page}
        ),
        "gh api repos/o/r/commits/m1/check-runs?per_page=100&page=2": json.dumps(
            {"total_count": 101, "check_runs": [suite_run("failure", "last", 200)]}
        ),
        "gh api repos/o/r/commits/m1/status": json.dumps({"statuses": []}),
        "gh api repos/o/r/actions/runs?head_sha=m1&per_page=100&page=1": json.dumps(
            {"total_count": 0, "workflow_runs": []}
        ),
    }
    assert GhGitHub(FakeRun(answers)).commit_checks("m1")["last"] == "failure"
    answers["gh api repos/o/r/commits/m1/check-runs?per_page=100&page=2"] = json.dumps(
        {"total_count": 101, "check_runs": []}
    )
    with pytest.raises(WorldError, match="more check_runs"):
        GhGitHub(FakeRun(answers)).commit_checks("m1")


# #1341: the Node .nvmrc names, found where fnm and nvm install it, goes first on a job's PATH.


def _install_node(root: Path, name: str, layout: str) -> Path:
    bin_dir = root / name / layout
    bin_dir.mkdir(parents=True)
    (bin_dir / ("node.exe" if sys.platform == "win32" else "node")).write_text("")
    return bin_dir


def test_the_newest_installed_node_matching_the_nvmrc_is_found(tmp_path):
    fnm, nvm = tmp_path / "fnm", tmp_path / "nvm"
    _install_node(fnm, "v24.21.0", "installation/bin")
    old = _install_node(fnm, "v26.1.0", "installation/bin")
    new = _install_node(nvm, "v26.13.0", "bin")
    _install_node(fnm, "v260.0.0", "installation/bin")
    roots = [fnm, nvm, tmp_path / "absent"]
    assert find_node_bin("26", roots) == str(new)
    assert find_node_bin("v26.1", roots) == str(old)
    assert find_node_bin(" v26.1.0\n", roots) == str(old)
    assert find_node_bin("22", roots) is None
    assert find_node_bin("lts/*", roots) is None
    twin = _install_node(tmp_path / "later", "v26.13.0", "bin")
    assert find_node_bin("26", [nvm, tmp_path / "later"]) == str(new)  # A tie: the earlier root.
    assert find_node_bin("26", [tmp_path / "later", nvm]) == str(twin)


def test_node_roots_cover_fnm_and_nvm(tmp_path):
    roots = node_roots({"FNM_DIR": "/f", "NVM_DIR": "/n"}, tmp_path)
    assert roots[0] == Path("/f/node-versions")
    assert Path("/n/versions/node") in roots
    assert tmp_path / ".local/share/fnm/node-versions" in roots
    assert tmp_path / ".nvm/versions/node" in roots


def test_a_job_step_runs_with_its_path_first(tmp_path):
    bin_dir = tmp_path / "node-bin"
    bin_dir.mkdir()
    processes = OsProcesses()
    probe = "import os; print('FIRST=' + os.environ['PATH'].split(os.pathsep)[0])"
    steps = [{"label": "validate", "args": python(probe), "path": [str(bin_dir)]}]
    handle = processes.start_job(steps, str(tmp_path), str(tmp_path / "n.log"), label="validate")
    done = wait_for(lambda: processes.poll(handle))
    assert done.returncode == 0
    assert f"FIRST={bin_dir}" in done.stdout


@pytest.mark.skipif(sys.platform == "win32", reason="a POSIX shell script stands in for node")
def test_a_job_step_s_program_is_found_on_its_own_path(tmp_path):
    bin_dir = tmp_path / "node-bin"
    bin_dir.mkdir()
    program = bin_dir / "botcore-factory-probe-node"
    program.write_text("#!/bin/sh\necho v26.13.0\n")
    program.chmod(0o755)
    processes = OsProcesses()
    steps = [{"label": "validate", "args": [program.name], "path": [str(bin_dir)]}]
    handle = processes.start_job(steps, str(tmp_path), str(tmp_path / "p.log"), label="validate")
    done = wait_for(lambda: processes.poll(handle))
    assert (done.returncode, "v26.13.0" in done.stdout) == (0, True)


# #1352: nvm-windows installs, and the toolchain check run on the .nvmrc Node's PATH.


def test_an_nvm_windows_install_is_found_in_its_version_directory(tmp_path):
    nvm_home = tmp_path / "nvm"
    _install_node(nvm_home, "v24.21.0", "")
    new = _install_node(nvm_home, "v26.13.0", "")  # nvm-windows: node.exe in v<version>/.
    assert find_node_bin("26", [nvm_home]) == str(new)


def test_node_roots_cover_nvm_windows(tmp_path):
    roots = node_roots({"NVM_HOME": "/nvm-home", "APPDATA": "/appdata"}, tmp_path)
    assert Path("/nvm-home") in roots
    assert Path("/appdata/nvm") in roots
    assert Path("/appdata/fnm/node-versions") in roots
    assert roots.index(Path("/nvm-home")) < roots.index(Path("/appdata/nvm"))


def test_node_roots_follow_nvm_windows_s_symlink_to_its_root(tmp_path):
    home = tmp_path / "elsewhere"
    version = _install_node(home, "v26.13.0", "")
    link = tmp_path / "nodejs"
    if sys.platform == "win32":  # A junction, as older nvm-windows makes: no privilege needed.
        import _winapi

        _winapi.CreateJunction(str(version), str(link))
    else:
        link.symlink_to(version, target_is_directory=True)
    roots = node_roots({"NVM_SYMLINK": str(link)}, tmp_path)
    assert home.resolve() in roots
    assert find_node_bin("26", roots) == str(version.resolve())
    assert node_roots({"NVM_SYMLINK": str(home)}, tmp_path) == node_roots({}, tmp_path)


def _tools_beside_node(bin_dir: Path) -> None:
    """A ``pnpm`` shim that runs on the first ``node`` on PATH, as the real one does."""
    bin_dir.mkdir()
    if sys.platform == "win32":
        (bin_dir / "botcore-factory-node.cmd").write_text("@echo v26.13.0\r\n")
        (bin_dir / "botcore-factory-pnpm.cmd").write_text("@call botcore-factory-node\r\n")
        return
    for name, body in (("node", "echo v26.13.0"), ("pnpm", "exec botcore-factory-node")):
        program = bin_dir / f"botcore-factory-{name}"
        program.write_text(f"#!/bin/sh\n{body}\n")
        program.chmod(0o755)


def test_a_tool_s_version_is_read_with_the_node_bin_first_on_path(tmp_path):
    bin_dir = tmp_path / "node-bin"
    _tools_beside_node(bin_dir)
    machine = LocalMachine()
    assert machine.tool_version("botcore-factory-pnpm", [str(bin_dir)]) == "26.13.0"
    assert machine.tool_version("botcore-factory-pnpm") is None  # Not on the host's PATH.
    assert machine.tool_version("botcore-factory-no-such-program", [str(bin_dir)]) is None


def test_local_machine_reads_botcore_disk_warnings(tmp_path, monkeypatch):
    from conftest import isolate_cargo_configs

    # Simulate TMPDIR inside $HOME with a host ~/.cargo/config.toml setting build-dir
    # (lushly-dev/afd#1954): isolating config discovery to the sandbox keeps the test hermetic.
    fake_home = tmp_path / "host-home"
    host_cargo = fake_home / ".cargo"
    host_cargo.mkdir(parents=True)
    host_build = json.dumps(str(tmp_path / "host-build") + "/{workspace-path-hash}")
    (host_cargo / "config.toml").write_text(
        f"[build]\nbuild-dir = {host_build}\n", encoding="utf-8"
    )
    sandbox = fake_home / "sandbox"
    state = sandbox / "state"
    state.mkdir(parents=True)
    now = datetime.now(UTC).isoformat(timespec="seconds")
    snapshot = {"repos": {"/repo": {"at": now, "count": 30, "warning": "/repo: too many idle"}}}
    (state / "status.json").write_text(json.dumps({"worktree_warnings": snapshot}))
    monkeypatch.setenv("BOTCORE_DISK_STATE", str(state))
    monkeypatch.setenv("BOTCORE_DISK_SETTINGS", str(sandbox / "missing.toml"))
    monkeypatch.setenv("BOTCORE_DISK_T3_SETTINGS", "")
    monkeypatch.setenv("CARGO_HOME", str(sandbox / "cargo"))
    monkeypatch.setenv("HOME", str(sandbox / "home"))
    monkeypatch.setenv("USERPROFILE", str(sandbox / "home"))
    monkeypatch.chdir(sandbox)  # no registered repositories: Cargo is checked from here
    for name in ("CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR", "CARGO_BUILD_BUILD_DIR"):
        monkeypatch.delenv(name, raising=False)
    isolate_cargo_configs(monkeypatch, sandbox)
    assert LocalMachine().disk_warnings() == ["/repo: too many idle"]
    (state / "status.json").write_text("not json")
    assert LocalMachine().disk_warnings() == []


def test_clean_slot_paths_moves_ignored_dir_outside_worktree_and_skips_tracked_or_files(tmp_path):
    """lushly-dev/afd#1659: only ignored directories with no tracked files are renamed into the
    slots parent and deleted detached; tracked, non-ignored and file paths are left intact."""
    repo = tmp_path / "afd"
    (repo / ".git").mkdir(parents=True)
    slots_parent = tmp_path / "afd.factory-slots"
    slot = slots_parent / "1"
    ignored_dir = slot / "foundations" / "specimen" / "host" / "target"
    (ignored_dir / "release").mkdir(parents=True)
    (ignored_dir / "release" / "specimen-host").write_bytes(b"binary")
    tracked_dir = slot / "tracked-build"
    tracked_dir.mkdir(parents=True)
    (tracked_dir / "keep.txt").write_text("tracked", encoding="utf-8")
    unignored_dir = slot / "unignored-build"
    unignored_dir.mkdir(parents=True)
    ignored_file = slot / "ignored-file.txt"
    ignored_file.write_text("file", encoding="utf-8")

    def run(args, stdin=None, check=True):
        if args[:3] == ["git", "rev-parse", "--path-format=absolute"]:
            return str(repo / ".git") + "\n"
        if args[3:5] == ["ls-files", "--"] and args[5] == "tracked-build":
            return "tracked-build/keep.txt\n"
        if args[3:5] == ["check-ignore", "--"] and args[5] in (
            "foundations/specimen/host/target",
            "ignored-file.txt",
        ):
            return args[5] + "\n"
        return ""

    git = CliGit(run, str(repo))

    removed = git.clean_slot_paths(
        "1",
        [
            "foundations/specimen/host/target",
            "tracked-build",
            "unignored-build",
            "ignored-file.txt",
            "does/not/exist",
        ],
    )
    assert removed == ["foundations/specimen/host/target"]
    assert not ignored_dir.exists()
    assert tracked_dir.exists() and (tracked_dir / "keep.txt").read_text("utf-8") == "tracked"
    assert unignored_dir.exists()
    assert ignored_file.exists()
    # Nothing renamed aside inside the slot checkout itself.
    assert [p.name for p in ignored_dir.parent.iterdir()] == []
    # Detached remover deletes the renamed directory in the slots parent.
    assert wait_for(lambda: not list(slots_parent.glob(".removing-*")))


def test_clean_slot_paths_skips_symlinks_junctions_and_rejects_escaping_paths(tmp_path):
    """Symlinks/junctions at the slot root, parent or target must never redirect cleanup."""
    from types import SimpleNamespace

    from botcore_factory.real_world import REPARSE_POINT, _is_link_stat

    # Python 3.11 Windows reparse-point check (Path.is_junction was added in 3.12).
    assert _is_link_stat(SimpleNamespace(st_mode=0o040755, st_file_attributes=REPARSE_POINT))
    assert not _is_link_stat(SimpleNamespace(st_mode=0o040755, st_file_attributes=0))

    repo = tmp_path / "afd"
    (repo / ".git").mkdir(parents=True)
    slots_parent = tmp_path / "afd.factory-slots"
    slot = slots_parent / "1"
    outside = tmp_path / "outside-secret"
    (outside / "sub").mkdir(parents=True)
    sentinel = outside / "sub" / "keep.txt"
    sentinel.write_text("safe", encoding="utf-8")

    # Symlink/junction at target itself, at an intermediate parent, and at the slot root.
    (slot / "foundations" / "specimen" / "host").mkdir(parents=True)
    linked_target = slot / "foundations" / "specimen" / "host" / "target"
    linked_parent = slot / "linked-parent"
    linked_root = slots_parent / "2"
    if sys.platform == "win32":
        import _winapi

        _winapi.CreateJunction(str(outside), str(linked_target))
        _winapi.CreateJunction(str(outside), str(linked_parent))
        _winapi.CreateJunction(str(outside), str(linked_root))
    else:
        linked_target.symlink_to(outside, target_is_directory=True)
        linked_parent.symlink_to(outside, target_is_directory=True)
        linked_root.symlink_to(outside, target_is_directory=True)

    def run(args, stdin=None, check=True):
        if args[:3] == ["git", "rev-parse", "--path-format=absolute"]:
            return str(repo / ".git") + "\n"
        if args[3:5] == ["check-ignore", "--"]:
            return args[5] + "\n"
        return ""

    git = CliGit(run, str(repo))

    assert (
        git.clean_slot_paths("1", ["foundations/specimen/host/target", "linked-parent/sub"]) == []
    )
    assert git.clean_slot_paths("2", ["sub"]) == []
    assert sentinel.read_text(encoding="utf-8") == "safe"

    for bad in ("../outside", "/abs/path", ".", ".git", ".GIT", ".git.", "a\x00b", "a/**/b"):
        with pytest.raises(WorldError, match="Invalid slot_clean_paths"):
            git.clean_slot_paths("1", [bad])


def test_clean_slot_paths_with_real_git_enforces_gitignore_and_index(tmp_path):
    """End-to-end against real git: ignored directory is cleaned, tracked or non-ignored is not."""
    repo = tmp_path / "afd"
    repo.mkdir()
    run = make_runner(str(repo))
    run(["git", "init", "-b", "main"])
    run(["git", "config", "user.name", "Test"])
    run(["git", "config", "user.email", "test@example.com"])
    (repo / ".gitignore").write_text("target/\n", encoding="utf-8")
    (repo / "tracked-target").mkdir()
    (repo / "tracked-target" / "a.txt").write_text("keep", encoding="utf-8")
    run(["git", "add", ".gitignore", "tracked-target/a.txt"])
    run(["git", "commit", "-m", "init"])
    head = run(["git", "rev-parse", "HEAD"]).strip()

    git = CliGit(run, str(repo))
    slot = Path(git.prepare_slot("1", "", head))
    ignored = slot / "foundations" / "specimen" / "host" / "target"
    (ignored / "release").mkdir(parents=True)
    (ignored / "release" / "bin").write_bytes(b"ok")
    unignored = slot / "unignored"
    unignored.mkdir()

    removed = git.clean_slot_paths(
        "1", ["foundations/specimen/host/target", "tracked-target", "unignored"]
    )
    assert removed == ["foundations/specimen/host/target"]
    assert not ignored.exists()
    assert (slot / "tracked-target" / "a.txt").read_text(encoding="utf-8") == "keep"
    assert unignored.exists()
    assert run(["git", "-C", str(slot), "status", "--porcelain", "--untracked-files=no"]) == ""
    assert wait_for(lambda: not list(slot.parent.glob(".removing-*")))


def test_a_host_record_deleted_on_origin_leaves_every_machine_s_list(tmp_path):
    """Real git: the record one clone deletes through the gateway is gone from the other
    clone's next list."""
    from gateway_test_helper import FakeGatewayHarness

    origin = tmp_path / "origin.git"
    make_runner(str(tmp_path))(["git", "init", "--bare", "-q", str(origin)])
    gw = FakeGatewayHarness(tmp_path / "gw", repo="o/r", origin=origin)
    clones = []
    for name in ("one", "two"):
        make_runner(str(tmp_path))(["git", "clone", "-q", str(origin), str(tmp_path / name)])
        clones.append(
            CliGit(
                make_runner(str(tmp_path / name)),
                str(tmp_path / name),
                gateway=gw.client("session"),
                repository="o/r",
            )
        )
    one, two = clones
    one.publish_host_record(HostRecord(id="old-name"))
    one.publish_host_record(HostRecord(id="host-1a2b3c4d"))
    assert sorted(r.id for r in two.host_records()) == ["host-1a2b3c4d", "old-name"]
    assert len(one.host_records()) == 2  # fetched here too
    one.delete_host_record("old-name")
    local = one.run(["git", "for-each-ref", "--format=%(refname)", "refs/factory/hosts"]).split()
    assert local == ["refs/factory/hosts/host-1a2b3c4d"]  # gone here before any fetch
    assert [r.id for r in one.host_records()] == ["host-1a2b3c4d"]
    assert [r.id for r in two.host_records()] == ["host-1a2b3c4d"]  # pruned on fetch
    one.delete_host_record("old-name")  # Already gone: nothing to do, no error.


def test_gh_assign_issue_calls_gh_issue_edit(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path,
        repo="o/r",
        owner="Falkicon",
        fixture={
            "issues": [
                {
                    "number": 205,
                    "title": "Need decision",
                    "state": "open",
                    "assignees": ["alice"],
                }
            ]
        },
    )
    run = FakeRun({})
    GhGitHub(run, gateway=gw.client("foreman"), repository="o/r").assign_issue(205)
    assert run.calls == []
    assert gw.calls[-1] == (
        "foreman",
        "issue-set",
        {"repo": "o/r", "number": 205, "add_assignees": ["@me"]},
    )
    issue = gw.raw_github.issue("o/r", 205)
    assert issue is not None and issue["assignees"] == ["alice", "Falkicon"]


def test_gh_revert_pr_handles_merge_commits_and_idempotency(tmp_path):
    from gateway_test_helper import FakeGatewayHarness

    gw = FakeGatewayHarness(
        tmp_path,
        repo="o/r",
        fixture={
            "pullRequests": [
                {
                    "number": 512,
                    "state": "merged",
                    "branch": "fix/sort",
                    "head": "a" * 40,
                    "mergedAt": "2030-01-01T10:00:00Z",
                    "author": "factory-bot[bot]",
                }
            ]
        },
    )
    run = FakeRun({})
    github = GhGitHub(run, gateway=gw.client("lane"), repository="o/r")
    first = github.revert_pr(512, "Broke sorting", base="main")
    second = github.revert_pr(512, "Broke sorting", base="main")
    assert first == second and first != 512
    assert run.calls == []
    assert [cmd for _, cmd, _ in gw.calls] == ["pr-revert", "pr-revert"]


def test_the_issue_read_must_name_the_issue_asked_for_and_the_lists_pin_the_repository():
    """A gateway answer without the issue's number, or with another's, is not this issue (#4343);
    the issue and PR lists read the repository the one-issue read reads, whatever GH_REPO says."""
    from botcore_factory.real_gateway import GatewayBridge

    class Answers(GatewayBridge):
        def __init__(self, data):
            super().__init__(None)
            self.data = data

        def call(self, command, arguments=None):
            return self.data

    accepted = {"labels": ["intake:accepted"], "accepted": {"at": "2030-01-02T00:00:00Z"}}
    for asked, data in (
        (309, accepted),
        (309, {**accepted, "number": 310}),
        (309, {**accepted, "number": 309.0}),
        (1, {**accepted, "number": True}),
    ):
        github = GhGitHub(FakeRun(), gateway=Answers(data), repository="o/r")
        with pytest.raises(WorldError, match=f"issue-get for issue {asked}"):
            github.get_issue(asked)
    assert (
        GhGitHub(FakeRun(), gateway=Answers({**accepted, "number": 309}), repository="o/r")
        .get_issue(309)
        .acceptance
    )
    run = FakeRun({"gh pr list": "[]"})
    GhGitHub(run, repository="o/r").open_pull_requests()
    assert run.calls[0][0][3:5] == ["--repo", "o/r"]
