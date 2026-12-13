import json
import logging
import secrets
from collections.abc import Callable
from datetime import timedelta
from typing import Literal

import httpx
import pytest
from google.oauth2.credentials import Credentials
from pydantic import BaseModel, Field, ValidationError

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
)
from tests.conftest import BIZ
from tests.helpers import EnvSettings
from tests.llm import FakeLanguageModel, MemorySpendStore, calls, says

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
    request = Generation(
        tier="fast", system="sys", turns=history, tools=(tool,), max_tokens=300, thinking="medium"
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

    assert generated.parts == (
        Text("Let me check.", provider=SIGNATURE),
        ToolCall("local-1", "read_clients", {"query": "Mia"}),
        ToolCall("fc-2", "read_bookings", {}),
    )
    assert generated.calls == generated.parts[1:]
    assert generated.stop == "tool_calls"
    assert generated.usage == Usage(model=MODEL, input=900, cached=600, thinking=40, output=25)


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
    assert chunks == [
        Chunk(parts=(Text("Tues"),)),
        Chunk(parts=(Text("day"),)),
        Chunk(parts=(ToolCall("local-2", "open_record", {"id": "bkg_1"}),)),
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
    month = spend_month(clock.now())
    store.micros[(BIZ, month)] = 2000 * 10_000 - 1
    await assert_spend_left(store, BIZ, "premium")
    await record_spend(store, BIZ, Usage(model=MODEL, output=1))
    with pytest.raises(SpendLimitReached) as refused:
        await assert_spend_left(store, BIZ, "premium")
    assert refused.value.code == "assistant_limit"
    await assert_spend_left(store, BIZ, "team")
    await assert_spend_left(store, "biz_other", "premium")
    clock.travel(clock.now() + timedelta(days=31))
    await assert_spend_left(store, BIZ, "premium")


async def test_spend_is_shared_through_redis() -> None:
    store = RedisSpendStore()
    business = f"biz_{secrets.token_hex(8)}"
    assert await store.spent(business, "2026-10") == 0
    assert await store.add(business, "2026-10", 250) == 250
    assert await RedisSpendStore().add(business, "2026-10", 50) == 300
    assert await store.spent(business, "2026-10") == 300
    assert await store.spent(business, "2026-11") == 0


async def test_without_redis_calls_stop_but_a_finished_call_is_kept(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setattr(get_settings(), "redis_url", "redis://127.0.0.1:1/0")
    with pytest.raises(ModelUnavailable):
        await assert_spend_left(RedisSpendStore(), BIZ, "premium")
    assert await record_spend(RedisSpendStore(), BIZ, Usage(model=MODEL, output=1)) == 9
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
