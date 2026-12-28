"""Dependency-light MCP primitives.

Shared by :mod:`testmcpy.src.mcp_client` and the deterministic tool-contract
runner (:mod:`testmcpy.evals.tool_contract`). This module must not import
FastMCP, the ``mcp`` SDK or any LLM provider, so a caller that supplies its
own MCP client can run tool contracts without loading those packages.

``testmcpy.src.mcp_client`` re-exports every name defined here, so existing
imports from there keep working and refer to the same objects.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import httpx

_AUTH_STATUS_CODES = (401, 403)


@dataclass
class MCPToolCall:
    """Represents a tool call to be executed."""

    name: str
    arguments: dict[str, Any]
    id: str | None = None


def _is_auth_failure(exc: BaseException) -> bool:
    """True when ``exc`` (or anything it wraps) is an HTTP 401/403 response.

    Walks ``__cause__``/``__context__`` and exception groups, since the
    streamable-HTTP transport surfaces HTTP failures wrapped in task groups.
    """
    seen: set[int] = set()
    stack: list[BaseException] = [exc]
    while stack:
        current = stack.pop()
        if id(current) in seen:
            continue
        seen.add(id(current))
        if isinstance(current, httpx.HTTPStatusError):
            if current.response.status_code in _AUTH_STATUS_CODES:
                return True
        text = str(current)
        if any(marker in text for marker in ("401 Unauthorized", "403 Forbidden")):
            return True
        nested = getattr(current, "exceptions", None)
        if isinstance(nested, (list, tuple)):
            stack.extend(e for e in nested if isinstance(e, BaseException))
        for linked in (current.__cause__, current.__context__):
            if linked is not None:
                stack.append(linked)
    return False
