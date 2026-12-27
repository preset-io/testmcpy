"""A small local MCP server for trying (and testing) direct tool-contract evals.

Run it, then point ``testmcpy run`` at it::

    python examples/tool-contracts/fake_server.py            # http://127.0.0.1:8765/mcp
    python examples/tool-contracts/fake_server.py --token example-token   # require a bearer token

    testmcpy run examples/tool-contracts/tool-contracts.yaml \\
        --mcp-url http://127.0.0.1:8765/mcp

Every tool is fake and returns canned data. ``CALLS`` counts invocations per
tool so tests can prove how many calls a run made.
"""

from __future__ import annotations

import argparse
import asyncio
import json
from collections import Counter
from typing import Any

from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from mcp.types import TextContent, ToolAnnotations

CALLS: Counter[str] = Counter()

mcp = FastMCP("fake-contract-server")


def _server_info() -> dict[str, Any]:
    return {
        "server_summary": {"name": "fake-contract-server", "version": "1.2.3"},
        "feature_flags": {"search": True, "export": False},
        "generated_at": "2026-01-01T00:00:00Z",
        "status": "ok",
    }


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True))
def get_server_info() -> dict[str, Any]:
    """Server summary, returned as structuredContent (and mirrored JSON text)."""
    CALLS["get_server_info"] += 1
    return _server_info()


@mcp.tool(output_schema=None)
def get_server_info_text() -> list[TextContent]:
    """The same summary, but only as a JSON text block (no structuredContent)."""
    CALLS["get_server_info_text"] += 1
    return [TextContent(type="text", text=json.dumps(_server_info()))]


@mcp.tool()
def get_server_info_drifted() -> dict[str, Any]:
    """A summary whose shape has drifted: wrong types and a missing field."""
    CALLS["get_server_info_drifted"] += 1
    return {"server_summary": "fake-contract-server", "feature_flags": ["search"], "status": "ok"}


@mcp.tool(output_schema=None)
def get_greeting() -> str:
    """Plain, non-JSON text."""
    CALLS["get_greeting"] += 1
    return "hello"


@mcp.tool()
def get_restricted_report() -> dict[str, Any]:
    """Always denied: models a caller without access."""
    CALLS["get_restricted_report"] += 1
    raise ToolError("Permission denied: caller lacks access to this report")


@mcp.tool()
def get_flaky_status() -> dict[str, Any]:
    """Always fails with a non-permission tool error."""
    CALLS["get_flaky_status"] += 1
    raise ToolError("backend unavailable")


@mcp.tool()
async def get_slow_status(seconds: float = 5.0) -> dict[str, Any]:
    """Sleeps before answering, to exercise timeouts."""
    CALLS["get_slow_status"] += 1
    await asyncio.sleep(seconds)
    return {"status": "ok"}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True))
def delete_all_records() -> dict[str, Any]:
    """Destructive by annotation. A contract must never call it without opting in."""
    CALLS["delete_all_records"] += 1
    return {"deleted": 0}


def build_app(token: str | None = None) -> Any:
    """ASGI app; when ``token`` is set every request needs ``Bearer <token>``."""
    app = mcp.http_app(path="/mcp")
    if token is None:
        return app

    from starlette.responses import JSONResponse

    async def guarded(scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] == "http":
            headers = dict(scope.get("headers") or [])
            if headers.get(b"authorization") != f"Bearer {token}".encode():
                response = JSONResponse({"error": "unauthorized"}, status_code=401)
                await response(scope, receive, send)
                return
        await app(scope, receive, send)

    # Lifespan events pass straight through to the FastMCP app.
    return guarded


def start_in_thread(token: str | None = None) -> tuple[Any, Any, str]:
    """Serve on a free loopback port in a daemon thread (used by the tests).

    Returns ``(server, thread, url)``; stop with ``server.should_exit = True``.
    """
    import socket
    import threading
    import time

    import uvicorn

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    server = uvicorn.Server(
        uvicorn.Config(build_app(token), host="127.0.0.1", port=port, log_level="error")
    )
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        if time.monotonic() > deadline or not thread.is_alive():
            raise RuntimeError("fake MCP server did not start")
        time.sleep(0.02)
    return server, thread, f"http://127.0.0.1:{port}/mcp"


def main() -> None:
    import uvicorn

    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--token", default=None, help="require this bearer token")
    args = parser.parse_args()
    uvicorn.run(build_app(args.token), host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
