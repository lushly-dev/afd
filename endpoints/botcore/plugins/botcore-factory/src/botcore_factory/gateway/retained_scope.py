"""Gateway exclusion for retained assignments. No production authority is installed.

The exclusive authority supplies the exact independently verified binding and accounts
for earlier effects. Writer exclusion alone never establishes a completed lane hold.
"""

from __future__ import annotations

import re
from contextlib import AbstractContextManager
from copy import deepcopy
from dataclasses import dataclass
from typing import Any, Protocol

from botcore_factory.gateway.admission import parse_time_ns, strict_equal
from botcore_factory.gateway.state import GatewayState

KEY = "retainedScopes"
HISTORY = "resumedScopes"


@dataclass(frozen=True)
class Observation:
    """Trusted, non-secret operation and the result of reconciling all prior effects."""

    operation: dict[str, Any]
    drained: bool | None
    now: str
    valid_until: str
    committed: dict[str, Any] | None = None
    capacity: bool = False


class Authority(Protocol):
    def exclusive(self, proof: str) -> AbstractContextManager[Observation]:
        """Check exact ownership, history, currency and attempt through commit."""
        ...


def _protected() -> Exception:
    from botcore_factory.gateway.service import refuse

    return refuse(
        "SCOPE_PROTECTED",
        "Retained work or an unresolved transition prevents this write",
        "Reconcile the exact operation with the exclusive foreman",
    )


def _records(state: GatewayState) -> dict[str, Any]:
    rows = state.get(KEY, {})
    if not isinstance(rows, dict):
        raise _protected()
    return rows


def _valid_operation(
    operation: dict[str, Any], hold: dict[str, Any], binding: dict[str, Any]
) -> bool:
    members = binding.get("issues")
    generation = operation.get("generation")
    required = (
        "thread",
        "worktree",
        "writer",
        "machine",
        "claimMachine",
        "leaseUntil",
        "registeredAt",
        "plan",
    )
    values = [binding.get(k) for k in required]
    values.extend(hold.get(k) for k in ("scope", "run", "claimUntil", "at"))
    values.append(operation.get("claimIncarnation"))
    return (
        set(operation) == {"hold", "generation", "claimIncarnation"}
        and set(binding) == {*required, "branch", "issues"}
        and set(hold)
        == {
            "proof",
            "branch",
            "scope",
            "run",
            "head",
            "binding",
            "state",
            "repo",
            "resumes",
            "claimUntil",
            "at",
        }
        and type(generation) is int
        and generation > 0
        and hold.get("state") == "scope-held"
        and "resumes" in hold
        and hold["resumes"] is None
        and isinstance(hold.get("head"), str)
        and re.fullmatch("[0-9a-f]{40}", hold["head"]) is not None
        and all(isinstance(v, str) and v.strip() for v in values)
        and isinstance(members, list)
        and bool(members)
        and all(type(n) is int and n > 0 for n in members)
        and len(set(members)) == len(members)
    )


def _target(proof: str, operation: Any) -> tuple[str, str]:
    """Never infer disjointness from a missing or contradictory key."""
    hold = operation.get("hold") if isinstance(operation, dict) else None
    binding = hold.get("binding") if isinstance(hold, dict) else None
    if not isinstance(binding, dict) or not isinstance(hold, dict):
        raise _protected()
    repo, branch = hold.get("repo"), hold.get("branch")
    if (
        not isinstance(branch, str)
        or not branch.strip()
        or not isinstance(repo, str)
        or not repo.strip()
        or not isinstance(proof, str)
        or not proof.strip()
        or not _valid_operation(operation, hold, binding)
        or hold.get("proof") != proof
        or binding.get("branch") != branch
    ):
        raise _protected()
    return repo, branch


def _history(state: GatewayState) -> dict[str, Any]:
    """Only intact, one-to-one committed transitions can establish past generations."""
    rows = state.get(HISTORY, {})
    if not isinstance(rows, dict):
        raise _protected()
    used = set(rows)
    for proof, row in rows.items():
        if not isinstance(row, dict) or set(row) != {"operation", "resume"}:
            raise _protected()
        _target(proof, row["operation"])
        hold = row["operation"]["hold"]
        receipt = row["resume"]
        if not isinstance(receipt, dict):
            raise _protected()
        resumed = receipt.get("proof")
        at = parse_time_ns(receipt.get("at"))
        start = parse_time_ns(hold["at"])
        if (
            not isinstance(resumed, str)
            or not resumed.strip()
            or resumed in used
            or at is None
            or start is None
            or at < start
            or not strict_equal(
                receipt,
                {
                    **hold,
                    "state": "working",
                    "proof": resumed,
                    "resumes": proof,
                    "at": receipt.get("at"),
                },
            )
        ):
            raise _protected()
        used.add(resumed)
    return rows


