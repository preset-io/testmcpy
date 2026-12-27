"""`testmcpy run` with direct tool-contract tests: no model, status exit codes."""

from __future__ import annotations

import importlib.util
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
import yaml
from typer.testing import CliRunner

from testmcpy.cli import app
from testmcpy.src.test_runner import TestRunner

FAKE_SERVER = Path(__file__).resolve().parents[2] / "examples/tool-contracts/fake_server.py"
_spec = importlib.util.spec_from_file_location("cli_tool_contract_fake_server", FAKE_SERVER)
assert _spec and _spec.loader
fake = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fake)

SERVER_INFO_EXPECT = [
    {"path": "server_summary", "type": "object"},
    {"path": "feature_flags", "type": "object"},
    {"path": "generated_at", "type": "string"},
    {"path": "status", "exists": True},
]

runner = CliRunner(env={"NO_COLOR": "1", "TERM": "dumb", "GITHUB_ACTIONS": ""})


@pytest.fixture(scope="module")
def server_url() -> Iterator[str]:
    server, thread, url = fake.start_in_thread()
    yield url
    server.should_exit = True
    thread.join(timeout=5)


@pytest.fixture(autouse=True)
def isolated(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Run from an empty directory with storage there; forbid any model."""
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("TESTMCPY_DB_PATH", str(tmp_path / "storage.db"))

    async def _forbidden_init(_self: Any) -> None:
        raise AssertionError("LLM initialized for a tool-contract suite")

    monkeypatch.setattr(TestRunner, "initialize", _forbidden_init)
    fake.CALLS.clear()


def _suite(tmp_path: Path, tests: list[dict[str, Any]]) -> Path:
    path = tmp_path / "contracts.yaml"
    path.write_text(yaml.safe_dump({"tests": tests}))
    return path


def _invoke(suite: Path, url: str, out: Path) -> Any:
    return runner.invoke(
        app, ["run", str(suite), "--mcp-url", url, "--output", str(out)], catch_exceptions=False
    )


def test_passing_contract_exits_zero(tmp_path: Path, server_url: str) -> None:
    suite = _suite(
        tmp_path,
        [{"name": "info", "tool_call": {"tool": "get_server_info"}, "expect": SERVER_INFO_EXPECT}],
    )
    out = tmp_path / "report.json"
    result = _invoke(suite, server_url, out)
    assert result.exit_code == 0, result.stdout
    report = json.loads(out.read_text())
    (only,) = report["results"]
    assert only["status"] == "PASS"
    assert only["contract"]["schema"] == "testmcpy.io/tool-contract-result/v1"
    assert only["contract"]["usage"] == {"tool_calls": 1, "llm_calls": 0}
    assert "Direct tool call (no LLM)" in result.stdout


@pytest.mark.parametrize(
    "tests, code, statuses",
    [
        ([{"name": "denied", "tool_call": {"tool": "get_restricted_report"}}], 3, ["BLOCKED"]),
        (
            [
                {"name": "denied", "tool_call": {"tool": "get_restricted_report"}},
                {
                    "name": "drift",
                    "tool_call": {"tool": "get_server_info_drifted"},
                    "expect": SERVER_INFO_EXPECT,
                },
            ],
            1,
            ["BLOCKED", "FAIL"],
        ),
    ],
)
def test_worst_status_sets_the_exit_code(
    tmp_path: Path,
    server_url: str,
    tests: list[dict[str, Any]],
    code: int,
    statuses: list[str],
) -> None:
    out = tmp_path / "report.json"
    result = _invoke(_suite(tmp_path, tests), server_url, out)
    assert result.exit_code == code, result.stdout
    assert [r["status"] for r in json.loads(out.read_text())["results"]] == statuses


def test_unreachable_server_exits_two(tmp_path: Path) -> None:
    import socket

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    suite = _suite(
        tmp_path, [{"name": "info", "tool_call": {"tool": "get_server_info", "timeout": 5}}]
    )
    out = tmp_path / "report.json"
    result = _invoke(suite, f"http://127.0.0.1:{port}/mcp", out)
    assert result.exit_code == 2, result.stdout
    assert json.loads(out.read_text())["results"][0]["status"] == "ERROR"


def test_dry_run_lists_tool_calls_without_calling(tmp_path: Path, server_url: str) -> None:
    suite = _suite(tmp_path, [{"name": "info", "tool_call": {"tool": "get_server_info"}}])
    result = runner.invoke(app, ["run", str(suite), "--mcp-url", server_url, "--dry-run"])
    assert result.exit_code == 0, result.stdout
    assert "direct tool call get_server_info({}) (no LLM)" in result.stdout
    assert fake.CALLS == {}
