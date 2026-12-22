"""The pull request of a merged change whose subject has no number (lushly-dev/afd#5553): the
reports ask GitHub for it, with GitHub's replies faked at `github.call`. `skill-usage-effect`'s
own cases are in test_skill_usage_effect.py."""

# ruff: noqa: F811 - pytest fixtures imported from the triggers and collect tests

from __future__ import annotations

import re
from pathlib import Path

import pytest

from botcore.commands.gate_outcome import gate_outcome_collect as collect_cmd
from botcore.commands.gate_outcome import gate_outcome_report as report_cmd
from botcore.commands.gate_outcome import github, main
from botcore.commands.skill_usage import skill_usage_collect, skill_usage_triggers
from botcore.host import TOOL_POLICIES
from tests.test_gate_outcome import Bench, day, ok
from tests.test_gate_outcome_checks import FILES
from tests.test_gate_outcome_compare import _commit, _session_entry, _write_skill_usage
from tests.test_skill_usage import (  # noqa: F401 - fixtures
    T3Store,
    checkout,
    git,
    run,
    stamp,
    state,
    t3_store,
)
from tests.test_skill_usage_triggers import (  # noqa: F401 - fixtures
    folded,
    judged,
    merge,
    repo,
    rule,
    session,
    why,
)


class Pulls:
    """GitHub's GraphQL API for the pull requests a commit is tied to."""

    def __init__(self) -> None:
        self.tied: dict[str, list[tuple[int, str | None]]] = {}  # commit -> number, merge commit
        self.total: dict[str, int] = {}  # how many GitHub says there are, when more than given
        self.missing: set[str] = set()  # commits GitHub answers null for
        self.asked: list[list[str]] = []  # the commits of each request
        self.down: str | None = None
        self.fail_after: int | None = None  # requests answered before GitHub goes away
        self.remaining = 5000

    def merged(self, commit: str, number: int) -> None:
        self.tied[commit] = [(number, commit)]

    def commits(self) -> list[str]:
        return [commit for request in self.asked for commit in request]

    def call(self, endpoint: str, query: str | None = None) -> github.Answer:
        if self.down is not None:
            raise github.ServiceUnavailable(self.down)
        if endpoint == "rate_limit":
            held = {"remaining": self.remaining, "limit": 5000}
            return github.Answer(200, {"resources": {"core": held, "graphql": held}})
        assert endpoint == "graphql" and query is not None
        if self.fail_after is not None and len(self.asked) >= self.fail_after:
            raise github.ServiceUnavailable("the connection dropped")
        shas = re.findall(r'c([0-9a-f]{40}): object\(oid: "\1"\)', query)
        self.asked.append(shas)
        nodes: dict = {}
        for sha in shas:
            tied = self.tied.get(sha, [])
            found = [
                {"number": number, "mergeCommit": {"oid": oid} if oid else None}
                for number, oid in tied[:2]
            ]
            total = self.total.get(sha, len(tied))
            nodes[f"c{sha}"] = (
                None if sha in self.missing
                else {"associatedPullRequests": {"totalCount": total, "nodes": found}}
            )  # fmt: skip
        return github.Answer(200, {"data": {"repository": nodes}})


@pytest.fixture
def pulls(monkeypatch: pytest.MonkeyPatch) -> Pulls:
    found = Pulls()
    monkeypatch.setattr(github, "call", found.call)
    return found


def head(root: Path) -> str:
    return main.git_out(root, "rev-parse", "HEAD").strip()


def reasons(block: dict) -> dict[str, int]:
    return {reason: count for reason, count in block["unresolved_why"].items() if count}


def triggers(repo: Path, days: int = 30) -> dict:
    return run(skill_usage_triggers(repo=str(repo), days=days))


# ── skill-usage-triggers ────────────────────────────────────────────────────


def test_a_change_with_no_number_is_judged_by_the_pull_request_that_merged_it(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls
) -> None:
    merge(repo, "feat: a hook", "hooks.yml")
    pulls.merged(head(repo), 101)
    t3_store.skill_tool(session(t3_store, "first", (101, stamp(2))), "gate-discipline", stamp(3))
    merge(repo, "feat: another hook", "hooks.yml")
    pulls.merged(head(repo), 102)
    session(t3_store, "second", (102, stamp(2)))
    run(skill_usage_collect())

    data = triggers(repo)

    assert judged(rule(data)) == (1, 1, 0)
    assert rule(data)["misses"] == [{"change": 102, "sessions": ["second"]}]
    assert data["without_number"]["changes"] == data["without_number"]["found"] == 2
    assert data["without_number"]["unresolved"] == 0
    assert data["warnings"] == []


