import json
from collections import defaultdict
from collections.abc import AsyncIterator, Callable

from clientbridge.core.config import get_settings
from clientbridge.integrations.llm import (
    Chunk,
    Generated,
    Generation,
    JsonObject,
    ModelUnavailable,
    Part,
    StopReason,
    Text,
    ToolCall,
    Usage,
)

# the seeded business's time zone, which its spend month follows
ZONE = "America/Vancouver"

type Answer = Generated | ModelUnavailable | Callable[[Generation], Generated]


def usage(input: int = 100, output: int = 20, *, cached: int = 0, thinking: int = 0) -> Usage:
    return Usage(
        model=get_settings().assistant_models["chat"],
        input=input,
        cached=cached,
        thinking=thinking,
        output=output,
    )


def says(text: str) -> Generated:
    return Generated(parts=(Text(text),), stop="stop", usage=usage())


def calls(name: str, arguments: JsonObject | None = None, *, call_id: str = "call-1") -> Generated:
    call = ToolCall(id=call_id, name=name, arguments=arguments or {})
    return Generated(parts=(call,), stop="tool_calls", usage=usage())


def checked(asked: bool = True) -> Generated:
    """The request check's answer: whether the person asked for the change."""
    return Generated(parts=(Text(json.dumps({"asked": asked})),), stop="stop", usage=usage())


def answered(parts: tuple[Part, ...], stop: StopReason = "stop") -> Generated:
    return Generated(parts=parts, stop=stop, usage=usage())


class FakeLanguageModel:
    """Answers from a queue, then with "ok"; records every request it was given."""

    def __init__(self, *answers: Answer) -> None:
        self.requests: list[Generation] = []
        self._answers: list[Answer] = list(answers)

    def queue(self, *answers: Answer) -> None:
        self._answers.extend(answers)

    async def generate(self, request: Generation) -> Generated:
        self.requests.append(request)
        answer = self._answers.pop(0) if self._answers else says("ok")
        if isinstance(answer, ModelUnavailable):
            raise answer
        return answer(request) if callable(answer) else answer

    async def stream(self, request: Generation) -> AsyncIterator[Chunk]:
        result = await self.generate(request)
        for part in result.parts:
            yield Chunk(parts=(part,))
        yield Chunk(parts=(), stop=result.stop, usage=result.usage)


class MemorySpendStore:
    def __init__(self) -> None:
        self.micros: defaultdict[tuple[str, str], int] = defaultdict(int)

    async def spent(self, business_id: str, month: str) -> int:
        return self.micros[(business_id, month)]

    async def add(self, business_id: str, month: str, micros: int) -> int:
        self.micros[(business_id, month)] += micros
        return self.micros[(business_id, month)]
