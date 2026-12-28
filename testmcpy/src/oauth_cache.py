"""Small workspace OAuth store. Only authenticated JSON reaches the parser."""

import asyncio
import os
import stat
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken
from filelock import FileLock
from key_value.aio._utils.managed_entry import ManagedEntry
from key_value.aio.stores.base import BaseStore
from pydantic import TypeAdapter, ValidationError

_Entries = dict[str, dict[str, ManagedEntry]]
_CODEC = TypeAdapter(_Entries)


def check_private_file(path: Path) -> None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise OSError("Unsafe OAuth cache file")


def atomic_write(path: Path, payload: bytes) -> None:
    """Publish only complete, owner-private files on the same filesystem."""
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


class OAuthCache(BaseStore):
    """Serialize read-modify-replace across processes, off the event loop."""

    def __init__(self, directory: Path, cipher: Fernet) -> None:
        super().__init__(stable_api=True)
        self._path = directory / "sessions.enc"
        self._lock = directory / "sessions.lock"
        self._cipher = cipher

    def _read(self) -> _Entries:
        check_private_file(self._path)
        try:
            payload = self._cipher.decrypt(self._path.read_bytes())
            return _CODEC.validate_json(payload)
        except (FileNotFoundError, InvalidToken, ValidationError):
            # Missing, corrupt, or encrypted under a different key. Don't log
            # validation errors: they can contain the entire decrypted input.
            return {}

    def _write(self, entries: _Entries) -> None:
        payload = self._cipher.encrypt(_CODEC.dump_json(entries))
        atomic_write(self._path, payload)

    @contextmanager
    def edit(self) -> Iterator[_Entries]:
        check_private_file(self._lock)
        with FileLock(self._lock, mode=0o600, timeout=10):
            entries = self._read()
            for records in entries.values():
                for key in list(records):
                    if records[key].is_expired:
                        del records[key]
            yield entries
            self._write(entries)

    async def _get_managed_entry(self, *, collection: str, key: str) -> ManagedEntry | None:
        # Atomic replacement lets readers see a complete old or new snapshot.
        entries = await asyncio.to_thread(self._read)
        return entries.get(collection, {}).get(key)

    async def _put_managed_entry(
        self, *, collection: str, key: str, managed_entry: ManagedEntry
    ) -> None:
        def put() -> None:
            with self.edit() as entries:
                entries.setdefault(collection, {})[key] = managed_entry

        await asyncio.to_thread(put)

    async def _delete_managed_entry(self, *, collection: str, key: str) -> bool:
        def delete() -> bool:
            with self.edit() as entries:
                return entries.get(collection, {}).pop(key, None) is not None

        return await asyncio.to_thread(delete)
