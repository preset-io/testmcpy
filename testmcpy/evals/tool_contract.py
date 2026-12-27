"""Deterministic direct MCP tool contract evals (zero LLM calls).

A test case with a ``tool_call`` block skips the model entirely: testmcpy calls
the named tool once with the declared arguments and checks the result against
declarative ``expect`` assertions. Example::

    tests:
      - name: server_info_contract
        tool_call:
          tool: get_server_info        # exact name, never guessed
          arguments: {}
          timeout: 15                  # seconds, per MCP operation
        expect:
          - path: summary
            type: object
          - path: generated_at
            type: string
          - path: status
            exists: true

Statuses (worst wins, in this order): ``ERROR`` (transport failure, timeout,
time budget exhausted), ``FAIL`` (tool not advertised, tool returned
isError, an assertion did not hold), ``BLOCKED`` (the server denied
permission, or the tool is annotated destructive and the test did not opt in),
``PASS`` (the call succeeded and every assertion held).

Bounds: one ``tools/list`` (served from the client cache when warm) and exactly
one ``tools/call`` per test; each operation has the test timeout and the whole
test has a hard budget of ``3 * timeout + 5`` seconds. The client may repeat a
call once after an OAuth token refresh on HTTP 401; nothing else retries.
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from testmcpy.evals.json_assertions import (
    MISSING,
    Assertion,
    evaluate_assertion,
    parse_assertion,
)

RESULT_SCHEMA = "testmcpy.io/tool-contract-result/v1"

PASS = "PASS"
FAIL = "FAIL"
BLOCKED = "BLOCKED"
ERROR = "ERROR"
SKIPPED = "SKIPPED"

# Worst first. A FAIL or ERROR seen before a block must not be hidden by it.
_SEVERITY = (ERROR, FAIL, BLOCKED)
# Process exit codes, aligned with the gateway smoke lane.
EXIT_CODES = {PASS: 0, FAIL: 1, ERROR: 2, BLOCKED: 3}

DEFAULT_TIMEOUT = 30.0
MAX_TIMEOUT = 300.0
# Tool output kept in the result for display. Assertions always see the full
# payload; only the stored copy is truncated.
MAX_STORED_RESULT_CHARS = 20_000

# Tool-error text that means "the server refused this caller", not "the tool
# is broken". Matched case-insensitively against the tool's error message.
DEFAULT_PERMISSION_PATTERNS = (
    r"permission denied",
    r"insufficient (?:permissions?|privileges?|scopes?)",
    r"not (?:authorized|permitted|allowed)",
    r"unauthori[sz]ed",
    r"forbidden",
    r"access denied",
    r"\b40[13]\b",
)

# Test-level keys that make no sense for a direct tool call. Rejected so a
# test can never silently fall back to (or additionally invoke) a model.
_INCOMPATIBLE_KEYS = (
    "prompt",
    "evaluators",
    "steps",
    "load_test",
    "auth_only",
    "setup",
    "teardown",
    "expected_tools",
    "include_tools",
    "exclude_tools",
    "system_prompt",
)
_SPEC_KEYS = {"tool", "arguments", "timeout", "allow_destructive", "permission_error_patterns"}


class ToolContractConfigError(ValueError):
    """A ``tool_call`` test is malformed. Raised while loading the suite."""


@dataclass(frozen=True)
class ToolCallSpec:
    tool: str
    arguments: dict[str, Any] = field(default_factory=dict)
    expect: tuple[Assertion, ...] = ()
    timeout: float = DEFAULT_TIMEOUT
    allow_destructive: bool = False
    permission_error_patterns: tuple[str, ...] = DEFAULT_PERMISSION_PATTERNS

    @property
    def budget_seconds(self) -> float:
        """Hard wall-clock cap for the whole test (connect + list + call)."""
        return self.timeout * 3 + 5

    def describe(self) -> str:
        return f"{self.tool}({json.dumps(self.arguments, sort_keys=True, default=str)})"


def parse_tool_call_test(data: Mapping[str, Any]) -> ToolCallSpec:
    """Validate a test dict that has a ``tool_call`` block."""
    name = data.get("name", "<unnamed>")
    where = f"test {name!r}"
    clash = [key for key in _INCOMPATIBLE_KEYS if data.get(key) not in (None, False, "", [], {})]
    if clash:
        raise ToolContractConfigError(
            f"{where}: tool_call tests run without a model and cannot use: {', '.join(clash)}"
        )
    block = data.get("tool_call")
    if not isinstance(block, Mapping):
        raise ToolContractConfigError(f"{where}: tool_call must be an object")
    unknown = sorted(set(map(str, block)) - _SPEC_KEYS)
    if unknown:
        raise ToolContractConfigError(
            f"{where}: tool_call contains unknown field(s): {', '.join(unknown)}"
        )
    tool = block.get("tool")
    if not isinstance(tool, str) or not tool.strip() or tool != tool.strip():
        raise ToolContractConfigError(f"{where}: tool_call.tool must be an exact tool name")
    if any(ch in tool for ch in "*?[]"):
        raise ToolContractConfigError(
            f"{where}: tool_call.tool must be an exact tool name, not a pattern"
        )
    arguments = block.get("arguments", {})
    if arguments is None:
        arguments = {}
    if not isinstance(arguments, Mapping):
        raise ToolContractConfigError(f"{where}: tool_call.arguments must be an object")
    timeout = block.get("timeout", data.get("timeout", DEFAULT_TIMEOUT))
    if (
        isinstance(timeout, bool)
        or not isinstance(timeout, (int, float))
        or not 0 < timeout <= MAX_TIMEOUT
    ):
        raise ToolContractConfigError(
            f"{where}: tool_call.timeout must be a number in (0, {MAX_TIMEOUT:g}]"
        )
    allow_destructive = block.get("allow_destructive", False)
    if not isinstance(allow_destructive, bool):
        raise ToolContractConfigError(f"{where}: tool_call.allow_destructive must be a boolean")
    patterns = block.get("permission_error_patterns")
    if patterns is None:
        pattern_tuple = DEFAULT_PERMISSION_PATTERNS
    else:
        if not isinstance(patterns, list) or not all(isinstance(p, str) and p for p in patterns):
            raise ToolContractConfigError(
                f"{where}: tool_call.permission_error_patterns must be a list of strings"
            )
        for pattern in patterns:
            try:
                re.compile(pattern)
            except re.error as exc:
                raise ToolContractConfigError(
                    f"{where}: invalid permission_error_patterns entry {pattern!r}: {exc}"
                ) from None
        pattern_tuple = tuple(patterns)
    expect_raw = data.get("expect", [])
    if expect_raw is None:
        expect_raw = []
    if not isinstance(expect_raw, list):
        raise ToolContractConfigError(f"{where}: expect must be a list")
    expect = tuple(
        parse_assertion(item, f"{where}: expect[{index}]", ToolContractConfigError)
        for index, item in enumerate(expect_raw)
    )
    return ToolCallSpec(
        tool=tool,
        arguments=dict(arguments),
        expect=expect,
        timeout=float(timeout),
        allow_destructive=allow_destructive,
        permission_error_patterns=pattern_tuple,
    )


# --------------------------------------------------------------------- run


@dataclass
class ContractCheck:
    id: str
    status: str
    message: str
    evidence: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "status": self.status,
            "message": self.message,
            "evidence": self.evidence,
        }

    def to_evaluation(self) -> dict[str, Any]:
        """The shape every other testmcpy evaluator produces (UI/storage)."""
        passed = self.status == PASS
        return {
            "evaluator": f"tool_contract:{self.id}",
            "passed": passed,
            "score": 1.0 if passed else 0.0,
            "reason": f"[{self.status}] {self.message}",
            "details": {"status": self.status, **self.evidence},
        }


@dataclass
class ContractOutcome:
    spec: ToolCallSpec
    checks: list[ContractCheck] = field(default_factory=list)
    duration_ms: int = 0
    tool_calls_made: int = 0
    payload_source: str | None = None
    stored_result: Any = None
    tool_error: str | None = None

    @property
    def status(self) -> str:
        statuses = [c.status for c in self.checks]
        for status in _SEVERITY:
            if status in statuses:
                return status
        return PASS if statuses else ERROR

    @property
    def exit_code(self) -> int:
        return EXIT_CODES[self.status]

    @property
    def reason(self) -> str:
        for check in self.checks:
            if check.status in _SEVERITY:
                return f"{check.status}: {check.message} ({check.id})"
        return "tool call succeeded and all expectations held"

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": RESULT_SCHEMA,
            "status": self.status,
            "exit_code": self.exit_code,
            "reason": self.reason,
            "tool": self.spec.tool,
            "arguments": self.spec.arguments,
            "payload_source": self.payload_source,
            "duration_ms": self.duration_ms,
            "checks": [c.to_dict() for c in self.checks],
            "limits": {
                "per_operation_timeout_s": self.spec.timeout,
                "budget_s": self.spec.budget_seconds,
                "max_tool_calls": 1,
            },
            # Constants by construction: this path has no model client.
            "usage": {"tool_calls": self.tool_calls_made, "llm_calls": 0},
        }


def _content_blocks(content: Any) -> list[tuple[str | None, Any]]:
    blocks: list[tuple[str | None, Any]] = []
    if not isinstance(content, list):
        return blocks
    for block in content:
        if isinstance(block, Mapping):
            blocks.append((block.get("type"), block.get("text")))
        else:
            blocks.append((getattr(block, "type", None), getattr(block, "text", None)))
    return blocks


def extract_payload(structured_content: Any, content: Any) -> tuple[Any, str]:
    """Return ``(payload, source)``: structuredContent first, else JSON text.

    ``source`` is ``structuredContent``, ``json_text``, ``text`` (text that is
    not JSON; payload is MISSING) or ``none``.
    """
    if isinstance(structured_content, (dict, list)):
        return structured_content, "structuredContent"
    texts = [text for kind, text in _content_blocks(content) if kind == "text"]
    for text in texts:
        if isinstance(text, str):
            try:
                return json.loads(text), "json_text"
            except json.JSONDecodeError:
                continue
    return MISSING, "text" if texts else "none"


def _stored(payload: Any, content: Any) -> Any:
    value = payload
    if value is MISSING:
        value = [text for kind, text in _content_blocks(content) if kind == "text"]
    text = json.dumps(value, default=str)
    if len(text) <= MAX_STORED_RESULT_CHARS:
        return value
    return {
        "truncated": True,
        "original_chars": len(text),
        "preview": text[:MAX_STORED_RESULT_CHARS],
    }


def _clip(text: str, limit: int = 240) -> str:
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def is_permission_error(message: str | None, patterns: tuple[str, ...]) -> bool:
    if not message:
        return False
    return any(re.search(p, message, re.IGNORECASE) for p in patterns)


def _destructive(annotations: Mapping[str, Any] | None) -> bool:
    if not annotations:
        return False
    if annotations.get("destructiveHint") is True:
        return True
    # Per the MCP spec destructiveHint defaults to true for non-read-only tools.
    return annotations.get("readOnlyHint") is False and annotations.get("destructiveHint") is None


def _skip_expectations(outcome: ContractOutcome, why: str) -> None:
    for index, assertion in enumerate(outcome.spec.expect):
        outcome.checks.append(
            ContractCheck(
                f"expect.{index}",
                SKIPPED,
                f"not evaluated: {why}",
                {"path": assertion.path, "op": assertion.op},
            )
        )


async def _run(client: Any, spec: ToolCallSpec, outcome: ContractOutcome) -> None:
    from testmcpy.src.mcp_client import MCPToolCall

    # 1. Exact-name advertisement. No fuzzy matching, no gateway guessing: a
    #    tool that is not advertised under this exact name is never called.
    try:
        tools = await asyncio.wait_for(client.list_tools(), timeout=spec.timeout)
    except (asyncio.TimeoutError, TimeoutError):
        outcome.checks.append(
            ContractCheck("tool.advertised", ERROR, f"tools/list timed out after {spec.timeout:g}s")
        )
        _skip_expectations(outcome, "tool list unavailable")
        return
    except Exception as exc:  # noqa: BLE001 - classified below
        from testmcpy.src.mcp_client import _is_auth_failure

        status = BLOCKED if _is_auth_failure(exc) else ERROR
        outcome.checks.append(
            ContractCheck("tool.advertised", status, f"tools/list failed: {type(exc).__name__}")
        )
        _skip_expectations(outcome, "tool list unavailable")
        return
    advertised = next((t for t in tools if getattr(t, "name", None) == spec.tool), None)
    if advertised is None:
        outcome.checks.append(
            ContractCheck(
                "tool.advertised",
                FAIL,
                f"tool {spec.tool!r} is not advertised by the server; no call was made",
                {"advertised_tools": len(tools)},
            )
        )
        _skip_expectations(outcome, "tool not advertised")
        return
    outcome.checks.append(ContractCheck("tool.advertised", PASS, "tool is advertised"))

    # 2. Safety: a tool annotated destructive needs an explicit opt-in.
    annotations = getattr(advertised, "annotations", None)
    if _destructive(annotations) and not spec.allow_destructive:
        outcome.checks.append(
            ContractCheck(
                "tool.safety",
                BLOCKED,
                "tool is annotated destructive/not read-only; set "
                "tool_call.allow_destructive: true to call it. No call was made",
                {"annotations": dict(annotations or {})},
            )
        )
        _skip_expectations(outcome, "destructive tool not opted in")
        return

    # 3. Exactly one call.
    outcome.tool_calls_made = 1
    result = await client.call_tool(
        MCPToolCall(name=spec.tool, arguments=spec.arguments, id="tool_contract"),
        timeout=spec.timeout,
    )
    if result.is_error:
        kind = getattr(result, "error_kind", None)
        message = result.error_message or "tool returned an error"
        outcome.tool_error = message
        if kind == "auth" or (
            kind in (None, "tool") and is_permission_error(message, spec.permission_error_patterns)
        ):
            status, label = BLOCKED, "permission denied"
        elif kind in ("timeout", "transport"):
            status, label = ERROR, "transport error" if kind == "transport" else "timed out"
        else:
            status, label = FAIL, "tool reported an error (isError)"
        outcome.checks.append(
            ContractCheck(
                "tool.no_error",
                status,
                f"{label}: {_clip(message)}",
                {"error_kind": kind or "unknown"},
            )
        )
        _skip_expectations(outcome, "tool call did not succeed")
        return
    outcome.checks.append(ContractCheck("tool.no_error", PASS, "tool returned without error"))

    # 4. Deterministic assertions on the payload.
    payload, source = extract_payload(
        getattr(result, "structured_content", None), getattr(result, "content", None)
    )
    outcome.payload_source = source
    outcome.stored_result = _stored(payload, getattr(result, "content", None))
    for index, assertion in enumerate(spec.expect):
        if payload is MISSING:
            outcome.checks.append(
                ContractCheck(
                    f"expect.{index}",
                    FAIL,
                    f"{assertion.path}: tool result has no structuredContent and no JSON text",
                    {"path": assertion.path, "op": assertion.op, "payload_source": source},
                )
            )
            continue
        ok, message, evidence = evaluate_assertion(payload, assertion)
        outcome.checks.append(
            ContractCheck(f"expect.{index}", PASS if ok else FAIL, message, evidence)
        )


async def run_tool_contract(client: Any, spec: ToolCallSpec) -> ContractOutcome:
    """Run one contract against an initialized MCP client. Never raises."""
    outcome = ContractOutcome(spec=spec)
    started = time.monotonic()
    try:
        await asyncio.wait_for(_run(client, spec, outcome), timeout=spec.budget_seconds)
    except (asyncio.TimeoutError, TimeoutError):
        outcome.checks.append(
            ContractCheck("budget", ERROR, f"time budget of {spec.budget_seconds:g}s exhausted")
        )
    except Exception as exc:  # noqa: BLE001 - reported, never raised
        outcome.checks.append(
            ContractCheck("runner", ERROR, f"unexpected error: {type(exc).__name__}: {exc}")
        )
    outcome.duration_ms = int((time.monotonic() - started) * 1000)
    return outcome


def connection_outcome(spec: ToolCallSpec, exc: BaseException, duration_ms: int) -> ContractOutcome:
    """Outcome for a test whose MCP connection could not be established."""
    from testmcpy.src.mcp_client import _is_auth_failure

    outcome = ContractOutcome(spec=spec, duration_ms=duration_ms)
    if _is_auth_failure(exc):
        status, label = BLOCKED, "MCP server rejected the credentials"
    else:
        status, label = ERROR, "could not connect to the MCP server"
    outcome.checks.append(ContractCheck("connect", status, f"{label}: {_clip(str(exc))}"))
    _skip_expectations(outcome, "not connected")
    return outcome


def worst_exit_code(statuses: list[str]) -> int:
    """Exit code for a run: worst status wins (ERROR > FAIL > BLOCKED > PASS)."""
    for status in _SEVERITY:
        if status in statuses:
            return EXIT_CODES[status]
    return 0
