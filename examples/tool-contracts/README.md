# Direct tool-contract examples

Deterministic MCP tool checks with no model: each test calls one tool and
asserts on the shape of its result.

- `tool-contracts.yaml`: an example suite (structuredContent, JSON-text and a
  permission-denied tool, so it exits 3 = BLOCKED).
- `fake_server.py`: a local FastMCP server with canned tools (success, drifted
  shape, non-JSON text, permission denial, tool error, slow and destructive
  tools, optional bearer token). The unit and CLI tests run against it.

```bash
python examples/tool-contracts/fake_server.py
testmcpy run examples/tool-contracts/tool-contracts.yaml \
    --mcp-url http://127.0.0.1:8765/mcp --output results.json
```

The format, statuses and exit codes are documented in
[`context/concepts/test-format.md`](../../context/concepts/test-format.md#direct-tool-contract-tests-no-llm).
