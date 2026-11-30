"""Behavior fixtures for the isolated host boundary, on registry AFD 0.9.0."""

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from afd import success
from click.testing import CliRunner

from botcore import (
    CommandHost,
    CommandPolicy,
    ExecutionContext,
    QualityVerdict,
    aggregate_quality,
    build_host,
    create_host_cli,
    create_host_mcp_server,
)
from botcore.context import current_context
from botcore.host import interpret_quality
from botcore.plugin import PluginRegistry, discover_plugins


def content(result):
    blocks = (
        result.content
        if hasattr(result, "content")
        else (result[0] if isinstance(result, tuple) else result)
    )
    return json.loads(blocks[0].text)


@pytest.mark.parametrize(
    "field,value,status",
    [
        ("passed", False, "failed"),
        ("passed", True, "passed"),
        ("total_gaps", 2, "failed"),
        ("issue_count", 1, "failed"),
        ("issue_count", 0, "passed"),
        ("passed", None, "error"),
        ("verdict", "unavailable", "unavailable"),
        ("verdict", "skipped", "skipped"),
        ("passed", "yes", "error"),
        ("passed", 0, "error"),
        ("issue_count", False, "error"),
    ],
)
def test_quality_success_is_separate(field, value, status):
    result = success({field: value})
    verdict = interpret_quality(result, field, "/fixture")
    assert result.success is True
    assert verdict.status == status
    assert verdict.target == "/fixture"
    assert verdict.evidence["field"] == field


@pytest.mark.parametrize(
    "statuses,expected",
    [
        ([], "error"),
        (["passed"], "passed"),
        (["passed", "failed"], "failed"),
        (["passed", "skipped"], "skipped"),
        (["unavailable"], "unavailable"),
        (["error"], "error"),
    ],
)
def test_required_quality_plan(statuses, expected):
    assert (
        aggregate_quality([QualityVerdict(status, "/fixture", {}) for status in statuses])
        == expected
    )


def test_host_owns_identity_and_duplicate_registration():
    reg = PluginRegistry(cli_name="alfred", mcp_name="alfred")
    reg.set_cli_name("plugin")
    reg.set_mcp_name("plugin")
    assert reg.cli_name == reg.mcp_name == "alfred"

    async def check():
        return success({})

    reg.add_commands([check])
    with pytest.raises(ValueError, match="Duplicate command"):
        reg.add_commands([check])
    reg.add_docs("topic", "first")
    with pytest.raises(ValueError, match="Duplicate documentation"):
        reg.add_docs("topic", "second")


def test_explicit_plugins_are_sorted_and_fail_closed():
    calls = []

    def entry(name):
        return SimpleNamespace(name=name, load=lambda: calls.append(name) or object())

    eps = SimpleNamespace(select=lambda **kw: [entry("z"), entry("a")])
    with patch("botcore.plugin.importlib.metadata.entry_points", return_value=eps):
        assert list(discover_plugins(("z", "a"))) == ["a", "z"]
        assert calls == ["a", "z"]
        calls.clear()
        assert discover_plugins(()) == {}
        assert calls == []
        with pytest.raises(ValueError, match="unavailable"):
            discover_plugins(("missing",))
    eps = SimpleNamespace(select=lambda **kw: [entry("a"), entry("a")])
    with patch("botcore.plugin.importlib.metadata.entry_points", return_value=eps):
        with pytest.raises(ValueError, match="Duplicate"):
            discover_plugins(("a",))


async def test_two_worktrees_do_not_mutate_cwd_or_context(tmp_path):
    original = Path.cwd()
    roots = [tmp_path / "one", tmp_path / "two"]
    for root in roots:
        root.mkdir()
        (root / "package.json").write_text('{"name":"ordinary-app"}')
    hosts = [build_host("alfred", ExecutionContext(root)) for root in roots]

    async def probe(host):
        async def identify():
            before = current_context()
            await asyncio.sleep(0)
            assert current_context() is before
            return success({"target": str(before.target)})

        host.register("identify", identify, CommandPolicy())
        result = await host.direct_client().call("identify")
        info = await host.execute("info_workspace")
        return result.data["target"], info.data["workspace_root"]

    results = await asyncio.gather(*(probe(host) for host in hosts))
    assert results == [(str(root.resolve()), str(root.resolve())) for root in roots]
    assert current_context() is None
    assert Path.cwd() == original


