"""The provider-neutral language model interface, the provider choice and each business's spend."""

import asyncio
import json
import logging
import re
import time
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from typing import Literal, Protocol

from clientbridge.core import clock
from clientbridge.core.config import AssistantTier, get_settings
from clientbridge.core.errors import AppError
from clientbridge.core.shared_redis import shared_redis
from clientbridge.core.zones import zone
from clientbridge.models.business import Plan

_log = logging.getLogger(__name__)
# a month's counter outlives the month, so a late call still counts against it
_SPEND_TTL_SECONDS = 62 * 24 * 3600
MICROS_PER_CENT = 10_000
_CHARS_PER_TOKEN = 4

type Json = str | int | float | bool | None | list[Json] | dict[str, Json]
type JsonObject = dict[str, Json]
Tier = AssistantTier
Role = Literal["user", "model"]
Thinking = Literal["minimal", "low", "medium", "high"]
StopReason = Literal["stop", "tool_calls", "max_tokens", "blocked", "other"]


class ModelUnavailable(AppError):
    status_code = 503
    code = "assistant_unavailable"


class SpendLimitReached(AppError):
    status_code = 429
    code = "assistant_limit"


@dataclass(frozen=True)
class Text:
    text: str
    provider: str | None = None


@dataclass(frozen=True)
class ToolCall:
    id: str
    name: str
    arguments: JsonObject
    provider: str | None = None


@dataclass(frozen=True)
class ToolResult:
    call_id: str
    name: str
    content: JsonObject
    provider: str | None = None


type Part = Text | ToolCall | ToolResult


@dataclass(frozen=True)
class Turn:
    role: Role
    parts: tuple[Part, ...]


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    parameters: JsonObject


@dataclass(frozen=True)
class Generation:
    tier: Tier
    system: str
    turns: tuple[Turn, ...]
    tools: tuple[Tool, ...] = ()
    output_schema: JsonObject | None = None
    max_tokens: int = 2048
    thinking: Thinking = "low"
    # a time.monotonic() instant: no attempt or retry runs past it
    deadline: float | None = None


@dataclass(frozen=True)
class Usage:
    model: str
    input: int = 0
    cached: int = 0
    thinking: int = 0
    output: int = 0


@dataclass(frozen=True)
class Generated:
    parts: tuple[Part, ...]
    stop: StopReason
    usage: Usage

    @property
    def text(self) -> str:
        return "".join(part.text for part in self.parts if isinstance(part, Text))

    @property
    def calls(self) -> tuple[ToolCall, ...]:
        return tuple(part for part in self.parts if isinstance(part, ToolCall))


@dataclass(frozen=True)
class Chunk:
    """A piece of a streamed answer; only the last one carries the stop reason and usage."""

    parts: tuple[Part, ...]
    stop: StopReason | None = None
    usage: Usage | None = None


class LanguageModel(Protocol):
    def stream(self, request: Generation) -> AsyncIterator[Chunk]: ...
    async def generate(self, request: Generation) -> Generated: ...


def assistant_offered(business_id: str) -> bool:
    """Whether a provider is configured and the business is in the pilot, when there is one."""
    settings = get_settings()
    pilot = settings.assistant_pilot()
    return bool(settings.assistant_provider) and (not pilot or business_id in pilot)


def without_links(text: str) -> str:
    """Text with the app's own links cut out, since a manage or pay link works as a password."""
    return _app_links(_link_bases()).sub("(link)", text)


def _link_bases() -> tuple[str, ...]:
    settings = get_settings()
    return (
        settings.book_base_url,
        settings.shop_base_url,
        settings.pay_base_url,
        settings.web_base_url,
        settings.api_base_url,
        settings.auth_public_url,
        settings.business_page_url,
    )


@lru_cache
def _app_links(bases: tuple[str, ...]) -> re.Pattern[str]:
    origins = [
        re.escape(base.rstrip("/")).replace(re.escape("{slug}"), "[a-z0-9-]+")
        for base in bases
        if base
    ]
    # the path stops before closing punctuation, so the sentence around the link stays whole
    return re.compile(rf"(?:{'|'.join(origins)})(?:[/?#]\S*[^\s.,;:!?)\]'\"])?", re.IGNORECASE)


def get_language_model() -> LanguageModel | None:
    settings = get_settings()
    if settings.assistant_provider != "gemini":
        return None
    return _gemini(
        settings.assistant_project,
        settings.assistant_location,
        tuple(sorted(settings.assistant_models.items())),
        settings.assistant_api_base,
    )


@lru_cache(maxsize=4)
def _gemini(
    project: str, location: str, models: tuple[tuple[Tier, str], ...], api_base: str
) -> LanguageModel:
    from clientbridge.integrations.gemini import GeminiModel

    return GeminiModel(project=project, location=location, models=dict(models), api_base=api_base)


