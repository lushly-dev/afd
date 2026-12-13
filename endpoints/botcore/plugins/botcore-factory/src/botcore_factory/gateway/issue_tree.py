"""Issue types, parents and state: ``issue-create``, ``issue-set`` (G1, #2729) and
``issue-state`` (#4043).

``type`` is a type's name as the organization lists it (``Epic``), matched without regard to
case; ``parent`` is an issue's number in the same repository, open or closed. Both are checked
before anything is written, so a refusal leaves nothing behind. Filing with a ``parent`` is two
GitHub writes, so a retry its ``dedupe_key`` matches sets whichever of the two the issue still
lacks. GitHub's own limits (an issue as its own parent, a cycle, 100 sub-issues) come back as
``GITHUB_REFUSED``; triage's two levels stay the skill's rule.

A cell files only follow-ups to its own work: a flake it could not reproduce (``needs:repro``)
or a sub-issue, always under a ``dedupe_key`` so a retried cell never files twice.
"""

from __future__ import annotations

import difflib
from typing import Any

from afd import CommandResult, error, success

from botcore_factory.gateway import owner_holds
from botcore_factory.gateway.github import GitHubRefused, GitHubUnavailable
from botcore_factory.gateway.retained_scope import require_writable
from botcore_factory.gateway.service import DEDUPE, Gateway, Refusal, refuse, unkeyed

#: An ``issue-set`` input left out, which leaves that field as it is (``None`` clears it).
KEEP: Any = object()
#: The label that marks a cell's filing as a follow-up without a parent.
FOLLOW_UP_LABEL = "needs:repro"
#: The labels a cell's follow-up may carry.
FOLLOW_UP_LABEL_PREFIXES = ("needs:", "type:", "area:")
#: The prefix a cell's dedupe_key is filed under.
CELL_KEY_PREFIX = "cell:"


def follow_up_or_refuse(labels: list[str], parent: int | None, dedupe_key: str | None) -> None:
    """A cell's filing must be a keyed follow-up: a sub-issue or a ``needs:repro`` issue, with
    only the labels triage reads before it plans (never a status or an execution profile, which
    dispatch would act on)."""
    other = [label for label in labels if not label.startswith(FOLLOW_UP_LABEL_PREFIXES)]
    if other:
        raise refuse(
            "NOT_A_FOLLOW_UP",
            f"A cell files follow-ups without {', '.join(other)}",
            "Leave status, execution and priority to triage: pass only needs:, type: and area: "
            f"labels, with a dedupe_key and a parent or {FOLLOW_UP_LABEL}",
            labels=labels,
            parent=parent,
        )
    if dedupe_key and (parent is not None or FOLLOW_UP_LABEL in labels):
        return
    raise refuse(
        "NOT_A_FOLLOW_UP",
        "A cell files only follow-ups: a sub-issue (parent) or a needs:repro issue, with a "
        "dedupe_key",
        "Pass a dedupe_key (for example the branch and the failing step), and either parent "
        f"(your own issue) or the {FOLLOW_UP_LABEL} label; anything else is the foreman's to "
        "file",
        labels=labels,
        parent=parent,
    )


def known_type(gateway: Gateway, repo: str, name: str) -> str:
    """The organization's spelling of the type ``name``, or ``TYPE_UNKNOWN``."""
    offered = gateway.github.issue_types(repo)
    found = next((kind for kind in offered if kind.casefold() == name.casefold()), None)
    if found is not None:
        return found
    if not offered:
        suggestion = "This repository's organization defines no issue types: leave type out"
    else:
        meant = difflib.get_close_matches(name, offered, n=1, cutoff=0.5)
        listed = ", ".join(offered)
        suggestion = f"Use {meant[0]}; the types are {listed}" if meant else f"Use one of {listed}"
    raise refuse(
        "TYPE_UNKNOWN",
        f"{name} is not an issue type {repo}'s organization defines",
        suggestion + "; the gateway never creates one",
        type=name,
        types=offered,
    )


def parent_or_refuse(gateway: Gateway, repo: str, parent: int) -> None:
    if gateway.github.issue(repo, parent) is None:
        raise refuse(
            "PARENT_NOT_FOUND",
            f"{repo} has no issue {parent} to be the parent",
            "Pass the number of an issue in this repository, open or closed; a pull request "
            "cannot be a parent",
            parent=parent,
        )


