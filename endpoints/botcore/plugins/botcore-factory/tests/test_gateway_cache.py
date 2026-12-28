"""The gateway's read costs (#2385): callers share one repository scan for
``cache.graphqlSeconds``, a write through the gateway re-reads what it changed or drops the scan
(#4844), and each read makes only the GitHub calls its answer needs. The fake GitHub counts
them, so a regression fails here."""

from __future__ import annotations

import json
import threading
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from conftest import REPO_ROOT

from botcore_factory.gateway import GatewayConfig, cache
from botcore_factory.gateway.cache import NUMBERED, WRITES, CachedGitHub
from botcore_factory.gateway.claims import claim_body, release_body
from botcore_factory.gateway.github import FakeGitHub, GitHub, GitHubUnavailable
from botcore_factory.gateway.github_app import GitHubApp
from botcore_factory.gateway.harness import apply_fixture
from botcore_factory.gateway.service import Gateway
from botcore_factory.gateway.state import GatewayState

FIXTURES = REPO_ROOT / "docs/features/active/factory-gateway/scenarios/fixtures"
REPO = "example-org/example-repo"
HOLDER = {"branch": "fix/parser", "machine": "workstation"}


class Counting:
    """A port that records each GitHub call by method name. ``now`` is the fake's clock, which
    the App answers without GitHub, so it is not counted."""

    def __init__(self, inner: object) -> None:
        self.inner = inner
        self.calls: list[str] = []

    def __getattr__(self, name: str):
        found = getattr(self.inner, name)
        if not callable(found) or name.startswith("_") or name == "now":
            return found

        def counted(*args, **kwargs):
            self.calls.append(name)
            return found(*args, **kwargs)

        return counted


class Clock:
    def __init__(self) -> None:
        self.at = 1000.0

    def __call__(self) -> float:
        return self.at


@pytest.fixture
def world(tmp_path: Path):
    data = json.loads((FIXTURES / "gateway.json").read_text(encoding="utf-8"))
    assert apply_fixture(tmp_path / "run", {"fixture": data}).success
    config = GatewayConfig.model_validate_json((tmp_path / "run/config.json").read_text("utf-8"))
    github = Counting(FakeGitHub(tmp_path / "run/github.json", bot=config.bot))
    clock = Clock()
    port = CachedGitHub(github, config.cache.graphql_seconds, clock)
    gateway = Gateway(port, config, GatewayState(tmp_path / "run/state"), "owner")
    return gateway, github, clock


def scans(github: Counting) -> list[str]:
    return [name for name in github.calls if name in {"issues", "pulls"}]


# ── The cache ───────────────────────────────────────────────────────────


def test_claim_list_within_the_window_makes_no_second_scan(world):
    gateway, github, clock = world
    assert gateway.issue_claim(REPO, [103], HOLDER, None).success
    github.calls.clear()
    first = gateway.claim_list(REPO, None)
    clock.at += 14.9
    second = gateway.claim_list(REPO, None)
    assert first.data == second.data and first.data["claims"]
    assert github.calls == ["issues"]  # The second claim-list made no GitHub call at all.
    clock.at += 0.2  # Past cache.graphqlSeconds (15) since the scan, within fullScanSeconds.
    third = gateway.claim_list(REPO, None)
    assert third.data == first.data
    assert github.calls == ["issues", "issues_since"]
    assert scans(github) == ["issues"]  # No second full scan until cache.fullScanSeconds passes.
    clock.at += 300.0  # Past cache.fullScanSeconds (300) since the full scan started.
    gateway.claim_list(REPO, None)
    assert scans(github) == ["issues", "issues"]


def test_a_claim_through_the_gateway_shows_at_once(world):
    gateway, github, _ = world
    before = {row["number"] for row in gateway.claim_list(REPO, None).data["claims"]}
    assert 103 not in before
    claimed = gateway.issue_claim(REPO, [103], HOLDER, None)
    assert claimed.success, claimed.error
    after = {row["number"] for row in gateway.claim_list(REPO, None).data["claims"]}
    assert after == before | {103}
    # The claim's writes re-read issue 103 alone, not the whole repository (#4844).
    assert scans(github) == ["issues"]
    assert github.calls[-1] == "issue"


def test_a_burst_of_claims_makes_no_new_scan(world):
    gateway, github, _ = world
    gateway.claim_list(REPO, None)
    for number in (103, 104):
        released = HOLDER | {"branch": f"fix/{number}"}
        assert gateway.issue_claim(REPO, [number], released, None).success
    github.calls.clear()
    rows = {row["number"]: row for row in gateway.claim_list(REPO, None).data["claims"]}
    assert {103, 104} <= set(rows) and rows[103]["labelMatches"]
    assert sorted(github.calls) == ["issue", "issue"]
    github.calls.clear()
    gateway.claim_list(REPO, None)
    assert github.calls == []  # The re-read rows are kept in the shared scan.


class Numbered:
    """A port whose scans count up, so a test can tell a re-read row from a new scan."""

    def __init__(self) -> None:
        self.scans = 0
        self.reads: list[tuple[str, int]] = []
        self.labels: dict[int, list[str]] = {}

    def issues(self, repo):
        self.scans += 1
        return [{"number": 1, "scan": self.scans}, {"number": 2, "scan": self.scans}]

    def pulls(self, repo):
        self.scans += 1
        return [{"number": 7, "scan": self.scans}]

    def issue(self, repo, number):
        self.reads.append(("issue", number))
        if number == 7:
            return None  # A pull request is not an issue.
        return {"number": number, "labels": self.labels.get(number, []), "closedBy": []}

    def pull(self, repo, number):
        self.reads.append(("pull", number))
        return {"number": 7, "labels": self.labels.get(7, [])} if number == 7 else None

    def add_labels(self, repo, number, labels):
        self.labels[number] = labels

    def add_comment(self, repo, number, body):
        raise RuntimeError("GitHub refused it")

    def create_issue(self, repo, title, body, labels, type=None):
        return 3

    def update_ref(self, repo, ref, head, expected=None):
        return None

    def no_row_here(self, repo, *args):
        return None

    create_check_run = write_ref_files = delete_ref = no_row_here


