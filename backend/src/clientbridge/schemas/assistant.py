from datetime import datetime
from typing import Annotated, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, RootModel, StringConstraints, model_validator

from clientbridge.core.mirrors import Mirror
from clientbridge.models.assistant import Conversation, ProposalSubject
from clientbridge.schemas.proposals import ProposalOut

Search = Annotated[str, StringConstraints(strip_whitespace=True, max_length=100)]
Page = Annotated[int, Field(ge=1, le=50, description="which page of 20 rows; 1 is the first")]
Day = Annotated[
    str,
    StringConstraints(strip_whitespace=True, pattern=r"^(today|tomorrow|\d{4}-\d{2}-\d{2})$"),
    Field(description="today, tomorrow or a date as YYYY-MM-DD, in the business's time zone"),
]
InvoiceState = Literal["draft", "sent", "partial", "overdue", "paid", "refunded", "void"]
MemoryScope = Literal["business", "personal"]
TurnStatus = Literal[
    "answered", "awaiting_approval", "stopped", "round_limit", "spend_limit", "failed"
]
ConversationStatus = Literal[
    "running", "answered", "awaiting_approval", "stopped", "round_limit", "spend_limit", "failed"
]
QUESTION_CHARS = 2000


class ToolArguments(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ClientsQuery(ToolArguments):
    query: Search | None = Field(default=None, description="part of the client's name")
    page: Page = 1


class BookingsQuery(ToolArguments):
    day: Day = "today"
    days: int = Field(default=1, ge=1, le=31, description="how many days from day to include")
    client_id: str | None = None
    page: Page = 1


class OpenTimesQuery(ToolArguments):
    service_id: str = Field(description="the catalog item's id, from read_catalog")
    day: Day = "today"
    staff_id: str | None = Field(default=None, description="only this staff member's times")


class InvoicesQuery(ToolArguments):
    status: InvoiceState | None = None
    client_id: str | None = None
    page: Page = 1


class CatalogQuery(ToolArguments):
    query: Search | None = Field(default=None, description="part of the item's name")
    page: Page = 1


class ThreadsQuery(ToolArguments):
    query: Search | None = Field(default=None, description="part of the client's name")
    client_id: str | None = None
    page: Page = 1


class ToolsQuery(ToolArguments):
    query: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]


class RecordQuery(ToolArguments):
    type: ProposalSubject
    id: str


class Remember(ToolArguments):
    text: Annotated[
        str,
        StringConstraints(strip_whitespace=True, min_length=1, max_length=300),
        Field(description="the note, with no client's name, phone number or address"),
    ]
    scope: MemoryScope = Field(
        default="business",
        description="business for the whole team, personal for the person asking",
    )


class RecordLink(BaseModel):
    type: ProposalSubject
    id: str = Field(min_length=1, max_length=64)


class TurnIn(BaseModel):
    text: (
        Annotated[
            str, StringConstraints(strip_whitespace=True, min_length=1, max_length=QUESTION_CHARS)
        ]
        | None
    ) = Field(default=None, description="The question; leave out when resuming after a card")
    record: RecordLink | None = Field(
        default=None, description="The record the chat was opened from, with the question"
    )
    proposal_id: str | None = Field(
        default=None,
        description="Resumes the turn after this conversation's card was approved or dismissed",
    )

    @model_validator(mode="after")
    def _one_kind(self) -> Self:
        if (self.text is None) == (self.proposal_id is None):
            raise ValueError("send either text or proposal_id")
        if self.record is not None and self.text is None:
            raise ValueError("a record goes with a question")
        return self


class WrapUpIn(BaseModel):
    booking_id: str = Field(min_length=1, max_length=64, description="The checked-in visit")
    transcript: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=QUESTION_CHARS)
    ] = Field(description="What the member said about the visit, as their phone transcribed it")


class ConversationSummary(Mirror):
    mirrors = Conversation

    id: str
    title: str | None = Field(description="The conversation's first question")
    status: ConversationStatus | None = Field(
        description="How the last turn ended, running while one runs; none before the first"
    )
    created_at: datetime
    updated_at: datetime


class QuestionItem(BaseModel):
    kind: Literal["question"] = "question"
    text: str
    record: RecordLink | None = None


class AnswerItem(BaseModel):
    kind: Literal["answer"] = "answer"
    text: str


class ToolItem(BaseModel):
    kind: Literal["tool"] = "tool"
    call_id: str
    name: str
    refused: bool
    error: str | None = Field(default=None, description="The refusal's error code")
    record: RecordLink | None = Field(default=None, description="A record the answer links to")


class ProposalItem(BaseModel):
    kind: Literal["proposal"] = "proposal"
    proposal: ProposalOut


ChatItem = Annotated[
    QuestionItem | AnswerItem | ToolItem | ProposalItem, Field(discriminator="kind")
]


class ConversationOut(ConversationSummary):
    items: list[ChatItem]


class TextEvent(BaseModel):
    type: Literal["text"] = "text"
    text: str = Field(description="The next piece of the answer, to append to what came before")


class ToolStartedEvent(BaseModel):
    type: Literal["tool_started"] = "tool_started"
    call_id: str
    name: str


class ToolFinishedEvent(BaseModel):
    type: Literal["tool_finished"] = "tool_finished"
    call_id: str
    name: str
    refused: bool
    error: str | None = None
    record: RecordLink | None = None


class ProposalEvent(BaseModel):
    type: Literal["proposal"] = "proposal"
    proposal: ProposalOut


class DoneEvent(BaseModel):
    type: Literal["done"] = "done"
    conversation_id: str
    status: TurnStatus


TurnEvent = Annotated[
    TextEvent | ToolStartedEvent | ToolFinishedEvent | ProposalEvent | DoneEvent,
    Field(discriminator="type"),
]


class TurnEvents(RootModel[TurnEvent]):
    """One server-sent event of a turn; its SSE event name is its type."""


class SpendOut(BaseModel):
    month: str = Field(description="The business's month counted, in its time zone, as YYYY-MM")
    spent_cents: int = Field(description="US cents spent this month, rounded up")
    limit_cents: int = Field(description="The month's limit in US cents")
