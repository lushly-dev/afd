"""Shared-plan quota reconciliation across ordinary and restricted instances (#4012).

Ordinary and restricted T3 Code provider instances signed into the same subscription share one
weekly allowance. Collapsing linked instances (by ``plan_group`` within a provider family) into
one conservative allowance prevents a stale or lagging cache on a restricted instance from
spending past ``plans.ceiling``. Missing partner caches, stale members, invalid figures, or
conflicting reset windows fail closed as stale so uncertain quota evidence is never spent.
"""

from __future__ import annotations

import math
from collections.abc import Callable
from datetime import datetime
from typing import Any

from botcore_factory.claims import parse_time
from botcore_factory.world import Plan

#: Maximum drift in seconds allowed between reset timestamps of instances sharing one plan (#4012).
SHARED_PLAN_RESET_TOLERANCE_SECONDS = 300.0


def _instance_of(plan: Plan) -> str:
    if plan.instance_id:
        return plan.instance_id
    return plan.id.split(":", 1)[0]


def _shared_plan_uncertainty(group: str, members: list[Plan]) -> str | None:
    """Why a group of instances sharing one plan cannot be safely reconciled, or None."""
    present_instances = {_instance_of(plan) for plan in members}
    expected = {partner for plan in members for partner in plan.expected_partners}
    missing = sorted(expected - present_instances)
    if missing:
        return (
            f"uncertain shared-plan quota ({group}): missing cache for partner instance(s) "
            f"{', '.join(missing)}"
        )
    stale = [plan for plan in members if plan.stale is not None]
    if stale:
        reasons = "; ".join(f"{plan.id}: {plan.stale}" for plan in stale)
        return f"shared plan {group} has stale or uncertain quota evidence ({reasons})"
    for plan in members:
        if (
            not math.isfinite(plan.used)
            or plan.used < 0
            or not math.isfinite(plan.elapsed)
            or plan.elapsed < 0
        ):
            return f"uncertain shared-plan quota ({group}): invalid usage reading on {plan.id}"
    with_reset = [plan for plan in members if plan.resets_at]
    if with_reset and len(with_reset) != len(members):
        return f"uncertain shared-plan quota ({group}): some instances omit resetsAt"
    if len(with_reset) > 1:
        parsed: list[datetime] = []
        for plan in with_reset:
            try:
                parsed.append(parse_time(str(plan.resets_at)))
            except ValueError:
                return f"uncertain shared-plan quota ({group}): unreadable resetsAt on {plan.id}"
        spread = (max(parsed) - min(parsed)).total_seconds()
        if spread > SHARED_PLAN_RESET_TOLERANCE_SECONDS:
            return (
                f"uncertain shared-plan quota ({group}): conflicting reset windows across "
                f"instances ({', '.join(sorted({str(p.resets_at) for p in with_reset}))})"
            )
    return None


def reconcile_shared_plans(
    plans: list[Plan],
    family_of: Callable[[str], str | None],
) -> list[Plan]:
    """Reconcile ordinary and restricted instances sharing one plan as one allowance (#4012).

    Plans without a ``plan_group`` pass through unchanged. Instances sharing a ``plan_group``
    (within one provider family) collapse into one allowance using the conservative maximum
    ``used`` share. Missing partner caches, stale members, invalid figures, or conflicting reset
    windows fail closed as a stale reconciled plan so uncertain quota evidence is never spent.
    """
    standalone: list[Plan] = []
    grouped: dict[tuple[str | None, str], list[Plan]] = {}
    order: list[tuple[str, Any]] = []
    for plan in plans:
        if not plan.plan_group:
            standalone.append(plan)
            order.append(("standalone", len(standalone) - 1))
            continue
        key = (family_of(plan.provider), plan.plan_group)
        if key not in grouped:
            grouped[key] = []
            order.append(("group", key))
        grouped[key].append(plan)

    reconciled: list[Plan] = []
    for kind, ref in order:
        if kind == "standalone":
            reconciled.append(standalone[ref])
            continue
        _family, group = ref
        members = grouped[ref]
        uncertain = _shared_plan_uncertainty(group, members)
        primary = sorted(members, key=lambda p: p.id)[0]
        resets = sorted(p.resets_at for p in members if p.resets_at)
        reconciled.append(
            Plan(
                id=primary.id if len(members) == 1 else f"shared:{group}",
                provider=primary.provider,
                used=max((p.used for p in members if math.isfinite(p.used)), default=100.0),
                elapsed=max((p.elapsed for p in members if math.isfinite(p.elapsed)), default=0.0),
                resets_at=resets[0] if resets else None,
                stale=uncertain,
                plan_group=group,
                instance_id=primary.instance_id,
                # Partner completeness is already evaluated above and recorded in ``stale``, so
                # clearing ``expected_partners`` keeps ``reconcile_shared_plans`` idempotent across
                # ``read_plans`` -> ``choose_plan`` (#4012).
                expected_partners=(),
            )
        )
    return reconciled