def test_a_numbered_write_re_reads_its_number_alone_even_when_it_fails():
    inner = Numbered()
    port = CachedGitHub(inner, 15, Clock())
    port.cached_issues(REPO)
    port.cached_issues("other/repo")
    with pytest.raises(RuntimeError):
        port.add_comment(REPO, 2, "body")
    assert port.cached_issues(REPO) == [
        {"number": 1, "scan": 1},
        {"number": 2, "labels": []},  # The one-issue read's own keys are left out.
    ]
    assert inner.reads == [("issue", 2)] and inner.scans == 2
    port.cached_issues(REPO)
    assert port.cached_issues("other/repo") == [{"number": 1, "scan": 2}, {"number": 2, "scan": 2}]
    assert inner.reads == [("issue", 2)] and inner.scans == 2


def test_a_label_write_re_reads_the_issue_and_the_pull_request_scans():
    inner = Numbered()
    port = CachedGitHub(inner, 15, Clock())
    port.cached_issues(REPO)
    port.cached_pulls(REPO)
    port.add_labels(REPO, 7, ["ready"])
    assert port.cached_pulls(REPO) == [{"number": 7, "labels": ["ready"]}]
    assert port.cached_issues(REPO) == [{"number": 1, "scan": 1}, {"number": 2, "scan": 1}]
    assert inner.reads == [("pull", 7), ("issue", 7)] and inner.scans == 2


def test_a_created_issue_joins_the_scan_and_other_writes_drop_it():
    inner = Numbered()
    port = CachedGitHub(inner, 15, Clock())
    port.cached_issues(REPO)
    assert port.create_issue(REPO, "t", "b", []) == 3
    assert [row["number"] for row in port.cached_issues(REPO)] == [1, 2, 3]
    assert inner.scans == 1
    port.update_ref(REPO, "refs/heads/x", "abc")  # Names no issue: the scans are dropped.
    assert port.cached_issues(REPO) == [{"number": 1, "scan": 2}, {"number": 2, "scan": 2}]


#: Calls of each write in ``KEEPS_ISSUES`` (#6341).
KEEPING_CALLS = [
    ("create_check_run", ("abc", {"name": "check", "conclusion": "success"})),
    ("write_ref_files", ("refs/factory/handoff/status", {"status.json": "{}"}, "status")),
    ("delete_ref", ("refs/factory/inbox/1", "abc")),
]


def test_claim_list_after_a_check_result_makes_no_new_scan(world):
    gateway, github, _ = world
    assert gateway.issue_claim(REPO, [103], HOLDER, None).success
    before = gateway.claim_list(REPO, None).data
    head = github.inner.pulls(REPO)[0]["head"]
    github.calls.clear()
    assert gateway.verification_record(REPO, head, "passed", "ok").success
    assert "create_check_run" in github.calls
    assert gateway.claim_list(REPO, None).data == before
    assert scans(github) == [] and "issues_since" not in github.calls


@pytest.mark.parametrize(("name", "args"), KEEPING_CALLS)
def test_a_write_that_changes_no_issue_drops_only_the_pull_scan(name, args):
    inner = Numbered()
    port = CachedGitHub(inner, 15, Clock())
    issues = port.cached_issues(REPO)
    port.cached_pulls(REPO)
    getattr(port, name)(REPO, *args)
    assert port.cached_issues(REPO) == issues
    # A required check moves a pull request's ``mergeable``, so its row is read again.
    assert port.cached_pulls(REPO) == [{"number": 7, "scan": 3}]
    assert inner.scans == 3 and inner.reads == []


@pytest.mark.parametrize(("name", "args"), KEEPING_CALLS)
def test_a_label_change_around_a_write_that_keeps_the_issues_still_shows(name, args):
    inner = Numbered()
    port = CachedGitHub(inner, 15, Clock())
    port.cached_issues(REPO)
    port.add_labels(REPO, 1, ["before"])
    getattr(port, name)(REPO, *args)
    assert port.cached_issues(REPO)[0] == {"number": 1, "labels": ["before"]}
    getattr(port, name)(REPO, *args)
    port.add_labels(REPO, 1, ["after"])
    assert port.cached_issues(REPO) == [
        {"number": 1, "labels": ["after"]},
        {"number": 2, "scan": 1},
    ]


def test_a_write_during_a_scan_is_re_read_after_it():
    inner = Numbered()
    port = CachedGitHub(inner, 15, Clock())
    port.cached_issues(REPO)
    scan = inner.issues

    def issues(repo):
        port.add_labels(REPO, 1, ["claimed"])  # Lands while GitHub answers the scan.
        return scan(repo)

    inner.issues = issues  # type: ignore[method-assign]
    assert port.issues(REPO)[0] == {"number": 1, "scan": 2}  # The plain scan predates it.
    inner.issues = scan  # type: ignore[method-assign]
    assert port.cached_issues(REPO)[0] == {"number": 1, "labels": ["claimed"]}
    assert inner.scans == 2


