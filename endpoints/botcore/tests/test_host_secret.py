"""A command's ``secret`` on its CommandPolicy, read by AFD's journal behind the host."""

from __future__ import annotations

from typing import Any

import pytest
from afd import JournalRecord, MemoryJournalSink, serialize_journal, success
from afd.core.commands import CommandContext
from afd.server import JournalRedactInfo
from afd.server.journal import create_journal_middleware

from botcore.context import ExecutionContext, current_call
from botcore.host import CommandHost, CommandPolicy, narrow_policy


class _CountingRandom:
    def __init__(self) -> None:
        self.draws = 0

    def next(self) -> float:
        self.draws += 1
        return 0.25 + 0.01 * self.draws


async def vault_unlock(passphrase: str = ""):
    """Unlock the vault."""
    return success({"key": "SECRET-VAULT-KEY"})


async def dice_roll(sides: int = 6):
    """Roll a die."""
    return success({"value": 4})


def make_host(tmp_path, *middleware: Any) -> CommandHost:
    host = CommandHost("vault", ExecutionContext(tmp_path, profile="trusted-local"))
    host.register("vault-unlock", vault_unlock, CommandPolicy(secret=True))
    host.register("dice-roll", dice_roll, CommandPolicy())
    host.middleware.extend(middleware)
    return host


async def test_records_a_non_secret_call_and_skips_a_secret_one_without_redact(tmp_path):
    sink = MemoryJournalSink()
    host = make_host(tmp_path, create_journal_middleware(sink, filter=lambda name: True))
    assert (await host.execute("vault-unlock", {"passphrase": "hunter2"})).success
    assert (await host.execute("dice-roll", {"sides": 6})).success
    entries = await sink.read()
    assert [entry.command for entry in entries] == ["dice-roll"]
    text = serialize_journal(entries)
    assert "hunter2" not in text and "SECRET" not in text


async def test_tells_a_two_argument_redact_which_calls_are_secret(tmp_path):
    seen: list[tuple[str, bool | None]] = []

    def redact(record: JournalRecord, info: JournalRedactInfo) -> JournalRecord:
        seen.append((record.command, info.secret))
        return record

    host = make_host(tmp_path, create_journal_middleware(MemoryJournalSink(), redact=redact))
    await host.execute("vault-unlock", {})
    await host.execute("dice-roll", {})
    assert seen == [("vault-unlock", True), ("dice-roll", False)]


async def test_the_declaration_reaches_a_journal_behind_other_middleware(tmp_path):
    sink = MemoryJournalSink()

    async def passthrough(command, args, context, next_fn):
        return await next_fn()

    host = make_host(tmp_path, passthrough, create_journal_middleware(sink))
    await host.execute("vault-unlock", {})
    await host.execute("dice-roll", {})
    assert [entry.command for entry in await sink.read()] == ["dice-roll"]


async def test_keeps_a_secret_nested_call_off_its_recording_parents_tape(tmp_path):
    random = _CountingRandom()
    sink = MemoryJournalSink()
    host = make_host(tmp_path, create_journal_middleware(sink))

    async def token_mint():
        """Mint a token from random values."""
        return success({"token": f"T-{current_call().random.next()}"})

    async def session_open():
        """Open a session, minting its token."""
        await host.execute("token-mint", {}, current_call())
        return success({"opened": True})

    host.register("token-mint", token_mint, CommandPolicy(secret=True))
    host.register("session-open", session_open, CommandPolicy())
    assert (await host.execute("session-open", {}, CommandContext(random=random))).success
    [entry] = await sink.read()
    assert entry.command == "session-open"
    assert entry.tape is not None
    assert entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 1


@pytest.mark.parametrize("wrong", ["yes", 1, None])
def test_refuses_a_secret_that_is_not_a_boolean(wrong):
    with pytest.raises(TypeError, match="secret must be a bool"):
        CommandPolicy(secret=wrong)


def test_the_catalog_shows_the_declaration(tmp_path):
    rows = {row["name"]: row for row in make_host(tmp_path).catalog()}
    assert rows["vault-unlock"]["secret"] is True
    assert rows["dice-roll"]["secret"] is False


