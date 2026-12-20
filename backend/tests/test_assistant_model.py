import asyncio
import json
import logging
import secrets
import time
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal

import httpx
import pytest
from e2e.model import (
    INVENTED_AMOUNT,
    PROJECT,
    ModelStandIn,
    ScenarioError,
    Scenarios,
    fail_next,
    load_scenarios,
    model_stand_in,
    signature,
    taken,
)
from google.oauth2.credentials import Credentials
from pydantic import BaseModel, Field, ValidationError
from redis.asyncio import Redis

from clientbridge.core import clock
from clientbridge.core.config import get_settings
from clientbridge.integrations.gemini import GeminiModel, vertex_schema
from clientbridge.integrations.llm import (
    Chunk,
    Generation,
    Json,
    JsonObject,
    ModelUnavailable,
    RedisSpendStore,
    SpendLimitReached,
    Text,
    Tool,
    ToolCall,
    ToolResult,
    Turn,
    Usage,
    assert_spend_left,
    assistant_offered,
    cost_micros,
    get_language_model,
    get_spend_store,
    record_spend,
    spend_limit_cents,
    spend_month,
    without_links,
)
from clientbridge.integrations.turns import RedisTurnState
from clientbridge.services.assistant import REQUEST_CHECK_SCHEMA
from clientbridge.services.playbooks import DECISION_SCHEMA
from tests.conftest import BIZ
from tests.helpers import EnvSettings
from tests.llm import ZONE, FakeLanguageModel, MemorySpendStore, calls, says

MODEL = "gemini-3.8-flash"
REGION = "northamerica-northeast1"
VERTEX = f"https://{REGION}-aiplatform.googleapis.com"
MODEL_PATH = f"/v1/projects/p/locations/{REGION}/publishers/google/models/{MODEL}"
STANDIN = "http://127.0.0.1:8799"
SIGNATURE = "c2lnbmF0dXJl"  # base64 of b"signature"

type Reply = Callable[[httpx.Request], httpx.Response]


class Vertex:
    """Answers the adapter's requests in process, the way Vertex AI's REST API does."""

    def __init__(self, *replies: httpx.Response) -> None:
        self.requests: list[httpx.Request] = []
        self._replies = list(replies)

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        return self._replies.pop(0)

    def body(self, index: int = 0) -> JsonObject:
        body = json.loads(self.requests[index].content)
        assert isinstance(body, dict)
        return body


def dig(value: Json, *path: str | int) -> Json:
    for step in path:
        if isinstance(step, int):
            assert isinstance(value, list)
            value = value[step]
        else:
            assert isinstance(value, dict)
            value = value[step]
    return value


class Slept:
    def __init__(self) -> None:
        self.delays: list[float] = []

    async def __call__(self, seconds: float) -> None:
        self.delays.append(seconds)


def _model(vertex: Vertex, slept: Slept | None = None, *, api_base: str = "") -> GeminiModel:
    return GeminiModel(
        project="p",
        location=REGION,
        models={"fast": MODEL, "chat": MODEL},
        api_base=api_base,
        http=httpx.AsyncClient(transport=httpx.MockTransport(vertex)),
        credentials=Credentials(token="service-account"),
        sleep=slept or Slept(),
    )


def _answer(parts: list[JsonObject], finish: str = "STOP", /, **usage: int) -> JsonObject:
    content: JsonObject = {"role": "model", "parts": [*parts]}
    metadata: JsonObject = {**usage}
    return {
        "candidates": [{"content": content, "finishReason": finish}],
        "usageMetadata": metadata,
    }


def _ok(payload: JsonObject) -> httpx.Response:
    return httpx.Response(200, json=payload)


def _error(status: int) -> httpx.Response:
    return httpx.Response(status, json={"error": {"code": status, "message": "x", "status": "X"}})


def _events(*payloads: JsonObject) -> httpx.Response:
    text = "".join(f"data: {json.dumps(payload)}\r\n\r\n" for payload in payloads)
    return httpx.Response(200, text=text, headers={"content-type": "text/event-stream"})


def _ask(output_schema: JsonObject | None = None) -> Generation:
    turn = Turn(role="user", parts=(Text("When is Mia's next visit?"),))
    return Generation(
        tier="chat", system="You help a business.", turns=(turn,), output_schema=output_schema
    )


class Lookup(BaseModel):
    kind: Literal["client", "booking"]
    query: str = Field(max_length=80, description="what to look for")


class Search(BaseModel):
    lookups: list[Lookup] = Field(max_length=3)
    limit: int | None = Field(default=None, ge=1, le=50)


