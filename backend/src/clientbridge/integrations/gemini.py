"""The language model on Vertex AI: Gemini through google-genai, in the configured region."""

import asyncio
import base64
import logging
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from typing import cast
from uuid import uuid4

import httpx
from google import genai
from google.auth.credentials import Credentials
from google.genai import errors, types
from google.oauth2.credentials import Credentials as TokenCredentials

from clientbridge.integrations.llm import (
    Chunk,
    Generated,
    Generation,
    Json,
    JsonObject,
    ModelUnavailable,
    Part,
    StopReason,
    Text,
    Thinking,
    Tier,
    ToolCall,
    Turn,
    Usage,
)

_log = logging.getLogger(__name__)
_ATTEMPTS = 3
_BACKOFF_SECONDS = (1.0, 4.0)
_TIMEOUT_MS = 60_000
_RETRIED = frozenset({429, 500, 502, 503, 504})
# Vertex returns no ids for most calls; these are ours and never sent back
_LOCAL_CALL = "local-"
_STANDIN_TOKEN = "stand-in"
_SCHEMA_KEYS = frozenset(
    {"type", "description", "format", "nullable", "minimum", "maximum", "minItems", "maxItems"}
)
_THINKING: dict[Thinking, types.ThinkingLevel] = {
    "minimal": types.ThinkingLevel.MINIMAL,
    "low": types.ThinkingLevel.LOW,
    "medium": types.ThinkingLevel.MEDIUM,
    "high": types.ThinkingLevel.HIGH,
}
_BLOCKED = frozenset(
    {
        types.FinishReason.SAFETY,
        types.FinishReason.RECITATION,
        types.FinishReason.BLOCKLIST,
        types.FinishReason.PROHIBITED_CONTENT,
        types.FinishReason.SPII,
    }
)

Sleep = Callable[[float], Awaitable[None]]


class GeminiModel:
    def __init__(
        self,
        *,
        project: str,
        location: str,
        models: Mapping[Tier, str],
        api_base: str = "",
        http: httpx.AsyncClient | None = None,
        credentials: Credentials | None = None,
        sleep: Sleep = asyncio.sleep,
    ) -> None:
        options = types.HttpOptions(api_version="v1", timeout=_TIMEOUT_MS)
        if api_base:
            options.base_url = api_base
        if http is not None:
            options.httpx_async_client = http
        # the stand-in takes any token, so a test run never borrows a developer's gcloud login
        if api_base:
            credentials = TokenCredentials(token=_STANDIN_TOKEN)
        self._client = genai.Client(
            vertexai=True,
            project=project,
            location=location,
            credentials=credentials,
            http_options=options,
        )
        self._models = dict(models)
        self._sleep = sleep

    async def generate(self, request: Generation) -> Generated:
        model = self._models[request.tier]
        started = time.perf_counter()
        response = await self._retrying(
            lambda: self._client.aio.models.generate_content(
                model=model, contents=_contents(request.turns), config=_config(request)
            ),
            request.deadline,
        )
        parts = _parts(response)
        stop = _stop(response, parts)
        usage = _usage(model, response.usage_metadata)
        _log_call(request, usage, stop, started)
        return Generated(parts=parts, stop=stop, usage=usage)

    async def stream(self, request: Generation) -> AsyncIterator[Chunk]:
        model = self._models[request.tier]
        started = time.perf_counter()
        last: types.GenerateContentResponse | None = None
        parts: list[Part] = []
        usage = Usage(model=model)
        attempt = 0
        while True:
            try:
                responses = await self._client.aio.models.generate_content_stream(
                    model=model, contents=_contents(request.turns), config=_config(request)
                )
                async for response in responses:
                    last = response
                    if response.usage_metadata is not None:
                        usage = _usage(model, response.usage_metadata)
                    chunk = _parts(response)
                    parts.extend(chunk)
                    if chunk:
                        yield Chunk(parts=chunk)
                break
            except (errors.APIError, httpx.TransportError) as error:
                # once anything reached the caller a retry would repeat it
                if last is not None or not await self._backoff(error, attempt, request.deadline):
                    raise _unavailable(error) from error
            attempt += 1
        stop = _stop(last, tuple(parts)) if last is not None else "other"
        _log_call(request, usage, stop, started)
        yield Chunk(parts=(), stop=stop, usage=usage)

    async def _retrying(
        self,
        call: Callable[[], Awaitable[types.GenerateContentResponse]],
        deadline: float | None,
    ) -> types.GenerateContentResponse:
        attempt = 0
        while True:
            try:
                return await call()
            except (errors.APIError, httpx.TransportError) as error:
                if not await self._backoff(error, attempt, deadline):
                    raise _unavailable(error) from error
            attempt += 1

    async def _backoff(
        self,
        error: errors.APIError | httpx.TransportError,
        attempt: int,
        deadline: float | None,
    ) -> bool:
        transient = isinstance(error, httpx.TransportError) or error.code in _RETRIED
        if not transient or attempt + 1 >= _ATTEMPTS:
            return False
        delay = _BACKOFF_SECONDS[attempt]
        if deadline is not None and time.monotonic() + delay >= deadline:
            return False
        await self._sleep(delay)
        return True


