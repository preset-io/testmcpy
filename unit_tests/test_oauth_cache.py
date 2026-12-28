"""Synthetic, workspace-isolated checks for the encrypted OAuth backend."""

import asyncio
import multiprocessing
import os
import stat
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import pytest
from cryptography.fernet import Fernet
from mcp.shared.auth import OAuthToken

from testmcpy.src.oauth_storage import (
    create_oauth_key_value_store,
    create_oauth_token_storage,
    oauth_cache_dir,
)

_URL = "https://example.com/mcp"


def _writer(root: Path, index: int) -> None:
    os.chdir(root)
    legacy = root / ".testmcpy" / "oauth-cache"

    def guard(event, args):
        if event in {"open", "os.remove", "os.rename", "os.listdir", "os.scandir", "os.chmod"}:
            for arg in args:
                if isinstance(arg, str) and Path(arg).absolute().is_relative_to(legacy):
                    raise AssertionError("Legacy cache accessed")

    sys.addaudithook(guard)
    storage = create_oauth_token_storage(f"{_URL}/{index}")
    asyncio.run(storage.set_tokens(OAuthToken(access_token=f"synthetic-access-{index}")))
    assert "diskcache" not in sys.modules


@pytest.mark.asyncio
async def test_process_restart_and_legacy_isolation(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    legacy = tmp_path / ".testmcpy" / "oauth-cache"
    legacy.mkdir(parents=True)
    sentinel = legacy / "cache.db"
    sentinel.write_bytes(b"not a database")
    (legacy / "oauth.key").write_bytes(b"invalid")
    with ProcessPoolExecutor(
        max_workers=3, mp_context=multiprocessing.get_context("spawn")
    ) as pool:
        list(pool.map(_writer, [tmp_path] * 9, range(9)))

    for index in range(9):
        storage = create_oauth_token_storage(f"{_URL}/{index}")
        assert (await storage.get_tokens()).access_token == f"synthetic-access-{index}"
    for path in oauth_cache_dir().iterdir():
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        assert b"synthetic-access" not in path.read_bytes()
        assert _URL.encode() not in path.read_bytes()
    assert sentinel.read_bytes() == b"not a database"
    assert (legacy / "oauth.key").read_bytes() == b"invalid"


@pytest.mark.asyncio
async def test_logout_scoped_and_stale_refresh_protected(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    stale = create_oauth_token_storage(_URL, redirect_uri="http://localhost:51001/")
    await stale.set_tokens(OAuthToken(access_token="synthetic-old"))
    fresh = create_oauth_token_storage(_URL, redirect_uri="http://localhost:51001/")
    token = OAuthToken(access_token="synthetic-new")
    await fresh.set_tokens(token)
    other = create_oauth_token_storage(_URL + "/other")
    await other.set_tokens(token)
    await stale.clear()
    assert await create_oauth_token_storage(_URL).get_tokens() == token
    await fresh.clear()
    assert await create_oauth_token_storage(_URL).get_tokens() is None
    assert (
        await create_oauth_token_storage(_URL, redirect_uri="http://localhost:51001/").get_tokens()
        is None
    )
    assert await other.get_tokens() == token


@pytest.mark.asyncio
async def test_interrupted_publish_keeps_previous_snapshot(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    storage = create_oauth_token_storage(_URL)
    token = OAuthToken(access_token="synthetic-original")
    await storage.set_tokens(token)

    def interrupt(*args):
        raise OSError("interrupted")

    monkeypatch.setattr(os, "replace", interrupt)
    with pytest.raises(OSError, match="interrupted"):
        await storage.set_tokens(OAuthToken(access_token="synthetic-replacement"))
    assert await create_oauth_token_storage(_URL).get_tokens() == token


@pytest.mark.asyncio
async def test_corruption_is_a_miss_and_relogin_repairs(tmp_path, monkeypatch, caplog):
    monkeypatch.chdir(tmp_path)
    storage = create_oauth_token_storage(_URL)
    path = oauth_cache_dir() / "sessions.enc"
    cipher = Fernet((oauth_cache_dir() / "oauth.key").read_bytes())
    for data in (b"damaged", cipher.encrypt(b"synthetic-invalid-json")):
        path.write_bytes(data)
        assert await storage.get_tokens() is None
        token = OAuthToken(access_token="synthetic-restored")
        await storage.set_tokens(token)
        assert await create_oauth_token_storage(_URL).get_tokens() == token
    assert "synthetic" not in caplog.text


@pytest.mark.asyncio
async def test_store_ttl_and_delete(tmp_path):
    store = create_oauth_key_value_store(tmp_path)
    await store.put("key", {"value": 1}, ttl=0.01)
    await asyncio.sleep(0.03)
    assert await store.get("key") is None
    await store.put("key", {"value": 2})
    assert await store.delete("key")
    assert await create_oauth_key_value_store(tmp_path).get("key") is None


def test_legacy_symlink_rejected(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    legacy = tmp_path / ".testmcpy" / "oauth-cache"
    legacy.mkdir(parents=True)
    oauth_cache_dir().symlink_to(legacy, target_is_directory=True)
    with pytest.raises(OSError, match="Unsafe"):
        create_oauth_key_value_store()
    assert not list(legacy.iterdir())


def test_invalid_key_fails_closed_without_overwriting(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    create_oauth_key_value_store()
    key = oauth_cache_dir() / "oauth.key"
    key.write_bytes(b"synthetic-bad-key")
    with pytest.raises(ValueError) as exc:
        create_oauth_key_value_store()
    assert "synthetic-bad-key" not in str(exc.value)
    assert key.read_bytes() == b"synthetic-bad-key"


def test_legacy_directory_cannot_be_selected(tmp_path):
    legacy = tmp_path / "oauth-cache"
    with pytest.raises(ValueError, match="Legacy"):
        create_oauth_key_value_store(legacy)
    assert not legacy.exists()
