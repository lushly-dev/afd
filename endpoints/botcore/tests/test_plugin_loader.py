"""Botcore's one plugin loader: containment, the plugin API version and lazy loading (#1795)."""

from __future__ import annotations

import importlib
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from afd.testing import assert_success
from click.testing import CliRunner

from botcore.cli import cli
from botcore.commands.docs import docs_preflight
from botcore.plugin import BOTCORE_PLUGIN_API, PluginRegistry, load_plugins

global_registry = importlib.import_module("botcore.registry")


class Good:
    def __init__(self) -> None:
        self.configured: Any = None

    def configure(self, config: Any) -> None:
        self.configured = config

    def register(self, registry: PluginRegistry) -> None:
        async def good_command() -> dict[str, str]:
            return {"ok": "yes"}

        registry.add_commands([good_command])
        registry.add_docs("good", "Good docs")

    def config_schema(self) -> None:
        return None


class Broken:
    """Registers a command, then fails: none of its registrations may survive."""

    def register(self, registry: PluginRegistry) -> None:
        async def half_registered() -> None:
            return None

        registry.add_commands([half_registered])
        raise ImportError("optional dependency missing")

    def config_schema(self) -> None:
        return None


class TooNew(Good):
    botcore_plugin_api = BOTCORE_PLUGIN_API + 1


def _entry_points(**plugins: object) -> SimpleNamespace:
    entries = [
        SimpleNamespace(name=name, load=lambda plugin=plugin: plugin)
        for name, plugin in plugins.items()
    ]
    return SimpleNamespace(select=lambda **kw: entries)


def _patched(**plugins: object) -> Any:
    return patch(
        "botcore.plugin.importlib.metadata.entry_points", return_value=_entry_points(**plugins)
    )


def test_a_failing_register_is_contained_and_leaves_nothing_behind() -> None:
    good = Good()
    with _patched(broken=Broken(), good=good):
        loaded = load_plugins(configs=lambda plugins: {"good": {"key": 1}})
    assert list(loaded.plugins) == ["good"]
    assert [command.__name__ for command in loaded.registry.commands] == ["good_command"]
    assert loaded.registry.docs == {"good": "Good docs"}
    assert "optional dependency missing" in loaded.failures["broken"]
    assert good.configured == {"key": 1}


def test_a_named_plugin_that_fails_refuses_the_load() -> None:
    with _patched(broken=Broken(), good=Good()), pytest.raises(ImportError, match="optional"):
        load_plugins(("broken", "good"))


def test_a_plugin_needing_a_newer_api_is_refused_at_load() -> None:
    with _patched(new=TooNew(), good=Good()):
        loaded = load_plugins()
    assert list(loaded.plugins) == ["good"]
    assert f"needs Botcore plugin API {BOTCORE_PLUGIN_API + 1}" in loaded.failures["new"]
    with _patched(new=TooNew()), pytest.raises(ValueError, match="Upgrade lushly-botcore"):
        load_plugins(("new",))


@pytest.mark.parametrize("api", ["1", True, 0, None])
def test_a_malformed_plugin_api_is_refused(api: object) -> None:
    plugin = Good()
    plugin.botcore_plugin_api = api  # type: ignore[attr-defined]
    with _patched(odd=plugin):
        assert "positive int" in load_plugins().failures["odd"]


def test_a_plugin_whose_import_fails_is_contained() -> None:
    def fail() -> None:
        raise ModuleNotFoundError("No module named 'optional_dep'")

    entries = [SimpleNamespace(name="gone", load=fail), SimpleNamespace(name="good", load=Good)]
    eps = SimpleNamespace(select=lambda **kw: entries)
    with patch("botcore.plugin.importlib.metadata.entry_points", return_value=eps):
        loaded = load_plugins()
    assert list(loaded.plugins) == ["good"]
    assert "optional_dep" in loaded.failures["gone"]


class Named(Good):
    def __init__(self, name: str) -> None:
        super().__init__()
        self.name = name

    def register(self, registry: PluginRegistry) -> None:
        async def command() -> None:
            return None

        command.__name__ = f"{self.name}_command"
        registry.add_commands([command])
        registry.add_docs(self.name, "docs")
        registry.set_mcp_name(self.name)


def test_a_conflicting_identity_leaves_nothing_of_the_plugin_behind() -> None:
    with _patched(a=Named("a"), b=Named("b")):
        loaded = load_plugins()
    assert list(loaded.plugins) == ["a"]
    assert "Conflicting plugin MCP identities" in loaded.failures["b"]
    assert [command.__name__ for command in loaded.registry.commands] == ["a_command"]
    assert loaded.registry.docs == {"a": "docs"}


def test_a_host_identity_lets_every_plugin_load_whatever_names_they_ask_for() -> None:
    with _patched(a=Named("a"), b=Named("b")):
        loaded = load_plugins(registry=PluginRegistry(cli_name="host", mcp_name="host"))
    assert list(loaded.plugins) == ["a", "b"] and loaded.failures == {}
    assert loaded.registry.mcp_name == "host"


def test_a_refused_plugin_never_reaches_configuration() -> None:
    seen: list[list[str]] = []

    def configs(plugins: dict[str, Any]) -> dict[str, Any]:
        seen.append(sorted(plugins))
        return {}

    with _patched(new=TooNew(), good=Good()):
        load_plugins(configs=configs)
    assert seen == [["good"]]


