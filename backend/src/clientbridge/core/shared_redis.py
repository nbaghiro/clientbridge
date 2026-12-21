"""One pooled Redis client per event loop, shared by the locks, turns, spend and rate limits."""

import asyncio
from weakref import WeakKeyDictionary

from redis.asyncio import Redis

from clientbridge.core.config import get_settings

_CONNECT_SECONDS = 2
# a pool's connections belong to the loop that opened them, so each loop keeps its own
_CLIENTS: WeakKeyDictionary[asyncio.AbstractEventLoop, dict[str, Redis]] = WeakKeyDictionary()


def shared_redis() -> Redis:
    url = get_settings().redis_url
    clients = _CLIENTS.setdefault(asyncio.get_running_loop(), {})
    client = clients.get(url)
    if client is None:
        client = Redis.from_url(
            url, socket_connect_timeout=_CONNECT_SECONDS, socket_timeout=_CONNECT_SECONDS
        )
        clients[url] = client
    return client