def test_the_write_list_names_every_write_the_ports_have():
    reads = {
        "issue", "issues", "issues_since", "pull", "pull_rest", "pulls", "branch_pulls",
        "repo_labels", "comments", "ref", "has_commit", "on_main", "check_runs",
        "commit_statuses", "variable", "issue_events", "comment_feed", "pull_artifacts",
        "actions_status", "rate_limit", "ages", "now", "issue_types", "workflow_runs", "file",
    }  # fmt: skip
    # Not GitHub writes: the App's credentials and its local mirror, and the fake's file read.
    local = {"token", "token_age", "key_age", "read_only_token_age", "fetch_main", "refresh"}
    for port in (GitHub, GitHubApp, FakeGitHub):
        # dir(), not vars(): the App inherits some of its methods, and a write there counts too.
        methods = {name for name in dir(port) if not name.startswith("_")}
        assert methods - reads - local == WRITES, port.__name__
    assert set(NUMBERED) <= WRITES  # A misspelt name there would only ever drop the scan.
    # Exact on purpose: a write added here must be shown to change no issue (#6341).
    assert cache.KEEPS_ISSUES == {name for name, _ in KEEPING_CALLS} <= WRITES - set(NUMBERED)


def test_a_failed_write_that_names_no_number_still_drops_the_scan():
    class Port:
        reads = 0

        def issues(self, repo):
            Port.reads += 1
            return [{"number": Port.reads}]

        def update_ref(self, repo, ref, head, expected=None):
            raise RuntimeError("GitHub refused it")

    port = CachedGitHub(Port(), 15, Clock())
    port.cached_issues(REPO)
    with pytest.raises(RuntimeError):
        port.update_ref(REPO, "refs/heads/x", "abc")
    assert port.cached_issues(REPO) == [{"number": 2}]


def test_a_scan_that_a_write_overtook_is_not_kept():
    class Port:
        def __init__(self) -> None:
            self.reads = 0
            self.during: object = None

        def issues(self, repo):
            self.reads += 1
            if self.reads == 1 and self.during:
                self.during()  # A write lands while GitHub answers the first scan.
            return [{"number": self.reads}]

    inner = Port()
    port = CachedGitHub(inner, 15, Clock())
    inner.during = lambda: port.forget(REPO)
    assert port.cached_issues(REPO) == [{"number": 1}]
    assert port.cached_issues(REPO) == [{"number": 2}]  # The overtaken scan was not kept.
    assert port.cached_issues(REPO) == [{"number": 2}]


def test_callers_that_arrive_during_a_scan_wait_for_it():
    started, release = threading.Event(), threading.Event()

    class Port:
        reads = 0

        def pulls(self, repo):
            Port.reads += 1
            started.set()
            release.wait(5)
            return [{"number": 1}]

    port = CachedGitHub(Port(), 15)
    results: list = []
    arrived = threading.Event()

    def second() -> None:
        arrived.set()
        results.append(port.cached_pulls(REPO))

    threads = [threading.Thread(target=lambda: results.append(port.cached_pulls(REPO)))]
    threads[0].start()
    assert started.wait(5)
    threads += [threading.Thread(target=second)]
    threads[1].start()
    assert arrived.wait(5)
    time.sleep(0.05)  # Let the second caller reach the cache while the first scan still runs.
    release.set()
    for thread in threads:
        thread.join(5)
    assert Port.reads == 1 and results == [[{"number": 1}], [{"number": 1}]]


def test_a_refresh_between_the_hit_and_its_patch_still_answers_the_scan():
    """A gateway-wait refresh that drops the scan after a caller took it must not leave that
    caller with nothing: claim-list would report no claims at all."""

    class Racing(CachedGitHub):
        armed = False

        def _patched(self, *args):
            if self.armed:
                self.armed = False
                self.refresh(REPO)  # Lands after the hit, before its marks are read again.
            return super()._patched(*args)

    inner = Numbered()
    port = Racing(inner, 15, Clock())
    port.cached_issues(REPO)
    port.add_labels(REPO, 1, ["claimed"])
    port.armed = True
    rows = port.cached_issues(REPO)
    assert [row["number"] for row in rows] == [1, 2] and rows[0]["labels"] == ["claimed"]


def test_a_plain_scan_stored_between_the_hit_and_its_patch_leaves_the_write_shown():
    """A plain scan that started before a write but is stored after a caller took the scan
    clears the write's mark; the caller still re-reads what it took the mark for."""

    class Racing(CachedGitHub):
        armed = False

        def _patched(self, *args):
            if self.armed:
                self.armed = False
                self.issues(REPO)  # Stored now; Numbered's scan has no labels.
            return super()._patched(*args)

    inner = Numbered()
    port = Racing(inner, 15, Clock())
    port.cached_issues(REPO)
    port.add_labels(REPO, 1, ["claimed"])
    port.armed = True
    assert port.cached_issues(REPO)[0]["labels"] == ["claimed"]


def test_of_two_scans_that_start_together_the_older_is_not_kept():
    """With the clock unchanged, a scan that began before a write and ends after a newer plain
    scan, which holds the write, must not replace it and hide the write."""

    class Port(Numbered):
        def issues(self, repo):
            self.scans += 1
            return [{"number": n, "labels": list(self.labels.get(n, []))} for n in (1, 2)]

    inner = Port()
    clock = Clock()
    port = CachedGitHub(inner, 15, clock)
    port.cached_issues(REPO)
    clock.at += 15  # Expired: the next cached read scans GitHub, at the same clock reading.
    scan = inner.issues

    def issues(repo):
        inner.issues = scan  # type: ignore[method-assign]
        old = scan(repo)  # GitHub answers this scan before the write ...
        port.add_labels(REPO, 1, ["claimed"])
        port.issues(REPO)  # ... and a plain scan that holds the write is stored first.
        return old

    inner.issues = issues  # type: ignore[method-assign]
    port.cached_issues(REPO)
    assert port.cached_issues(REPO)[0]["labels"] == ["claimed"]


