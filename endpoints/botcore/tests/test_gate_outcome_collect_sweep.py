"""Regression tests for the gate-outcome collector defects the phase 3 exit audit found (#3943):
a pull request run's base is the one it tested (#4470), a failure is not `superseded` while a
later run on its pull request is still to be read (#4471), and a failed job's test names are
read before the window's passed attempts, and again when GitHub would not give the log (#4472).
"""

from __future__ import annotations

from datetime import timedelta
from pathlib import Path

import pytest

from botcore.commands.gate_outcome import github, pairs, record
from tests.test_gate_outcome import NOW, REPO, Bench, collect_cmd, day, ok, report_cmd, sha
from tests.test_gate_outcome_pairs import _add_pr_run, _init_repo, _load
from tests.test_gate_outcome_pairs_regressions import _runner_header


@pytest.fixture
def bench(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Bench:
    return Bench(tmp_path, monkeypatch)


def _checkout(head: str, base: str) -> str:
    """What `actions/checkout` prints after checking out a pull request's merge commit (the
    bench's `_add_pr_run` prints one in each log it is given)."""
    return f"2026-07-01T00:00:00.2000000Z HEAD is now at 3cc92ad Merge {head} into {base}\n"


# ── #4470: the base a pull request run tested ──────────────────────────────


def test_the_tested_base_is_the_checkouts_merge_parent_for_the_runs_own_head() -> None:
    head, base, other = sha(1), sha(2), sha(3)
    log = "\x1b[36m" + _checkout(head, base) + _checkout(other, sha(4))
    assert pairs.extract_tested_base(log, head) == base
    assert pairs.extract_tested_base(log, sha(9)) is None  # no checkout of this head
    assert pairs.extract_tested_base(_checkout(head, base) + _checkout(head, sha(5)), head) is None
    assert pairs.extract_tested_base("no checkout here\n", head) is None


def test_two_runs_fetched_at_once_on_different_tested_bases_read_moved_not_same(
    bench: Bench,
) -> None:
    """GitHub gives both runs the base branch's tip when they are fetched, so the API's base is
    the same for both; their checkouts tested two different bases."""
    _init_repo(bench)
    tip, tested_a, tested_b = sha(4700), sha(4701), sha(4702)
    h1, h2 = sha(4711), sha(4712)
    failed = _add_pr_run(
        bench, pr=470, head_sha=h1, base_sha=tested_a, conclusion="failure", created=day(2),
        log=_runner_header() + "2026-07-01T00:00:01Z err\n",
    )  # fmt: skip
    passed = _add_pr_run(
        bench, pr=470, head_sha=h2, base_sha=tested_b, conclusion="success", created=day(1),
        log=_runner_header(),
    )  # fmt: skip
    for run in (failed, passed):  # what the run API says when both are fetched now
        for body in (bench.github.runs[run], bench.github.attempts[(run, 1)]):
            body["pull_requests"][0]["base"]["sha"] = tip
    bench.github.compares[(h1, h2)] = {"status": "ahead", "files": []}
    ok(collect_cmd(since_days=7))
    rec = _load(bench)
    assert rec.runs[f"run:{failed}:1"]["tested_base"] == tested_a
    assert rec.runs[f"run:{passed}:1"]["tested_base"] == tested_b
    (pair,) = rec.pairs.values()
    assert pair["facts"]["base"] == "moved"
    assert pair["label"] == "base-moved"
    # listed again, the runs keep what their logs said
    ok(collect_cmd(since_days=7))
    rec = _load(bench)
    assert rec.runs[f"run:{failed}:1"]["tested_base"] == tested_a
    assert next(iter(rec.pairs.values()))["facts"]["base"] == "moved"


def test_a_pull_request_run_whose_checkout_was_not_read_has_an_unknown_base_never_same(
    bench: Bench,
) -> None:
    _init_repo(bench)
    tip, h1, h2 = sha(4720), sha(4721), sha(4722)
    _add_pr_run(
        bench, pr=472, head_sha=h1, base_sha=tip, conclusion="failure", created=day(2),
        log="2026-07-01T00:00:01Z err\n",
    )  # fmt: skip
    _add_pr_run(bench, pr=472, head_sha=h2, base_sha=tip, conclusion="success", created=day(1))
    bench.github.compares[(h1, h2)] = {"status": "ahead", "files": []}
    ok(collect_cmd(since_days=7))
    (pair,) = _load(bench).pairs.values()
    assert pair["facts"]["base"] == "unknown"


# ── #4471: a later run still to be read ────────────────────────────────────


def test_a_failure_is_not_superseded_while_a_later_run_on_its_pull_request_is_unread(
    bench: Bench,
) -> None:
    """Pair 13 of the audit: the passing queue run was listed, but its jobs were never read
    before it left the window, so the failure read `superseded` on a closed pull request."""
    _init_repo(bench)
    tip, h1, h2 = sha(4730), sha(4731), sha(4732)
    _add_pr_run(bench, pr=473, head_sha=h1, base_sha=tip, conclusion="failure", created=day(2))
    later = _add_pr_run(
        bench, pr=473, head_sha=h2, base_sha=tip, conclusion="success", created=day(1)
    )
    bench.github.pulls[473] = {"number": 473, "state": "closed"}
    # GitHub lists the later run, but will not give its jobs this time
    bench.github.fail[f"repos/{REPO}/actions/runs/{later}/attempts/1/jobs"] = github.Answer(
        502, None, "Bad Gateway (HTTP 502)"
    )
    ok(collect_cmd(since_days=7))
    assert _load(bench).pairs == {}
    # once its jobs are read, the failure pairs with its pass
    bench.github.fail.clear()
    ok(collect_cmd(since_days=7))
    (pair,) = _load(bench).pairs.values()
    assert pair["label"] != "superseded"
    assert pair["passed_run"] == later


def _in_report(label: str = "superseded", days: int = 7) -> int:
    rows = ok(report_cmd(days=days, by="check", where="pull_request"))["rows"]
    return sum(row.get("labels", {}).get(label, 0) for row in rows)


def _superseded_in_report() -> int:
    return _in_report()


def _list_unread_later_run(bench: Bench, pr: int, head: str, base: str) -> int:
    """Two hours on, a run of the same workflow on `pr` is listed, and GitHub will not give its
    jobs."""
    bench.monkeypatch.setattr(record, "now", lambda: NOW + timedelta(hours=2))
    later = _add_pr_run(
        bench, pr=pr, head_sha=head, base_sha=base, conclusion="success",
        created=NOW + timedelta(hours=1),
    )  # fmt: skip
    bench.github.fail[f"repos/{REPO}/actions/runs/{later}/attempts/1/jobs"] = github.Answer(
        502, None, "Bad Gateway (HTTP 502)"
    )
    return later


def test_a_superseded_pair_written_before_its_later_run_was_listed_is_held_while_it_is_unread(
    bench: Bench,
) -> None:
    """#4527: the failure was written `superseded` on a closed pull request, then a later run of
    its workflow on that pull request was listed with its jobs unread. Nothing withdraws the
    pair line, so the report and the collection's counts leave it out until that run is read."""
    _init_repo(bench)
    tip = sha(4527)
    _add_pr_run(
        bench, pr=527, head_sha=sha(45271), base_sha=tip, conclusion="failure", created=day(3)
    )
    bench.github.pulls[527] = {"number": 527, "state": "closed"}
    first = ok(collect_cmd(since_days=7))
    assert first["superseded"] == 1
    assert _superseded_in_report() == 1

    _list_unread_later_run(bench, 527, sha(45272), tip)
    held = ok(collect_cmd(since_days=7))
    (line,) = _load(bench).pairs.values()
    assert line["label"] == "superseded"  # the line stays; it is not counted as one
    assert held["superseded"] == 0
    assert _superseded_in_report() == 0

    # once its jobs are read, the failure pairs with its pass
    bench.github.fail.clear()
    read = ok(collect_cmd(since_days=7))
    assert read["superseded"] == 0
    assert read["pairs"] == 1
    assert _superseded_in_report() == 0


def test_a_held_pair_counts_again_once_its_unread_later_run_leaves_every_collections_window(
    bench: Bench,
) -> None:
    """The report holds a pair by the window the collections read, never its own: a later run
    no collection will read again holds nothing, however wide the report's window (#4527)."""
    _init_repo(bench)
    tip = sha(4528)
    _add_pr_run(
        bench, pr=528, head_sha=sha(45281), base_sha=tip, conclusion="failure", created=day(3)
    )
    bench.github.pulls[528] = {"number": 528, "state": "closed"}
    ok(collect_cmd(since_days=7))
    _list_unread_later_run(bench, 528, sha(45282), tip)
    ok(collect_cmd(since_days=7))
    assert _in_report(days=30) == 0  # held while a collection may still read the run

    # ten days on, the run is outside every collection's window, never read
    bench.monkeypatch.setattr(record, "now", lambda: NOW + timedelta(days=10))
    ok(collect_cmd(since_days=7))
    assert _in_report(days=30) == 1


def test_an_unresolved_pair_is_held_while_a_later_run_on_its_pull_request_is_unread(
    bench: Bench,
) -> None:
    _init_repo(bench)
    tip = sha(4529)
    _add_pr_run(
        bench, pr=529, head_sha=sha(45291), base_sha=tip, conclusion="failure", created=day(16)
    )
    bench.github.pulls[529] = {"number": 529, "state": "open"}
    first = ok(collect_cmd(since_days=30))
    assert first["unresolved"] == 1
    assert _in_report("unresolved", days=30) == 1

    _list_unread_later_run(bench, 529, sha(45292), tip)
    held = ok(collect_cmd(since_days=30))
    assert held["unresolved"] == 0
    assert _in_report("unresolved", days=30) == 0


def test_pairs_are_held_by_the_latest_window_a_machine_that_read_github_collected() -> None:
    """A machine that stopped collecting, or a wide window long ago, never holds a pair for
    good: the latest start counts, and a machine whose GitHub was absent counts for none."""
    rec = record.Record()
    rec.states = {
        "retired": {"ci": {"status": "read", "start": "2026-09-01T00:00:00Z"}},
        "active": {"ci": {"status": "read", "start": "2026-11-30T00:00:00Z"}},
        "signed-out": {"ci": {"status": "absent", "start": "2026-12-05T00:00:00Z"}},
        "old": {"ci": {"status": "partly"}},  # before ci.start was kept
    }
    assert pairs.held_since(rec) == record.parse_time("2026-11-30T00:00:00Z")
    rec.states = {"old": {"ci": {"status": "read"}}}
    assert pairs.held_since(rec) is None


# ── #4472: failed jobs' logs ──────────────────────────────────────────────


def test_a_failed_jobs_log_is_read_before_the_windows_passed_attempts(bench: Bench) -> None:
    _init_repo(bench)
    tip = sha(4740)
    passed = [
        _add_pr_run(
            bench,
            pr=474 + n,
            head_sha=sha(4750 + n),
            base_sha=tip,
            conclusion="success",
            created=day(1, minute=n),
        )  # fmt: skip
        for n in range(5)
    ]
    failed = _add_pr_run(
        bench, pr=480, head_sha=sha(4741), base_sha=tip, conclusion="failure", created=day(3),
        log="2026-07-01T00:00:01Z FAILED packages/beds/tests/test_a.py::test_one\n",
    )  # fmt: skip
    ok(collect_cmd(since_days=7))
    calls = bench.github.calls
    log_at = calls.index(f"repos/{REPO}/actions/jobs/{9000 + failed}/logs")
    jobs_at = [
        index for index, call in enumerate(calls)
        if any(f"actions/runs/{run}/attempts/1/jobs" in call for run in passed)
    ]  # fmt: skip
    assert jobs_at and log_at < min(jobs_at)
    tests = _load(bench).tests[f"tests:{failed}:1"]
    assert tests["jobs"] == [["test", "read", 1, ["packages/beds/tests/test_a.py::test_one"]]]


def test_a_failed_jobs_log_is_read_before_attempts_that_ran_no_tests(bench: Bench) -> None:
    """A rebuild held thousands of `startup_failure` attempts ahead of the first passed one,
    and reading their jobs first kept the failed logs out of a limited collection (#4799)."""
    _init_repo(bench)
    tip = sha(4790)
    no_tests = [
        _add_pr_run(
            bench,
            pr=4800 + n,
            head_sha=sha(4800 + n),
            base_sha=tip,
            conclusion="startup_failure",
            created=day(1, minute=n),
        )  # fmt: skip
        for n in range(6)
    ]
    failed = _add_pr_run(
        bench, pr=4799, head_sha=sha(4791), base_sha=tip, conclusion="failure", created=day(3),
        log="2026-07-01T00:00:01Z FAILED packages/beds/tests/test_a.py::test_three\n",
    )  # fmt: skip
    ok(collect_cmd(since_days=7))
    calls = bench.github.calls
    log_at = calls.index(f"repos/{REPO}/actions/jobs/{9000 + failed}/logs")
    jobs_at = [
        index for index, call in enumerate(calls)
        if any(f"actions/runs/{run}/attempts/1/jobs" in call for run in no_tests)
    ]  # fmt: skip
    assert jobs_at and log_at < min(jobs_at)
    tests = _load(bench).tests[f"tests:{failed}:1"]
    assert tests["jobs"] == [["test", "read", 1, ["packages/beds/tests/test_a.py::test_three"]]]


def test_a_failed_jobs_log_github_would_not_give_is_read_again_later(bench: Bench) -> None:
    """Before gh's `--allow-escape-sequences` (#4066), logs were refused and written
    `unreadable`, and such a line was never read again without `--rebuild`."""
    _init_repo(bench)
    failed = _add_pr_run(
        bench, pr=490, head_sha=sha(4901), base_sha=sha(4900), conclusion="failure",
        created=day(2), log=_runner_header()
        + "2026-07-01T00:00:01Z FAILED packages/beds/tests/test_a.py::test_two\n",
    )  # fmt: skip
    endpoint = f"repos/{REPO}/actions/jobs/{9000 + failed}/logs"
    bench.github.fail[endpoint] = github.Answer(403, None, "refused (HTTP 403)")
    ok(collect_cmd(since_days=7))
    assert _load(bench).tests[f"tests:{failed}:1"]["jobs"] == [["test", "unreadable", 0, []]]

    # not asked for again at once
    bench.github.fail.clear()
    asked = bench.github.calls.count(endpoint)
    ok(collect_cmd(since_days=7))
    assert bench.github.calls.count(endpoint) == asked

    # asked for again once the wait is over, and read
    later = NOW + timedelta(hours=7)
    bench.monkeypatch.setattr(record, "now", lambda: later)
    ok(collect_cmd(since_days=7))
    tests = _load(bench).tests[f"tests:{failed}:1"]
    assert tests["jobs"] == [["test", "read", 1, ["packages/beds/tests/test_a.py::test_two"]]]
    assert tests["images"] and tests["images"][0] is not None


def test_a_failed_jobs_log_github_no_longer_has_is_not_asked_for_again(bench: Bench) -> None:
    _init_repo(bench)
    failed = _add_pr_run(
        bench, pr=491, head_sha=sha(4911), base_sha=sha(4910), conclusion="failure",
        created=day(2),
    )  # fmt: skip
    endpoint = f"repos/{REPO}/actions/jobs/{9000 + failed}/logs"
    ok(collect_cmd(since_days=7))
    assert _load(bench).tests[f"tests:{failed}:1"]["jobs"] == [["test", "log-gone", 0, []]]
    asked = bench.github.calls.count(endpoint)
    later = NOW + timedelta(hours=7)
    bench.monkeypatch.setattr(record, "now", lambda: later)
    ok(collect_cmd(since_days=7))
    assert bench.github.calls.count(endpoint) == asked


# ── Review findings on the first pass ──────────────────────────────────────


def _closed_pr_with_unread_pass(bench: Bench, pr: int, answer: github.Answer) -> int:
    """A failure, then a pass on a closed pull request whose jobs GitHub answers with `answer`."""
    _init_repo(bench)
    _add_pr_run(
        bench, pr=pr, head_sha=sha(pr * 10 + 1), base_sha=sha(pr * 10), conclusion="failure",
        created=day(2),
    )  # fmt: skip
    later = _add_pr_run(
        bench, pr=pr, head_sha=sha(pr * 10 + 2), base_sha=sha(pr * 10), conclusion="success",
        created=day(1),
    )  # fmt: skip
    bench.github.pulls[pr] = {"number": pr, "state": "closed"}
    bench.github.fail[f"repos/{REPO}/actions/runs/{later}/attempts/1/jobs"] = answer
    return later


def test_a_failure_is_held_only_while_its_unread_later_run_is_in_the_window(
    bench: Bench,
) -> None:
    """A later run that left the window unread is never read: the failure is labelled then,
    not held for good."""
    _closed_pr_with_unread_pass(bench, 501, github.Answer(502, None, "Bad Gateway (HTTP 502)"))
    ok(collect_cmd(since_days=3))
    assert _load(bench).pairs == {}
    moved = NOW + timedelta(days=2)  # the later run, made a day ago, is out of a 1-day window
    bench.monkeypatch.setattr(record, "now", lambda: moved)
    ok(collect_cmd(since_days=1))
    (pair,) = _load(bench).pairs.values()
    assert pair["label"] == "superseded"


def test_a_later_run_whose_jobs_github_no_longer_gives_still_holds_the_failure(
    bench: Bench,
) -> None:
    """A steps line with no shape says nothing of the later run's checks."""
    _closed_pr_with_unread_pass(bench, 502, github.Answer(404, None, "Not Found (HTTP 404)"))
    ok(collect_cmd(since_days=7))
    assert _load(bench).pairs == {}


def test_an_unread_pass_between_two_failures_holds_the_first(bench: Bench) -> None:
    _init_repo(bench)
    tip = sha(5030)
    _add_pr_run(bench, pr=503, head_sha=sha(5031), base_sha=tip, conclusion="failure",
                created=day(3))  # fmt: skip
    between = _add_pr_run(bench, pr=503, head_sha=sha(5032), base_sha=tip,
                          conclusion="success", created=day(2))  # fmt: skip
    _add_pr_run(bench, pr=503, head_sha=sha(5033), base_sha=tip, conclusion="failure",
                created=day(1))  # fmt: skip
    bench.github.pulls[503] = {"number": 503, "state": "closed"}
    bench.github.fail[f"repos/{REPO}/actions/runs/{between}/attempts/1/jobs"] = github.Answer(
        502, None, "Bad Gateway (HTTP 502)"
    )
    ok(collect_cmd(since_days=7))
    assert _load(bench).pairs == {}


def test_an_unread_attempt_listed_without_its_pull_request_holds_the_failure() -> None:
    """A later attempt GitHub lists with no pull request takes its run's, as observations do."""
    rec = record.Record()
    first = pairs._Obs(  # noqa: SLF001 - the streak the pairing step builds
        source="ci", check="c", workflow="beds.yml", where="pull_request", pr=7, run_id=10,
        attempt=1, at=day(3), at_iso="", end="failed", head=None, base=None, tree=None,
        context=None,
    )  # fmt: skip
    for attempt, pr in ((1, 7), (2, None)):
        line = {
            "id": f"run:11:{attempt}", "kind": "run", "v": record.RULES,
            "at": "2026-07-01T00:00:00Z", "run": 11, "attempt": attempt,
            "workflow": ".github/workflows/beds.yml", "name": "Beds",
            "event": "pull_request", "status": "completed", "conclusion": "success",
            "head": sha(1), "base": None, "pr": pr, "created": "2026-07-01T00:00:00Z",
            "started": None, "updated": None,
        }  # fmt: skip
        checked = record.checked(line)
        assert checked is not None
        rec.add(checked, "bench")
    unread = pairs._unread_runs(rec, None)  # noqa: SLF001
    streak = pairs._Streak(first=first, last=first)  # noqa: SLF001
    later = day(1).replace(tzinfo=first.at.tzinfo)
    assert [item[2] for item in unread[("beds.yml", "pull_request", 7)]] == [1, 2]
    assert pairs._later_unread(streak, 7, {k: [(later, 11, 2)] for k in unread})  # noqa: SLF001


def test_each_unreadable_log_waits_its_own_doubling_time(bench: Bench) -> None:
    _init_repo(bench)
    failed = _add_pr_run(
        bench, pr=504, head_sha=sha(5041), base_sha=sha(5040), conclusion="failure",
        created=day(2), log="2026-07-01T00:00:01Z FAILED packages/beds/tests/test_a.py::t\n",
    )  # fmt: skip
    endpoint = f"repos/{REPO}/actions/jobs/{9000 + failed}/logs"
    bench.github.fail[endpoint] = github.Answer(403, None, "refused (HTTP 403)")

    def at(hours: float) -> int:
        moment = NOW + timedelta(hours=hours)
        bench.monkeypatch.setattr(record, "now", lambda: moment)
        ok(collect_cmd(since_days=7))
        return bench.github.calls.count(endpoint)

    assert at(0) == 1
    assert at(7) == 2  # 6 hours after the first ask  # noqa: PLR2004
    assert at(14) == 2  # the second wait is 12 hours  # noqa: PLR2004
    assert at(20) == 3  # noqa: PLR2004


def _run_line(at: str, **facts: object) -> dict:
    line = {
        "id": "run:21:1", "kind": "run", "v": record.RULES, "at": at, "run": 21, "attempt": 1,
        "workflow": ".github/workflows/beds.yml", "name": "Beds", "event": "pull_request",
        "status": "completed", "conclusion": "success", "head": sha(21), "base": sha(20),
        "pr": None, "created": "2026-07-01T00:00:00Z", "started": None,
        "updated": "2026-07-01T00:10:00Z", **facts,
    }  # fmt: skip
    checked = record.checked(line)
    assert checked is not None
    return checked


def test_the_merged_record_keeps_a_tested_base_from_the_line_that_lost() -> None:
    tested = sha(22)
    # the line that knows the pull request wins, from either side, and keeps the tested base
    for order in ((tested, None), (None, tested)):
        rec = record.Record()
        for index, base in enumerate(order):
            facts = {"tested_base": base} if base else {"pr": 21}
            rec.add(_run_line(f"2026-07-0{index + 1}T00:00:00Z", **facts), f"m{index}")
        assert rec.runs["run:21:1"]["pr"] == 21  # noqa: PLR2004
        assert rec.runs["run:21:1"]["tested_base"] == tested


def test_a_pair_by_these_rules_outranks_an_older_collectors_for_its_id(bench: Bench) -> None:
    """An older collector, still taking the base branch's tip, may write the same pair later
    with `base: same`; the pair by these rules keeps its place."""
    _init_repo(bench)
    tip, h1, h2 = sha(5060), sha(5061), sha(5062)
    _add_pr_run(bench, pr=506, head_sha=h1, base_sha=tip, conclusion="failure",
                created=day(2), log="")  # fmt: skip
    _add_pr_run(bench, pr=506, head_sha=h2, base_sha=sha(5063), conclusion="success",
                created=day(1))  # fmt: skip
    bench.github.compares[(h1, h2)] = {"status": "ahead", "files": []}
    ok(collect_cmd(since_days=7))
    (new,) = _load(bench).pairs.values()
    assert new["v"] == pairs.PAIR_RULES and new["facts"]["base"] == "unknown"
    old = {**new, "v": 1, "at": "2999-01-01T00:00:00.000Z",
           "facts": {**new["facts"], "base": "same"}}  # fmt: skip
    rec = record.Record()
    for line, machine in ((new, "new"), (old, "old")):
        checked = record.checked(line)
        assert checked is not None
        rec.add(checked, machine)
    assert rec.pairs[new["id"]]["facts"]["base"] == "unknown"


def test_a_log_of_a_job_an_older_steps_line_names_only_in_failed_jobs_gives_its_base() -> None:
    from botcore.commands.gate_outcome.collect import Collection

    rec = record.Record()
    head, tested = sha(31), sha(32)
    rec.add(_run_line("2026-07-01T00:00:00Z", head=head) | {"id": "run:21:1"}, "bench")
    steps = record.checked({
        "id": "steps:21:1", "kind": "steps", "v": 2, "at": "2026-07-01T00:00:00Z", "run": 21,
        "attempt": 1, "shape": "0" * 24, "seconds": [[1, [1]]], "failed_jobs": [[0, 777]],
    })  # fmt: skip
    assert steps is not None
    rec.add(steps, "bench")

    class Logs:
        def log(self, job: int) -> str:
            assert job == 777  # noqa: PLR2004
            return f"HEAD is now at 1234567 Merge {head} into {tested}\n"

    collection = Collection(Logs(), rec, Path("."), {"machine": "bench"}, NOW, NOW, None)  # type: ignore[arg-type]
    collection._write = lambda lines: [rec.add(line, "bench") for line in lines]  # type: ignore[method-assign]  # noqa: SLF001
    collection.get_job_log(777)
    assert rec.runs["run:21:1"]["tested_base"] == tested


def test_a_failed_runs_base_read_later_reads_the_passing_runs_log_again(bench: Bench) -> None:
    """The pair first read `unknown` because the failed run's log was refused; once it is read,
    the passing run's log is read for its tested base too."""
    _init_repo(bench)
    tested_a, tested_b = sha(5051), sha(5052)
    h1, h2 = sha(5053), sha(5054)
    failed = _add_pr_run(
        bench, pr=505, head_sha=h1, base_sha=tested_a, conclusion="failure", created=day(2),
        log="2026-07-01T00:00:01Z err\n",
    )  # fmt: skip
    _add_pr_run(
        bench, pr=505, head_sha=h2, base_sha=tested_b, conclusion="success", created=day(1),
        log="",
    )  # fmt: skip
    bench.github.compares[(h1, h2)] = {"status": "ahead", "files": []}
    endpoint = f"repos/{REPO}/actions/jobs/{9000 + failed}/logs"
    bench.github.fail[endpoint] = github.Answer(403, None, "refused (HTTP 403)")
    ok(collect_cmd(since_days=7))
    (pair,) = _load(bench).pairs.values()
    assert pair["facts"]["base"] == "unknown"
    bench.github.fail.clear()
    later = NOW + timedelta(hours=7)
    bench.monkeypatch.setattr(record, "now", lambda: later)
    ok(collect_cmd(since_days=7))
    (pair,) = _load(bench).pairs.values()
    assert pair["facts"]["base"] == "moved"
