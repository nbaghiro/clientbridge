"""Push: the Expo sender, and a console no-op until it is configured."""

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Literal, Protocol

from pydantic import BaseModel

from clientbridge.core.config import get_settings
from clientbridge.integrations.http import http_session

_EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send"
_EXPO_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts"
# the most messages Expo takes in one request
PUSH_BATCH = 100
# the Android channel the mobile app creates (PUSH_CHANNEL in app-core)
PUSH_CHANNEL = "alerts"
_GONE = "DeviceNotRegistered"
_TOO_FAST = "MessageRateExceeded"


@dataclass(frozen=True)
class Push:
    tokens: list[str]
    title: str
    body: str
    data: dict[str, str]


@dataclass(frozen=True)
class PushTickets:
    """What became of each phone's message: Expo's ticket to ask about later, or a refusal."""

    accepted: dict[str, str] = field(default_factory=dict[str, str])
    refused: dict[str, str] = field(default_factory=dict[str, str])

    @property
    def gone(self) -> list[str]:
        return [token for token, error in self.refused.items() if error == _GONE]

    @property
    def too_fast(self) -> list[str]:
        """The phones Expo asks to be sent to again later."""
        return [token for token, error in self.refused.items() if error == _TOO_FAST]


@dataclass(frozen=True)
class PushReceiptReport:
    """What Expo says of accepted tickets: the refusals by ticket, and those with no answer yet."""

    refused: dict[str, str] = field(default_factory=dict[str, str])
    waiting: list[str] = field(default_factory=list[str])

    @property
    def gone(self) -> list[str]:
        return [ticket for ticket, error in self.refused.items() if error == _GONE]


class PushSender(Protocol):
    async def send(self, push: Push) -> PushTickets: ...

    async def receipts(self, tickets: Sequence[str]) -> PushReceiptReport: ...


class ConsolePushSender:
    """Default — no real delivery (used until Expo is configured)."""

    async def send(self, push: Push) -> PushTickets:
        return PushTickets()

    async def receipts(self, tickets: Sequence[str]) -> PushReceiptReport:
        return PushReceiptReport()


class _Details(BaseModel):
    error: str | None = None


class _Result(BaseModel):
    status: Literal["ok", "error"]
    id: str | None = None
    details: _Details | None = None

    @property
    def error(self) -> str:
        return (self.details.error if self.details else None) or "unknown"


class _Tickets(BaseModel):
    data: list[_Result]


class _Receipts(BaseModel):
    data: dict[str, _Result]


def expo_message(push: Push, token: str) -> dict[str, object]:
    return {
        "to": token,
        "title": push.title,
        "body": push.body,
        "data": push.data,
        "sound": "default",
        "priority": "high",
        "channelId": PUSH_CHANNEL,
    }


class ExpoPushSender:
    def __init__(self, access_token: str) -> None:
        self._token = access_token

    async def send(self, push: Push) -> PushTickets:
        """At most `PUSH_BATCH` tokens, so a retry never repeats a batch Expo already took."""
        messages = [expo_message(push, token) for token in push.tokens]
        body = await self._post(_EXPO_PUSH_URL, messages)
        results = _Tickets.model_validate_json(body).data
        accepted: dict[str, str] = {}
        refused: dict[str, str] = {}
        for token, result in zip(push.tokens, results, strict=True):
            if result.status == "error":
                refused[token] = result.error
            elif result.id is not None:
                accepted[token] = result.id
        return PushTickets(accepted, refused)

    async def receipts(self, tickets: Sequence[str]) -> PushReceiptReport:
        body = await self._post(_EXPO_RECEIPTS_URL, {"ids": list(tickets)})
        answers = _Receipts.model_validate_json(body).data
        return PushReceiptReport(
            refused={
                ticket: answers[ticket].error
                for ticket in tickets
                if ticket in answers and answers[ticket].status == "error"
            },
            waiting=[ticket for ticket in tickets if ticket not in answers],
        )

    async def _post(self, url: str, payload: object) -> bytes:
        headers = {"Authorization": f"Bearer {self._token}"} if self._token else {}
        async with http_session() as client:
            response = await client.post(url, json=payload, headers=headers)
            response.raise_for_status()
            return response.content


def get_push_sender() -> PushSender:
    s = get_settings()
    if s.expo_access_token:
        return ExpoPushSender(s.expo_access_token)
    return ConsolePushSender()
