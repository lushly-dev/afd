"""Botcore plugin contract and discovery."""

from __future__ import annotations

import importlib.metadata
import logging
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol, runtime_checkable

from pydantic import BaseModel

if TYPE_CHECKING:
    from botcore.host import CommandPolicy

logger = logging.getLogger(__name__)

#: The plugin API this Botcore provides. A plugin declares the one it was written against as
#: ``botcore_plugin_api`` (an int); one that declares none is read as API 1, the contract
#: before the attribute existed. A plugin that needs a newer API than this is refused at load
#: rather than failing later on a missing ``PluginRegistry`` method (lushly-dev/afd#1795).
BOTCORE_PLUGIN_API = 1


@runtime_checkable
class BotCorePlugin(Protocol):
    """Protocol that all botcore plugins must implement."""

    def register(self, registry: PluginRegistry) -> None:
        """Register commands, skills, and other extensions."""
        ...

    def config_schema(self) -> type[BaseModel] | None:
        """Return Pydantic model for [tool.botcore.plugins.<name>] validation.

        Return None if plugin needs no config.
        """
        ...


class PluginRegistry:
    """Collects registrations from plugins during startup."""

    def __init__(self, *, cli_name: str | None = None, mcp_name: str | None = None) -> None:
        self._host_cli_name = cli_name
        self._host_mcp_name = mcp_name
        self._commands: list[Callable[..., Any]] = []
        self._skills_dirs: list[Path] = []
        self._cli_name: str | None = None
        self._mcp_name: str | None = None
        self._config_defaults: dict[str, Any] = {}
        self._docs: dict[str, str] = {}
        self._middleware: list[Callable[..., Any]] = []
        self._policies: dict[str, CommandPolicy] = {}

    def add_commands(self, commands: list[Callable[..., Any]]) -> None:
        """Register command functions."""
        names = {command.__name__ for command in self._commands}
        for command in commands:
            if command.__name__ in names:
                raise ValueError(f"Duplicate command: {command.__name__}")
            names.add(command.__name__)
        self._commands.extend(commands)

    def add_policy(self, name: str, policy: CommandPolicy) -> None:
        """Declare the managed-host policy of a command this plugin registers.

        ``name`` is the command function's name. ``build_host`` refuses a policy for a
        command the declaring plugin does not register, and lets an explicit host policy
        only narrow this one. Legacy surfaces ignore policies.
        """
        from botcore.host import CommandPolicy

        if not isinstance(policy, CommandPolicy):
            raise TypeError(f"Policy for {name} must be a CommandPolicy")
        if name in self._policies:
            raise ValueError(f"Duplicate policy: {name}")
        self._policies[name] = policy

    def add_policies(self, policies: dict[str, CommandPolicy]) -> None:
        """Declare several command policies; see add_policy."""
        for name, policy in policies.items():
            self.add_policy(name, policy)

    def add_skills_dir(self, path: Path) -> None:
        """Register a skill directory."""
        self._skills_dirs.append(path)

    def set_cli_name(self, name: str) -> None:
        """Set CLI branding name."""
        if self._host_cli_name is not None:
            return  # Host identity wins over legacy plugin branding requests.
        if self._cli_name is not None and self._cli_name != name:
            raise ValueError("Conflicting plugin CLI identities; set a host identity")
        self._cli_name = name

    def set_mcp_name(self, name: str) -> None:
        """Set MCP server identity."""
        if self._host_mcp_name is not None:
            return
        if self._mcp_name is not None and self._mcp_name != name:
            raise ValueError("Conflicting plugin MCP identities; set a host identity")
        self._mcp_name = name

    def add_docs(self, topic: str, content: str) -> None:
        """Register documentation for a topic (a host's ``info_docs`` command shows it)."""
        if topic in self._docs:
            raise ValueError(f"Duplicate documentation topic: {topic}")
        self._docs[topic] = content

    def add_middleware(self, middleware: Callable[..., Any]) -> None:
        """Register a middleware callable for command pre/post-processing.

        Middleware signature: (name, args, context, next_fn) -> CommandResult.
        Applied around every command execution via MiddlewareRegistry.
        """
        self._middleware.append(middleware)

    def merge(self, other: PluginRegistry) -> None:
        """Take everything ``other`` collected: the loader registers each plugin into its own
        registry and merges it only when ``register()`` returned, so a failing plugin leaves
        nothing behind. A duplicate refuses before anything is taken."""
        clashes = (
            (
                {command.__name__ for command in self._commands}
                & {command.__name__ for command in other._commands}
            )
            | (set(self._policies) & set(other._policies))
            | (set(self._docs) & set(other._docs))
        )
        if clashes:
            raise ValueError(f"Duplicate registrations: {', '.join(sorted(clashes))}")
        # Identity conflicts refuse here too, before anything is taken.
        for kind, host, mine, theirs in (
            ("CLI", self._host_cli_name, self._cli_name, other._cli_name),
            ("MCP", self._host_mcp_name, self._mcp_name, other._mcp_name),
        ):
            if host is None and mine is not None and theirs is not None and mine != theirs:
                raise ValueError(f"Conflicting plugin {kind} identities; set a host identity")
        self.add_commands(other._commands)
        self.add_policies(other._policies)
        for path in other._skills_dirs:
            self.add_skills_dir(path)
        if other._cli_name is not None:
            self.set_cli_name(other._cli_name)
        if other._mcp_name is not None:
            self.set_mcp_name(other._mcp_name)
        for topic, content in other._docs.items():
            self.add_docs(topic, content)
        for middleware in other._middleware:
            self.add_middleware(middleware)
        self._config_defaults.update(other._config_defaults)

    def config_defaults(self) -> dict[str, Any]:
        """Return plugin config defaults."""
        return dict(self._config_defaults)

    @property
    def commands(self) -> list[Callable[..., Any]]:
        return list(self._commands)

    @property
    def skills_dirs(self) -> list[Path]:
        return list(self._skills_dirs)

    @property
    def cli_name(self) -> str | None:
        return self._host_cli_name or self._cli_name

    @property
    def mcp_name(self) -> str | None:
        return self._host_mcp_name or self._mcp_name

    @property
    def docs(self) -> dict[str, str]:
        return dict(self._docs)

    @property
    def middleware(self) -> list[Callable[..., Any]]:
        return list(self._middleware)

    @property
    def policies(self) -> dict[str, CommandPolicy]:
        return dict(self._policies)