def issue_create(  # noqa: PLR0913 - the command's inputs
    gateway: Gateway,
    repo: str,
    title: str,
    body: str,
    labels: list[str],
    dedupe_key: str | None,
    type: str | None = None,
    parent: int | None = None,
    *,
    follow_up_only: bool = False,
) -> CommandResult[Any]:
    gateway.repo(repo)
    if parent is not None:
        require_writable(gateway.state, repo, issues=[parent])
    owner_holds.owner_labels_or_refuse(gateway, labels, had=())
    if follow_up_only:
        follow_up_or_refuse(labels, parent, dedupe_key)
        # Its own namespace: a cell's retry finds only a cell's filing, never completing the
        # type or parent of an issue another route filed under the same key.
        dedupe_key = f"{CELL_KEY_PREFIX}{dedupe_key}"
    elif dedupe_key and dedupe_key.startswith(CELL_KEY_PREFIX):
        raise refuse(
            "VALIDATION_ERROR",
            f"A dedupe_key starting {CELL_KEY_PREFIX!r} is a cell's",
            "Choose a key without that prefix; cells' follow-ups are filed under it",
            dedupe_key=dedupe_key,
        )
    gateway.text(title=title, body=body, dedupe_key=dedupe_key)
    gateway.labels_known(repo, labels)
    kind = known_type(gateway, repo, type) if type is not None else None
    if parent is not None:
        parent_or_refuse(gateway, repo, parent)
    if dedupe_key:
        tag = f"<!-- {DEDUPE} {dedupe_key} -->"
        for issue in gateway.github.issues(repo):
            author = (issue.get("author") or {}).get("login")
            if issue["state"] == "open" and author == gateway.config.bot and tag in issue["body"]:
                return _complete(gateway, repo, issue["number"], kind, parent, dedupe_key)
        body = f"{body}\n\n{tag}"
    # Every write the filing makes is counted before the first, so the budget refuses it whole.
    gateway.spend("issue-create", 2 if parent is not None else 1)
    if dedupe_key:
        number = gateway.github.create_issue(repo, title, body, labels, kind)
    else:
        attach = (
            f", and if it is there, call issue-set with its number and parent {parent}"
            if parent is not None
            else ""
        )
        number = unkeyed(
            lambda: gateway.github.create_issue(repo, title, body, labels, kind),
            "the filing",
            "look for an open issue titled as this one before filing again, with a read that "
            f"passes details.search as one argument to `gh issue list --repo {repo} --state open "
            '--search` (in Windows PowerShell 5.1, write each double quote in it as \\")'
            f"{attach}",
            title=title,
            search=title_search(title),
        )
    if parent is not None:
        _attach(gateway, repo, number, parent, dedupe_key)
    return success(
        {"number": number, "created": True, "type": kind, "parent": parent},
        reasoning=f"Filed issue {number}" + (f" under {parent}" if parent is not None else ""),
    )


def title_search(title: str) -> str:
    """The search that finds an issue by its title as one phrase. It goes in the refusal's
    details, never into a command line: no quoting is safe in every shell an agent pastes into
    (PowerShell 5.1 drops a double quote it passes to a program). GitHub's search has no escape
    for a double quote inside a phrase, so one becomes a space, as does a line break. G4 retires
    `gh` for agents, and a gateway issue search replaces this read then."""
    return 'in:title "' + " ".join(title.replace('"', " ").splitlines()) + '"'


def _attach(gateway: Gateway, repo: str, number: int, parent: int, dedupe_key: str | None) -> None:
    """Make an issue already filed a sub-issue. A refusal or an outage names the issue left
    unattached. Repeating the call is safe only with a dedupe_key, which finds the issue and
    only attaches it; without one it would file a second issue, so the outage is then not
    retryable."""
    retry = (
        "repeat this issue-create with the same dedupe_key, which only attaches it, or "
        if dedupe_key
        else ""
    )
    try:
        gateway.github.add_sub_issue(repo, parent, number)
    except GitHubUnavailable as exc:
        raise Refusal(
            error(
                "GITHUB_UNAVAILABLE",
                f"Issue {number} is filed, but GitHub did not answer the attach to {parent}: {exc}",
                suggestion=f"Do not file a new issue: {retry}call issue-set with number "
                f"{number} and parent {parent}",
                retryable=bool(dedupe_key),
                details={"number": number, "parent": parent},
            )
        ) from None
    except GitHubRefused as exc:
        raise refuse(
            "GITHUB_REFUSED",
            f"Issue {number} is filed, but GitHub refused to make it a sub-issue of {parent}: "
            f"{exc.message}",
            f"Read GitHub's message; then call issue-set with number {number} and a parent "
            "GitHub accepts" + (", or repeat this issue-create with one" if dedupe_key else ""),
            number=number,
            parent=parent,
        ) from None