async def test_rejection_has_no_effect_across_routes(tmp_path):
    host = build_host("alfred", ExecutionContext(tmp_path))
    path = tmp_path / "result.md"
    args = {"path": str(path)}
    direct = await host.direct_client().call("spec_create", args)
    mcp = create_host_mcp_server(host)
    remote = content(
        await mcp.call_tool(
            "afd-call",
            {
                "command": "spec_create",
                "input": args,
            },
        )
    )
    cli = await asyncio.to_thread(
        CliRunner().invoke, create_host_cli(host), ["call", "spec_create", json.dumps(args)]
    )
    assert direct.error.code == remote["error"]["code"] == "EFFECT_DENIED"
    assert json.loads(cli.output)["error"]["code"] == "EFFECT_DENIED"
    assert cli.exit_code == 1
    assert not path.exists()
    with pytest.raises(ValueError, match="trusted-local"):
        create_host_mcp_server(host, raw_python=True)
    assert "alfred-run" not in [tool.name for tool in await mcp.list_tools()]


@pytest.mark.parametrize(
    "field,value,status",
    [
        ("passed", False, "failed"),
        ("total_gaps", 1, "failed"),
        ("issue_count", 3, "failed"),
        ("verdict", "skipped", "skipped"),
        ("verdict", "unavailable", "unavailable"),
        ("verdict", "error", "error"),
    ],
)
async def test_false_lint_verdict_equivalent_in_every_surface(tmp_path, field, value, status):
    host = CommandHost("alfred", ExecutionContext(tmp_path))

    async def lint():
        return success({field: value, "issues": ["broken fixture"]})

    host.register("lint", lint, CommandPolicy(quality=field))
    direct = await host.direct_client().call("lint")
    remote = content(await create_host_mcp_server(host).call_tool("afd-call", {"command": "lint"}))
    cli = await asyncio.to_thread(CliRunner().invoke, create_host_cli(host), ["call", "lint"])
    assert direct.success is remote["success"] is True
    assert direct.metadata.quality["status"] == remote["metadata"]["quality"]["status"] == status
    assert json.loads(cli.output)["metadata"]["quality"]["status"] == status
    assert cli.exit_code == 1


async def test_target_escape_rejected_before_writer(tmp_path):
    target = tmp_path / "area"
    target.mkdir()
    outside = tmp_path / "outside.md"
    host = build_host("alfred", ExecutionContext(tmp_path, target, "trusted-local"))
    for value in ("../outside.md", str(outside)):
        result = await host.execute("spec_create", {"path": value})
        assert result.error.code == "INVALID_TARGET_OR_INPUT"
    (target / "escape").symlink_to(tmp_path, target_is_directory=True)
    result = await host.execute("spec_create", {"path": "escape/outside.md"})
    assert result.error.code == "INVALID_TARGET_OR_INPUT"
    assert not outside.exists()
    with pytest.raises(ValueError):
        ExecutionContext(target, tmp_path)


async def test_package_validation_rejects_windows_escapes(tmp_path):
    """CommandHost rejects backslashes, drive prefixes, UNC paths, and NUL in package (#1873)."""
    host = CommandHost("alfred", ExecutionContext(tmp_path))

    async def pkg_cmd(package: str = ""):
        return success({"package": package})

    host.register("pkg_cmd", pkg_cmd, CommandPolicy())
    for bad in (
        "..\\escape",
        "a\\..\\..\\b",
        "C:foo",
        "C:\\foo",
        "\\\\server\\share",
        "\\root",
        "pkg\x00evil",
        "../escape",
        "/etc/passwd",
        "-flag",
    ):
        result = await host.execute("pkg_cmd", {"package": bad})
        assert result.error is not None, bad
        assert result.error.code == "INVALID_TARGET_OR_INPUT", bad

    ok = await host.execute("pkg_cmd", {"package": "@lushly-dev/afd-core"})
    assert ok.success is True
    assert ok.data == {"package": "@lushly-dev/afd-core"}


