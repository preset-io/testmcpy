"""Deterministic JSON-path assertions over an MCP tool result payload.

Shared by the gateway smoke lane (``testmcpy.gateway_smoke``) and the direct
tool-contract evals (``testmcpy.evals.tool_contract``). Pure functions only: no
I/O, no LLM, no network.

An assertion names a dot path into the payload (``a.b.0.c``; integer segments
index arrays) and exactly one operation:

``exists``      bool, the path is (or is not) present
``type``        JSON type name (``number`` also accepts integers)
``equals``      deep JSON equality (``1 == 1.0``; ``True`` is not ``1``)
``contains``    array membership, or substring for strings
``min_length``  minimum length of an array, string or object
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

ASSERTION_OPS = ("equals", "exists", "type", "contains", "min_length")
JSON_TYPES = ("string", "number", "integer", "boolean", "object", "array", "null")

MISSING: Any = object()


@dataclass(frozen=True)
class Assertion:
    path: str
    op: str
    expected: Any = None

    def to_dict(self) -> dict[str, Any]:
        return {"path": self.path, self.op: self.expected}


def walk(payload: Any, path: str) -> Any:
    """Resolve a dot path, or return :data:`MISSING`."""
    node = payload
    for part in path.split("."):
        if isinstance(node, Mapping) and part in node:
            node = node[part]
        elif isinstance(node, list) and part.isdigit() and int(part) < len(node):
            node = node[int(part)]
        else:
            return MISSING
    return node


def json_type(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int):
        return "integer"
    if isinstance(value, float):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    return "object"


def same(actual: Any, expected: Any) -> bool:
    numeric = (int, float)
    if (
        isinstance(actual, numeric)
        and isinstance(expected, numeric)
        and not isinstance(actual, bool)
        and not isinstance(expected, bool)
    ):
        return bool(actual == expected)
    return json.dumps(actual, sort_keys=True) == json.dumps(expected, sort_keys=True)


def snippet(value: Any, limit: int = 80) -> str:
    text = json.dumps(value, sort_keys=True, default=str)
    return text if len(text) <= limit else text[: limit - 1] + "…"


def evaluate_assertion(payload: Any, assertion: Assertion) -> tuple[bool, str, dict[str, Any]]:
    """Return ``(passed, message, evidence)``.

    Evidence carries the path, operation, presence and actual JSON type. The
    actual value is included (as a short snippet) only when the check fails.
    """
    actual = walk(payload, assertion.path)
    present = actual is not MISSING
    evidence: dict[str, Any] = {"path": assertion.path, "op": assertion.op, "present": present}
    op, expected = assertion.op, assertion.expected
    if op == "exists":
        ok = present == expected
        return ok, f"{assertion.path} exists={present}; expected {expected}", evidence
    if not present:
        return False, f"{assertion.path} is absent", evidence
    evidence["actual_type"] = json_type(actual)
    if op == "type":
        ok = json_type(actual) == expected or (
            expected == "number" and json_type(actual) == "integer"
        )
    elif op == "equals":
        ok = same(actual, expected)
    elif op == "contains":
        if isinstance(actual, list):
            ok = any(same(item, expected) for item in actual)
        else:
            ok = isinstance(actual, str) and isinstance(expected, str) and expected in actual
    else:  # min_length
        ok = isinstance(actual, (list, str, dict)) and len(actual) >= int(expected)
    if not ok:
        evidence["actual"] = snippet(actual)
        evidence["expected"] = snippet(expected)
    return ok, f"{assertion.path} {op} {'matched' if ok else 'did not match'}", evidence


def parse_assertion(value: Any, where: str, error_cls: type[Exception] = ValueError) -> Assertion:
    """Parse ``{path: ..., <op>: <expected>}`` strictly.

    Unknown keys, a missing path, zero or several operations, and ill-typed
    expectations are rejected with ``error_cls`` so a typo can never turn into
    a silently passing check.
    """
    if not isinstance(value, Mapping):
        raise error_cls(f"{where} must be an object")
    data = {str(key): item for key, item in value.items()}
    unknown = sorted(set(data) - {"path", *ASSERTION_OPS})
    if unknown:
        raise error_cls(f"{where} contains unknown field(s): {', '.join(unknown)}")
    field_path = data.get("path")
    if not isinstance(field_path, str) or not field_path.strip():
        raise error_cls(f"{where}.path must be a non-empty string")
    ops = [op for op in ASSERTION_OPS if op in data]
    if len(ops) != 1:
        raise error_cls(f"{where} needs exactly one of: {', '.join(ASSERTION_OPS)}")
    op = ops[0]
    expected = data[op]
    if op == "exists" and not isinstance(expected, bool):
        raise error_cls(f"{where}.exists must be a boolean")
    if op == "type" and expected not in JSON_TYPES:
        raise error_cls(f"{where}.type must be one of: {', '.join(JSON_TYPES)}")
    if op == "min_length" and (
        isinstance(expected, bool) or not isinstance(expected, int) or expected < 0
    ):
        raise error_cls(f"{where}.min_length must be a non-negative integer")
    return Assertion(path=field_path, op=op, expected=expected)
