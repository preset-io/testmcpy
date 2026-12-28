"""Tool contracts run with a caller-supplied client and no heavy imports.

``run_tool_contract`` must work when the caller brings its own lightweight MCP
client: it may not import ``testmcpy.src.mcp_client``, FastMCP, the ``mcp``
SDK or any LLM provider. The scenarios run in a fresh interpreter whose
import system refuses those modules, so a stray import fails loudly instead
of being hidden by modules other tests already loaded.
"""

from __future__ import annotations

import json
import subprocess
import sys
import textwrap
from typing import Any

import httpx

from testmcpy.evals import tool_contract
from testmcpy.evals.tool_contract import BLOCKED, ERROR, ToolCallSpec, connection_outcome
from testmcpy.src import mcp_client, mcp_primitives

_CHILD = textwrap.dedent(
    r'''
    import asyncio
    import importlib.abc
    import json
    import sys

    FORBIDDEN = (
        "fastmcp",
        "mcp",
        "anthropic",
        "openai",
        "ollama",
        "claude_agent_sdk",
        "litellm",
        "testmcpy.src.mcp_client",
        "testmcpy.src.llm_integration",
        "testmcpy.src.test_runner",
    )


    def _forbidden(name):
        return any(name == f or name.startswith(f + ".") for f in FORBIDDEN)


    class _Block(importlib.abc.MetaPathFinder):
        def find_spec(self, name, path=None, target=None):
            if _forbidden(name):
                raise ImportError(f"forbidden heavy import: {name}")
            return None


    already = sorted(m for m in sys.modules if _forbidden(m))
    assert not already, already
    sys.meta_path.insert(0, _Block())

    import httpx

    from testmcpy.evals.tool_contract import parse_tool_call_test, run_tool_contract


    class Group(Exception):
        """Stand-in for a task-group ExceptionGroup (Python 3.10 has none)."""

        def __init__(self, message, exceptions):
            super().__init__(message)
            self.exceptions = exceptions


    class Tool:
        def __init__(self, name, annotations=None):
            self.name = name
            self.annotations = annotations


    class Result:
        def __init__(self, structured=None, content=None, is_error=False,
                     error_message=None, error_kind=None):
            self.structured_content = structured
            self.content = content
            self.is_error = is_error
            self.error_message = error_message
            self.error_kind = error_kind


    class Client:
        def __init__(self, result=None, tools=None, list_error=None):
            self.result = result
            self.tools = tools if tools is not None else [Tool("get_info")]
            self.list_error = list_error
            self.calls = []

        async def list_tools(self):
            if self.list_error is not None:
                raise self.list_error
            return self.tools

        async def call_tool(self, tool_call, timeout=30.0):
            self.calls.append(
                (type(tool_call).__module__, tool_call.name, tool_call.arguments, tool_call.id)
            )
            return self.result


    def spec(expect=None, **block):
        data = {"name": "t", "tool_call": {"tool": "get_info", **block}}
        if expect is not None:
            data["expect"] = expect
        return parse_tool_call_test(data)


    request = httpx.Request("POST", "http://127.0.0.1:1/mcp")
    forbidden_403 = httpx.HTTPStatusError(
        "rejected", request=request, response=httpx.Response(403, request=request)
    )

    SCENARIOS = {
        "success": (
            Client(Result(structured={"status": "ok", "items": [1, 2]})),
            spec([{"path": "status", "equals": "ok"}, {"path": "items", "min_length": 2}],
                 arguments={"limit": 2}),
        ),
        "success_json_text": (
            Client(Result(content=[{"type": "text", "text": '{"status": "ok"}'}])),
            spec([{"path": "status", "equals": "ok"}]),
        ),
        "assertion_fail": (
            Client(Result(structured={"status": "degraded"})),
            spec([{"path": "status", "equals": "ok"}]),
        ),
        "tool_error": (
            Client(Result(is_error=True, error_message="division by zero", error_kind="tool")),
            spec(),
        ),
        "transport_error": (
            Client(Result(is_error=True, error_message="connection reset",
                          error_kind="transport")),
            spec(),
        ),
        "permission_text": (
            Client(Result(is_error=True, error_message="Permission denied for this resource",
                          error_kind="tool")),
            spec(),
        ),
        "permission_auth_kind": (
            Client(Result(is_error=True, error_message="request rejected", error_kind="auth")),
            spec(),
        ),
        "list_tools_http_403": (Client(list_error=forbidden_403), spec()),
        "list_tools_wrapped_403": (
            Client(list_error=Group("task group", [RuntimeError("x"), forbidden_403])),
            spec(),
        ),
        "list_tools_other_failure": (Client(list_error=OSError("connection refused")), spec()),
        "destructive_not_opted_in": (
            Client(Result(structured={}), tools=[Tool("get_info", {"destructiveHint": True})]),
            spec(),
        ),
        "not_advertised": (Client(Result(structured={}), tools=[Tool("other")]), spec()),
    }


    async def main():
        out = {}
        for name, (client, s) in SCENARIOS.items():
            outcome = await run_tool_contract(client, s)
            out[name] = {
                "status": outcome.status,
                "checks": {c.id: c.status for c in outcome.checks},
                "calls": client.calls,
                "result": outcome.to_dict(),
            }
        loaded = sorted(m for m in sys.modules if _forbidden(m))
        print(json.dumps({"scenarios": out, "loaded": loaded}))


    asyncio.run(main())
    '''
)