def discover_plugins(allowlist: tuple[str, ...] | None = None) -> dict[str, BotCorePlugin]:
    """Discover installed plugins via the botcore.plugins entry point group.

    Returns:
        Dict mapping plugin name to loaded plugin instance.
    """
    return _discover_plugins(allowlist, {})


#: discover_plugins itself, so load_plugins can tell it from a replacement a test patched in.
_DISCOVER_PLUGINS = discover_plugins


def _discover_plugins(
    allowlist: tuple[str, ...] | None, failures: dict[str, str]
) -> dict[str, BotCorePlugin]:
    """discover_plugins, recording each entry point that fails to import in ``failures``."""
    plugins: dict[str, BotCorePlugin] = {}

    eps: Any = importlib.metadata.entry_points()
    if hasattr(eps, "select"):
        botcore_eps = eps.select(group="botcore.plugins")
    else:
        botcore_eps = eps.get("botcore.plugins", [])

    selected = [ep for ep in botcore_eps if allowlist is None or ep.name in allowlist]
    names = [ep.name for ep in selected]
    if len(names) != len(set(names)):
        raise ValueError("Duplicate botcore.plugins entry-point names")
    if allowlist is not None and set(allowlist) - set(names):
        raise ValueError(f"Requested plugins unavailable: {sorted(set(allowlist) - set(names))}")
    for ep in sorted(selected, key=lambda ep: ep.name):
        try:
            plugin_cls = ep.load()
            # Support both class-based (instantiate) and instance-based plugins
            plugin = plugin_cls() if isinstance(plugin_cls, type) else plugin_cls
            plugins[ep.name] = plugin
        except Exception as exc:
            if allowlist is not None:
                raise  # Explicit selection must fail closed, never silently omit a plugin.
            logger.warning("Failed to load plugin entry point '%s'", ep.name, exc_info=True)
            failures[ep.name] = f"import failed: {type(exc).__name__}: {exc}"

    return plugins