def _unavailable(error: errors.APIError | httpx.TransportError) -> ModelUnavailable:
    status = error.code if isinstance(error, errors.APIError) else None
    _log.warning("assistant model call failed", extra={"model_status": status})
    return ModelUnavailable("the model is unavailable, try again shortly")


def _log_call(request: Generation, usage: Usage, stop: StopReason, started: float) -> None:
    _log.info(
        "assistant model call",
        extra={
            "model": usage.model,
            "tier": request.tier,
            "stop": stop,
            "input_tokens": usage.input,
            "cached_tokens": usage.cached,
            "thinking_tokens": usage.thinking,
            "output_tokens": usage.output,
            "duration_ms": round((time.perf_counter() - started) * 1000, 1),
        },
    )


def _timeout_ms(deadline: float | None) -> int:
    """An attempt's timeout: the usual one, or what's left before the caller's deadline."""
    if deadline is None:
        return _TIMEOUT_MS
    left = int((deadline - time.monotonic()) * 1000)
    if left <= 0:
        raise ModelUnavailable("the model ran out of time", code="assistant_timeout")
    return min(_TIMEOUT_MS, left)


def _config(request: Generation) -> types.GenerateContentConfig:
    config = types.GenerateContentConfig(
        system_instruction=request.system,
        max_output_tokens=request.max_tokens,
        thinking_config=types.ThinkingConfig(thinking_level=_THINKING[request.thinking]),
    )
    if request.deadline is not None:
        config.http_options = types.HttpOptions(timeout=_timeout_ms(request.deadline))
    if request.tools:
        config.tools = [
            types.Tool(
                function_declarations=[
                    types.FunctionDeclaration(
                        name=tool.name,
                        description=tool.description,
                        # Vertex refuses an object schema with no properties
                        parameters=types.Schema.model_validate(vertex_schema(tool.parameters))
                        if tool.parameters.get("properties")
                        else None,
                    )
                    for tool in request.tools
                ]
            )
        ]
        config.automatic_function_calling = types.AutomaticFunctionCallingConfig(disable=True)
    if request.output_schema is not None:
        config.response_mime_type = "application/json"
        config.response_schema = types.Schema.model_validate(vertex_schema(request.output_schema))
    return config


def _contents(turns: Sequence[Turn]) -> list[types.Content]:
    return [
        types.Content(role=turn.role, parts=[_to_part(p) for p in turn.parts]) for turn in turns
    ]


def _to_part(part: Part) -> types.Part:
    signature = base64.b64decode(part.provider) if part.provider else None
    if isinstance(part, Text):
        return types.Part(text=part.text, thought_signature=signature)
    if isinstance(part, ToolCall):
        call_id = None if part.id.startswith(_LOCAL_CALL) else part.id
        call = types.FunctionCall(id=call_id, name=part.name, args=part.arguments)
        return types.Part(function_call=call, thought_signature=signature)
    reply_id = None if part.call_id.startswith(_LOCAL_CALL) else part.call_id
    reply = types.FunctionResponse(id=reply_id, name=part.name, response=part.content)
    return types.Part(function_response=reply)


