"""Which chat turns are running and which were asked to stop, shared by every API process."""

from typing import Protocol
from uuid import uuid4

from clientbridge.core.config import get_settings
from clientbridge.core.errors import AppError

_END = (
    "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1], KEYS[2]) end; "
    "return 0"
)
_RENEW = (
    "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('EXPIRE', KEYS[1], ARGV[2]) end; "
    "return 0"
)
# long enough for the loop to see it, short enough that a stop never outlives its turn
_STOP_SECONDS = 120


class TurnState(Protocol):
    async def begin(self, conversation_id: str, seconds: int) -> str | None: ...
    async def renew(self, conversation_id: str, token: str, seconds: int) -> None: ...
    async def end(self, conversation_id: str, token: str) -> None: ...
    async def running(self, conversation_id: str) -> bool: ...
    async def stop(self, conversation_id: str) -> None: ...
    async def stopping(self, conversation_id: str) -> bool: ...


class RedisTurnState:
    async def _command(self, *args: str | int) -> object:
        from redis.asyncio import Redis
        from redis.exceptions import RedisError

        try:
            async with Redis.from_url(
                get_settings().redis_url, socket_connect_timeout=2, socket_timeout=2
            ) as redis:
                return await redis.execute_command(*args)
        except RedisError as error:
            raise AppError(
                "the chat is temporarily unavailable", code="locks_unavailable", status_code=503
            ) from error

    async def begin(self, conversation_id: str, seconds: int) -> str | None:
        """A token for ending the turn, or None while another turn runs."""
        token = uuid4().hex
        taken = await self._command("SET", _lock(conversation_id), token, "NX", "EX", seconds)
        if not taken:
            return None
        await self._command("DEL", _stop(conversation_id))
        return token

    async def renew(self, conversation_id: str, token: str, seconds: int) -> None:
        """Extend the turn's lock, only while this turn still holds it."""
        await self._command("EVAL", _RENEW, 1, _lock(conversation_id), token, seconds)

    async def end(self, conversation_id: str, token: str) -> None:
        try:
            await self._command(
                "EVAL", _END, 2, _lock(conversation_id), _stop(conversation_id), token
            )
        except AppError:
            return  # the lock lapses at its expiry

    async def running(self, conversation_id: str) -> bool:
        return bool(await self._command("EXISTS", _lock(conversation_id)))

    async def stop(self, conversation_id: str) -> None:
        await self._command("SET", _stop(conversation_id), "1", "EX", _STOP_SECONDS)

    async def stopping(self, conversation_id: str) -> bool:
        return bool(await self._command("EXISTS", _stop(conversation_id)))


def _lock(conversation_id: str) -> str:
    return f"lock:turn:{conversation_id}"


def _stop(conversation_id: str) -> str:
    return f"turn:stop:{conversation_id}"


def get_turn_state() -> TurnState:
    return RedisTurnState()
