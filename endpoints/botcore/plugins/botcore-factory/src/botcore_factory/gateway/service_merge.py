"""Pull-request merge, queue enqueue, cancellation, and revert orchestration for Gateway."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from afd import CommandResult, success

from botcore_factory.gateway import claim_commit, claim_makers, service_security_reviews
from botcore_factory.gateway import claims as claim_rules
from botcore_factory.gateway.claims import IN_PROGRESS, Claim, Release, iso
from botcore_factory.gateway.github import (
    AlreadyMergeable,
    GitHubRefused,
    GitHubUnavailable,
    HeadMoved,
    MergeMethodNotAllowed,
)
from botcore_factory.gateway.retained_scope import require_pull, require_writable
from botcore_factory.gateway.secrets import CLOSING_KEYWORD, ref_is_well_formed

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway, Refusal

RELEASED_MERGES_KEY = "releasedMerges"
PENDING_MERGES_KEY = "pendingMerges"
_MAX_RELEASED_MERGES = 500
_MAX_PENDING_MERGES = 500


def opened(
    gw: Gateway,
    number: int,
    created: bool,
    updated: bool,
    closes: list[int],
    *,
    draft: bool = False,
) -> dict[str, Any]:
    return {
        "number": number,
        "created": created,
        "updated": updated,
        "closes": closes,
        "author": gw.config.bot,
        "draft": draft,
    }


def pr_open(
    gw: Gateway,
    repo: str,
    branch: str,
    title: str,
    body: str,
    closes: list[int],
    base: str = "main",
    *,
    draft: bool = False,
) -> CommandResult[Any]:
    from botcore_factory.gateway.service import HEADS_PREFIX, refuse

    gw.repo(repo)
    require_writable(gw.state, repo, base)
    require_writable(gw.state, repo, branch, issues=closes)
    gw.text(branch=branch, base=base, title=title, body=body)
    if not ref_is_well_formed(f"{HEADS_PREFIX}{branch}"):
        raise refuse(
            "REF_NOT_ALLOWED",
            f"{branch} is not a well-formed branch name",
            "Pass the branch's name as git spells it, without '..', '//', '#', '%' or spaces",
            branch=branch,
        )
    if not ref_is_well_formed(f"{HEADS_PREFIX}{base}"):
        raise refuse(
            "REF_NOT_ALLOWED",
            f"{base} is not a well-formed base branch name",
            "Pass the base branch name as git spells it, without '..', '//', '#', '%' or spaces",
            base=base,
        )
    if CLOSING_KEYWORD.search(body):
        raise refuse(
            "CLOSING_KEYWORD_IN_BODY",
            "The body holds a closing keyword; the gateway writes those from closes[]",
            "Remove 'Closes #N' (and fixes, resolves) from the body and pass the issues in closes",
        )
    head = gw.github.ref(repo, f"{HEADS_PREFIX}{branch}")
    if head is None:
        raise refuse(
            "NO_BRANCH",
            f"{branch} is not on GitHub",
            "Push the branch first with branch-push, then call pr-open again",
        )
    require_writable(gw.state, repo, branch, head=head)
    gw.claim_lost(repo, closes, branch)
    full = body.rstrip() + "".join(f"\n\nCloses #{n}" for n in closes[:1])
    full += "".join(f"\nCloses #{n}" for n in closes[1:])
    existing = next(
        (
            p
            for p in gw.github.pulls(repo)
            if p.get("branch") == branch
            and p.get("base", "main") == base
            and gw.pull_state(p) == "open"
        ),
        None,
    )
    if existing is not None:
        require_pull(gw.state, repo, existing)
        if existing.get("author") != gw.config.bot:
            raise refuse(
                "NOT_GATEWAY_PR",
                f"Pull request {existing['number']} for {branch} was not opened by the gateway",
                "Ask the owner to close it or take it over; the gateway updates only the "
                "pull requests it opened",
                number=existing["number"],
            )
        changed = (existing.get("title"), existing.get("body")) != (title, full)
        readying = not draft and bool(existing.get("draft"))
        writes = int(changed) + int(readying)
        if writes:
            gw.spend("pr-open", writes)
        if changed:
            gw.github.update_pull(repo, existing["number"], title=title, body=full)
        if readying:
            gw.github.mark_ready(repo, existing["number"])
        is_draft = bool(existing.get("draft")) and not readying
        updated = changed or readying
        return success(
            opened(gw, existing["number"], False, updated, closes, draft=is_draft),
            reasoning=f"Pull request {existing['number']} "
            f"{'updated' if updated else 'already open'}",
        )
    gw.spend("pr-open")
    number = gw.github.create_pull(repo, branch, title, full, base=base, draft=draft)
    return success(
        opened(gw, number, True, False, closes, draft=draft), reasoning=f"Opened {number}"
    )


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
    require_pull(gw.state, repo, pull)
    state = gw.pull_state(pull)
    if state == "merged":
        cleaned = False if cancel else _finalize_merged_pull(gw, repo, pull, spend=True)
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
    require_pull(gw.state, repo, pull)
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
        require_pull(gw.state, repo, pull)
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
    require_pull(gw.state, repo, pull)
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
    _drop_pending_merge(gw, repo, number)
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
    _pending_room(gw, repo, number)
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
        _record_pending_merge(gw, repo, pull)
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
    # Persist claim snapshot and enqueue intent BEFORE the GitHub mutation so a failed read or
    # transport error after GitHub accepts auto-merge still reconciles later (#3471).
    _record_pending_merge(gw, repo, pull)
    try:
        gw.github.enable_auto_merge(repo, number, head, method)
    except MergeMethodNotAllowed:
        _drop_pending_merge(gw, repo, number)
        raise _merge_method_refusal(repo, method) from None
    except HeadMoved as moved:
        _drop_pending_merge(gw, repo, number)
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
    # Persist claim snapshot and enqueue intent BEFORE mutating GitHub so a failed post-enqueue
    # read cannot lose the watched PR (#3471).
    _record_pending_merge(gw, repo, pull)
    try:
        if enqueue_only or gw.required_check(repo, pull)["state"] == "passed":
            entry = gw.github.enqueue_pull(repo, number, head)
        else:
            try:
                gw.github.enable_auto_merge(repo, number, head, method)
            except AlreadyMergeable:
                entry = gw.github.enqueue_pull(repo, number, head)
    except MergeMethodNotAllowed:
        _drop_pending_merge(gw, repo, number)
        raise _merge_method_refusal(repo, method) from None
    except HeadMoved as moved:
        _drop_pending_merge(gw, repo, number)
        raise refuse(
            "HEAD_MOVED",
            f"Pull request {number}'s head moved to {moved.head} before it was queued",
            "The branch moved: validate its current head, record it, and merge that head",
            head=moved.head,
        ) from None
    now = gw.pull_or_refuse(repo, number)
    state = gw.pull_state(now)
    if state == "merged":
        _finalize_merged_pull(gw, repo, pull, spend=False)
        return success(
            {"state": "merged", "autoMerge": False, "changed": True},
            reasoning=f"Merged {number} at {head[:12]}",
        )
    if state == "closed":
        _drop_pending_merge(gw, repo, number)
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
        _drop_pending_merge(gw, repo, number)
        raise _merge_method_refusal(repo, refused.method) from None
    except HeadMoved as moved:
        _drop_pending_merge(gw, repo, number)
        raise refuse(
            "HEAD_MOVED",
            f"Pull request {number}'s head moved to {moved.head} during the merge",
            "The branch moved: validate its current head, record it, and merge that head",
            head=moved.head,
        ) from None
    _release_on_merge(gw, repo, pull)
    _drop_pending_merge(gw, repo, number)
    _mark_merge_released(gw, repo, number)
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
    merged_at = claim_rules.parse_time(pull.get("mergedAt"))
    require_pull(gw.state, repo, pull)
    claim_commit.clear_pending(gw, repo, set(pull.get("closes", [])))
    merge_reason = f"merged in #{pull['number']}"
    changed = False
    for number in pull.get("closes", []):
        record = gw.claim(repo, number)
        issue = gw.github.issue(repo, number) if isinstance(record, (Claim, Release)) else None
        if isinstance(record, Claim) and record.branch == branch:
            # Preserve a newer claim placed after merge on a reopened (open) issue even if
            # releasedMerges evicted this PR; a closed issue still finishes merge cleanup.
            if (
                merged_at is not None
                and record.at > merged_at
                and issue is not None
                and issue.get("state") == "open"
            ):
                continue
            if spend and not changed:
                gw.spend("pr-merge")
            changed = True
            claim_makers.releasing(gw, repo, number)
            gw.github.add_comment(
                repo, number, claim_rules.release_body(record.holder(), merge_reason)
            )
            claim_makers.forget(gw, repo, number, record.holder())
            if issue is not None and IN_PROGRESS in issue.get("labels", []):
                gw.github.remove_label(repo, number, IN_PROGRESS)
        elif isinstance(record, Release) and record.branch == branch:
            if merged_at is not None and record.at > merged_at and record.reason != merge_reason:
                continue
            claim_makers.forget(
                gw, repo, number, {"branch": record.branch, "machine": record.machine}
            )
            if issue is not None and IN_PROGRESS in issue.get("labels", []):
                if spend and not changed:
                    gw.spend("pr-merge")
                changed = True
                gw.github.remove_label(repo, number, IN_PROGRESS)
    return changed


def _merge_release_key(repo: str, number: int) -> str:
    return f"{repo.lower()}#{int(number)}"


def _mark_merge_released(gw: Gateway, repo: str, number: int) -> None:
    key = _merge_release_key(repo, number)
    with gw.state.lock:
        seen = dict(gw.state.get(RELEASED_MERGES_KEY, {}))
        seen.pop(key, None)
        seen[key] = True
        while len(seen) > _MAX_RELEASED_MERGES:
            seen.pop(next(iter(seen)))
        gw.state.put(RELEASED_MERGES_KEY, seen)


def _drop_pending_merge(gw: Gateway, repo: str, number: int) -> None:
    key = _merge_release_key(repo, number)
    with gw.state.lock:
        pending = dict(gw.state.get(PENDING_MERGES_KEY, {}))
        if key in pending:
            require_pull(gw.state, repo, pending[key])
        if pending.pop(key, None) is not None:
            gw.state.put(PENDING_MERGES_KEY, pending)


def _pending_room(gw: Gateway, repo: str, number: int) -> dict[str, Any]:
    """Plan evictions under the command lock, before enqueueing or replacing evidence."""
    from botcore_factory.gateway.service import Refusal

    key = _merge_release_key(repo, number)
    pending = dict(gw.state.get(PENDING_MERGES_KEY, {}))
    if key in pending:
        require_pull(gw.state, repo, pending.pop(key))
    for old, prior in list(pending.items()):
        if len(pending) < _MAX_PENDING_MERGES:
            break
        try:
            require_pull(gw.state, prior["repo"], prior)
        except Refusal:
            continue
        del pending[old]
    if len(pending) >= _MAX_PENDING_MERGES:
        from botcore_factory.gateway.service import refuse

        raise refuse(
            "SCOPE_PROTECTED",
            "Retained work occupies the merge journal",
            "Reconcile pending merges before accepting another pull request",
        )
    return pending


def _record_pending_merge(gw: Gateway, repo: str, pull: dict[str, Any]) -> None:
    """Record a gateway-queued PR, its validated head, and its closing issues' exact claim
    identities so an authorized worker can finalize release when GitHub lands it later (#3471)."""
    number = int(pull["number"])
    branch = str(pull.get("branch") or "")
    head = str(pull.get("head") or "")
    closes = [int(n) for n in (pull.get("closes") or [])]
    claims_snapshot: dict[str, dict[str, str]] = {}
    for issue_num in closes:
        record = gw.claim(repo, issue_num)
        if isinstance(record, Claim) and record.branch == branch:
            claims_snapshot[str(issue_num)] = {
                "branch": record.branch,
                "machine": record.machine,
                "at": iso(record.at),
            }
    key = _merge_release_key(repo, number)
    with gw.state.lock:
        pending = _pending_room(gw, repo, number)
        pending[key] = {
            "repo": repo,
            "number": number,
            "head": head,
            "branch": branch,
            "base": pull.get("base"),
            "closes": closes,
            "claims": claims_snapshot,
            "recordedAt": iso(gw.now()),
        }
        gw.state.put(PENDING_MERGES_KEY, pending)


def pending_merge_numbers(gw: Gateway, repo: str) -> list[int]:
    """PR numbers currently watched as gateway-queued merges for ``repo``."""
    target = repo.lower()
    with gw.state.lock:
        pending = dict(gw.state.get(PENDING_MERGES_KEY, {}))
    numbers: list[int] = []
    for entry in pending.values():
        if isinstance(entry, dict) and str(entry.get("repo") or "").lower() == target:
            num = entry.get("number")
            if isinstance(num, int) and not isinstance(num, bool):
                numbers.append(num)
    return sorted(set(numbers))


def _release_recorded_claims(
    gw: Gateway,
    repo: str,
    number: int,
    recorded_claims: dict[str, Any],
    *,
    spend: bool = False,
) -> bool:
    """Release only the exact claims captured when this PR was queued, never touching a newer
    claim placed after an issue was reopened."""
    changed = False
    for ident, info in recorded_claims.items():
        require_writable(
            gw.state,
            repo,
            info.get("branch") if isinstance(info, dict) else "",
            issues=[int(ident)],
        )
    for issue_str, expected in recorded_claims.items():
        if not isinstance(expected, dict):
            continue
        issue_num = int(issue_str)
        exp_branch = expected.get("branch")
        exp_machine = expected.get("machine")
        exp_at = expected.get("at")
        issue = gw.github.issue(repo, issue_num)
        if issue is None:
            continue
        standing, _, last_release = claim_rules.read_claims(
            issue_num,
            issue.get("comments", []),
            gw.config,
            gw.now(),
            closed_at=claim_rules.reopened_close_at(issue),
            void=claim_rules.void(gw.state),
        )
        matched = next(
            (
                c
                for c in standing
                if c.branch == exp_branch and c.machine == exp_machine and iso(c.at) == exp_at
            ),
            None,
        )
        if matched is not None:
            if spend and not changed:
                gw.spend("pr-merge")
            changed = True
            reason = f"merged in #{number}"
            claim_makers.releasing(gw, repo, issue_num)
            gw.github.add_comment(
                repo, issue_num, claim_rules.release_body(matched.holder(), reason)
            )
            claim_makers.forget(gw, repo, issue_num, matched.holder())
            if IN_PROGRESS in issue.get("labels", []):
                gw.github.remove_label(repo, issue_num, IN_PROGRESS)
        elif (
            not standing
            and last_release is not None
            and last_release.branch == exp_branch
            and last_release.machine == exp_machine
        ):
            claim_makers.forget(
                gw,
                repo,
                issue_num,
                {"branch": last_release.branch, "machine": last_release.machine},
            )
            if IN_PROGRESS in issue.get("labels", []):
                if spend and not changed:
                    gw.spend("pr-merge")
                changed = True
                gw.github.remove_label(repo, issue_num, IN_PROGRESS)
    return changed


def _finalize_merged_pull(
    gw: Gateway, repo: str, pull: dict[str, Any], *, spend: bool = False
) -> bool:
    """Shared finalizer for ``pr-merge`` cleanup on an already-merged PR: honors the completion
    marker ``releasedMerges`` and any exact claim snapshot in ``pendingMerges`` so lane cleanup
    can never release a newer claim on a reopened issue (#3471)."""
    number = int(pull["number"])
    key = _merge_release_key(repo, number)
    with gw.state.lock:
        if key in gw.state.get(RELEASED_MERGES_KEY, {}):
            _drop_pending_merge(gw, repo, number)
            return False
        current_pending = dict(gw.state.get(PENDING_MERGES_KEY, {}))
        live_entry = current_pending.get(key)
        if isinstance(live_entry, dict):
            require_pull(gw.state, repo, live_entry)
            expected_head = str(live_entry.get("head") or "")
            pull_head = str(pull.get("head") or "")
            changed = False
            if not expected_head or not pull_head or pull_head == expected_head:
                recorded_claims = live_entry.get("claims")
                if isinstance(recorded_claims, dict) and recorded_claims:
                    changed = _release_recorded_claims(
                        gw, repo, number, recorded_claims, spend=spend
                    )
            current_pending.pop(key, None)
            gw.state.put(PENDING_MERGES_KEY, current_pending)
            _mark_merge_released(gw, repo, number)
            return changed
        changed = _release_on_merge(gw, repo, pull, spend=spend)
        _mark_merge_released(gw, repo, number)
        return changed


def reconcile_pending_merges(
    gw: Gateway, repo: str, *, continue_on_error: bool = False
) -> list[int]:
    """Reconcile gateway-queued PRs in ``repo`` using conditional REST ``pull_rest`` probes and
    release their recorded claims under ``gw.state.lock`` once GitHub merges them (#3471).

    Authorized only for privileged routes (``lane`` or ``owner``); never called by ``gateway-wait``.
    """
    from botcore_factory.gateway.service import Refusal

    if gw.route not in ("lane", "owner"):
        return []
    target = repo.lower()
    with gw.state.lock:
        pending = dict(gw.state.get(PENDING_MERGES_KEY, {}))
    entries = [
        (key, dict(entry))
        for key, entry in pending.items()
        if isinstance(entry, dict) and str(entry.get("repo") or "").lower() == target
    ]
    finalized: list[int] = []
    for key, entry in entries:
        number = int(entry["number"])
        try:
            probed = gw.github.pull_rest(repo, number)
            if probed is None or probed.get("state") == "closed":
                _drop_pending_merge(gw, repo, number)
                continue
            if probed.get("state") != "merged":
                continue
            expected_head = str(entry.get("head") or "")
            probed_head = str(probed.get("head") or "")
            with gw.state.lock:
                current_pending = dict(gw.state.get(PENDING_MERGES_KEY, {}))
                live_entry = current_pending.get(key)
                if not isinstance(live_entry, dict):
                    continue
                require_pull(gw.state, repo, live_entry)
                already_released = key in gw.state.get(RELEASED_MERGES_KEY, {})
                if not already_released and (
                    not expected_head or not probed_head or probed_head == expected_head
                ):
                    recorded_claims = live_entry.get("claims")
                    if isinstance(recorded_claims, dict) and recorded_claims:
                        _release_recorded_claims(gw, repo, number, recorded_claims)
                current_pending.pop(key, None)
                gw.state.put(PENDING_MERGES_KEY, current_pending)
                _mark_merge_released(gw, repo, number)
                finalized.append(number)
        except Refusal as exc:
            if not exc.result.error or exc.result.error.code != "SCOPE_PROTECTED":
                raise
        except (GitHubUnavailable, GitHubRefused):
            if not continue_on_error:
                raise
    return finalized


def reconcile_pending_merges_safe(gw: Gateway, repo: str) -> list[int]:
    """Best-effort late-merge reconciliation: transient GitHub errors on one pending PR leave
    only that PR pending so independent merged PRs still finish cleanup."""
    return reconcile_pending_merges(gw, repo, continue_on_error=True)


def pr_revert(gw: Gateway, repo: str, numbers: list[int], reason: str) -> CommandResult[Any]:
    from botcore_factory.gateway.service import refuse

    gw.repo(repo)
    gw.text(reason=reason)
    pulls = gw.github.pulls(repo)
    targets = []
    for number in dict.fromkeys(numbers):
        pull = gw.pull_or_refuse(repo, number)
        require_pull(gw.state, repo, pull)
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
