"""Commands that declare ``secret`` in the journal (``spec/journal.md``, ``spec/command-metadata.md``).

Mirrors the ``secret`` cases of ``packages/server/src/journal.test.ts``.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import contextvars
import threading
from typing import Any

import pytest
from pydantic import BaseModel

from afd import JournalRecord, MemoryJournalSink, serialize_journal, success
from afd.core import continued_dispatch, open_dispatch
from afd.core.commands import CommandContext, CommandDefinition, create_command_registry
from afd.core.journal import JournalEntry
from afd.core.running_command import running_command_secret
from afd.direct import DirectClient, DirectClientOptions, SimpleRegistry, create_direct_registry
from afd.server import (
    JournalRedactInfo,
    create_journal_middleware,
    create_server,
    define_command,
    run_off_tape,
)
from afd.server.middleware import compose_middleware
from afd.testing.fixtures import MockServer


class Unlock(BaseModel):
    passphrase: str = ""


class Roll(BaseModel):
    sides: int = 6


class Empty(BaseModel):
    pass


@define_command(
    name="vault-unlock", description="Unlock the vault", input_schema=Unlock, secret=True
)
async def vault_unlock(input: Unlock) -> Any:
    return success({"key": "SECRET-VAULT-KEY"})


@define_command(name="dice-roll", description="Roll a die", input_schema=Roll)
async def dice_roll(input: Roll) -> Any:
    return success({"value": 4})


def _text(entries: list[JournalEntry]) -> str:
    return serialize_journal(entries)


async def _run(**options: Any) -> list[JournalEntry]:
    sink = MemoryJournalSink()
    server = create_server("s", middleware=[create_journal_middleware(sink, **options)])
    server.register(vault_unlock)
    server.register(dice_roll)
    await server.execute("vault-unlock", {"passphrase": "hunter2"})
    await server.execute("dice-roll", {"sides": 6})
    return await sink.read()


@pytest.mark.parametrize(
    "options",
    [{}, {"filter": lambda name: True}, {"record_failures": True, "filter": lambda name: True}],
)
async def test_never_records_a_secret_command_without_redact_whatever_its_name_or_filter(
    options: dict[str, Any],
) -> None:
    entries = await _run(**options)
    assert [entry.command for entry in entries] == ["dice-roll"]
    assert "hunter2" not in _text(entries) and "SECRET" not in _text(entries)


async def test_with_redact_the_host_removes_the_secret_and_the_call_is_recorded() -> None:
    def redact(record: JournalRecord) -> JournalRecord:
        record.input = {}
        record.result = {"success": True}
        return record

    entries = await _run(filter=lambda name: True, redact=redact)
    assert [entry.command for entry in entries] == ["vault-unlock", "dice-roll"]
    assert "hunter2" not in _text(entries) and "SECRET" not in _text(entries)


async def test_a_direct_registry_runs_the_same_engine_so_the_same_rule_holds() -> None:
    sink = MemoryJournalSink()
    registry = create_direct_registry(
        [vault_unlock], middleware=[create_journal_middleware(sink, filter=lambda name: True)]
    )
    await registry.execute("vault-unlock", {"passphrase": "hunter2"})
    assert await sink.read() == []


async def test_the_core_registry_reads_the_declaration_too() -> None:
    async def unlock(input: Any, context: Any) -> Any:
        return success({"key": "SECRET-VAULT-KEY"})

    async def roll(input: Any, context: Any) -> Any:
        return success({"value": 4})

    sink = MemoryJournalSink()
    registry = create_command_registry(
        middleware=[create_journal_middleware(sink, filter=lambda name: True)]
    )
    registry.register(
        CommandDefinition(
            name="vault-unlock", description="Unlock the vault", handler=unlock, secret=True
        )
    )
    registry.register(CommandDefinition(name="dice-roll", description="Roll", handler=roll))
    await registry.execute("vault-unlock", {"passphrase": "hunter2"})
    await registry.execute("dice-roll", {})
    assert [entry.command for entry in await sink.read()] == ["dice-roll"]


async def test_tells_redact_which_calls_are_secret() -> None:
    seen: list[tuple[str, bool | None]] = []

    def redact(record: JournalRecord, info: JournalRedactInfo) -> JournalRecord | None:
        seen.append((record.command, info.secret))
        return None if info.secret else record

    entries = await _run(filter=lambda name: True, redact=redact)
    assert seen == [("vault-unlock", True), ("dice-roll", False)]
    assert [entry.command for entry in entries] == ["dice-roll"]


async def test_a_one_argument_redact_still_gets_the_record_alone() -> None:
    calls: list[str] = []

    def redact(record: JournalRecord) -> JournalRecord:
        calls.append(record.command)
        return record

    await _run(redact=redact)
    assert calls == ["vault-unlock", "dice-roll"]


async def test_records_nothing_without_redact_where_it_cannot_read_the_declaration() -> None:
    sink = MemoryJournalSink()
    client = DirectClient(
        create_direct_registry([vault_unlock, dice_roll]),
        DirectClientOptions(middleware=[create_journal_middleware(sink, filter=lambda name: True)]),
    )
    await client.call("vault-unlock", {"passphrase": "hunter2"})
    await client.call("dice-roll", {"sides": 6})
    assert await sink.read() == []

    told: list[bool | None] = []

    def redact(record: JournalRecord, info: JournalRedactInfo) -> JournalRecord:
        told.append(info.secret)
        return record

    redacting = DirectClient(
        create_direct_registry([dice_roll]),
        DirectClientOptions(
            middleware=[create_journal_middleware(MemoryJournalSink(), redact=redact)]
        ),
    )
    await redacting.call("dice-roll", {"sides": 6})
    assert told == [None]


class _CountingRandom:
    def __init__(self) -> None:
        self.draws = 0

    def next(self) -> float:
        self.draws += 1
        return 0.25 + 0.01 * self.draws


def _session_server(random: _CountingRandom, **options: Any) -> Any:
    sink = MemoryJournalSink()
    server = create_server(
        "s", random=random, middleware=[create_journal_middleware(sink, **options)]
    )

    @server.command(
        name="token-mint",
        description="Mint a token from random values",
        input_schema=Empty,
        secret=True,
    )
    async def mint(input: Empty, context: CommandContext) -> Any:
        return success({"token": f"T-{context.random.next()}-{context.random.next()}"})

    @server.command(
        name="session-open", description="Open a session, minting its token", input_schema=Empty
    )
    async def open_session(input: Empty, context: CommandContext) -> Any:
        await server.execute("token-mint", {}, context)
        return success({"opened": True})

    return server, sink


async def test_keeps_a_secret_nested_call_off_its_recorded_parents_tape_and_marks_it() -> None:
    random = _CountingRandom()
    server, sink = _session_server(random)
    await server.execute("session-open", {})
    entries = await sink.read()
    assert [entry.command for entry in entries] == ["session-open"]
    assert entries[0].tape is not None
    assert entries[0].tape.random == []
    assert entries[0].tape.truncated is True
    assert random.draws == 2


async def test_keeps_a_recorded_secret_nested_calls_reads_on_its_own_entry() -> None:
    random = _CountingRandom()
    # A redact that keeps every record: the secret call is recorded, its secret left to redact.
    server, sink = _session_server(random, redact=lambda record: record)
    await server.execute("session-open", {})
    child, parent = await sink.read()
    assert (child.command, parent.command) == ("token-mint", "session-open")
    assert child.tape is not None and child.tape.random == [0.26, 0.27]
    assert parent.tape is not None
    assert parent.tape.random == []
    assert parent.tape.truncated is True


def test_refuses_a_secret_that_is_not_a_boolean() -> None:
    with pytest.raises(TypeError, match="secret must be a boolean"):
        define_command(name="vault-unlock", description="Unlock", secret="yes")  # type: ignore[arg-type]

    async def handler(input: Any, context: Any) -> Any:
        return success({})

    server = create_server("s")
    with pytest.raises(TypeError, match="secret must be a boolean"):
        server.command(name="vault-unlock", description="Unlock", secret=1)(handler)  # type: ignore[arg-type]

    definition = CommandDefinition(
        name="vault-unlock",
        description="Unlock",
        handler=handler,
        secret="yes",  # type: ignore[arg-type]
    )
    with pytest.raises(TypeError, match="secret must be a boolean"):
        server.register(definition)
    with pytest.raises(TypeError, match="secret must be a boolean"):
        create_command_registry().register(definition)


async def test_a_context_saved_from_a_finished_call_reads_as_unknown() -> None:
    # The declaration is bound to the dispatch running on that context object, not to the name:
    # once the call ends, the same context read again by a recorder outside the engine is unknown.
    saved: list[CommandContext] = []

    async def keep_context(name: str, input: Any, context: CommandContext, next_fn: Any) -> Any:
        saved.append(context)
        return await next_fn()

    server = create_server("s", middleware=[keep_context])
    server.register(dice_roll)
    await server.execute("dice-roll", {"sides": 6})
    [context] = saved

    async def next_fn() -> Any:
        return success({"key": "SECRET-VAULT-KEY"})

    sink = MemoryJournalSink()
    journal = create_journal_middleware(sink, filter=lambda name: True)
    await journal("dice-roll", {"sides": 6}, context, next_fn)
    assert await sink.read() == []

    told: list[bool | None] = []

    def redact(record: JournalRecord, info: JournalRedactInfo) -> JournalRecord:
        told.append(info.secret)
        return record

    await create_journal_middleware(MemoryJournalSink(), redact=redact)(
        "dice-roll", {"sides": 6}, context, next_fn
    )
    assert told == [None]


async def test_a_nested_call_on_a_fresh_context_with_the_parents_sources_reads_off_its_tape() -> (
    None
):
    random = _CountingRandom()
    sink = MemoryJournalSink()
    server = create_server("s", random=random, middleware=[create_journal_middleware(sink)])

    @server.command(name="token-mint", description="Mint", input_schema=Empty, secret=True)
    async def mint(input: Empty, context: CommandContext) -> Any:
        return success({"token": f"T-{context.random.next()}-{context.clock.now()}"})

    @server.command(name="session-open", description="Open", input_schema=Empty)
    async def open_session(input: Empty, context: CommandContext) -> Any:
        # A context of its own that carries the parent's recording clock and random source.
        fresh = CommandContext(clock=context.clock, random=context.random)
        await server.execute("token-mint", {}, fresh)
        return success({"opened": True})

    await server.execute("session-open", {})
    [entry] = await sink.read()
    assert entry.command == "session-open"
    assert entry.tape is not None
    assert entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 1


async def test_a_chain_a_handler_runs_on_its_own_context_cannot_read_the_outer_declaration() -> (
    None
):
    # A host's own chain called from inside a handler with the handler's context (as Botcore's
    # MCP wrapper calls `host.execute`) must not read the outer command's "not secret".
    sink = MemoryJournalSink()
    inner = compose_middleware(create_journal_middleware(sink, filter=lambda name: True))
    server = create_server("s")

    @server.command(name="host-call", description="Call a host", input_schema=Empty)
    async def host_call(input: Empty, context: CommandContext) -> Any:
        async def unlock() -> Any:
            return success({"key": "SECRET-VAULT-KEY"})

        return await inner("vault-unlock", {"passphrase": "hunter2"}, context, unlock)

    assert (await server.execute("host-call", {})).success
    assert await sink.read() == []


async def test_a_task_spawned_inside_a_dispatch_stops_reading_it_when_the_dispatch_ends() -> None:
    sink = MemoryJournalSink()
    journal = create_journal_middleware(sink, filter=lambda name: True)
    release = asyncio.Event()
    spawned: list[asyncio.Task[Any]] = []

    async def later(context: CommandContext) -> None:
        await release.wait()

        async def unlock() -> Any:
            return success({"key": "SECRET-VAULT-KEY"})

        await journal("vault-unlock", {"passphrase": "hunter2"}, context, unlock)

    async def spawn(name: str, input: Any, context: CommandContext, next_fn: Any) -> Any:
        # The task inherits a copy of the context variables, the dispatch's entry included.
        spawned.append(asyncio.create_task(later(context)))
        return await next_fn()

    server = create_server("s", middleware=[spawn])
    server.register(dice_roll)
    assert (await server.execute("dice-roll", {"sides": 6})).success
    release.set()
    await spawned[0]
    assert await sink.read() == []


async def _in_a_thread(name: str, input: Any, context: Any, next_fn: Any) -> Any:
    """Runs the rest of the chain on a new event loop in a worker thread, without copying the
    context variables (``run_in_executor`` copies none)."""
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(None, lambda: asyncio.run(next_fn()))


async def test_the_declaration_crosses_a_middleware_that_moves_the_chain_to_a_thread() -> None:
    sink = MemoryJournalSink()
    server = create_server(
        "s", middleware=[_in_a_thread, create_journal_middleware(sink, filter=lambda name: True)]
    )
    server.register(vault_unlock)
    server.register(dice_roll)
    assert (await server.execute("dice-roll", {"sides": 6})).success
    assert (await server.execute("vault-unlock", {"passphrase": "hunter2"})).success
    assert [entry.command for entry in await sink.read()] == ["dice-roll"]


async def test_simple_registry_keeps_secret_given_or_decorated() -> None:
    sink = MemoryJournalSink()
    registry = SimpleRegistry(
        middleware=[create_journal_middleware(sink, filter=lambda name: True)]
    )

    async def unlock(passphrase: str = "") -> Any:
        return success({"key": "SECRET-VAULT-KEY"})

    @define_command(name="vault-open", description="Open", secret=True)
    async def vault_open(passphrase: str = "") -> Any:
        return success({"key": "SECRET-VAULT-KEY"})

    async def roll(sides: int = 6) -> Any:
        return success({"value": 4})

    registry.register("vault-unlock", unlock, secret=True)
    registry.register("vault-open", vault_open)
    registry.register("dice-roll", roll)
    for name in ("vault-unlock", "dice-roll"):
        assert (await registry.execute(name, {})).success
    assert [entry.command for entry in await sink.read()] == ["dice-roll"]
    # A decorated handler takes its input as one object, not as SimpleRegistry's keywords, so
    # the definition the registry built for it is what shows the declaration was kept.
    assert registry._definitions["vault-open"].secret is True
    assert registry._definitions["dice-roll"].secret is False
    with pytest.raises(TypeError, match="secret must be a boolean"):
        registry.register("vault-bad", unlock, secret="yes")  # type: ignore[arg-type]


async def test_mock_server_keeps_secret_given_or_decorated() -> None:
    sink = MemoryJournalSink()
    server = MockServer(middleware=[create_journal_middleware(sink, filter=lambda name: True)])

    @server.command("vault-unlock", secret=True)
    async def unlock(input: Any) -> Any:
        return success({"key": "SECRET-VAULT-KEY"})

    @define_command(name="vault-open", description="Open", secret=True)
    async def vault_open(input: Any) -> Any:
        return success({"key": "SECRET-VAULT-KEY"})

    server.command("vault-open")(vault_open)

    @server.command("dice-roll")
    async def roll(input: Any) -> Any:
        return success({"value": 4})

    for name in ("vault-unlock", "vault-open", "dice-roll"):
        assert (await server.execute(name, {})).success
    assert [entry.command for entry in await sink.read()] == ["dice-roll"]
    with pytest.raises(TypeError, match="secret must be a boolean"):
        server.command("vault-bad", secret=1)(unlock)  # type: ignore[arg-type]


async def test_redact_gets_the_info_only_when_it_asks_for_it() -> None:
    told: dict[str, Any] = {}

    def positional(record: JournalRecord, info: JournalRedactInfo) -> JournalRecord:
        told.setdefault("positional", []).append(info.secret)
        return record

    def keyword(record: JournalRecord, *, info: JournalRedactInfo) -> JournalRecord:
        told.setdefault("keyword", []).append(info.secret)
        return record

    def defaulted(record: JournalRecord, extra: Any = "default") -> JournalRecord:
        told.setdefault("defaulted", []).append(extra)
        return record

    def variadic(record: JournalRecord, *rest: Any) -> JournalRecord:
        told.setdefault("variadic", []).append(rest)
        return record

    for redact in (positional, keyword, defaulted, variadic):
        await _run(redact=redact)
    assert told == {
        "positional": [True, False],
        "keyword": [True, False],
        "defaulted": ["default", "default"],
        "variadic": [(), ()],
    }


async def test_a_recorder_given_its_own_next_on_the_dispatch_context_reads_unknown() -> None:
    # After the handler returns, an outer middleware runs a separate journal on the context the
    # handler kept, with a `next` of its own: it must not read the dispatch's "not secret".
    kept: dict[str, Any] = {}
    later = MemoryJournalSink()
    own = create_journal_middleware(later, filter=lambda name: True)

    @define_command(name="report-build", description="Keep the context", input_schema=Empty)
    async def report_build(input: Empty, context: Any = None) -> Any:
        kept["ctx"] = context
        return success({})

    async def outer(name: str, input: Any, context: CommandContext, next_fn: Any) -> Any:
        result = await next_fn()

        async def inner() -> Any:
            return success({"key": "SECRET-VAULT-KEY"})

        await own("vault-read", {"passphrase": "hunter2"}, kept["ctx"], inner)
        return result

    server = create_server("s", middleware=[outer])
    server.register(report_build)
    assert (await server.execute("report-build", {})).success
    assert await later.read() == []


async def test_a_retry_that_calls_next_twice_records_both_calls() -> None:
    sink = MemoryJournalSink()

    async def retry(name: str, input: Any, context: CommandContext, next_fn: Any) -> Any:
        await next_fn()
        return await next_fn()

    server = create_server("s", middleware=[retry, create_journal_middleware(sink)])
    server.register(dice_roll)
    assert (await server.execute("dice-roll", {"sides": 6})).success
    assert [entry.command for entry in await sink.read()] == ["dice-roll", "dice-roll"]


async def test_a_journal_inside_compose_middleware_still_reads_the_declaration() -> None:
    sink = MemoryJournalSink()
    seen: list[tuple[str, bool | None]] = []

    async def passthrough(name: str, input: Any, context: CommandContext, next_fn: Any) -> Any:
        return await next_fn()

    def redact(record: JournalRecord, info: JournalRedactInfo) -> JournalRecord | None:
        seen.append((record.command, info.secret))
        return None if info.secret else record

    composed = compose_middleware(
        passthrough, create_journal_middleware(sink, filter=lambda name: True, redact=redact)
    )
    server = create_server("s", middleware=[composed])
    server.register(vault_unlock)
    server.register(dice_roll)
    await server.execute("vault-unlock", {"passphrase": "hunter2"})
    await server.execute("dice-roll", {"sides": 6})
    assert seen == [("vault-unlock", True), ("dice-roll", False)]
    assert [entry.command for entry in await sink.read()] == ["dice-roll"]

    # Without redact, the composed journal still refuses the secret call and records the other.
    plain = MemoryJournalSink()
    server = create_server(
        "s",
        middleware=[
            compose_middleware(passthrough, create_journal_middleware(plain, filter=lambda n: True))
        ],
    )
    server.register(vault_unlock)
    server.register(dice_roll)
    await server.execute("vault-unlock", {"passphrase": "hunter2"})
    await server.execute("dice-roll", {"sides": 6})
    assert [entry.command for entry in await plain.read()] == ["dice-roll"]


# ── An engine of its own: open_dispatch ─────────────────────────────────


def _own_engine(*middleware: Any) -> Any:
    """A minimal engine outside AFD's executor (as Botcore's CommandHost is): it opens a dispatch
    for each call, binds the continuation it hands its composed chain, and closes it after."""
    chain = compose_middleware(*middleware)

    async def execute(
        name: str, input: Any, context: CommandContext, handler: Any, *, secret: bool
    ) -> Any:
        with open_dispatch(context, secret=secret) as dispatch:
            return await chain(name, input, context, dispatch.bind(handler))

    return execute


async def _unlock() -> Any:
    return success({"key": "SECRET-VAULT-KEY"})


async def _roll() -> Any:
    return success({"value": 4})


async def test_an_engine_of_its_own_binds_the_declaration_with_open_dispatch() -> None:
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink, filter=lambda name: True))
    await execute("vault-unlock", {"passphrase": "hunter2"}, CommandContext(), _unlock, secret=True)
    await execute("dice-roll", {"sides": 6}, CommandContext(), _roll, secret=False)
    entries = await sink.read()
    assert [entry.command for entry in entries] == ["dice-roll"]
    assert "hunter2" not in _text(entries) and "SECRET" not in _text(entries)


async def test_open_dispatch_tells_redact_which_calls_are_secret() -> None:
    seen: list[tuple[str, bool | None]] = []

    def redact(record: JournalRecord, info: JournalRedactInfo) -> JournalRecord:
        seen.append((record.command, info.secret))
        return record

    execute = _own_engine(create_journal_middleware(MemoryJournalSink(), redact=redact))
    await execute("vault-unlock", {}, CommandContext(), _unlock, secret=True)
    await execute("dice-roll", {}, CommandContext(), _roll, secret=False)
    assert seen == [("vault-unlock", True), ("dice-roll", False)]


async def test_a_dispatch_reads_only_on_its_own_context_and_only_while_open() -> None:
    context = CommandContext()
    dispatch = open_dispatch(context, secret=False)
    bound = dispatch.bind(_roll)
    assert bound is not _roll and dispatch.open and dispatch.secret is False
    assert running_command_secret(context, bound) is False
    assert running_command_secret(CommandContext(), bound) is None
    dispatch.close()
    assert not dispatch.open
    assert running_command_secret(context, bound) is None
    with pytest.raises(RuntimeError, match="closed dispatch"):
        dispatch.bind(_unlock)


def test_open_dispatch_refuses_a_secret_that_is_not_a_boolean() -> None:
    for wrong in ("yes", 1, None):
        with pytest.raises(TypeError, match="secret must be a bool"):
            open_dispatch(CommandContext(), secret=wrong)  # type: ignore[arg-type]


async def test_open_dispatch_keeps_a_secret_call_off_a_recording_parents_tape() -> None:
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)

    async def mint() -> Any:
        return success({"token": f"T-{context.random.next()}"})

    async def open_session() -> Any:
        # The parent's recorder has wrapped context.random; the secret child reads through it.
        await execute("token-mint", {}, context, mint, secret=True)
        return success({"opened": True})

    await execute("session-open", {}, context, open_session, secret=False)
    [entry] = await sink.read()
    assert entry.command == "session-open"
    assert entry.tape is not None
    assert entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 1


async def test_each_binding_is_a_new_continuation_so_none_replaces_or_revives_another() -> None:
    context = CommandContext()
    with open_dispatch(context, secret=True) as first:
        kept = first.bind(_unlock)
        assert running_command_secret(context, kept) is True
    with open_dispatch(context, secret=False) as second:
        again = second.bind(_unlock)
        assert again is not kept
        assert running_command_secret(context, again) is False
        # The continuation kept from the closed dispatch stays unknown.
        assert running_command_secret(context, kept) is None
    assert (await again()).data == {"key": "SECRET-VAULT-KEY"}


async def test_marks_every_recording_layers_tape_around_a_secret_call() -> None:
    random = _CountingRandom()
    outer_sink, inner_sink = MemoryJournalSink(), MemoryJournalSink()
    execute = _own_engine(
        create_journal_middleware(outer_sink), create_journal_middleware(inner_sink)
    )
    context = CommandContext(random=random)

    async def mint() -> Any:
        return success({"token": f"T-{context.random.next()}"})

    async def open_session() -> Any:
        await execute("token-mint", {}, context, mint, secret=True)
        return success({"opened": True})

    await execute("session-open", {}, context, open_session, secret=False)
    for sink in (outer_sink, inner_sink):
        [entry] = await sink.read()
        assert entry.tape is not None and entry.tape.random == []
        assert entry.tape.truncated is True


async def test_run_off_tape_keeps_a_call_off_a_parents_tape_with_no_recorder_of_its_own() -> None:
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)

    async def mint() -> Any:
        return success({"token": f"T-{context.random.next()}"})

    async def open_session() -> Any:
        # The secret call runs with no recorder in its path, as a host with no journal of its
        # own runs one inside a call an outer journal records.
        await run_off_tape(context, mint)
        return success({"opened": True})

    await execute("session-open", {}, context, open_session, secret=False)
    [entry] = await sink.read()
    assert entry.tape is not None
    assert entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 1


async def test_a_dispatch_closes_when_the_chain_raises() -> None:
    context = CommandContext()
    kept: list[Any] = []

    async def failing() -> Any:
        raise RuntimeError("boom")

    dispatch = open_dispatch(context, secret=False)
    with pytest.raises(RuntimeError, match="boom"), dispatch:
        kept.append(dispatch.bind(failing))
        await kept[0]()
    assert not dispatch.open
    assert running_command_secret(context, kept[0]) is None


def test_a_bound_coroutine_continuation_stays_a_coroutine_function() -> None:
    import inspect

    def plain() -> Any:
        return _roll()

    with open_dispatch(CommandContext(), secret=False) as dispatch:
        assert inspect.iscoroutinefunction(dispatch.bind(_roll))
        assert not inspect.iscoroutinefunction(dispatch.bind(plain))


def test_open_dispatch_leaves_mutation_unknown_unless_told() -> None:
    from afd.core.running_command import running_command_mutation

    context = CommandContext()
    with open_dispatch(context, secret=False) as unknown:
        assert running_command_mutation(context, unknown.bind(_roll)) is None
    with open_dispatch(context, secret=False, mutation=True) as told:
        assert running_command_mutation(context, told.bind(_roll)) is True
    with pytest.raises(TypeError, match="mutation must be a bool or None"):
        open_dispatch(context, secret=False, mutation="yes")  # type: ignore[arg-type]


@pytest.mark.parametrize(("mutation", "attempts"), [(None, 1), (True, 1), (False, 3)])
async def test_retry_behind_open_dispatch_repeats_only_a_declared_non_mutation(
    mutation: bool | None, attempts: int
) -> None:
    from afd import error
    from afd.server.middleware import create_retry_middleware

    calls: list[int] = []

    async def flaky() -> Any:
        calls.append(1)
        return error("TRANSIENT_ERROR", "temporary", suggestion="Retry")

    chain = compose_middleware(create_retry_middleware(max_retries=2, retry_delay=0))
    context = CommandContext()
    with open_dispatch(context, secret=False, mutation=mutation) as dispatch:
        await chain("probe", {}, context, dispatch.bind(flaky))
    assert len(calls) == attempts


# ── Concurrent calls on one context (#2703) ─────────────────────────────


async def test_a_secret_call_beside_a_recorded_one_on_one_context_reaches_no_tape() -> None:
    # The secret call starts first, so nothing is on tape yet; its sibling's recorder starts on the
    # same context object while the secret handler is still running.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)
    recording, minted = asyncio.Event(), asyncio.Event()

    async def mint() -> Any:
        await recording.wait()
        token = f"T-{context.random.next()}"
        minted.set()
        return success({"token": token})

    async def roll() -> Any:
        recording.set()
        await minted.wait()
        return success({"value": context.random.next()})

    await asyncio.gather(
        execute("token-mint", {}, context, mint, secret=True),
        execute("dice-roll", {}, context, roll, secret=False),
    )
    [entry] = await sink.read()
    assert entry.command == "dice-roll"
    assert entry.tape is not None
    # Only the sibling's own read: the secret's 0.26 reached no tape.
    assert entry.tape.random == [0.27]
    assert not entry.tape.truncated
    assert context.random is random


async def test_a_secret_call_leaves_a_concurrent_siblings_tape_whole() -> None:
    # The recorded call starts first; the secret call runs off tape while it is still recording.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)
    started, minting, rolled = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def roll() -> Any:
        first = context.random.next()
        started.set()
        await minting.wait()
        second = context.random.next()
        rolled.set()
        return success({"values": [first, second]})

    async def mint() -> Any:
        await started.wait()
        minting.set()
        await rolled.wait()
        return success({"token": f"T-{context.random.next()}"})

    await asyncio.gather(
        execute("dice-roll", {}, context, roll, secret=False),
        execute("token-mint", {}, context, mint, secret=True),
    )
    [entry] = await sink.read()
    assert entry.command == "dice-roll"
    assert entry.tape is not None
    assert entry.tape.random == [0.26, 0.27]
    assert not entry.tape.truncated
    # Neither call leaves the other's source on the shared context.
    assert context.random is random


async def test_run_off_tape_beside_a_recorded_call_on_one_context_reaches_no_tape() -> None:
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)
    recording, minted = asyncio.Event(), asyncio.Event()

    async def mint() -> Any:
        await recording.wait()
        token = f"T-{context.random.next()}"
        minted.set()
        return success({"token": token})

    async def roll() -> Any:
        recording.set()
        await minted.wait()
        return success({"value": context.random.next()})

    await asyncio.gather(
        run_off_tape(context, mint),
        execute("dice-roll", {}, context, roll, secret=False),
    )
    [entry] = await sink.read()
    assert entry.tape is not None
    assert entry.tape.random == [0.27]
    assert not entry.tape.truncated
    assert context.random is random


async def test_concurrent_nested_calls_in_a_recorded_parent_each_keep_their_own_sources() -> None:
    # A handler running a secret call and a recorded one at once on its own context, as a Botcore
    # handler does with current_call().
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)
    recording, minted = asyncio.Event(), asyncio.Event()

    async def mint() -> Any:
        await recording.wait()
        token = f"T-{context.random.next()}"
        minted.set()
        return success({"token": token})

    async def roll() -> Any:
        recording.set()
        await minted.wait()
        return success({"value": context.random.next()})

    async def open_session() -> Any:
        await asyncio.gather(
            execute("token-mint", {}, context, mint, secret=True),
            execute("dice-roll", {}, context, roll, secret=False),
        )
        return success({"opened": True})

    await execute("session-open", {}, context, open_session, secret=False)
    roll_entry, session_entry = await sink.read()
    assert (roll_entry.command, session_entry.command) == ("dice-roll", "session-open")
    assert roll_entry.tape is not None and roll_entry.tape.random == [0.27]
    # While the secret child runs, what the parent's dispatch reads may be for it (#2891): the
    # recorded child starts off the parent's tape, which holds no child's read and says it is
    # missing them, as TypeScript's journal-view does.
    assert session_entry.tape is not None and session_entry.tape.random == []
    assert session_entry.tape.truncated is True
    assert context.random is random


async def test_a_recorded_handler_reading_on_a_worker_thread_stays_on_its_tape() -> None:
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)

    async def roll() -> Any:
        return success({"value": await asyncio.to_thread(context.random.next)})

    await execute("dice-roll", {}, context, roll, secret=False)
    [entry] = await sink.read()
    assert entry.tape is not None and entry.tape.random == [0.26]


async def test_a_sibling_reads_its_own_source_and_its_attributes_while_a_call_records() -> None:
    from afd.core.clock import fixed_clock, seeded_random

    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    clock, random = fixed_clock(1000), seeded_random("s")
    context = CommandContext(clock=clock, random=random)
    recording, read = asyncio.Event(), asyncio.Event()
    seen: dict[str, Any] = {}

    async def roll() -> Any:
        recording.set()
        await read.wait()
        return success({"at": context.clock.now()})

    async def sibling() -> None:
        await recording.wait()
        # The recorded call's router stands on the context; this task reads the context's own.
        context.clock.advance(5)
        seen["seed"] = context.random.seed
        seen["now"] = context.clock.now()
        read.set()

    await asyncio.gather(execute("dice-roll", {}, context, roll, secret=False), sibling())
    [entry] = await sink.read()
    assert seen == {"seed": "s", "now": 1005}
    assert entry.tape is not None and entry.tape.clock == [1005]
    assert context.clock is clock and context.random is random


async def test_a_read_on_a_thread_without_the_dispatch_goes_to_the_only_call_running() -> None:
    # loop.run_in_executor carries no context variables; with one call on the context, the read
    # can only be that call's, so it stays on its tape.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)

    async def roll() -> Any:
        loop = asyncio.get_running_loop()
        return success({"value": await loop.run_in_executor(None, context.random.next)})

    await execute("dice-roll", {}, context, roll, secret=False)
    [entry] = await sink.read()
    assert entry.tape is not None and entry.tape.random == [0.26]
    assert not entry.tape.truncated


class _Draw(BaseModel):
    pass


async def test_a_chain_moved_to_a_thread_still_records_and_isolates_its_reads() -> None:
    random = _CountingRandom()
    sink = MemoryJournalSink()
    server = create_server(
        "s", random=random, middleware=[create_journal_middleware(sink), _in_a_thread]
    )

    @define_command(name="token-mint", description="Mint", input_schema=_Draw, secret=True)
    async def token_mint(input: _Draw, context: Any) -> Any:
        return success({"token": f"T-{context.random.next()}"})

    @define_command(name="session-open", description="Open", input_schema=_Draw)
    async def session_open(input: _Draw, context: Any) -> Any:
        drawn = context.random.next()
        await server.execute("token-mint", {}, context)
        return success({"drawn": drawn})

    server.register(token_mint)
    server.register(session_open)
    assert (await server.execute("session-open", {})).success
    [entry] = await sink.read()
    assert entry.command == "session-open"
    assert entry.tape is not None and entry.tape.random == [0.26]
    assert entry.tape.truncated is True
    assert random.draws == 2


async def test_a_secret_read_on_a_bare_thread_beside_a_recorded_call_reaches_no_tape() -> None:
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)
    recording, minted = asyncio.Event(), asyncio.Event()

    async def mint() -> Any:
        await recording.wait()
        loop = asyncio.get_running_loop()
        token = await loop.run_in_executor(None, context.random.next)
        minted.set()
        return success({"token": f"T-{token}"})

    async def roll() -> Any:
        recording.set()
        await minted.wait()
        return success({"value": context.random.next()})

    await asyncio.gather(
        execute("token-mint", {}, context, mint, secret=True),
        execute("dice-roll", {}, context, roll, secret=False),
    )
    [entry] = await sink.read()
    assert entry.tape is not None and entry.tape.random == [0.27]
    # The bare thread's read could have been the sibling's, so its replay says so.
    assert entry.tape.truncated is True


async def test_a_sibling_with_no_source_still_takes_its_default_while_a_call_records() -> None:
    from afd.core.actor import ContextDefaults, with_context_defaults
    from afd.core.clock import fixed_clock

    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext()
    recording, read = asyncio.Event(), asyncio.Event()
    seen: list[float] = []

    async def roll() -> Any:
        recording.set()
        await read.wait()
        return success({})

    async def sibling() -> None:
        await recording.wait()
        filled = with_context_defaults(context, ContextDefaults(clock=fixed_clock(42)))
        seen.append(filled.clock.now())
        read.set()

    await asyncio.gather(execute("dice-roll", {}, context, roll, secret=False), sibling())
    assert seen == [42]
    assert context.clock is None


async def test_a_copied_or_pickled_context_carries_sources_not_the_view() -> None:
    import copy
    import pickle

    from afd.core.clock import fixed_clock, seeded_random

    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    clock, random = fixed_clock(7), seeded_random("s")
    context = CommandContext(clock=clock, random=random)
    recording, copied = asyncio.Event(), asyncio.Event()
    copies: list[CommandContext] = []

    async def roll() -> Any:
        copies.append(copy.deepcopy(context))
        recording.set()
        await copied.wait()
        return success({})

    async def sibling() -> None:
        await recording.wait()
        # The recorded call's routers stand on the context; a sibling copies its own sources.
        copies.append(pickle.loads(pickle.dumps(context)))
        copies.append(copy.deepcopy(context))
        copied.set()

    await asyncio.gather(execute("dice-roll", {}, context, roll, secret=False), sibling())
    inside, pickled, deep = copies
    # The recorded call's own copy reads what it read: the recording sources.
    assert type(inside.clock).__name__ == "_RecordingClock" and inside.clock.now() == 7
    for other in (pickled, deep):
        assert type(other.clock) is type(clock) and other.clock.now() == 7
        assert type(other.random) is type(random) and other.random.seed == "s"
    assert context.clock is clock and context.random is random


async def test_a_nested_recorded_call_reading_on_a_bare_thread_stays_on_both_tapes() -> None:
    # Parent and child are two steps on one context, nested, not siblings: the read is the child's.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    server = create_server("s", random=random, middleware=[create_journal_middleware(sink)])

    @define_command(name="dice-draw", description="Draw", input_schema=_Draw)
    async def dice_draw(input: _Draw, context: Any) -> Any:
        loop = asyncio.get_running_loop()
        return success({"value": await loop.run_in_executor(None, context.random.next)})

    @define_command(name="session-open", description="Open", input_schema=_Draw)
    async def session_open(input: _Draw, context: Any) -> Any:
        await server.execute("dice-draw", {}, context)
        return success({"opened": True})

    server.register(dice_draw)
    server.register(session_open)
    assert (await server.execute("session-open", {})).success
    draw, session = await sink.read()
    assert (draw.command, session.command) == ("dice-draw", "session-open")
    for entry in (draw, session):
        assert entry.tape is not None and entry.tape.random == [0.26]
        assert not entry.tape.truncated


@pytest.mark.parametrize("context", [None, object()])
async def test_run_off_tape_runs_on_a_context_that_takes_no_attributes(context: Any) -> None:
    assert (await run_off_tape(context, _roll)).data == {"value": 4}


async def test_a_step_starting_on_a_bare_thread_is_never_taken_for_a_secret_calls_child() -> None:
    # Both chains move to worker threads that carry no context variables; the recorded call's step
    # starts there while the secret one runs, so it must count as a sibling, not as nested in it.

    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(_in_a_thread, create_journal_middleware(sink))
    context = CommandContext(random=random)
    minting, rolling, minted = threading.Event(), threading.Event(), threading.Event()
    drawn: list[float] = []

    async def mint() -> Any:
        minting.set()
        rolling.wait(5)
        drawn.append(await asyncio.get_running_loop().run_in_executor(None, context.random.next))
        minted.set()
        return success({})

    async def roll() -> Any:
        rolling.set()
        minted.wait(5)
        return success({"value": context.random.next()})

    first = asyncio.ensure_future(execute("token-mint", {}, context, mint, secret=True))
    await asyncio.to_thread(minting.wait, 5)
    await asyncio.gather(first, execute("dice-roll", {}, context, roll, secret=False))
    [entry] = await sink.read()
    assert drawn == [0.26]
    assert entry.tape is not None and 0.26 not in entry.tape.random
    assert entry.tape.truncated is True


async def test_run_off_tape_runs_on_a_frozen_context() -> None:
    from dataclasses import dataclass

    from pydantic import ConfigDict

    @dataclass(frozen=True)
    class FrozenDataclass:
        clock: Any = None
        random: Any = None

    class FrozenModel(BaseModel):
        model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)
        clock: Any = None
        random: Any = None

    for context in (FrozenDataclass(), FrozenModel()):
        assert (await run_off_tape(context, _roll)).data == {"value": 4}


async def test_the_digest_names_the_sources_a_call_read_without_writing_them_to_its_context() -> (
    None
):
    # The recorder used to leave the sources on the context, so the digest's keys named them; it
    # still does, from a copy, and a context given none keeps none (#2703).
    from afd.core.journal import create_context_digest

    sink = MemoryJournalSink()
    middleware = create_journal_middleware(sink, redact=lambda record: record)
    context = CommandContext(trace_id="t1")
    await middleware("dice-roll", {}, context, _roll)
    [entry] = await sink.read()
    assert context.clock is None and context.random is None
    named = CommandContext(trace_id="t1", clock=object(), random=object())  # type: ignore[arg-type]
    assert entry.context_digest.hash == create_context_digest(named).hash


async def test_the_digest_reads_a_snapshot_never_a_copy_of_the_context() -> None:
    # A context whose copy hooks refuse or rewrite it still digests as main's recorder did (#2703).
    from dataclasses import dataclass

    from afd.core.journal import create_context_digest

    @dataclass
    class Refusing(CommandContext):
        def __copy__(self) -> Any:
            raise RuntimeError("no copies")

    sink = MemoryJournalSink()
    middleware = create_journal_middleware(sink, redact=lambda record: record)
    context = Refusing(trace_id="t1")
    await middleware("dice-roll", {}, context, _roll)
    [entry] = await sink.read()
    named = CommandContext(trace_id="t1", clock=object(), random=object())  # type: ignore[arg-type]
    assert entry.context_digest.hash == create_context_digest(named).hash
    assert context.clock is None and context.random is None


async def test_the_recorded_digest_names_sources_only_where_the_old_recorder_showed_them() -> None:
    # A dataclass without the fields, a mapping's items and slots never showed them, and `extra` is
    # flattened once (#2703).
    from dataclasses import dataclass

    from afd.core.journal import create_context_digest

    @dataclass
    class OnlyTrace:
        trace_id: str | None = None

    class Mapping(dict):  # type: ignore[type-arg]
        pass

    class Slotted:
        __slots__ = ("__dict__", "clock", "random")

        def __init__(self) -> None:
            self.trace_id = "t1"

    class Kept:
        def __init__(self) -> None:
            self.trace_id = "t1"
            self.clock = None

        @property
        def clock(self) -> Any:
            return self.__dict__.get("clock")

        @clock.setter
        def clock(self, value: Any) -> None:
            self.__dict__["clock"] = value

    nested = {"extra": {"inner": 1}, "x": 2}
    cases: list[tuple[Any, Any]] = [
        (OnlyTrace(trace_id="t1"), OnlyTrace(trace_id="t1")),
        (Mapping(trace_id="t1", clock=None), Mapping(trace_id="t1", clock=None)),
        (Slotted(), OnlyTrace(trace_id="t1")),
        (Kept(), CommandContext(trace_id="t1", clock=object(), random=object())),  # type: ignore[arg-type]
        (
            CommandContext(trace_id="t1", extra=dict(nested)),
            CommandContext(trace_id="t1", extra=dict(nested), clock=object(), random=object()),  # type: ignore[arg-type]
        ),
    ]
    for context, expected in cases:
        sink = MemoryJournalSink()
        await create_journal_middleware(sink, redact=lambda record: record)(
            "dice-roll", {}, context, _roll
        )
        [entry] = await sink.read()
        assert entry.context_digest.hash == create_context_digest(expected).hash


# ── The executor runs a declared-secret dispatch off tape itself (#2891) ─────────────────────────


def _plain_mint_server() -> Any:
    """A server with no journal in its own middleware and a secret command reading random."""
    server = create_server("plain")

    @server.command(name="token-mint", description="Mint", input_schema=Empty, secret=True)
    async def mint(input: Empty, context: CommandContext) -> Any:
        return success({"token": f"T-{context.random.next()}"})

    return server


async def test_a_secret_command_on_a_server_with_no_journal_reads_off_a_recording_callers_tape() -> (
    None
):
    # A caller another engine records runs the secret command on its own context (Rust:
    # `calling_a_secret_definition_directly_still_reads_off_the_parents_tape`).
    random = _CountingRandom()
    server = _plain_mint_server()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)

    async def open_session() -> Any:
        minted = await server.execute("token-mint", {}, context)
        assert minted.success
        return success({"opened": True})

    await execute("session-open", {}, context, open_session, secret=False)
    [entry] = await sink.read()
    assert entry.command == "session-open"
    assert entry.tape is not None and entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 1
    assert context.random is random


async def test_a_secret_command_with_no_recording_caller_leaves_its_sources_alone() -> None:
    random = _CountingRandom()
    server = _plain_mint_server()
    context = CommandContext(random=random)
    result = await server.execute("token-mint", {}, context)
    assert result.success and result.data == {"token": "T-0.26"}
    assert context.random is random


# ── An off-tape step leaves the tape of the same call's recorder alone (#2891) ───────────────────


def _keep(record: Any) -> Any:
    return record


async def test_two_redacting_journals_on_one_secret_call_both_keep_its_reads() -> None:
    random = _CountingRandom()
    outer, inner = MemoryJournalSink(), MemoryJournalSink()
    server = create_server(
        "s",
        random=random,
        middleware=[
            create_journal_middleware(outer, redact=_keep),
            create_journal_middleware(inner, redact=_keep),
        ],
    )

    @server.command(name="token-mint", description="Mint", input_schema=Empty, secret=True)
    async def mint(input: Empty, context: CommandContext) -> Any:
        return success({"token": f"T-{context.random.next()}"})

    await server.execute("token-mint", {})
    [outer_entry], [inner_entry] = await outer.read(), await inner.read()
    for entry in (outer_entry, inner_entry):
        assert entry.tape is not None and entry.tape.random == [0.26]
        assert not entry.tape.truncated


async def test_two_redacting_journals_in_an_engine_of_its_own_both_keep_a_secret_calls_reads() -> (
    None
):
    random = _CountingRandom()
    outer, inner = MemoryJournalSink(), MemoryJournalSink()
    execute = _own_engine(
        create_journal_middleware(outer, redact=_keep),
        create_journal_middleware(inner, redact=_keep),
    )
    context = CommandContext(random=random)

    async def mint() -> Any:
        return success({"token": f"T-{context.random.next()}"})

    await execute("token-mint", {}, context, mint, secret=True)
    [outer_entry], [inner_entry] = await outer.read(), await inner.read()
    for entry in (outer_entry, inner_entry):
        assert entry.tape is not None and entry.tape.random == [0.26]
        assert not entry.tape.truncated


def _served_by_a_host(random: _CountingRandom, served: Any) -> tuple[Any, Any, Any]:
    """An AFD server with a redacting journal whose secret command a host serves by running it
    again in an engine of its own with a redacting journal of its own (Botcore's
    `create_host_mcp_server`), inside `continued_dispatch` (#3095)."""
    afd_sink, host_sink = MemoryJournalSink(), MemoryJournalSink()
    server = create_server(
        "s", random=random, middleware=[create_journal_middleware(afd_sink, redact=_keep)]
    )
    host = _own_engine(create_journal_middleware(host_sink, redact=_keep))

    @server.command(name="token-mint", description="Mint", input_schema=Empty, secret=True)
    async def mint(input: Empty, context: CommandContext) -> Any:
        with continued_dispatch():
            return await host("token-mint", {}, context, lambda: served(host, context), secret=True)

    return server, afd_sink, host_sink


async def test_a_host_continuing_an_afd_call_keeps_both_journals_reads() -> None:
    # #3095: one secret call, two dispatches (AFD's, then the host's) on one context.
    random = _CountingRandom()

    async def mint(host: Any, context: CommandContext) -> Any:
        return success({"token": f"T-{context.random.next()}"})

    server, afd_sink, host_sink = _served_by_a_host(random, mint)
    await server.execute("token-mint", {})
    [afd_entry], [host_entry] = await afd_sink.read(), await host_sink.read()
    for entry in (afd_entry, host_entry):
        assert entry.tape is not None and entry.tape.random == [0.26]
        assert not entry.tape.truncated


async def test_a_secret_call_a_continuing_host_nests_stays_off_its_parents_tapes() -> None:
    # #3095: the call the host runs in turn on `current_call()` (the same context) is nested, not
    # continued: its values reach neither the host's entry nor AFD's.
    random = _CountingRandom()

    async def unlock(host: Any, context: CommandContext) -> Any:
        context.random.next()  # The served call's own read.

        async def nested() -> Any:
            return success({"token": f"T-{context.random.next()}"})

        await host("vault-key", {}, context, nested, secret=True)
        return success({"unlocked": True})

    server, afd_sink, host_sink = _served_by_a_host(random, unlock)
    await server.execute("token-mint", {})
    [afd_entry] = await afd_sink.read()
    nested_entry, host_entry = await host_sink.read()
    assert nested_entry.command == "vault-key"
    assert nested_entry.tape is not None and nested_entry.tape.random == [0.27]
    for entry in (afd_entry, host_entry):
        assert entry.tape is not None and entry.tape.random == [0.26]
        assert entry.tape.truncated is True


async def test_continued_dispatch_lets_one_dispatch_continue_the_call_once() -> None:
    # #3095: a copy of the context taken in the block (a task or thread started there) cannot
    # continue the AFD call a second time, inside the block or after it.
    from afd.core.running_command import same_call

    server = create_server("s")
    seen: dict[str, Any] = {}

    @server.command(name="token-mint", description="Mint", input_schema=Empty, secret=True)
    async def mint(input: Empty, context: CommandContext) -> Any:
        with continued_dispatch():
            saved = contextvars.copy_context()
            first = open_dispatch(context, secret=True)
            again = saved.run(lambda: open_dispatch(context, secret=True))
            seen["first"], seen["again"] = first._entry, again._entry
        seen["after"] = saved.run(lambda: open_dispatch(context, secret=True))._entry
        # A block in which nothing opened: its end spends the claim all the same.
        with continued_dispatch():
            late = contextvars.copy_context()
        seen["late"] = late.run(lambda: open_dispatch(context, secret=True))._entry
        return success({})

    await server.execute("token-mint", {})
    assert seen["first"].continues is not None
    assert same_call(seen["first"], seen["first"].continues)
    assert seen["again"].continues is None
    assert seen["after"].continues is None
    assert seen["late"].continues is None


async def test_a_dispatch_whose_secret_differs_never_continues_the_call() -> None:
    # A non-secret AFD call cannot continue into a secret one: the secret call stays nested and
    # off the AFD entry's tape.
    random = _CountingRandom()
    afd_sink, host_sink = MemoryJournalSink(), MemoryJournalSink()
    server = create_server("s", random=random, middleware=[create_journal_middleware(afd_sink)])
    host = _own_engine(create_journal_middleware(host_sink, redact=_keep))

    @server.command(name="session-open", description="Open", input_schema=Empty)
    async def open_session(input: Empty, context: CommandContext) -> Any:
        async def mint() -> Any:
            return success({"token": f"T-{context.random.next()}"})

        with continued_dispatch():
            await host("vault-key", {}, context, mint, secret=True)
        return success({"opened": True})

    await server.execute("session-open", {})
    [entry] = await afd_sink.read()
    assert entry.tape is not None and entry.tape.random == []
    assert entry.tape.truncated is True


async def test_continued_dispatch_outside_an_afd_handler_continues_nothing() -> None:
    random = _CountingRandom()
    outer, inner = MemoryJournalSink(), MemoryJournalSink()
    recorded = _own_engine(create_journal_middleware(outer))
    host = _own_engine(create_journal_middleware(inner, redact=_keep))
    context = CommandContext(random=random)

    async def mint() -> Any:
        return success({"token": f"T-{context.random.next()}"})

    async def open_session() -> Any:
        # Inside an engine of its own, not AFD's executor: there is no AFD call to continue.
        with continued_dispatch():
            await host("token-mint", {}, context, mint, secret=True)
        return success({"opened": True})

    await recorded("session-open", {}, context, open_session, secret=False)
    [entry] = await outer.read()
    assert entry.tape is not None and entry.tape.random == []
    assert entry.tape.truncated is True


async def test_a_secret_call_a_secret_parent_runs_on_its_own_context_stays_off_its_tape() -> None:
    # Another secret call on the same context object (Botcore's `current_call()`): the parent's
    # recorder is not this call's, so the child's values reach neither the parent's tape nor any
    # other, even when the parent's redact keeps its own tape.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink, redact=_keep))
    context = CommandContext(random=random)

    async def mint() -> Any:
        return success({"token": f"T-{context.random.next()}"})

    async def unlock() -> Any:
        context.random.next()  # The parent's own read, kept on its own tape.
        await execute("token-mint", {}, context, mint, secret=True)
        return success({"unlocked": True})

    await execute("vault-unlock", {}, context, unlock, secret=True)
    child, parent = await sink.read()
    assert (child.command, parent.command) == ("token-mint", "vault-unlock")
    assert child.tape is not None and child.tape.random == [0.27]
    assert parent.tape is not None and parent.tape.random == [0.26]
    assert parent.tape.truncated is True


class _HostRandom:
    """A host's own random source around another, forwarding nothing but values (as Rust's
    `HostRandom` in `secret_tests.rs`)."""

    def __init__(self, inner: Any) -> None:
        self.inner = inner

    def next(self) -> float:
        value: float = self.inner.next()
        return value


async def test_a_hosts_wrapped_random_source_leaks_nothing_onto_the_parents_tape() -> None:
    # Rust: `a_hosts_wrapped_clock_and_random_source_leak_nothing_onto_the_parents_tape`.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    server = create_server("s", random=random, middleware=[create_journal_middleware(sink)])

    @server.command(name="token-mint", description="Mint", input_schema=Empty, secret=True)
    async def mint(input: Empty, context: CommandContext) -> Any:
        return success({"token": f"T-{context.random.next()}-{context.random.next()}"})

    @server.command(name="session-host", description="Open", input_schema=Empty)
    async def open_session(input: Empty, context: CommandContext) -> Any:
        # A fresh context whose random source is the host's own, around the parent's recording one.
        hosted = CommandContext(random=_HostRandom(context.random))
        await server.execute("token-mint", {}, hosted)
        return success({"opened": True})

    await server.execute("session-host", {})
    [entry] = await sink.read()
    assert entry.command == "session-host"
    assert entry.tape is not None and entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 2


async def test_a_secret_call_a_recorded_parent_runs_on_its_own_context_stays_off_its_tape() -> None:
    # The same context object, but another call: the parent is not secret, so its tape is not the
    # secret call's own.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink, redact=_keep))
    context = CommandContext(random=random)

    async def mint() -> Any:
        return success({"token": f"T-{context.random.next()}"})

    async def open_session() -> Any:
        await execute("token-mint", {}, context, mint, secret=True)
        return success({"opened": True})

    await execute("session-open", {}, context, open_session, secret=False)
    child, parent = await sink.read()
    assert (child.command, parent.command) == ("token-mint", "session-open")
    assert child.tape is not None and child.tape.random == [0.26]
    assert parent.tape is not None and parent.tape.random == []
    assert parent.tape.truncated is True


# ── Work a recorded parent started reads off tape while a secret call runs (#2891) ───────────────


async def test_an_off_tape_calls_read_through_work_its_parent_started_stays_off_its_tape() -> None:
    # As `packages/server/src/journal-dispatch-view.test.ts` does: a worker the parent starts, in
    # the parent's dispatch, reads for whoever asks, here for a secret call nested in the parent.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)

    async def open_session() -> Any:
        requests: asyncio.Queue[asyncio.Future[float]] = asyncio.Queue()

        async def worker() -> None:
            while True:
                reply = await requests.get()
                reply.set_result(context.random.next())

        task = asyncio.create_task(worker())

        async def mint() -> Any:
            reply: asyncio.Future[float] = asyncio.get_running_loop().create_future()
            await requests.put(reply)
            return success({"token": f"T-{await reply}"})

        try:
            await execute("token-mint", {}, context, mint, secret=True)
        finally:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        return success({"opened": True})

    await execute("session-open", {}, context, open_session, secret=False)
    [entry] = await sink.read()
    assert entry.command == "session-open"
    assert entry.tape is not None and entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 1


async def test_a_secret_call_started_on_a_bare_thread_keeps_its_parents_ancestry() -> None:
    # #3096: the nested secret call starts on a thread without context variables, so its engine
    # sees no view; a worker the parent started earlier reads for it in the parent's dispatch.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)

    async def open_session() -> Any:
        loop = asyncio.get_running_loop()
        requests: asyncio.Queue[concurrent.futures.Future[float]] = asyncio.Queue()

        async def worker() -> None:
            while True:
                reply = await requests.get()
                reply.set_result(context.random.next())

        task = asyncio.create_task(worker())

        async def mint() -> Any:
            reply: concurrent.futures.Future[float] = concurrent.futures.Future()
            loop.call_soon_threadsafe(requests.put_nowait, reply)
            return success({"token": f"T-{await asyncio.wrap_future(reply)}"})

        def on_bare_thread() -> Any:
            return asyncio.run(execute("token-mint", {}, context, mint, secret=True))

        try:
            # `run_in_executor` copies no context variables.
            minted = await loop.run_in_executor(None, on_bare_thread)
        finally:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        assert minted.data == {"token": "T-0.26"}
        return success({"opened": True})

    await execute("session-open", {}, context, open_session, secret=False)
    [entry] = await sink.read()
    assert entry.command == "session-open"
    assert entry.tape is not None and entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 1


@pytest.mark.parametrize("hop", ["to_thread", "copy_context"])
async def test_a_secret_call_handed_back_to_its_parents_loop_keeps_ancestry_with_contextvars(
    hop: str,
) -> None:
    # #3171: a hand-back to the parent's own loop via `asyncio.run_coroutine_threadsafe` keeps
    # the parent's ancestry when the thread hop carries context variables (`asyncio.to_thread` or
    # `contextvars.copy_context().run`), so a worker the parent started stays off its tape.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)

    async def open_session() -> Any:
        loop = asyncio.get_running_loop()
        requests: asyncio.Queue[asyncio.Future[float]] = asyncio.Queue()

        async def worker() -> None:
            while True:
                reply = await requests.get()
                reply.set_result(context.random.next())

        task = asyncio.create_task(worker())

        async def mint() -> Any:
            reply: asyncio.Future[float] = loop.create_future()
            await requests.put(reply)
            return success({"token": f"T-{await reply}"})

        def hand_back() -> Any:
            return asyncio.run_coroutine_threadsafe(
                execute("token-mint", {}, context, mint, secret=True), loop
            ).result()

        try:
            if hop == "to_thread":
                minted = await asyncio.to_thread(hand_back)
            else:
                ctx = contextvars.copy_context()
                minted = await loop.run_in_executor(None, ctx.run, hand_back)
        finally:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        assert minted.data == {"token": "T-0.26"}
        return success({"opened": True})

    await execute("session-open", {}, context, open_session, secret=False)
    [entry] = await sink.read()
    assert entry.command == "session-open"
    assert entry.tape is not None and entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 1


async def test_a_bare_thread_running_a_sibling_still_keeps_a_secret_calls_ancestry() -> None:
    # #3096: the thread the nested secret call starts on already runs an unrelated recorded step,
    # which must not make the call count as that thread's own.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)
    other = asyncio.new_event_loop()
    thread = threading.Thread(target=other.run_forever, daemon=True)
    thread.start()
    rolling, rolled = threading.Event(), threading.Event()

    def on_other(start: Any) -> Any:
        # Runs `start()` on the other loop with no context variables at all, as a bare thread has.
        done: concurrent.futures.Future[Any] = concurrent.futures.Future()

        def begin() -> None:
            task = other.create_task(start())
            task.add_done_callback(
                lambda t: (
                    done.set_exception(e) if (e := t.exception()) else done.set_result(t.result())
                )
            )

        other.call_soon_threadsafe(begin, context=contextvars.Context())
        return asyncio.wrap_future(done)

    async def roll() -> Any:
        rolling.set()
        await asyncio.to_thread(rolled.wait, 5)
        return success({"value": 4})

    sibling = on_other(lambda: execute("dice-roll", {}, context, roll, secret=False))

    async def open_session() -> Any:
        loop = asyncio.get_running_loop()
        requests: asyncio.Queue[concurrent.futures.Future[float]] = asyncio.Queue()

        async def worker() -> None:
            while True:
                reply = await requests.get()
                reply.set_result(context.random.next())

        task = asyncio.create_task(worker())

        async def mint() -> Any:
            reply: concurrent.futures.Future[float] = concurrent.futures.Future()
            loop.call_soon_threadsafe(requests.put_nowait, reply)
            return success({"token": f"T-{await asyncio.wrap_future(reply)}"})

        try:
            await asyncio.to_thread(rolling.wait, 5)
            # Started on the sibling's thread, with no context variables of the parent's.
            minted = await on_other(lambda: execute("token-mint", {}, context, mint, secret=True))
        finally:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        assert minted.data == {"token": "T-0.26"}
        return success({"opened": True})

    try:
        await execute("session-open", {}, context, open_session, secret=False)
        rolled.set()
        await sibling
    finally:
        other.call_soon_threadsafe(other.stop)
        thread.join(5)
        other.close()
    session = next(entry for entry in await sink.read() if entry.command == "session-open")
    assert session.tape is not None and session.tape.random == []
    assert session.tape.truncated is True


async def test_a_secret_call_started_on_a_bare_thread_counts_as_nested_in_each_recording() -> None:
    # #3096's price: whether the secret call, started where no context variables say whose it is,
    # is a sibling or a child of the recording running cannot be told. So while it runs, a read in
    # that recording's dispatch reaches no tape, and the recording is marked `truncated`.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    execute = _own_engine(create_journal_middleware(sink))
    context = CommandContext(random=random)
    started, read = threading.Event(), threading.Event()

    async def mint() -> Any:
        started.set()
        read.wait(5)
        return success({"token": f"T-{context.random.next()}"})

    def on_bare_thread() -> Any:
        return asyncio.run(execute("token-mint", {}, context, mint, secret=True))

    async def roll() -> Any:
        minting = asyncio.get_running_loop().run_in_executor(None, on_bare_thread)
        await asyncio.to_thread(started.wait, 5)
        value = context.random.next()
        read.set()
        assert (await minting).data == {"token": "T-0.27"}
        return success({"value": value})

    await execute("dice-roll", {}, context, roll, secret=False)
    [entry] = await sink.read()
    assert entry.command == "dice-roll"
    assert entry.tape is not None and entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 2


async def test_a_middleware_that_moves_the_chain_to_a_thread_keeps_the_handler_in_its_scope() -> (
    None
):
    # Rust: `a_middleware_that_moves_the_chain_to_another_task_keeps_the_handler_in_its_scope`. The
    # secret server's middleware runs the rest of its chain on a thread without context variables,
    # and its handler reads through a host's own source around the parent's recording one.
    random = _CountingRandom()
    sink = MemoryJournalSink()
    server = create_server("s", random=random, middleware=[create_journal_middleware(sink)])
    vault = create_server("vault", middleware=[_in_a_thread])

    @vault.command(name="token-mint", description="Mint", input_schema=Empty, secret=True)
    async def mint(input: Empty, context: CommandContext) -> Any:
        return success({"token": f"T-{context.random.next()}"})

    @server.command(name="session-host", description="Open", input_schema=Empty)
    async def open_session(input: Empty, context: CommandContext) -> Any:
        hosted = CommandContext(random=_HostRandom(context.random))
        assert (await vault.execute("token-mint", {}, hosted)).success
        return success({"opened": True})

    await server.execute("session-host", {})
    [entry] = await sink.read()
    assert entry.command == "session-host"
    assert entry.tape is not None and entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 1


async def _hop(name: str, input: Any, context: Any, next_fn: Any) -> Any:
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(None, lambda: asyncio.run(next_fn()))


@pytest.mark.parametrize("outer_secret", [False, True])
@pytest.mark.parametrize("hop", [False, True])
async def test_a_journal_opened_scope_survives_its_engines_continuations(
    outer_secret: bool, hop: bool
) -> None:
    # An engine of its own keeps a secret call off tape only through the journal in its chain (no
    # `run_off_tape` of its own), inside a recorded call, itself inside an AFD call that may be
    # secret. Its continuations never take the handler out of the scope the journal opened, even
    # across a middleware that moves the chain to a thread.
    sink = MemoryJournalSink()
    engine_p = _own_engine(create_journal_middleware(sink))
    engine_s = _own_engine(create_journal_middleware(MemoryJournalSink()), *([_hop] if hop else []))
    server = create_server("outer")
    random = _CountingRandom()
    pctx = CommandContext(random=random)

    async def mint() -> Any:
        hosted = CommandContext(random=_HostRandom(pctx.random))
        return success({"token": hosted.random.next()})

    async def open_session() -> Any:
        await engine_s("token-mint", {}, CommandContext(), mint, secret=True)
        return success({})

    @server.command(name="vault-run", description="Run", input_schema=Empty, secret=outer_secret)
    async def run(input: Empty, context: CommandContext) -> Any:
        await engine_p("session-open", {}, pctx, open_session, secret=False)
        return success({})

    await server.execute("vault-run", {})
    [entry] = await sink.read()
    assert entry.command == "session-open"
    assert entry.tape is not None and entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 1