def test_a_plain_scan_older_than_a_re_read_does_not_restore_the_old_row():
    inner = Numbered()
    port = CachedGitHub(inner, 15, Clock())
    port.cached_issues(REPO)
    scan = inner.issues

    def issues(repo):
        old = scan(repo)  # GitHub answers before the write lands ...
        port.add_labels(REPO, 1, ["claimed"])
        assert port.cached_issues(REPO)[0]["labels"] == ["claimed"]  # ... which shows at once,
        return old  # ... and then the plain scan returns its older read.

    inner.issues = issues  # type: ignore[method-assign]
    port.issues(REPO)
    inner.issues = scan  # type: ignore[method-assign]
    assert port.cached_issues(REPO)[0]["labels"] == ["claimed"]
    reads = len(inner.reads)
    port.cached_issues(REPO)
    assert len(inner.reads) == reads  # Once read again into the stored scan, it is kept.


def test_a_dequeue_drops_the_pull_scan_since_it_moves_the_rest_of_the_queue():
    class Port(Numbered):
        def dequeue_pull(self, repo, number):
            return None

    inner = Port()
    port = CachedGitHub(inner, 15, Clock())
    port.cached_pulls(REPO)
    port.dequeue_pull(REPO, 7)
    assert port.cached_pulls(REPO) == [{"number": 7, "scan": 2}] and inner.reads == []


def test_callers_queued_behind_a_slow_scan_take_it_and_do_not_scan_in_turn():
    """#4844: a scan of a few hundred issues can outlast cache.graphqlSeconds. Each caller
    queued behind it once scanned again in turn, so the last waited for every scan."""
    started, release = threading.Event(), threading.Event()
    clock = Clock()

    class Port:
        reads = 0

        def issues(self, repo):
            Port.reads += 1
            started.set()
            release.wait(5)
            clock.at += 18.5  # Longer than the window: stale as soon as it returns.
            return [{"number": Port.reads}]

    port = CachedGitHub(Port(), 15, clock)
    results: list = []
    arrivals = threading.Semaphore(0)

    def call():
        arrivals.release()
        results.append(port.cached_issues(REPO))

    first = threading.Thread(target=call)
    first.start()
    assert started.wait(5)
    queued = [threading.Thread(target=call) for _ in range(3)]
    for thread in queued:
        thread.start()
    for _ in range(4):
        assert arrivals.acquire(timeout=5)
    # Let the queued callers reach the cache while the scan runs: one that came late would find
    # the slow scan stale and scan again, so a loaded host gets more time than the others need.
    time.sleep(0.5)
    release.set()
    for thread in [first, *queued]:
        thread.join(5)
    assert Port.reads == 1 and results == [[{"number": 1}]] * 4
    port.cached_issues(REPO)  # A caller that arrives later finds it expired and scans.
    assert Port.reads == 2


def test_a_plain_scan_reads_github_and_refreshes_the_cache():
    class Port:
        reads = 0

        def issues(self, repo):
            Port.reads += 1
            return [{"number": Port.reads}]

    port = CachedGitHub(Port(), 15, Clock())
    assert port.cached_issues(REPO) == [{"number": 1}]
    assert port.issues(REPO) == [{"number": 2}]  # Writes de-duplicate on a fresh read.
    assert port.cached_issues(REPO) == [{"number": 2}]


def test_callers_get_copies_and_zero_seconds_turns_the_cache_off():
    class Port:
        reads = 0

        def issues(self, repo):
            Port.reads += 1
            return [{"number": 1, "labels": []}]

    port = CachedGitHub(Port(), 15, Clock())
    port.cached_issues(REPO)[0]["labels"].append("changed")
    assert port.cached_issues(REPO) == [{"number": 1, "labels": []}]
    off = CachedGitHub(Port(), 0, Clock())
    off.cached_issues(REPO)
    off.cached_issues(REPO)
    assert Port.reads == 3


def test_a_waited_poll_reads_its_own_repository_again():
    class Port:
        reads: list = []
        refreshed = 0

        def pulls(self, repo):
            Port.reads.append(repo)
            return []

        def refresh(self):
            Port.refreshed += 1

    port = CachedGitHub(Port(), 15, Clock())
    port.cached_pulls(REPO)
    port.cached_pulls("other/repo")
    port.refresh(REPO)
    port.cached_pulls(REPO)
    port.cached_pulls("other/repo")
    assert Port.reads == [REPO, "other/repo", REPO] and Port.refreshed == 1


def test_waiters_that_refreshed_before_a_scan_share_it():
    class Port:
        reads = 0

        def pulls(self, repo):
            Port.reads += 1
            return [{"number": Port.reads}]

    port = CachedGitHub(Port(), 15, Clock())
    port.cached_pulls(REPO)
    port.refresh(REPO)
    port.refresh(REPO)  # Two waiters wake together.
    assert port.cached_pulls(REPO) == [{"number": 2}]
    assert port.cached_pulls(REPO) == [{"number": 2}]
    assert Port.reads == 2


def test_a_value_stored_after_a_failed_scan_serves_the_callers_behind_it():
    started, release, arrived = threading.Event(), threading.Event(), threading.Event()

    class Port:
        reads = 0

        def issues(self, repo):
            Port.reads += 1
            if Port.reads == 1:
                started.set()
                release.wait(5)
                raise RuntimeError("GitHub timed out")
            return [{"number": Port.reads}]

    port = CachedGitHub(Port(), 15)
    results: list = []

    def first() -> None:
        try:
            port.cached_issues(REPO)
        except RuntimeError as exc:
            results.append(str(exc))

    def queued() -> None:
        arrived.set()
        results.append(port.cached_issues(REPO))

    threads = [threading.Thread(target=first)]
    threads[0].start()
    assert started.wait(5)
    threads.append(threading.Thread(target=queued))
    threads[1].start()
    assert arrived.wait(5)
    time.sleep(0.05)
    assert port.issues(REPO) == [{"number": 2}]  # A write's fresh read stores a value.
    release.set()
    for thread in threads:
        thread.join(5)
    assert results == ["GitHub timed out", [{"number": 2}]] and Port.reads == 2