def test_the_cli_runs_its_own_subcommands_with_a_broken_plugin_installed(
    tmp_path: Path,
) -> None:
    """On the old code the group callback imported and registered every plugin, so this
    raised the broken plugin's ImportError."""
    with _patched(broken=Broken()):
        result = CliRunner().invoke(cli, ["disk-status", "--help"])
    assert result.exit_code == 0, result.output
    assert result.exception is None


def test_a_real_cli_call_loads_no_installed_plugin(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Past --help: a call builds the CLI's host, which names no plugin, so a broken
    installed one is never imported and the global registry stays unloaded."""
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    (tmp_path / "AGENTS.md").write_text("# Agents\n", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(global_registry, "_loaded", False)
    real = load_plugins
    calls: list[object] = []

    def spy(allowlist: object = None, **kwargs: Any) -> Any:
        calls.append(allowlist)
        return real(allowlist, **kwargs)

    with _patched(broken=Broken()), patch("botcore.plugin.load_plugins", spy):
        result = CliRunner().invoke(cli, ["--json", "docs-check-agents"])
    assert result.exception is None, result.output
    assert all(allowlist == () for allowlist in calls)
    assert global_registry._loaded is False


def test_the_cli_never_loads_plugins_for_its_own_subcommands(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(global_registry, "_loaded", False)
    with patch("botcore.plugin.load_plugins", side_effect=AssertionError("loaded")) as loader:
        result = CliRunner().invoke(cli, ["disk-status", "--help"])
    assert result.exit_code == 0, result.output
    loader.assert_not_called()


def test_a_plugin_that_calls_get_client_while_loading_is_left_out(
    fresh_global_registry: Any,
) -> None:
    class Reentrant(Good):
        def register(self, registry: PluginRegistry) -> None:
            fresh_global_registry.get_client()

    with _patched(re=Reentrant(), good=Good()):
        failures = fresh_global_registry.load_registry()
    assert "still loading" in failures["re"]
    assert "good_command" in fresh_global_registry.registry.list_command_names()
    assert fresh_global_registry._loading is False


def test_a_broken_installed_plugin_does_not_break_a_botcore_subcommand(tmp_path: Path) -> None:
    """End to end, in a fresh interpreter: an installed plugin whose register() raises.
    ``--version`` is eager and never reached the group callback; a subcommand does."""
    script = f"""
import sys
from unittest.mock import patch
sys.path.insert(0, {str(Path(__file__).parent.parent)!r})
from tests.test_plugin_loader import Broken, _entry_points
from botcore.cli import cli
eps = _entry_points(b=Broken())
with patch("botcore.plugin.importlib.metadata.entry_points", return_value=eps):
    cli(["disk-status", "--help"])
"""
    done = subprocess.run(
        [sys.executable, "-c", script], capture_output=True, text=True, cwd=tmp_path, check=False
    )
    assert done.returncode == 0, done.stderr
    assert "disk-status" in done.stdout


@pytest.fixture()
def fresh_global_registry(monkeypatch: pytest.MonkeyPatch) -> Any:
    from afd import SimpleRegistry

    monkeypatch.setattr(global_registry, "registry", SimpleRegistry())
    monkeypatch.setattr(global_registry, "_loaded", False)
    monkeypatch.setattr(global_registry, "_client", None)
    monkeypatch.setattr(global_registry, "_plugin_middleware", [])
    monkeypatch.setattr(global_registry, "plugin_failures", {})
    return global_registry


def test_the_global_registry_holds_core_and_contained_plugin_commands(
    fresh_global_registry: Any,
) -> None:
    with _patched(broken=Broken(), good=Good()):
        failures = fresh_global_registry.load_registry()
    names = fresh_global_registry.registry.list_command_names()
    assert "docs_check_changelog" in names and "good_command" in names
    assert "half_registered" not in names
    assert list(failures) == ["broken"]


def test_a_load_that_raises_is_tried_again(fresh_global_registry: Any) -> None:
    with (
        _patched(good=Good()),
        patch("botcore.config.load_config", side_effect=ValueError("bad botcore.toml")),
        pytest.raises(ValueError, match="bad botcore.toml"),
    ):
        fresh_global_registry.get_client()
    assert fresh_global_registry._client is None
    with _patched(good=Good()):
        client = fresh_global_registry.get_client()
    assert client is not None
    assert "good_command" in fresh_global_registry.registry.list_command_names()


async def test_docs_preflight_runs_through_the_real_client(
    fresh_global_registry: Any, tmp_path: Path
) -> None:
    """No mocked client: the pipeline reaches the real docs checks through the registry."""
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    (tmp_path / "AGENTS.md").write_text("# Agents\n", encoding="utf-8")
    (tmp_path / "CHANGELOG.md").write_text("# Changelog\n", encoding="utf-8")
    with (
        _patched(),
        patch("botcore.commands.docs.find_workspace", return_value=tmp_path),
    ):
        result = await docs_preflight()
    data = assert_success(result)
    assert data["step_count"] == 2
    assert set(data["checks"]) == {"changelog", "agents"}
