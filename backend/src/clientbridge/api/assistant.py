from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import APIRouter, Depends, Header, Request
from fastapi.responses import StreamingResponse

from clientbridge.core.db import Sessions, get_sessions
from clientbridge.core.deps import CurrentPrincipal, DbSession, GatewayDep
from clientbridge.core.errors import TooManyRequests
from clientbridge.core.ratelimit import allow_action, assistant_turn_limiter
from clientbridge.integrations.llm import (
    LanguageModel,
    SpendStore,
    get_language_model,
    get_spend_store,
)
from clientbridge.integrations.locks import Locks, get_locks
from clientbridge.integrations.turns import TurnState, get_turn_state
from clientbridge.schemas.assistant import (
    ConversationOut,
    ConversationSummary,
    SpendOut,
    TurnEvent,
    TurnEvents,
    TurnIn,
    WrapUpIn,
)
from clientbridge.services.assistant import AssistantService, Chat, tool_registry
from clientbridge.services.proposals import RouteCaller, get_route_caller

router = APIRouter(prefix="/assistant", tags=["assistant"])


class TurnStream(StreamingResponse):
    media_type = "text/event-stream"


def assistant(
    request: Request,
    db: DbSession,
    principal: CurrentPrincipal,
    gateway: GatewayDep,
    sessions: Annotated[Sessions, Depends(get_sessions)],
    model: Annotated[LanguageModel | None, Depends(get_language_model)],
    spend: Annotated[SpendStore, Depends(get_spend_store)],
    turns: Annotated[TurnState, Depends(get_turn_state)],
    locks: Annotated[Locks, Depends(get_locks)],
    caller: Annotated[RouteCaller, Depends(get_route_caller)],
) -> AssistantService:
    chat = Chat(
        sessions=sessions,
        model=model,
        spend=spend,
        turns=turns,
        locks=locks,
        registry=tool_registry(request.app.router),
        caller=caller,
        gateway=gateway,
    )
    return AssistantService(db, principal, chat)


AssistantDep = Annotated[AssistantService, Depends(assistant)]


async def assistant_turn_rate_limit(principal: CurrentPrincipal) -> None:
    """Caps how many questions one person asks, across every API process."""
    if not await allow_action(principal.user_id, "assistant-turn", assistant_turn_limiter):
        raise TooManyRequests("too many questions in a short time", code="assistant_turns")


async def _events(events: AsyncIterator[TurnEvent]) -> AsyncIterator[bytes]:
    async for event in events:
        yield f"event: {event.type}\ndata: {event.model_dump_json()}\n\n".encode()


@router.post("/conversations", response_model=ConversationSummary, status_code=201)
async def create_conversation(service: AssistantDep) -> ConversationSummary:
    return await service.create()


@router.get("/conversations", response_model=list[ConversationSummary])
async def list_conversations(service: AssistantDep) -> list[ConversationSummary]:
    return await service.conversations()


@router.get("/conversations/{conversation_id}", response_model=ConversationOut)
async def get_conversation(conversation_id: str, service: AssistantDep) -> ConversationOut:
    return await service.get(conversation_id)


@router.delete("/conversations/{conversation_id}", status_code=204)
async def delete_conversation(conversation_id: str, service: AssistantDep) -> None:
    await service.delete(conversation_id)


@router.post(
    "/conversations/{conversation_id}/turns",
    response_class=TurnStream,
    responses={
        200: {
            "model": TurnEvents,
            "description": "Server-sent events, each named by its type, ending with done",
        }
    },
    dependencies=[Depends(assistant_turn_rate_limit)],
)
async def take_turn(conversation_id: str, body: TurnIn, service: AssistantDep) -> TurnStream:
    events = await service.start_turn(conversation_id, body)
    return TurnStream(_events(events), headers={"Cache-Control": "no-cache"})


@router.post("/conversations/{conversation_id}/stop", status_code=204)
async def stop_turn(conversation_id: str, service: AssistantDep) -> None:
    await service.stop(conversation_id)


@router.post(
    "/wrap-up",
    response_model=ConversationOut,
    status_code=201,
    dependencies=[Depends(assistant_turn_rate_limit)],
)
async def wrap_up(
    body: WrapUpIn,
    service: AssistantDep,
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key", min_length=8)],
) -> ConversationOut:
    return await service.wrap_up(body, idempotency_key)


@router.get("/spend", response_model=SpendOut)
async def get_spend(service: AssistantDep) -> SpendOut:
    return await service.spend()
