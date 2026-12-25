"""The guard of an atomic batch's idempotency key (``spec/atomic-batch.md``, A13) beyond the shared
vectors: running and crashed batches, a store that fails, the record's lifetime and which caller a
refusal reaches (#5692). Mirrors ``packages/server/src/atomic-batch-guard.test.ts``."""

from __future__ import annotations

import asyncio
import inspect
import time
from collections.abc import Awaitable, Callable
from types import SimpleNamespace
from typing import Any

import pytest

from afd import CommandResult, error, success
from afd.core.actor import Actor
from afd.core.command_execution import clone_context_with
from afd.core.commands import CommandContext, CommandDefinition
from afd.server import IdempotencyOptions, InMemoryIdempotencyStore, create_server

LEASE_MS = 1_000
TTL_MS = 100_000
KEY = "order-1"
ALICE = Actor(kind="human", id="alice")
BOB = Actor(kind="human", id="bob")


def _batch(*commands: str, timeout: int | None = None) -> dict[str, Any]:
    options: dict[str, Any] = {"atomic": True}
    if timeout is not None:
        options["timeout"] = timeout
    return {"commands": [{"command": name, "input": {}} for name in commands], "options": options}


ROLLS_BACK = _batch("credit-add", "always-fail")


class Host:
    """A server whose commands record that they ran, on a clock the test moves."""

    def __init__(
        self,
        *,
        keyed: bool = True,
        store: Any = None,
        middleware: list[Any] | None = None,
        during: dict[str, Callable[[Any], Any]] | None = None,
    ) -> None:
        self.now = 1_000_000
        self.ran: list[str] = []
        self.during = during or {}
        self.server = create_server(
            "orders",
            default_timeout_ms=None,
            clock=SimpleNamespace(now=lambda: self.now),
            middleware=middleware or [],
            idempotency=IdempotencyOptions(store=store, ttl_ms=TTL_MS, lease_ms=LEASE_MS),
        )
        answers: dict[str, Callable[[], CommandResult[Any]]] = {
            "credit-add": lambda: success({}, undo_command="credit-remove", undo_args={}),
            "credit-remove": lambda: success({}),
            "note-write": lambda: success({}),
            "always-fail": lambda: error("CONFLICT", "No", suggestion="Fix it"),
        }
        for name, answer in answers.items():
            self.server.register(
                CommandDefinition(
                    name=name,
                    description=f"Runs {name}",
                    handler=self._handler(name, answer),
                    mutation=True,
                    idempotency="keyed" if keyed else None,
                )
            )

    def _handler(
        self, name: str, answer: Callable[[], CommandResult[Any]]
    ) -> Callable[[Any, Any], Awaitable[CommandResult[Any]]]:
        async def handle(_input: Any, context: Any) -> CommandResult[Any]:
            self.ran.append(name)
            if name in self.during:
                outcome = self.during[name](context)
                if inspect.isawaitable(outcome):
                    await outcome
            return answer()

        return handle

    async def send(self, request: dict[str, Any], **context: Any) -> Any:
        return await self.server.execute_batch(
            request, CommandContext(idempotency_key=KEY, **context)
        )


def _reason(result: Any) -> Any:
    return (result.error.details or {}).get("reason")


@pytest.fixture
def pass_deadline(monkeypatch):
    """Moves the batch executor's timer an hour on, past any deadline here, without waiting."""
    offset = 0.0

    def advance(_context: Any = None) -> None:
        nonlocal offset
        offset += 3600

    timer = SimpleNamespace(perf_counter=lambda: time.perf_counter() + offset)
    monkeypatch.setattr("afd.core.command_execution.time", timer)
    return advance


async def test_refused_after_an_undo_that_timed_out(pass_deadline):
    host = Host(during={"credit-remove": pass_deadline})
    request = _batch("credit-add", "always-fail", timeout=60_000)
    first = await host.send(request)
    assert first.summary.rolled_back == 0
    assert first.summary.not_rolled_back == ["cmd-0"]
    host.ran.clear()
    second = await host.send(request)
    assert _reason(second) == "rolled-back"
    assert second.results == []
    assert host.ran == []


async def test_a_handler_that_keeps_its_own_keys_is_not_called_again():
    host = Host(keyed=False)
    await host.send(ROLLS_BACK)
    host.ran.clear()
    assert (await host.send(ROLLS_BACK)).error.code == "IDEMPOTENCY_KEY_REUSED"
    assert host.ran == []


async def test_refused_after_ttl_while_the_last_entrys_record_still_answers():
    def half_a_ttl(_context: Any) -> None:
        host.now += TTL_MS // 2

    host = Host(during={"credit-add": half_a_ttl})
    await host.send(ROLLS_BACK)
    host.ran.clear()
    host.now += TTL_MS * 3 // 4
    assert _reason(await host.send(ROLLS_BACK)) == "rolled-back"
    assert host.ran == []


