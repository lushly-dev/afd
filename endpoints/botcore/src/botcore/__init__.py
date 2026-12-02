"""Botcore — shared bot infrastructure for config, plugins, and commands."""

from botcore.config import (
    BotCoreConfig,
    EnvConfig,
    PackageOverrideConfig,
    SkillsConfig,
    get_config_for_path,
    load_config,
)
from botcore.context import ExecutionContext
from botcore.host import (
    BOTCORE_POLICY_META_KEY,
    CDP_POLICIES,
    EFFECT_METADATA,
    TOOL_POLICIES,
    CommandHost,
    CommandPolicy,
    HostSkills,
    QualityVerdict,
    aggregate_quality,
    build_host,
    create_host_policy_middleware,
    is_human_confirmed,
)
from botcore.host_surfaces import create_host_cli, create_host_mcp_server
from botcore.plugin import (
    BOTCORE_PLUGIN_API,
    BotCorePlugin,
    LoadedPlugins,
    PluginRegistry,
    discover_plugins,
    load_plugins,
)
from botcore.registry import (
    get_client,
    registry,
    reset_client,
)
from botcore.server import build_docs, build_namespace, create_mcp_server

__version__ = "0.17.0"

__all__ = [
    "__version__",
    "ExecutionContext",
    "CommandHost",
    "CommandPolicy",
    "BOTCORE_POLICY_META_KEY",
    "EFFECT_METADATA",
    "HostSkills",
    "CDP_POLICIES",
    "TOOL_POLICIES",
    "QualityVerdict",
    "aggregate_quality",
    "build_host",
    "create_host_cli",
    "create_host_mcp_server",
    "create_host_policy_middleware",
    "is_human_confirmed",
    # Config
    "BotCoreConfig",
    "SkillsConfig",
    "PackageOverrideConfig",
    "EnvConfig",
    "load_config",
    "get_config_for_path",
    # Plugin
    "PluginRegistry",
    "BotCorePlugin",
    "BOTCORE_PLUGIN_API",
    "LoadedPlugins",
    "discover_plugins",
    "load_plugins",
    # Registry
    "registry",
    "get_client",
    "reset_client",
    # Server
    "build_namespace",
    "build_docs",
    "create_mcp_server",
]
