"""Tests for the OAuth cache shared by MCP and SDK clients."""

import stat
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from cryptography.fernet import Fernet
from fastmcp.client.auth.oauth import TokenStorageAdapter
from key_value.aio.stores.memory import MemoryStore
from mcp.client.auth.exceptions import OAuthFlowError
from mcp.shared.auth import (
    OAuthClientInformationFull,
    OAuthToken,
    ProtectedResourceMetadata,
)

from testmcpy.scrubber import REDACTED, reset_cache, scrub_text
from testmcpy.src.llm_integration import ClaudeSDKProvider
from testmcpy.src.mcp_client import MCPOAuth
from testmcpy.src.oauth_storage import (
    _load_or_create_encryption_key,
    create_oauth_token_storage,
    oauth_cache_dir,
)


def protected_resource_metadata(
    resource: str,
    authorization_server: str = "https://auth.localhost",
) -> ProtectedResourceMetadata:
    return ProtectedResourceMetadata(
        resource=resource,
        authorization_servers=[authorization_server],
    )


@pytest.mark.asyncio
async def test_mcp_oauth_accepts_public_resource_alias_for_loopback_transport(
    tmp_path, monkeypatch
):
    monkeypatch.chdir(tmp_path)
    oauth = MCPOAuth("http://localhost:8084/mcp", callback_port=51001)
    metadata = protected_resource_metadata("https://mcp-gateway.localhost/mcp")

    await oauth._validate_resource_match(metadata)
    oauth.context.protected_resource_metadata = metadata

    assert oauth.context.server_url == "http://localhost:8084/mcp"
    assert oauth.context.get_resource_url() == "https://mcp-gateway.localhost/mcp"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("transport_url", "advertised_resource"),
    [
        (
            "https://mcp.internal.example.com/mcp",
            "https://mcp-gateway.localhost/mcp",
        ),
        ("http://localhost:8084/mcp", "https://mcp-gateway.localhost/other"),
        ("http://localhost:8084/mcp", "http://mcp-gateway.localhost/mcp"),
        (
            "http://localhost:8084/mcp",
            "https://user:password@mcp-gateway.localhost/mcp",
        ),
        ("http://localhost:8084/mcp", "https://mcp-gateway.localhost/mcp#fragment"),
        ("http://localhost:8084/mcp", "https://mcp-gateway.localhost/mcp//"),
        ("http://localhost:8084/mcp", "https://192.0.2.1/mcp"),
    ],
)
async def test_mcp_oauth_rejects_unsafe_resource_aliases(
    tmp_path,
    monkeypatch,
    transport_url,
    advertised_resource,
):
    monkeypatch.chdir(tmp_path)
    oauth = MCPOAuth(transport_url, callback_port=51001)
    metadata = protected_resource_metadata(advertised_resource)

    with pytest.raises(OAuthFlowError, match="Protected resource"):
        await oauth._validate_resource_match(metadata)