def _complete(  # noqa: PLR0913 - a retried filing's inputs
    gateway: Gateway,
    repo: str,
    number: int,
    kind: str | None,
    parent: int | None,
    dedupe_key: str,
) -> CommandResult[Any]:
    """A retried filing: set the type or parent the issue still lacks, then answer it."""
    require_writable(gateway.state, repo, issues=[number])
    issue = gateway.issue_or_refuse(repo, number)
    has_type, has_parent = issue.get("type"), issue.get("parent")
    set_type = kind is not None and has_type is None
    set_parent = parent is not None and has_parent is None
    if set_type or set_parent:
        gateway.spend("issue-create", int(set_type) + int(set_parent))
    # The attach first: it is the write GitHub may refuse, so a refusal changes nothing.
    if set_parent and parent is not None:
        _attach(gateway, repo, number, parent, dedupe_key)
        has_parent = parent
    if set_type:
        gateway.github.set_issue_type(repo, number, kind)
        has_type = kind
    finished = " and finished filing it" if set_type or set_parent else ""
    return success(
        {"number": number, "created": False, "type": has_type, "parent": has_parent},
        reasoning=f"Issue {number} is already open under {dedupe_key}{finished}",
    )


def _resolve_assignees(gateway: Gateway, raw: Any) -> list[str]:
    resolved: list[str] = []
    seen: set[str] = set()
    for login in [] if raw is None else list(raw):
        actual = gateway.config.owner if login == "@me" else str(login)
        gateway.text(assignee=actual)
        if actual.lower() not in seen:
            resolved.append(actual)
            seen.add(actual.lower())
    return resolved


