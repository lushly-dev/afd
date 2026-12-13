"""Pull-request merge, queue enqueue, cancellation, and revert orchestration for Gateway."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from afd import CommandResult, success

from botcore_factory.gateway import claim_makers, service_security_reviews
from botcore_factory.gateway import claims as claim_rules
from botcore_factory.gateway.claims import IN_PROGRESS, Claim, Release
from botcore_factory.gateway.github import (
    AlreadyMergeable,
    GitHubRefused,
    HeadMoved,
    MergeMethodNotAllowed,
)

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway, Refusal


def pr_merge(
    gw: Gateway,
    repo: str,
    number: int,
    head: str,
    cancel: bool,
    *,
    enqueue_only: bool = False,
    allowed_closes: list[int] | None = None,
) -> CommandResult[Any]:
    from botcore_factory.gateway.service import refuse

    gw.repo(repo)
    pull = gw.pull_or_refuse(repo, number)
    state = gw.pull_state(pull)
    if state == "merged":
        cleaned = False if cancel else _release_on_merge(gw, repo, pull, spend=True)
        return success(
            {
                "state": "merged",
                "autoMerge": False,
                "changed": cleaned,
                # A cancel answers dequeued whatever it found, so its callers read one shape.
                **({"dequeued": False} if cancel else {}),
            },
            reasoning=(
                f"Finished releasing claims for merged pull request {number}"
                if cleaned
                else f"Pull request {number} already merged"
            ),
        )
    if state == "closed":
        raise refuse(
            "PR_CLOSED",
            f"Pull request {number} is closed without merging",
            "Call pr-status; reopen it on GitHub, or open a new one with pr-open",
            number=number,
        )
    if cancel:
        return _cancel(gw, repo, pull)
    if pull["head"] != head:
        raise refuse(
            "HEAD_MOVED",
            f"Pull request {number}'s head is {pull['head']}, not {head}",
            "The branch moved: validate its current head, record it, and merge that head",
            head=pull["head"],
        )
    return _merge(gw, repo, pull, enqueue_only=enqueue_only, allowed_closes=allowed_closes)


def pr_dequeue(gw: Gateway, repo: str, number: int, head: str) -> CommandResult[Any]:
    """Take a pull request out of the merge queue, or turn its auto-merge off, bound to the
    head the caller read (#4047). The foreman's route serves this and not ``pr-merge``: its
    only GitHub writes are ``disable_auto_merge`` and ``dequeue_pull`` (``_cancel``), so it
    can never merge or enqueue, and a merged pull request is reported without the claim
    cleanup ``pr-merge`` runs.

    The head is compared first, whatever the state, and again before ``_cancel``'s second
    write. GitHub's dequeue and auto-merge mutations take no head, so the binding is the
    gateway's own check: a push from outside the gateway between the read and the write can
    still be cancelled, which stops a merge and never makes one. A queued pull request's
    branch is locked, so its head cannot move while it is queued."""
    from botcore_factory.gateway.service import refuse

    gw.repo(repo)
    pull = gw.pull_or_refuse(repo, number)
    if pull["head"] != head:
        raise _head_moved(number, pull["head"], head)
    state = gw.pull_state(pull)
    if state == "merged":
        return success(
            {"state": "merged", "autoMerge": False, "changed": False, "dequeued": False},
            reasoning=f"Pull request {number} already merged",
        )
    if state == "closed":
        raise refuse(
            "PR_CLOSED",
            f"Pull request {number} is closed without merging",
            "Nothing needs taking out: a closed pull request is not in the merge queue. "
            "Call pr-status to confirm",
            number=number,
        )
    return _cancel(gw, repo, pull, command="pr-dequeue", head=head)


def _head_moved(number: int, current: str, given: str, **details: Any) -> Refusal:
    from botcore_factory.gateway.service import refuse

    return refuse(
        "HEAD_MOVED",
        f"Pull request {number}'s head is {current}, not {given}",
        "The branch moved: call pr-status, check the new head is the one to take out, "
        "and call pr-dequeue with it",
        head=current,
        **details,
    )


def _cancel(
    gw: Gateway,
    repo: str,
    pull: dict[str, Any],
    *,
    command: str = "pr-merge",
    head: str | None = None,
) -> CommandResult[Any]:
    """Turn auto-merge off and take the pull request out of the merge queue, then say what
    GitHub shows, never what was asked: auto-merge can become a queue entry between the
    read and the write, so it is read again and cancelled once more before answering.
    Turning auto-merge off leaves a queued pull request in the queue (#2809), so a queued
    one is dequeued too, and the answer's ``dequeued`` records which of the two ran.
    ``command`` is the caller's (``pr-merge`` with cancel, or ``pr-dequeue``): it is what the
    write budget counts and what a refusal says to call again. With ``head`` (pr-dequeue),
    a read that shows another head is refused HEAD_MOVED before any further write."""
    from botcore_factory.gateway.service import refuse

    again = "pr-merge with cancel" if command == "pr-merge" else command
    number = pull["number"]
    changed = dequeued = disabled = False
    refused = ""  # What GitHub said when it would not turn auto-merge off.
    for _ in range(2):
        queued_now = bool((pull.get("mergeQueue") or {}).get("queued"))
        if not pull.get("autoMerge") and not queued_now:
            break
        if head is not None and pull["head"] != head:
            raise _head_moved(number, pull["head"], head, changed=changed, dequeued=dequeued)
        if not changed:
            gw.spend(command)
        changed = True
        if pull.get("autoMerge"):
            # Refused when it is no longer set (it became a queue entry): the next read
            # says whether that was why. Any other refusal is reported below.
            try:
                gw.github.disable_auto_merge(repo, number)
                disabled = True
            except GitHubRefused as exc:
                refused = exc.message
        if queued_now:
            gw.github.dequeue_pull(repo, number)
            dequeued = True
        pull = gw.pull_or_refuse(repo, number)
    state = gw.pull_state(pull)
    if state == "merged":
        return success(
            {"state": "merged", "autoMerge": False, "changed": False, "dequeued": dequeued},
            reasoning=f"Pull request {number} merged before it could be cancelled",
        )
    queue = queued(pull, changed=changed).get("mergeQueue")
    data: dict[str, Any] = {
        "state": state,
        "autoMerge": bool(pull.get("autoMerge")),
        "changed": changed,
        "dequeued": dequeued,
        **({"mergeQueue": queue} if queue else {}),
    }
    if data["autoMerge"] or (queue or {}).get("queued"):
        # GitHub's refusal explains it only while auto-merge is what is still set.
        if refused and data["autoMerge"]:
            raise refuse(
                "STILL_QUEUED",
                f"Pull request {number} is still set to merge: GitHub refused to turn "
                f"auto-merge off ({refused})",
                "Read GitHub's answer: a permission the gateway lacks is the owner's to "
                f"grant; otherwise call pr-status, then {again} again",
                number=number,
                refused=refused,
                dequeued=dequeued,
            )
        raise refuse(
            "STILL_QUEUED",
            f"Pull request {number} is still set to merge after cancelling twice",
            f"Call pr-status, then {again} again; GitHub may be re-queueing it",
            number=number,
            dequeued=dequeued,
            **({"refused": refused} if refused else {}),
        )
    done = [  # In the order they ran.
        *(["turned auto-merge off"] if disabled else []),
        *(["took it out of the merge queue"] if dequeued else []),
    ]
    if done:
        reasoning = f"Pull request {number}: {' and '.join(done)}"
    else:
        was = "is no longer" if changed else "was not"
        reasoning = f"Pull request {number} {was} set to merge"
    return success(data, reasoning=reasoning)


def _check_closing_refs(pull: dict[str, Any], allowed_closes: list[int] | None) -> None:
    """Refuse unlisted, cross-repository, or truncated closing links on the fresh pre-merge read
    (#4682)."""
    from botcore_factory.gateway.service import refuse

    foreign = list(pull.get("foreignCloses") or [])
    truncated = bool(pull.get("closesTruncated"))
    extra = (
        [n for n in (pull.get("closes") or []) if n not in set(allowed_closes)]
        if allowed_closes is not None
        else []
    )
    if not (extra or foreign or truncated):
        return
    parts: list[str] = []
    if extra:
        parts.append(", ".join(f"#{n}" for n in extra))
    if foreign:
        parts.append(", ".join(str(ref) for ref in foreign))
    if truncated:
        parts.append("more than 20 linked closing references")
    raise refuse(
        "UNLISTED_CLOSING_REF",
        f"Pull request {pull['number']} links closing reference(s) not listed on the queue entry "
        f"({'; '.join(parts)})",
        "Unlink the unlisted closing references from the pull request before merging",
        number=pull["number"],
    )


def _merge(
    gw: Gateway,
    repo: str,
    pull: dict[str, Any],
    *,
    enqueue_only: bool = False,
    allowed_closes: list[int] | None = None,
) -> CommandResult[Any]:
    from botcore_factory.gateway.service import refuse

    number, head = pull["number"], pull["head"]
    if not gw.validated(repo, head):
        raise refuse(
            "VALIDATION_MISSING",
            f"No passed validation is recorded for {head}",
            "Validate this head in the lane and record it with verification-record, then merge",
            head=head,
        )
    service_security_reviews.check_security_review_admission(gw, repo, head, pull.get("branch"))
    _check_closing_refs(pull, allowed_closes)
    gw.claim_lost(repo, pull.get("closes", []), pull.get("branch"))
    if not gw.config.required_check.required_on_main:
        raise refuse(
            "CHECK_NOT_REQUIRED",
            f"{gw.config.required_check.name} is not required on main, so auto-merge "
            "would not wait for it",
            "Ask the owner to require the check in main's branch protection",
        )
    if pull.get("mergeable") == "CONFLICTING":
        raise refuse(
            "NOT_MERGEABLE",
            f"Pull request {number} conflicts with main",
            "Merge main into the branch, validate again and push the new head",
        )
    queue = pull.get("mergeQueue") or {}
    if queue.get("queued") or (not enqueue_only and pull.get("autoMerge")):
        where = "in the merge queue" if queue.get("queued") else "queued to merge"
        return success(
            queued(pull, changed=False),
            reasoning=f"Pull request {number} is already {where}",
        )
    if enqueue_only:
        if not queue.get("required"):
            raise refuse(
                "MERGE_QUEUE_NOT_ENABLED",
                f"Pull request {number}'s base does not require a merge queue",
                "Call pr-merge without enqueue_only to merge or enable auto-merge",
                number=number,
            )
        check = gw.required_check(repo, pull, strict=True)
        if check["state"] != "passed":
            raise refuse(
                "CHECKS_NOT_PASSED",
                f"Required check {check['name']} is {check['state']} on {head}; "
                "auto-merge was not enabled",
                "Wait for the required check to pass on this head, then enqueue again",
                number=number,
                head=head,
                check=check,
            )
        gw.spend("pr-merge")
        return _enqueue(gw, repo, pull, enqueue_only=True)
    gw.spend("pr-merge")
    if queue.get("required"):
        return _enqueue(gw, repo, pull)
    clean = pull.get("mergeable") == "MERGEABLE"
    if clean and gw.required_check(repo, pull)["state"] == "passed":
        return _merge_now(gw, repo, pull)
    method = gw.config.merge_method(repo)
    try:
        gw.github.enable_auto_merge(repo, number, head, method)
    except MergeMethodNotAllowed:
        raise _merge_method_refusal(repo, method) from None
    except HeadMoved as moved:
        raise refuse(
            "HEAD_MOVED",
            f"Pull request {number}'s head moved to {moved.head} before auto-merge was set",
            "The branch moved: validate its current head, record it, and merge that head",
            head=moved.head,
        ) from None
    except AlreadyMergeable:
        # GitHub settled mergeability after the read: nothing to wait for, so merge now.
        return _merge_now(gw, repo, pull)
    return success(
        {"state": "queued", "autoMerge": True, "changed": True},
        reasoning=f"Queued {number} to {method}-merge at {head[:12]} once its checks pass",
    )


def queued(pull: dict[str, Any], *, changed: bool) -> dict[str, Any]:
    """pr-merge's answer for a pull request GitHub holds to merge later: ``state`` is
    ``queued``. ``mergeQueue`` is there only where the base has a merge queue: ``queued``
    says whether the pull request is in it yet (``state`` and ``position`` as GitHub gives
    them) or waits on auto-merge to join it. The caller waits on pr-status."""
    data: dict[str, Any] = {
        "state": "queued",
        "autoMerge": bool(pull.get("autoMerge")),
        "changed": changed,
    }
    queue = pull.get("mergeQueue")
    if queue:
        data["mergeQueue"] = {
            key: queue[key]
            for key in ("required", "queued", "state", "position", "groupHead", "removed")
            if queue.get(key) is not None
        }
        data["mergeQueue"].setdefault("required", False)
        data["mergeQueue"].setdefault("queued", False)
    return data


def _enqueue(
    gw: Gateway, repo: str, pull: dict[str, Any], *, enqueue_only: bool = False
) -> CommandResult[Any]:
    """The base takes merges only through a merge queue, which refuses a direct merge.

    A pull request whose required check passed is added to the queue itself, bound to the
    head (``enqueuePullRequest``): GitHub answers a head that moved with an error and
    changes nothing, and sets no auto-merge. One whose check still runs gets auto-merge
    bound to the head (unless ``enqueue_only`` is set, which refuses instead of enabling
    auto-merge), which GitHub turns into a queue entry when its requirements pass;
    where GitHub answers that nothing is left to wait for, it is added to the queue. The
    queue merges by its own method (AFD's rebases), so the configured method matters only
    because GitHub refuses one the repository does not allow.
    """
    from botcore_factory.gateway.service import refuse

    number, head = pull["number"], pull["head"]
    method = gw.config.merge_method(repo)
    entry: dict[str, Any] | None = None  # GitHub's own answer to the enqueue, when one was made.
    try:
        if enqueue_only or gw.required_check(repo, pull)["state"] == "passed":
            entry = gw.github.enqueue_pull(repo, number, head)
        else:
            try:
                gw.github.enable_auto_merge(repo, number, head, method)
            except AlreadyMergeable:
                entry = gw.github.enqueue_pull(repo, number, head)
    except MergeMethodNotAllowed:
        raise _merge_method_refusal(repo, method) from None
    except HeadMoved as moved:
        raise refuse(
            "HEAD_MOVED",
            f"Pull request {number}'s head moved to {moved.head} before it was queued",
            "The branch moved: validate its current head, record it, and merge that head",
            head=moved.head,
        ) from None
    now = gw.pull_or_refuse(repo, number)
    state = gw.pull_state(now)
    if state == "merged":
        _release_on_merge(gw, repo, pull)
        return success(
            {"state": "merged", "autoMerge": False, "changed": True},
            reasoning=f"Merged {number} at {head[:12]}",
        )
    if state == "closed":
        raise refuse(
            "PR_CLOSED",
            f"Pull request {number} was closed as it was queued",
            "Call pr-status; reopen it on GitHub, or open a new one with pr-open",
            number=number,
        )
    data = queued(now, changed=True)
    queue = data.setdefault("mergeQueue", {"required": True, "queued": False})
    if entry is not None and not queue.get("queued"):
        # GitHub took it into the queue; the read after it trails or already shows it gone.
        # What GitHub answered is reported, and pr-status says what became of it.
        queue.update(queued=True, **{k: v for k, v in entry.items() if v is not None})
    if queue.get("queued"):
        said = f"Added {number} to the merge queue at {head[:12]}"
    elif data["autoMerge"]:
        said = f"Set {number} to join the merge queue at {head[:12]} once its checks pass"
    else:
        raise refuse(
            "NOT_QUEUED",
            f"GitHub took the request, but pull request {number} shows neither a queue "
            "entry nor auto-merge",
            "Call pr-status: if it is open and not queued, call pr-merge again",
            number=number,
        )
    return success(data, reasoning=f"{said}; pr-status says when it merged or left the queue")


def _merge_now(gw: Gateway, repo: str, pull: dict[str, Any]) -> CommandResult[Any]:
    from botcore_factory.gateway.service import refuse

    number, head = pull["number"], pull["head"]
    try:
        gw.github.merge_pull(repo, number, head, gw.config.merge_method(repo))
    except MergeMethodNotAllowed as refused:
        raise _merge_method_refusal(repo, refused.method) from None
    except HeadMoved as moved:
        raise refuse(
            "HEAD_MOVED",
            f"Pull request {number}'s head moved to {moved.head} during the merge",
            "The branch moved: validate its current head, record it, and merge that head",
            head=moved.head,
        ) from None
    _release_on_merge(gw, repo, pull)
    return success(
        {"state": "merged", "autoMerge": False, "changed": True},
        reasoning=f"Merged {number} at {head[:12]}",
    )


def _merge_method_refusal(repo: str, method: str) -> Refusal:
    from botcore_factory.gateway.service import refuse

    return refuse(
        "MERGE_METHOD_NOT_ALLOWED",
        f"{repo} does not allow {method} merges; nothing was merged",
        f"Set mergeMethods[{repo!r}] in the gateway's configuration to a method the "
        "repository allows (the only one, for a repository that allows one) and merge again",
        method=method,
    )


def _release_on_merge(gw: Gateway, repo: str, pull: dict[str, Any], *, spend: bool = False) -> bool:
    """Post the release comment (if still claimed) and drop ``status:in-progress`` for every
    issue this pull request closes. Idempotent, so retrying ``pr-merge`` after a partial write
    finishes any leftover label cleanup without re-posting the release comment."""
    branch = pull.get("branch")
    changed = False
    for number in pull.get("closes", []):
        record = gw.claim(repo, number)
        if isinstance(record, Claim) and record.branch == branch:
            if spend and not changed:
                gw.spend("pr-merge")
            changed = True
            reason = f"merged in #{pull['number']}"
            gw.github.add_comment(repo, number, claim_rules.release_body(record.holder(), reason))
            claim_makers.forget(gw, repo, number, record.holder())
            issue = gw.github.issue(repo, number)
            if issue is not None and IN_PROGRESS in issue.get("labels", []):
                gw.github.remove_label(repo, number, IN_PROGRESS)
        elif isinstance(record, Release) and record.branch == branch:
            claim_makers.forget(
                gw, repo, number, {"branch": record.branch, "machine": record.machine}
            )
            issue = gw.github.issue(repo, number)
            if issue is not None and IN_PROGRESS in issue.get("labels", []):
                if spend and not changed:
                    gw.spend("pr-merge")
                changed = True
                gw.github.remove_label(repo, number, IN_PROGRESS)
    return changed


def pr_revert(gw: Gateway, repo: str, numbers: list[int], reason: str) -> CommandResult[Any]:
    from botcore_factory.gateway.service import refuse

    gw.repo(repo)
    gw.text(reason=reason)
    pulls = gw.github.pulls(repo)
    targets = []
    for number in dict.fromkeys(numbers):
        pull = gw.pull_or_refuse(repo, number)
        if gw.pull_state(pull) != "merged":
            raise refuse(
                "NOT_MERGED",
                f"Pull request {number} never merged; nothing was reverted",
                "Call pr-status: only a merged pull request can be reverted",
                number=number,
            )
        targets.append(pull)
    rows = []
    for pull in targets:
        existing = next(
            (p for p in pulls if p.get("revertOf") == pull["number"] and p["state"] == "open"),
            None,
        )
        if existing:
            rows.append({"reverts": pull["number"], "number": existing["number"], "created": False})
            continue
        gw.spend("pr-revert")
        created = gw.github.create_revert(
            repo,
            pull["number"],
            f"Revert #{pull['number']}",
            f"Reverts #{pull['number']}.\n\n{reason}",
        )
        rows.append({"reverts": pull["number"], "number": created, "created": True})
    return success({"revertPrs": rows}, reasoning=f"{len(rows)} revert pull requests")