def plugin_api_problem(plugin: object) -> str | None:
    """Why ``plugin`` cannot load on this Botcore's plugin API, or None when it can."""
    api = getattr(plugin, "botcore_plugin_api", 1)
    if isinstance(api, bool) or not isinstance(api, int) or api < 1:
        return f"botcore_plugin_api must be a positive int, not {api!r}"
    if api > BOTCORE_PLUGIN_API:
        return (
            f"needs Botcore plugin API {api}; this Botcore provides {BOTCORE_PLUGIN_API}. "
            "Upgrade lushly-botcore"
        )
    return None


@dataclass
class LoadedPlugins:
    """What :func:`load_plugins` loaded: the plugins whose ``register()`` returned, the
    registry holding their registrations, and each contained failure by plugin name."""

    plugins: dict[str, BotCorePlugin]
    registry: PluginRegistry
    failures: dict[str, str] = field(default_factory=dict)


def load_plugins(
    allowlist: tuple[str, ...] | None = None,
    *,
    registry: PluginRegistry | None = None,
    configs: Callable[[dict[str, BotCorePlugin]], Mapping[str, Any]] | None = None,
    admit: Callable[[str, BotCorePlugin], None] | None = None,
    check: Callable[[str, PluginRegistry], None] | None = None,
    discover: Callable[..., dict[str, BotCorePlugin]] | None = None,
) -> LoadedPlugins:
    """Botcore's one plugin loader, used by the CLI's registry, ``build_namespace`` and
    ``build_host``.

    It discovers the ``botcore.plugins`` entry points (only ``allowlist``'s, when given).
    It runs ``admit`` on each plugin and refuses one whose ``botcore_plugin_api`` this
    Botcore does not provide; only the plugins that pass reach ``configs(admitted)``, which
    reads and validates their configuration. Each then has ``configure()`` called with its
    section and ``register()`` called into a registry of its own, merged into ``registry``
    only when it returns; ``check`` sees that registry first. ``admit`` and ``check`` refuse
    by raising.

    Without an allowlist a plugin that fails to import, is refused, or raises from
    ``configure()`` or ``register()`` is logged, recorded in ``failures`` and left out, and
    the others still load. An invalid configuration file still raises, as ``load_config``
    always has. With an allowlist the caller named the plugins it needs, so any failure
    raises (fail closed). ``discover`` replaces :func:`discover_plugins` (each caller passes
    the one it imported, which tests replace).
    """
    strict = allowlist is not None
    failures: dict[str, str] = {}
    find = discover if discover is not None else discover_plugins
    if find is _DISCOVER_PLUGINS:  # the real one, not a replacement: it reports import failures
        selected = _discover_plugins(allowlist, failures)
    else:
        selected = find() if allowlist is None else find(allowlist)
    target = registry if registry is not None else PluginRegistry()

    def refuse(name: str, exc: Exception) -> None:
        if strict:
            raise exc
        logger.warning("Plugin '%s' failed to load and is left out", name, exc_info=exc)
        failures[name] = f"{type(exc).__name__}: {exc}"

    admitted: dict[str, BotCorePlugin] = {}
    for name in sorted(selected):
        plugin = selected[name]
        try:
            if admit is not None:
                admit(name, plugin)
            problem = plugin_api_problem(plugin)
            if problem is not None:
                raise ValueError(f"Plugin {name} {problem}")
        except Exception as exc:
            refuse(name, exc)
            continue
        admitted[name] = plugin
    sections = configs(admitted) if configs is not None else {}
    loaded: dict[str, BotCorePlugin] = {}
    for name, plugin in admitted.items():
        try:
            configure = getattr(plugin, "configure", None)
            if callable(configure) and name in sections:
                configure(sections[name])
            own = PluginRegistry(cli_name=target._host_cli_name, mcp_name=target._host_mcp_name)
            plugin.register(own)
            if check is not None:
                check(name, own)
            target.merge(own)
        except Exception as exc:
            refuse(name, exc)
            continue
        loaded[name] = plugin
    return LoadedPlugins(loaded, target, failures)
