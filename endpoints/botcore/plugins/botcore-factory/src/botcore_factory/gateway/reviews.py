"""The one rule for whether a review record passes (factory gateway G2).

The gateway applies it when it records a review and when it publishes ``factory/review``; the
lane and ``lane-enqueue`` apply it to what ``review-get`` returns, so a record kept before the
gateway enforced it (or edited outside it) cannot pass by its stored verdict alone. It follows
``scripts/review-record.mjs``: every lane passes, each lane once, and a lane besides a
self-review; it is stricter on one point, since it compares lane names trimmed (as JavaScript
trims) and in any case, where the script compares them exactly. Records are kept per
repository (``review_key``), so one repository's review of a SHA never answers for another's.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any, TypeGuard

#: A lane named self, Self or self-review is the session's own review, not an independent one.
SELF_LANE = re.compile(r"^self(-?review)?$", re.IGNORECASE)

#: What JavaScript's ``String.prototype.trim`` removes (its white space, U+FEFF among it, and line
#: terminators). Python's ``str.strip`` keeps U+FEFF, so a name the script reads as ``self`` could
#: otherwise pass here as an independent lane.
_TRIMMED = re.compile(
    "^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+"
    "|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$"
)


def lane_name(name: str) -> str:
    """A lane's name as every rule compares it: trimmed as ``scripts/review-record.mjs`` trims it,
    then in lower case."""
    return _TRIMMED.sub("", name).lower()


#: The check the gateway publishes from a review record.
REVIEW = "factory/review"
#: The separate security-auditor check published for scoped repositories (#4981).
SECURITY_REVIEW = "factory/security-review"
#: The explicit review lane required for ``factory/security-review`` to pass.
SECURITY_AUDITOR_LANE = "lushly-security-auditor"
#: Repositories scoped to publish ``factory/security-review`` by default.
DEFAULT_SECURITY_REVIEW_REPOS = ("lushly-dev/lushly",)


def review_key(repo: str, head: str) -> str:
    """Where the gateway keeps the review of ``head`` in ``repo``."""
    return f"{repo.lower()}@{head}"


def has_security_auditor_lane(lanes: Any) -> bool:
    """Whether ``lanes`` names ``SECURITY_AUDITOR_LANE`` under the shared name rule."""
    if not isinstance(lanes, list):
        return False
    for lane in lanes:
        name = lane.get("lane") if isinstance(lane, dict) else None
        if isinstance(name, str) and lane_name(name) == SECURITY_AUDITOR_LANE:
            return True
    return False


def lane_refusal(lanes: Any) -> str | None:
    """Why ``lanes`` cannot make a passing review, or None when they can."""
    if not isinstance(lanes, list) or not lanes:
        return "the review names no lanes"
    names = []
    for lane in lanes:
        name = lane.get("lane") if isinstance(lane, dict) else None
        if not isinstance(name, str) or not lane_name(name):
            return "a review lane has no name"
        names.append(lane_name(name))
    if len(set(names)) != len(names):
        return "a review lane appears more than once"
    if any(lane.get("verdict") != "pass" for lane in lanes):
        return "the review recorded did not pass"
    if all(SELF_LANE.match(name) for name in names):
        return "only a self-review is recorded"
    return None


def review_refusal(record: Any, head: str) -> str | None:
    """Why ``record`` does not show a passing review of exactly ``head``, or None when it does."""
    if not isinstance(record, dict):
        return f"no review of {head} is recorded through the factory gateway"
    if record.get("head") != head:
        return f"the review recorded is of {record.get('head')}, not {head}"
    if record.get("verdict") != "pass":
        return "the review recorded did not pass"
    return lane_refusal(record.get("lanes"))


def security_review_refusal(
    record: Any,
    head: str,
    branch: str | None,
    *,
    writers_required: bool = False,
) -> str | None:
    """Why ``record`` cannot authorize ``factory/security-review`` for ``(head, branch)``,
    or None when it satisfies every contract requirement (#4981).

    Requires a valid passing review for the exact ``head`` and ``branch``, writer protections
    kept intact (#4365), and exactly one explicit passing ``lushly-security-auditor`` lane
    under the existing name and duplicate rules. Never infers a lane from summaries or other
    fields; caller-reported lanes remain bound by the caller's writer/route provenance.
    """
    refused = review_refusal(record, head)
    if refused is not None:
        return refused
    if not isinstance(branch, str) or not branch:
        return "the security review target branch is missing or ambiguous"
    record_branch = record.get("branch")
    if not isinstance(record_branch, str) or record_branch != branch:
        return f"the review recorded is for branch {record_branch!r}, not {branch!r}"
    writer = record.get("writer")
    if isinstance(writer, dict):
        if writer.get("branch") != branch:
            return f"the review's writer is bound to {writer.get('branch')!r}, not {branch!r}"
    elif writers_required:
        return "no writer token bound to the branch recorded this review (#4365)"
    lanes = record.get("lanes") or []
    auditors = [
        lane
        for lane in lanes
        if isinstance(lane, dict)
        and isinstance(lane.get("lane"), str)
        and lane_name(lane["lane"]) == SECURITY_AUDITOR_LANE
    ]
    if not auditors:
        return f"no passing {SECURITY_AUDITOR_LANE} lane is recorded"
    if len(auditors) != 1:
        return f"{SECURITY_AUDITOR_LANE} lane appears more than once"
    if auditors[0].get("verdict") != "pass":
        return f"{SECURITY_AUDITOR_LANE} lane did not pass"
    return None


def parse_security_external_id(external_id: Any) -> tuple[str, int] | None:
    """Parse ``(branch, generation)`` from ``factory/security-review:<branch>:<gen>``."""
    if not isinstance(external_id, str):
        return None
    prefix = f"{SECURITY_REVIEW}:"
    if not external_id.startswith(prefix):
        return None
    body = external_id[len(prefix) :]
    if ":" not in body:
        return None
    branch_part, gen_part = body.rsplit(":", 1)
    if not branch_part or not gen_part or not (gen_part.isascii() and gen_part.isdigit()):
        return None
    generation = int(gen_part)
    return (branch_part, generation) if generation > 0 else None


def _is_positive_int(value: Any) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def _check_gateway_freshness(
    gateway_state: Mapping[str, Any] | None,
    expected_branch: str | None,
    expected_generation: int | None,
) -> tuple[dict[str, Any] | None, str | None, int | None]:
    """Validate optional authoritative gateway tracking state before trusting GitHub checks."""
    if gateway_state is None:
        return None, expected_branch, expected_generation
    if not isinstance(gateway_state, Mapping):
        return (
            {
                "authorized": False,
                "state": "unreadable",
                "reason": "gateway security review state is unreadable",
            },
            expected_branch,
            expected_generation,
        )
    if gateway_state.get("pending"):
        return (
            {
                "authorized": False,
                "state": "pending",
                "reason": f"{SECURITY_REVIEW} gateway reconciliation is still pending",
            },
            expected_branch,
            expected_generation,
        )
    if gateway_state.get("desiredConclusion") != "success":
        return (
            {
                "authorized": False,
                "state": "failed",
                "reason": f"gateway desired {SECURITY_REVIEW} state is not success",
            },
            expected_branch,
            expected_generation,
        )
    state_branch = gateway_state.get("branch")
    if not isinstance(state_branch, str) or not state_branch:
        return (
            {
                "authorized": False,
                "state": "unreadable",
                "reason": "gateway security review state has no branch",
            },
            expected_branch,
            expected_generation,
        )
    if expected_branch is not None and state_branch != expected_branch:
        return (
            {
                "authorized": False,
                "state": "branch_mismatch",
                "reason": (
                    f"gateway {SECURITY_REVIEW} state is for branch {state_branch!r}, "
                    f"not {expected_branch!r}"
                ),
            },
            expected_branch,
            expected_generation,
        )
    desired_gen = gateway_state.get("desiredGeneration")
    published_gen = gateway_state.get("publishedGeneration")
    if not _is_positive_int(desired_gen) or not _is_positive_int(published_gen):
        return (
            {
                "authorized": False,
                "state": "stale",
                "reason": f"gateway {SECURITY_REVIEW} state has no published generation",
            },
            expected_branch,
            expected_generation,
        )
    if published_gen != desired_gen:
        return (
            {
                "authorized": False,
                "state": "stale",
                "reason": (
                    f"gateway {SECURITY_REVIEW} published generation {published_gen} "
                    f"lags desired generation {desired_gen}"
                ),
            },
            expected_branch,
            expected_generation,
        )
    if expected_generation is not None and expected_generation != published_gen:
        return (
            {
                "authorized": False,
                "state": "stale",
                "reason": (
                    f"gateway {SECURITY_REVIEW} generation {published_gen} "
                    f"does not match expected generation {expected_generation}"
                ),
            },
            expected_branch,
            expected_generation,
        )
    return None, expected_branch or state_branch, int(published_gen)


def _authoritative_security_runs(
    check_runs: Any,
    expected_app: str,
    expected_app_id: int | None,
) -> tuple[list[tuple[int, str, int, dict[str, Any]]], dict[str, Any] | None]:
    if not isinstance(check_runs, list):
        return [], {
            "authorized": False,
            "state": "unreadable",
            "reason": "check runs payload is unreadable",
        }
    parsed_runs: list[tuple[int, str, int, dict[str, Any]]] = []
    for idx, run in enumerate(check_runs):
        if not isinstance(run, dict):
            return [], {
                "authorized": False,
                "state": "unreadable",
                "reason": "a check run entry is malformed",
            }
        if run.get("name") != SECURITY_REVIEW or run.get("app") != expected_app:
            continue
        if expected_app_id is not None and expected_app_id > 0:
            run_app_id = run.get("appId")
            if isinstance(run_app_id, bool) or run_app_id != expected_app_id:
                continue
        parsed = parse_security_external_id(run.get("externalId"))
        if parsed is None:
            return [], {
                "authorized": False,
                "state": "unreadable",
                "reason": (
                    f"an authoritative {SECURITY_REVIEW} check run has missing or "
                    "unparseable externalId provenance"
                ),
            }
        run_branch, run_gen = parsed
        parsed_runs.append((idx, run_branch, run_gen, run))
    return parsed_runs, None


def evaluate_security_review_checks(
    check_runs: Any,
    *,
    expected_app: str,
    expected_app_id: int | None = None,
    expected_branch: str | None = None,
    expected_generation: int | None = None,
    gateway_state: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Fail-closed evaluator for ``factory/security-review`` check runs on one exact PR head.

    Filters strictly to check runs named ``factory/security-review`` published by the expected
    gateway App (matching bot login and, when ``expected_app_id`` is non-zero, exact App ID).
    Requires valid ``factory/security-review:<branch>:<gen>`` provenance on every authoritative
    run so an unorderable failure can never be outranked by a stale green check. When
    ``expected_branch``, ``expected_generation``, or ``gateway_state`` is supplied, requires
    fresh gateway state and an exact branch/generation match. Fails closed on missing, pending,
    stale, conflicting, branch-mismatched or unreadable evidence (#4981).
    """
    freshness_err, target_branch, target_gen = _check_gateway_freshness(
        gateway_state, expected_branch, expected_generation
    )
    if freshness_err is not None:
        return freshness_err
    parsed_runs, parse_err = _authoritative_security_runs(check_runs, expected_app, expected_app_id)
    if parse_err is not None:
        return parse_err
    if target_branch is not None:
        matching = [item for item in parsed_runs if item[1] == target_branch]
    else:
        matching = parsed_runs
    if not matching:
        detail = f" for branch {target_branch!r}" if target_branch is not None else ""
        return {
            "authorized": False,
            "state": "missing",
            "reason": f"no authoritative {SECURITY_REVIEW} check run from {expected_app}{detail}",
        }
    if any(run.get("status") != "completed" for _, _, _, run in matching):
        return {
            "authorized": False,
            "state": "pending",
            "reason": f"{SECURITY_REVIEW} has an incomplete or pending check run",
        }

    def order_key(item: tuple[int, str, int, dict[str, Any]]) -> tuple[int, str, int, int]:
        idx, _branch, gen, run = item
        raw_id = run.get("id")
        run_id = raw_id if isinstance(raw_id, int) and not isinstance(raw_id, bool) else -1
        completed = str(run.get("completedAt") or "")
        return (gen, completed, run_id, idx)

    ordered = sorted(matching, key=order_key)
    latest_idx, latest_branch, latest_gen, latest = ordered[-1]
    peers = [run for idx, _branch, gen, run in matching if idx != latest_idx and gen == latest_gen]
    if any(peer.get("conclusion") != latest.get("conclusion") for peer in peers):
        return {
            "authorized": False,
            "state": "conflicting",
            "branch": latest_branch,
            "generation": latest_gen,
            "reason": (
                f"conflicting {SECURITY_REVIEW} check run conclusions at generation {latest_gen}"
            ),
        }
    if target_gen is not None and latest_gen != target_gen:
        return {
            "authorized": False,
            "state": "stale",
            "branch": latest_branch,
            "generation": latest_gen,
            "reason": (
                f"latest {SECURITY_REVIEW} generation {latest_gen} does not match "
                f"expected generation {target_gen}"
            ),
        }
    conclusion = latest.get("conclusion")
    if conclusion != "success":
        return {
            "authorized": False,
            "state": "failed",
            "conclusion": conclusion,
            "branch": latest_branch,
            "generation": latest_gen,
            "reason": f"latest {SECURITY_REVIEW} concluded {conclusion!r}",
        }
    return {
        "authorized": True,
        "state": "passed",
        "conclusion": "success",
        "branch": latest_branch,
        "generation": latest_gen,
    }