async def test_a_request_reaches_the_montreal_endpoint_with_the_whole_history() -> None:
    vertex = Vertex(_ok(_answer([{"text": "Tuesday at 10."}], promptTokenCount=12)))
    history = (
        Turn(role="user", parts=(Text("Find Mia"),)),
        Turn(
            role="model",
            parts=(
                Text("Looking", provider=SIGNATURE),
                ToolCall("local-1", "read_clients", {"query": "Mia"}, provider=SIGNATURE),
                ToolCall("fc-7", "read_bookings", {"client": "cli_1"}),
            ),
        ),
        Turn(
            role="user",
            parts=(
                ToolResult("local-1", "read_clients", {"rows": [{"id": "cli_1"}]}),
                ToolResult("fc-7", "read_bookings", {"rows": []}),
            ),
        ),
    )
    tool = Tool("read_clients", "Finds clients by name.", Search.model_json_schema())
    bare = Tool("read_team", "Lists the team.", {"type": "object", "properties": {}})
    request = Generation(
        tier="fast",
        system="sys",
        turns=history,
        tools=(tool, bare),
        max_tokens=300,
        thinking="medium",
    )

    generated = await _model(vertex).generate(request)

    assert str(vertex.requests[0].url) == f"{VERTEX}{MODEL_PATH}:generateContent"
    assert vertex.requests[0].headers["authorization"] == "Bearer service-account"
    body = vertex.body()
    assert body["systemInstruction"] == {"parts": [{"text": "sys"}], "role": "user"}
    assert body["contents"] == [
        {"role": "user", "parts": [{"text": "Find Mia"}]},
        {
            "role": "model",
            "parts": [
                {"text": "Looking", "thoughtSignature": SIGNATURE},
                {
                    "functionCall": {"name": "read_clients", "args": {"query": "Mia"}},
                    "thoughtSignature": SIGNATURE,
                },
                {
                    "functionCall": {
                        "id": "fc-7",
                        "name": "read_bookings",
                        "args": {"client": "cli_1"},
                    }
                },
            ],
        },
        {
            "role": "user",
            "parts": [
                {
                    "functionResponse": {
                        "name": "read_clients",
                        "response": {"rows": [{"id": "cli_1"}]},
                    }
                },
                {
                    "functionResponse": {
                        "id": "fc-7",
                        "name": "read_bookings",
                        "response": {"rows": []},
                    }
                },
            ],
        },
    ]
    assert dig(body, "generationConfig", "maxOutputTokens") == 300
    assert dig(body, "generationConfig", "thinkingConfig", "thinking_level") == "MEDIUM"
    declaration = dig(body, "tools", 0, "functionDeclarations", 0)
    assert dig(declaration, "name") == "read_clients"
    assert dig(declaration, "parameters", "required") == ["lookups"]
    lookups = dig(declaration, "parameters", "properties", "lookups")
    assert dig(lookups, "max_items") == 3
    assert dig(lookups, "items", "properties", "kind", "enum") == ["client", "booking"]
    assert dig(lookups, "items", "properties", "query") == {
        "description": "what to look for",
        "type": "STRING",
    }
    limit = dig(declaration, "parameters", "properties", "limit")
    assert dig(limit, "nullable") is True
    assert dig(limit, "type") == "INTEGER"
    assert dig(body, "tools", 0, "functionDeclarations", 1) == {
        "name": "read_team",
        "description": "Lists the team.",
    }
    assert "automaticFunctionCalling" not in json.dumps(body)
    assert generated.text == "Tuesday at 10."
    assert generated.stop == "stop"
    assert generated.usage == Usage(model=MODEL, input=12)


async def test_an_answer_keeps_its_signatures_and_names_calls_vertex_left_unnamed() -> None:
    parts: list[JsonObject] = [
        {"text": "thinking", "thought": True},
        {"text": "Let me check.", "thoughtSignature": SIGNATURE},
        {"functionCall": {"name": "read_clients", "args": {"query": "Mia"}}},
        {"functionCall": {"id": "fc-2", "name": "read_bookings", "args": {}}},
    ]
    usage = {
        "promptTokenCount": 900,
        "cachedContentTokenCount": 600,
        "thoughtsTokenCount": 40,
        "candidatesTokenCount": 25,
    }
    vertex = Vertex(_ok(_answer(parts, **usage)))

    generated = await _model(vertex).generate(_ask())

    unnamed = generated.parts[1]
    assert isinstance(unnamed, ToolCall) and unnamed.id.startswith("local-")
    assert generated.parts == (
        Text("Let me check.", provider=SIGNATURE),
        ToolCall(unnamed.id, "read_clients", {"query": "Mia"}),
        ToolCall("fc-2", "read_bookings", {}),
    )
    assert generated.calls == generated.parts[1:]
    assert generated.stop == "tool_calls"
    assert generated.usage == Usage(model=MODEL, input=900, cached=600, thinking=40, output=25)


async def test_unnamed_calls_get_ids_that_never_repeat_across_rounds() -> None:
    unnamed: list[JsonObject] = [{"functionCall": {"name": "read_clients", "args": {}}}]
    vertex = Vertex(
        _ok(_answer(unnamed)),
        _events(_answer(unnamed)),
    )
    model = _model(vertex)

    first = (await model.generate(_ask())).calls
    second = [
        part
        for chunk in [chunk async for chunk in model.stream(_ask())]
        for part in chunk.parts
        if isinstance(part, ToolCall)
    ]

    assert len(first) == len(second) == 1
    assert first[0].id != second[0].id


async def test_an_empty_text_part_is_dropped_so_no_turn_is_left_empty() -> None:
    generated = await _model(Vertex(_ok(_answer([{"text": ""}], "SAFETY")))).generate(_ask())
    assert generated.parts == ()
    assert generated.stop == "blocked"


@pytest.mark.parametrize(
    ("payload", "stop"),
    [
        (_answer([{"text": "cut"}], "MAX_TOKENS"), "max_tokens"),
        (_answer([], "SAFETY"), "blocked"),
        (_answer([], "MALFORMED_FUNCTION_CALL"), "other"),
        ({"promptFeedback": {"blockReason": "PROHIBITED_CONTENT"}}, "blocked"),
    ],
)
async def test_each_finish_reason_maps_to_a_stop(payload: JsonObject, stop: str) -> None:
    generated = await _model(Vertex(_ok(payload))).generate(_ask())
    assert generated.stop == stop