async def test_a_repeat_during_the_last_entry_undoes_nothing():
    reached, finish = asyncio.Event(), asyncio.Event()

    async def wait(_context: Any) -> None:
        reached.set()
        await finish.wait()

    host = Host(during={"note-write": wait})
    request = _batch("credit-add", "note-write")
    running = asyncio.create_task(host.send(request))
    await reached.wait()
    repeat = await host.send(request)
    assert repeat.error.code == "IDEMPOTENCY_IN_PROGRESS"
    assert repeat.error.retryable is True
    assert repeat.results == []
    finish.set()
    assert (await running).success
    assert host.ran == ["credit-add", "note-write"]
    # The first batch succeeded, so its key answers from the entries' records again.
    assert (await host.send(request)).success
    assert host.ran == ["credit-add", "note-write"]


async def test_a_cancelled_batch_stays_in_progress_until_its_lease_ends():
    reached = asyncio.Event()

    async def wait(_context: Any) -> None:
        reached.set()
        await asyncio.Event().wait()

    host = Host(during={"note-write": wait})
    request = _batch("note-write", timeout=60_000)
    running = asyncio.create_task(host.send(request))
    await reached.wait()
    running.cancel()
    with pytest.raises(asyncio.CancelledError):
        await running
    host.now += 60_000 + LEASE_MS
    assert (await host.send(request)).error.code == "IDEMPOTENCY_IN_PROGRESS"
    host.now += 1
    assert (await host.send(request)).error.code == "OUTCOME_UNKNOWN"
    assert host.ran == ["note-write"]


class FailingStore(InMemoryIdempotencyStore):
    """A store that raises from ``fails`` for the guard's own record."""

    def __init__(self, fails: str) -> None:
        super().__init__()
        real = getattr(self, fails)

        def fail(scope: str, *args: Any) -> Any:
            if ':atomic"' in scope:
                raise RuntimeError(f"{fails} failed")
            return real(scope, *args)

        setattr(self, fails, fail)


async def test_a_store_that_cannot_reserve_the_key_runs_nothing(caplog):
    host = Host(store=FailingStore("reserve"))
    result = await host.send(ROLLS_BACK)
    assert result.error.code == "INTERNAL_ERROR"
    assert result.error.retryable is True
    assert "reserve failed" not in result.model_dump_json()
    assert "reserve failed" in caplog.text
    assert host.ran == []


@pytest.mark.parametrize(
    ("method", "request_"), [("complete", ROLLS_BACK), ("release", _batch("note-write"))]
)
async def test_a_store_that_cannot_settle_the_key_still_refuses_the_repeat(
    method, request_, caplog
):
    host = Host(store=FailingStore(method))
    await host.send(request_)
    assert f"{method} failed" in caplog.text
    host.ran.clear()
    assert (await host.send(request_)).error.code == "IDEMPOTENCY_IN_PROGRESS"
    host.now += LEASE_MS + 1
    assert (await host.send(request_)).error.code == "OUTCOME_UNKNOWN"
    assert host.ran == []


async def test_a_key_reserved_after_the_deadline_is_given_back(pass_deadline):
    class SlowStore(InMemoryIdempotencyStore):
        async def reserve(self, *args: Any) -> Any:  # type: ignore[override]
            pass_deadline()
            return super().reserve(*args)

    store = SlowStore()
    host = Host(store=store)
    result = await host.send(_batch("note-write", timeout=60_000))
    assert result.error.code == "BATCH_TIMEOUT"
    assert host.ran == []
    assert store.size == 0


@pytest.mark.parametrize(
    ("method", "names", "applied"),
    [("complete", ("credit-add", "always-fail"), False), ("release", ("note-write",), True)],
)
async def test_a_store_that_never_settles_does_not_hold_the_batch(method, names, applied):
    store = InMemoryIdempotencyStore()
    real = getattr(store, method)

    def settle(scope: str, *args: Any) -> Any:
        return asyncio.Event().wait() if ':atomic"' in scope else real(scope, *args)

    setattr(store, method, settle)
    host = Host(store=store)
    request = _batch(*names, timeout=300)
    result = await asyncio.wait_for(host.send(request), 20)
    # The result the batch reached before its deadline stands.
    assert result.success is applied
    assert (await host.send(request)).error.code == "IDEMPOTENCY_IN_PROGRESS"


async def test_callers_the_context_names_are_kept_apart():
    host = Host()
    await host.send(ROLLS_BACK, actor=ALICE)
    assert (await host.send(ROLLS_BACK, actor=BOB)).error.code == "CONFLICT"
    assert _reason(await host.send(ROLLS_BACK, actor=ALICE)) == "rolled-back"


async def _auth(_name: str, _input: Any, context: Any, next_: Any) -> Any:
    """Names the caller only from middleware, from a value the engine does not read."""
    context.actor = ALICE if context.extra.get("user") == "alice" else BOB
    return await next_()