def test_callers_queued_behind_a_failed_scan_share_its_failure():
    started, release = threading.Event(), threading.Event()

    class Port:
        reads = 0

        def issues(self, repo):
            Port.reads += 1
            started.set()
            release.wait(5)
            raise RuntimeError("GitHub timed out")

    port = CachedGitHub(Port(), 15)
    failures: list = []
    arrivals = threading.Semaphore(0)

    def call():
        arrivals.release()
        try:
            port.cached_issues(REPO)
        except RuntimeError as exc:
            failures.append(str(exc))

    first = threading.Thread(target=call)
    first.start()
    assert started.wait(5)
    queued = [threading.Thread(target=call) for _ in range(3)]
    for thread in queued:
        thread.start()
    for _ in range(4):
        assert arrivals.acquire(timeout=5)
    time.sleep(0.05)  # Let the queued callers reach the cache while the first scan runs.
    release.set()
    for thread in [first, *queued]:
        thread.join(5)
    assert Port.reads == 1 and failures == ["GitHub timed out"] * 4
    with pytest.raises(RuntimeError):
        port.cached_issues(REPO)  # A caller that arrives later tries GitHub again.
    assert Port.reads == 2


def test_an_entry_is_as_old_as_the_scan_s_start():
    clock = Clock()

    class Port:
        reads = 0

        def issues(self, repo):
            Port.reads += 1
            clock.at += 10  # A slow scan: its data is from when it started.
            return []

    port = CachedGitHub(Port(), 15, clock)
    port.cached_issues(REPO)
    clock.at += 5.1  # 15.1 s after the scan started, 5.1 s after it ended.
    port.cached_issues(REPO)
    assert Port.reads == 2


def test_one_cache_is_shared_by_every_route(world, tmp_path):
    gateway, github, _ = world
    other = Gateway(gateway.github, gateway.config, gateway.state, "foreman")
    assert other.github is gateway.github
    gateway.claim_list(REPO, None)
    other.claim_list(REPO, None)
    assert scans(github) == ["issues"]


def test_the_server_gives_every_route_one_cache(world, tmp_path, monkeypatch):
    from botcore_factory.gateway import server

    gateway, github, _ = world
    seen = []
    real = server.build_gateway_host

    def build(route, context, **kwargs):
        seen.append(kwargs["github"])
        return real(route, context, **kwargs)

    monkeypatch.setattr(server, "build_gateway_host", build)
    server.build_gateway_app(tmp_path / "data", gateway.config, github)
    from botcore_factory.gateway.commands import ROUTES

    assert len(seen) == len(ROUTES) and all(port is seen[0] for port in seen)
    assert isinstance(seen[0], CachedGitHub) and seen[0].inner is github


def test_the_setting_is_cache_graphql_seconds():
    config = GatewayConfig.model_validate(
        {"bot": "b[bot]", "owner": "o", "ownerEmails": ["o@example.com"], "repositories": [REPO]}
    )
    assert config.cache.graphql_seconds == 15
    assert config.cache.full_scan_seconds == 300
    fields = config.model_dump(by_alias=True)
    off = config.model_validate({**fields, "cache": {"graphqlSeconds": 0, "fullScanSeconds": 0}})
    assert off.cache.graphql_seconds == 0
    assert off.cache.full_scan_seconds == 0
    with pytest.raises(ValueError):
        config.model_validate({**fields, "cache": {"graphqlSeconds": -1}})
    with pytest.raises(ValueError):
        config.model_validate({**fields, "cache": {"fullScanSeconds": -1}})


# ── Incremental issue refresh (#6096) ───────────────────────────────────


def _set_fake_now(github: Counting, stamp: str) -> None:
    github.inner._data["now"] = stamp


def test_outside_claim_release_new_close_and_reopen_show_on_partial_read(world):
    """#6096: outside claim, release, new issue, close and reopen all show up via
    ``issues_since`` without repeating a full repository scan."""
    gateway, github, clock = world
    raw = github.inner
    lease = datetime(2030, 2, 4, 10, 0, 0, tzinfo=UTC)
    assert gateway.claim_list(REPO, None).data["claims"] == []
    assert github.calls == ["issues"]

    # 1. Outside claim on open issue #101.
    clock.at += 20
    _set_fake_now(github, "2030-02-03T10:00:20Z")
    raw.add_comment(REPO, 101, claim_body(HOLDER, lease, status="status:planned"))
    raw.add_labels(REPO, 101, ["status:in-progress"])
    claims = {row["number"]: row for row in gateway.claim_list(REPO, None).data["claims"]}
    assert set(claims) == {101} and claims[101]["labelMatches"] is True

    # 2. Outside release on #101.
    clock.at += 20
    _set_fake_now(github, "2030-02-03T10:00:40Z")
    raw.add_comment(REPO, 101, release_body(HOLDER, "done", status="status:planned"))
    raw.remove_label(REPO, 101, "status:in-progress")
    assert gateway.claim_list(REPO, None).data["claims"] == []

    # 3. Outside new issue created and claimed.
    clock.at += 20
    _set_fake_now(github, "2030-02-03T10:01:00Z")
    created = raw.create_issue(REPO, "New outside issue", "body", ["status:in-progress"])
    raw.add_comment(
        REPO,
        created,
        claim_body({"branch": "fix/new", "machine": "other"}, lease, status="status:planned"),
    )
    claims = {row["number"] for row in gateway.claim_list(REPO, None).data["claims"]}
    assert claims == {created}

    # 4. Outside close of that claimed issue removes it from claim-list.
    clock.at += 20
    _set_fake_now(github, "2030-02-03T10:01:20Z")
    raw.set_issue_state(REPO, created, "closed", "completed")
    assert gateway.claim_list(REPO, None).data["claims"] == []

    # 5. Outside reopen of closed issue #99 with a fresh claim shows up.
    clock.at += 20
    _set_fake_now(github, "2030-02-03T10:01:40Z")
    raw.set_issue_state(REPO, 99, "open", None)
    raw.add_comment(
        REPO,
        99,
        claim_body({"branch": "fix/reopened", "machine": "other"}, lease, status="status:planned"),
    )
    raw.add_labels(REPO, 99, ["status:in-progress"])
    claims = {row["number"] for row in gateway.claim_list(REPO, None).data["claims"]}
    assert claims == {99}

    # Only the initial cold read scanned the whole repository; every refresh was partial.
    assert scans(github) == ["issues"]
    assert github.calls.count("issues_since") == 5