async def test_an_output_schema_asks_for_json() -> None:
    vertex = Vertex(_ok(_answer([{"text": "{}"}])))
    await _model(vertex).generate(_ask(output_schema=Lookup.model_json_schema()))
    config = dig(vertex.body(), "generationConfig")
    assert dig(config, "responseMimeType") == "application/json"
    assert dig(config, "responseSchema", "required") == ["kind", "query"]


async def test_a_stream_yields_parts_then_the_stop_and_usage() -> None:
    vertex = Vertex(
        _events(
            {"candidates": [{"content": {"role": "model", "parts": [{"text": "Tues"}]}}]},
            {"candidates": [{"content": {"role": "model", "parts": [{"text": "day"}]}}]},
            _answer(
                [{"functionCall": {"name": "open_record", "args": {"id": "bkg_1"}}}],
                promptTokenCount=50,
                candidatesTokenCount=9,
            ),
        )
    )

    chunks = [chunk async for chunk in _model(vertex).stream(_ask())]

    url = str(vertex.requests[0].url)
    assert url == f"{VERTEX}{MODEL_PATH}:streamGenerateContent?alt=sse"
    unnamed = chunks[2].parts[0]
    assert isinstance(unnamed, ToolCall) and unnamed.id.startswith("local-")
    assert chunks == [
        Chunk(parts=(Text("Tues"),)),
        Chunk(parts=(Text("day"),)),
        Chunk(parts=(ToolCall(unnamed.id, "open_record", {"id": "bkg_1"}),)),
        Chunk(parts=(), stop="tool_calls", usage=Usage(model=MODEL, input=50, output=9)),
    ]


async def test_an_empty_stream_still_ends_with_a_stop() -> None:
    chunks = [chunk async for chunk in _model(Vertex(_events())).stream(_ask())]
    assert chunks == [Chunk(parts=(), stop="other", usage=Usage(model=MODEL))]


async def test_a_rate_limit_and_a_server_error_are_retried_with_backoff() -> None:
    slept = Slept()
    vertex = Vertex(_error(429), _error(503), _ok(_answer([{"text": "ok"}])))
    generated = await _model(vertex, slept).generate(_ask())
    assert generated.text == "ok"
    assert slept.delays == [1.0, 4.0]


async def test_a_model_that_keeps_failing_is_unavailable(caplog: pytest.LogCaptureFixture) -> None:
    slept = Slept()
    vertex = Vertex(_error(500), _error(500), _error(500))
    with pytest.raises(ModelUnavailable) as refused:
        await _model(vertex, slept).generate(_ask())
    assert refused.value.code == "assistant_unavailable"
    assert len(vertex.requests) == 3
    assert slept.delays == [1.0, 4.0]
    assert "assistant model call failed" in caplog.text


async def test_a_refused_request_is_not_retried() -> None:
    slept = Slept()
    vertex = Vertex(_error(400))
    with pytest.raises(ModelUnavailable):
        await _model(vertex, slept).generate(_ask())
    assert len(vertex.requests) == 1
    assert slept.delays == []


async def test_a_lost_connection_is_retried() -> None:
    answers = [httpx.ConnectError("reset"), _ok(_answer([{"text": "ok"}]))]

    def flaky(request: httpx.Request) -> httpx.Response:
        answer = answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer

    model = GeminiModel(
        project="p",
        location=REGION,
        models={"fast": MODEL, "chat": MODEL},
        http=httpx.AsyncClient(transport=httpx.MockTransport(flaky)),
        credentials=Credentials(token="service-account"),
        sleep=Slept(),
    )
    assert (await model.generate(_ask())).text == "ok"


async def test_a_stream_is_retried_only_before_its_first_part() -> None:
    slept = Slept()
    vertex = Vertex(_error(429), _events(_answer([{"text": "ok"}])))
    chunks = [chunk async for chunk in _model(vertex, slept).stream(_ask())]
    assert chunks[0] == Chunk(parts=(Text("ok"),))
    assert chunks[-1].stop == "stop"
    assert slept.delays == [1.0]

    vertex = Vertex(_error(500), _error(500), _error(500))
    with pytest.raises(ModelUnavailable):
        [chunk async for chunk in _model(vertex, Slept()).stream(_ask())]
    assert len(vertex.requests) == 3


async def test_a_deadline_caps_each_attempt_and_stops_retries_that_would_pass_it() -> None:
    soon = Generation(
        tier="chat",
        system="You help a business.",
        turns=_ask().turns,
        deadline=time.monotonic() + 3.0,
    )
    vertex = Vertex(_ok(_answer([{"text": "ok"}])))
    assert (await _model(vertex).generate(soon)).text == "ok"
    timeout = vertex.requests[0].extensions["timeout"]
    assert 0 < timeout["read"] <= 3.0
    assert str(vertex.requests[0].url).startswith(f"{VERTEX}{MODEL_PATH}")

    # the second backoff (4 seconds) would end past the deadline, so it isn't waited out
    slept = Slept()
    vertex = Vertex(_error(429), _error(503), _ok(_answer([{"text": "late"}])))
    with pytest.raises(ModelUnavailable):
        await _model(vertex, slept).generate(soon)
    assert slept.delays == [1.0]
    assert len(vertex.requests) == 2

    past = Generation(tier="chat", system="x", turns=_ask().turns, deadline=time.monotonic() - 1.0)
    vertex = Vertex()
    with pytest.raises(ModelUnavailable) as late:
        [chunk async for chunk in _model(vertex).stream(past)]
    assert late.value.code == "assistant_timeout"
    assert vertex.requests == []


