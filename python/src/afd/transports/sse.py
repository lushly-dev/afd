"""SSE (Server-Sent Events) transport for MCP communication.

Connects to a live MCP SSE endpoint using the upstream MCP client session
implementation, then exposes the result through the lighter AFD transport API.

Example:
    >>> from afd.transports import SseTransport
    >>>
    >>> transport = SseTransport("http://localhost:3100/sse")
    >>> await transport.connect()
    >>> result = await transport.call_tool("ping", {})
    >>> await transport.disconnect()
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping
from contextlib import AsyncExitStack, suppress
from typing import Any

from afd._token_auth import TokenProvider
from afd.transports._mcp_protocol import _HttpBasedTransport
from afd.transports.base import (
    ToolInfo,
    TransportError,
    TransportState,
    _TaskSeed,
)


def _extract_handshake_meta(item: Any) -> dict[str, Any] | None:
    """Extract ``_meta`` from a ``server/discover`` or ``initialize`` JSON-RPC response."""
    msg = getattr(item, "message", item)
    root = getattr(msg, "root", msg)
    result = getattr(root, "result", None)
    if not isinstance(result, Mapping):
        return None
    meta = result.get("_meta")
    if not isinstance(meta, Mapping):
        return None
    if "supportedVersions" in result or ("protocolVersion" in result and "serverInfo" in result):
        return dict(meta)
    return None


class _EndOfStreamSignal:
    """A read stream that calls ``on_end`` once when the stream ends or closes."""

    def __init__(
        self,
        stream: Any,
        on_end: Callable[[], None],
        on_message: Callable[[Any], None] | None = None,
    ) -> None:
        self._stream = stream
        self._on_end = on_end
        self._on_message = on_message

    def _ended(self) -> None:
        on_end, self._on_end = self._on_end, (lambda: None)
        on_end()

    async def receive(self) -> Any:
        import anyio

        try:
            item = await self._stream.receive()
        except (anyio.EndOfStream, anyio.ClosedResourceError, anyio.BrokenResourceError):
            self._ended()
            raise
        if self._on_message is not None:
            self._on_message(item)
        return item

    def __aiter__(self) -> _EndOfStreamSignal:
        return self

    async def __anext__(self) -> Any:
        import anyio

        try:
            return await self.receive()
        except anyio.EndOfStream:
            raise StopAsyncIteration from None

    async def __aenter__(self) -> _EndOfStreamSignal:
        await self._stream.__aenter__()
        return self

    async def __aexit__(self, *exc: Any) -> Any:
        try:
            return await self._stream.__aexit__(*exc)
        finally:
            self._ended()

    async def aclose(self) -> None:
        try:
            await self._stream.aclose()
        finally:
            self._ended()

    def close(self) -> None:
        try:
            self._stream.close()
        finally:
            self._ended()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._stream, name)


class SseTransport(_HttpBasedTransport):
    """SSE transport backed by the upstream MCP client session."""

    def __init__(
        self,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        timeout: float = 30.0,
        client_name: str = "afd-python-client",
        client_version: str = "0.2.0",
        on_close: Callable[[], None] | None = None,
        on_error: Callable[[Exception], None] | None = None,
        token_provider: TokenProvider | None = None,
    ) -> None:
        super().__init__(
            url,
            headers=headers,
            timeout=timeout,
            client_name=client_name,
            client_version=client_version,
            token_provider=token_provider,
        )
        self._on_close = on_close
        self._on_error = on_error
        self._client_on_close: Callable[[], None] | None = None
        self._client_on_error: Callable[[Exception], None] | None = None
        self._exit_stack: AsyncExitStack | None = None
        self._session: Any = None
        self._owner: asyncio.Task | None = None
        self._stop: asyncio.Event | None = None
        self._ready: asyncio.Future | None = None
        self._closing = False

    def set_callbacks(
        self,
        *,
        on_close: Callable[[], None],
        on_error: Callable[[Exception], None],
    ) -> None:
        """Install lifecycle callbacks for a high-level client."""
        self._client_on_close = on_close
        self._client_on_error = on_error

    async def connect(self) -> None:
        """Connect, keeping the upstream task-group contexts in one owner task."""
        if self._state == TransportState.CONNECTED:
            return
        if self._owner is not None:
            await self.disconnect()
        self._state = TransportState.CONNECTING
        self._closing = False
        stop = self._stop = asyncio.Event()
        ready = self._ready = asyncio.get_running_loop().create_future()
        self._owner = asyncio.create_task(self._run_session(ready, stop))
        try:
            await asyncio.wait_for(asyncio.shield(ready), self._timeout)
        except BaseException as exc:
            # A prior connect waiter must never clean up the next generation.
            await self._cleanup(ready)
            if self._ready is ready and not isinstance(exc, asyncio.CancelledError):
                self._state = TransportState.ERROR
            if ready.done() and not ready.cancelled():
                ready.exception()
            if isinstance(exc, asyncio.TimeoutError):
                error = TransportError("MCP SSE connection timed out", cause=exc)
                if self._ready is ready:
                    self._report_error(error)
                raise error from exc
            raise

    async def _run_session(self, ready: asyncio.Future, stop: asyncio.Event) -> None:
        """Enter and exit AnyIO contexts in the same task, including reconnects."""
        connected = False
        try:
            async with AsyncExitStack() as stack:
                if self._ready is ready:
                    self._exit_stack = stack
                session, server_info, capabilities = await self._open_session(stack, stop)
                if self._ready is ready:
                    self._session = session
                if self._ready is not ready or ready.cancelled() or self._closing:
                    return
                self._server_info = (
                    server_info.model_dump(mode="json", by_alias=True, exclude_none=True)
                    if server_info is not None
                    else None
                )
                self._capabilities = (
                    capabilities.model_dump(mode="json", by_alias=True, exclude_none=True)
                    if capabilities is not None
                    else None
                )
                self._state = TransportState.CONNECTED
                connected = True
                ready.set_result(None)
                await stop.wait()
        except Exception as exc:
            error = self._unwrap_session_error(exc)
            if self._ready is ready:
                self._state = TransportState.ERROR
                if not self._closing:
                    self._report_error(error)
            if not ready.done():
                ready.set_exception(error)
        finally:
            # Cancellation before initialization must also release connect().
            if not ready.done():
                ready.cancel()
            if self._ready is ready:
                self._session = None
                self._exit_stack = None
                if self._state != TransportState.ERROR:
                    self._state = TransportState.DISCONNECTED
                if connected and not self._closing:
                    self._report_close()

    def _unwrap_session_error(self, exc: Exception) -> TransportError:
        """Convert an owner-task session exception into a :class:`TransportError`."""
        return exc if isinstance(exc, TransportError) else TransportError(str(exc), cause=exc)

    async def _open_session(self, stack: AsyncExitStack, stop: asyncio.Event) -> Any:
        """Open and initialize the SDK session inside ``stack``.

        Returns ``(session, server_info, capabilities)``. ``stop`` is set when the
        connection ends on its own.
        """
        try:
            from mcp.client.session import ClientSession
            from mcp.client.sse import sse_client
        except ImportError as exc:  # pragma: no cover - optional dependency
            raise ImportError(
                "MCP client dependencies not installed. Install with: pip install afd[client]"
            ) from exc
        read, write = await stack.enter_async_context(
            sse_client(
                self._url,
                headers=self._headers,
                timeout=self._timeout,
                **({"auth": self._sdk_auth()} if self._token_provider is not None else {}),
            )
        )
        # The SDK session's dispatcher ends when the SSE stream does; seeing
        # end-of-stream on the read side is how the connection loss is noticed.
        self._handshake_meta = None

        def _capture_meta(item: Any) -> None:
            if self._handshake_meta is None:
                found = _extract_handshake_meta(item)
                if found is not None:
                    self._handshake_meta = found

        session = await stack.enter_async_context(
            ClientSession(
                _EndOfStreamSignal(read, stop.set, on_message=_capture_meta),
                write,
                read_timeout_seconds=float(self._timeout),
            )
        )
        init_result = await session.initialize()
        if self._handshake_meta is None:
            init_meta = getattr(init_result, "meta", None)
            if isinstance(init_meta, Mapping):
                self._handshake_meta = dict(init_meta)
        return (
            session,
            getattr(init_result, "server_info", None),
            getattr(init_result, "capabilities", None),
        )

    async def disconnect(self) -> None:
        """Close the upstream owner task and its session resources."""
        ready = self._ready
        await self._cleanup(ready)
        if self._ready is ready:
            self._handshake_meta = None
            self._state = TransportState.DISCONNECTED
            self._report_close()

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
        meta: dict[str, Any] | None = None,
    ) -> Any:
        """Call a tool through the live MCP session, with ``meta`` as the request's ``_meta``."""
        if self._session is None:
            raise RuntimeError("Transport not connected. Call connect() first.")

        session = self._session
        effective_timeout = self._timeout if timeout is None else timeout
        try:
            payload = await self._bounded(
                self._call_tool_payload(
                    session, name, arguments or {}, timeout=effective_timeout, meta=meta
                ),
                timeout=effective_timeout,
            )
            if isinstance(payload, _TaskSeed):
                return payload
            return self._extract_content(payload)
        except Exception as exc:
            self._raise_operation_error(exc, session)
            raise  # unreachable

    async def _call_tool_payload(
        self,
        session: Any,
        name: str,
        arguments: dict[str, Any],
        *,
        timeout: float | None = None,
        meta: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Call the tool and return its result as wire-format JSON."""
        effective_timeout = self._timeout if timeout is None else timeout
        if meta:
            result = await session.call_tool(
                name, arguments, read_timeout_seconds=float(effective_timeout), meta=dict(meta)
            )
        else:
            result = await session.call_tool(
                name, arguments, read_timeout_seconds=float(effective_timeout)
            )
        return result.model_dump(by_alias=True, mode="json", exclude_none=True)

    async def list_tools(self) -> list[ToolInfo]:
        """List tools through the live MCP session."""
        if self._session is None:
            raise RuntimeError("Transport not connected. Call connect() first.")

        session = self._session

        async def fetch(cursor: str | None) -> dict[str, Any]:
            page = await self._list_tool_page(session, cursor)
            return {
                "tools": [
                    tool.model_dump(by_alias=True, mode="json", exclude_none=True)
                    for tool in page.tools
                ],
                "nextCursor": getattr(page, "next_cursor", None),
            }

        try:
            return await self._collect_tools(fetch)
        except Exception as exc:
            self._raise_operation_error(exc, session)
            raise  # unreachable

    async def _list_tool_page(self, session: Any, cursor: str | None) -> Any:
        if cursor is None:
            return await session.list_tools()
        from mcp.types import PaginatedRequestParams

        return await session.list_tools(params=PaginatedRequestParams(cursor=cursor))

    async def send_request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        """Send a JSON-RPC request through the live MCP session and return its result."""
        if self._session is None:
            raise RuntimeError("Transport not connected. Call connect() first.")

        session = self._session
        rpc_session = getattr(session, "session", session)
        effective_timeout = self._timeout if timeout is None else timeout
        params_cls, request_cls, result_cls = _generic_rpc_models()
        req_params = params_cls(**(params or {})) if params is not None else None
        try:
            result = await self._bounded(
                rpc_session.send_request(
                    request_cls(method=method, params=req_params),
                    result_cls,
                    request_read_timeout_seconds=float(effective_timeout),
                ),
                timeout=effective_timeout,
            )
            return result.model_dump(by_alias=True, mode="json", exclude_none=True)
        except Exception as exc:
            self._raise_operation_error(exc, session)
            raise  # unreachable

    async def _bounded(self, operation: Any, *, timeout: float | None = None) -> Any:
        """Await ``operation`` for at most the transport timeout.

        mcp 2.x does not bound a call whose POST never completes: its timeout sends a
        cancellation that waits behind the stuck POST. The call runs as its own task,
        and on timeout the transport stops waiting (the task ends with the session)
        and raises ``TimeoutError``, which counts as a lost connection.
        """
        effective_timeout = self._timeout if timeout is None else timeout
        task = asyncio.ensure_future(operation)
        done, _ = await asyncio.wait({task}, timeout=effective_timeout)
        if task in done:
            return task.result()
        task.cancel()
        task.add_done_callback(lambda finished: finished.cancelled() or finished.exception())
        raise TimeoutError(f"MCP request timed out after {effective_timeout}s")

    def _raise_operation_error(self, exc: Exception, session: Any) -> None:
        """Reconnect only for explicit IO/timeout failures, not SDK validation."""
        import anyio
        import httpx
        from mcp import MCPError
        from mcp.types import CONNECTION_CLOSED

        from afd.transports.base import JsonRpcError, ToolExecutionError

        try:  # mcp 2.x sends its HTTP requests with httpx2.
            import httpx2

            http_errors: tuple = (httpx.TransportError, httpx2.TransportError)
        except ImportError:  # pragma: no cover - httpx2 ships with mcp 2.x
            http_errors = (httpx.TransportError,)

        if isinstance(exc, ToolExecutionError):
            raise exc
        lost = (isinstance(exc, MCPError) and exc.code in (CONNECTION_CLOSED, 408)) or isinstance(
            exc,
            (
                anyio.BrokenResourceError,
                anyio.ClosedResourceError,
                anyio.EndOfStream,
                ConnectionError,
                EOFError,
                asyncio.TimeoutError,
                *http_errors,
            ),
        )
        if lost and self._session is session and self._state == TransportState.CONNECTED:
            self._state = TransportState.ERROR
            self._report_error(exc)
        # The MCP SDK synthesizes MCPError(-32700) when it cannot decode a
        # server's response body (e.g. truncated JSON or a dropped SSE stream
        # after the server ran the command), so keep -32700 as a TransportError
        # rather than a definite JSON-RPC refusal.
        if isinstance(exc, MCPError) and not lost and exc.code != -32700:
            raise JsonRpcError(exc.code, exc.message, exc.data) from exc
        if isinstance(exc, TransportError):
            raise exc
        raise TransportError(str(exc), cause=exc) from exc

    async def _cleanup(self, ready: asyncio.Future | None) -> None:
        """Stop only this handshake's owner and promptly settle its waiter."""
        if ready is not self._ready:
            return
        self._closing = True
        self._state = TransportState.DISCONNECTED
        owner = self._owner
        self._owner = None
        initializing = ready is not None and not ready.done()
        if ready is not None and initializing:
            ready.cancel()
        if owner is not None:
            if self._stop is not None:
                self._stop.set()
            if initializing:
                owner.cancel()
            if owner is not asyncio.current_task():
                with suppress(asyncio.CancelledError):
                    await owner

    def _report_error(self, exc: Exception) -> None:
        """Notify the optional error callback."""
        if self._on_error:
            self._on_error(exc)
        if self._client_on_error:
            self._client_on_error(exc)

    def _report_close(self) -> None:
        if self._on_close:
            self._on_close()
        if self._client_on_close:
            self._client_on_close()


_GENERIC_RPC_MODELS: tuple[Any, Any, Any] | None = None


def _generic_rpc_models() -> tuple[Any, Any, Any]:
    global _GENERIC_RPC_MODELS
    if _GENERIC_RPC_MODELS is None:
        from mcp_types import Request, RequestParams, Result
        from pydantic import ConfigDict

        class _GenericParams(RequestParams):
            model_config = ConfigDict(extra="allow")

        class _GenericRequest(Request[_GenericParams | None, str]):
            method: str
            params: _GenericParams | None = None

        class _GenericResult(Result):
            model_config = ConfigDict(extra="allow")

        _GENERIC_RPC_MODELS = (_GenericParams, _GenericRequest, _GenericResult)
    return _GENERIC_RPC_MODELS