@pytest.mark.parametrize("asynchronous", [False, True])
async def test_no_caller_whom_only_middleware_names_is_refused_for_another(asynchronous):
    seen: list[Any] = []

    async def bob_meanwhile(context: Any) -> None:
        if not seen:
            seen.append(None)
            seen[0] = await host.send(_batch("note-write"), extra={"user": "bob"})

    class AsyncStore(InMemoryIdempotencyStore):
        async def release(self, *args: Any) -> None:  # type: ignore[override]
            await asyncio.sleep(0)
            super().release(*args)

    host = Host(
        store=AsyncStore() if asynchronous else None,
        middleware=[_auth],
        during={"always-fail": bob_meanwhile},
    )
    await host.send(ROLLS_BACK, extra={"user": "alice"})
    assert seen[0].success
    assert (await host.send(ROLLS_BACK, extra={"user": "bob"})).error.code == "CONFLICT"


async def test_a_batch_cancelled_while_it_gives_the_key_back_still_gives_it_back():
    releasing, answer, released = asyncio.Event(), asyncio.Event(), asyncio.Event()

    class SlowStore(InMemoryIdempotencyStore):
        async def release(self, *args: Any) -> None:  # type: ignore[override]
            releasing.set()
            await answer.wait()
            super().release(*args)
            released.set()

    host = Host(store=SlowStore(), middleware=[_auth])
    running = asyncio.create_task(host.send(ROLLS_BACK, extra={"user": "alice"}))
    await asyncio.wait_for(releasing.wait(), 5)
    running.cancel()
    with pytest.raises(asyncio.CancelledError):
        await running
    answer.set()
    await asyncio.wait_for(released.wait(), 5)
    assert (await host.send(_batch("note-write"), extra={"user": "bob"})).success


async def test_no_refusal_is_kept_when_no_call_got_past_middleware():
    async def cached(name: str, _input: Any, _context: Any, next_: Any) -> Any:
        if name == "credit-add":
            return success({}, undo_command="credit-remove", undo_args={})
        if name == "note-write":
            return await next_()
        return error("RATE_LIMITED", "Slow down", suggestion="Wait")

    host = Host(middleware=[cached])
    assert (await host.send(ROLLS_BACK)).error.code == "RATE_LIMITED"
    assert (await host.send(_batch("note-write"))).success


async def test_the_refusal_is_kept_when_a_handler_runs_a_command_as_someone_else():
    async def nested(context: Any) -> None:
        context.actor = BOB
        await host.server.execute("note-write", {}, context)

    host = Host(during={"credit-add": nested})
    await host.send(ROLLS_BACK, actor=ALICE)
    assert _reason(await host.send(ROLLS_BACK, actor=ALICE)) == "rolled-back"


async def test_no_caller_middleware_names_is_refused_because_of_one_it_left_unnamed():
    async def some(_name: str, _input: Any, context: Any, next_: Any) -> Any:
        if context.extra.get("user") == "bob":
            context.actor = BOB
        return await next_()

    host = Host(middleware=[some])
    await host.send(ROLLS_BACK)
    assert (await host.send(ROLLS_BACK, extra={"user": "bob"})).error.code == "CONFLICT"
    assert _reason(await host.send(ROLLS_BACK)) == "rolled-back"


@pytest.mark.parametrize("service_command", ["credit-remove", "always-fail"])
async def test_the_refusal_is_kept_when_middleware_runs_one_call_as_a_service(service_command):
    async def service(name: str, _input: Any, context: Any, next_: Any) -> Any:
        if name == service_command:
            context.actor = Actor(kind="service", id="ledger")
        return await next_()

    host = Host(middleware=[service])
    await host.send(ROLLS_BACK, actor=ALICE)
    host.ran.clear()
    assert _reason(await host.send(ROLLS_BACK, actor=ALICE)) == "rolled-back"
    assert host.ran == []


async def test_the_refusal_is_kept_when_middleware_runs_a_command_as_someone_else():
    async def audit(name: str, _input: Any, context: Any, next_: Any) -> Any:
        if name != "note-write":
            await host.server.execute("note-write", {}, clone_context_with(context, actor=BOB))
        return await next_()

    host = Host(middleware=[audit])
    await host.send(ROLLS_BACK, actor=ALICE)
    assert _reason(await host.send(ROLLS_BACK, actor=ALICE)) == "rolled-back"


async def test_no_handler_starts_for_a_batch_cancelled_while_a_key_is_given_back():
    cancelled = asyncio.Event()

    class CancellingStore(InMemoryIdempotencyStore):
        def release(self, *args: Any) -> None:
            cancelled.set()
            super().release(*args)

    host = Host(keyed=False, store=CancellingStore(), middleware=[_auth])
    result = await host.send(_batch("note-write"), extra={"user": "alice"}, cancel=cancelled)
    assert result.results[0].result.error.code == "COMMAND_CANCELLED"
    assert host.ran == []
