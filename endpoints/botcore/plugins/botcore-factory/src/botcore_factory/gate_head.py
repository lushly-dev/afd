"""The commit ``gate-allow`` covers: one its branch holds, or nothing is recorded (#2611)."""

from __future__ import annotations

from botcore_factory.runtime import EXTERNAL, Factory, Refusal, fix_input
from botcore_factory.world import WorldError


def diagnosed(factory: Factory, branch: str, head: str) -> str:
    """The full id of the commit ``head`` names, once git shows it is ``branch``'s own work.

    The commit may be behind the branch's tip, which the cell may have moved since the
    diagnosis; the tip is never read in its place. Not knowing is a refusal too."""
    if not head:
        raise Refusal(
            "VALIDATION_ERROR",
            "head is empty",
            "Pass the commit you diagnosed, which the cell's GATE_EDIT_IN_REPAIR names",
            recovery=fix_input("head"),
        )
    base = factory.config.base_branch
    try:
        commit = factory.world.git.branch_commit(branch, head, base)
    except WorldError as exc:
        raise Refusal(
            "GATE_CHECK_FAILED",
            f"Whether {branch} holds {head} could not be read, so nothing was allowed: {exc}",
            "Try gate-allow again; if it fails again, check the network and origin",
            recovery=EXTERNAL,
        ) from exc
    if commit is None:
        raise Refusal(
            "VALIDATION_ERROR",
            f"{head} is not one commit that {branch} holds and {base} does not",
            "Pass the commit you diagnosed, which the cell's GATE_EDIT_IN_REPAIR names. If the "
            "cell is on another machine, have it push that commit to its "
            "refs/factory/queue/<branch> through the factory gateway first; if it rewrote that "
            "commit away, diagnose the one it has now",
            recovery=fix_input("head"),
        )
    return commit
