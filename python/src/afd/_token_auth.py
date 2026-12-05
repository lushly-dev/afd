"""A bearer token from a caller's provider on every HTTP request, with one retry after a 401.

``McpClientConfig.token_provider`` and the transports' ``token_provider`` use it. The
provider is asked before each request with ``refresh=False`` and, when the server answers
HTTP 401, once more with ``refresh=True``; the request is then sent again with the new
token. A second 401 is the request's answer, so a provider that cannot refresh never loops.
The MCP SDK sends with ``httpx2`` and the legacy ``http`` transport and ``stream()`` with
``httpx``, so the flow is built for whichever one the caller names.
"""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import AsyncGenerator, Awaitable, Callable
from typing import Any

TokenProvider = Callable[[bool], "str | None | Awaitable[str | None]"]
"""Returns the bearer token for a request, or ``None`` to send the request without one.

Called before every HTTP request with ``False``, so cache the token rather than fetching
it each time, and with ``True`` after the server answers HTTP 401, to get a new one (once for
requests refused together, while the token they sent is still the current one).
It may be sync or async.
"""


async def resolve_token(provider: TokenProvider, refresh: bool) -> str | None:
    """The provider's token, awaited when the provider is async."""
    token = provider(refresh)
    if inspect.isawaitable(token):
        token = await token
    if token is not None and not isinstance(token, str):
        raise TypeError("token_provider must return a str or None")
    return token


def _set_bearer(request: Any, token: str | None) -> None:
    if token is not None:
        request.headers["Authorization"] = f"Bearer {token}"


def token_auth(
    provider: TokenProvider,
    auth_base: type,
    *,
    on_retry: Callable[[Any], None] | None = None,
) -> Any:
    """An ``auth_base`` (``httpx.Auth`` or ``httpx2.Auth``) that sends ``provider``'s token.

    The provider's token replaces an ``Authorization`` header in the configured headers; when
    it returns ``None`` the request goes as configured.

    Refreshes are single-flight: when several requests are refused at once, the first asks the
    provider with ``refresh=True`` and the others, finding a token other than the one refused,
    resend with it.

    Args:
        on_retry: Called with the refused 401 response just before the request is sent again,
            so a transport that recorded that 401 can forget it: the resend's own answer, or
            its loss, is the request's outcome.
    """
    refreshing = asyncio.Lock()

    class _TokenAuth(auth_base):  # type: ignore[misc]
        def sync_auth_flow(self, request: Any) -> Any:
            raise RuntimeError("token_provider supports async clients only")

        async def async_auth_flow(self, request: Any) -> AsyncGenerator[Any, Any]:
            sent = await resolve_token(provider, False)
            _set_bearer(request, sent)
            response = yield request
            if response.status_code != 401:
                return
            async with refreshing:
                current = await resolve_token(provider, False)
                if current is not None and current != sent:
                    token: str | None = current  # another request refreshed it meanwhile
                else:
                    token = await resolve_token(provider, True)
            if token is None:
                return
            if on_retry is not None:
                on_retry(response)
            _set_bearer(request, token)
            yield request

    return _TokenAuth()
