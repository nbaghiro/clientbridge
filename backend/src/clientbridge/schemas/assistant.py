from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from clientbridge.models.assistant import ProposalSubject

Search = Annotated[str, StringConstraints(strip_whitespace=True, max_length=100)]
Page = Annotated[int, Field(ge=1, le=50, description="which page of 20 rows; 1 is the first")]
Day = Annotated[
    str,
    StringConstraints(strip_whitespace=True, pattern=r"^(today|tomorrow|\d{4}-\d{2}-\d{2})$"),
    Field(description="today, tomorrow or a date as YYYY-MM-DD, in the business's time zone"),
]
InvoiceState = Literal["draft", "sent", "partial", "overdue", "paid", "refunded", "void"]
MemoryScope = Literal["business", "personal"]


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
