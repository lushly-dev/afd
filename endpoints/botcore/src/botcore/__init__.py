"""Botcore — shared bot infrastructure for config, plugins, and commands."""

from __future__ import annotations

import importlib
import sys
import types
from typing import TYPE_CHECKING, Any

__version__ = "0.26.0"

if TYPE_CHECKING:
    from botcore.config import (
        BotCoreConfig as BotCoreConfig,
    )
    from botcore.config import (
        EnvConfig as EnvConfig,
    )
    from botcore.config import (
        PackageOverrideConfig as PackageOverrideConfig,
    )
    from botcore.config import (
        SkillsConfig as SkillsConfig,
    )
    from botcore.config import (
        get_config_for_path as get_config_for_path,
    )
    from botcore.config import (
        load_config as load_config,
    )
    from botcore.context import ExecutionContext as ExecutionContext
    from botcore.host import (
        BOTCORE_POLICY_META_KEY as BOTCORE_POLICY_META_KEY,
    )
    from botcore.host import (
        CDP_POLICIES as CDP_POLICIES,
    )
    from botcore.host import (
        EFFECT_METADATA as EFFECT_METADATA,
    )
    from botcore.host import (
        TOOL_POLICIES as TOOL_POLICIES,
    )
    from botcore.host import (
        CommandHost as CommandHost,
    )
    from botcore.host import (
        CommandPolicy as CommandPolicy,
    )
    from botcore.host import (
        HostSkills as HostSkills,
    )
    from botcore.host import (
        QualityVerdict as QualityVerdict,
    )
    from botcore.host import (
        aggregate_quality as aggregate_quality,
    )
    from botcore.host import (
        build_host as build_host,
    )
    from botcore.host import (
        create_host_policy_middleware as create_host_policy_middleware,
    )
    from botcore.host import (
        is_human_confirmed as is_human_confirmed,
    )
    from botcore.host_surfaces import (
        create_host_cli as create_host_cli,
    )
    from botcore.host_surfaces import (
        create_host_mcp_server as create_host_mcp_server,
    )
    from botcore.plugin import (
        BOTCORE_PLUGIN_API as BOTCORE_PLUGIN_API,
    )
    from botcore.plugin import (
        BotCorePlugin as BotCorePlugin,
    )
    from botcore.plugin import (
        LoadedPlugins as LoadedPlugins,
    )
    from botcore.plugin import (
        PluginRegistry as PluginRegistry,
    )
    from botcore.plugin import (
        discover_plugins as discover_plugins,
    )
    from botcore.plugin import (
        load_plugins as load_plugins,
    )
    from botcore.registry import (
        get_client as get_client,
    )
    from botcore.registry import (
        registry as registry,
    )
    from botcore.registry import (
        reset_client as reset_client,
    )
    from botcore.server import (
        build_docs as build_docs,
    )
    from botcore.server import (
        build_namespace as build_namespace,
    )
    from botcore.server import (
        create_mcp_server as create_mcp_server,
    )

_LAZY_EXPORTS: dict[str, str] = {
    # Context
    "ExecutionContext": "botcore.context",
    # Host
    "CommandHost": "botcore.host",
    "CommandPolicy": "botcore.host",
    "BOTCORE_POLICY_META_KEY": "botcore.host",
    "EFFECT_METADATA": "botcore.host",
    "HostSkills": "botcore.host",
    "CDP_POLICIES": "botcore.host",
    "TOOL_POLICIES": "botcore.host",
    "QualityVerdict": "botcore.host",
    "aggregate_quality": "botcore.host",
    "build_host": "botcore.host",
    "create_host_policy_middleware": "botcore.host",
    "is_human_confirmed": "botcore.host",
    # Host surfaces
    "create_host_cli": "botcore.host_surfaces",
    "create_host_mcp_server": "botcore.host_surfaces",
    # Config
    "BotCoreConfig": "botcore.config",
    "SkillsConfig": "botcore.config",
    "PackageOverrideConfig": "botcore.config",
    "EnvConfig": "botcore.config",
    "load_config": "botcore.config",
    "get_config_for_path": "botcore.config",
    # Plugin
    "PluginRegistry": "botcore.plugin",
    "BotCorePlugin": "botcore.plugin",
    "BOTCORE_PLUGIN_API": "botcore.plugin",
    "LoadedPlugins": "botcore.plugin",
    "discover_plugins": "botcore.plugin",
    "load_plugins": "botcore.plugin",
    # Registry
    "registry": "botcore.registry",
    "get_client": "botcore.registry",
    "reset_client": "botcore.registry",
    # Server
    "build_namespace": "botcore.server",
    "build_docs": "botcore.server",
    "create_mcp_server": "botcore.server",
}


#: Submodules previously bound on ``botcore`` by eager imports (excluding ``registry``,
#: where ``botcore.registry`` exports the ``SimpleRegistry`` instance, not the module).
_LAZY_SUBMODULES: frozenset[str] = frozenset(
    {
        "config",
        "context",
        "docs",
        "host",
        "host_confirmations",
        "host_inputs",
        "host_surfaces",
        "plugin",
        "server",
        "utils",
    }
)


class _BotCoreModule(types.ModuleType):
    """Keep importing ``botcore.registry`` from shadowing the ``registry`` export."""

    def __setattr__(self, name: str, value: Any) -> None:
        if name in _LAZY_EXPORTS and isinstance(value, types.ModuleType):
            return
        super().__setattr__(name, value)


sys.modules[__name__].__class__ = _BotCoreModule


def __getattr__(name: str) -> Any:
    module_name = _LAZY_EXPORTS.get(name)
    if module_name is not None:
        value = getattr(importlib.import_module(module_name), name)
        globals()[name] = value
        return value
    if name in _LAZY_SUBMODULES:
        return importlib.import_module(f"{__name__}.{name}")
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(_LAZY_EXPORTS) | set(_LAZY_SUBMODULES))


__all__ = [
    "__version__",
    *_LAZY_EXPORTS,
]
