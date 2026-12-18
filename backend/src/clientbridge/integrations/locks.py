"""Short locks shared by every API and worker process, each held until released or expired."""

from typing import Protocol
from uuid import uuid4

from clientbridge.core.errors import AppError
from clientbridge.core.shared_redis import shared_redis

_RELEASE = (
    "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end; return 0"
)


class Locks(Protocol):
    async def acquire(self, key: str, seconds: int) -> str | None: ...
    async def release(self, key: str, token: str) -> None: ...


class RedisLocks:
    async def _command(self, *args: str | int) -> object:
        from redis.exceptions import RedisError

        try:
            return await shared_redis().execute_command(*args)
        except RedisError as error:
            raise AppError(
                "locking is temporarily unavailable", code="locks_unavailable", status_code=503
            ) from error

    async def acquire(self, key: str, seconds: int) -> str | None:
        """A token for releasing the lock, or None while someone else holds it."""
        token = uuid4().hex
        taken = await self._command("SET", f"lock:{key}", token, "NX", "EX", seconds)
        return token if taken else None

    async def release(self, key: str, token: str) -> None:
        try:
            await self._command("EVAL", _RELEASE, 1, f"lock:{key}", token)
        except AppError:
            return  # the lock lapses at its expiry


def get_locks() -> Locks:
    return RedisLocks()
