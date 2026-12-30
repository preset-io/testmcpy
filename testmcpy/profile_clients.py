"""Shared MCP profile clients and per-server initialization locks."""

import asyncio

from testmcpy.mcp_profiles import load_profile
from testmcpy.src.mcp_client import MCPClient

mcp_clients: dict[str, MCPClient] = {}  # Cache of MCP clients by "{profile_id}:{mcp_name}"
# Per-key locks to prevent concurrent OAuth flows for the same server.
# Without this, multiple Explorer API calls arriving simultaneously each
# trigger a separate browser popup before any one completes and caches.
_client_init_locks: dict[str, asyncio.Lock] = {}


async def get_mcp_clients_for_profile(profile_id: str) -> list[tuple[str, MCPClient]]:
    """
    Get or create MCP clients for all MCP servers in a profile.

    Returns:
        List of tuples (mcp_name, MCPClient) for all MCPs in the profile
    """
    # Load profile
    profile = load_profile(profile_id)
    if not profile:
        raise ValueError(f"Profile '{profile_id}' not found in .mcp_services.yaml")

    clients = []

    # Handle case where profile has no MCPs (backward compatibility check)
    if not profile.mcps:
        raise ValueError(f"Profile '{profile_id}' has no MCP servers configured")

    # Initialize a client for each MCP server in the profile
    for mcp_server in profile.mcps:
        cache_key = f"{profile_id}:{mcp_server.name}"

        # Return cached client if exists
        if cache_key in mcp_clients:
            clients.append((mcp_server.name, mcp_clients[cache_key]))
            continue

        # Acquire a per-key lock so concurrent requests don't each
        # trigger a separate OAuth browser popup for the same server.
        if cache_key not in _client_init_locks:
            _client_init_locks[cache_key] = asyncio.Lock()

        async with _client_init_locks[cache_key]:
            # Re-check after acquiring lock — another request may have
            # finished initializing while we waited.
            if cache_key in mcp_clients:
                clients.append((mcp_server.name, mcp_clients[cache_key]))
                continue

            # Create client with auth configuration
            auth_dict = mcp_server.auth.to_dict()
            client = MCPClient(mcp_server.mcp_url, auth=auth_dict)
            await client.initialize()

            # Cache the client
            mcp_clients[cache_key] = client
            clients.append((mcp_server.name, client))
            print(
                f"MCP client initialized for profile '{profile_id}', MCP '{mcp_server.name}' at {mcp_server.mcp_url}"
            )

    return clients


async def get_mcp_client_for_server(profile_id: str, mcp_name: str) -> MCPClient | None:
    """
    Get or create MCP client for a specific MCP server in a profile.

    Args:
        profile_id: The profile ID
        mcp_name: The name of the specific MCP server within the profile

    Returns:
        MCPClient instance or None if not found
    """
    # Load profile
    profile = load_profile(profile_id)
    if not profile:
        print(f"Profile '{profile_id}' not found")
        return None

    # Find the specific MCP server
    mcp_server = None
    for server in profile.mcps:
        if server.name == mcp_name:
            mcp_server = server
            break

    if not mcp_server:
        print(f"MCP server '{mcp_name}' not found in profile '{profile_id}'")
        return None

    # Check cache
    cache_key = f"{profile_id}:{mcp_server.name}"
    if cache_key in mcp_clients:
        return mcp_clients[cache_key]

    # Acquire a per-key lock so concurrent requests don't each
    # trigger a separate OAuth browser popup for the same server.
    if cache_key not in _client_init_locks:
        _client_init_locks[cache_key] = asyncio.Lock()

    async with _client_init_locks[cache_key]:
        # Re-check after acquiring lock
        if cache_key in mcp_clients:
            return mcp_clients[cache_key]

        # Create client with auth configuration
        auth_dict = mcp_server.auth.to_dict()
        client = MCPClient(mcp_server.mcp_url, auth=auth_dict)
        await client.initialize()

        # Cache the client
        mcp_clients[cache_key] = client
        print(
            f"MCP client initialized for '{profile_id}:{mcp_server.name}' at {mcp_server.mcp_url}"
        )

        return client


async def get_or_create_mcp_client(profile_selection: str) -> MCPClient | None:
    """
    Get or create MCP client for the selected profile.

    Args:
        profile_selection: Either "profile_id" or "profile_id:mcp_name" format

    Returns:
        MCPClient instance or None if not found
    """
    if ":" in profile_selection:
        profile_id, mcp_name = profile_selection.split(":", 1)
        return await get_mcp_client_for_server(profile_id, mcp_name)
    else:
        clients = await get_mcp_clients_for_profile(profile_selection)
        return clients[0][1] if clients else None