async def test_native_checks_are_profiled_without_afd_policy(tmp_path):
    (tmp_path / "pyproject.toml").write_text('[project]\nname="plain"\nversion="0.1.0"')
    host = build_host("alfred", ExecutionContext(tmp_path, profile="trusted-local"))
    lint_metadata = next(entry for entry in host.catalog() if entry["name"] == "dev_lint")
    assert set(lint_metadata["effects"]) == {"subprocess", "source-write"}
    assert lint_metadata["effects_depend_on_arguments"] is True
    with patch(
        "botcore.commands.dev.core.run_python_module", return_value={"success": True}
    ) as run:
        result = await host.execute("dev_lint", {"language": "python"})
        assert result.success and result.metadata.quality["status"] == "passed"
        assert run.call_args.kwargs["cwd"] == tmp_path.resolve()
    denied = build_host("alfred", ExecutionContext(tmp_path))
    with patch("botcore.commands.dev.core.run_python_module") as run:
        result = await denied.execute("dev_lint")
        assert result.error.code == "EFFECT_DENIED"
        run.assert_not_called()


async def test_npm_protocol_safe_denial_all_four_operations(tmp_path):
    (tmp_path / "package.json").write_text('{"name":"ordinary-app"}')
    changes = tmp_path / ".changeset"
    changes.mkdir()
    intent = changes / "pending.md"
    intent.write_text('---\n"@app/core": patch\n---\n\nIntent\n')
    changelog = tmp_path / "CHANGELOG.md"
    changelog.write_text("# Changelog\n")
    before = {path: path.read_bytes() for path in (intent, changelog)}
    host = build_host("alfred", ExecutionContext(tmp_path, profile="trusted-local"))
    for name, args in [
        ("changeset_create", {"change_type": "fixed", "description": "test"}),
        ("changeset_status", {}),
        ("changeset_consume", {}),
        ("changeset_delete", {"path": ".changeset/pending.md"}),
    ]:
        result = await host.execute(name, args)
        assert result.error.code == "RELEASE_PROTOCOL_REQUIRED"
    assert {path: path.read_bytes() for path in before} == before
    assert list(changes.iterdir()) == [intent]


def test_unsafe_plugin_configure_is_never_called(tmp_path):
    from unittest.mock import Mock

    plugin = Mock(host_context_safe=False)
    with patch("botcore.plugin.discover_plugins", return_value={"unsafe": plugin}):
        with pytest.raises(ValueError, match="per-host adapter"):
            build_host("alfred", ExecutionContext(tmp_path), plugins=("unsafe",))
    plugin.configure.assert_not_called()


async def test_legacy_and_managed_mcp_exposure_transition(tmp_path):
    from botcore.server import create_mcp_server

    with patch("botcore.server.discover_plugins", return_value={}):
        legacy = create_mcp_server("compat")
    managed = create_host_mcp_server(build_host("alfred", ExecutionContext(tmp_path)))
    assert {tool.name for tool in await legacy.list_tools()} == {
        "compat-start",
        "compat-docs",
        "compat-run",
    }
    assert {tool.name for tool in await managed.list_tools()} == {
        "afd-discover",
        "afd-detail",
        "afd-call",
        "afd-batch",
        "afd-pipe",
    }
    assert content(await legacy.call_tool("compat-run", {"code": "return 42"})) == 42
    # The managed host's -start, -call and -docs aliases were retired (#2505): an old
    # client is told what replaced each, never pointed at an unrelated command.
    for retired, replacement in (
        ("alfred-start", "info_catalog"),
        ("alfred-call", "afd-call"),
        ("alfred-docs", "info_docs"),
    ):
        refused = content(await managed.call_tool(retired, {}))
        assert refused["error"]["code"] == "TOOL_RETIRED", retired
        assert replacement in refused["error"]["suggestion"], retired


async def test_trusted_raw_commands_still_dispatch_and_accept_positional_args(tmp_path):
    host = build_host("alfred", ExecutionContext(tmp_path, profile="trusted-local"))
    server = create_host_mcp_server(host, raw_python=True)
    result = content(
        await server.call_tool(
            "alfred-run",
            {
                "code": "return await spec_create('permitted.md')",
            },
        )
    )
    assert result["success"]
    assert (tmp_path / "permitted.md").exists()
    rejected = content(
        await server.call_tool(
            "alfred-run",
            {
                "code": "return await spec_create('../forbidden.md')",
            },
        )
    )
    assert rejected["error"]["code"] == "INVALID_TARGET_OR_INPUT"
    assert not (tmp_path.parent / "forbidden.md").exists()


