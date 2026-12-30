"""
Global state and helper functions for the testmcpy API.
"""

import copy
from typing import Any

from fastapi import WebSocket

from testmcpy.auth_flow_recorder import AuthFlowRecorder
from testmcpy.config import get_config
from testmcpy.profile_clients import get_mcp_client_for_server as get_mcp_client_for_server
from testmcpy.profile_clients import get_mcp_clients_for_profile as get_mcp_clients_for_profile
from testmcpy.profile_clients import get_or_create_mcp_client as get_or_create_mcp_client
from testmcpy.profile_clients import mcp_clients as mcp_clients
from testmcpy.server.helpers.mcp_config import get_mcp_config_path as get_mcp_config_path
from testmcpy.server.helpers.mcp_config import load_mcp_yaml as load_mcp_yaml
from testmcpy.src.mcp_client import MCPClient


# Centralized timeout configuration
class TimeoutConfig:
    """Centralized timeout values for the application."""

    DEFAULT_HTTP = 30.0  # Default HTTP request timeout
    MCP_CONNECT = 10.0  # MCP connection timeout
    MCP_TOOL_CALL = 60.0  # Tool execution timeout
    LLM_REQUEST = 120.0  # LLM API request timeout
    AUTH_DEBUG = 30.0  # Auth debugging timeout
    SMOKE_TEST = 60.0  # Smoke test timeout


# Global state
config = get_config()
mcp_client: MCPClient | None = None  # Default MCP client (for backwards compat)
active_websockets: list[WebSocket] = []
auth_flow_recorder = AuthFlowRecorder()  # Global auth flow recorder instance


def validate_config(config_data: dict[str, Any]):
    """
    Validate MCP configuration before saving.

    Raises:
        ValueError: If validation fails with detailed error message
    """
    # Check required top-level fields
    if "profiles" not in config_data:
        raise ValueError("Config must have 'profiles' field")

    if not isinstance(config_data["profiles"], dict):
        raise ValueError("'profiles' must be a dictionary")

    # Validate each profile
    for profile_id, profile in config_data["profiles"].items():
        if not isinstance(profile, dict):
            raise ValueError(f"Profile '{profile_id}' must be a dictionary")

        if "name" not in profile:
            raise ValueError(f"Profile '{profile_id}' missing required 'name' field")

        # Validate MCPs if present
        if "mcps" in profile:
            if not isinstance(profile["mcps"], list):
                raise ValueError(f"Profile '{profile_id}' 'mcps' must be a list")

            for idx, mcp in enumerate(profile["mcps"]):
                if not isinstance(mcp, dict):
                    raise ValueError(f"MCP #{idx} in profile '{profile_id}' must be a dictionary")

                # Check required MCP fields
                if "name" not in mcp:
                    raise ValueError(f"MCP #{idx} in profile '{profile_id}' missing 'name' field")

                if "mcp_url" not in mcp:
                    raise ValueError(
                        f"MCP '{mcp['name']}' in profile '{profile_id}' missing 'mcp_url' field"
                    )

                if "auth" not in mcp:
                    raise ValueError(
                        f"MCP '{mcp['name']}' in profile '{profile_id}' missing 'auth' field"
                    )

                # Validate auth configuration
                auth = mcp["auth"]
                if not isinstance(auth, dict):
                    raise ValueError(
                        f"MCP '{mcp['name']}' in profile '{profile_id}' 'auth' must be a dictionary"
                    )

                if "type" not in auth:
                    raise ValueError(
                        f"MCP '{mcp['name']}' in profile '{profile_id}' auth missing 'type' field"
                    )

                auth_type = auth["type"]

                # Validate auth type-specific requirements
                if auth_type not in ("bearer", "jwt", "oauth", "none"):
                    raise ValueError(
                        f"MCP '{mcp['name']}' in profile '{profile_id}' has invalid auth type: '{auth_type}'. "
                        f"Must be one of: bearer, jwt, oauth, none"
                    )


def clean_config_for_yaml(config_data: dict[str, Any]) -> dict[str, Any]:
    """
    Clean config data for YAML serialization.

    - Removes None values
    - Preserves empty strings and empty lists
    - Deep copies to avoid mutating original

    Args:
        config_data: Configuration dictionary to clean

    Returns:
        Cleaned configuration dictionary
    """

    def clean_value(value):
        """Recursively clean a value."""
        if value is None:
            return None
        elif isinstance(value, dict):
            cleaned = {}
            for k, v in value.items():
                cleaned_v = clean_value(v)
                # Only include if not None
                if cleaned_v is not None:
                    cleaned[k] = cleaned_v
            return cleaned if cleaned else None
        elif isinstance(value, list):
            cleaned = [clean_value(item) for item in value]
            # Filter out None values but keep empty strings
            return [item for item in cleaned if item is not None]
        else:
            return value

    # Deep copy to avoid mutating original
    config_copy = copy.deepcopy(config_data)
    cleaned = clean_value(config_copy)

    # Ensure top-level structure is preserved
    if cleaned is None:
        return {"default": "local-dev", "profiles": {}}

    return cleaned


def save_mcp_yaml(config_data: dict[str, Any]):
    """
    Save MCP configuration to YAML file with robust error handling.

    Features:
    - Validates config before saving
    - Creates backup before overwrite
    - Uses atomic write (temp file + rename)
    - Proper YAML formatting (no line wrapping, unicode support)
    - Automatic rollback on failure
    - Reloads profile config after save

    Args:
        config_data: Configuration dictionary to save

    Raises:
        HTTPException: If save fails with detailed error message
    """
    # Delegate to the canonical implementation in helpers/mcp_config.py
    # so both copies share the same read-only-mount fallback behaviour
    # (SC-108367 #3). The two duplicate save_mcp_yaml implementations
    # in this repo are a pre-existing tech-debt item; routing this one
    # through the helper is the smallest safe step to keep them in sync.
    from testmcpy.server.helpers.mcp_config import save_mcp_yaml as _shared_save

    _shared_save(config_data)


def generate_profile_id(name: str, existing_ids: list[str]) -> str:
    """Generate a unique profile ID from a name."""
    # Convert to lowercase, replace spaces with hyphens
    base_id = name.lower().replace(" ", "-").replace("_", "-")
    # Remove non-alphanumeric characters except hyphens
    base_id = "".join(c for c in base_id if c.isalnum() or c == "-")

    # Ensure uniqueness
    profile_id = base_id
    counter = 1
    while profile_id in existing_ids:
        profile_id = f"{base_id}-{counter}"
        counter += 1

    return profile_id


def get_mcp_clients() -> dict[str, MCPClient]:
    """Get the MCP clients dictionary."""
    return mcp_clients


def get_default_mcp_client() -> MCPClient | None:
    """Get the default MCP client."""
    return mcp_client


async def close_all_clients():
    """Close all MCP clients (for shutdown)."""
    global mcp_client, mcp_clients

    if mcp_client:
        await mcp_client.close()

    for cache_key, client in mcp_clients.items():
        try:
            await client.close()
            print(f"Closed MCP client '{cache_key}'")
        except Exception as e:
            print(f"Error closing client '{cache_key}': {e}")
