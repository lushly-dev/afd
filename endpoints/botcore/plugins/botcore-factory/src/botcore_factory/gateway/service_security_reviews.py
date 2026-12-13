"""Lushly ``factory/security-review`` check publication, revocation and reconciliation (#4981).

Publishes a separate GitHub check run named ``factory/security-review`` for repositories in
``GatewayConfig.security_review_repos`` (default ``lushly-dev/lushly``), leaving
``factory/review`` untouched.

Rules:
- Publish only on pushed ``refs/heads/<branch>`` commits, explicitly excluding queue refs and
  GitHub merge-group refs (``refs/heads/gh-readonly-queue/``).
- Success requires a valid passing review for the exact repo and branch with writer protections
  intact (#4365) and exactly one explicit passing ``lushly-security-auditor`` lane.
- Prefer a direct record for ``head``; carry only across proven clean merges of ``main``
  (``_merged_from``), stopping at the nearest controlling record for that branch so an older pass
  never overrides a newer failing or incomplete review. Refuse ambiguous/unverifiable provenance.
- Leave ordinary PRs without ``lushly-security-auditor`` and without prior green security checks
  unaffected (a missing check never proves review).
- Reconcile record replacement in ``review-record`` even without another push, invalidating prior
  successes on the direct head and every affected carried head. Persist a durable reconciliation
  request atomically with the replacement record, then stage all affected heads with monotonic
  generations and ``pending=True`` before calling GitHub so crashes, partial API errors,
  out-of-order writes, overlapping updates and restarts recover cleanly without allowing a stale
  green check to authorize admission.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from botcore_factory.gateway.claims import iso
from botcore_factory.gateway.github import GitHubRefused, GitHubUnavailable
from botcore_factory.gateway.retained_scope import require_writable, review_fences
from botcore_factory.gateway.reviews import (
    SECURITY_REVIEW,
    evaluate_security_review_checks,
    has_security_auditor_lane,
    parse_security_external_id,
    review_key,
    security_review_refusal,
)

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway
    from botcore_factory.gateway.state import GatewayState

_HEADS_PREFIX = "refs/heads/"
_MERGE_QUEUE_PREFIX = "refs/heads/gh-readonly-queue/"
_MERGE_QUEUE_BRANCH_PREFIX = "gh-readonly-queue/"
_STATE_KEY = "securityReviews"
_SEQ_KEY = "securityReviewSeq"
_QUEUE_KEY = "securityReviewReconcileQueue"
_MAX_SUPERSEDE_RETRIES = 4


def _same_branch(record: Any, branch: str) -> bool:
    return isinstance(record, dict) and record.get("branch") == branch


def _is_publishable_ref(ref: str) -> bool:
    return ref.startswith(_HEADS_PREFIX) and not ref.startswith(_MERGE_QUEUE_PREFIX)


def _is_publishable_branch(branch: str) -> bool:
    return bool(branch) and not branch.startswith(_MERGE_QUEUE_BRANCH_PREFIX)


def _entry_key(repo: str, head: str, branch: str) -> str:
    return f"{repo.lower()}@{head}@{branch}"


def _request_key(repo: str, branch: str, head: str) -> str:
    return f"{repo.lower()}:{branch}:{head}"


def _lookup_entry(
    tracked: dict[str, Any], repo: str, head: str, branch: str
) -> tuple[str, dict[str, Any] | None]:
    scoped = _entry_key(repo, head, branch)
    entry = tracked.get(scoped)
    if isinstance(entry, dict):
        return scoped, entry
    legacy_key = review_key(repo, head)
    legacy = tracked.get(legacy_key)
    if isinstance(legacy, dict) and legacy.get("branch") == branch:
        return legacy_key, legacy
    return scoped, None


def _other_branch_entries(
    tracked: dict[str, Any], repo: str, head: str, branch: str
) -> list[dict[str, Any]]:
    repo_lower = repo.lower()
    return [
        entry
        for entry in tracked.values()
        if isinstance(entry, dict)
        and str(entry.get("repo", "")).lower() == repo_lower
        and entry.get("head") == head
        and entry.get("branch") != branch
    ]


def _expected_app_id(gateway: Gateway) -> int | None:
    app = gateway.config.github_app
    if app is not None and app.app_id > 0:
        return app.app_id
    return None


def _own_security_runs(gateway: Gateway, runs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    app_id = _expected_app_id(gateway)
    matched = []
    for run in runs:
        if run.get("name") != SECURITY_REVIEW or run.get("app") != gateway.config.bot:
            continue
        if app_id is not None:
            run_app_id = run.get("appId")
            if isinstance(run_app_id, bool) or run_app_id != app_id:
                continue
        matched.append(run)
    return matched


def security_review_for(
    gateway: Gateway, repo: str, head: str, branch: str | None
) -> tuple[str, dict[str, Any] | None, str]:
    """The controlling review for ``factory/security-review`` on ``(repo, head, branch)``.

    Prefers a direct record for ``(repo, head)`` on ``branch``. If a direct record exists for
    ``head`` on another branch (or without a branch), returns ``None`` so another branch's
    record never authorizes this branch and no older ancestor can bypass it. Otherwise carries
    only across proven clean merges of ``main`` (``_merged_from``), stopping at the nearest
    record for ``branch`` so an older pass never overrides a newer failing or incomplete review.
    """
    if not isinstance(branch, str) or not _is_publishable_branch(branch):
        return head, None, ""
    reviews = gateway.state.get("reviews", {})
    direct = reviews.get(review_key(repo, head))
    if direct is not None:
        if _same_branch(direct, branch):
            return head, direct, ""
        return head, None, ""
    if gateway._merged_from is None:
        return head, None, ""
    try:
        chain = gateway._merged_from(
            repo, head, lambda commit: _same_branch(reviews.get(review_key(repo, commit)), branch)
        )
    except Exception:  # noqa: BLE001 - unverifiable provenance carries nothing
        return head, None, ""
    for commit in chain:
        carried = reviews.get(review_key(repo, commit))
        if _same_branch(carried, branch):
            return commit, carried, "a clean merge of main"
    return head, None, ""


def _desired_state(
    gateway: Gateway,
    repo: str,
    head: str,
    branch: str,
    *,
    had_prior: bool,
) -> dict[str, Any] | None:
    """Desired ``factory/security-review`` state for ``(repo, head, branch)``, or None when
    this head is ordinary work outside the security gate with no prior security check."""
    source_head, record, across = security_review_for(gateway, repo, head, branch)
    if record is not None:
        refused = security_review_refusal(
            record,
            source_head,
            branch,
            writers_required=gateway.config.writers.required,
        )
        if refused is None:
            summary = "pass (lushly-security-auditor)"
            if source_head != head:
                summary += f" (carried from {source_head} across {across})"
            return {
                "conclusion": "success",
                "summary": summary,
                "sourceHead": source_head,
                "carriedAcross": across,
            }
        if had_prior or has_security_auditor_lane(record.get("lanes")):
            prefix = "revoked: " if had_prior else ""
            summary = f"{prefix}{refused}"
            if source_head != head:
                summary += f" (controlling review {source_head}, carried across {across})"
            return {
                "conclusion": "failure",
                "summary": summary,
                "sourceHead": source_head,
                "carriedAcross": across,
            }
        return None
    if had_prior:
        return {
            "conclusion": "failure",
            "summary": "revoked: controlling security review record is missing or unverifiable",
            "sourceHead": head,
            "carriedAcross": "",
        }
    return None


def _build_staged_entry(
    gateway: Gateway,
    tracked: dict[str, Any],
    seq: int,
    repo: str,
    head: str,
    branch: str,
    desired: dict[str, Any],
    *,
    force_new_generation: bool = False,
) -> tuple[dict[str, Any], int, bool]:
    """Compute a staged entry in ``tracked`` without writing disk; returns
    ``(entry, seq, changed)``."""
    prev_key, prev = _lookup_entry(tracked, repo, head, branch)
    if (
        not force_new_generation
        and isinstance(prev, dict)
        and not prev.get("pending")
        and prev.get("branch") == branch
        and prev.get("sourceHead") == desired["sourceHead"]
        and prev.get("carriedAcross", "") == desired["carriedAcross"]
        and prev.get("desiredConclusion") == desired["conclusion"]
        and prev.get("desiredSummary") == desired["summary"]
        and prev.get("publishedConclusion") == desired["conclusion"]
    ):
        return dict(prev), seq, False
    next_seq = seq + 1
    entry: dict[str, Any] = {
        "repo": repo,
        "head": head,
        "branch": branch,
        "sourceHead": desired["sourceHead"],
        "carriedAcross": desired["carriedAcross"],
        "desiredConclusion": desired["conclusion"],
        "desiredSummary": desired["summary"],
        "desiredGeneration": next_seq,
        "publishedConclusion": prev.get("publishedConclusion") if isinstance(prev, dict) else None,
        "publishedGeneration": prev.get("publishedGeneration") if isinstance(prev, dict) else None,
        "pending": True,
        "lastError": None,
        "updatedAt": iso(gateway.now()),
    }
    scoped = _entry_key(repo, head, branch)
    if prev_key != scoped:
        tracked.pop(prev_key, None)
    tracked[scoped] = entry
    return dict(entry), next_seq, True


def protected_target(gateway: Gateway, repo: str, branch: str, head: str) -> str | None:
    from botcore_factory.gateway.service import Refusal

    try:
        require_writable(gateway.state, repo, branch, head=head)
    except Refusal:
        return "Retained scope, keep the requested check pending"
    return None


def _stage_desired(
    gateway: Gateway,
    repo: str,
    head: str,
    branch: str,
    desired: dict[str, Any],
    *,
    force_new_generation: bool = False,
) -> tuple[dict[str, Any], bool]:
    """Persist desired state with ``pending=True`` atomically under ``state.lock``."""
    with gateway.state.lock:
        tracked = dict(gateway.state.get(_STATE_KEY, {}))
        require_writable(gateway.state, repo, branch, head=head)
        seq = int(gateway.state.get(_SEQ_KEY, 0))
        entry, next_seq, changed = _build_staged_entry(
            gateway,
            tracked,
            seq,
            repo,
            head,
            branch,
            desired,
            force_new_generation=force_new_generation,
        )
        if changed:
            gateway.state.put_many({_STATE_KEY: tracked, _SEQ_KEY: next_seq})
        return entry, changed


def queued_reconcile_update(gateway: Gateway, repo: str, branch: str, head: str) -> dict[str, Any]:
    """Build a durable reconciliation queue update to persist atomically with ``review-record``."""
    if not gateway.config.publishes_security_review(repo) or not _is_publishable_branch(branch):
        return {}
    queue = dict(gateway.state.get(_QUEUE_KEY, {}))
    key = _request_key(repo, branch, head)
    if key in queue:
        # Coalescing must preserve the oldest request's position relative to fences.
        return {}
    queue[key] = {
        "repo": repo,
        "branch": branch,
        "head": head,
        "queuedAt": iso(gateway.now()),
    }
    if fences := review_fences(gateway.state, repo):
        queue[key]["afterFences"] = fences
    return {_QUEUE_KEY: queue}


def sync_security_review_entry(
    gateway: Gateway,
    repo: str,
    head: str,
    *,
    branch: str | None = None,
    expected_generation: int | None = None,
    republish_if_superseded: bool = True,
) -> tuple[dict[str, Any] | None, str | None]:
    """Publish the staged ``factory/security-review`` check run for ``(repo, head, branch)``.

    Refuses to publish a stale ``expected_generation`` when a newer generation has already been
    staged. If a newer generation arrives while ``create_check_run`` is in flight (out-of-order
    or overlapping update), leaves the entry pending and immediately re-publishes the latest
    generation so the newest verdict always wins on GitHub.

    Returns ``(published_check_or_None, error_message_or_None)``.
    """
    published: dict[str, Any] | None = None
    target_gen = expected_generation
    for _ in range(_MAX_SUPERSEDE_RETRIES):
        with gateway.state.lock:
            tracked = dict(gateway.state.get(_STATE_KEY, {}))
            key, entry = _resolve_sync_entry(tracked, repo, head, branch)
            if entry is None:
                return published, None
            current_gen = int(entry["desiredGeneration"])
            if target_gen is not None and current_gen > target_gen:
                if not republish_if_superseded:
                    return published, None
                target_gen = current_gen
            elif target_gen is None:
                target_gen = current_gen
            if not entry.get("pending") and entry.get("publishedGeneration") == target_gen:
                return published, None
            entry_branch = str(entry["branch"])
            if blocked := protected_target(gateway, repo, entry_branch, head):
                return published, blocked
            conclusion = str(entry["desiredConclusion"])
            summary = f"{entry['desiredSummary']} [gen={target_gen}]"
            external_id = f"{SECURITY_REVIEW}:{entry_branch}:{target_gen}"
        try:
            gateway.github.create_check_run(
                repo,
                head,
                {
                    "name": SECURITY_REVIEW,
                    "conclusion": conclusion,
                    "summary": summary,
                    "externalId": external_id,
                },
            )
        except (GitHubUnavailable, GitHubRefused) as exc:
            with gateway.state.lock:
                tracked = dict(gateway.state.get(_STATE_KEY, {}))
                current = tracked.get(key)
                if isinstance(current, dict):
                    tracked[key] = {
                        **current,
                        "pending": True,
                        "lastError": str(exc),
                        "updatedAt": iso(gateway.now()),
                    }
                    gateway.state.put(_STATE_KEY, tracked)
            return published, str(exc)
        published = {"name": SECURITY_REVIEW, "conclusion": conclusion}
        with gateway.state.lock:
            tracked = dict(gateway.state.get(_STATE_KEY, {}))
            current = tracked.get(key)
            if not isinstance(current, dict):
                return published, None
            latest_gen = int(current["desiredGeneration"])
            if latest_gen == target_gen:
                tracked[key] = {
                    **current,
                    "publishedConclusion": conclusion,
                    "publishedGeneration": target_gen,
                    "pending": False,
                    "lastError": None,
                    "updatedAt": iso(gateway.now()),
                }
                gateway.state.put(_STATE_KEY, tracked)
                return published, None
            # A newer generation arrived while our GitHub call was in flight: keep pending
            # and publish the newer generation so the stale check cannot remain latest.
            tracked[key] = {**current, "pending": True, "updatedAt": iso(gateway.now())}
            gateway.state.put(_STATE_KEY, tracked)
            if not republish_if_superseded:
                return published, None
            target_gen = latest_gen
    return published, "superseded repeatedly while publishing security review check"


def _resolve_sync_entry(
    tracked: dict[str, Any], repo: str, head: str, branch: str | None
) -> tuple[str, dict[str, Any] | None]:
    if branch:
        return _lookup_entry(tracked, repo, head, branch)
    repo_lower = repo.lower()
    matches = [
        (key, entry)
        for key, entry in tracked.items()
        if isinstance(entry, dict)
        and str(entry.get("repo", "")).lower() == repo_lower
        and entry.get("head") == head
    ]
    if len(matches) == 1:
        return matches[0]
    return review_key(repo, head), None


def _reconcile_already_matches(
    gateway: Gateway,
    existing_entry: dict[str, Any],
    existing_runs: list[dict[str, Any]],
    branch: str,
    desired: dict[str, Any],
) -> bool:
    if (
        existing_entry.get("branch") != branch
        or existing_entry.get("sourceHead") != desired["sourceHead"]
        or existing_entry.get("desiredConclusion") != desired["conclusion"]
    ):
        return False
    published_gen = existing_entry.get("publishedGeneration")
    if not isinstance(published_gen, int) or isinstance(published_gen, bool):
        return False
    verdict = evaluate_security_review_checks(
        existing_runs,
        expected_app=gateway.config.bot,
        expected_app_id=_expected_app_id(gateway),
        expected_branch=branch,
        expected_generation=published_gen,
    )
    if desired["conclusion"] == "success":
        return bool(verdict["authorized"])
    return (
        verdict["state"] == "failed"
        and verdict.get("conclusion") == desired["conclusion"]
        and verdict.get("generation") == published_gen
    )


def publish_security_review(
    gateway: Gateway,
    repo: str,
    head: str,
    *,
    ref: str,
    reconcile: bool = False,
) -> list[dict[str, Any]]:
    """Publish or reconcile ``factory/security-review`` on a pushed ``refs/heads/<branch>``."""
    if not gateway.config.publishes_security_review(repo) or not _is_publishable_ref(ref):
        return []
    branch = ref.removeprefix(_HEADS_PREFIX)
    tracked = gateway.state.get(_STATE_KEY, {})
    _key, existing_entry = _lookup_entry(tracked, repo, head, branch)
    had_prior = isinstance(existing_entry, dict)
    existing_runs: list[dict[str, Any]] | None = None
    if not had_prior and reconcile:
        existing_runs = _own_security_runs(gateway, gateway.github.check_runs(repo, head))
        had_prior = any(
            (parsed := parse_security_external_id(run.get("externalId"))) is None
            or parsed[0] == branch
            for run in existing_runs
        )
    desired = _desired_state(gateway, repo, head, branch, had_prior=had_prior)
    if desired is None:
        return []
    if reconcile and isinstance(existing_entry, dict) and not existing_entry.get("pending"):
        if existing_runs is None:
            existing_runs = _own_security_runs(gateway, gateway.github.check_runs(repo, head))
        if _reconcile_already_matches(gateway, existing_entry, existing_runs, branch, desired):
            return []
        force_new = True
    else:
        force_new = reconcile
    entry, _ = _stage_desired(gateway, repo, head, branch, desired, force_new_generation=force_new)
    published, _err = sync_security_review_entry(
        gateway, repo, head, branch=branch, expected_generation=int(entry["desiredGeneration"])
    )
    return [published] if published is not None else []


def _affected_heads(gateway: Gateway, repo: str, branch: str, head: str) -> list[tuple[str, str]]:
    return affected_targets(gateway.state, repo, branch, head)


def affected_targets(
    state: GatewayState, repo: str, branch: str, head: str
) -> list[tuple[str, str]]:
    """Every pushed head in ``repo`` whose ``factory/security-review`` may change when
    ``review-record`` writes ``(repo, branch, head)``: direct head, carried heads sourced from
    ``head``, tracked heads on ``branch``, and the currently pushed ``refs/heads/<branch>`` tip."""
    targets: set[tuple[str, str]] = set()
    tracked = state.get(_STATE_KEY, {})
    for entry in tracked.values():
        if not isinstance(entry, dict) or str(entry.get("repo", "")).lower() != repo.lower():
            continue
        entry_head = str(entry.get("head") or "")
        entry_branch = str(entry.get("branch") or "")
        if not entry_head or not _is_publishable_branch(entry_branch):
            continue
        if entry_head == head or entry.get("sourceHead") == head or entry_branch == branch:
            targets.add((entry_head, entry_branch))
    if _is_publishable_branch(branch):
        pushed = state.get("pushedRefs", {}).get(f"{repo}:{_HEADS_PREFIX}{branch}")
        pushed_head = pushed.get("head") if isinstance(pushed, dict) else pushed
        if isinstance(pushed_head, str) and pushed_head:
            targets.add((pushed_head, branch))
    return sorted(targets)


def _stage_all_affected(
    gateway: Gateway,
    repo: str,
    branch: str,
    head: str,
    *,
    clear_request_key: str | None = None,
) -> list[tuple[str, str, int]]:
    """Stage disjoint heads together. Retain the durable request until all can be staged."""
    staged: list[tuple[str, str, int]] = []
    with gateway.state.lock:
        if protected_target(gateway, repo, branch, head):
            return []
        targets = _affected_heads(gateway, repo, branch, head)
        tracked = dict(gateway.state.get(_STATE_KEY, {}))
        seq = int(gateway.state.get(_SEQ_KEY, 0))
        any_changed = False
        blocked = False
        for target_head, target_branch in targets:
            if protected_target(gateway, repo, target_branch, target_head):
                blocked = True
                continue
            _k, prev = _lookup_entry(tracked, repo, target_head, target_branch)
            had_prior = isinstance(prev, dict)
            desired = _desired_state(gateway, repo, target_head, target_branch, had_prior=had_prior)
            if desired is None:
                continue
            entry, seq, changed = _build_staged_entry(
                gateway, tracked, seq, repo, target_head, target_branch, desired
            )
            any_changed = any_changed or changed
            if changed or entry.get("pending"):
                staged.append((target_head, target_branch, int(entry["desiredGeneration"])))
        updates: dict[str, Any] = {}
        if any_changed:
            updates[_STATE_KEY] = tracked
            updates[_SEQ_KEY] = seq
        if clear_request_key is not None and not blocked:
            queue = dict(gateway.state.get(_QUEUE_KEY, {}))
            if clear_request_key in queue:
                queue.pop(clear_request_key, None)
                updates[_QUEUE_KEY] = queue
        if updates:
            gateway.state.put_many(updates)
    return staged


def reconcile_on_review_record(
    gateway: Gateway, repo: str, branch: str, head: str
) -> dict[str, Any]:
    """Reconcile ``factory/security-review`` after ``review-record`` replaces a review.

    Stages all desired state transitions atomically (clearing the durable reconciliation request
    in the same write) before making any GitHub calls, then syncs every affected head
    independently so a partial GitHub error on one head never blocks the remaining heads.
    """
    if not gateway.config.publishes_security_review(repo) or not _is_publishable_branch(branch):
        return {"reconciled": [], "pending": []}
    staged = _stage_all_affected(
        gateway,
        repo,
        branch,
        head,
        clear_request_key=_request_key(repo, branch, head),
    )
    reconciled: list[dict[str, Any]] = []
    pending: list[dict[str, Any]] = []
    for target_head, target_branch, gen in staged:
        published, err = sync_security_review_entry(
            gateway, repo, target_head, branch=target_branch, expected_generation=gen
        )
        if err is not None:
            pending.append({"head": target_head, "branch": target_branch, "error": err})
        elif published is not None:
            reconciled.append({"head": target_head, "branch": target_branch, **published})
    return {"reconciled": reconciled, "pending": pending}


def reconcile_pending_security_reviews(gateway: Gateway) -> dict[str, Any]:
    """Replay queued reconciliation requests and pending ``factory/security-review`` entries
    after a restart or outage.

    Drains any durable reconciliation requests persisted alongside ``review-record`` before
    replaying pending head entries, so a crash between review persistence and head staging can
    never leave revoked green checks unmarked. Errors on individual heads leave them pending
    without blocking recovery of other heads or crashing startup.
    """
    reconciled: list[dict[str, Any]] = []
    pending: list[dict[str, Any]] = []
    with gateway.state.lock:
        queued = list(dict(gateway.state.get(_QUEUE_KEY, {})).items())
    for req_key, req in queued:
        if not isinstance(req, dict):
            continue
        repo = str(req.get("repo") or "")
        branch = str(req.get("branch") or "")
        head = str(req.get("head") or "")
        if not repo or not head or not _is_publishable_branch(branch):
            continue
        if not gateway.config.publishes_security_review(repo):
            continue
        _stage_all_affected(gateway, repo, branch, head, clear_request_key=req_key)

    with gateway.state.lock:
        entries = [
            dict(entry)
            for entry in gateway.state.get(_STATE_KEY, {}).values()
            if isinstance(entry, dict) and entry.get("pending")
        ]
    for entry in entries:
        repo = str(entry.get("repo") or "")
        head = str(entry.get("head") or "")
        branch = str(entry.get("branch") or "")
        if (
            not repo
            or not head
            or not _is_publishable_branch(branch)
            or not gateway.config.publishes_security_review(repo)
        ):
            continue
        desired = _desired_state(gateway, repo, head, branch, had_prior=True)
        if desired is None:
            continue
        with gateway.state.lock:
            if blocked := protected_target(gateway, repo, branch, head):
                pending.append({"repo": repo, "head": head, "branch": branch, "error": blocked})
                continue
            staged, _ = _stage_desired(gateway, repo, head, branch, desired)
        published, err = sync_security_review_entry(
            gateway,
            repo,
            head,
            branch=branch,
            expected_generation=int(staged["desiredGeneration"]),
        )
        if err is not None:
            pending.append({"repo": repo, "head": head, "branch": branch, "error": err})
        elif published is not None:
            reconciled.append({"repo": repo, "head": head, "branch": branch, **published})
    return {"reconciled": reconciled, "pending": pending}


def _check_tracked_admission(
    gateway: Gateway, repo: str, head: str, branch: str, entry: dict[str, Any]
) -> None:
    from botcore_factory.gateway.service import refuse

    if entry.get("pending"):
        sync_security_review_entry(gateway, repo, head, branch=branch)
        _, entry_now = _lookup_entry(gateway.state.get(_STATE_KEY, {}), repo, head, branch)
        if not isinstance(entry_now, dict):
            raise refuse(
                "SECURITY_REVIEW_NOT_PASSED",
                f"{SECURITY_REVIEW} tracking state disappeared for {head}",
                "Reconcile review records and checks before merging",
                head=head,
            )
        entry = entry_now
    if entry.get("desiredConclusion") != "success":
        reason = entry.get("desiredSummary") or "security review was revoked or failed"
        raise refuse(
            "SECURITY_REVIEW_NOT_PASSED",
            f"{SECURITY_REVIEW} does not authorize {head}: {reason}",
            "Record a passing review with lushly-security-auditor and reconcile checks "
            "before merging",
            head=head,
            pending=bool(entry.get("pending")),
        )
    if entry.get("pending"):
        raise refuse(
            "SECURITY_REVIEW_NOT_PASSED",
            f"{SECURITY_REVIEW} refresh for {head} is still pending ({entry.get('lastError')})",
            "Wait for the security review check reconciliation to complete before merging",
            head=head,
            pending=True,
        )
    current_desired = _desired_state(gateway, repo, head, branch, had_prior=True)
    if current_desired is None or current_desired["conclusion"] != "success":
        raise refuse(
            "SECURITY_REVIEW_NOT_PASSED",
            f"{SECURITY_REVIEW} is no longer backed by a valid passing review for {head} on "
            f"{branch!r}",
            "Reconcile review records and checks before merging",
            head=head,
        )
    verdict = evaluate_security_review_checks(
        gateway.github.check_runs(repo, head),
        expected_app=gateway.config.bot,
        expected_app_id=_expected_app_id(gateway),
        expected_branch=branch,
        expected_generation=entry.get("publishedGeneration"),
        gateway_state=entry,
    )
    if not verdict["authorized"]:
        raise refuse(
            "SECURITY_REVIEW_NOT_PASSED",
            f"{SECURITY_REVIEW} on GitHub does not authorize {head} for {branch!r}: "
            f"{verdict['reason']}",
            "Wait for a completed, passing factory/security-review check run from the "
            "gateway App matching the current branch and generation before merging",
            head=head,
            state=verdict["state"],
        )


def check_security_review_admission(
    gateway: Gateway, repo: str, head: str, branch: str | None
) -> None:
    """Fail-closed gateway admission guard for ``pr-merge`` on security-review repos (#4981).

    Requires the PR branch to match both the controlling review record and the published check run,
    requires a completed authoritative check even when tracking is absent for an explicit security
    review, and refuses sibling PRs sharing one SHA with another branch's security review.
    Ordinary PRs with no tracked security-review state and no explicit security-auditor lane stay
    unaffected.
    """
    from botcore_factory.gateway.service import refuse

    if not gateway.config.publishes_security_review(repo):
        return
    tracked = gateway.state.get(_STATE_KEY, {})
    direct = gateway.state.get("reviews", {}).get(review_key(repo, head))
    if not isinstance(branch, str) or not branch:
        has_any_tracked = any(
            isinstance(e, dict)
            and str(e.get("repo", "")).lower() == repo.lower()
            and e.get("head") == head
            for e in tracked.values()
        )
        if has_any_tracked or (
            isinstance(direct, dict) and has_security_auditor_lane(direct.get("lanes"))
        ):
            raise refuse(
                "SECURITY_REVIEW_NOT_PASSED",
                f"{SECURITY_REVIEW} cannot authorize {head}: pull request branch is missing",
                "Verify the pull request head branch before merging",
                head=head,
            )
        return

    _, entry = _lookup_entry(tracked, repo, head, branch)
    if isinstance(entry, dict):
        _check_tracked_admission(gateway, repo, head, branch, entry)
        return

    # No tracked entry for this exact (repo, head, branch): first refuse sibling PRs sharing one
    # SHA with another branch's tracked or direct security review.
    if _other_branch_entries(tracked, repo, head, branch) or (
        isinstance(direct, dict)
        and direct.get("branch") != branch
        and has_security_auditor_lane(direct.get("lanes"))
    ):
        raise refuse(
            "SECURITY_REVIEW_NOT_PASSED",
            f"{SECURITY_REVIEW} for {head} belongs to another branch, not {branch!r}",
            "Record and publish lushly-security-auditor on this exact branch before merging",
            head=head,
        )

    source_head, record, _ = security_review_for(gateway, repo, head, branch)
    if record is not None and has_security_auditor_lane(record.get("lanes")):
        refused = security_review_refusal(
            record,
            source_head,
            branch,
            writers_required=gateway.config.writers.required,
        )
        if refused is not None:
            raise refuse(
                "SECURITY_REVIEW_NOT_PASSED",
                f"{SECURITY_REVIEW} does not authorize {head}: {refused}",
                "Record a passing review with lushly-security-auditor before merging",
                head=head,
            )
        verdict = evaluate_security_review_checks(
            gateway.github.check_runs(repo, head),
            expected_app=gateway.config.bot,
            expected_app_id=_expected_app_id(gateway),
            expected_branch=branch,
        )
        if not verdict["authorized"]:
            raise refuse(
                "SECURITY_REVIEW_NOT_PASSED",
                f"{SECURITY_REVIEW} on GitHub does not authorize {head} for {branch!r}: "
                f"{verdict['reason']}",
                "Wait for a completed, passing factory/security-review check run from the "
                "gateway App before merging",
                head=head,
                state=verdict["state"],
            )