async def test_foreign_category_header_and_delete_escape_have_no_effect(tmp_path):
    host = build_host("alfred", ExecutionContext(tmp_path, profile="trusted-local"))
    changes = tmp_path / ".changeset"
    changes.mkdir()
    foreign = changes / "mixed.md"
    foreign.write_text('---\ntype: fixed\n"@app/core": patch\n---\nMixed intent\n')
    before = foreign.read_bytes()
    result = await host.execute("changeset_consume")
    assert result.error.code == "FOREIGN_RELEASE_FRAGMENT"
    assert foreign.read_bytes() == before
    foreign.unlink()
    outside = tmp_path / "notes.md"
    outside.write_text("---\ntype: fixed\n---\nKeep this\n")
    result = await host.execute("changeset_delete", {"path": "notes.md"})
    assert result.error.code == "FOREIGN_RELEASE_FRAGMENT"
    assert outside.exists()


@pytest.mark.parametrize(
    "code,status",
    [
        ("BROKEN_LINKS", "failed"),
        ("TOOL_UNAVAILABLE", "unavailable"),
        ("TOOL_EXECUTION_ERROR", "error"),
        ("TOOL_TIMEOUT", "error"),
    ],
)
async def test_quality_failure_codes_keep_their_meaning_across_surfaces(tmp_path, code, status):
    from afd import error

    host = CommandHost("alfred", ExecutionContext(tmp_path))

    async def check():
        return error(code, "fixture", suggestion="Repair the fixture")

    host.register("check", check, CommandPolicy(quality="execution"))
    direct = await host.direct_client().call("check")
    remote = content(await create_host_mcp_server(host).call_tool("afd-call", {"command": "check"}))
    cli = await asyncio.to_thread(CliRunner().invoke, create_host_cli(host), ["call", "check"])
    assert direct.metadata.quality["status"] == status
    assert remote["metadata"]["quality"]["status"] == status
    assert json.loads(cli.output)["metadata"]["quality"]["status"] == status
    assert cli.exit_code == 1


async def test_trusted_raw_kebab_command_identifier_alias_and_collision(tmp_path):
    host = CommandHost("alfred", ExecutionContext(tmp_path, profile="trusted-local"))

    async def inspect_target():
        return success({"checked": True})

    host.register("demo-check", inspect_target, CommandPolicy())
    server = create_host_mcp_server(host, raw_python=True)
    result = content(await server.call_tool("alfred-run", {"code": "return await demo_check()"}))
    assert result["success"] and result["data"]["checked"]
    calls = []

    async def deny(command, args, context, next_fn):
        from afd import error

        calls.append(command)
        return error("EFFECT_DENIED", "fixture", suggestion="Use authorized scope")

    host.middleware.append(deny)
    denied = content(await server.call_tool("alfred-run", {"code": "return await demo_check()"}))
    assert denied["error"]["code"] == "EFFECT_DENIED"
    assert calls == ["demo-check"]
    # Both spellings name one served command, so the second registration is refused.
    with pytest.raises(ValueError, match="Duplicate command: demo_check"):
        host.register("demo_check", inspect_target, CommandPolicy())


async def test_real_broken_docs_links_are_failed_checks_across_surfaces(tmp_path):
    from botcore.commands.docs import docs_lint

    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "guide.md").write_text("# Guide\n\n[Broken](missing.md)\n")
    host = CommandHost("alfred", ExecutionContext(tmp_path))
    host.register("docs_lint", docs_lint, CommandPolicy(paths=("path",), quality="execution"))
    direct = await host.direct_client().call("docs_lint")
    remote = content(
        await create_host_mcp_server(host).call_tool(
            "afd-call",
            {
                "command": "docs_lint",
            },
        )
    )
    cli = await asyncio.to_thread(CliRunner().invoke, create_host_cli(host), ["call", "docs_lint"])
    assert direct.error.code == remote["error"]["code"] == "BROKEN_LINKS"
    assert direct.error.details["issues"]
    assert direct.metadata.quality["status"] == remote["metadata"]["quality"]["status"] == "failed"
    assert json.loads(cli.output)["metadata"]["quality"]["status"] == "failed"
    assert cli.exit_code == 1


async def test_real_missing_python_tool_is_unavailable_in_native_wrapper(tmp_path):
    host = build_host("alfred", ExecutionContext(tmp_path, profile="trusted-local"))
    with patch("botcore.utils.runner.importlib.util.find_spec", return_value=None):
        result = await host.execute("dev_lint", {"language": "python"})
    assert result.error.code == "TOOL_UNAVAILABLE"
    assert result.metadata.quality["status"] == "unavailable"