def test_a_host_policy_may_add_the_declaration_but_not_remove_it():
    assert narrow_policy("x", CommandPolicy(), CommandPolicy(secret=True)).secret is True
    assert narrow_policy("x", CommandPolicy(secret=True), CommandPolicy()).secret is True
    assert narrow_policy("x", CommandPolicy(), CommandPolicy()).secret is False


async def test_the_mcp_server_declares_it_on_the_afd_command_and_journals_by_it(tmp_path):
    pytest.importorskip("mcp")
    from botcore.host_surfaces import create_host_mcp_server

    sink = MemoryJournalSink()
    mcp = create_host_mcp_server(
        make_host(tmp_path),
        middleware=[create_journal_middleware(sink, filter=lambda name: True)],
    )
    secrets = {command.name: command.secret for command in mcp.afd_server.list_commands()}
    assert (secrets["vault-unlock"], secrets["dice-roll"]) == (True, False)
    await mcp.afd_server.execute("vault-unlock", {"passphrase": "hunter2"})
    await mcp.afd_server.execute("dice-roll", {"sides": 6})
    assert [entry.command for entry in await sink.read()] == ["dice-roll"]


async def test_a_secret_call_reads_off_an_outer_journals_tape_with_none_in_the_host(tmp_path):
    # The journal is on the MCP server only; the host's own chain has none.
    pytest.importorskip("mcp")
    from botcore.host_surfaces import create_host_mcp_server

    random = _CountingRandom()
    sink = MemoryJournalSink()
    host = make_host(tmp_path)

    async def token_mint():
        """Mint a token from random values."""
        return success({"token": f"T-{current_call().random.next()}"})

    async def session_open():
        """Open a session, minting its token."""
        await host.execute("token-mint", {}, current_call())
        return success({"opened": True})

    host.register("token-mint", token_mint, CommandPolicy(secret=True))
    host.register("session-open", session_open, CommandPolicy())
    mcp = create_host_mcp_server(host, random=random, middleware=[create_journal_middleware(sink)])
    assert (await mcp.afd_server.execute("session-open", {})).success
    [entry] = await sink.read()
    assert entry.command == "session-open"
    assert entry.tape is not None
    assert entry.tape.random == []
    assert entry.tape.truncated is True
    assert random.draws == 1


async def test_a_host_journal_inside_the_mcp_server_reads_the_declaration(tmp_path):
    # AFD's dispatch and the host's are both open on one context object.
    pytest.importorskip("mcp")
    from botcore.host_surfaces import create_host_mcp_server

    sink = MemoryJournalSink()
    mcp = create_host_mcp_server(make_host(tmp_path, create_journal_middleware(sink)))
    await mcp.afd_server.execute("vault-unlock", {"passphrase": "hunter2"})
    await mcp.afd_server.execute("dice-roll", {"sides": 6})
    entries = await sink.read()
    assert [entry.command for entry in entries] == ["dice-roll"]
    assert "hunter2" not in serialize_journal(entries)


def test_a_handler_decorated_secret_is_secret_under_a_default_policy(tmp_path):
    # Fail-safe only: a define_command wrapper is not a host handler shape, but a declaration
    # on one is never read as not secret.
    from afd.server import define_command

    @define_command(name="token-issue", description="Issue a token", secret=True)
    async def token_issue():
        """Issue a token."""
        return success({"token": "SECRET-TOKEN"})

    host = make_host(tmp_path)
    host.register("token-issue", token_issue, CommandPolicy())
    assert host.policy("token-issue").secret is True


async def test_a_redacted_secret_call_keeps_its_reads_on_its_own_mcp_entry(tmp_path):
    pytest.importorskip("mcp")
    from botcore.host_surfaces import create_host_mcp_server

    random = _CountingRandom()
    sink = MemoryJournalSink()
    host = make_host(tmp_path)

    async def token_mint():
        """Mint a token from random values."""
        return success({"token": f"T-{current_call().random.next()}"})

    host.register("token-mint", token_mint, CommandPolicy(secret=True))
    mcp = create_host_mcp_server(
        host, random=random, middleware=[create_journal_middleware(sink, redact=lambda r: r)]
    )
    assert (await mcp.afd_server.execute("token-mint", {})).success
    [entry] = await sink.read()
    assert entry.command == "token-mint"
    assert entry.tape is not None and entry.tape.random == [0.26]
    assert entry.tape.truncated is not True