def test_outside_deleted_comment_shows_after_full_scan_interval(world):
    """#6096: deleting a comment outside the gateway does not bump updatedAt on GitHub; it
    shows up once the periodic full scan runs."""
    gateway, github, clock = world
    raw = github.inner
    assert gateway.issue_claim(REPO, [103], HOLDER, None).success
    # Warm the cache past the 30 s overlap window after the claim's updatedAt (10:00:00Z).
    clock.at += 60
    _set_fake_now(github, "2030-02-03T10:01:00Z")
    github.calls.clear()
    assert [row["number"] for row in gateway.claim_list(REPO, None).data["claims"]] == [103]
    issue_103 = next(i for i in raw._data["issues"] if i["number"] == 103)
    claim_comment_id = issue_103["comments"][-1]["id"]

    # Delete the claim comment directly on GitHub (outside the gateway: updatedAt unchanged).
    clock.at += 20
    _set_fake_now(github, "2030-02-03T10:01:20Z")
    raw.delete_comment(REPO, claim_comment_id)
    # Within fullScanSeconds, the partial scan (since 10:00:30Z) does not see the deletion yet.
    assert [row["number"] for row in gateway.claim_list(REPO, None).data["claims"]] == [103]
    assert github.calls == ["issues", "issues_since"]

    # A partial scan just before fullScanSeconds (at +295 s) must not keep the stale partial
    # copy alive past fullScanSeconds (at +305 s, still within graphqlSeconds of +295 s).
    clock.at += 275  # 295 s since the initial full scan.
    _set_fake_now(github, "2030-02-03T10:05:55Z")
    assert [row["number"] for row in gateway.claim_list(REPO, None).data["claims"]] == [103]
    assert scans(github) == ["issues"]

    clock.at += 10  # 305 s total since the full scan, only 10 s after the +295 s partial scan.
    _set_fake_now(github, "2030-02-03T10:06:05Z")
    assert gateway.claim_list(REPO, None).data["claims"] == []
    assert scans(github) == ["issues", "issues"]


def test_outside_pr_merge_closing_issue_shows_on_partial_read(world):
    """#6096: an outside merge_pull that closes a claimed issue advances updatedAt on
    FakeGitHub just like GitHub, so the next partial claim-list drops the closed issue."""
    gateway, github, clock = world
    raw = github.inner
    assert gateway.issue_claim(REPO, [102], HOLDER, None).success
    clock.at += 60
    _set_fake_now(github, "2030-02-03T10:01:00Z")
    github.calls.clear()
    assert [row["number"] for row in gateway.claim_list(REPO, None).data["claims"]] == [102]

    # PR 47 in the fixture closes issue 102; merge it outside the gateway.
    pull_47 = raw.pull(REPO, 47)
    assert pull_47 is not None and 102 in pull_47.get("closes", [])
    clock.at += 20
    _set_fake_now(github, "2030-02-03T10:01:20Z")
    raw.merge_pull(REPO, 47, pull_47["head"], "merge")
    assert gateway.claim_list(REPO, None).data["claims"] == []
    assert github.calls == ["issues", "issues_since"]


@pytest.mark.parametrize("write_kind", ["numbered", "dropping"])
def test_gateway_write_during_partial_read_shows_on_next_read(write_kind):
    """#6096: a gateway write (numbered or scan-dropping) that lands while a partial read is
    in flight is never hidden by the partial read completing afterwards."""
    clock = Clock()
    wall = [datetime(2030, 2, 3, 10, 0, 0, tzinfo=UTC)]

    class Port:
        def __init__(self) -> None:
            self.labels: dict[int, list[str]] = {1: []}
            self.on_partial = None

        def issues(self, repo):
            return [{"number": 1, "state": "open", "labels": list(self.labels[1])}]

        def issues_since(self, repo, since):
            if self.on_partial is not None:
                callback = self.on_partial
                self.on_partial = None
                callback()
            # Pre-write snapshot returned by the in-flight partial read.
            return [{"number": 1, "state": "open", "labels": []}]

        def issue(self, repo, number):
            return {"number": number, "state": "open", "labels": list(self.labels[number])}

        def add_labels(self, repo, number, labels):
            self.labels[number] = list(labels)

        def update_comment(self, repo, comment_id, body):
            self.labels[1] = ["updated"]
            return {"id": comment_id, "body": body}

    inner = Port()
    port = CachedGitHub(inner, 15, clock, wall_clock=lambda: wall[0])
    assert port.cached_issues(REPO)[0]["labels"] == []
    if write_kind == "numbered":
        inner.on_partial = lambda: port.add_labels(REPO, 1, ["claimed"])
        expected = ["claimed"]
    else:
        inner.on_partial = lambda: port.update_comment(REPO, 9001, "edited")
        expected = ["updated"]

    clock.at += 20
    wall[0] += timedelta(seconds=20)
    port.cached_issues(REPO)
    assert port.cached_issues(REPO)[0]["labels"] == expected


