"""Deterministic direct MCP tool-contract evals (``tool_call`` tests).

Runs the real ``MCPClient`` against the local fake server in
``examples/tool-contracts/fake_server.py`` (FastMCP over streamable HTTP on a
loopback port), so structuredContent, JSON text, isError, HTTP 401 and timeout
handling are exercised end to end. Every test also proves the model was never
touched: the LLM factory and ``TestRunner.initialize`` raise if called.
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import re
import socket
import time
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
import yaml

from testmcpy.evals import tool_contract
from testmcpy.evals.tool_contract import (
    BLOCKED,
    ERROR,
    FAIL,
    PASS,
    SKIPPED,
    ToolContractConfigError,
    extract_payload,
    parse_tool_call_test,
    worst_exit_code,
)
from testmcpy.src import test_runner as runner_module
from testmcpy.src.mcp_client import MCPToolResult
from testmcpy.src.test_runner import TestCase, TestRunner

REPO = Path(__file__).resolve().parents[1]
FAKE_SERVER = REPO / "examples/tool-contracts/fake_server.py"
EXAMPLE_SUITE = REPO / "examples/tool-contracts/tool-contracts.yaml"
TOKEN = "fake-bearer-token-for-tests"


def _load_fake_server() -> ModuleType:
    spec = importlib.util.spec_from_file_location("tool_contract_fake_server", FAKE_SERVER)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


fake = _load_fake_server()


@pytest.fixture(scope="module")
def server_url() -> Iterator[str]:
    server, thread, url = fake.start_in_thread()
    yield url
    server.should_exit = True
    thread.join(timeout=5)


@pytest.fixture(scope="module")
def guarded_url() -> Iterator[str]:
    server, thread, url = fake.start_in_thread(TOKEN)
    yield url
    server.should_exit = True
    thread.join(timeout=5)


@pytest.fixture(autouse=True)
def no_model(monkeypatch: pytest.MonkeyPatch) -> None:
    """Any attempt to build or initialize an LLM provider fails the test."""

    def _forbidden(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("an LLM provider was created for a tool_call test")

    async def _forbidden_init(_self: Any) -> None:
        raise AssertionError("TestRunner.initialize() was called for a tool_call test")

    monkeypatch.setattr(runner_module, "create_llm_provider", _forbidden)
    monkeypatch.setattr(TestRunner, "initialize", _forbidden_init)
    fake.CALLS.clear()


def _case(tool: str, expect: list[dict[str, Any]] | None = None, **block: Any) -> TestCase:
    data: dict[str, Any] = {"name": f"{tool}_contract", "tool_call": {"tool": tool, **block}}
    if expect is not None:
        data["expect"] = expect
    return TestCase.from_dict(data)


# Generic stand-in for a five-check baseline: no tool error, two objects, a
# string and a field that must exist.
SERVER_INFO_EXPECT = [
    {"path": "server_summary", "type": "object"},
    {"path": "feature_flags", "type": "object"},
    {"path": "generated_at", "type": "string"},
    {"path": "status", "exists": True},
]


async def _run(url: str, case: TestCase, **kwargs: Any) -> Any:
    runner = TestRunner(model="unused", provider="unused", mcp_url=url, **kwargs)
    try:
        return await runner.run_test(case)
    finally:
        await runner.cleanup()


def _checks(result: Any) -> dict[str, str]:
    return {c["id"]: c["status"] for c in result.contract["checks"]}


# ------------------------------------------------------------------ parsing


def test_parse_minimal_spec() -> None:
    spec = parse_tool_call_test({"name": "t", "tool_call": {"tool": "get_server_info"}})
    assert spec.tool == "get_server_info"
    assert spec.arguments == {}
    assert spec.expect == ()
    assert spec.timeout == tool_contract.DEFAULT_TIMEOUT


def test_test_case_from_dict_marks_tool_call_and_needs_no_llm() -> None:
    case = _case("get_server_info", SERVER_INFO_EXPECT, timeout=5)
    assert case.is_tool_call
    assert not case.requires_llm
    assert case.prompt == ""
    assert case.timeout == 5
    assert [a.op for a in case.tool_call.expect] == ["type", "type", "type", "exists"]
    # Ordinary LLM tests are unaffected.
    llm_case = TestCase.from_dict({"name": "llm", "prompt": "hi"})
    assert llm_case.requires_llm and not llm_case.is_tool_call


@pytest.mark.parametrize(
    "data, message",
    [
        ({"tool_call": {"tool": "x"}, "prompt": "list things"}, "cannot use: prompt"),
        ({"tool_call": {"tool": "x"}, "evaluators": ["execution_successful"]}, "evaluators"),
        ({"tool_call": {"tool": "x"}, "setup": [{"tool": "y"}]}, "setup"),
        ({"tool_call": {"tool": "x", "args": {}}}, "unknown field(s): args"),
        ({"tool_call": {"tool": "get_*"}}, "not a pattern"),
        ({"tool_call": {"tool": " x"}}, "exact tool name"),
        ({"tool_call": {}}, "exact tool name"),
        ({"tool_call": "x"}, "must be an object"),
        ({"tool_call": {"tool": "x", "arguments": [1]}}, "arguments must be an object"),
        ({"tool_call": {"tool": "x", "timeout": 0}}, "timeout"),
        ({"tool_call": {"tool": "x", "timeout": 10_000}}, "timeout"),
        ({"tool_call": {"tool": "x", "timeout": True}}, "timeout"),
        ({"tool_call": {"tool": "x", "allow_destructive": "yes"}}, "allow_destructive"),
        ({"tool_call": {"tool": "x", "permission_error_patterns": ["("]}}, "invalid"),
        ({"tool_call": {"tool": "x"}, "expect": {"path": "a"}}, "expect must be a list"),
        ({"tool_call": {"tool": "x"}, "expect": [{"path": "a"}]}, "exactly one of"),
        ({"tool_call": {"tool": "x"}, "expect": [{"path": "a", "type": "dict"}]}, "type must"),
        ({"tool_call": {"tool": "x"}, "expect": [{"path": "a", "exists": "y"}]}, "boolean"),
        ({"tool_call": {"tool": "x"}, "expect": [{"path": "a", "typ": "string"}]}, "unknown"),
        ({"tool_call": {"tool": "x"}, "expect": [{"type": "string"}]}, "path"),
    ],
)
def test_parse_rejects_invalid_specs(data: dict[str, Any], message: str) -> None:
    with pytest.raises(ToolContractConfigError, match=re.escape(message)):
        TestCase.from_dict({"name": "bad", **data})


def test_example_suite_parses_and_is_tool_call_only() -> None:
    data = yaml.safe_load(EXAMPLE_SUITE.read_text())
    cases = [TestCase.from_dict(t) for t in data["tests"]]
    assert cases and all(c.is_tool_call for c in cases)


@pytest.mark.parametrize(
    "structured, content, expected, source",
    [
        ({"a": 1}, [{"type": "text", "text": '{"a": 2}'}], {"a": 1}, "structuredContent"),
        (None, [{"type": "text", "text": '{"a": 2}'}], {"a": 2}, "json_text"),
        (
            None,
            [{"type": "text", "text": "nope"}, {"type": "text", "text": "[1]"}],
            [1],
            "json_text",
        ),
        (None, [{"type": "text", "text": "nope"}], tool_contract.MISSING, "text"),
        (None, [], tool_contract.MISSING, "none"),
    ],
)
def test_extract_payload(structured: Any, content: Any, expected: Any, source: str) -> None:
    payload, got_source = extract_payload(structured, content)
    assert got_source == source
    assert payload is expected if expected is tool_contract.MISSING else payload == expected


def test_worst_exit_code_ordering() -> None:
    assert worst_exit_code([PASS, PASS]) == 0
    assert worst_exit_code([PASS, BLOCKED]) == 3
    assert worst_exit_code([BLOCKED, FAIL]) == 1
    assert worst_exit_code([FAIL, ERROR, BLOCKED]) == 2


# ------------------------------------------------------- against fake server


@pytest.mark.asyncio
async def test_structured_content_contract_passes_with_one_call(server_url: str) -> None:
    result = await _run(server_url, _case("get_server_info", SERVER_INFO_EXPECT))
    assert result.status == PASS and result.passed
    assert result.score == 1.0
    assert result.contract["payload_source"] == "structuredContent"
    assert result.contract["usage"] == {"tool_calls": 1, "llm_calls": 0}
    assert _checks(result) == {
        "tool.advertised": PASS,
        "tool.no_error": PASS,
        "expect.0": PASS,
        "expect.1": PASS,
        "expect.2": PASS,
        "expect.3": PASS,
    }
    assert fake.CALLS == {"get_server_info": 1}
    assert result.cost == 0.0
    assert result.tool_calls == [{"name": "get_server_info", "arguments": {}}]
    assert result.tool_results[0]["content"]["status"] == "ok"
    # Same evaluation shape every other evaluator produces (UI + storage).
    assert {e["evaluator"] for e in result.evaluations} >= {"tool_contract:tool.no_error"}


@pytest.mark.asyncio
async def test_json_text_contract_passes(server_url: str) -> None:
    case = _case(
        "get_server_info_text",
        [
            {"path": "server_summary.name", "equals": "fake-contract-server"},
            {"path": "feature_flags.search", "type": "boolean"},
        ],
    )
    result = await _run(server_url, case)
    assert result.status == PASS
    assert result.contract["payload_source"] == "json_text"


@pytest.mark.asyncio
async def test_drifted_shape_fails_on_each_broken_assertion(server_url: str) -> None:
    result = await _run(server_url, _case("get_server_info_drifted", SERVER_INFO_EXPECT))
    assert result.status == FAIL and not result.passed
    checks = _checks(result)
    assert checks["tool.no_error"] == PASS
    assert checks["expect.0"] == FAIL  # server_summary is a string
    assert checks["expect.1"] == FAIL  # feature_flags is an array
    assert checks["expect.2"] == FAIL  # generated_at missing
    assert checks["expect.3"] == PASS  # status present
    evidence = result.contract["checks"][2]["evidence"]
    assert evidence["actual_type"] == "string" and evidence["path"] == "server_summary"
    assert result.error is None  # a contract failure is not a run error
    assert 0 < result.score < 1


@pytest.mark.asyncio
async def test_non_json_text_fails_expectations(server_url: str) -> None:
    result = await _run(server_url, _case("get_greeting", [{"path": "status", "exists": True}]))
    assert result.status == FAIL
    assert result.contract["payload_source"] == "text"
    assert "no structuredContent and no JSON text" in result.contract["checks"][-1]["message"]


@pytest.mark.asyncio
async def test_tool_error_is_fail(server_url: str) -> None:
    result = await _run(server_url, _case("get_flaky_status", [{"path": "status", "exists": True}]))
    assert result.status == FAIL
    checks = _checks(result)
    assert checks["tool.no_error"] == FAIL
    assert checks["expect.0"] == SKIPPED
    assert "backend unavailable" in result.reason


@pytest.mark.asyncio
async def test_permission_denied_tool_error_is_blocked_not_fail(server_url: str) -> None:
    result = await _run(server_url, _case("get_restricted_report"))
    assert result.status == BLOCKED and not result.passed
    assert _checks(result)["tool.no_error"] == BLOCKED
    assert result.error and "permission denied" in result.error
    assert fake.CALLS == {"get_restricted_report": 1}


@pytest.mark.asyncio
async def test_custom_permission_patterns(server_url: str) -> None:
    case = _case("get_flaky_status", permission_error_patterns=["backend unavailable"])
    result = await _run(server_url, case)
    assert result.status == BLOCKED


@pytest.mark.asyncio
async def test_rejected_credentials_are_blocked(guarded_url: str) -> None:
    result = await _run(guarded_url, _case("get_server_info", SERVER_INFO_EXPECT))
    assert result.status == BLOCKED
    assert _checks(result)["connect"] == BLOCKED
    assert result.contract["usage"]["tool_calls"] == 0
    assert fake.CALLS == {}


@pytest.mark.asyncio
async def test_test_level_auth_is_used(guarded_url: str) -> None:
    data = {
        "name": "authed",
        "auth": {"type": "bearer", "token": TOKEN},
        "tool_call": {"tool": "get_server_info"},
        "expect": SERVER_INFO_EXPECT,
    }
    result = await _run(guarded_url, TestCase.from_dict(data))
    assert result.status == PASS
    # The bearer token never reaches the serialized result.
    assert TOKEN not in json.dumps(result.to_dict())


@pytest.mark.asyncio
async def test_unadvertised_tool_is_never_called(server_url: str) -> None:
    result = await _run(server_url, _case("get_server_inf", SERVER_INFO_EXPECT))
    assert result.status == FAIL
    assert _checks(result)["tool.advertised"] == FAIL
    assert result.contract["usage"]["tool_calls"] == 0
    assert result.tool_calls == []
    assert fake.CALLS == {}


@pytest.mark.asyncio
async def test_destructive_tool_needs_explicit_opt_in(server_url: str) -> None:
    blocked = await _run(server_url, _case("delete_all_records"))
    assert blocked.status == BLOCKED
    assert _checks(blocked)["tool.safety"] == BLOCKED
    assert fake.CALLS == {}

    allowed = await _run(server_url, _case("delete_all_records", allow_destructive=True))
    assert allowed.status == PASS
    assert fake.CALLS == {"delete_all_records": 1}


@pytest.mark.asyncio
async def test_slow_tool_is_a_timeout_error(server_url: str) -> None:
    case = _case("get_slow_status", arguments={"seconds": 3}, timeout=0.5)
    started = time.monotonic()
    result = await _run(server_url, case)
    assert time.monotonic() - started < 3
    assert result.status == ERROR
    assert "timed out" in result.reason


@pytest.mark.asyncio
async def test_unreachable_server_is_a_transport_error() -> None:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    result = await _run(f"http://127.0.0.1:{port}/mcp", _case("get_server_info", timeout=5))
    assert result.status == ERROR
    assert _checks(result)["connect"] == ERROR


@pytest.mark.asyncio
async def test_run_tests_suite_skips_llm_and_rate_limit_sleeps(
    server_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    real_sleep = asyncio.sleep

    async def _no_sleep(seconds: float, *args: Any) -> Any:
        # asyncio is shared with the server thread, so only the runner's
        # multi-second rate-limit pauses are forbidden.
        if seconds >= 1:
            raise AssertionError(f"slept {seconds}s between deterministic tests")
        return await real_sleep(seconds, *args)

    runner = TestRunner(model="unused", provider="unused", mcp_url=server_url)
    cases = [
        _case("get_server_info", SERVER_INFO_EXPECT),
        _case("get_restricted_report"),
        _case("get_server_info_drifted", SERVER_INFO_EXPECT),
    ]
    monkeypatch.setattr(runner_module.asyncio, "sleep", _no_sleep)
    results = await runner.run_tests(cases)
    assert [r.status for r in results] == [PASS, BLOCKED, FAIL]
    assert sum(fake.CALLS.values()) == 3  # exactly one call per test


@pytest.mark.asyncio
async def test_retry_wrapper_never_retries_tool_calls(server_url: str) -> None:
    runner = TestRunner(model="unused", provider="unused", mcp_url=server_url)
    try:
        result = await runner._run_test_with_retry(_case("get_flaky_status"))
    finally:
        await runner.cleanup()
    assert result.status == FAIL
    assert fake.CALLS == {"get_flaky_status": 1}


# ---------------------------------------------------------- stub client


class _StubClient:
    """Duck-typed MCP client for paths a real server cannot easily produce."""

    def __init__(self, result: MCPToolResult, tools: list[Any] | None = None) -> None:
        self.result = result
        self.tools = tools
        self.calls = 0

    async def list_tools(self) -> list[Any]:
        if self.tools is not None:
            return self.tools
        from testmcpy.src.mcp_client import MCPTool

        return [MCPTool(name="get_server_info", description="", input_schema={})]

    async def call_tool(self, tool_call: Any, timeout: float = 30.0) -> MCPToolResult:
        self.calls += 1
        return self.result


@pytest.mark.asyncio
async def test_registered_secrets_are_redacted_from_results() -> None:
    from testmcpy.scrubber import register_secret, reset_cache

    secret = "sk-test-tool-contract-0123456789abcdef"
    register_secret(secret)
    client = _StubClient(
        MCPToolResult(
            tool_call_id="x",
            content=None,
            structured_content={"status": "ok", "api_key": secret, "note": f"token {secret}"},
        )
    )
    runner = TestRunner(model="unused", provider="unused", mcp_client=client)
    try:
        result = await runner.run_test(
            _case("get_server_info", [{"path": "status", "exists": True}])
        )
        assert result.status == PASS
        assert secret not in json.dumps(result.to_dict())
    finally:
        reset_cache()  # don't leak the registration into other tests


@pytest.mark.asyncio
async def test_http_auth_failure_on_call_is_blocked() -> None:
    client = _StubClient(
        MCPToolResult(
            tool_call_id="x",
            content=None,
            is_error=True,
            error_message="Tool call 'get_server_info' failed: request rejected",
            error_kind="auth",
        )
    )
    runner = TestRunner(model="unused", provider="unused", mcp_client=client)
    result = await runner.run_test(_case("get_server_info"))
    assert result.status == BLOCKED


@pytest.mark.asyncio
async def test_transport_failure_on_call_is_error() -> None:
    client = _StubClient(
        MCPToolResult(
            tool_call_id="x",
            content=None,
            is_error=True,
            error_message="Tool call 'get_server_info' failed: connection reset",
            error_kind="transport",
        )
    )
    runner = TestRunner(model="unused", provider="unused", mcp_client=client)
    result = await runner.run_test(_case("get_server_info"))
    assert result.status == ERROR


@pytest.mark.asyncio
async def test_hung_tool_list_hits_the_budget() -> None:
    class _Hung(_StubClient):
        async def list_tools(self) -> list[Any]:
            await asyncio.sleep(10)
            return []

    client = _Hung(MCPToolResult(tool_call_id="x", content=None))
    runner = TestRunner(model="unused", provider="unused", mcp_client=client)
    result = await runner.run_test(_case("get_server_info", timeout=0.2))
    assert result.status == ERROR
    assert client.calls == 0


@pytest.mark.asyncio
async def test_large_payload_is_truncated_in_stored_result_only() -> None:
    big = {"status": "ok", "rows": ["x" * 100] * 1000}
    client = _StubClient(MCPToolResult(tool_call_id="x", content=None, structured_content=big))
    runner = TestRunner(model="unused", provider="unused", mcp_client=client)
    result = await runner.run_test(_case("get_server_info", [{"path": "rows", "min_length": 1000}]))
    assert result.status == PASS  # assertions saw the full payload
    stored = result.tool_results[0]["content"]
    assert stored["truncated"] is True
    assert len(stored["preview"]) == tool_contract.MAX_STORED_RESULT_CHARS


# ------------------------------------------------------------- UI (websocket)


@pytest.mark.asyncio
async def test_websocket_run_needs_no_model(server_url: str, tmp_path: Path, monkeypatch) -> None:
    from testmcpy.server import run_registry
    from testmcpy.server import websocket as ws_module

    suite = tmp_path / "contracts.yaml"
    suite.write_text(
        yaml.safe_dump(
            {
                "tests": [
                    {
                        "name": "ok",
                        "tool_call": {"tool": "get_server_info"},
                        "expect": SERVER_INFO_EXPECT,
                    },
                    {"name": "denied", "tool_call": {"tool": "get_restricted_report"}},
                ]
            }
        )
    )

    class _Record:
        def __init__(self, **_kwargs: Any) -> None:
            self.run_id = "run-test"
            self.results: list[dict[str, Any]] = []
            self.begin_kwargs: dict[str, Any] = {}

        def begin(self, **kwargs: Any) -> None:
            self.begin_kwargs = kwargs
            records.append(self)

        def append(self, result: dict[str, Any]) -> None:
            self.results.append(result)

        def finish(self, status: str) -> None:
            self.status = status

    class _Config:
        default_provider = None
        default_model = None

        @staticmethod
        def get_mcp_url() -> str:
            return server_url

    records: list[_Record] = []
    monkeypatch.setattr(ws_module, "RunRecord", _Record)
    handle = await run_registry.create_run(kind="single", meta={})
    await ws_module._run_test_command(
        handle, {"test_path": str(suite), "mcp_url": server_url}, _Config()
    )

    assert len(records) == 1, run_registry.buffered_replay(handle)[-5:]
    record = records[0]
    assert record.status == "completed"
    assert record.begin_kwargs["provider"] == "none" and record.begin_kwargs["model"] == "none"
    assert [r["status"] for r in record.results] == [PASS, BLOCKED]
    assert record.results[0]["contract"]["usage"]["llm_calls"] == 0
