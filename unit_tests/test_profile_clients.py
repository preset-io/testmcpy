"""CLI profile clients must remain visible to server cache and shutdown hooks."""

import asyncio
from unittest.mock import AsyncMock, patch

import pytest

from testmcpy import profile_clients
from testmcpy.mcp_profiles import AuthConfig, MCPProfile, MCPServer
from testmcpy.server import state


@pytest.mark.asyncio
async def test_shared_profile_initialization_and_shutdown(monkeypatch):
    server = MCPServer("fake", "http://127.0.0.1/mcp", AuthConfig(auth_type="none"))
    profile = MCPProfile("Local", "local", "", [server])
    monkeypatch.setattr(profile_clients, "load_profile", lambda _: profile)
    monkeypatch.setattr(profile_clients, "_client_init_locks", {})
    monkeypatch.setattr(state, "mcp_client", None)

    with (
        patch.dict(profile_clients.mcp_clients, clear=True),
        patch.object(profile_clients, "MCPClient") as factory,
    ):
        client = factory.return_value

        # Yield during initialization so both selection paths contend for the lock.
        async def initialize():
            await asyncio.sleep(0)

        client.initialize = AsyncMock(side_effect=initialize)
        client.close = AsyncMock()
        default, named = await asyncio.gather(
            profile_clients.get_or_create_mcp_client("local"),
            state.get_or_create_mcp_client("local:fake"),
        )
        assert default is named is client
        factory.assert_called_once_with(server.mcp_url, auth=server.auth.to_dict())
        client.initialize.assert_awaited_once()
        assert state.get_mcp_clients() == {"local:fake": client}
        await state.close_all_clients()
        client.close.assert_awaited_once()
