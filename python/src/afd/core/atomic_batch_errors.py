"""What an atomic batch tells its caller about entries it leaves in place
(``spec/atomic-batch.md``, A8, A13, A14)."""

from __future__ import annotations

from typing import Any

from afd.core.errors import CommandError, Recovery
from afd.core.idempotency import AFD_IDEMPOTENCY_KEY_META_KEY

__all__ = ["missing_only", "replayed_entry_error", "running_elsewhere_error"]


def missing_only(label: str, *, wait: bool) -> str:
    """What a caller does about a keyed batch whose entries stay in place (A13, A14)."""
    check = f"Wait for {label} to end, then check" if wait else "Check"
    return (
        f"{check} which entries are in effect, and send only the missing ones "
        "with a new idempotency key"
    )


def replayed_entry_error(entry_id: str, command: str) -> CommandError:
    """Why a rollback stopped at an entry the idempotency step replayed (A8)."""
    return CommandError(
        code="COMMAND_EXECUTION_ERROR",
        message=(
            f"Entry '{entry_id}' ({command}) replayed an earlier call, "
            "so this batch did not apply it"
        ),
        suggestion="Leave the entry in place: the earlier call reported it as applied",
        retryable=False,
    )


def running_elsewhere_error(
    label: str, unrolled: str, details: dict[str, Any], *, resumable: bool
) -> CommandError:
    """The error of a batch that stopped at an entry another call is still running (A14)."""
    in_effect = f", still in effect: {unrolled}" if unrolled else ""
    leave = f", and leave {unrolled} in place until then" if unrolled else ""
    return CommandError(
        code="IDEMPOTENCY_IN_PROGRESS",
        message=(
            f"Atomic batch stopped at {label}, which is still running in another call: "
            f"nothing was rolled back{in_effect}"
        ),
        suggestion=(
            f"Send the same batch again shortly with the same idempotency key{leave}"
            if resumable
            else missing_only(f"the call that is running {label}", wait=True)
        ),
        retryable=resumable,
        recovery=(
            Recovery(kind="retry", after_ms=1000) if resumable else Recovery(kind="external")
        ),
        details={**details, "meta": AFD_IDEMPOTENCY_KEY_META_KEY},
    )