def test_a_numbered_change_an_unruled_one_and_a_fleet_cells_ask_github_nothing(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls
) -> None:
    merge(repo, "feat: a hook (#101)", "hooks.yml")
    merge(repo, "docs: no rule covers this", "notes.txt")
    folded(repo, "feat: by a cell", ["cell"], "hooks.yml", 1)
    t3_store.skill_tool(session(t3_store, "first", (101, stamp(2))), "gate-discipline", stamp(3))
    t3_store.skill_tool(t3_store.thread("cell"), "gate-discipline", stamp(3))
    run(skill_usage_collect())
    pulls.down = "a request was made"

    data = triggers(repo)

    assert judged(rule(data)) == (2, 0, 0)
    assert pulls.asked == [] and data["warnings"] == []
    assert data["without_number"]["changes"] == 0


@pytest.mark.parametrize(
    "tied",
    [[(101, None)], [(101, "f" * 40)], [(101, "f" * 40), (102, None)]],
    ids=["mentioned-by-an-open-one", "held-by-one-merged-as-another-commit", "two-neither"],
)
def test_a_pull_request_that_only_names_or_holds_a_commit_is_not_its_own(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls, tied: list
) -> None:
    merge(repo, "feat: a hook", "hooks.yml")
    pulls.tied[head(repo)] = tied
    session(t3_store, "first", (101, stamp(2)))
    run(skill_usage_collect())

    data = triggers(repo)

    assert why(rule(data)) == {"no_pull_request": 1}
    assert reasons(data["without_number"]) == {"no_pull_request": 1}
    assert data["warnings"] == []  # GitHub answered: there is nothing to do about it


def test_a_commit_two_pull_requests_merged_as_is_ambiguous(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls
) -> None:
    merge(repo, "feat: a hook", "hooks.yml")
    pulls.tied[head(repo)] = [(101, head(repo)), (102, head(repo))]
    session(t3_store, "first", (101, stamp(2)))
    run(skill_usage_collect())

    data = triggers(repo)

    assert why(rule(data)) == {"no_pull_request": 1}
    assert reasons(data["without_number"]) == {"ambiguous": 1}


def test_a_number_another_change_carries_is_neithers_own(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls
) -> None:
    """The guard on a number two commits carry holds when one of them got it from GitHub,
    however long ago the other landed, and when both did."""
    merge(repo, "feat: names it by hand (#101)", "notes.txt", days_ago=200)
    merge(repo, "feat: a hook", "hooks.yml")
    pulls.merged(head(repo), 101)
    merge(repo, "feat: in the window (#102)", "hooks.yml")
    merge(repo, "feat: another hook", "hooks.yml")
    pulls.merged(head(repo), 102)
    for name in ("one", "two"):
        merge(repo, f"feat: {name} of a pair", "hooks.yml")
        pulls.merged(head(repo), 103)
    session(t3_store, "first", (101, stamp(2)), (102, stamp(2)), (103, stamp(2)))
    run(skill_usage_collect())

    data = triggers(repo)

    assert why(rule(data)) == {"no_pull_request": 5}
    assert reasons(data["without_number"]) == {"ambiguous": 4}


def test_only_the_windows_commits_are_asked_for_and_a_found_one_only_once(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls
) -> None:
    merge(repo, "feat: long ago", "hooks.yml", days_ago=20)
    old = head(repo)
    merge(repo, "feat: a hook", "hooks.yml")
    new = head(repo)
    merge(repo, "feat: pushed straight to main", "hooks.yml")
    pushed = head(repo)
    pulls.merged(old, 100)
    pulls.merged(new, 101)
    session(t3_store, "first", (101, stamp(2)))
    run(skill_usage_collect())

    first = triggers(repo, days=7)
    assert sorted(pulls.commits()) == sorted([new, pushed])
    pulls.asked.clear()
    again = triggers(repo, days=7)

    assert pulls.commits() == [pushed]  # nothing was found for it, so nothing was kept
    assert again["rules"] == first["rules"]
    assert again["without_number"] == first["without_number"]
    pulls.down = "no network"  # what is kept serves an offline run
    assert rule(triggers(repo, days=7))["misses"] == rule(first)["misses"] != []


@pytest.mark.parametrize(
    "text", ["{half a fi", "[]", '{"commits": [1]}', '{"commits": {"SHA": 0}}']
)
def test_a_damaged_cache_is_asked_for_again(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls, tmp_path: Path, text: str
) -> None:
    merge(repo, "feat: a hook", "hooks.yml")
    pulls.merged(head(repo), 101)
    session(t3_store, "first", (101, stamp(2)))
    run(skill_usage_collect())
    triggers(repo)
    (cache,) = tmp_path.rglob("merged-by.json")
    cache.write_text(text.replace("SHA", head(repo)), "utf-8")
    pulls.asked.clear()

    assert judged(rule(triggers(repo))) == (0, 1, 0)
    assert pulls.commits() == [head(repo)]