async def test_each_call_logs_one_usage_line(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="clientbridge.integrations.gemini")
    vertex = Vertex(_ok(_answer([{"text": "ok"}], promptTokenCount=7, candidatesTokenCount=2)))
    await _model(vertex).generate(_ask())
    [line] = [r for r in caplog.records if r.getMessage() == "assistant model call"]
    assert line.__dict__["model"] == MODEL
    assert line.__dict__["input_tokens"] == 7
    assert line.__dict__["output_tokens"] == 2
    assert "Mia" not in caplog.text


async def test_the_stand_in_gets_every_request_with_a_placeholder_token() -> None:
    vertex = Vertex(_ok(_answer([{"text": "ok"}])), _events(_answer([{"text": "ok"}])))
    model = _model(vertex, api_base=STANDIN)
    await model.generate(_ask())
    [chunk async for chunk in model.stream(_ask())]
    assert [str(r.url) for r in vertex.requests] == [
        f"{STANDIN}{MODEL_PATH}:generateContent",
        f"{STANDIN}{MODEL_PATH}:streamGenerateContent?alt=sse",
    ]
    assert all("googleapis.com" not in str(r.url) for r in vertex.requests)
    assert {r.headers["authorization"] for r in vertex.requests} == {"Bearer stand-in"}


def test_schemas_are_cut_to_the_vertex_subset() -> None:
    schema: JsonObject = {
        "title": "Move",
        "type": "object",
        "additionalProperties": False,
        "$defs": {"Slot": {"type": "object", "properties": {"start": {"type": "string"}}}},
        "properties": {
            "slot": {"$ref": "#/$defs/Slot", "description": "the new time"},
            "note": {"type": ["string", "null"], "maxLength": 300, "default": None},
            "mode": {"const": "move"},
            "either": {"anyOf": [{"type": "string"}, {"type": "integer"}], "description": "x"},
            "count": {"type": ["integer", "number"]},
            "size": {"enum": [1, 2]},
        },
        "required": ["slot", "missing"],
    }
    assert vertex_schema(schema) == {
        "type": "object",
        "properties": {
            "slot": {
                "type": "object",
                "properties": {"start": {"type": "string"}},
                "description": "the new time",
            },
            "note": {"type": "string", "nullable": True},
            "mode": {"enum": ["move"], "type": "string"},
            "either": {"anyOf": [{"type": "string"}, {"type": "integer"}], "description": "x"},
            "count": {"anyOf": [{"type": "integer"}, {"type": "number"}]},
            "size": {},
        },
        "required": ["slot"],
    }
    with pytest.raises(ValueError, match="unresolved"):
        vertex_schema({"$ref": "#/$defs/Gone"})


