"""Version-aware MCP SDK test helpers."""

from __future__ import annotations

from importlib.metadata import version as package_version

from packaging.version import Version


def modern_handler_error_status() -> int:
    """HTTP status the installed ``mcp`` SDK sends for a dispatched modern
    2026-07-28 JSON-RPC handler/middleware error (``-32600`` / ``-32602``) on
    a well-formed request envelope.

    ``mcp`` 2.4.0 aligned dispatched handler errors on well-formed envelopes to
    HTTP ``200`` (keeping HTTP ``400`` for malformed envelopes and header
    mismatches such as ``-32020``), whereas ``mcp`` < 2.4 mapped them via
    ``ERROR_CODE_HTTP_STATUS`` to HTTP ``400``.
    """
    return 200 if Version(package_version("mcp")).release >= (2, 4) else 400
