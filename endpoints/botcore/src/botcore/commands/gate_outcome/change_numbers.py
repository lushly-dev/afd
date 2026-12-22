"""The pull request of a merged change whose commit subject names none (lushly-dev/afd#5553, #5582).

A squash merge ends a commit's subject with ` (#n)`; a queue that rebases lands the commit as
written, often with no number. Three reports link a merged change to its session by that
number: `skill-usage-triggers`, `skill-usage-effect` and the comparison of
`gate-outcome-report`. For the commits of their windows without one, they ask GitHub here, with
the `main` source's own batched query (main.py), and take only the pull request whose merge
commit is that very commit: one that mentions the commit, or holds it among its own, is not its
pull request.

What is found does not change, so it is kept in `merged-by.json` in the repository's gate
outcome folder on this machine and not asked for again. What is not found is asked for the next
time. Nothing here fails a report: a commit left without a number has a reason, and `stopped`
says why GitHub was not asked for all of them.
"""

from __future__ import annotations

import json
import os
import re
import uuid
from collections import Counter
from collections.abc import Collection, Iterable
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path

from botcore.commands.gate_outcome import github
from botcore.commands.gate_outcome.github import GitHub, Stop
from botcore.commands.gate_outcome.main import BATCH, COMMIT_WEIGHT, ask, merging_pulls
from botcore.commands.gate_outcome.record import repo_folder, repo_parts, state_dir

CACHE_FILE = "merged-by.json"
MAX_REQUESTS = 50  # for one report: some 980 commits, and a later run asks for the rest
# Why a commit has no known pull request
NONE, AMBIGUOUS = "no_pull_request", "ambiguous"
INCOMPLETE, NOT_ASKED = "incomplete_answer", "not_asked"
REASONS = (NONE, AMBIGUOUS, INCOMPLETE, NOT_ASKED)
_SHA = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")


@dataclass
class ChangeNumbers:
    """What is known of the commits asked about."""

    numbers: dict[str, int] = field(default_factory=dict)  # commit -> its pull request
    unresolved: dict[str, str] = field(default_factory=dict)  # commit -> one of REASONS
    shared: set[int] = field(default_factory=set)  # numbers another change carries too
    stopped: str | None = None  # why GitHub was not asked for all of them

    def counts(self, commits: Iterable[str]) -> dict:
        """The report's count of those of `commits` that were asked about."""
        asked = [c for c in commits if c in self.numbers or c in self.unresolved]
        why = Counter(self.unresolved[c] for c in asked if c in self.unresolved)
        return {
            "changes": len(asked),
            "found": len(asked) - why.total(),
            "unresolved": why.total(),
            "unresolved_why": {reason: why[reason] for reason in REASONS},
            "stopped": self.stopped if why[NOT_ASKED] else None,
        }

    def warnings(self) -> list[str]:
        """What a later run may still find: a direct push or an ambiguous number is only
        counted, as asking again does not settle it."""
        why = Counter(self.unresolved.values())
        found = []
        if why[NOT_ASKED]:
            found.append(
                f"{why[NOT_ASKED]} merged changes name no pull request and GitHub could not be "
                f"asked for it ({self.stopped}), so they are linked to none"
            )
        if why[INCOMPLETE]:
            found.append(
                f"{why[INCOMPLETE]} merged changes name no pull request and GitHub's answer for "
                "them was incomplete, so they are linked to none"
            )
        return found


def _kept(path: Path) -> dict[str, int]:
    """The numbers found before. A file that cannot be read is as none: it is asked again."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    commits = data.get("commits") if isinstance(data, dict) else None
    return {
        sha: number
        for sha, number in (commits.items() if isinstance(commits, dict) else ())
        if _SHA.fullmatch(sha) and type(number) is int and number > 0
    }


def _keep(path: Path, found: dict[str, int]) -> None:
    """Add what was found. Two reports at once can lose one's additions, never damage the
    file; what is lost is asked for again."""
    data = {"version": 1, "commits": {**_kept(path), **found}}
    # a name of its own: a host runs two reports at once in one process
    temporary = path.with_name(f"{path.name}.{uuid.uuid4().hex}.tmp")
    try:  # a report does not fail because it could not save itself a request
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary.write_bytes((json.dumps(data, indent=1, sort_keys=True) + "\n").encode())
        os.replace(temporary, path)
    except OSError:
        with suppress(OSError):
            temporary.unlink()


def _read(node: object, sha: str) -> int | str:
    """The number of the pull request a commit was merged as, or why it is not known."""
    pulls = node.get("associatedPullRequests") if isinstance(node, dict) else None
    nodes = pulls.get("nodes") if isinstance(pulls, dict) else None
    if not isinstance(pulls, dict) or not isinstance(nodes, list):
        return INCOMPLETE
    numbers = {pull["number"] for pull in merging_pulls(node, sha)}
    if len(numbers) > 1:
        return AMBIGUOUS
    total = pulls.get("totalCount")
    if type(total) is not int or total > len(nodes) or not all(isinstance(n, dict) for n in nodes):
        return INCOMPLETE  # one not given may have merged as it
    return numbers.pop() if numbers else NONE


def _why(exc: Exception, limit: int) -> str:
    if not isinstance(exc, Stop):
        return str(exc)
    if exc.why == "allowance":
        return "the account's hourly GitHub allowance is down to half"
    return f"the report's limit of {limit} requests was reached; a later run asks for the rest"


def _look_up(repo: str, commits: list[str]) -> ChangeNumbers:
    out = ChangeNumbers()
    path = repo_folder(state_dir(), repo) / CACHE_FILE
    kept = _kept(path)
    out.numbers = {sha: kept[sha] for sha in commits if sha in kept}
    left = [sha for sha in commits if sha not in kept]
    gh, size = GitHub(repo, MAX_REQUESTS), BATCH // COMMIT_WEIGHT
    new: dict[str, int] = {}
    while left:
        batch = left[:size]
        try:
            held = ask(gh, repo, [], batch)
        except (Stop, github.ServiceUnavailable, github.SourceUnreadable, OSError) as exc:
            out.stopped = _why(exc, gh.limit)
            out.unresolved.update(dict.fromkeys(left, NOT_ASKED))
            break
        for sha in batch:
            found = _read(held.get(f"c{sha}"), sha)
            if isinstance(found, int):
                new[sha] = found
            else:
                out.unresolved[sha] = found
        left = left[size:]
    if new:
        _keep(path, new)
    out.numbers.update(new)
    return out


def find_numbers(
    repo: str | None, commits: Iterable[str], carried: Collection[int]
) -> ChangeNumbers:
    """The pull request each of `commits` was merged as: `repo` is the origin's `owner/name`,
    `commits` the report's own whose subjects have no number, and `carried` every number a
    subject on the branch has. A number found that another change carries is `shared`, neither's
    own, as when two subjects carry it."""
    wanted = list(dict.fromkeys(commits))
    if not wanted:
        return ChangeNumbers()
    if repo is None or repo_parts(repo) is None:
        return ChangeNumbers(
            unresolved=dict.fromkeys(wanted, NOT_ASKED),
            stopped="the checkout's origin names no GitHub repository",
        )
    out = _look_up(repo, wanted)
    times = Counter(out.numbers.values())
    out.shared = {number for number, count in times.items() if count > 1 or number in carried}
    for sha, number in list(out.numbers.items()):
        if number in out.shared:
            del out.numbers[sha]
            out.unresolved[sha] = AMBIGUOUS
    return out