def require_writable(
    state: GatewayState,
    repo: str,
    branch: str | None = None,
    *,
    head: str | None = None,
    issues: list[int] | None = None,
    writer: str | None = None,
) -> None:
    """Inspect each resource the command can replace, under the command's write lock."""
    for proof, row in _records(state).items():
        if not isinstance(row, dict):
            raise _protected()
        repository, retained = _target(proof, row.get("operation"))
        if repository.casefold() != repo.casefold():
            continue
        hold = row["operation"]["hold"]
        binding = hold["binding"]
        if branch is not None and (not isinstance(branch, str) or not branch.strip()):
            raise _protected()
        if head is not None and (
            not isinstance(head, str) or not re.fullmatch("[0-9a-fA-F]{40}", head)
        ):
            raise _protected()
        if issues is not None and (
            not isinstance(issues, list) or any(type(i) is not int or i <= 0 for i in issues)
        ):
            raise _protected()
        if (
            not (branch or head or issues or writer)
            or retained == branch
            or hold["head"] == (head or "").lower()
            or binding["writer"] == writer
            or set(binding["issues"]).intersection(issues or [])
        ):
            raise _protected()


def require_pull(state: GatewayState, repo: str, pull: dict[str, Any]) -> None:
    from botcore_factory.gateway import service_merge

    if _records(state) and isinstance(pull.get("number"), int):
        key = service_merge._merge_release_key(repo, pull["number"])
        pending = state.get(service_merge.PENDING_MERGES_KEY, {})
        if key in pending:
            _pull_target(state, repo, pending[key])
    _pull_target(state, repo, pull)


def _pull_target(state: GatewayState, repo: str, pull: dict[str, Any]) -> None:
    if pull.get("closesTruncated") or not pull.get("head"):
        require_writable(state, repo)
    require_writable(state, repo, pull.get("base") or "")
    require_writable(
        state, repo, pull.get("branch") or "", head=pull.get("head"), issues=pull.get("closes", [])
    )


def _quiet(state: GatewayState, hold: dict[str, Any]) -> bool:
    """Check durable gateway evidence in addition to the exclusive external drain."""
    try:
        return _independent(state, hold)
    except (AttributeError, KeyError, TypeError, ValueError):
        # Never confirm drainage from unreadable prior-effect evidence.
        return False


def _distinct_head(head: str, hold: dict[str, Any]) -> bool:
    return bool(re.fullmatch("[0-9a-fA-F]{40}", head)) and head.lower() != hold["head"]


def _distinct_branch(branch: str, hold: dict[str, Any]) -> bool:
    return bool(branch.strip()) and branch != hold["branch"]


def _disjoint_intent(key: str, row: dict[str, Any], hold: dict[str, Any]) -> bool:
    from botcore_factory.gateway import ordinary_claim, service_merge

    merging = key == service_merge.PENDING_MERGES_KEY
    numbers = row["closes"] if merging else row["numbers"]
    if (
        not isinstance(numbers, list)
        or (not merging and not numbers)
        or any(type(n) is not int or n <= 0 for n in numbers)
        or set(hold["binding"]["issues"]).intersection(numbers)
    ):
        return False
    if merging and (
        row.get("closesTruncated")
        or not _distinct_head(row["head"], hold)
        or not _distinct_branch(row["base"], hold)
    ):
        return False
    target = row["holder"] if key == ordinary_claim.PENDING else row
    return _distinct_branch(target["branch"], hold)


def review_fences(state: GatewayState, repo: str) -> list[str]:
    """Capture only fences already in force when a new review request is persisted."""
    return [
        proof
        for proof, row in _records(state).items()
        if _target(proof, row["operation"])[0].casefold() == repo.casefold()
    ]


def _independent(state: GatewayState, hold: dict[str, Any]) -> bool:
    from botcore_factory.gateway import claim_commit, ordinary_claim, service_merge, service_refs
    from botcore_factory.gateway.service_security_reviews import affected_targets

    repo = hold["repo"].casefold()
    for key in (ordinary_claim.PENDING, claim_commit.JOURNAL, service_merge.PENDING_MERGES_KEY):
        for row in state.get(key, {}).values():
            if key == claim_commit.JOURNAL and row.get("state") == "committed":
                continue
            if row["repo"].casefold() == repo and not _disjoint_intent(key, row, hold):
                return False
    for key in ("securityReviews", "securityReviewReconcileQueue"):
        for entry in state.get(key, {}).values():
            if key == "securityReviews" and entry.get("pending") is False:
                continue
            if entry["repo"].casefold() == repo and (
                not _distinct_branch(entry["branch"], hold)
                or not _distinct_head(entry["head"], hold)
            ):
                return False
            if key == "securityReviewReconcileQueue" and entry["repo"].casefold() == repo:
                # A queued request behind this exact fence has never been allowed
                # to stage its protected derivatives. Actual pending effects above
                # and direct targets still block. Proof ids cannot be reused.
                fences = entry.get("afterFences")
                if isinstance(fences, list) and hold["proof"] in fences:
                    continue
                for tip, branch in affected_targets(
                    state, entry["repo"], entry["branch"], entry["head"]
                ):
                    if not _distinct_branch(branch, hold) or not _distinct_head(tip, hold):
                        return False
    for ref, value in state.get("pushedRefs", {}).items():
        if not isinstance(value, dict):
            return False
        if ref.casefold().startswith(repo + ":") and value.get("pending") is not None:
            previous = value["pending"]["previous"]
            if previous is not None and not _distinct_head(previous, hold):
                return False
            branch = service_refs.target_branch(ref.partition(":")[2])
            if not _distinct_branch(branch, hold) or not _distinct_head(
                value["pending"]["head"], hold
            ):
                return False
    return True