def test_partial_read_overlaps_window_for_small_clock_skew():
    """#6096: the since timestamp overlaps the previous scan's start by overlap_seconds so a
    small clock difference cannot miss an update."""
    seen_since: list[str] = []
    wall = [datetime(2030, 2, 3, 10, 0, 0, tzinfo=UTC)]

    class Port:
        def issues(self, repo):
            return [{"number": 1, "state": "open", "comments": []}]

        def issues_since(self, repo, since):
            seen_since.append(since)
            if since <= "2030-02-03T09:59:45Z":
                return [{"number": 2, "state": "open", "comments": []}]
            return []

    clock = Clock()
    port = CachedGitHub(Port(), 15, clock, overlap_seconds=30, wall_clock=lambda: wall[0])
    assert [r["number"] for r in port.cached_issues(REPO)] == [1]
    clock.at += 20
    wall[0] = datetime(2030, 2, 3, 10, 0, 20, tzinfo=UTC)
    assert [r["number"] for r in port.cached_issues(REPO)] == [1, 2]
    clock.at += 20
    wall[0] = datetime(2030, 2, 3, 10, 0, 40, tzinfo=UTC)
    assert [r["number"] for r in port.cached_issues(REPO)] == [1, 2]
    assert seen_since == ["2030-02-03T09:59:30Z", "2030-02-03T09:59:50Z"]


def test_failed_or_incomplete_partial_read_falls_back_to_full_scan():
    """#6096: a failed or incomplete partial read falls back to a full scan and never serves
    an expired copy as fresh."""
    clock = Clock()
    wall = [datetime(2030, 2, 3, 10, 0, 0, tzinfo=UTC)]

    class Port:
        def __init__(self) -> None:
            self.full = 0
            self.partial = 0
            self.mode = "raise"

        def issues(self, repo):
            self.full += 1
            if self.mode == "both-fail":
                raise GitHubUnavailable("GitHub down")
            return [{"number": 1, "state": "open", "scan": self.full}]

        def issues_since(self, repo, since):
            self.partial += 1
            if self.mode in {"raise", "both-fail"}:
                raise GitHubUnavailable("partial failed")
            if self.mode == "malformed":
                return [None]  # type: ignore[list-item]
            return []

    inner = Port()
    port = CachedGitHub(inner, 15, clock, wall_clock=lambda: wall[0])
    assert port.cached_issues(REPO) == [{"number": 1, "state": "open", "scan": 1}]

    # Raising partial read falls back to full scan.
    clock.at += 20
    wall[0] += timedelta(seconds=20)
    assert port.cached_issues(REPO) == [{"number": 1, "state": "open", "scan": 2}]
    assert inner.partial == 1 and inner.full == 2

    # Incomplete/malformed partial read falls back to full scan.
    inner.mode = "malformed"
    clock.at += 20
    wall[0] += timedelta(seconds=20)
    assert port.cached_issues(REPO) == [{"number": 1, "state": "open", "scan": 3}]
    assert inner.partial == 2 and inner.full == 3

    # When both partial and fallback full scan fail, the failure propagates (no stale list).
    inner.mode = "both-fail"
    clock.at += 20
    wall[0] += timedelta(seconds=20)
    with pytest.raises(GitHubUnavailable, match="GitHub down"):
        port.cached_issues(REPO)
    assert inner.partial == 3 and inner.full == 4


def test_callers_arriving_during_partial_read_share_one_read():
    """#6096: concurrent callers arriving while a partial read runs share that one partial
    read and never trigger extra partial or full scans."""
    started, release = threading.Event(), threading.Event()
    clock = Clock()
    wall = [datetime(2030, 2, 3, 10, 0, 0, tzinfo=UTC)]

    class Port:
        full = 0
        partial = 0

        def issues(self, repo):
            Port.full += 1
            return [{"number": 1, "state": "open", "rev": 1}]

        def issues_since(self, repo, since):
            Port.partial += 1
            started.set()
            release.wait(5)
            clock.at += 18.0  # Outlasts graphql_seconds, like a slow refresh.
            return [{"number": 1, "state": "open", "rev": 2}]

    port = CachedGitHub(Port(), 15, clock, wall_clock=lambda: wall[0])
    assert port.cached_issues(REPO) == [{"number": 1, "state": "open", "rev": 1}]
    clock.at += 20
    wall[0] += timedelta(seconds=20)

    results: list = []
    arrivals = threading.Semaphore(0)

    def call() -> None:
        arrivals.release()
        results.append(port.cached_issues(REPO))

    first = threading.Thread(target=call)
    first.start()
    assert started.wait(5)
    queued = [threading.Thread(target=call) for _ in range(3)]
    for thread in queued:
        thread.start()
    for _ in range(4):
        assert arrivals.acquire(timeout=5)
    time.sleep(0.2)
    release.set()
    for thread in [first, *queued]:
        thread.join(5)
    assert Port.full == 1 and Port.partial == 1
    assert results == [[{"number": 1, "state": "open", "rev": 2}]] * 4