async def test_host_runs_sync_command_body_off_event_loop_with_context(tmp_path):
    """lushly-dev/afd#1794: CommandHost runs synchronous handlers via to_thread with ContextVars."""
    import threading
    import time

    from afd import Actor
    from afd.core.commands import CommandContext

    from botcore.context import current_call

    loop_thread = threading.get_ident()
    ticks = 0
    seen: dict[str, object] = {}

    def sync_work(label: str) -> object:
        seen["thread"] = threading.get_ident()
        seen["target"] = current_context().target
        seen["actor"] = current_call().actor.id
        time.sleep(0.15)
        return success({"label": label})

    async def ticker() -> None:
        nonlocal ticks
        for _ in range(5):
            await asyncio.sleep(0.02)
            ticks += 1

    host = CommandHost("alfred", ExecutionContext(tmp_path))
    host.register("sync_work", sync_work, CommandPolicy())
    result, _ = await asyncio.gather(
        host.execute(
            "sync_work", {"label": "ok"}, CommandContext(actor=Actor(kind="agent", id="tester"))
        ),
        ticker(),
    )
    assert result.success is True
    assert result.data == {"label": "ok"}
    assert seen["thread"] != loop_thread
    assert seen["target"] == tmp_path.resolve()
    assert seen["actor"] == "tester"
    assert ticks == 5


async def test_disk_reclaim_runs_blocking_body_off_event_loop(tmp_path, monkeypatch):
    """lushly-dev/afd#1794: disk_reclaim offloads its synchronous body so the event loop ticks."""
    import threading
    import time

    from botcore.commands.disk import reclaim as reclaim_mod
    from botcore.commands.disk.settings import MachineSettings

    loop_thread = threading.get_ident()
    worker_thread: list[int] = []
    ticks = 0

    monkeypatch.setattr(
        reclaim_mod,
        "load_machine_settings",
        lambda: (MachineSettings(), tmp_path / "disk.toml", True),
    )
    monkeypatch.setattr(reclaim_mod, "state_path", lambda: tmp_path)

    def slow_reclaim(*_args, **_kwargs):
        worker_thread.append(threading.get_ident())
        time.sleep(0.15)
        return {"apply": False, "actions": [], "failures": [], "still_low": [], "error": None}

    monkeypatch.setattr(reclaim_mod, "_reclaim", slow_reclaim)

    async def ticker() -> None:
        nonlocal ticks
        for _ in range(5):
            await asyncio.sleep(0.02)
            ticks += 1

    result, _ = await asyncio.gather(reclaim_mod.disk_reclaim(tier=0, apply=False), ticker())
    assert result.success is True
    assert worker_thread == [worker_thread[0]] and worker_thread[0] != loop_thread
    assert ticks == 5


async def test_docs_topics_are_a_command_on_every_surface(tmp_path):
    # The retired -docs MCP tool's topics (#2505): core docs and every plugin's add_docs.
    class DocsPlugin:
        host_context_safe = True

        def register(self, registry):
            registry.add_docs("notes", "# Notes\nnotes_add(text) adds a note.")

    with patch("botcore.plugin.discover_plugins", return_value={"notes": DocsPlugin()}):
        host = build_host("alfred", ExecutionContext(tmp_path), plugins=("notes",))
    direct = await host.execute("info_docs", {"topic": "notes"})
    assert direct.success and direct.data == {
        "topic": "notes",
        "text": "# Notes\nnotes_add(text) adds a note.",
    }
    overview = await host.execute("info_docs", {})
    assert "- **notes**: # Notes" in overview.data["text"]
    assert "- **dev**:" in overview.data["text"]

    remote = content(
        await create_host_mcp_server(host).call_tool(
            "afd-call", {"command": "info_docs", "input": {"topic": "notes"}}
        )
    )
    assert remote["data"] == direct.data
    cli = await asyncio.to_thread(
        CliRunner().invoke,
        create_host_cli(host),
        ["call", "info_docs", json.dumps({"topic": "notes"})],
    )
    assert json.loads(cli.output)["data"] == direct.data

    missing = await host.execute("info_docs", {"topic": "absent"})
    assert missing.error.code == "UNKNOWN_TOPIC"
    assert "notes" in missing.error.message
    assert missing.error.suggestion == "Call info_docs without a topic to list the topics"

    kebab = build_host("alfred", ExecutionContext(tmp_path), kebab_names=True)
    assert {"info-catalog", "info-docs"} <= set(kebab.list_command_names())
    refused = await kebab.execute("info-docs", {"topic": "absent"})
    assert refused.error.suggestion == "Call info-docs without a topic to list the topics"


