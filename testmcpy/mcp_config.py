"""Read MCP configuration without importing the optional web server."""

from pathlib import Path
from typing import Any

import yaml

# Persistent fallback for config files whose primary location is on a
# read-only mount (e.g. Docker `:ro` bind mounts of mcp_services.yaml /
# llm_providers.yaml). Mirrors the `.testmcpy/storage.db` convention
# from `testmcpy/db.py` so a single named volume covers DB + config
# writes. SC-108367 #3.
_PERSISTENT_DIR_NAME = ".testmcpy"


def _persistent_dir_path() -> Path:
    """Return the persistent-fallback directory PATH without touching the
    filesystem. Read-side callers (``resolve_config_load_path``,
    ``get_mcp_config_path``) want a path to check existence on; they
    shouldn't have a write side-effect just for reading."""
    return Path.cwd() / _PERSISTENT_DIR_NAME


def get_mcp_config_path() -> Path:
    """Get path to .mcp_services.yaml file.

    Returns the persistent fallback (``.testmcpy/.mcp_services.yaml``)
    when it exists from a previous save, otherwise the standard CWD or
    ancestor lookup. SC-108367 #3.
    """
    # Read path: don't materialise .testmcpy/ just to look for the file.
    fallback = _persistent_dir_path() / ".mcp_services.yaml"
    if fallback.exists():
        return fallback

    # Look in current directory first
    config_path = Path.cwd() / ".mcp_services.yaml"
    if config_path.exists():
        return config_path

    # Check parent directories
    current = Path.cwd()
    for _ in range(5):
        config_file = current / ".mcp_services.yaml"
        if config_file.exists():
            return config_file
        if current.parent == current:
            break
        current = current.parent

    # Default to current directory
    return Path.cwd() / ".mcp_services.yaml"


def load_mcp_yaml() -> dict[str, Any]:
    """Load MCP configuration from YAML file with error handling."""
    config_path = get_mcp_config_path()
    if not config_path.exists():
        return {"default": "local-dev", "profiles": {}}

    try:
        with open(config_path) as f:
            data = yaml.safe_load(f)
            return data or {"default": "local-dev", "profiles": {}}
    except yaml.YAMLError:
        # Parser diagnostics can include source lines containing credentials.
        raise ValueError("Failed to parse YAML configuration") from None
