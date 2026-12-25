"""The guard of an atomic batch's idempotency key (``spec/atomic-batch.md``, A13): one record per
caller and key, in the idempotency step's store, that refuses a repeat of a batch whose rollback
began. Mirrors ``packages/server/src/atomic-batch-guard.ts``."""

from __future__ import annotations

import asyncio
import inspect
import logging
from typing import Any

from afd.core.command_execution import AtomicBatchReservation, clone_context_with
from afd.core.errors import CommandError, Recovery
from afd.core.idempotency import AFD_IDEMPOTENCY_KEY_META_KEY
from afd.core.idempotency_keys import resolve_idempotency_key
from afd.core.result import CommandResult, failure
from afd.server.idempotency_step import IdempotencyStep, ScopedIdempotencyCall
from afd.server.idempotency_store import IdempotencySettlement

logger = logging.getLogger("afd.server")

_GUARD_COMMAND = "afd-batch"
"""The command name the guard is kept under, which no command can take."""

_GUARD_DIGEST = "atomic"
"""The digest of every guard. It covers no entry on purpose: a spent key refuses every atomic
batch the caller sends under it, because its entries' records stay under the same key."""


def rolled_back_key_error() -> CommandError:
    """What a repeat of a batch whose rollback began gets (A13)."""
    return CommandError(
        code="IDEMPOTENCY_KEY_REUSED",
        message="An earlier atomic batch with this idempotency key started to roll back",
        suggestion=(
            "Nothing ran. Resolve what the earlier batch reported, then send the batch with a "
            "new idempotency key."
        ),
        retryable=False,
        recovery=Recovery(kind="stop"),
        details={"meta": AFD_IDEMPOTENCY_KEY_META_KEY, "reason": "rolled-back"},
    )


class _Guard:
    """The key of one running batch: held by it, or by an earlier batch when it has an ``answer``."""

    def __init__(
        self,
        step: IdempotencyStep,
        call: ScopedIdempotencyCall,
        begun: str | CommandResult[Any],
        principal: str,
        context: Any,
    ) -> None:
        self._step = step
        self._call = call
        self._reservation = None if isinstance(begun, CommandResult) else begun
        self._reserved = self._reservation is not None
        self._answer = (
            begun.error or rolled_back_key_error() if isinstance(begun, CommandResult) else None
        )
        self._principal = principal
        self._own: bool | None = None
        """Whether the batch is the caller's the key was reserved for: ``None`` until a call
        shows it."""
        self._store_call: asyncio.Future[Any] | None = None
        self.context = clone_context_with(context, _atomic_guard=self.check_caller)

    async def check_caller(self, context: Any) -> CommandError | None:
        """Take the first of the batch's calls to get past middleware as whose batch it is, and
        answer why the batch is refused. The key's record says nothing about another caller's batch,
        so that one is not refused, and a key it reserved is released."""
        if self._own is None:
            actual = self._step.principal(context)
            self._own = actual.kind == "ok" and actual.principal == self._principal
            if not self._own:
                await self.settle(False)
        return self.refusal()

    def held(self) -> bool:
        """Whether this batch held the key and one of its calls has shown that the key is its
        caller's, also once the hold has ended (A14)."""
        return self._reserved and self._own is True

    def refusal(self) -> CommandError | None:
        return self._answer if self._own else None

    async def settle(self, spent: bool) -> None:
        if self._reservation is None:
            return
        store, scope = self._step.store, self._call.scope
        try:
            # Where no call got past middleware, no handler ran and nothing says whose batch this
            # was.
            if spent and self._own:
                refusal: CommandResult[Any] = failure(rolled_back_key_error())
                settled: Any = store.complete(
                    scope, self._reservation, IdempotencySettlement("result", refusal)
                )
            else:
                settled = store.release(scope, self._reservation)
            if inspect.isawaitable(settled):
                # The store finishes even when the call that settles is cancelled at its deadline.
                self._store_call = asyncio.ensure_future(settled)
                await asyncio.shield(self._store_call)
            self._reservation = None
        except Exception as store_error:
            # The guard stays unsettled, which refuses a repeat too (S7).
            logger.error(
                "The idempotency store failed to settle an atomic batch", exc_info=store_error
            )


async def reserve_atomic_batch(
    step: IdempotencyStep, context: Any, timeout_ms: int | float | None
) -> AtomicBatchReservation | None:
    """Reserve the key of an atomic batch for its caller (A13). Answers ``None``, for a batch that
    runs without a guard, when it carries no valid key, runs as an MCP task (S11), or comes from a
    caller the host cannot identify (S3).

    The caller is the one ``context`` names before any middleware runs, and middleware may still
    name another. So the first call to get past middleware decides whether this was the caller's
    batch, and a repeat is refused there, before that call's handler (``_Guard.check_caller``).
    """
    key = resolve_idempotency_key(context)
    if key.kind != "key" or getattr(context, "_task_run", False) is True:
        return None
    decided = step.principal(context)
    if decided.kind != "ok" or decided.principal is None:
        return None
    started_at = step.clock.now()
    call = ScopedIdempotencyCall(
        scope=step.scope(decided.principal, _GUARD_COMMAND, f"{key.key}:atomic"),
        digest=_GUARD_DIGEST,
        started_at=started_at,
        deadline=None if timeout_ms is None else started_at + timeout_ms,
        # The batch's own records are made after this one and live for `ttl_ms`, so twice that
        # outlives them all for as long as the batch runs for less than `ttl_ms` (S8).
        ttl_ms=2 * step.ttl_ms,
    )
    return _Guard(step, call, await step.begin(call), decided.principal, context)