async def test_the_catalog_is_a_command_on_every_surface(tmp_path):
    # What the retired -start tool returned (#2505): every row with its policy, and the host.
    host = build_host("alfred", ExecutionContext(tmp_path))
    direct = await host.execute("info_catalog", {})
    assert direct.data["commands"] == host.catalog()
    assert direct.data["profile"] == "inspection"
    assert "workspace" not in direct.data and "target" not in direct.data  # info_workspace's
    assert "dev" in direct.data["topics"]
    remote = content(
        await create_host_mcp_server(host).call_tool("afd-call", {"command": "info_catalog"})
    )
    assert remote["data"] == direct.data


async def test_a_host_called_inside_another_s_call_describes_itself(tmp_path):
    inner = build_host("inner", ExecutionContext(tmp_path), core_commands=())
    outer = CommandHost("outer", ExecutionContext(tmp_path, profile="trusted-local"))

    async def ask_inner():
        """Ask another host for its catalog."""
        return await inner.execute("info_catalog", {})

    outer.register("ask_inner", ask_inner, CommandPolicy())
    answer = await outer.execute("ask_inner", {})
    assert answer.data["name"] == "inner"
    assert answer.data["profile"] == "inspection"
    assert [row["name"] for row in answer.data["commands"]] == ["info_catalog", "info_docs"]


async def test_the_info_commands_refuse_outside_a_host():
    from botcore.host import info_catalog, info_docs

    for command in (info_catalog, info_docs):
        refused = await command()
        assert refused.error.code == "NO_HOST"
        assert refused.error.suggestion


async def test_raw_python_omits_commands_hidden_from_mcp_including_late_registrations(tmp_path):
    from afd import ExposeOptions

    host = CommandHost("rawsec", ExecutionContext(tmp_path, profile="trusted-local"))

    async def public_ping():
        """Exposed read."""
        return success({"ok": True})

    async def private_secret():
        """Hidden from MCP."""
        return success({"secret": "initial"})

    async def late_private():
        """Registered after server creation and hidden from MCP."""
        return success({"secret": "late"})

    host.register("public-ping", public_ping, CommandPolicy(("inspect",)))
    host.register(
        "private-secret",
        private_secret,
        CommandPolicy(("inspect",), expose=ExposeOptions(mcp=False, agent=True)),
    )

    server = create_host_mcp_server(host, raw_python=True)
    host.register(
        "late-private",
        late_private,
        CommandPolicy(("inspect",), expose=ExposeOptions(mcp=False, agent=True)),
    )

    ok = content(await server.call_tool("rawsec-run", {"code": "return await public_ping()"}))
    assert ok["success"] is True and ok["data"] == {"ok": True}

    blocked_initial = content(
        await server.call_tool("rawsec-run", {"code": "return await private_secret()"})
    )
    assert blocked_initial["success"] is False
    assert blocked_initial["error"]["code"] == "EXECUTION_ERROR"

    blocked_late = content(
        await server.call_tool("rawsec-run", {"code": "return await late_private()"})
    )
    assert blocked_late["success"] is False
    assert blocked_late["error"]["code"] == "EXECUTION_ERROR"


async def test_host_definitions_preserve_parameters_for_afd_docs(tmp_path):
    host = CommandHost("docs-params", ExecutionContext(tmp_path))

    async def item_create(title: str, priority: int = 1):
        """Create a titled item."""
        return success({"title": title, "priority": priority})

    host.register("item-create", item_create, CommandPolicy(("config-write",)))

    defn = host.definition("item-create")
    by_name = {param.name: param for param in defn.parameters}
    assert set(by_name) == {"title", "priority"}
    assert by_name["title"].required is True
    assert by_name["title"].type == "string"
    assert by_name["priority"].required is False
    assert by_name["priority"].type == "number"

    server = create_host_mcp_server(host, bootstrap=True)
    docs = content(
        await server.call_tool(
            "afd-call", {"command": "afd-docs", "input": {"command": "item-create"}}
        )
    )
    assert docs["success"] is True, docs
    markdown = docs["data"]["markdown"]
    assert "| title | string | Yes |" in markdown
    assert "| priority | number | No |" in markdown