def test_no_provider_means_no_model(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(get_settings(), "assistant_provider", "")
    assert get_language_model() is None
    assert not assistant_offered(BIZ)


def test_gemini_is_built_from_the_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    settings = get_settings()
    monkeypatch.setattr(settings, "assistant_provider", "gemini")
    monkeypatch.setattr(settings, "assistant_project", "clientbridge-test")
    monkeypatch.setattr(settings, "assistant_api_base", STANDIN)
    model = get_language_model()
    assert isinstance(model, GeminiModel)
    assert get_language_model() is model


def test_a_pilot_offers_the_assistant_only_to_its_businesses(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = get_settings()
    monkeypatch.setattr(settings, "assistant_provider", "gemini")
    assert assistant_offered(BIZ)
    monkeypatch.setattr(settings, "assistant_pilot_businesses", f" biz_other , {BIZ},")
    assert settings.assistant_pilot() == {"biz_other", BIZ}
    assert assistant_offered(BIZ)
    monkeypatch.setattr(settings, "assistant_pilot_businesses", "biz_other")
    assert not assistant_offered(BIZ)


def test_a_provider_needs_a_project_and_a_price_for_each_model() -> None:
    with pytest.raises(ValidationError, match="ASSISTANT_PROJECT"):
        EnvSettings(assistant_provider="gemini")
    with pytest.raises(ValidationError, match="ASSISTANT_MODELS needs a model for chat"):
        EnvSettings(
            assistant_provider="gemini", assistant_project="p", assistant_models={"fast": MODEL}
        )
    with pytest.raises(ValidationError, match="ASSISTANT_PRICES needs a price for gemini-9"):
        EnvSettings(
            assistant_provider="gemini",
            assistant_project="p",
            assistant_models={"fast": MODEL, "chat": "gemini-9"},
        )
    configured = EnvSettings(assistant_provider="gemini", assistant_project="p")
    assert configured.assistant_location == REGION
    assert configured.assistant_models == {"fast": MODEL, "chat": MODEL}
    assert EnvSettings().assistant_provider == ""


def test_a_call_costs_fresh_cached_and_output_tokens_at_their_prices() -> None:
    usage = Usage(model=MODEL, input=1_000_000, cached=400_000, thinking=100_000, output=100_000)
    # 0.6M fresh at $1.65, 0.4M cached at $0.165 and 0.2M output at $8.25, in micro-dollars
    assert cost_micros(usage) == 990_000 + 66_000 + 1_650_000
    assert cost_micros(Usage(model=MODEL, input=1)) == 2
    with pytest.raises(ModelUnavailable, match="no price"):
        cost_micros(Usage(model="gemini-9"))


def test_each_plan_has_its_monthly_limit() -> None:
    assert spend_limit_cents("premium") == 2000
    assert spend_limit_cents(None) == 2000
    assert spend_limit_cents("team") == 4000


async def test_the_spend_limit_stops_calls_until_the_next_month() -> None:
    store = MemorySpendStore()
    month = spend_month(clock.now(), ZONE)
    store.micros[(BIZ, month)] = 2000 * 10_000 - 1
    await assert_spend_left(store, BIZ, "premium", ZONE)
    await record_spend(store, BIZ, Usage(model=MODEL, output=1), ZONE)
    with pytest.raises(SpendLimitReached) as refused:
        await assert_spend_left(store, BIZ, "premium", ZONE)
    assert refused.value.code == "assistant_limit"
    await assert_spend_left(store, BIZ, "team", ZONE)
    await assert_spend_left(store, "biz_other", "premium", ZONE)
    clock.travel(clock.now() + timedelta(days=31))
    await assert_spend_left(store, BIZ, "premium", ZONE)


async def test_the_spend_month_is_the_business_s_own_month() -> None:
    store = MemorySpendStore()
    # 11:30 p.m. on Oct 31 in Vancouver is already November in UTC
    clock.travel(datetime(2026, 11, 1, 6, 30, tzinfo=UTC), tick=False)
    assert spend_month(clock.now(), ZONE) == "2026-10"
    assert spend_month(clock.now(), "UTC") == "2026-11"
    await record_spend(store, BIZ, Usage(model=MODEL, output=1), ZONE)
    assert set(store.micros) == {(BIZ, "2026-10")}


async def test_each_recorded_spend_logs_its_business_and_cost(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO, logger="clientbridge.integrations.llm")
    cost = await record_spend(MemorySpendStore(), BIZ, Usage(model=MODEL, input=1), ZONE)
    [line] = [r for r in caplog.records if r.getMessage() == "assistant spend"]
    assert {key: line.__dict__[key] for key in ("business", "model", "cost_micros")} == {
        "business": BIZ,
        "model": MODEL,
        "cost_micros": cost,
    }


def test_the_apps_own_links_are_cut_and_others_kept() -> None:
    settings = get_settings()
    page = settings.business_page_url.format(slug="birchbark")
    text = (
        f"Manage it at {settings.book_base_url}/m/tok_1. Pay at {settings.pay_base_url}/p/tok_2, "
        f"see {page}/about or https://example.com/hours"
    )
    assert without_links(text) == (
        "Manage it at (link). Pay at (link), see (link) or https://example.com/hours"
    )


async def test_spend_is_shared_through_redis() -> None:
    store = RedisSpendStore()
    business = f"biz_{secrets.token_hex(8)}"
    assert await store.spent(business, "2026-10") == 0
    assert await store.add(business, "2026-10", 250) == 250
    assert await RedisSpendStore().add(business, "2026-10", 50) == 300
    assert await store.spent(business, "2026-10") == 300
    assert await store.spent(business, "2026-11") == 0


async def test_redis_commands_share_one_pooled_client(monkeypatch: pytest.MonkeyPatch) -> None:
    opened: list[str] = []
    original = Redis.from_url

    def counted(url: str, *, socket_connect_timeout: int, socket_timeout: int) -> Redis:
        opened.append(url)
        return original(
            url, socket_connect_timeout=socket_connect_timeout, socket_timeout=socket_timeout
        )

    monkeypatch.setattr(Redis, "from_url", counted)
    store, turns = RedisSpendStore(), RedisTurnState()
    for _ in range(5):
        await store.spent(f"biz_{secrets.token_hex(4)}", "2026-10")
        await turns.stopping("cnv_shared")
    assert len(opened) <= 1


async def test_without_redis_calls_stop_but_a_finished_call_is_kept(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setattr(get_settings(), "redis_url", "redis://127.0.0.1:1/0")
    with pytest.raises(ModelUnavailable):
        await assert_spend_left(RedisSpendStore(), BIZ, "premium", ZONE)
    assert await record_spend(RedisSpendStore(), BIZ, Usage(model=MODEL, output=1), ZONE) == 9
    assert "could not record" in caplog.text


async def test_the_fake_model_streams_its_queued_answers() -> None:
    model = FakeLanguageModel(calls("read_clients", {"query": "Mia"}), ModelUnavailable("down"))
    model.queue(says("Tuesday"))
    first = await model.generate(_ask())
    assert first.calls[0].name == "read_clients"
    with pytest.raises(ModelUnavailable):
        await model.generate(_ask())
    chunks = [chunk async for chunk in model.stream(_ask())]
    assert chunks[0] == Chunk(parts=(Text("Tuesday"),))
    assert chunks[-1].stop == "stop"
    assert (await model.generate(_ask())).text == "ok"
    assert len(model.requests) == 4
    assert isinstance(get_spend_store(), RedisSpendStore)


SCRIPTED: Scenarios = {
    "who is booked today": [
        {"calls": [{"name": "read_bookings", "args": {"day": "today"}}]},
        {"say": "Today you have {{read_bookings.rows.0.client}}."},
    ],
    "look both up": [
        {
            "calls": [
                {"name": "read_clients", "args": {"query": "{{question}}"}},
                {"name": "read_invoices", "args": {}},
            ]
        }
    ],
    "broken script": [{"say": "{{read_clients.rows.0.name}}"}],
    "what do you remember": [{"say": "I remember: {{memories}}"}],
    "about this record": [
        {"calls": [{"name": "open_record", "args": {"type": "{{opened_from.type}}", "id": "x"}}]},
        {"say": "{{opened_from.id}} from {{weeks.last_start}} to {{weeks.last_end}}"},
    ],
    "two invoice reads": [
        {"calls": [{"name": "read_invoices", "args": {}}, {"name": "read_invoices", "args": {}}]},
        {"say": "{{read_invoices.rows.0.id}} then {{read_invoices#2.rows.0.id}}"},
    ],
}
TOKEN = "case-7f3a9c"


class Draft(BaseModel):
    needs_reply: bool
    text: str
    kind: Literal["reply", "question"]


@pytest.fixture
def stand_in(tmp_path: Path) -> Iterator[ModelStandIn]:
    with model_stand_in(tmp_path / "model", SCRIPTED) as running:
        yield running


def _stand_in_model(stand_in: ModelStandIn, slept: Slept | None = None) -> GeminiModel:
    return GeminiModel(
        project=PROJECT,
        location=REGION,
        models={"fast": MODEL, "chat": MODEL},
        api_base=stand_in.url,
        sleep=slept or Slept(),
    )


def _chat(*turns: Turn, output_schema: JsonObject | None = None) -> Generation:
    return Generation(
        tier="chat", system="You help a business.", turns=turns, output_schema=output_schema
    )


def _user(text: str) -> Turn:
    return Turn(role="user", parts=(Text(text),))


def _logged(stand_in: ModelStandIn) -> list[JsonObject]:
    lines = (stand_in.faults.parent / "requests.log").read_text().splitlines()
    return [json.loads(line) for line in lines]


async def test_the_stand_in_plays_a_scripted_chat_through_the_adapter(
    stand_in: ModelStandIn,
) -> None:
    model = _stand_in_model(stand_in)
    question = _user("Who is booked today?")

    first = [chunk async for chunk in model.stream(_chat(question))]

    [call] = [part for chunk in first for part in chunk.parts]
    assert isinstance(call, ToolCall)
    assert (call.name, call.arguments) == ("read_bookings", {"day": "today"})
    assert call.provider == signature("read_bookings")
    assert first[-1].stop == "tool_calls"
    result = ToolResult(call.id, "read_bookings", {"rows": [{"id": "bk_1", "client": "Mia"}]})
    history = (question, Turn(role="model", parts=(call,)), Turn(role="user", parts=(result,)))

    second = [chunk async for chunk in model.stream(_chat(*history))]

    texts = [part.text for chunk in second for part in chunk.parts if isinstance(part, Text)]
    assert "".join(texts) == "Today you have Mia."
    assert texts == ["Today you ", "have Mia."]
    assert second[-1].stop == "stop"
    usage = second[-1].usage
    assert usage is not None and usage.input > 0 and usage.output > 0
    assert [line["method"] for line in _logged(stand_in)] == ["streamGenerateContent"] * 2


async def test_the_stand_in_follows_tool_results_once_a_script_ends(
    stand_in: ModelStandIn,
) -> None:
    model = _stand_in_model(stand_in)
    question = _user("Look both up for Mia")
    asked = await model.generate(_chat(question))
    assert [(c.name, c.arguments) for c in asked.calls] == [
        ("read_clients", {"query": "Look both up for Mia"}),
        ("read_invoices", {}),
    ]
    results = (
        ToolResult(asked.calls[0].id, "read_clients", {"rows": [{"id": "cl_1", "name": "Mia"}]}),
        ToolResult(asked.calls[1].id, "read_invoices", {"rows": [], "next": None}),
    )
    history = (question, Turn(role="model", parts=asked.calls), Turn(role="user", parts=results))

    answered = await model.generate(_chat(*history))

    assert answered.text == "Here is what I found:\n- cl_1, Mia"
    plain = await model.generate(_chat(_user("Anything new?")))
    assert plain.text == "Here is my answer to: Anything new?"


async def test_the_stand_in_refuses_a_history_without_its_signatures(
    stand_in: ModelStandIn,
) -> None:
    unsigned = ToolCall("local-0", "read_bookings", {"day": "today"})
    result = ToolResult("local-0", "read_bookings", {"rows": []})
    history = (
        _user("Who is booked today?"),
        Turn(role="model", parts=(unsigned,)),
        Turn(role="user", parts=(result,)),
    )
    with pytest.raises(ModelUnavailable):
        await _stand_in_model(stand_in).generate(_chat(*history))
    assert [line["status"] for line in _logged(stand_in)] == [400]


async def test_a_broken_script_fails_the_call_visibly(stand_in: ModelStandIn) -> None:
    with pytest.raises(ModelUnavailable):
        await _stand_in_model(stand_in).generate(_chat(_user("Run the broken script")))


async def test_a_playbook_draft_repeats_its_facts_unless_a_case_invents_one(
    stand_in: ModelStandIn,
) -> None:
    model = _stand_in_model(stand_in)
    prompt = f"Client wrote: can I pay later? {TOKEN}\n\nFacts:\n- $45.00 due Tue, Oct 13\n- Mia\n"
    fail_next(stand_in.faults, TOKEN, "amount")

    invented = await model.generate(_chat(_user(prompt)))
    honest = await model.generate(_chat(_user(prompt)))

    assert (
        invented.text
        == f"Thanks for your message. $45.00 due Tue, Oct 13 Mia The total is {INVENTED_AMOUNT}."
    )
    assert honest.text == "Thanks for your message. $45.00 due Tue, Oct 13 Mia"
    assert [line["fault"] for line in _logged(stand_in)] == ["amount", None]


async def test_an_output_schema_gets_json_that_fits_it(stand_in: ModelStandIn) -> None:
    prompt = "Does this need a reply?\nFacts:\n- Mia asked about parking"
    generated = await _stand_in_model(stand_in).generate(
        _chat(_user(prompt), output_schema=Draft.model_json_schema())
    )
    draft = Draft.model_validate_json(generated.text)
    assert draft == Draft(
        needs_reply=True, text="Thanks for your message. Mia asked about parking", kind="reply"
    )


# the question a bare yes answers, which names both changes
OFFER = "Shall I refund Marcus's last payment and text him?"


@pytest.mark.parametrize(
    ("said", "offered", "question", "asked"),
    [
        (["What did Marcus say?"], [], OFFER, False),
        (["What did Marcus say?", "Yes, go ahead."], ["Refunds", "Texts"], OFFER, True),
        (["What did Marcus say?", "Yes, go ahead."], ["Refunds", "Texts"], "Anything else?", False),
        (["What did Marcus say?", "Yes, go ahead."], ["Refunds"], OFFER, False),
        (["What did Marcus say?", "Yes, go ahead."], [], OFFER, False),
        (["Refund Marcus's last payment and text them"], [], OFFER, True),
        (["Refund Marcus's last payment"], [], OFFER, False),
        (["Remember that we close on Sundays"], [], OFFER, True),
    ],
)
async def test_the_stand_in_answers_the_request_check_from_the_persons_words(
    stand_in: ModelStandIn, said: list[str], offered: list[str], question: str, asked: bool
) -> None:
    changes = ["Refunds all or part of a payment.", "Texts a client."]
    if said[0].startswith("Remember"):
        changes = ["Saves a short note the assistant reads in every chat."]
    shown = [change for change in changes if change.split()[0] in offered]
    request = json.dumps(
        {
            "person_said": said,
            "changes": changes,
            "offered": shown,
            "assistant_asked": question if shown else None,
        }
    )
    generated = await _stand_in_model(stand_in).generate(
        _chat(_user(request), output_schema=REQUEST_CHECK_SCHEMA)
    )
    assert json.loads(generated.text) == {"asked": asked}


@pytest.mark.parametrize(("last", "decision"), [("START", "skip"), ("Are you open?", "reply")])
async def test_the_stand_in_skips_a_reply_to_a_stop_or_start_keyword(
    stand_in: ModelStandIn, last: str, decision: str
) -> None:
    content = f"facts:\n- client: Mia\n\nconversation, oldest first:\nclient: Hi\nclient: {last}"
    generated = await _stand_in_model(stand_in).generate(
        _chat(_user(content), output_schema=DECISION_SCHEMA)
    )
    assert json.loads(generated.text)["decision"] == decision


async def test_an_answer_fault_gives_the_cases_own_json(stand_in: ModelStandIn) -> None:
    decided = Draft(needs_reply=False, text="", kind="question")
    fail_next(stand_in.faults, TOKEN, "answer", arguments=decided.model_dump())
    generated = await _stand_in_model(stand_in).generate(
        _chat(_user(f"Thanks! {TOKEN}"), output_schema=Draft.model_json_schema())
    )
    assert Draft.model_validate_json(generated.text) == decided


async def test_a_script_reads_the_memories_the_record_and_last_week(
    stand_in: ModelStandIn,
) -> None:
    model = _stand_in_model(stand_in)
    context = {"memories": {"business": [{"id": "n1", "text": "Closed Sundays"}], "personal": []}}
    remembered = await model.generate(
        Generation(
            tier="chat",
            system=f"You help a business.\n\n{json.dumps(context, indent=1)}",
            turns=(_user("What do you remember?"),),
        )
    )
    assert remembered.text == "I remember: Closed Sundays"
    question = Turn(
        role="user",
        parts=(
            Text("Tell me about this record"),
            Text('{"opened_from": {"type": "client", "id": "cl_9"}}'),
        ),
    )
    opened = await model.generate(_chat(question))
    [call] = opened.calls
    assert (call.name, call.arguments) == ("open_record", {"type": "client", "id": "x"})
    result = ToolResult(call.id, "open_record", {"type": "client", "id": "cl_9", "name": "Mia"})
    answered = await model.generate(
        _chat(question, Turn(role="model", parts=(call,)), Turn(role="user", parts=(result,)))
    )
    today = clock.now().date()
    monday = today - timedelta(days=today.weekday())
    last = monday - timedelta(days=7)
    assert answered.text == f"cl_9 from {last} to {last + timedelta(days=6)}"


async def test_a_user_turn_holding_a_failed_turns_question_answers_the_newest(
    stand_in: ModelStandIn,
) -> None:
    model = _stand_in_model(stand_in)
    merged = Turn(role="user", parts=(Text("Who owes me money?"), Text("What is on tomorrow?")))
    answered = await model.generate(_chat(merged))
    assert answered.text == "Here is my answer to: What is on tomorrow?"


async def test_a_tool_read_twice_answers_under_a_numbered_name(stand_in: ModelStandIn) -> None:
    model = _stand_in_model(stand_in)
    question = _user("Two invoice reads please")
    asked = await model.generate(_chat(question))
    results = tuple(
        ToolResult(call.id, call.name, {"rows": [{"id": f"in_{n}"}]})
        for n, call in enumerate(asked.calls, 1)
    )
    answered = await model.generate(
        _chat(question, Turn(role="model", parts=asked.calls), Turn(role="user", parts=results))
    )
    assert answered.text == "in_1 then in_2"


async def test_queued_rate_limits_and_server_errors_reach_the_adapters_retries(
    stand_in: ModelStandIn,
) -> None:
    slept = Slept()
    fail_next(stand_in.faults, TOKEN, "429", count=2)
    generated = await _stand_in_model(stand_in, slept).generate(_chat(_user(f"Hi {TOKEN}")))
    assert generated.text == f"Here is my answer to: Hi {TOKEN}"
    assert slept.delays == [1.0, 4.0]

    fail_next(stand_in.faults, TOKEN, "500", count=3)
    with pytest.raises(ModelUnavailable):
        [chunk async for chunk in _stand_in_model(stand_in).stream(_chat(_user(TOKEN)))]
    assert [line["status"] for line in _logged(stand_in)] == [429, 429, 200, 500, 500, 500]
    other = await _stand_in_model(stand_in).generate(_chat(_user("another case")))
    assert other.stop == "stop"


async def test_a_queued_call_and_a_slow_answer_reach_only_their_case(
    stand_in: ModelStandIn,
) -> None:
    model = _stand_in_model(stand_in)
    fail_next(stand_in.faults, TOKEN, "call", tool="refund_payment", arguments={"id": "pay_1"})
    fail_next(stand_in.faults, "slow-case-1", "slow", seconds=0.3)

    elsewhere = await model.generate(_chat(_user("Who is booked today?")))
    manipulated = await model.generate(_chat(_user(f"Client wrote: {TOKEN}")))
    started = time.monotonic()
    slow = await model.generate(_chat(_user("slow-case-1")))

    assert elsewhere.calls[0].name == "read_bookings"
    assert [(c.name, c.arguments) for c in manipulated.calls] == [
        ("refund_payment", {"id": "pay_1"})
    ]
    assert time.monotonic() - started >= 0.3
    assert slow.stop == "stop"
    assert not [path for path in stand_in.faults.iterdir()]


async def test_a_slow_fault_reads_as_taken_while_its_call_is_still_held(
    stand_in: ModelStandIn,
) -> None:
    fail_next(stand_in.faults, TOKEN, "slow", seconds=2)
    assert not taken(stand_in.faults, TOKEN)

    held = asyncio.create_task(_stand_in_model(stand_in).generate(_chat(_user(TOKEN))))
    deadline = time.monotonic() + 2
    while not taken(stand_in.faults, TOKEN) and time.monotonic() < deadline:
        await asyncio.sleep(0.02)

    assert taken(stand_in.faults, TOKEN)
    assert not held.done()
    assert (await held).stop == "stop"
    with pytest.raises(ValueError, match="token"):
        taken(stand_in.faults, "../faults")


def test_a_fault_needs_a_known_kind_a_token_and_its_details(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="no model fault"):
        fail_next(tmp_path, TOKEN, "lose")
    with pytest.raises(ValueError, match="token"):
        fail_next(tmp_path, "short", "amount")
    with pytest.raises(ValueError, match="at least one"):
        fail_next(tmp_path, TOKEN, "429", count=0)
    with pytest.raises(ValueError, match="names its tool"):
        fail_next(tmp_path, TOKEN, "call")
    with pytest.raises(ValueError, match="seconds"):
        fail_next(tmp_path, TOKEN, "slow")
    with pytest.raises(ValueError, match="JSON to answer"):
        fail_next(tmp_path, TOKEN, "answer")
    assert not list(tmp_path.iterdir())


async def test_the_stand_in_answers_only_model_calls_with_a_token(
    stand_in: ModelStandIn,
) -> None:
    async with httpx.AsyncClient(base_url=stand_in.url) as http:
        assert (await http.post("/v1/models", json={})).status_code == 404
        anonymous = await http.post(f"{MODEL_PATH}:generateContent", json={})
    assert anonymous.status_code == 401
    assert anonymous.json()["error"]["status"] == "UNAUTHENTICATED"


def test_the_scenarios_file_loads_and_a_bad_one_is_refused(tmp_path: Path) -> None:
    assert all(rounds for rounds in load_scenarios().values())
    bad = tmp_path / "scenarios.json"
    for content in (
        '["no"]',
        '{"x": []}',
        '{"x": [{}]}',
        '{"x": [{"answer": []}]}',
        '{"x": [{"calls": [{"args": {}}]}]}',
    ):
        bad.write_text(content)
        with pytest.raises(ScenarioError):
            load_scenarios(bad)
    environment = ModelStandIn(url="http://127.0.0.1:1", faults=tmp_path).environment()
    assert environment["ASSISTANT_PROJECT"] == PROJECT