def test_drop_write_zero_full_interval_and_plain_issues_keep_full_scans():
    """#6096: writes that drop the scan, full_seconds=0, and plain issues() all do full scans."""
    clock = Clock()
    wall = [datetime(2030, 2, 3, 10, 0, 0, tzinfo=UTC)]

    class Port:
        def __init__(self) -> None:
            self.full = 0
            self.partial = 0

        def issues(self, repo):
            self.full += 1
            return [{"number": 1, "state": "open", "scan": self.full}]

        def issues_since(self, repo, since):
            self.partial += 1
            return []

        def update_ref(self, repo, ref, head, expected=None):
            return None

    inner = Port()
    port = CachedGitHub(inner, 15, clock, full_seconds=300, wall_clock=lambda: wall[0])
    port.cached_issues(REPO)
    port.update_ref(REPO, "refs/heads/x", "abc")  # Drops the scan.
    assert port.cached_issues(REPO) == [{"number": 1, "state": "open", "scan": 2}]
    assert inner.full == 2 and inner.partial == 0

    # Plain issues() always does a full scan and resets the full-scan timer.
    clock.at += 250
    wall[0] += timedelta(seconds=250)
    assert port.issues(REPO) == [{"number": 1, "state": "open", "scan": 3}]
    clock.at += 100  # 350 s since scan 2, but only 100 s since plain scan 3.
    wall[0] += timedelta(seconds=100)
    assert port.cached_issues(REPO) == [{"number": 1, "state": "open", "scan": 3}]
    assert inner.full == 3 and inner.partial == 1

    # full_seconds=0 disables partial scans completely.
    inner_off = Port()
    off = CachedGitHub(inner_off, 15, clock, full_seconds=0, wall_clock=lambda: wall[0])
    off.cached_issues(REPO)
    clock.at += 20
    off.cached_issues(REPO)
    assert inner_off.full == 2 and inner_off.partial == 0


def test_unapplied_mark_omitted_by_partial_read_is_still_re_read():
    """#6096: a gateway write marked before an expired partial read is still re-read via
    ``issue()`` if ``issues_since`` did not include it, and not re-read twice if it did."""
    clock = Clock()
    wall = [datetime(2030, 2, 3, 10, 0, 0, tzinfo=UTC)]

    class Port:
        def __init__(self) -> None:
            self.reads: list[int] = []
            self.partial_rows: list[dict] = []

        def issues(self, repo):
            return [
                {"number": 1, "state": "open", "labels": []},
                {"number": 2, "state": "open", "labels": []},
            ]

        def issues_since(self, repo, since):
            return list(self.partial_rows)

        def issue(self, repo, number):
            self.reads.append(number)
            return {"number": number, "state": "open", "labels": ["claimed"], "closedBy": []}

        def add_labels(self, repo, number, labels):
            return None

    inner = Port()
    port = CachedGitHub(inner, 15, clock, wall_clock=lambda: wall[0])
    port.cached_issues(REPO)
    port.add_labels(REPO, 1, ["claimed"])
    port.add_labels(REPO, 2, ["claimed"])
    # Partial read returns #2 (updated) but omits #1 (e.g., failed write or skew).
    inner.partial_rows = [{"number": 2, "state": "open", "labels": ["claimed"]}]
    clock.at += 20
    wall[0] += timedelta(seconds=20)
    rows = {row["number"]: row for row in port.cached_issues(REPO)}
    assert rows[1]["labels"] == ["claimed"] and rows[2]["labels"] == ["claimed"]
    assert inner.reads == [1]  # #2 came from issues_since; #1 fell back to issue(1).


# ── What each read costs ────────────────────────────────────────────────


def test_issue_get_reads_only_the_issue(world):
    gateway, github, _ = world
    assert gateway.issue_claim(REPO, [102], HOLDER, None).success
    github.calls.clear()
    result = gateway.issue_get(REPO, 102)
    assert result.success, result.error
    assert result.data["linkedPrs"] == [47]
    assert result.data["claim"]["holder"]["branch"] == HOLDER["branch"]
    assert github.calls == ["issue"]


def test_issue_get_links_closed_and_merged_pull_requests_too(world):
    gateway, github, _ = world
    pulls = {pull["number"]: pull for pull in github.inner._data["pullRequests"]}
    assert pulls[41]["state"] == "merged" and pulls[42]["state"] == "closed"
    pulls[41]["closes"], pulls[42]["closes"] = [104], [104]
    assert gateway.issue_get(REPO, 104).data["linkedPrs"] == [41, 42]
    assert gateway.issue_get(REPO, 101).data["linkedPrs"] == [48]
    assert gateway.issue_get(REPO, 103).data["linkedPrs"] == []


def test_pr_status_reads_check_runs_once(world):
    gateway, github, _ = world
    result = gateway.pr_status(REPO, 47)
    assert result.success and result.data["state"] == "open", result.error
    assert "requiredCheck" in result.data
    assert github.calls.count("check_runs") == 1
    assert github.calls.count("pull") == 1


# ── Stale scans and outside pushes ──────────────────────────────────────


@pytest.fixture
def pushed_by_the_gateway(world, monkeypatch):
    """PR 48 (fix/parser) as the bot's, its branch pushed through the gateway, and the pull
    requests already scanned into the cache."""
    from botcore_factory.gateway import records

    gateway, github, _ = world
    data = github.inner._data
    pull = next(p for p in data["pullRequests"] if p["number"] == 48)
    pull["author"] = gateway.config.bot
    row = {"command": "branch-push", "success": True, "target": "refs/heads/fix/parser"}
    monkeypatch.setattr(records, "journal_rows", lambda gateway, repo: [row])
    gateway.scans.cached_pulls(REPO)
    return gateway, data, pull


def test_a_merge_the_queue_made_is_not_an_outside_push(pushed_by_the_gateway):
    from botcore_factory.gateway.records import outside_writes

    gateway, data, pull = pushed_by_the_gateway
    # GitHub merges it and deletes the branch, with no gateway write to drop the scan.
    pull["state"], pull["mergedAt"] = "merged", "2030-02-03T10:00:00Z"
    del data["refs"]["refs/heads/fix/parser"]
    assert outside_writes(gateway, REPO, None) == []


def test_a_push_by_someone_else_still_shows_through_a_stale_scan(pushed_by_the_gateway):
    from botcore_factory.gateway.records import outside_writes

    gateway, data, pull = pushed_by_the_gateway
    data["refs"]["refs/heads/fix/parser"] = "e" * 40  # As the routes' audit test pushes.
    assert outside_writes(gateway, REPO, None) == [{"kind": "pushed", "target": "pr#48"}]
