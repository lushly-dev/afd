"""A pull request run's number, kept and found again (lushly-dev/afd#4186).

GitHub gives a workflow run its pull request in the run's `pull_requests` only while the pull
request's head branch exists, and here a branch is deleted minutes after its merge. Without the
number, a check's failures are grouped by run, so a failure on one push never pairs with the
pass on the next. So a run listed again keeps the number the record already has, an earlier
attempt takes its run's, and a pull request run still without one is looked up by its head
branch. The branch is used during the collection only: the record and the state keep none.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime

from botcore.commands.gate_outcome.github import (
    GitHub,
    NotFound,
    ServiceUnavailable,
    SourceUnreadable,
)
from botcore.commands.gate_outcome.record import Record, checked, parse_time

# The event whose runs are a pull request's head. A `pull_request_target` run is the base
# branch's, so its `head_branch` names no pull request
PR_EVENTS = ("pull_request",)
PAGE = 100


def head_of(run: dict, repo: str) -> str | None:
    """The `<owner>:<branch>` a pull request run came from, as `pulls?head=` takes it; None for
    any other run."""
    branch = run.get("head_branch")
    if run.get("event") not in PR_EVENTS or not isinstance(branch, str) or not branch:
        return None
    where = run.get("head_repository")
    owner = where.get("owner") if isinstance(where, dict) else None
    login = owner.get("login") if isinstance(owner, dict) else None
    return f"{login if isinstance(login, str) and login else repo.partition('/')[0]}:{branch}"


def open_at(pulls: list, created: datetime | None) -> int | None:
    """Of a branch's pull requests, the number of the one open when a run was created: opened
    before it and not closed before it. None when no one is, or more than one is (a branch used
    again while an older pull request was still open)."""
    if created is None:
        return None
    found = []
    for pull in pulls:
        if not isinstance(pull, dict) or type(pull.get("number")) is not int:
            continue
        opened, closed = parse_time(pull.get("created_at")), parse_time(pull.get("closed_at"))
        if opened is not None and opened <= created and (closed is None or created <= closed):
            found.append(pull["number"])
    return found[0] if len(found) == 1 else None


class PullNumbers:
    """One collection's pull request numbers: the runs written with none, by line id, with their
    head branch, and each branch's pull requests once asked for. Never saved."""

    def __init__(self, gh: GitHub, record: Record) -> None:
        self.gh, self.record = gh, record
        self.heads: dict[str, str] = {}
        self.pulls: dict[str, list] = {}

    def fill(self, line: dict, run: dict, *held: dict | None) -> dict:
        """The line with the pull request the record already gives the run, from `held` (the
        same attempt's line first, then another attempt's), where GitHub gave none this time.
        A pull request run still without one has its branch noted, for `find`."""
        if line["pr"] is not None:
            return line
        for known in held:
            if known is not None and known.get("pr") is not None:
                # the base only from the same attempt: another was tested on its own
                same = known.get("id") == line["id"]
                return {**line, "pr": known["pr"], "base": known.get("base") if same else None}
        head = head_of(run, self.gh.repo)
        if head is not None:
            self.heads[line["id"]] = head
        return line

    def left(self) -> list[tuple[dict, str]]:
        """The pull request runs written with no number whose branch this collection has not
        yet asked about, newest first."""
        found = [
            (line, head)
            for ident, head in self.heads.items()
            if (line := self.record.runs.get(ident)) is not None and line.get("pr") is None
        ]
        found.sort(key=lambda item: (item[0]["created"], item[0]["run"]), reverse=True)
        return found

    def find(self, write: Callable[[list[dict]], None], at: Callable[[], str]) -> None:
        """Find the pull request of each run left, from its head branch: one request for each
        branch, each pull request of it (`state=all`), and the one open when the run was
        created. Its base is left unknown: the pull request's base now is not the one the run
        was tested against."""
        for line, head in self.left():
            pulls = self.pulls.get(head)
            if pulls is None:
                try:
                    pulls = self.gh.get_list("pulls", state="all", head=head, per_page=PAGE)
                except (NotFound, SourceUnreadable):
                    # a branch GitHub will not answer for is one run without a number, never
                    # the end of the source; a latest attempt is asked again when its span is
                    # listed again (until it settles), an earlier one by a rebuild only
                    pulls = []
                except ServiceUnavailable as exc:
                    # its text names the endpoint, branch and all, and the source's `why`
                    # is shared: say what failed without it
                    kind = type(exc)
                    raise kind("GitHub did not answer for a branch's pull requests") from None
                self.pulls[head] = pulls
            self.heads.pop(line["id"], None)
            number = open_at(pulls, parse_time(line["created"]))
            if number is not None:
                found = checked({**line, "at": at(), "pr": number, "base": None})
                if found is not None:
                    write([found])