@pytest.mark.asyncio
async def test_mcp_oauth_rejects_non_loopback_authorization_server(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    oauth = MCPOAuth("http://localhost:8084/mcp", callback_port=51001)
    metadata = protected_resource_metadata(
        "https://mcp-gateway.localhost/mcp",
        authorization_server="https://192.0.2.1",
    )

    with pytest.raises(OAuthFlowError, match="Protected resource"):
        await oauth._validate_resource_match(metadata)


@pytest.mark.asyncio
async def test_oauth_authorization_error_identifies_endpoint_without_query(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    oauth = MCPOAuth("https://mcp.local.example.com/mcp", callback_port=51001)
    client = AsyncMock()
    client.get.return_value = SimpleNamespace(status_code=500)
    client_context = MagicMock()
    client_context.__aenter__ = AsyncMock(return_value=client)
    client_context.__aexit__ = AsyncMock(return_value=None)
    authorization_url = (
        "https://sensitive-user:sensitive-password@mcp.local.example.com/mcp/authorize?"
        "client_id=sensitive-client-id&state=sensitive-state"
    )

    with (
        patch("testmcpy.src.mcp_client.httpx.AsyncClient", return_value=client_context),
        pytest.raises(RuntimeError) as exc_info,
    ):
        await oauth.redirect_handler(authorization_url)

    message = str(exc_info.value)
    assert "HTTP 500" in message
    assert "https://mcp.local.example.com/mcp/authorize" in message
    assert "server's OAuth configuration" in message
    assert "sensitive-client-id" not in message
    assert "sensitive-state" not in message
    assert "sensitive-user" not in message
    assert "sensitive-password" not in message


@pytest.mark.asyncio
async def test_mcp_oauth_persists_tokens_and_client_registration(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    mcp_url = "http://localhost:8084/mcp"
    first = MCPOAuth(mcp_url, callback_port=51001)
    token = OAuthToken(access_token="persisted-access-token", refresh_token="refresh-token")
    client_info = OAuthClientInformationFull(
        redirect_uris=["http://localhost:51001/callback"],
        client_id="registered-client",
        client_secret="registered-secret",
    )

    await first.token_storage_adapter.set_client_info(client_info)
    await first.token_storage_adapter.set_tokens(token)

    second = MCPOAuth(f"{mcp_url}/", callback_port=51001)
    await second._initialize()

    assert await second.token_storage_adapter.get_tokens() == token
    assert await second.token_storage_adapter.get_client_info() == client_info
    assert second.context.client_info == client_info
    assert second.redirect_port == first.redirect_port
    assert (
        second.context.client_metadata.redirect_uris == first.context.client_metadata.redirect_uris
    )
    assert oauth_cache_dir() == tmp_path / ".testmcpy" / "oauth-cache-v2"
    assert oauth_cache_dir().is_dir()
    assert stat.S_IMODE(oauth_cache_dir().stat().st_mode) == 0o700
    assert stat.S_IMODE((oauth_cache_dir() / "oauth.key").stat().st_mode) == 0o600
    cache_contents = b"".join(
        path.read_bytes() for path in oauth_cache_dir().iterdir() if path.is_file()
    )
    assert b"persisted-access-token" not in cache_contents
    assert b"registered-secret" not in cache_contents
    assert b"refresh-token" not in cache_contents
    assert scrub_text("registered-secret") == REDACTED


@pytest.mark.asyncio
async def test_oauth_storage_registers_tokens_when_written_and_loaded(tmp_path):
    access_token = "stored-oauth-access-token-12345"
    refresh_token = "stored-oauth-refresh-token-12345"
    storage = create_oauth_token_storage("https://mcp.example.com/mcp", tmp_path)
    reset_cache()
    try:
        await storage.set_tokens(OAuthToken(access_token=access_token, refresh_token=refresh_token))

        assert scrub_text(f"echo {access_token}") == f"echo {REDACTED}"
        assert scrub_text(f"echo {refresh_token}") == f"echo {REDACTED}"

        reset_cache()
        loaded = await storage.get_tokens()

        assert loaded is not None
        assert loaded.access_token == access_token
        assert loaded.refresh_token == refresh_token
        assert scrub_text(f"echo {access_token}") == f"echo {REDACTED}"
        assert scrub_text(f"echo {refresh_token}") == f"echo {REDACTED}"
    finally:
        reset_cache()


def test_mcp_oauth_leases_distinct_default_callback_ports(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)

    with patch(
        "testmcpy.src.mcp_client._find_available_port",
        side_effect=[51001, 51001, 51002],
    ) as find_port:
        first = MCPOAuth("https://mcp.example.com/mcp")
        second = MCPOAuth("https://mcp.example.com/mcp")

    assert first.redirect_port == 51001
    assert second.redirect_port == 51002
    assert find_port.call_count == 3
    assert (
        first.context.client_metadata.redirect_uris != second.context.client_metadata.redirect_uris
    )


@pytest.mark.asyncio
async def test_mcp_oauth_discards_registration_for_old_callback_port(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    mcp_url = "https://mcp.example.com/mcp"
    first = MCPOAuth(mcp_url, callback_port=51001)
    token = OAuthToken(access_token="still-valid-access-token")
    client_info = OAuthClientInformationFull(
        redirect_uris=["http://localhost:51001/callback"],
        client_id="old-registration",
        client_secret="old-secret",
    )
    await first.token_storage_adapter.set_client_info(client_info)
    await first.token_storage_adapter.set_tokens(token)

    second = MCPOAuth(mcp_url, callback_port=51002)
    await second._initialize()

    assert second.context.client_info is None
    assert await second.token_storage_adapter.get_client_info() is None
    assert await second.token_storage_adapter.get_tokens() == token
    assert second.context.current_tokens == token


@pytest.mark.asyncio
async def test_oauth_sessions_keep_tokens_paired_with_client_registration():
    store = MemoryStore()
    mcp_url = "https://mcp.example.com/mcp"
    redirect_a = "http://localhost:51001/callback"
    redirect_b = "http://localhost:51002/callback"
    session_a = create_oauth_token_storage(
        mcp_url,
        key_value_store=store,
        redirect_uri=redirect_a,
    )
    session_b = create_oauth_token_storage(
        mcp_url,
        key_value_store=store,
        redirect_uri=redirect_b,
    )
    client_a = OAuthClientInformationFull(
        redirect_uris=[redirect_a],
        client_id="client-a",
        client_secret="secret-a",
    )
    client_b = OAuthClientInformationFull(
        redirect_uris=[redirect_b],
        client_id="client-b",
        client_secret="secret-b",
    )
    token_a = OAuthToken(access_token="token-a", refresh_token="refresh-a", expires_in=30)
    token_b = OAuthToken(access_token="token-b", refresh_token="refresh-b", expires_in=20)

    # DCR completes before token exchange. Neither pending registration can
    # become the endpoint-wide SDK token until its paired token is durable.
    await session_a.set_client_info(client_a)
    await session_b.set_client_info(client_b)
    assert await create_oauth_token_storage(mcp_url, key_value_store=store).get_tokens() is None

    with patch("testmcpy.src.oauth_storage.time.time", return_value=100.0):
        await session_b.set_tokens(token_b)
    with patch("testmcpy.src.oauth_storage.time.time", return_value=200.0):
        await session_a.set_tokens(token_a)

    reloaded_a = create_oauth_token_storage(
        mcp_url,
        key_value_store=store,
        redirect_uri=redirect_a,
    )
    reloaded_b = create_oauth_token_storage(
        mcp_url,
        key_value_store=store,
        redirect_uri=redirect_b,
    )
    assert await reloaded_a.get_tokens() == token_a
    assert await reloaded_a.get_client_info() == client_a
    assert await reloaded_a.get_token_expiry() == 230.0
    assert await reloaded_b.get_tokens() == token_b
    assert await reloaded_b.get_client_info() == client_b
    assert await reloaded_b.get_token_expiry() == 120.0

    sdk_reader = create_oauth_token_storage(mcp_url, key_value_store=store)
    assert await sdk_reader.get_tokens() == token_a
    assert await sdk_reader.get_client_info() is None
    assert await sdk_reader.get_token_expiry() == 230.0

    # A new callback may use the latest access token, but cannot refresh it
    # with another session's dynamically registered client.
    session_c = create_oauth_token_storage(
        mcp_url,
        key_value_store=store,
        redirect_uri="http://localhost:51003/callback",
    )
    assert await session_c.get_tokens() == token_a
    assert await session_c.get_client_info() is None

    # Clearing a non-active stale session cannot disturb the active pair.
    await session_b.clear()
    fresh_sdk_reader = create_oauth_token_storage(mcp_url, key_value_store=store)
    assert await fresh_sdk_reader.get_tokens() == token_a
    assert await fresh_sdk_reader.get_token_expiry() == 230.0


@pytest.mark.asyncio
async def test_same_redirect_concurrent_generations_never_cross_pair_credentials():
    store = MemoryStore()
    mcp_url = "https://mcp.example.com/mcp"
    redirect_uri = "http://localhost:51001/callback"
    generation_a = create_oauth_token_storage(
        mcp_url,
        key_value_store=store,
        redirect_uri=redirect_uri,
    )
    generation_b = create_oauth_token_storage(
        mcp_url,
        key_value_store=store,
        redirect_uri=redirect_uri,
    )
    client_a = OAuthClientInformationFull(
        redirect_uris=[redirect_uri],
        client_id="client-a",
        client_secret="secret-a",
    )
    client_b = OAuthClientInformationFull(
        redirect_uris=[redirect_uri],
        client_id="client-b",
        client_secret="secret-b",
    )
    token_a = OAuthToken(access_token="token-a", refresh_token="refresh-a")
    token_b = OAuthToken(access_token="token-b", refresh_token="refresh-b")

    await generation_a.set_client_info(client_a)
    await generation_b.set_client_info(client_b)
    await generation_a.set_tokens(token_a)

    after_a = create_oauth_token_storage(
        mcp_url,
        key_value_store=store,
        redirect_uri=redirect_uri,
    )
    assert await after_a.get_tokens() == token_a
    assert await after_a.get_client_info() == client_a

    await generation_b.set_tokens(token_b)
    after_b = create_oauth_token_storage(
        mcp_url,
        key_value_store=store,
        redirect_uri=redirect_uri,
    )
    assert await after_b.get_tokens() == token_b
    assert await after_b.get_client_info() == client_b

    # A stale adapter cannot delete or replace the newer generation on clear.
    await generation_a.clear()
    final_reader = create_oauth_token_storage(mcp_url, key_value_store=store)
    assert await final_reader.get_tokens() == token_b


@pytest.mark.asyncio
async def test_dangling_active_pointer_does_not_resurrect_legacy_token():
    store = MemoryStore()
    mcp_url = "https://mcp.example.com/mcp"
    legacy = TokenStorageAdapter(async_key_value=store, server_url=mcp_url)
    await legacy.set_tokens(OAuthToken(access_token="legacy-token"))
    session = create_oauth_token_storage(
        mcp_url,
        key_value_store=store,
        redirect_uri="http://localhost:51001/callback",
    )
    client_info = OAuthClientInformationFull(
        redirect_uris=["http://localhost:51001/callback"],
        client_id="new-client",
    )
    await session.set_client_info(client_info)
    await session.set_tokens(OAuthToken(access_token="new-token"))
    published_session_key = session._session_key
    await session._session_storage.delete(key=published_session_key)

    reader = create_oauth_token_storage(mcp_url, key_value_store=store)
    assert await reader.get_tokens() is None
    assert await reader.get_token_expiry() is None


@pytest.mark.asyncio
async def test_oauth_cache_isolated_by_full_mcp_url(tmp_path: Path):
    first = create_oauth_token_storage("https://mcp.example.com/one", tmp_path)
    second = create_oauth_token_storage("https://mcp.example.com/two", tmp_path)

    await first.set_tokens(OAuthToken(access_token="endpoint-one-token"))

    assert (await first.get_tokens()).access_token == "endpoint-one-token"
    assert await second.get_tokens() is None


@pytest.mark.asyncio
async def test_sdk_provider_reuses_interactive_oauth_token(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    storage = create_oauth_token_storage("https://mcp.example.com/mcp/")
    await storage.set_tokens(OAuthToken(access_token="shared-access-token"))
    provider = ClaudeSDKProvider(
        model="claude-sonnet-4-5",
        mcp_url="https://mcp.example.com/mcp",
        auth={"type": "oauth", "oauth_auto_discover": True},
    )

    assert await provider._read_cached_oauth_token() == "shared-access-token"


@pytest.mark.asyncio
async def test_sdk_provider_rejects_expired_cached_token(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    storage = create_oauth_token_storage("https://mcp.example.com/mcp")
    stored_at = time.time()
    with patch("testmcpy.src.oauth_storage.time.time", return_value=stored_at):
        await storage.set_tokens(OAuthToken(access_token="expired-token", expires_in=60))
    provider = ClaudeSDKProvider(
        model="claude-sonnet-4-5",
        mcp_url="https://mcp.example.com/mcp",
        auth={"type": "oauth", "oauth_auto_discover": True},
    )

    with patch("testmcpy.src.llm_integration.time.time", return_value=stored_at + 100):
        assert await provider._read_cached_oauth_token() is None


@pytest.mark.asyncio
async def test_mcp_oauth_restores_original_token_expiry(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    oauth = MCPOAuth("https://mcp.example.com/mcp")
    stored_at = time.time()
    with patch("testmcpy.src.oauth_storage.time.time", return_value=stored_at):
        await oauth.token_storage_adapter.set_tokens(
            OAuthToken(access_token="expired-token", expires_in=60)
        )

    await oauth._initialize()

    assert oauth.context.token_expiry_time == stored_at + 60


def test_encryption_key_creation_is_race_safe(tmp_path):
    with ThreadPoolExecutor(max_workers=8) as pool:
        keys = list(pool.map(lambda _: _load_or_create_encryption_key(tmp_path), range(16)))

    assert len(set(keys)) == 1
    assert (tmp_path / "oauth.key").read_bytes() == keys[0]
    assert not list(tmp_path.glob(".oauth-key-*"))


@pytest.mark.asyncio
async def test_sdk_provider_treats_undecryptable_cache_as_missing(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    storage = create_oauth_token_storage("https://mcp.example.com/mcp")
    await storage.set_tokens(OAuthToken(access_token="old-key-token"))
    (oauth_cache_dir() / "oauth.key").write_bytes(Fernet.generate_key())
    provider = ClaudeSDKProvider(
        model="claude-sonnet-4-5",
        mcp_url="https://mcp.example.com/mcp",
        auth={"type": "oauth", "oauth_auto_discover": True},
    )

    assert await provider._read_cached_oauth_token() is None


def test_mcp_oauth_preserves_explicit_token_store(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    memory_store = MemoryStore()

    oauth = MCPOAuth("https://mcp.example.com/mcp", token_storage=memory_store)

    assert oauth.token_storage_adapter._key_value_store is memory_store
    assert not oauth_cache_dir().exists()


# --- fastmcp>=3.4.18 storage contract -------------------------------------
#
# fastmcp 3.4.18 reloads a persisted token through
# ``TokenStorageAdapter.get_stored_token()`` (not ``get_tokens()``) and only
# refreshes it at the token endpoint, for the client, that issued it. These
# guard testmcpy's session-bundle adapter against silently falling back to
# fastmcp's own record (losing every persisted login on restart) and against
# dropping the refresh binding.

ISSUING_TOKEN_ENDPOINT = "https://auth.example.com/oauth/token"


@pytest.mark.asyncio
async def test_mcp_oauth_restart_restores_token_with_issuer_provenance(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    mcp_url = "https://mcp.example.com/mcp"
    first = MCPOAuth(mcp_url, callback_port=51001)
    client_info = OAuthClientInformationFull(
        redirect_uris=["http://localhost:51001/callback"],
        client_id="registered-client",
    )
    token = OAuthToken(access_token="restart-access-token", refresh_token="restart-refresh-token")
    await first.token_storage_adapter.set_client_info(client_info)
    # fastmcp records where a token response came from right before saving it.
    first.token_storage_adapter.token_endpoint = ISSUING_TOKEN_ENDPOINT
    first.token_storage_adapter.token_client_id = "registered-client"
    await first.token_storage_adapter.set_tokens(token)

    # A fresh process: new provider, same encrypted on-disk cache.
    second = MCPOAuth(mcp_url, callback_port=51001)
    await second._initialize()

    assert second.context.current_tokens == token
    assert second.context.client_info == client_info
    stored = await second.token_storage_adapter.get_stored_token()
    assert stored is not None
    assert stored.token_endpoint == ISSUING_TOKEN_ENDPOINT
    assert stored.bound_client_id == "registered-client"
    # The provenance-carrying record is what fastmcp's refresh check reads.
    assert second._stored_token == stored


@pytest.mark.asyncio
async def test_stored_token_provenance_survives_registration_changes():
    store = MemoryStore()
    mcp_url = "https://mcp.example.com/mcp"
    redirect = "http://localhost:51001/callback"
    storage = create_oauth_token_storage(mcp_url, key_value_store=store, redirect_uri=redirect)
    client_info = OAuthClientInformationFull(redirect_uris=[redirect], client_id="client-a")
    await storage.set_client_info(client_info)
    storage.token_endpoint = ISSUING_TOKEN_ENDPOINT
    storage.token_client_id = "client-a"
    await storage.set_tokens(OAuthToken(access_token="paired-token", refresh_token="r"))

    # Re-saving the same registration keeps the token and its provenance.
    await storage.set_client_info(client_info)
    stored = await storage.get_stored_token()
    assert stored is not None and stored.token_endpoint == ISSUING_TOKEN_ENDPOINT

    # Dropping a stale registration keeps the token, still bound to client-a.
    await storage.clear_client_info()
    stored = await storage.get_stored_token()
    assert stored is not None
    assert stored.access_token == "paired-token"
    assert stored.token_endpoint == ISSUING_TOKEN_ENDPOINT
    assert stored.bound_client_id == "client-a"

    # Endpoint-wide readers (SDK providers) see the same provenance.
    reader = create_oauth_token_storage(mcp_url, key_value_store=store)
    reader_stored = await reader.get_stored_token()
    assert reader_stored is not None
    assert reader_stored.bound_client_id == "client-a"


@pytest.mark.asyncio
async def test_token_without_provenance_is_not_refreshable():
    """Tokens saved before provenance existed must not be refreshed blindly."""
    store = MemoryStore()
    mcp_url = "https://mcp.example.com/mcp"
    legacy = TokenStorageAdapter(async_key_value=store, server_url=mcp_url)
    await legacy.set_tokens(OAuthToken(access_token="legacy-token", refresh_token="legacy-r"))

    oauth = MCPOAuth(mcp_url, token_storage=store, callback_port=51001)
    await oauth._initialize()

    assert oauth.context.current_tokens is not None
    assert oauth.context.current_tokens.access_token == "legacy-token"
    stored = await oauth.token_storage_adapter.get_stored_token()
    assert stored is not None and stored.token_endpoint is None
    assert oauth.context.token_endpoint is None
    assert oauth.context.can_refresh_token() is False


def test_mcp_oauth_context_keeps_fastmcp_refresh_binding(tmp_path, monkeypatch):
    from fastmcp.client.auth.oauth import _OAuthContext

    monkeypatch.chdir(tmp_path)
    oauth = MCPOAuth("https://mcp.example.com/mcp", callback_port=51001)

    assert isinstance(oauth.context, _OAuthContext)
    oauth.context.client_info = OAuthClientInformationFull(
        redirect_uris=["http://localhost:51001/callback"], client_id="client-a"
    )
    oauth.context.current_tokens = OAuthToken(access_token="a", refresh_token="r")
    oauth.context.token_client_id = "client-a"
    # The SDK falls back to the MCP origin's /token without metadata.
    oauth.context.token_endpoint = oauth.context.current_token_endpoint()
    assert oauth.context.can_refresh_token() is True

    oauth.context.token_endpoint = "https://other-issuer.example.com/token"
    assert oauth.context.can_refresh_token() is False

    oauth.context.token_endpoint = oauth.context.current_token_endpoint()
    oauth.context.token_client_id = "client-b"
    assert oauth.context.can_refresh_token() is False


@pytest.mark.asyncio
async def test_get_stored_token_registers_secrets_for_redaction(tmp_path):
    access_token = "stored-provenance-access-token-12345"
    refresh_token = "stored-provenance-refresh-token-12345"
    storage = create_oauth_token_storage("https://mcp.example.com/mcp", tmp_path)
    reset_cache()
    try:
        await storage.set_tokens(OAuthToken(access_token=access_token, refresh_token=refresh_token))
        reset_cache()
        reloaded = create_oauth_token_storage("https://mcp.example.com/mcp", tmp_path)
        stored = await reloaded.get_stored_token()

        assert stored is not None and stored.access_token == access_token
        assert scrub_text(f"echo {access_token}") == f"echo {REDACTED}"
        assert scrub_text(f"echo {refresh_token}") == f"echo {REDACTED}"
    finally:
        reset_cache()
