"""botcore-factory: the software factory's merge lane as a botcore plugin.

Serve it through botcore's managed host, ``trusted-local`` profile::

    from botcore import ExecutionContext
    from botcore_factory import build_factory_host

    host = build_factory_host("factory", ExecutionContext(root, profile="trusted-local"))

``factory`` serves every command (the foreman and the owner); ``factory-cell`` serves what a
cell calls. The repository adapter is ``[plugins.factory]`` in the target's ``botcore.toml``.
"""

from __future__ import annotations

from importlib import import_module
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from botcore_factory.adapter import FactoryConfig
    from botcore_factory.hosts import CELL_COMMANDS, build_factory_host
    from botcore_factory.plugin import FactoryPlugin
    from botcore_factory.runtime import bind

__all__ = ["CELL_COMMANDS", "FactoryConfig", "FactoryPlugin", "bind", "build_factory_host"]
__version__ = "0.1.0"

#: Where each public name lives. Loaded on first use: Python runs this file before any submodule,
#: and an updater starts a process for each small step (``gateway.listen``, ``maintenance``) that
#: needs none of the lane (lushly-dev/afd#5954).
_HOMES = {
    "CELL_COMMANDS": "hosts",
    "FactoryConfig": "adapter",
    "FactoryPlugin": "plugin",
    "bind": "runtime",
    "build_factory_host": "hosts",
}


def __getattr__(name: str) -> Any:
    home = _HOMES.get(name)
    if home is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    return getattr(import_module(f"{__name__}.{home}"), name)
