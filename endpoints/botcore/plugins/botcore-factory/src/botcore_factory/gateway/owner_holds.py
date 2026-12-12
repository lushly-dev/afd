"""The owner's own labels as the gateway guards them: ``intake:accepted``, the owner's acceptance
of an issue from an account outside the trusted-author list (#4149, #4343), and
``status:parked``, the owner's hold on an issue (#4773). No other route adds either, and no
claim takes a parked issue."""

from __future__ import annotations

from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

from botcore_factory.gateway.intake import unaccepted
from botcore_factory.labels import ACCEPTED, PARKED, Trust

if TYPE_CHECKING:
    from botcore_factory.gateway.service import Gateway


def owner_labels_or_refuse(
    gw: Gateway, labels: list[str], remove: Sequence[str] = (), had: Sequence[str] | None = None
) -> None:
    """Refuse ``intake:accepted`` on every route but the owner's: it is the owner's
    acceptance of an issue from an account outside the trusted-author list (#4149), so no
    agent may add it. Removing it only holds the issue back, so it is never refused. Parking
    or unparking (``status:parked``, the owner's hold, #4773) is refused there too, once the
    labels the issue ``had`` are known; a write that leaves it as it was passes."""
    from botcore_factory.gateway.service import refuse

    parks = had is not None and (PARKED in labels or (PARKED in had and PARKED not in remove))
    if had is not None and parks != (PARKED in had) and gw.route != "owner":
        raise refuse(
            "FORBIDDEN",
            f"Only the owner adds or removes {PARKED}; the {gw.route} route may not",
            f"Leave {PARKED} as it is: name the issue for the owner, who parks or unparks it",
            label=PARKED,
            route=gw.route,
        )
    if ACCEPTED in labels and gw.route != "owner":
        raise refuse(
            "FORBIDDEN",
            f"Only the owner adds {ACCEPTED}; the {gw.route} route may not",
            f"Leave {ACCEPTED} to the owner: defer the issue with needs:decision, assigned "
            "to the owner, and the owner reads it and adds the label if they accept it",
            label=ACCEPTED,
            route=gw.route,
        )


def parked_or_refuse(issue: dict[str, Any], done: str = "claimed") -> None:
    """Refuse to claim or reserve an issue the owner parked, before any write."""
    from botcore_factory.gateway.service import refuse

    if PARKED in issue.get("labels", []):
        raise refuse(
            "NOT_DISPATCHABLE",
            f"Issue {issue['number']} is parked by the owner ({PARKED}); nothing was {done}",
            f"Leave it until the owner removes {PARKED}: no work and no questions on it",
            number=issue["number"],
        )


def outside_or_refuse(issue: dict[str, Any], trust: Trust | None, done: str = "claimed") -> None:
    """Refuse outside work the owner has not accepted (#4343), before any write."""
    from botcore_factory.gateway.service import refuse

    reason = unaccepted(issue, trust)
    if reason is not None:
        raise refuse(
            "NOT_DISPATCHABLE",
            f"Issue {issue['number']} is {reason}; nothing was {done}",
            f"Leave it to the owner: only the owner adds {ACCEPTED}, after reading the issue "
            "as it now stands. Defer it with needs:decision, assigned to the owner, and "
            "take another issue",
            number=issue["number"],
            **({"trustedAuthors": {"problem": trust.problem}} if trust and trust.problem else {}),
        )
