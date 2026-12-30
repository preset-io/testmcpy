"""Run from a clean directory beside the copied tool-contract fixtures."""

import importlib.util
import json
import os
import secrets
import subprocess
import sys
from pathlib import Path

import yaml
from fake_server import start_in_thread


def check(suite, output, code, statuses, *args):
    cli = Path(sys.executable).with_name("testmcpy")
    result = subprocess.run(
        [cli, "run", suite, *args, "--output", output], timeout=90, capture_output=True, text=True
    )
    log = result.stdout + result.stderr
    if "SMOKE_BEARER" in os.environ:
        assert os.environ["SMOKE_BEARER"] not in log
    print(log)
    assert "No module named" not in log
    assert result.returncode == code, result.returncode
    report = json.loads(Path(output).read_text())
    assert [row["status"] for row in report["results"]] == statuses
    passed = statuses.count("PASS")
    assert report["summary"] == {
        "total": len(statuses),
        "passed": passed,
        "failed": len(statuses) - passed,
    }


if __name__ == "__main__":
    assert importlib.util.find_spec("fastapi") is None, "Expected a base install without FastAPI"
    suite = Path("tool-contracts.yaml")
    server, thread, url = start_in_thread()
    try:
        check(suite, "results.json", 3, ["PASS", "PASS", "BLOCKED"], "--mcp-url", url)
        data = yaml.safe_load(suite.read_text())
        data["tests"] = data["tests"][:2]
        Path("success.yaml").write_text(yaml.safe_dump(data))
        check("success.yaml", "success.json", 0, ["PASS", "PASS"], "--mcp-url", url)
    finally:
        server.should_exit = True
        thread.join(timeout=10)

    # Exercise the shared profile path, not just the explicit URL bypass.
    # Only the persistent fallback contains the profile and its synthetic auth.
    token = secrets.token_hex(16)
    os.environ["SMOKE_BEARER"] = token
    server, thread, url = start_in_thread(token)
    try:
        profile = {
            "name": "Loopback",
            "mcps": [
                {
                    "name": "fake",
                    "mcp_url": url,
                    "auth": {"type": "bearer", "token": "${SMOKE_BEARER}"},
                }
            ],
        }
        config = Path(".testmcpy/.mcp_services.yaml")
        config.parent.mkdir(exist_ok=True)
        with config.open("x") as f:
            yaml.safe_dump({"default": "local", "profiles": {"local": profile}}, f)
        check("success.yaml", "profile.json", 0, ["PASS", "PASS"])
        assert token not in Path("profile.json").read_text()
    finally:
        server.should_exit = True
        thread.join(timeout=10)
