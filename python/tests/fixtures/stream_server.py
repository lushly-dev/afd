"""An MCP server with AFD's ``POST /stream/<command>`` route beside ``/mcp``.

The Python server has no stream executor yet, so this fixture writes the chunks the
TypeScript server would (``event: chunk`` then ``data: <json>``, see
``packages/server/src/http-handler.ts``). Used by ``tests/test_cli_batch_stream.py``.

``export-run`` sends progress, data and a complete chunk; ``fail-run`` an error chunk;
``unknown-run`` an ``OUTCOME_UNKNOWN`` error chunk;
``cut-run`` data and then ends; ``slow-run`` sends progress and then nothing; ``escape-run``
sends data carrying terminal escape sequences; ``session-run`` answers with the request's
``Mcp-Session-Id``; ``echo-run`` answers with the body's ``_meta``, the rest of the body and
the ``Afd-Confirm`` header.

Under ``/locked`` (``/locked/mcp``, ``/locked/stream/<command>``) every request needs
``Authorization: Bearer fresh`` and is otherwise answered with HTTP 401, as a server whose
token expired; ``/locked/stats`` counts the refusals. ``/tools-list-count`` counts the
``tools/list`` requests.

Usage: stream_server.py <port> [ignored...]
"""

import asyncio
import json
import sys

import uvicorn
from mcp.server.lowlevel import Server
from mcp.types import ListToolsResult, Tool
from starlette.requests import Request
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import Route

tools_lists = {"count": 0}


async def list_tools(ctx, params):
    tools_lists["count"] += 1
    return ListToolsResult(
        tools=[Tool(name="export-run", description="Export", input_schema={"type": "object"})]
    )


def _event(chunk):
    return f"event: chunk\ndata: {json.dumps(chunk)}\n\n"


async def _chunks(name, args, session_id=None):
    if name == "session-run":
        yield {
            "type": "complete",
            "totalChunks": 0,
            "totalDurationMs": 1,
            "data": {"session": session_id},
        }
    elif name == "export-run":
        yield {
            "type": "progress",
            "progress": 0.5,
            "message": "Halfway",
            "itemsProcessed": 1,
            "itemsTotal": 2,
        }
        yield {
            "type": "data",
            "data": {"row": 1, "format": args.get("format")},
            "index": 0,
            "isLast": False,
        }
        yield {"type": "data", "data": "done", "index": 1, "isLast": True}
        yield {
            "type": "complete",
            "totalChunks": 2,
            "totalDurationMs": 12,
            "confidence": 0.9,
            "data": {"rows": 2},
        }
    elif name == "fail-run":
        yield {"type": "data", "data": "partial", "index": 0, "isLast": False}
        yield {
            "type": "error",
            "error": {
                "code": "EXPORT_FAILED",
                "message": "Disk full",
                "suggestion": "Free space and retry",
            },
            "chunksBeforeError": 1,
            "recoverable": True,
            "resumeFrom": 1,
        }
    elif name == "unknown-run":
        yield {
            "type": "error",
            "error": {
                "code": "OUTCOME_UNKNOWN",
                "message": "The export may have been written",
                "suggestion": "Check the export before running it again",
            },
            "chunksBeforeError": 0,
            "recoverable": False,
        }
    elif name == "cut-run":
        yield {"type": "data", "data": "partial", "index": 0, "isLast": False}
    elif name == "slow-run":
        yield {"type": "progress", "progress": 0.1}
        await asyncio.sleep(30)
    elif name == "escape-run":
        yield {
            "type": "data",
            "data": "safe\x1b]0;owned\x07\x1b[2Jtext",
            "index": 0,
            "isLast": True,
        }
        yield {
            "type": "complete",
            "totalChunks": 1,
            "totalDurationMs": 1,
            "reasoning": "\x1b[31mred\x1b[0m",
        }


async def stream(request: Request):
    name = request.path_params["name"]
    if name == "echo-run":
        body = await request.json()
        meta = body.pop("_meta", None)
        echo = {"meta": meta, "args": body, "confirm": request.headers.get("afd-confirm")}
        return StreamingResponse(
            iter(
                [_event({"type": "complete", "totalChunks": 0, "totalDurationMs": 1, "data": echo})]
            ),
            media_type="text/event-stream",
        )
    if name == "missing-run":
        error = {
            "code": "COMMAND_NOT_FOUND",
            "message": "Unknown command missing-run",
            "suggestion": "Run afd-discover",
        }
        return JSONResponse({"success": False, "error": error}, status_code=404)
    args = await request.json()

    async def body():
        async for chunk in _chunks(name, args, request.headers.get("mcp-session-id")):
            yield _event(chunk)

    return StreamingResponse(body(), media_type="text/event-stream")


server = Server("streaming", version="1.0.0", on_list_tools=list_tools)

refusals = {"count": 0}


def locked(app):
    """Serve ``app`` under ``/locked`` too, refusing requests without ``Bearer fresh`` there."""

    async def gate(scope, receive, send):
        path = scope.get("path", "")
        if scope["type"] == "http" and path.startswith("/locked/"):
            if path == "/locked/stats":
                await JSONResponse(refusals)(scope, receive, send)
                return
            if dict(scope["headers"]).get(b"authorization") != b"Bearer fresh":
                refusals["count"] += 1
                response = JSONResponse(
                    {"error": "invalid_token"},
                    status_code=401,
                    headers={"WWW-Authenticate": 'Bearer error="invalid_token"'},
                )
                await response(scope, receive, send)
                return
            scope = {k: v for k, v in scope.items() if k != "raw_path"}
            scope["path"] = path[len("/locked") :]
        await app(scope, receive, send)

    return gate


if __name__ == "__main__":
    app = server.streamable_http_app()
    app.router.routes.append(Route("/stream/{name}", stream, methods=["POST"]))
    app.router.routes.append(
        Route("/tools-list-count", lambda request: JSONResponse(tools_lists), methods=["GET"])
    )
    uvicorn.run(locked(app), host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