async def test_with_no_journal_on_the_mcp_server_the_host_isolates_a_secret_call(tmp_path):
    # A recorder outside the MCP server records a call that runs a secret command through it.
    pytest.importorskip("mcp")
    from afd.server.middleware import compose_middleware

    from botcore.host_surfaces import create_host_mcp_server

    random = _CountingRandom()
    sink = MemoryJournalSink()
    host = make_host(tmp_path)

    async def token_mint():
        """Mint a token from random values."""
        return success({"token": f"T-{current_call().random.next()}"})

    host.register("token-mint", token_mint, CommandPolicy(secret=True))
    mcp = create_host_mcp_server(host)
    outer = compose_middleware(create_journal_middleware(sink, redact=lambda record: record))
    context = CommandContext(random=random)

    async def session_open():
        await mcp.afd_server.execute("token-mint", {}, context)
        return success({"opened": True})

    await outer("session-open", {}, context, session_open)
    [entry] = await sink.read()
    assert entry.tape is not None
    assert entry.tape.random == []
    assert entry.tape.truncated is True


async def test_isolation_covers_only_the_call_it_marks(tmp_path):
    import botcore.host as host_module

    seen: list[bool] = []

    async def probe():
        """Report whether the call it runs in is marked isolated."""
        seen.append(host_module._ISOLATED.get())
        return success({})

    host = make_host(tmp_path)
    host.register("probe", probe, CommandPolicy())
    with host_module.isolated_call():
        assert (await host.execute("probe", {})).success
    assert seen == [False]


async def test_a_journal_composed_inside_other_middleware_keeps_its_own_tape(tmp_path):
    pytest.importorskip("mcp")
    from afd.server.middleware import compose_middleware

    from botcore.host_surfaces import create_host_mcp_server

    random = _CountingRandom()
    sink = MemoryJournalSink()
    host = make_host(tmp_path)

    async def token_mint():
        """Mint a token from random values."""
        return success({"token": f"T-{current_call().random.next()}"})

    host.register("token-mint", token_mint, CommandPolicy(secret=True))
    journal = compose_middleware(create_journal_middleware(sink, redact=lambda record: record))
    mcp = create_host_mcp_server(host, random=random, middleware=[journal])
    assert (await mcp.afd_server.execute("token-mint", {})).success
    [entry] = await sink.read()
    assert entry.tape is not None and entry.tape.random == [0.26]
    assert entry.tape.truncated is not True


async def test_a_secret_call_beside_a_recorded_one_on_one_context_reaches_no_tape(tmp_path):
    # Two calls a surface runs at once on one context object (#2703): the secret call is off tape
    # through the host's run_off_tape and the host's journal, while its sibling records.
    import asyncio

    random = _CountingRandom()
    sink = MemoryJournalSink()
    host = make_host(tmp_path, create_journal_middleware(sink))
    recording, minted = asyncio.Event(), asyncio.Event()

    async def token_mint():
        """Mint a token from random values."""
        await recording.wait()
        token = f"T-{current_call().random.next()}"
        minted.set()
        return success({"token": token})

    async def dice_draw():
        """Draw a value."""
        recording.set()
        await minted.wait()
        return success({"value": current_call().random.next()})

    host.register("token-mint", token_mint, CommandPolicy(secret=True))
    host.register("dice-draw", dice_draw, CommandPolicy())
    context = CommandContext(random=random)
    minting, drawing = await asyncio.gather(
        host.execute("token-mint", {}, context), host.execute("dice-draw", {}, context)
    )
    assert minting.success and drawing.success
    [entry] = await sink.read()
    assert entry.command == "dice-draw"
    assert entry.tape is not None
    assert entry.tape.random == [0.27]
    assert not entry.tape.truncated
    assert context.random is random


