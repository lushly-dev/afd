"""The Factory Gateway: the factory's one door to GitHub.

One process serves five botcore hosts, one per kind of caller (``gateway-cell``,
``gateway-session``, ``gateway-foreman``, ``gateway-lane``, ``gateway-owner``), each on the
``remote-caller`` profile. Every factory write to GitHub is made by this service as the
GitHub App's bot and journaled with the caller its token names. See
``docs/features/active/factory-gateway/`` for the proposal, its jobs and its status.

G1 skeleton: the commands run against a ``GitHub`` port; ``FakeGitHub`` is the only adapter
so far, a JSON world the scenarios and tests drive. The App-backed adapter, the HTTP routes
and the token CLI come with G0.
"""

from __future__ import annotations

from importlib import import_module
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from botcore_factory.gateway.config import GatewayConfig
    from botcore_factory.gateway.hosts import ROUTES, build_gateway_host

__all__ = ["ROUTES", "GatewayConfig", "build_gateway_host"]

#: Where each public name lives, loaded on first use as in ``botcore_factory`` itself.
_HOMES = {"ROUTES": "hosts", "GatewayConfig": "config", "build_gateway_host": "hosts"}


def __getattr__(name: str) -> Any:
    home = _HOMES.get(name)
    if home is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    return getattr(import_module(f"{__name__}.{home}"), name)