def test_a_cache_that_cannot_be_written_fails_nothing(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls, tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:  # fmt: skip
    merge(repo, "feat: a hook", "hooks.yml")
    pulls.merged(head(repo), 101)
    session(t3_store, "first", (101, stamp(2)))
    run(skill_usage_collect())
    blocked = tmp_path / "a-file"
    blocked.write_text("", "utf-8")
    monkeypatch.setenv("BOTCORE_GATE_OUTCOME_STATE", str(blocked))

    assert judged(rule(triggers(repo))) == (0, 1, 0)


def test_an_offline_report_finishes_and_counts_the_gap(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls
) -> None:
    merge(repo, "feat: a hook (#101)", "hooks.yml")
    merge(repo, "feat: another hook", "hooks.yml")
    session(t3_store, "first", (101, stamp(2)))
    run(skill_usage_collect())
    pulls.down = "gh is not installed or not on PATH"

    data = triggers(repo)

    assert judged(rule(data)) == (0, 1, 1)
    assert data["without_number"]["unresolved"] == 1
    assert reasons(data["without_number"]) == {"not_asked": 1}
    assert "gh is not installed" in data["without_number"]["stopped"]
    (warning,) = data["warnings"]
    assert warning.startswith("1 ") and "gh is not installed" in warning


def test_an_allowance_at_half_stops_the_lookup_and_not_the_report(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls
) -> None:
    merge(repo, "feat: a hook", "hooks.yml")
    session(t3_store, "first", (101, stamp(2)))
    run(skill_usage_collect())
    pulls.remaining = 2500

    data = triggers(repo)

    assert pulls.asked == []
    assert reasons(data["without_number"]) == {"not_asked": 1}
    assert "allowance" in data["without_number"]["stopped"]


def test_an_incomplete_answer_is_said_and_never_guessed_from(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls
) -> None:
    merge(repo, "feat: a hook", "hooks.yml")
    pulls.missing.add(head(repo))  # not on GitHub, or not answered
    merge(repo, "feat: another hook", "hooks.yml")
    many = head(repo)
    pulls.tied[many] = [(101, None), (102, None), (103, many)]  # the third is not in the answer
    merge(repo, "feat: a third hook", "hooks.yml")
    pulls.merged(head(repo), 101)
    pulls.total[head(repo)] = 2  # one it does not give, which may have merged as it too
    session(t3_store, "first", (101, stamp(2)))
    run(skill_usage_collect())

    data = triggers(repo)

    assert why(rule(data)) == {"no_pull_request": 3}
    assert reasons(data["without_number"]) == {"incomplete_answer": 3}
    assert any("incomplete" in warning for warning in data["warnings"])


def test_commits_are_asked_for_in_batches_and_what_came_before_a_failure_is_kept(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls
) -> None:
    for number in range(23):
        merge(repo, f"feat: hook {number}", "hooks.yml")
        pulls.merged(head(repo), 101 + number)
    session(t3_store, "first", (101, stamp(2)))
    run(skill_usage_collect())
    pulls.fail_after = 1

    cut = triggers(repo)["without_number"]
    assert [len(request) for request in pulls.asked] == [20]
    assert (cut["found"], reasons(cut)) == (20, {"not_asked": 3})
    pulls.fail_after = None
    whole = triggers(repo)["without_number"]

    assert [len(request) for request in pulls.asked] == [20, 3]
    assert (whole["found"], whole["unresolved"], whole["stopped"]) == (23, 0, None)


def test_a_checkout_with_no_owner_and_name_has_nowhere_to_ask(
    state: Path, t3_store: T3Store, repo: Path, pulls: Pulls
) -> None:
    merge(repo, "feat: a hook", "hooks.yml")
    session(t3_store, "first", (101, stamp(2)))
    run(skill_usage_collect())
    git(repo, "remote", "remove", "origin")

    data = triggers(repo)

    assert pulls.asked == []
    assert reasons(data["without_number"]) == {"not_asked": 1}
    assert "origin" in data["without_number"]["stopped"]


@pytest.mark.parametrize(
    ("command", "arguments", "asks"),
    [
        ("skill_usage_triggers", {}, True),
        ("skill_usage_effect", {}, True),
        ("gate_outcome_report", {"compare_ending_days_ago": 0}, True),
        ("gate_outcome_report", {"compare_ending_days_ago": 7}, True),
        ("gate_outcome_report", {"compare_ending_days_ago": None}, False),
    ],
)
def test_a_host_is_told_when_a_report_asks_github(
    command: str, arguments: dict, asks: bool
) -> None:
    policy = TOOL_POLICIES[command]
    effects = policy.effects(arguments) if callable(policy.effects) else policy.effects
    assert set(effects) == {"subprocess", *(("service", "artifact-write") if asks else ())}
    assert not policy.is_destructive()  # a rerun finds the kept numbers again


# ── gate-outcome-report, two periods ────────────────────────────────────────


@pytest.fixture
def beds(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Bench, dict[str, str]]:
    """Two windows of seven days with a week between them, and a commit with no number in
    each of the three, one numbered and one before them all."""
    bench = Bench(tmp_path, monkeypatch)
    landed = {}
    for name, message, days_ago in (
        ("seed", "chore: seed", 40),
        ("before", "fix(beds): old", 17),
        ("between", "fix(beds): in neither window", 10),
        ("numbered", "feat(beds): numbered (#3)", 3),
        ("now", "feat(beds): new", 2),
    ):
        files = FILES if name == "seed" else {f"packages/beds/src/{name}.ts": "1\n"}
        landed[name], _ = _commit(bench.checkout, files, message, day(days_ago, 10))
    bench.github.add(conclusion="success", created=day(2, 9))
    ok(collect_cmd(sources=["ci"], since_days=20))
    _write_skill_usage(
        tmp_path, monkeypatch,
        sessions={
            "s-1": _session_entry("s-1", 1, model="model-a"),
            "s-2": _session_entry("s-2", 2, model="model-b"),
            "s-3": _session_entry("s-3", 3, model="model-c"),
        },
    )  # fmt: skip
    return bench, landed


def compared() -> dict:
    return ok(report_cmd(days=7, compare_ending_days_ago=14))


def models(window: dict) -> dict[str, int]:
    return {row["model"]: row["changes"] for row in window["coverage"]["models"]}


def test_a_comparison_attributes_changes_with_no_number(
    beds: tuple[Bench, dict[str, str]], pulls: Pulls
) -> None:
    _, landed = beds
    pulls.merged(landed["before"], 1)
    pulls.merged(landed["now"], 2)

    data = compared()

    assert models(data) == {"model-b": 1, "model-c": 1}
    assert models(data["compare"]) == {"model-a": 1}
    # neither the numbered one, nor the one between the windows, nor the one before them
    assert sorted(pulls.commits()) == sorted([landed["before"], landed["now"]])
    assert data["coverage"]["without_number"]["found"] == 1
    assert data["compare"]["coverage"]["without_number"]["found"] == 1
    pulls.asked.clear()
    assert models(compared()) == models(data) and pulls.asked == []


def test_an_offline_comparison_finishes_and_counts_the_gap_in_each_window(
    beds: tuple[Bench, dict[str, str]], pulls: Pulls
) -> None:
    pulls.down = "no network"

    data = compared()

    assert models(data) == {"model-c": 1, "unknown": 1}
    for window in (data, data["compare"]):
        assert reasons(window["coverage"]["without_number"]) == {"not_asked": 1}
    (warning,) = [w for w in data["warnings"] if "no network" in w]
    assert warning.startswith("2 ")


def test_a_comparison_leaves_an_ambiguous_number_unknown(
    beds: tuple[Bench, dict[str, str]], pulls: Pulls
) -> None:
    _, landed = beds
    pulls.merged(landed["now"], 3)  # the numbered change's own subject carries it
    pulls.tied[landed["before"]] = [(1, "f" * 40)]

    data = compared()

    assert models(data) == {"unknown": 2} and models(data["compare"]) == {"unknown": 1}
    assert reasons(data["coverage"]["without_number"]) == {"ambiguous": 1}
    assert reasons(data["compare"]["coverage"]["without_number"]) == {"no_pull_request": 1}


def test_a_comparisons_fleet_change_is_its_trailers_and_asks_nothing(
    beds: tuple[Bench, dict[str, str]], pulls: Pulls
) -> None:
    from botcore.commands.skill_usage.triggers import SESSION_TRAILER, session_tag

    bench, landed = beds
    cell, _ = _commit(
        bench.checkout, {"packages/beds/src/cell.ts": "1\n"},
        f"feat(beds): by a cell\n\n{SESSION_TRAILER}: {session_tag('s-1')}\n",
        day(1, 10),
    )  # fmt: skip

    data = compared()

    assert models(data) == {"model-a": 1, "model-c": 1, "unknown": 1}
    assert cell not in pulls.commits() and landed["now"] in pulls.commits()


def test_a_report_of_one_period_asks_github_nothing(
    beds: tuple[Bench, dict[str, str]], pulls: Pulls
) -> None:
    pulls.down = "a request was made"
    data = ok(report_cmd(days=7))
    assert "without_number" not in data["coverage"]


def test_overlapping_windows_ask_for_a_shared_commit_once(
    beds: tuple[Bench, dict[str, str]], pulls: Pulls
) -> None:
    _, landed = beds
    ok(report_cmd(days=7, compare_ending_days_ago=1))
    assert pulls.commits() == [landed["now"]]