def issue_set(  # noqa: PLR0913 - the command's inputs
    gateway: Gateway,
    repo: str,
    number: int,
    type: Any,
    parent: Any,
    assignees: Any = KEEP,
    add_assignees: Any = KEEP,
) -> CommandResult[Any]:
    """Change or clear an issue's type, parent or assignees; ``KEEP`` leaves a field as it is."""
    gateway.repo(repo)
    if isinstance(parent, int):
        require_writable(gateway.state, repo, issues=[parent])
    if type is KEEP and parent is KEEP and assignees is KEEP and add_assignees is KEEP:
        raise refuse(
            "VALIDATION_ERROR",
            "issue-set was given neither type, parent, assignees nor add_assignees",
            "Pass type (null clears it), parent (null detaches it), assignees (empty clears), "
            "add_assignees (additive), or a combination",
        )
    if assignees is not KEEP and add_assignees is not KEEP:
        raise refuse(
            "VALIDATION_ERROR",
            "issue-set cannot combine assignees and add_assignees in one call",
            "Pass assignees to replace the full list, or add_assignees to add without replacing",
        )
    require_writable(gateway.state, repo, issues=[number])
    issue = gateway.issue_or_refuse(repo, number)
    previous: dict[str, Any] = {"type": issue.get("type"), "parent": issue.get("parent")}
    kind = previous["type"] if type is KEEP else type
    if kind is not None and type is not KEEP:
        kind = known_type(gateway, repo, kind)
    above = previous["parent"] if parent is KEEP else parent
    if above is not None and parent is not KEEP:
        parent_or_refuse(gateway, repo, above)
    prev_assignees = list(issue.get("assignees", []))
    target_assignees = prev_assignees
    to_add: list[str] = []
    added_assignees: list[str] = []
    new_assignees = False
    new_add_assignees = False
    if assignees is not KEEP:
        target_assignees = _resolve_assignees(gateway, assignees)
        new_assignees = target_assignees != prev_assignees
        previous["assignees"] = prev_assignees
    elif add_assignees is not KEEP:
        requested_add = _resolve_assignees(gateway, add_assignees)
        prev_lower = {login.lower() for login in prev_assignees}
        to_add = [login for login in requested_add if login.lower() not in prev_lower]
        new_add_assignees = bool(to_add)
        previous["assignees"] = prev_assignees
        target_assignees = list(prev_assignees)
    new_type, new_parent = kind != previous["type"], above != previous["parent"]
    if new_parent and isinstance(previous["parent"], int):
        require_writable(gateway.state, repo, issues=[previous["parent"]])
    if new_parent and isinstance(previous["parent"], str) and above is not None:
        parent_repo, _, parent_id = previous["parent"].rpartition("#")
        require_writable(gateway.state, parent_repo, issues=[int(parent_id)])
    if new_parent and above is None and isinstance(previous["parent"], str):
        raise refuse(
            "PARENT_IN_OTHER_REPO",
            f"Issue {number}'s parent, {previous['parent']}, is in another repository",
            "Detach it on GitHub, or set a parent in this repository, which replaces it",
            parent=previous["parent"],
        )
    writes = int(new_type) + int(new_parent) + int(new_assignees) + int(new_add_assignees)
    if writes:
        gateway.spend("issue-set", writes)
    # The parent first: it is the write GitHub may refuse (a cycle, 100 sub-issues), so a
    # refusal leaves the type and assignees as they were too.
    if new_parent and above is not None:
        gateway.github.add_sub_issue(repo, above, number)  # Replaces the parent it had.
    elif new_parent and isinstance(previous["parent"], int):
        gateway.github.remove_sub_issue(repo, previous["parent"], number)
    if new_type:
        gateway.github.set_issue_type(repo, number, kind)
    if new_assignees:
        gateway.github.set_assignees(repo, number, target_assignees)
    elif new_add_assignees:
        target_assignees = gateway.github.add_assignees(repo, number, to_add)
        to_add_lower = {login.lower() for login in to_add}
        prev_lower = {login.lower() for login in prev_assignees}
        added_assignees = [
            login
            for login in target_assignees
            if login.lower() in to_add_lower and login.lower() not in prev_lower
        ]
    changed = new_type or new_parent or new_assignees or bool(added_assignees)
    data: dict[str, Any] = {
        "type": kind,
        "parent": above,
        "previous": previous,
        "changed": changed,
    }
    if assignees is not KEEP or add_assignees is not KEEP:
        data["assignees"] = target_assignees
    if add_assignees is not KEEP:
        data["addedAssignees"] = added_assignees
    return success(
        data,
        reasoning=f"Issue {number}: type {kind or 'none'}, parent {above or 'none'}"
        + (
            f", assignees {', '.join(target_assignees) or 'none'}"
            if (assignees is not KEEP or add_assignees is not KEEP)
            else ""
        )
        + ("" if changed else ", as it was"),
    )


def issue_state(
    gateway: Gateway, repo: str, number: int, state: str, reason: str | None
) -> CommandResult[Any]:
    """Close (with a reason) or reopen an issue; an issue already in ``state`` is left as it is."""
    gateway.repo(repo)
    if state == "closed" and reason is None:
        raise refuse(
            "VALIDATION_ERROR",
            "issue-state closing an issue needs a reason",
            "Pass reason: completed, not_planned or duplicate",
        )
    if state == "open" and reason is not None:
        raise refuse(
            "VALIDATION_ERROR",
            "issue-state takes a reason only to close an issue",
            "Leave reason out to reopen it",
        )
    require_writable(gateway.state, repo, issues=[number])
    issue = gateway.issue_or_refuse(repo, number)
    previous = issue.get("state")
    changed = previous != state
    if changed:
        gateway.spend("issue-state")
        gateway.github.set_issue_state(repo, number, state, reason)
    verb = "closed" if state == "closed" else "open"
    # An issue already in that state keeps the reason GitHub has, which no read here returns.
    return success(
        {
            "state": state,
            "reason": reason if changed else None,
            "previous": previous,
            "changed": changed,
        },
        reasoning=f"Issue {number} is {verb}"
        + (f" as {reason}" if changed and reason else "")
        + ("" if changed else ", as it was"),
    )