def _current(observation: Observation, hold: dict[str, Any]) -> bool:
    now = parse_time_ns(observation.now)
    start = parse_time_ns(hold["at"])
    return (
        now is not None
        and start is not None
        and start <= now
        and now < (parse_time_ns(observation.valid_until) or 0)
        and now < (parse_time_ns(hold["claimUntil"]) or 0)
    )


def prepare(state: GatewayState, authority: Authority, proof: str) -> None:
    """Fence first. Any unresolved effect keeps the fence but prevents confirmation."""
    with state.lock, authority.exclusive(proof) as observation:
        operation = deepcopy(observation.operation)
        repo, branch = _target(proof, operation)
        hold = operation["hold"]
        binding = hold["binding"]
        rows = _records(state)
        history = _history(state)
        if proof in rows:
            previous = rows[proof]
            if not isinstance(previous, dict) or not strict_equal(
                previous.get("operation"), operation
            ):
                raise _protected()
        else:
            if proof in history or any(old["resume"]["proof"] == proof for old in history.values()):
                raise _protected()
            require_writable(
                state,
                repo,
                branch,
                issues=binding["issues"],
                writer=binding["writer"],
                head=hold["head"],
            )
            for old in history.values():
                prior = old["operation"]
                prior_repo, prior_branch = _target(prior["hold"]["proof"], prior)
                if (
                    prior_repo.casefold() == repo.casefold()
                    and prior_branch == branch
                    and prior["generation"] >= operation["generation"]
                ):
                    raise _protected()
        row = {"operation": operation, "drained": False}
        if proof not in rows:
            state.put(KEY, {**rows, proof: row})
        if not (
            _current(observation, hold) and observation.drained is True and _quiet(state, hold)
        ):
            if rows.get(proof, {}).get("drained") is True:
                state.put(KEY, {**rows, proof: row})
            raise _protected()
        drained = {**row, "drained": True}
        if not strict_equal(rows.get(proof), drained):
            state.put(KEY, {**rows, proof: drained})


def resume(state: GatewayState, authority: Authority, proof: str) -> None:
    """Lift only an exact committed lane resume after capacity reacquisition.

    The independently trusted observation contains the full private ledger row.
    A public receipt omits the binding and cannot satisfy this comparison.
    """
    with state.lock, authority.exclusive(proof) as observation:
        operation = deepcopy(observation.operation)
        resume_row = deepcopy(observation.committed)
        if not isinstance(resume_row, dict):
            raise _protected()
        prior = resume_row.get("resumes")
        if not isinstance(prior, str):
            raise _protected()
        _target(prior, operation)
        hold = operation["hold"]
        rows = _records(state)
        history = _history(state)
        if (
            not isinstance(proof, str)
            or not proof.strip()
            or proof == prior
            or proof in rows
            or proof in history
        ):
            raise _protected()
        expected = {
            **hold,
            "proof": proof,
            "state": "working",
            "resumes": prior,
            "at": resume_row.get("at"),
        }
        if not (
            strict_equal(resume_row, expected)
            and observation.capacity is True
            and observation.drained is True
            and _current(observation, hold)
            and _current(observation, resume_row)
            and (parse_time_ns(resume_row["at"]) or 0) >= (parse_time_ns(hold["at"]) or 0)
        ):
            raise _protected()
        done = {"operation": operation, "resume": resume_row}
        if prior in history:
            if prior not in rows and strict_equal(history[prior], done):
                return
            raise _protected()
        if (
            not strict_equal(rows.get(prior), {"operation": operation, "drained": True})
            or any(old["resume"]["proof"] == proof for old in history.values())
            or not _quiet(state, hold)
        ):
            raise _protected()
        remaining = dict(rows)
        del remaining[prior]
        state.put_many({KEY: remaining, HISTORY: {**history, prior: done}})
