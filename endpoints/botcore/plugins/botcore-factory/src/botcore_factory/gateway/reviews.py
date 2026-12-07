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
from typing import Any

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


def review_key(repo: str, head: str) -> str:
    """Where the gateway keeps the review of ``head`` in ``repo``."""
    return f"{repo.lower()}@{head}"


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