def spend_limit_cents(plan: Plan | None) -> int:
    """The month's limit: Team's, or Premium's for Premium and a trial."""
    settings = get_settings()
    return settings.assistant_team_cents if plan == "team" else settings.assistant_premium_cents


def cost_micros(usage: Usage) -> int:
    """What a call cost in US micro-dollars; thinking is billed as output."""
    price = get_settings().assistant_prices.get(usage.model)
    if price is None:
        raise ModelUnavailable(f"no price for model {usage.model}", code="assistant_unpriced")
    fresh = max(usage.input - usage.cached, 0)
    cost = (
        fresh * price.input
        + usage.cached * price.cached
        + (usage.output + usage.thinking) * price.output
    )
    return int(cost.to_integral_value(rounding="ROUND_CEILING"))


def estimated_usage(request: Generation, written: Sequence[Part] = ()) -> Usage:
    """A cut-off call's likely bill at about four characters a token, since it reports none."""
    tools = sum(
        len(tool.name) + len(tool.description) + len(json.dumps(tool.parameters))
        for tool in request.tools
    )
    sent = len(request.system) + tools + sum(_chars(p) for t in request.turns for p in t.parts)
    return Usage(
        model=get_settings().assistant_models[request.tier],
        input=-(-sent // _CHARS_PER_TOKEN),
        output=-(-sum(_chars(part) for part in written) // _CHARS_PER_TOKEN),
    )


def _chars(part: Part) -> int:
    if isinstance(part, Text):
        return len(part.text)
    if isinstance(part, ToolCall):
        return len(part.name) + len(json.dumps(part.arguments))
    return len(part.name) + len(json.dumps(part.content))


def spend_month(now: datetime, timezone: str) -> str:
    """The business's own month, so its limit resets at its midnight."""
    return now.astimezone(zone(timezone)).strftime("%Y-%m")


class SpendStore(Protocol):
    async def spent(self, business_id: str, month: str) -> int: ...
    async def add(self, business_id: str, month: str, micros: int) -> int: ...


class RedisSpendStore:
    """Micro-dollars per business and month, shared by every API and worker process."""

    async def _command(self, *args: str | int) -> int:
        from redis.exceptions import RedisError

        try:
            result = await shared_redis().execute_command(*args)
        except RedisError as error:
            raise ModelUnavailable("assistant spend is temporarily unavailable") from error
        return int(result) if isinstance(result, (bytes, str, int)) else 0

    async def spent(self, business_id: str, month: str) -> int:
        return await self._command("GET", _spend_key(business_id, month))

    async def add(self, business_id: str, month: str, micros: int) -> int:
        script = (
            "local n = redis.call('INCRBY', KEYS[1], ARGV[1]); "
            "redis.call('EXPIRE', KEYS[1], ARGV[2]); return n"
        )
        key = _spend_key(business_id, month)
        return await self._command("EVAL", script, 1, key, micros, _SPEND_TTL_SECONDS)


def _spend_key(business_id: str, month: str) -> str:
    return f"assistant:spend:{business_id}:{month}"


def get_spend_store() -> SpendStore:
    return RedisSpendStore()


async def assert_spend_left(
    store: SpendStore, business_id: str, plan: Plan | None, timezone: str
) -> None:
    """Refuses a model call once the business has spent its month's limit."""
    spent = await store.spent(business_id, spend_month(clock.now(), timezone))
    if spent >= spend_limit_cents(plan) * MICROS_PER_CENT:
        raise SpendLimitReached("the assistant has reached this month's spending limit")


async def record_spend(store: SpendStore, business_id: str, usage: Usage, timezone: str) -> int:
    """Adds a call's cost to the business's month; a lost count is logged, not raised."""
    cost = cost_micros(usage)
    try:
        await store.add(business_id, spend_month(clock.now(), timezone), cost)
    except ModelUnavailable:
        _log.warning("could not record %s micro-dollars for %s", cost, business_id)
    # the Redis counter lapses, so this line is the lasting record of cost per business
    _log.info(
        "assistant spend",
        extra={"business": business_id, "model": usage.model, "cost_micros": cost},
    )
    return cost


async def generate_counted(
    model: LanguageModel,
    request: Generation,
    *,
    store: SpendStore,
    business_id: str,
    timezone: str,
    ends: float,
) -> Generated:
    """One call cut off at `ends`; a cut-off call reports no usage, though its input is billed."""
    try:
        generated = await asyncio.wait_for(model.generate(request), max(ends - time.monotonic(), 0))
    except TimeoutError as error:
        await record_spend(store, business_id, estimated_usage(request), timezone)
        raise ModelUnavailable("the model call ran past its deadline") from error
    except ModelUnavailable:
        if time.monotonic() >= ends:
            await record_spend(store, business_id, estimated_usage(request), timezone)
        raise
    await record_spend(store, business_id, generated.usage, timezone)
    return generated