def _parts(response: types.GenerateContentResponse) -> tuple[Part, ...]:
    candidates = response.candidates or []
    content = candidates[0].content if candidates else None
    parts: list[Part] = []
    for part in (content.parts if content else None) or []:
        if part.thought:
            continue
        signature = (
            base64.b64encode(part.thought_signature).decode() if part.thought_signature else None
        )
        call = part.function_call
        if call is not None and call.name:
            # unique across the conversation, since the apps and the stored turns key on it
            call_id = call.id or f"{_LOCAL_CALL}{uuid4().hex[:12]}"
            parts.append(ToolCall(call_id, call.name, _object(call.args), signature))
        elif part.text or signature is not None:
            parts.append(Text(part.text or "", signature))
    return tuple(parts)


def _object(value: Mapping[str, object] | None) -> JsonObject:
    return {key: cast(Json, item) for key, item in (value or {}).items()}


def _stop(response: types.GenerateContentResponse, parts: Sequence[Part]) -> StopReason:
    if response.prompt_feedback is not None and response.prompt_feedback.block_reason:
        return "blocked"
    candidates = response.candidates or []
    reason = candidates[0].finish_reason if candidates else None
    if any(isinstance(part, ToolCall) for part in parts):
        return "tool_calls"
    if reason == types.FinishReason.STOP:
        return "stop"
    if reason == types.FinishReason.MAX_TOKENS:
        return "max_tokens"
    if reason in _BLOCKED:
        return "blocked"
    return "other"


def _usage(model: str, metadata: types.GenerateContentResponseUsageMetadata | None) -> Usage:
    if metadata is None:
        return Usage(model=model)
    return Usage(
        model=model,
        input=metadata.prompt_token_count or 0,
        cached=metadata.cached_content_token_count or 0,
        thinking=metadata.thoughts_token_count or 0,
        output=metadata.candidates_token_count or 0,
    )


def vertex_schema(schema: JsonObject) -> JsonObject:
    """A JSON Schema cut to the OpenAPI subset Vertex accepts, with references inlined."""
    definitions = schema.get("$defs")
    return _clean(schema, definitions if isinstance(definitions, dict) else {})


def _clean(node: JsonObject, definitions: JsonObject) -> JsonObject:
    reference = node.get("$ref")
    if isinstance(reference, str):
        target = definitions.get(reference.rpartition("/")[2])
        if not isinstance(target, dict):
            raise ValueError(f"unresolved schema reference {reference}")
        merged = {**target, **{k: v for k, v in node.items() if k != "$ref"}}
        return _clean(merged, definitions)
    variants = node.get("anyOf", node.get("oneOf"))
    if isinstance(variants, list):
        return _variants(node, variants, definitions)
    out: JsonObject = {key: value for key, value in node.items() if key in _SCHEMA_KEYS}
    kind = node.get("type")
    if isinstance(kind, list):
        kinds = [k for k in kind if k != "null"]
        if len(kinds) < len(kind):
            out["nullable"] = True
        if len(kinds) == 1:
            out["type"] = kinds[0]
        else:
            del out["type"]
            out["anyOf"] = [{"type": k} for k in kinds]
    if "const" in node:
        out["enum"] = [node["const"]]
    elif isinstance(enum := node.get("enum"), list) and all(isinstance(v, str) for v in enum):
        out["enum"] = enum
    if isinstance(out.get("enum"), list) and "type" not in out:
        out["type"] = "string"
    properties = node.get("properties")
    if isinstance(properties, dict):
        out["properties"] = {
            name: _clean(value, definitions)
            for name, value in properties.items()
            if isinstance(value, dict)
        }
        required = node.get("required")
        if isinstance(required, list):
            out["required"] = [name for name in required if name in properties]
    items = node.get("items")
    if isinstance(items, dict):
        out["items"] = _clean(items, definitions)
    return out


def _variants(node: JsonObject, variants: list[Json], definitions: JsonObject) -> JsonObject:
    kept = [v for v in variants if isinstance(v, dict) and v.get("type") != "null"]
    nullable = len(kept) < len(variants)
    out: JsonObject = (
        _clean(kept[0], definitions)
        if len(kept) == 1
        else {"anyOf": [_clean(variant, definitions) for variant in kept]}
    )
    if isinstance(description := node.get("description"), str):
        out["description"] = description
    if nullable:
        out["nullable"] = True
    return out