def _run_child() -> dict[str, Any]:
    proc = subprocess.run(
        [sys.executable, "-c", _CHILD],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    data: dict[str, Any] = json.loads(proc.stdout.strip().splitlines()[-1])
    return data


def test_supplied_client_runs_contracts_without_heavy_imports() -> None:
    data = _run_child()
    assert data["loaded"] == []
    s = data["scenarios"]

    assert s["success"]["status"] == "PASS"
    assert s["success"]["checks"] == {
        "tool.advertised": "PASS",
        "tool.no_error": "PASS",
        "expect.0": "PASS",
        "expect.1": "PASS",
    }
    # Exactly one call, built from the dependency-light MCPToolCall.
    assert s["success"]["calls"] == [
        ["testmcpy.src.mcp_primitives", "get_info", {"limit": 2}, "tool_contract"]
    ]
    assert s["success_json_text"]["status"] == "PASS"

    assert s["assertion_fail"]["status"] == "FAIL"
    assert s["tool_error"]["status"] == "FAIL"
    assert s["transport_error"]["status"] == "ERROR"

    assert s["permission_text"]["status"] == "BLOCKED"
    assert s["permission_auth_kind"]["status"] == "BLOCKED"
    assert s["list_tools_http_403"]["status"] == "BLOCKED"
    assert s["list_tools_wrapped_403"]["status"] == "BLOCKED"
    assert s["list_tools_other_failure"]["status"] == "ERROR"

    # Safety gates still refuse before any call is made.
    assert s["destructive_not_opted_in"]["status"] == "BLOCKED"
    assert s["destructive_not_opted_in"]["calls"] == []
    assert s["not_advertised"]["status"] == "FAIL"
    assert s["not_advertised"]["calls"] == []


def test_mcp_client_reexports_the_same_objects() -> None:
    assert mcp_client.MCPToolCall is mcp_primitives.MCPToolCall
    assert mcp_client._is_auth_failure is mcp_primitives._is_auth_failure
    assert mcp_client._AUTH_STATUS_CODES == (401, 403)
    # The runner uses the very objects the client exports.
    assert vars(tool_contract)["MCPToolCall"] is mcp_client.MCPToolCall
    assert vars(tool_contract)["_is_auth_failure"] is mcp_client._is_auth_failure


class _Group(Exception):
    """Stand-in for a task-group ExceptionGroup (Python 3.10 has none)."""

    def __init__(self, message: str, exceptions: list[BaseException]) -> None:
        super().__init__(message)
        self.exceptions = exceptions


def _status_error(code: int) -> httpx.HTTPStatusError:
    request = httpx.Request("GET", "http://127.0.0.1:1/")
    return httpx.HTTPStatusError(
        "status", request=request, response=httpx.Response(code, request=request)
    )


def test_auth_classification_is_unchanged() -> None:
    is_auth = mcp_primitives._is_auth_failure
    assert is_auth(_status_error(401))
    assert is_auth(_status_error(403))
    assert not is_auth(_status_error(404))
    assert not is_auth(_status_error(500))
    assert is_auth(RuntimeError("Client error '403 Forbidden' for url"))
    assert not is_auth(RuntimeError("connection refused"))
    wrapped = RuntimeError("outer")
    wrapped.__cause__ = _Group("g", [ValueError("x"), _status_error(401)])
    assert is_auth(wrapped)
    # Cycles terminate.
    a, b = RuntimeError("a"), RuntimeError("b")
    a.__context__, b.__context__ = b, a
    assert not is_auth(a)


def test_connection_outcome_still_classifies_auth() -> None:
    spec = ToolCallSpec(tool="get_info")
    assert connection_outcome(spec, _status_error(401), 5).status == BLOCKED
    assert connection_outcome(spec, OSError("connection refused"), 5).status == ERROR