async def test_a_redacting_journal_on_the_mcp_server_and_in_the_host_both_keep_a_secret_calls_reads(
    tmp_path,
):
    # afd#3095: one secret call, two dispatches (AFD's, then the host's) on one context; the
    # host's continues AFD's, so neither journal marks the other's entry for it.
    pytest.importorskip("mcp")
    from botcore.host_surfaces import create_host_mcp_server

    random = _CountingRandom()
    afd_sink, host_sink = MemoryJournalSink(), MemoryJournalSink()
    host = make_host(tmp_path, create_journal_middleware(host_sink, redact=lambda r: r))

    async def token_mint():
        """Mint a token from random values."""
        return success({"token": f"T-{current_call().random.next()}"})

    host.register("token-mint", token_mint, CommandPolicy(secret=True))
    mcp = create_host_mcp_server(
        host, random=random, middleware=[create_journal_middleware(afd_sink, redact=lambda r: r)]
    )
    assert (await mcp.afd_server.execute("token-mint", {})).success
    [afd_entry], [host_entry] = await afd_sink.read(), await host_sink.read()
    for entry in (afd_entry, host_entry):
        assert entry.tape is not None and entry.tape.random == [0.26]
        assert entry.tape.truncated is not True


async def test_a_secret_call_the_host_nests_on_current_call_stays_off_both_tapes(tmp_path):
    # afd#3095: a call the served command runs in turn on `current_call()` is nested, not continued.
    pytest.importorskip("mcp")
    from botcore.host_surfaces import create_host_mcp_server

    random = _CountingRandom()
    afd_sink, host_sink = MemoryJournalSink(), MemoryJournalSink()
    host = make_host(tmp_path, create_journal_middleware(host_sink, redact=lambda r: r))

    async def vault_key():
        """Draw the vault's key."""
        return success({"key": f"K-{current_call().random.next()}"})

    async def token_mint():
        """Mint a token, unlocking the vault first."""
        salt = current_call().random.next()
        await host.execute("vault-key", {}, current_call())
        return success({"token": f"T-{salt}"})

    host.register("vault-key", vault_key, CommandPolicy(secret=True))
    host.register("token-mint", token_mint, CommandPolicy(secret=True))
    mcp = create_host_mcp_server(
        host, random=random, middleware=[create_journal_middleware(afd_sink, redact=lambda r: r)]
    )
    assert (await mcp.afd_server.execute("token-mint", {})).success
    [afd_entry] = await afd_sink.read()
    nested, host_entry = await host_sink.read()
    assert nested.command == "vault-key"
    assert nested.tape is not None and nested.tape.random == [0.27]
    for entry in (afd_entry, host_entry):
        assert entry.tape is not None and entry.tape.random == [0.26]
        assert entry.tape.truncated is True


def test_narrow_policy_rejects_widening_contexts_and_expose_flags():
    from afd import ExposeOptions

    from botcore.host import narrow_policy

    # Contexts: subset is allowed; adding any context outside a non-empty plugin set is rejected.
    narrowed_ctx = narrow_policy(
        "cmd",
        CommandPolicy(("inspect",), contexts=("admin", "ops")),
        CommandPolicy(("inspect",), contexts=("admin",)),
    )
    assert narrowed_ctx.contexts == ("admin",)

    with pytest.raises(ValueError, match="adds contexts the plugin does not admit"):
        narrow_policy(
            "cmd",
            CommandPolicy(("inspect",), contexts=("admin",)),
            CommandPolicy(("inspect",), contexts=("admin", "public")),
        )

    # Expose: hiding MCP is allowed; enabling any disabled interface is rejected.
    hidden_mcp = narrow_policy(
        "cmd",
        CommandPolicy(("inspect",)),
        CommandPolicy(("inspect",), expose=ExposeOptions(mcp=False)),
    )
    assert hidden_mcp.expose is not None and hidden_mcp.expose.mcp is False

    with pytest.raises(ValueError, match="widens interface exposure: agent"):
        narrow_policy(
            "cmd",
            CommandPolicy(("inspect",), expose=ExposeOptions(mcp=True, agent=False, apps=False)),
            CommandPolicy(("inspect",), expose=ExposeOptions(mcp=False)),
        )

    with pytest.raises(ValueError, match="widens interface exposure: apps"):
        narrow_policy(
            "cmd",
            CommandPolicy(("inspect",)),
            CommandPolicy(("inspect",), expose=ExposeOptions(mcp=True, apps=True)),
        )

    with pytest.raises(ValueError, match="widens interface exposure: mcp"):
        narrow_policy(
            "cmd",
            CommandPolicy(("inspect",), expose=ExposeOptions(mcp=False)),
            CommandPolicy(("inspect",), expose=ExposeOptions(mcp=True)),
        )
