"""The assistant: its tools, the chat that uses them and wrap-ups of a visit."""

import asyncio
import json
import logging
import re
import time
from collections.abc import AsyncGenerator, Callable, Iterator, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from functools import cache
from pathlib import Path
from typing import Literal
from urllib.parse import parse_qsl, quote, urlencode, urlsplit
from zoneinfo import ZoneInfo

from fastapi import APIRouter
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field, TypeAdapter, ValidationError, field_validator
from sqlalchemy import and_, literal, or_, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.command import lost_key_race, remember, replay
from clientbridge.core.config import get_settings
from clientbridge.core.db import Sessions, transaction
from clientbridge.core.deps import Principal, assert_can_act_as, assert_role, is_manager
from clientbridge.core.errors import AppError, Conflict, Forbidden, NotFound, Unprocessable
from clientbridge.core.ids import PREFIXES, new_id
from clientbridge.core.locale import currency_for, format_day_and_time, format_money, locale_for
from clientbridge.core.scoping import scoped, scoped_delete, scoped_update
from clientbridge.core.zones import zone
from clientbridge.integrations.llm import (
    MICROS_PER_CENT,
    Chunk,
    Generated,
    Generation,
    Json,
    JsonObject,
    LanguageModel,
    ModelUnavailable,
    Part,
    SpendLimitReached,
    SpendStore,
    StopReason,
    Text,
    Tool,
    ToolCall,
    ToolResult,
    Turn,
    Usage,
    assert_spend_left,
    assistant_offered,
    estimated_usage,
    generate_counted,
    record_spend,
    spend_limit_cents,
    spend_month,
    without_links,
)
from clientbridge.integrations.locks import Locks
from clientbridge.integrations.stripe import PaymentGateway
from clientbridge.integrations.turns import TurnState
from clientbridge.models.assistant import Conversation, Proposal, ProposalSubject
from clientbridge.models.billing import Estimate, Invoice, Order
from clientbridge.models.business import Business, Plan, Staff, User
from clientbridge.models.catalog import Item, Package, Subscription
from clientbridge.models.clients import Client, Note, Subject
from clientbridge.models.documents import Contract, Signature
from clientbridge.models.messaging import Thread
from clientbridge.models.payments import Payment
from clientbridge.models.scheduling import Booking, Recurrence, Slot
from clientbridge.schemas.assistant import (
    AnswerItem,
    BookingsQuery,
    CatalogQuery,
    ChatItem,
    ClientsQuery,
    ConversationOut,
    ConversationStatus,
    ConversationSummary,
    DoneEvent,
    InvoicesQuery,
    OpenTimesQuery,
    ProposalEvent,
    ProposalItem,
    QuestionItem,
    RecordLink,
    RecordQuery,
    Remember,
    SpendOut,
    TextEvent,
    ThreadsQuery,
    ToolArguments,
    ToolFinishedEvent,
    ToolItem,
    ToolsQuery,
    ToolStartedEvent,
    TurnEvent,
    TurnIn,
    TurnStatus,
    WrapUpIn,
)
from clientbridge.schemas.bookings import AddonAdd, BookingCreate
from clientbridge.schemas.messaging import MessageSend
from clientbridge.schemas.notes import NoteCreate
from clientbridge.schemas.proposals import ProposalOut, ProposalStep
from clientbridge.services.billing import BillingService
from clientbridge.services.bookings import BookingService, local_day
from clientbridge.services.catalog import CatalogService
from clientbridge.services.clients import ClientService
from clientbridge.services.consents import texts_stopped
from clientbridge.services.messaging import MessageService, client_number
from clientbridge.services.payments import resolve_saved_method_ref
from clientbridge.services.plans import serving
from clientbridge.services.playbooks import unsupported
from clientbridge.services.proposals import (
    CONVERSATION_RETENTION,
    ProposalService,
    RouteCaller,
    assert_assistant_on,
    started,
    steps_of,
)

ToolLabel = Literal["read", "write", "outbound", "money", "excluded"]
WRITES: frozenset[ToolLabel] = frozenset({"write", "outbound", "money"})
CORE_TOOLS = (
    "read_clients",
    "read_bookings",
    "read_invoices",
    "find_tools",
    "open_record",
    "send_message",
    "move_booking",
    "remember",
)
TOOL_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{0,63}")
PORTABLE_KEYS = frozenset({"type", "description", "properties", "required", "items", "enum"})
PORTABLE_TYPES = frozenset({"string", "integer", "number", "boolean", "object", "array"})
# about 2,000 tokens at four characters a token
RESULT_CHARS = 8000
PAGE_ROWS = 20
FOUND_TOOLS = 8
PROMPTS = Path(__file__).resolve().parents[1] / "prompts"
TOOLS_FILE = PROMPTS / "tools.md"
CHAT_FILE = PROMPTS / "chat.md"
SUMMARY_FILE = PROMPTS / "summary.md"
WRAP_UP_FILE = PROMPTS / "wrap_up.md"
WRAP_UP_MESSAGE_FILE = PROMPTS / "wrap_up_message.md"
REQUEST_CHECK_FILE = PROMPTS / "request_check.md"
MAX_ROUNDS = 10
TURN_SECONDS = 45.0
# longer than a turn's 45 seconds, so a lock outlives only a turn whose process died
TURN_LOCK_SECONDS = 60
WRAP_UP_SCOPE = "assistant.wrap_up"
TURN_TOKENS = 400_000
CHAT_TOKENS = 2048
SUMMARY_TOKENS = 1024
# about 40,000 and 80,000 tokens at four characters a token
SHORTEN_CHARS = 160_000
SUMMARY_CHARS = 320_000
KEPT_QUESTIONS = 6
LISTED_CONVERSATIONS = 50
TITLE_CHARS = 120
WRAP_UP_TOKENS = 1024
# days past the one asked for that a full calendar may push the next visit
REBOOK_SEARCH_DAYS = 14
MESSAGE_CHARS = 1000
WRAP_UP_SUMMARY_CHARS = 300
NOTE_CHARS = 4000
REQUEST_CHECK_TOKENS = 256
REQUEST_CHECK_SECONDS = 15.0
REQUEST_MESSAGES = 20
REQUEST_MESSAGE_CHARS = 2000
NAME_CHARS = 40
LISTED_VALUES = 10
REQUEST_CHECK_SCHEMA: JsonObject = {
    "type": "object",
    "properties": {
        "asked": {
            "type": "boolean",
            "description": "the person's own words ask for every change listed",
        }
    },
    "required": ["asked"],
}
WRAP_UP_SCHEMA: JsonObject = {
    "type": "object",
    "properties": {
        "note": {"type": "string", "description": "the visit note; empty if nothing to note"},
        "products": {
            "type": "array",
            "description": "products to add to the visit's bill, as the member named them",
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "quantity": {"type": "integer", "description": "at least 1"},
                },
                "required": ["name", "quantity"],
            },
        },
        "rebook_days": {
            "type": "integer",
            "description": "days after this visit for the next one; 0 when not asked",
        },
        "tell_client": {"type": "boolean", "description": "the member asked to tell the client"},
        "summary": {"type": "string", "description": "one sentence on what was prepared"},
    },
    "required": ["note", "products", "rebook_days", "tell_client", "summary"],
}

# Every /v1 route the assistant may call, with its tool name; a change runs only once approved.
ROUTE_TOOLS: dict[str, tuple[ToolLabel, str]] = {
    "GET /v1/bookings/visits": ("read", "read_visit_history"),
    "GET /v1/bookings/needs": ("read", "read_visit_needs"),
    "GET /v1/bookings/{booking_id}/needs": ("read", "read_booking_needs"),
    "GET /v1/bookings/{booking_id}/crew": ("read", "read_booking_crew"),
    "GET /v1/connect/payouts": ("read", "read_payouts"),
    "GET /v1/connect/payouts/{payout_id}/transactions": ("read", "read_payout_transactions"),
    "GET /v1/dashboard/summary": ("read", "read_dashboard"),
    "GET /v1/forms/responses/{response_id}": ("read", "read_form_response"),
    "GET /v1/hours/{staff_id}/week": ("read", "read_staff_hours"),
    "GET /v1/orders/held": ("read", "read_held_orders"),
    "GET /v1/payments/{payment_id}/refund-preview": ("read", "read_refund_preview"),
    "GET /v1/payments/remittances": ("read", "read_tax_filings"),
    "GET /v1/reports/gst-hst": ("read", "read_gst_hst"),
    "GET /v1/reports/summary": ("read", "read_report_summary"),
    "GET /v1/resources": ("read", "read_resources"),
    "GET /v1/staff/team": ("read", "read_team"),
    "GET /v1/threads/{thread_id}/messages": ("read", "read_messages"),
    "GET /v1/visit-records": ("read", "read_visit_records"),
    "GET /v1/visit-records/{record_id}": ("read", "read_visit_record"),
    "POST /v1/bookings": ("write", "create_booking"),
    "PATCH /v1/bookings/{booking_id}": ("write", "move_booking"),
    "POST /v1/bookings/{booking_id}/addons": ("write", "add_booking_addon"),
    "DELETE /v1/bookings/{booking_id}/addons/{addon_id}": ("write", "remove_booking_addon"),
    "POST /v1/bookings/{booking_id}/crew": ("write", "add_booking_crew"),
    "DELETE /v1/bookings/{booking_id}/crew/{staff_id}": ("write", "remove_booking_crew"),
    "POST /v1/bookings/{booking_id}/deposit": ("money", "collect_deposit"),
    "POST /v1/recurrences": ("write", "create_recurrence"),
    "POST /v1/time-off": ("write", "add_time_off"),
    "POST /v1/classes/{slot_id}/roster": ("write", "add_to_class"),
    "POST /v1/classes/{slot_id}/message": ("outbound", "message_class"),
    "POST /v1/programs": ("write", "create_program"),
    "POST /v1/programs/{program_id}/enrolments": ("write", "enrol_in_program"),
    "POST /v1/clients": ("write", "create_client"),
    "PATCH /v1/clients/{client_id}": ("write", "update_client"),
    "POST /v1/clients/{client_id}/archive": ("write", "archive_client"),
    "POST /v1/clients/{client_id}/restore": ("write", "restore_client"),
    "POST /v1/clients/{client_id}/merge": ("write", "merge_clients"),
    "POST /v1/clients/archive": ("write", "archive_clients"),
    "POST /v1/clients/tags": ("write", "tag_clients"),
    "POST /v1/notes": ("write", "add_note"),
    "POST /v1/visit-records": ("write", "write_visit_record"),
    "POST /v1/invoices": ("write", "create_invoice"),
    "POST /v1/invoices/from-booking/{booking_id}": ("write", "invoice_booking"),
    "POST /v1/invoices/{invoice_id}/send": ("outbound", "send_invoice"),
    "POST /v1/invoices/{invoice_id}/remind": ("outbound", "remind_invoice"),
    "POST /v1/invoices/{invoice_id}/payments": ("money", "record_invoice_payment"),
    "POST /v1/estimates": ("write", "create_estimate"),
    "POST /v1/estimates/{estimate_id}/send": ("outbound", "send_estimate"),
    "POST /v1/estimates/{estimate_id}/convert": ("write", "convert_estimate"),
    "POST /v1/payments/{payment_id}/refund": ("money", "refund_payment"),
    "POST /v1/payments/{payment_id}/cancel": ("money", "cancel_payment"),
    "POST /v1/payments/{payment_id}/dispute-evidence": ("money", "submit_dispute_evidence"),
    "POST /v1/payments/remittances": ("money", "record_tax_filing"),
    "POST /v1/orders": ("write", "create_order"),
    "POST /v1/orders/{order_id}/cash": ("money", "pay_order_cash"),
    "POST /v1/orders/{order_id}/pay": ("money", "pay_order"),
    "POST /v1/orders/{order_id}/gift-card": ("money", "apply_order_gift_card"),
    "POST /v1/gift-cards": ("money", "sell_gift_card"),
    "POST /v1/gift-cards/redeem": ("money", "redeem_gift_card"),
    "POST /v1/packages": ("money", "sell_package"),
    "POST /v1/packages/{package_id}/consume": ("write", "use_package_session"),
    "POST /v1/packages/{package_id}/cover": ("write", "cover_visit_with_package"),
    "POST /v1/subscriptions": ("money", "start_membership"),
    "POST /v1/subscriptions/{subscription_id}/cancel": ("money", "cancel_membership"),
    "POST /v1/subscriptions/{subscription_id}/cover": ("write", "cover_visit_with_membership"),
    "POST /v1/items": ("write", "create_item"),
    "POST /v1/items/{item_id}/restock": ("write", "restock_item"),
    "POST /v1/items/tax-class": ("write", "set_tax_class"),
    "POST /v1/resources": ("write", "create_resource"),
    "PATCH /v1/resources/{resource_id}": ("write", "update_resource"),
    "POST /v1/forms": ("write", "create_form"),
    "POST /v1/forms/send": ("outbound", "send_form"),
    "POST /v1/contracts": ("write", "create_contract"),
    "POST /v1/contracts/{contract_id}/versions": ("write", "publish_contract_version"),
    "POST /v1/contracts/send": ("outbound", "send_contract"),
    "POST /v1/signatures/{signature_id}/resend": ("outbound", "resend_signature_request"),
    "POST /v1/messages": ("outbound", "send_message"),
    "POST /v1/broadcasts": ("outbound", "send_broadcast"),
    "POST /v1/reviews/request": ("outbound", "request_review"),
}

# changes whose services refuse staff, checked before a card is made
MANAGER_ROUTES = frozenset(
    {
        "POST /v1/bookings/{booking_id}/crew",
        "DELETE /v1/bookings/{booking_id}/crew/{staff_id}",
        "POST /v1/clients/{client_id}/archive",
        "POST /v1/clients/{client_id}/restore",
        "POST /v1/clients/{client_id}/merge",
        "POST /v1/clients/archive",
        "POST /v1/invoices",
        "POST /v1/invoices/from-booking/{booking_id}",
        "POST /v1/invoices/{invoice_id}/send",
        "POST /v1/invoices/{invoice_id}/remind",
        "POST /v1/invoices/{invoice_id}/payments",
        "POST /v1/estimates",
        "POST /v1/estimates/{estimate_id}/send",
        "POST /v1/estimates/{estimate_id}/convert",
        "POST /v1/payments/{payment_id}/refund",
        "POST /v1/payments/{payment_id}/cancel",
        "POST /v1/payments/{payment_id}/dispute-evidence",
        "POST /v1/payments/remittances",
        "POST /v1/gift-cards",
        "POST /v1/gift-cards/redeem",
        "POST /v1/packages",
        "POST /v1/packages/{package_id}/consume",
        "POST /v1/subscriptions",
        "POST /v1/subscriptions/{subscription_id}/cancel",
        "POST /v1/items",
        "POST /v1/items/{item_id}/restock",
        "POST /v1/items/tax-class",
        "POST /v1/resources",
        "PATCH /v1/resources/{resource_id}",
        "POST /v1/forms",
        "POST /v1/forms/send",
        "POST /v1/contracts",
        "POST /v1/contracts/{contract_id}/versions",
        "POST /v1/contracts/send",
        "POST /v1/signatures/{signature_id}/resend",
        "POST /v1/broadcasts",
        "POST /v1/reviews/request",
    }
)

# own, account, card-entry, pay and outside-content routes, and changes without an Idempotency-Key
EXCLUDED_ROUTES = frozenset(
    {
        "GET /v1/assistant/conversations",
        "POST /v1/assistant/conversations",
        "GET /v1/assistant/conversations/{conversation_id}",
        "DELETE /v1/assistant/conversations/{conversation_id}",
        "POST /v1/assistant/conversations/{conversation_id}/stop",
        "POST /v1/assistant/conversations/{conversation_id}/turns",
        "POST /v1/assistant/wrap-up",
        "GET /v1/assistant/spend",
        "GET /v1/bookings/{booking_id}/receipt",
        "GET /v1/bookings/{booking_id}/reminder",
        "POST /v1/bookings/{booking_id}/check",
        "POST /v1/bookings/{booking_id}/check-in",
        "DELETE /v1/bookings/{booking_id}/check-in",
        "POST /v1/bookings/{booking_id}/depart",
        "POST /v1/broadcasts/{broadcast_id}/cancel",
        "PATCH /v1/business",
        "PATCH /v1/classes/{slot_id}/roster/{booking_id}",
        "POST /v1/connect/refresh",
        "POST /v1/connect/session",
        "GET /v1/connect/status",
        "POST /v1/consents/export",
        "POST /v1/devices/register",
        "POST /v1/devices/unregister",
        "POST /v1/earnings/adjustments",
        "POST /v1/earnings/approve",
        "POST /v1/earnings/pay",
        "POST /v1/earnings/unapprove",
        "POST /v1/earnings/unpay",
        "PATCH /v1/estimates/{estimate_id}",
        "POST /v1/estimates/{estimate_id}/accept",
        "POST /v1/estimates/{estimate_id}/decline",
        "POST /v1/files",
        "POST /v1/files/{file_id}/complete",
        "GET /v1/files/{file_id}/link",
        "POST /v1/files/{file_id}/share",
        "DELETE /v1/files/photos/{parent_type}/{parent_id}",
        "PATCH /v1/forms/{form_id}",
        "POST /v1/hours/{staff_id}/week",
        "PATCH /v1/invoices/{invoice_id}",
        "POST /v1/invoices/{invoice_id}/void",
        "PATCH /v1/items/{item_id}",
        "GET /v1/me",
        "POST /v1/me/verification",
        "DELETE /v1/notes/{note_id}",
        "PATCH /v1/notes/{note_id}",
        "POST /v1/notifications/read",
        "POST /v1/onboarding",
        "GET /v1/online-booking",
        "PATCH /v1/online-booking",
        "PATCH /v1/online-booking/addons",
        "PATCH /v1/orders/{order_id}",
        "POST /v1/orders/{order_id}/checkout",
        "POST /v1/orders/{order_id}/checkout/cancel",
        "POST /v1/orders/{order_id}/pickup",
        "POST /v1/orders/{order_id}/receipt",
        "POST /v1/orders/{order_id}/void",
        "DELETE /v1/payments/methods/{payment_method_id}",
        "POST /v1/payments/methods/{payment_method_id}/default",
        "POST /v1/payments/pad-links/{client_id}",
        "GET /v1/payments/pad-links/{client_id}",
        "DELETE /v1/payments/pad-links/{link_id}",
        "POST /v1/payments/setup-intent/{client_id}",
        "GET /v1/plan",
        "POST /v1/plan/change",
        "POST /v1/plan/checkout",
        "POST /v1/plan/portal",
        "GET /v1/previews/bookings/{booking_id}/departed",
        "GET /v1/previews/bookings/{booking_id}/rescheduled",
        "GET /v1/previews/contracts/{contract_id}/send",
        "GET /v1/previews/estimates/{estimate_id}/send",
        "GET /v1/previews/forms/{form_id}/send",
        "GET /v1/previews/invoices/{invoice_id}/remind",
        "GET /v1/previews/invoices/{invoice_id}/send",
        "GET /v1/previews/orders/{order_id}/ready",
        "GET /v1/previews/orders/{order_id}/receipt",
        "GET /v1/previews/reviews/request",
        "GET /v1/previews/signatures/{signature_id}/resend",
        "POST /v1/programs/{program_id}/cancel",
        "POST /v1/programs/{program_id}/enrolments/cancel",
        "POST /v1/proposals/approve",
        "GET /v1/proposals/{proposal_id}",
        "POST /v1/proposals/{proposal_id}/answer",
        "POST /v1/proposals/{proposal_id}/approve",
        "POST /v1/proposals/{proposal_id}/dismiss",
        "POST /v1/proposals/{proposal_id}/snooze",
        "PATCH /v1/recurrences/{recurrence_id}",
        "POST /v1/recurrences/{recurrence_id}/cancel",
        "POST /v1/reports/export",
        "GET /v1/reports/gst-hst.csv",
        "GET /v1/reports/income.csv",
        "GET /v1/reports/payouts.csv",
        "GET /v1/reports/pst.csv",
        "GET /v1/reports/sales-by-item.csv",
        "GET /v1/reports/staff-pay.csv",
        "GET /v1/reports/t4a.csv",
        "GET /v1/reviews/google",
        "GET /v1/reviews/google/accounts",
        "POST /v1/reviews/google/authorization",
        "POST /v1/reviews/google/authorization/complete",
        "GET /v1/reviews/google/callback",
        "POST /v1/reviews/google/disconnect",
        "POST /v1/reviews/google/location",
        "GET /v1/reviews/google/locations",
        "GET /v1/reviews/google/operations/{operation_id}",
        "POST /v1/reviews/google/replies",
        "POST /v1/reviews/google/replies/delete",
        "GET /v1/reviews/google/reviews",
        "PATCH /v1/staff/{staff_id}",
        "PATCH /v1/staff/{staff_id}/pay",
        "POST /v1/staff/{staff_id}/remove",
        "POST /v1/staff/invites",
        "POST /v1/staff/invites/{invite_id}/resend",
        "POST /v1/staff/invites/{invite_id}/revoke",
        "POST /v1/staff/invites/accept",
        "POST /v1/staff/invites/preview",
        "POST /v1/subjects",
        "DELETE /v1/subjects/{subject_id}",
        "PATCH /v1/subjects/{subject_id}",
        "POST /v1/terminal/connection-token",
        "POST /v1/threads/{thread_id}/read",
        "DELETE /v1/time-off/{hours_id}",
        "GET /v1/zones",
    }
)

_SUBJECT_PARAMS: dict[str, ProposalSubject] = {
    "booking_id": "booking",
    "client_id": "client",
    "invoice_id": "invoice",
    "payment_id": "payment",
    "thread_id": "thread",
}
# named through their client or service, since their own id tells the request check nothing
_OWNED_PARAMS = frozenset(
    {
        "subscription_id",
        "package_id",
        "order_id",
        "estimate_id",
        "signature_id",
        "slot_id",
        "program_id",
    }
)
# a chat step charges only a saved card, since no one is there to fill in a card form
_CARD_CHARGES = frozenset(
    {"collect_deposit", "pay_order", "record_invoice_payment", "sell_gift_card", "sell_package"}
)
_SAVED_CARD = "payment_method_id"
_PRIVATE_KEYS = frozenset(
    {
        "unit",
        "street_number",
        "street_name",
        "city",
        "postal_code",
        "rate_type",
        "rate_bps",
        "rate_cents",
        "retail_rate_bps",
        "payee",
        "ip",
        "strokes",
        "custom_fields",
        "stripe_customer_id",
        "t4a",
    }
)
_PRIVATE_PARTS = ("phone", "email", "address", "token", "secret")
_PRIVATE_INPUTS = frozenset({"phone", "email", "address", "file", "image", "signature"})
_FORMATS = {
    "date": "a date as YYYY-MM-DD",
    "date-time": "an ISO 8601 date and time with its offset",
    "time": "a time as HH:MM",
}
_LIMITS = {
    "minLength": "at least {} characters",
    "maxLength": "at most {} characters",
    "minimum": "at least {}",
    "maximum": "at most {}",
    "exclusiveMinimum": "more than {}",
    "exclusiveMaximum": "less than {}",
    "minItems": "at least {} items",
    "maxItems": "at most {} items",
}
_NARROWED = "only part of the result fits; narrow the query or ask for the next page"
_BEFORE = "before"
_TOOL_LINE = re.compile(r"^- ([A-Za-z0-9_.-]+): (.+)$")
_REGISTRIES: dict[int, "ToolRegistry"] = {}
_log = logging.getLogger(__name__)
_STOP_POLL_SECONDS = 0.5
_SHORT_RESULT_CHARS = 160
_SPOKEN = frozenset({"question", "model", "results", "resume"})
_TURN_STATUS = TypeAdapter[TurnStatus](TurnStatus)
_SPOKEN_WORD = re.compile(r"[^\W_]+")
_STORED_NAME = re.compile(r'"(?:[^"\\]|\\.)*"')
_CLIENT_NAME = re.compile(r'\bthe client ("(?:[^"\\]|\\.)*")')
_PARENTHESISED = re.compile(r"\([^)]*\)")
_RECORD_ID = re.compile(rf"\b(?:{'|'.join(sorted(set(PREFIXES.values())))})_[0-9A-Za-z]+\b")
# a running turn's task, kept so it isn't collected while its stream has gone
_RUNNING: set[asyncio.Task[None]] = set()
_UNVISITED = frozenset({"canceled", "no_show"})
_GONE: JsonObject = {
    "status": "gone",
    "note": "the card expired or was cleared before the model heard its outcome; "
    "read the record to see where things stand",
}
_LABEL_SUFFIX = re.compile(r"_(?:ids?|cents)$")
_EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")


async def offered_businesses(db: AsyncSession, user_id: str) -> list[str]:
    """The person's live businesses where the assistant is offered; the apps show it only there."""
    if not get_settings().assistant_provider:
        return []
    memberships = await db.scalars(
        select(Staff.business_id)
        .join(Business, Business.id == Staff.business_id)
        .where(Staff.user_id == user_id, Staff.status == "active", serving(clock.now()))
        .order_by(Staff.business_id)
    )
    return [business_id for business_id in memberships if assistant_offered(business_id)]


class UnportableSchema(ValueError):
    pass


@dataclass(frozen=True)
class AssistantTool:
    name: str
    label: ToolLabel
    description: str
    parameters: JsonObject
    route: str | None = None
    path_params: tuple[str, ...] = ()
    query_params: tuple[str, ...] = ()
    body: type[BaseModel] | None = None

    @property
    def spec(self) -> Tool:
        return Tool(name=self.name, description=self.description, parameters=self.parameters)


@dataclass(frozen=True)
class ToolOutcome:
    """What a tool gives back to the model, and what the chat shows for it."""

    content: JsonObject
    refused: bool = False
    proposal_id: str | None = None
    record: JsonObject | None = None
    loaded: tuple[str, ...] = ()


@dataclass(frozen=True)
class ToolRegistry:
    tools: Mapping[str, AssistantTool]

    def core(self) -> list[AssistantTool]:
        return [self.tools[name] for name in CORE_TOOLS]

    def find(self, query: str) -> list[AssistantTool]:
        """The tools outside the core set that match the most words, a name's matches first."""
        words = re.findall(r"[a-z]{3,}", query.lower())

        def score(tool: AssistantTool) -> int:
            said = tool.description.lower()
            return sum(2 * (word in tool.name) + (word in said) for word in words)

        scored = sorted(
            (-score(tool), tool.name) for tool in self.tools.values() if tool.name not in CORE_TOOLS
        )
        return [self.tools[name] for points, name in scored[:FOUND_TOOLS] if points < 0]


class ToolRefused(Exception):
    def __init__(self, content: JsonObject) -> None:
        super().__init__(content.get("error"))
        self.content = content


_SERVICE_TOOLS: dict[str, type[ToolArguments]] = {
    "read_clients": ClientsQuery,
    "read_bookings": BookingsQuery,
    "read_open_times": OpenTimesQuery,
    "read_invoices": InvoicesQuery,
    "read_catalog": CatalogQuery,
    "read_threads": ThreadsQuery,
    "find_tools": ToolsQuery,
    "open_record": RecordQuery,
}


def v1_routes(router: APIRouter) -> list[tuple[str, str, APIRoute]]:
    """Each /v1 route as its method and full path, walking the included routers."""

    def walk(inner: APIRouter, prefix: str) -> Iterator[tuple[str, APIRoute]]:
        for route in inner.routes:
            if isinstance(route, APIRoute):
                yield prefix + route.path, route
                continue
            child = getattr(route, "original_router", None)
            context = getattr(getattr(route, "include_context", None), "prefix", "") or ""
            if isinstance(child, APIRouter):
                yield from walk(child, prefix + str(context))

    return [
        (method, path, route)
        for path, route in walk(router, "")
        if path.startswith("/v1/")
        for method in sorted((route.methods or set[str]()) - {"HEAD", "OPTIONS"})
    ]


@cache
def tool_descriptions() -> dict[str, str]:
    lines = TOOLS_FILE.read_text().splitlines()
    return {found[1]: found[2] for line in lines if (found := _TOOL_LINE.match(line))}


def tool_registry(router: APIRouter) -> ToolRegistry:
    """Every tool: the service reads, remember, and each labelled route; built once per app."""
    # a router can't be hashed, and the app's lives as long as the process
    built = _REGISTRIES.get(id(router))
    if built is None:
        built = _REGISTRIES[id(router)] = _build_registry(router)
    return built


def _build_registry(router: APIRouter) -> ToolRegistry:
    descriptions = tool_descriptions()

    def described(name: str) -> str:
        if name not in descriptions:
            raise ValueError(f"tool {name} has no line in prompts/tools.md")
        return descriptions[name]

    tools: dict[str, AssistantTool] = {
        name: AssistantTool(
            name=name,
            label="read",
            description=described(name),
            parameters=tool_parameters(arguments),
        )
        for name, arguments in _SERVICE_TOOLS.items()
    }
    tools["remember"] = AssistantTool(
        name="remember",
        label="write",
        description=described("remember"),
        parameters=tool_parameters(Remember),
        route="POST /v1/notes",
    )
    for method, path, route in v1_routes(router):
        labelled = ROUTE_TOOLS.get(f"{method} {path}")
        if labelled is not None:
            label, name = labelled
            tools[name] = _route_tool(name, label, method, path, route, described(name))
    return ToolRegistry(tools=tools)


def tool_parameters(arguments: type[BaseModel]) -> JsonObject:
    schema = portable(_schema(arguments.model_json_schema()))
    return {
        "type": "object",
        "properties": schema.get("properties", {}),
        "required": schema.get("required", []),
    }


def _route_tool(
    name: str, label: ToolLabel, method: str, path: str, route: APIRoute, description: str
) -> AssistantTool:
    path_params = tuple(param.alias for param in route.dependant.path_params)
    properties: JsonObject = {
        param: {"type": "string", "description": f"the {param.removesuffix('_id')} id"}
        for param in path_params
    }
    required: list[Json] = [*path_params]
    query_params = tuple(param.alias for param in route.dependant.query_params)
    body: type[BaseModel] | None = None
    for param in route.dependant.query_params:
        annotation = TypeAdapter[object](param.field_info.annotation)
        schema = portable(_schema(annotation.json_schema()))
        if param.alias == _BEFORE:
            schema["description"] = f"{schema.get('description', '')}; defaults to now"
        elif param.field_info.description:
            schema["description"] = param.field_info.description
        properties[param.alias] = schema
        if param.field_info.is_required() and param.alias != _BEFORE:
            required.append(param.alias)
    if method != "GET" and route.body_field is not None:
        model = route.body_field.field_info.annotation
        if not isinstance(model, type) or not issubclass(model, BaseModel):
            raise UnportableSchema(f"{method} {path} takes a body that isn't one model")
        schema = portable(_schema(model.model_json_schema()))
        fields = _schema(schema.get("properties"))
        if set(fields) & set(properties):
            raise UnportableSchema(f"{method} {path} has a body field named like a parameter")
        properties.update(fields)
        listed = schema.get("required")
        required.extend(listed if isinstance(listed, list) else [])
        body = model
    return AssistantTool(
        name=name,
        label=label,
        description=description,
        parameters={"type": "object", "properties": properties, "required": required},
        route=f"{method} {path}",
        path_params=path_params,
        query_params=query_params,
        body=body,
    )


def portable(node: JsonObject, definitions: JsonObject | None = None) -> JsonObject:
    """A JSON Schema cut to what Gemini and Claude both take; limits move into the description."""
    defs = definitions if definitions is not None else _schema(node.get("$defs"))
    reference = node.get("$ref")
    if isinstance(reference, str):
        target = defs.get(reference.rpartition("/")[2])
        if not isinstance(target, dict):
            raise UnportableSchema(f"unresolved schema reference {reference}")
        return portable({**target, **{k: v for k, v in node.items() if k != "$ref"}}, defs)
    for combiner in ("anyOf", "oneOf", "allOf"):
        variants = node.get(combiner)
        if isinstance(variants, list):
            kept = [v for v in variants if isinstance(v, dict) and v.get("type") != "null"]
            if len(kept) != 1:
                raise UnportableSchema("a schema with more than one kind of value")
            rest = {k: v for k, v in node.items() if k != combiner}
            return portable({**kept[0], **rest}, defs)
    kind = node.get("type")
    if isinstance(kind, list):
        kinds = [k for k in kind if k != "null"]
        kind = kinds[0] if len(kinds) == 1 else None
    if kind is None and ("enum" in node or "const" in node):
        kind = "string"
    if not isinstance(kind, str) or kind not in PORTABLE_TYPES:
        raise UnportableSchema(f"a schema of type {kind!r}")
    out: JsonObject = {"type": kind}
    notes: list[str] = []
    values = [node["const"]] if "const" in node else node.get("enum")
    if isinstance(values, list):
        if all(isinstance(value, str) for value in values):
            out["enum"] = values
        else:
            notes.append("one of " + ", ".join(json.dumps(value) for value in values))
    if kind == "object":
        fields = node.get("properties")
        if isinstance(fields, dict) and fields:
            out["properties"] = {
                name: portable(_schema(value), defs) for name, value in fields.items()
            }
            listed = node.get("required")
            if isinstance(listed, list):
                out["required"] = [name for name in listed if isinstance(name, str)]
        else:
            notes.append("an object of any keys")
    if kind == "array":
        items = node.get("items")
        out["items"] = portable(items, defs) if isinstance(items, dict) else {"type": "string"}
    if isinstance(shape := node.get("format"), str) and shape in _FORMATS:
        notes.append(_FORMATS[shape])
    notes.extend(
        template.format(node[key])
        for key, template in _LIMITS.items()
        if isinstance(node.get(key), (int, float))
    )
    if node.get("default") not in (None, [], {}):
        notes.append(f"defaults to {json.dumps(node.get('default'))}")
    described = node.get("description")
    said = [described.strip()] if isinstance(described, str) and described.strip() else []
    if text := "; ".join([*said, *notes]):
        out["description"] = text
    return out


class AssistantTools:
    """Runs a tool as the person asking; a change only becomes a proposal they approve."""

    def __init__(
        self,
        db: AsyncSession,
        principal: Principal,
        registry: ToolRegistry,
        caller: RouteCaller,
        gateway: PaymentGateway,
    ) -> None:
        self.db = db
        self.principal = principal
        self.biz = principal.business_id
        self.registry = registry
        self.caller = caller
        self.gateway = gateway
        self._business: Business | None = None

    async def run(self, name: str, arguments: JsonObject, conversation_id: str) -> ToolOutcome:
        """One tool call; a refusal goes back to the model with the route's error code."""
        try:
            tool = self.registry.tools.get(name)
            if tool is None:
                raise ToolRefused({"error": "unknown_tool", "message": f"no tool named {name}"})
            if tool.label in WRITES:
                return await self.propose(conversation_id, [(name, arguments)])
            if tool.route is not None:
                return await self._route_read(tool, arguments)
            return await self._service_read(tool, arguments)
        except ToolRefused as refusal:
            return ToolOutcome(content=refusal.content, refused=True)
        except AppError as error:
            return ToolOutcome(content=_refusal(error), refused=True)

    async def propose(
        self, conversation_id: str, calls: Sequence[tuple[str, JsonObject]]
    ) -> ToolOutcome:
        """One proposal with a step per write call; nothing runs until the person approves."""
        try:
            await self._own_conversation(conversation_id)
            steps = [await self.step(name, arguments) for name, arguments in calls]
        except ToolRefused as refusal:
            return ToolOutcome(content=refusal.content, refused=True)
        except AppError as error:
            return ToolOutcome(content=_refusal(error), refused=True)
        subject = next((found for _, found in steps if found is not None), None)
        proposal = Proposal(
            id=new_id("proposal"),
            business_id=self.biz,
            subject_type=subject[0] if subject else None,
            subject_id=subject[1] if subject else None,
            conversation_id=conversation_id,
            status="open",
            steps=[step.model_dump() for step, _ in steps],
        )
        async with transaction(self.db):
            self.db.add(proposal)
            await self.db.flush()
        listed: list[Json] = [{"route": step.route, "body": _json(step.body)} for step, _ in steps]
        content: JsonObject = {
            "proposal_id": proposal.id,
            "status": "awaiting_approval",
            "steps": listed,
        }
        return ToolOutcome(content=content, proposal_id=proposal.id)

    async def step(
        self, name: str, arguments: JsonObject
    ) -> tuple[ProposalStep, tuple[ProposalSubject, str] | None]:
        """A write call checked against its route's body, as the step a proposal would run."""
        tool = self.registry.tools.get(name)
        if tool is None or tool.label not in WRITES or tool.route is None:
            raise ToolRefused({"error": "unknown_tool", "message": f"no change named {name}"})
        if name == "remember":
            return self._remember(_validated(Remember, arguments)), None
        if tool.route in MANAGER_ROUTES:
            assert_role(
                self.principal, "owner", "admin", message="only an owner or admin can do this"
            )
        _known(tool, arguments)
        parts = {param: _path_part(arguments, param) for param in tool.path_params}
        query = {
            param: _query_value(value)
            for param in tool.query_params
            if (value := arguments.get(param)) is not None
        }
        fields = {
            k: v for k, v in arguments.items() if k not in parts and k not in tool.query_params
        }
        body: dict[str, object] = {}
        if tool.body is not None:
            try:
                checked = tool.body.model_validate(fields)
            except ValidationError as error:
                raise ToolRefused(_invalid(error)) from error
            body = checked.model_dump(mode="json", exclude_unset=True)
        subject = _subject(parts, body)
        if subject is not None:
            await self.record(*subject)
        if name in _CARD_CHARGES:
            card = await self._saved_card(name, parts, body, query)
            if card is not None and _SAVED_CARD in tool.query_params:
                query[_SAVED_CARD] = card
            elif card is not None:
                body[_SAVED_CARD] = card
        method, _, path = tool.route.partition(" ")
        for param, value in parts.items():
            path = path.replace(f"{{{param}}}", quote(value, safe=""))
        if query:
            path = f"{path}?{urlencode(query)}"
        return ProposalStep(route=f"{method} {path}", body=body), subject

    async def _saved_card(
        self,
        name: str,
        parts: Mapping[str, str],
        body: Mapping[str, object],
        query: Mapping[str, str],
    ) -> str | None:
        """The saved card a charge uses, the client's default unless named; None for cash."""
        if body.get("cash") is True or body.get("method", "card") != "card":
            return None
        payer = await self._payer(name, parts, body)
        given = query.get(_SAVED_CARD) or body.get(_SAVED_CARD)
        card = given if isinstance(given, str) and given else "default"
        try:
            if payer is None:
                raise NotFound("no client to charge")
            await resolve_saved_method_ref(self.db, self.biz, card, payer)
        except NotFound as error:
            raise ToolRefused(
                {
                    "error": "no_saved_card",
                    "message": "the client has no saved card to charge, and the chat can't take "
                    "a card; tell the person to take this payment in the app",
                }
            ) from error
        return card

    async def _payer(
        self, name: str, parts: Mapping[str, str], body: Mapping[str, object]
    ) -> str | None:
        """The client a card charge is for, from the record it pays or its body."""
        if name == "collect_deposit":
            booking = await self.db.scalar(
                scoped(Booking, self.biz, soft_delete=True).where(Booking.id == parts["booking_id"])
            )
            if booking is None:
                raise NotFound("booking not found")
            return booking.client_id
        if name == "pay_order":
            order = await self.db.scalar(
                scoped(Order, self.biz).where(Order.id == parts["order_id"])
            )
            if order is None:
                raise NotFound("order not found")
            return order.client_id
        if name == "record_invoice_payment":
            invoice = await self.db.scalar(
                scoped(Invoice, self.biz).where(Invoice.id == parts["invoice_id"])
            )
            if invoice is None:
                raise NotFound("invoice not found")
            return invoice.client_id
        payer = body.get("purchaser_client_id" if name == "sell_gift_card" else "client_id")
        return payer if isinstance(payer, str) else None

    async def changes(
        self, conversation_id: str, calls: Sequence[tuple[str, JsonObject]]
    ) -> list[str] | ToolOutcome:
        """Each write call checked as a step and described by code, or the refusal it gets."""
        try:
            await self._own_conversation(conversation_id)
            return [await self.change(name, arguments) for name, arguments in calls]
        except ToolRefused as refusal:
            return ToolOutcome(content=refusal.content, refused=True)
        except AppError as error:
            return ToolOutcome(content=_refusal(error), refused=True)

    async def change(self, name: str, arguments: JsonObject) -> str:
        """The change a write call makes, in words built from its checked step, never free text."""
        step, _ = await self.step(name, arguments)
        tool = self.registry.tools[name]
        action = tool.description.split(". ")[0].rstrip(".")
        parts = {param: _path_part(arguments, param) for param in tool.path_params}
        parts.update(parse_qsl(urlsplit(step.route.partition(" ")[2]).query))
        fields = _schema(tool.parameters.get("properties"))
        # remember's note body is built in code, so it's described by the scope it was given
        body = (
            {
                "text": step.body.get("body"),
                "scope": "business" if step.body.get("parent_type") == "business" else "personal",
            }
            if name == "remember"
            else step.body
        )
        details = [
            f"{_LABEL_SUFFIX.sub('', key).replace('_', ' ')}: "
            f"{await self._said(key, value, _schema(fields.get(key)))}"
            for key, value in [*parts.items(), *body.items()]
            if value is not None
        ]
        return f"{action}. {'; '.join(details)}" if details else f"{action}."

    async def _said(self, key: str, value: object, schema: JsonObject) -> str:
        """A value as code renders it; text the model chose shows only as one of its enum."""
        business = await self.business()
        locale = locale_for(business=business)
        if isinstance(value, bool):
            return "yes" if value else "no"
        if isinstance(value, int) and key.endswith("_cents"):
            return format_money(locale, value, currency_for(business))
        if isinstance(value, int | float):
            return str(value)
        if isinstance(value, list):
            items: list[object] = [*value]
            single = key.removesuffix("s")
            inner = _schema(schema.get("items"))
            listed = [await self._said(single, item, inner) for item in items[:LISTED_VALUES]]
            if len(items) > LISTED_VALUES:
                listed.append(f"and {len(items) - LISTED_VALUES} more")
            return "; ".join(listed) or "none"
        if isinstance(value, dict):
            nested = _schema(schema.get("properties"))
            given = {str(k): v for k, v in value.items() if v is not None}
            # only keys the tool's schema names, since a free-form object's keys are model text
            said = [
                f"{k.replace('_', ' ')} {await self._said(k, v, _schema(nested[k]))}"
                for k, v in given.items()
                if k in nested
            ]
            if unnamed := len(given) - len(said):
                said.append(f"values not shown: {unnamed}")
            return f"({', '.join(said)})"
        if not isinstance(value, str):
            return "(not shown)"
        if key == _SAVED_CARD:
            return "the client's default saved card" if value == "default" else "a saved card"
        subject = _SUBJECT_PARAMS.get(key)
        if subject is not None:
            return _named(await self.record(subject, value))
        if key in _OWNED_PARAMS:
            return await self._owned(key, value)
        if key.endswith(("_id", "_ids")) and _RECORD_ID.fullmatch(value):
            return value
        with suppress(ValueError):
            moment = datetime.fromisoformat(value)
            if moment.tzinfo is not None:
                return format_day_and_time(locale, moment, business.timezone)
            return value
        if value in _strings(schema.get("enum")):
            return value
        # written by the model, so it could carry what a client wrote
        return "(text not shown)"

    async def record(self, subject_type: ProposalSubject, subject_id: str) -> JsonObject:
        """A record the person can see, as the answer links it; NotFound otherwise."""
        business = await self.business()
        locale = locale_for(business=business)
        if subject_type == "client":
            client = await self._client(subject_id)
            return {"type": "client", "id": client.id, "name": client.name}
        if subject_type == "thread":
            thread = await self.db.scalar(scoped(Thread, self.biz).where(Thread.id == subject_id))
            if thread is None:
                raise NotFound("thread not found")
            client = await self._client(thread.client_id)
            return {"type": "thread", "id": thread.id, "client": client.name}
        if subject_type == "booking":
            booking = await self.db.scalar(
                scoped(Booking, self.biz, soft_delete=True).where(Booking.id == subject_id)
            )
            if booking is None or not (
                is_manager(self.principal.role) or booking.staff_id == self.principal.staff_id
            ):
                raise NotFound("booking not found")
            client = await self._client(booking.client_id)
            return {
                "type": "booking",
                "id": booking.id,
                "client": client.name,
                "starts": format_day_and_time(locale, booking.starts_at, business.timezone),
            }
        assert_role(
            self.principal, "owner", "admin", message="only an owner or admin can read billing"
        )
        if subject_type == "invoice":
            invoice = await self.db.scalar(
                scoped(Invoice, self.biz).where(Invoice.id == subject_id)
            )
            if invoice is None:
                raise NotFound("invoice not found")
            client = await self._client(invoice.client_id)
            return {
                "type": "invoice",
                "id": invoice.id,
                "number": invoice.number,
                "client": client.name,
            }
        payment = await self.db.scalar(scoped(Payment, self.biz).where(Payment.id == subject_id))
        if payment is None:
            raise NotFound("payment not found")
        payer = await self._client(payment.client_id) if payment.client_id else None
        return {
            "type": "payment",
            "id": payment.id,
            "amount": format_money(locale, payment.amount_cents, payment.currency),
            "client": payer.name if payer else None,
        }

    async def _owned(self, key: str, record_id: str) -> str:
        """A record named through its client and service, so the check can tell whose it is."""
        missing = NotFound(f"{key.removesuffix('_id')} not found")
        if key == "subscription_id":
            membership = await self.db.scalar(
                scoped(Subscription, self.biz).where(Subscription.id == record_id)
            )
            if membership is None:
                raise missing
            item = await self._item_name(membership.item_id)
            return f"the membership {item}{await self._for(membership.client_id)}"
        if key == "package_id":
            package = await self.db.scalar(scoped(Package, self.biz).where(Package.id == record_id))
            if package is None:
                raise missing
            item = await self._item_name(package.item_id)
            return f"the package {item}{await self._for(package.client_id)}"
        if key == "order_id":
            order = await self.db.scalar(scoped(Order, self.biz).where(Order.id == record_id))
            if order is None:
                raise missing
            sale = f"sale S-{order.number}" if order.number else "an unnumbered sale"
            return f"{sale}{await self._for(order.client_id)}"
        if key == "estimate_id":
            estimate = await self.db.scalar(
                scoped(Estimate, self.biz).where(Estimate.id == record_id)
            )
            if estimate is None:
                raise missing
            numbered = f"estimate {estimate.number}" if estimate.number else "a draft estimate"
            return f"{numbered}{await self._for(estimate.client_id)}"
        if key == "signature_id":
            signature = await self.db.scalar(
                scoped(Signature, self.biz).where(Signature.id == record_id)
            )
            if signature is None:
                raise missing
            contract = await self.db.scalar(
                scoped(Contract, self.biz)
                .with_only_columns(Contract.name)
                .where(Contract.id == signature.contract_id)
            )
            return (
                f"the signature request for {_quoted(contract)}"
                f"{await self._for(signature.client_id)}"
            )
        if key == "slot_id":
            slot = await self.db.scalar(scoped(Slot, self.biz).where(Slot.id == record_id))
            if slot is None:
                raise missing
            business = await self.business()
            starts = format_day_and_time(
                locale_for(business=business), slot.starts_at, business.timezone
            )
            return f"the class {await self._item_name(slot.item_id)} on {starts}"
        # a program is a class schedule anyone enrols in, so it has no client of its own
        program = await self.db.scalar(
            scoped(Recurrence, self.biz).where(
                Recurrence.id == record_id, Recurrence.client_id.is_(None)
            )
        )
        if program is None:
            raise missing
        return f"the program {await self._item_name(program.item_id)}"

    async def _item_name(self, item_id: str) -> str:
        name = await self.db.scalar(
            scoped(Item, self.biz).with_only_columns(Item.name).where(Item.id == item_id)
        )
        return _quoted(name)

    async def _for(self, client_id: str | None) -> str:
        if client_id is None:
            return " for a walk-in"
        return f" for the client {_quoted((await self._client(client_id)).name)}"

    async def business(self) -> Business:
        if self._business is None:
            self._business = await self.db.get(Business, self.biz)
            if self._business is None:
                raise NotFound("business not found")
        return self._business

    def _remember(self, memory: Remember) -> ProposalStep:
        """Staff keep personal memories only, since owners and admins edit the business's."""
        # a scope the model left out falls to the person's own when they can't share
        if memory.scope == "business" and "scope" in memory.model_fields_set:
            assert_role(
                self.principal,
                "owner",
                "admin",
                message="only an owner or admin can save a memory for the whole business; "
                "offer to remember it for this person instead",
            )
        shared = memory.scope == "business" and is_manager(self.principal.role)
        return ProposalStep(
            route="POST /v1/notes",
            body={
                "parent_type": "business" if shared else "user",
                "parent_id": self.biz if shared else self.principal.user_id,
                "body": memory.text,
            },
        )

    async def _own_conversation(self, conversation_id: str) -> None:
        owner = await self.db.scalar(
            scoped(Conversation, self.biz)
            .with_only_columns(Conversation.user_id)
            .where(Conversation.id == conversation_id)
        )
        if owner != self.principal.user_id:
            raise NotFound("conversation not found", code="conversation_not_found")

    async def _route_read(self, tool: AssistantTool, arguments: JsonObject) -> ToolOutcome:
        _known(tool, arguments)
        path = (tool.route or "").partition(" ")[2]
        for param in tool.path_params:
            path = path.replace(f"{{{param}}}", quote(_path_part(arguments, param), safe=""))
        query = {
            param: _query_value(value)
            for param in tool.query_params
            if (value := arguments.get(param)) is not None
        }
        if _BEFORE in tool.query_params and _BEFORE not in query:
            query[_BEFORE] = clock.now().isoformat()
        target = f"{path}?{urlencode(query)}" if query else path
        # the route opens its own session, so this one holds no transaction across the call
        if self.db.in_transaction() and not self.db.info.get("atomic"):
            await self.db.commit()
        called = await self.caller.call("GET", target, {}, "")
        if called.status >= 400:
            error = called.body.get("error")
            refusal: JsonObject = {
                "error": error if isinstance(error, str) else "refused",
                "status": called.status,
            }
            return ToolOutcome(content=refusal, refused=True)
        return ToolOutcome(content=capped(_object(called.body)))

    async def _service_read(self, tool: AssistantTool, arguments: JsonObject) -> ToolOutcome:
        if tool.name == "find_tools":
            found = self.registry.find(_validated(ToolsQuery, arguments).query)
            listed: list[Json] = [{"name": t.name, "description": t.description} for t in found]
            return ToolOutcome(content={"tools": listed}, loaded=tuple(t.name for t in found))
        if tool.name == "open_record":
            asked = _validated(RecordQuery, arguments)
            linked = await self.record(asked.type, asked.id)
            return ToolOutcome(content=linked, record={"type": asked.type, "id": asked.id})
        reads = {
            "read_clients": self._clients,
            "read_bookings": self._bookings,
            "read_open_times": self._open_times,
            "read_invoices": self._invoices,
            "read_catalog": self._catalog,
            "read_threads": self._threads,
        }
        return ToolOutcome(content=capped(_object(await reads[tool.name](arguments))))

    async def _clients(self, arguments: JsonObject) -> JsonObject:
        query = _validated(ClientsQuery, arguments)
        found = await ClientService(self.db, self.principal).find(
            query.query, _offset(query.page), PAGE_ROWS + 1
        )
        rows: list[Json] = [
            {"id": c.id, "name": c.name, "tags": _json(c.tags), "status": c.status} for c in found
        ]
        return _paged(rows, query.page)

    async def _bookings(self, arguments: JsonObject) -> JsonObject:
        query = _validated(BookingsQuery, arguments)
        business = await self.business()
        tz = zone(business.timezone)
        first = _day(query.day, clock.today(tz))
        locale = locale_for(business=business)
        found = await BookingService(self.db, self.principal, self.gateway).between(
            local_day(first, tz)[0],
            local_day(first + timedelta(days=query.days - 1), tz)[1],
            query.client_id,
            _offset(query.page),
            PAGE_ROWS + 1,
        )
        rows: list[Json] = [
            {
                "id": visit.id,
                "client": visit.client,
                "client_id": visit.client_id,
                "service": visit.service,
                "staff": visit.staff,
                "staff_id": visit.staff_id,
                "starts": format_day_and_time(locale, visit.starts_at, business.timezone),
                "starts_at": visit.starts_at.isoformat(),
                "ends_at": visit.ends_at.isoformat(),
                "status": visit.status,
            }
            for visit in found
        ]
        return _paged(rows, query.page)

    async def _open_times(self, arguments: JsonObject) -> JsonObject:
        query = _validated(OpenTimesQuery, arguments)
        business = await self.business()
        day = _day(query.day, clock.today(zone(business.timezone)))
        locale = locale_for(business=business)
        found = await BookingService(self.db, self.principal, self.gateway).open_times(
            query.service_id, day, query.staff_id
        )
        now = clock.now()
        rows: list[Json] = [
            {
                "staff": name,
                "staff_id": staff_id,
                "starts": format_day_and_time(locale, start, business.timezone),
                "starts_at": start.isoformat(),
            }
            for staff_id, name, start in found
            if start > now
        ]
        return {"rows": rows}

    async def _invoices(self, arguments: JsonObject) -> JsonObject:
        query = _validated(InvoicesQuery, arguments)
        business = await self.business()
        locale = locale_for(business=business)
        found = await BillingService(self.db, self.principal).find_invoices(
            query.status, query.client_id, _offset(query.page), PAGE_ROWS + 1
        )
        rows: list[Json] = [
            {
                "id": listed.invoice.id,
                "number": listed.invoice.number,
                "client": listed.client,
                "client_id": listed.invoice.client_id,
                "status": listed.status,
                "total": format_money(locale, listed.invoice.total_cents, listed.invoice.currency),
                "owed": format_money(locale, listed.balance_cents, listed.invoice.currency),
                "due": _when(locale, listed.invoice.due_at, business.timezone),
                "issued": _when(locale, listed.invoice.issued_at, business.timezone),
            }
            for listed in found
        ]
        return _paged(rows, query.page)

    async def _catalog(self, arguments: JsonObject) -> JsonObject:
        query = _validated(CatalogQuery, arguments)
        business = await self.business()
        locale = locale_for(business=business)
        currency = currency_for(business)
        found = await CatalogService(self.db, self.principal).find(
            query.query, _offset(query.page), PAGE_ROWS + 1
        )
        rows: list[Json] = [
            {
                "id": item.id,
                "name": item.name,
                "kind": item.kind,
                "price": format_money(locale, item.price_cents, currency),
                "minutes": item.duration_min,
                "addon": item.addon,
            }
            for item in found
        ]
        return _paged(rows, query.page)

    async def _threads(self, arguments: JsonObject) -> JsonObject:
        query = _validated(ThreadsQuery, arguments)
        business = await self.business()
        locale = locale_for(business=business)
        found = await MessageService(self.db, self.principal).threads(
            query.query, query.client_id, _offset(query.page), PAGE_ROWS + 1
        )
        rows: list[Json] = [
            {
                "id": thread.id,
                "client": thread.client,
                "client_id": thread.client_id,
                "last_message": None
                if thread.last_direction is None
                else {
                    "text": thread.last_body,
                    "written_by": "client" if thread.last_direction == "in" else "business",
                    "at": _when(locale, thread.last_at, business.timezone),
                },
            }
            for thread in found
        ]
        return _paged(rows, query.page)

    async def _client(self, client_id: str) -> Client:
        client = await self.db.scalar(
            scoped(Client, self.biz, soft_delete=True).where(Client.id == client_id)
        )
        if client is None:
            raise NotFound("client not found")
        return client


def capped(content: JsonObject) -> JsonObject:
    """A result cut to about 2,000 tokens by dropping rows from its longest list, with a hint."""
    out = dict(content)
    while _size(out) > RESULT_CHARS:
        lists = [(len(v), k) for k, v in out.items() if isinstance(v, list) and v]
        if not lists:
            return {"truncated": True, "hint": _NARROWED}
        length, key = max(lists)
        rows = out[key]
        out[key] = rows[: length - max(1, length // 4)] if isinstance(rows, list) else rows
        out["truncated"] = True
        out["hint"] = _NARROWED
    return out


def is_private(key: str) -> bool:
    """A field the assistant never reads: contact details, addresses, pay and secrets."""
    lowered = key.lower()
    return lowered in _PRIVATE_KEYS or any(part in lowered for part in _PRIVATE_PARTS)


def _json(value: object, *, redact: bool = True) -> Json:
    """A value as JSON for the model, without private fields and with a client's words marked."""
    if isinstance(value, dict):
        hidden = _private_answers(value) if redact else frozenset[str]()
        out: JsonObject = {
            str(key): _json(item, redact=redact)
            for key, item in value.items()
            if not (redact and is_private(str(key)))
        }
        answers = out.get("answers")
        if hidden and isinstance(answers, dict):
            out["answers"] = {k: v for k, v in answers.items() if k not in hidden}
        if redact and (out.get("direction") == "in" or "answers" in out):
            out["written_by"] = "client"
        return out
    if isinstance(value, (list, tuple)):
        return [_json(item, redact=redact) for item in value]
    if isinstance(value, str):
        # an open invite's name is its address, so addresses go wherever they sit
        return _EMAIL.sub("(email)", without_links(value)) if redact else value
    if value is None or isinstance(value, (int, float, bool)):
        return value
    return str(value)


def _private_answers(value: Mapping[object, object]) -> frozenset[str]:
    """Answers to contact, address, file and signature questions, keyed by field id or name."""
    fields = value.get("fields")
    if not isinstance(fields, list) or not isinstance(value.get("answers"), dict):
        return frozenset()
    hidden: set[str] = set()
    for field in fields:
        if isinstance(field, dict) and field.get("input") in _PRIVATE_INPUTS:
            hidden.update(str(field[key]) for key in ("id", "name") if key in field)
    return frozenset(hidden)


def _object(value: object, *, redact: bool = True) -> JsonObject:
    converted = _json(value, redact=redact)
    return converted if isinstance(converted, dict) else {}


def _schema(value: object) -> JsonObject:
    return _object(value, redact=False)


def _size(content: JsonObject) -> int:
    return len(json.dumps(content, ensure_ascii=False))


def _paged(rows: list[Json], page: int) -> JsonObject:
    content: JsonObject = {"rows": rows[:PAGE_ROWS]}
    if len(rows) > PAGE_ROWS:
        content["next_page"] = page + 1
    return content


def _offset(page: int) -> int:
    return (page - 1) * PAGE_ROWS


def _day(value: str, today: date) -> date:
    if value == "today":
        return today
    if value == "tomorrow":
        return today + timedelta(days=1)
    try:
        return date.fromisoformat(value)
    except ValueError as error:
        raise ToolRefused(
            {"error": "invalid_arguments", "problems": ["day: not a date"]}
        ) from error


def _when(locale: str, moment: datetime | None, timezone: str) -> str | None:
    return None if moment is None else format_day_and_time(locale, moment, timezone)


def _validated[ArgumentsT: ToolArguments](
    arguments: type[ArgumentsT], given: JsonObject
) -> ArgumentsT:
    try:
        return arguments.model_validate(given)
    except ValidationError as error:
        raise ToolRefused(_invalid(error)) from error


def _invalid(error: ValidationError) -> JsonObject:
    problems: list[Json] = [
        f"{'.'.join(str(part) for part in problem['loc']) or 'arguments'}: {problem['msg']}"
        for problem in error.errors()
    ]
    return {"error": "invalid_arguments", "problems": problems}


def _known(tool: AssistantTool, arguments: JsonObject) -> None:
    fields = _schema(tool.parameters.get("properties"))
    unknown = sorted(set(arguments) - set(fields))
    if unknown:
        problems: list[Json] = [f"{name}: not an argument of {tool.name}" for name in unknown]
        raise ToolRefused({"error": "invalid_arguments", "problems": problems})


def _path_part(arguments: JsonObject, param: str) -> str:
    value = arguments.get(param)
    if not isinstance(value, str) or not value.strip():
        raise ToolRefused({"error": "invalid_arguments", "problems": [f"{param}: required"]})
    return value.strip()


def _query_value(value: Json) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return value if isinstance(value, str) else json.dumps(value)


def _subject(
    parts: Mapping[str, str], body: Mapping[str, object]
) -> tuple[ProposalSubject, str] | None:
    """The record a change is about: its path's first record, else the client in its body."""
    for param, value in [*parts.items(), *body.items()]:
        subject = _SUBJECT_PARAMS.get(param)
        if subject is not None and isinstance(value, str):
            return subject, value
    return None


def _quoted(name: object) -> str:
    """A name as a JSON string, so a quote inside it can't end it and add words of its own."""
    return json.dumps(" ".join(str(name).split())[:NAME_CHARS], ensure_ascii=False)


def _named(record: JsonObject) -> str:
    """A record a change is about, as the request check reads it."""
    kind, client = record.get("type"), record.get("client")
    of = f" for the client {_quoted(client)}" if isinstance(client, str) else ""
    if kind == "client":
        return f"the client {_quoted(record.get('name'))}"
    if kind == "thread":
        return f"the text thread{of}"
    if kind == "booking":
        return f"the visit on {record.get('starts')}{of}"
    if kind == "invoice":
        return f"invoice {record.get('number')}{of}"
    return f"the payment of {record.get('amount')}{of}"


def _refusal(error: AppError) -> JsonObject:
    return {"error": error.code, "status": error.status_code, "message": error.message}


@dataclass(frozen=True)
class Chat:
    """What a turn needs besides the request's own session, each swapped for a fake in tests."""

    sessions: Sessions
    model: LanguageModel | None
    spend: SpendStore
    turns: TurnState
    locks: Locks
    registry: ToolRegistry
    caller: RouteCaller
    gateway: PaymentGateway


@dataclass(frozen=True)
class _Setting:
    plan: Plan | None
    timezone: str
    context: JsonObject


@dataclass
class _Tally:
    rounds: int = 0


class _Gone(Exception):
    pass


class _Asked(BaseModel):
    asked: bool


class _Product(BaseModel):
    name: str
    quantity: int = Field(ge=1, le=99)


class _WrapUp(BaseModel):
    """The model's reading of a wrap-up; code turns it into steps and checks each part."""

    note: str
    products: list[_Product]
    rebook_days: int = Field(ge=0, le=365)
    tell_client: bool
    summary: str = Field(min_length=1)

    @field_validator("note", "summary", mode="before")
    @classmethod
    def _stripped(cls, value: object) -> object:
        return value.strip() if isinstance(value, str) else value


@dataclass(frozen=True)
class _Visit:
    booking: Booking
    service: Item
    client: Client
    subject: str | None


class AssistantService:
    """The chat: a person's conversations and the loop that answers them, one turn at a time."""

    def __init__(self, db: AsyncSession, principal: Principal, chat: Chat) -> None:
        self.db = db
        self.principal = principal
        self.biz = principal.business_id
        self.chat = chat

    async def create(self) -> ConversationSummary:
        await assert_assistant_on(self.db, self.biz)
        conversation = Conversation(
            id=new_id("conversation"),
            business_id=self.biz,
            user_id=self.principal.user_id,
            turns=[],
        )
        async with transaction(self.db):
            self.db.add(conversation)
            await self.db.flush()
            await self.db.refresh(conversation)
        return ConversationSummary(
            id=conversation.id,
            title=None,
            status=None,
            created_at=conversation.created_at,
            updated_at=conversation.updated_at,
        )

    async def conversations(self) -> list[ConversationSummary]:
        """The person's conversations from the last 30 days, the most recent first."""
        await assert_assistant_on(self.db, self.biz)
        rows = await self.db.execute(
            scoped(Conversation, self.biz)
            .with_only_columns(
                Conversation.id,
                Conversation.turns[0],
                Conversation.turns[-1],
                Conversation.created_at,
                Conversation.updated_at,
            )
            .where(
                Conversation.user_id == self.principal.user_id,
                Conversation.updated_at > clock.now() - CONVERSATION_RETENTION,
            )
            .order_by(Conversation.updated_at.desc(), Conversation.id.desc())
            .limit(LISTED_CONVERSATIONS)
        )
        listed: list[ConversationSummary] = []
        for conversation_id, first, last, created_at, updated_at in rows.tuples():
            ending = [_schema(last)] if last is not None else []
            listed.append(
                ConversationSummary(
                    id=conversation_id,
                    title=_title([_schema(first)] if first is not None else []),
                    status=await self._status(conversation_id, ending),
                    created_at=created_at,
                    updated_at=updated_at,
                )
            )
        return listed

    async def get(self, conversation_id: str) -> ConversationOut:
        await assert_assistant_on(self.db, self.biz)
        conversation = await self._own(conversation_id)
        entries = _entries(conversation.turns)
        found = await self.db.scalars(
            scoped(Proposal, self.biz).where(Proposal.conversation_id == conversation_id)
        )
        proposals = {proposal.id: proposal for proposal in found}
        reviews = ProposalService(self.db, self.principal, self.chat.locks)
        items: list[ChatItem] = []
        waiting: Proposal | None = None
        for entry in entries:
            kind = entry.get("kind")
            if waiting is not None and kind != "results":
                items.append(ProposalItem(proposal=await reviews.out(waiting)))
                waiting = None
            if kind == "question":
                items.append(QuestionItem(text=_text(entry), record=_link(entry.get("record"))))
            elif kind == "model":
                said = "".join(_text(part) for part in _parts(entry) if "text" in part)
                if said.strip():
                    items.append(AnswerItem(text=said))
                waiting = proposals.get(str(entry.get("proposal")))
            elif kind == "results":
                items.extend(_tool_item(part) for part in _parts(entry))
        if waiting is not None:
            items.append(ProposalItem(proposal=await reviews.out(waiting)))
        return ConversationOut(
            id=conversation.id,
            title=_title(entries),
            status=await self._status(conversation.id, entries),
            created_at=conversation.created_at,
            updated_at=conversation.updated_at,
            items=items,
        )

    async def delete(self, conversation_id: str) -> None:
        """Deletes the conversation and its cards; a turn still running finds it gone and ends."""
        await assert_assistant_on(self.db, self.biz)
        await self._own(conversation_id)
        async with transaction(self.db):
            await self.db.execute(
                scoped_delete(Conversation, self.biz).where(
                    Conversation.id == conversation_id,
                    Conversation.user_id == self.principal.user_id,
                )
            )

    async def stop(self, conversation_id: str) -> None:
        """Asks the running turn to stop at its next check; a proposal it started still finishes."""
        await assert_assistant_on(self.db, self.biz)
        await self._own(conversation_id)
        await self.db.commit()
        await self.chat.turns.stop(conversation_id)

    async def spend(self) -> SpendOut:
        assert_role(
            self.principal, "owner", "admin", message="only an owner or admin can see the spend"
        )
        business = await self.db.get(Business, self.biz)
        if business is None or not assistant_offered(self.biz):
            raise Forbidden("the assistant isn't offered to this business", code="assistant_off")
        month = spend_month(clock.now(), business.timezone)
        spent = await self.chat.spend.spent(self.biz, month)
        return SpendOut(
            month=month,
            spent_cents=-(-spent // MICROS_PER_CENT),
            limit_cents=spend_limit_cents(business.plan),
        )

    async def start_turn(self, conversation_id: str, data: TurnIn) -> AsyncGenerator[TurnEvent]:
        """Checks the turn can run, then runs it apart from the request, streaming its events."""
        business = await assert_assistant_on(self.db, self.biz)
        if self.chat.model is None:
            raise ModelUnavailable("no language model is configured")
        conversation = await self._own(conversation_id)
        entries = _entries(conversation.turns)
        if data.text is not None:
            opening: JsonObject = {
                "kind": "question",
                "text": data.text,
                "at": clock.now().isoformat(),
            }
            if data.record is not None:
                tools = AssistantTools(
                    self.db, self.principal, self.chat.registry, self.chat.caller, self.chat.gateway
                )
                opening["record"] = {"type": data.record.type, "id": data.record.id}
                opening["linked"] = await tools.record(data.record.type, data.record.id)
        else:
            opening = await self._resumed(conversation_id, entries, data.proposal_id or "")
        caught_up = await self._decided(conversation_id, entries, data.proposal_id)
        setting = await self._setting(business)
        # the turn runs on short sessions of its own, so the request's holds nothing meanwhile
        await self.db.commit()
        token = await self.chat.turns.begin(conversation_id, TURN_LOCK_SECONDS)
        if token is None:
            raise Conflict("a turn is already running in this conversation", code="turn_busy")
        queue: asyncio.Queue[TurnEvent | None] = asyncio.Queue()
        task = asyncio.create_task(
            self._turn(conversation_id, [*caught_up, opening], setting, queue, token)
        )
        _RUNNING.add(task)
        task.add_done_callback(_RUNNING.discard)
        return _drained(queue)

    async def wrap_up(self, data: WrapUpIn, idempotency_key: str) -> ConversationOut:
        """What a member said after a checked-in visit, as one card in a new conversation."""
        business = await assert_assistant_on(self.db, self.biz)
        if self.chat.model is None:
            raise ModelUnavailable("no language model is configured")
        wrapped = await self._wrapped_before(data, idempotency_key)
        if wrapped is not None:
            return wrapped
        visit = await self._checked_in(data.booking_id)
        await self._assert_unstarted(visit.booking.id)
        locale = locale_for(business=business)
        deadline = time.monotonic() + TURN_SECONDS
        draft = await self._read_wrap_up(business, data.transcript, deadline)
        products = await self._products(draft.products)
        tz = zone(business.timezone)
        next_visit = (
            await self._next_visit(visit, draft.rebook_days, tz) if draft.rebook_days else None
        )
        booking = visit.booking
        facts = [
            f"business: {business.name}",
            f"client: {visit.client.name}",
            f"visit: {visit.service.name} on "
            f"{format_day_and_time(locale, booking.starts_at, business.timezone)}",
        ]
        if visit.subject is not None:
            facts.append(f"visit for: {visit.subject}")
        facts += [
            f"added to the visit: {item.name}" + (f", {quantity} of them" if quantity > 1 else "")
            for item, quantity in products
        ]
        if next_visit is not None:
            facts.append(
                f"next visit: {visit.service.name} on "
                f"{format_day_and_time(locale, next_visit, business.timezone)}"
            )
        # a client who can't be texted hears of the rebooking from its own confirmation instead
        message = (
            await self._wrap_up_message(business, facts, data.transcript, deadline)
            if draft.tell_client and await self._textable(business, visit.client)
            else None
        )
        steps: list[ProposalStep] = []
        if draft.note:
            note = NoteCreate(
                parent_type="booking", parent_id=booking.id, body=draft.note[:NOTE_CHARS]
            )
            steps.append(ProposalStep(route="POST /v1/notes", body=_body(note)))
        steps += [
            ProposalStep(
                route=f"POST /v1/bookings/{booking.id}/addons",
                body=_body(AddonAdd(item_id=item.id, quantity=quantity)),
            )
            for item, quantity in products
        ]
        if next_visit is not None and booking.staff_id is not None:
            rebooked = BookingCreate(
                client_id=booking.client_id,
                item_id=visit.service.id,
                staff_id=booking.staff_id,
                starts_at=next_visit,
                subject_id=booking.subject_id,
                # the wrap-up's own text tells the client, so they don't get two
                notify=message is None,
            )
            steps.append(ProposalStep(route="POST /v1/bookings", body=_body(rebooked)))
        if message is not None:
            sent = MessageSend(client_id=booking.client_id, body=message)
            steps.append(ProposalStep(route="POST /v1/messages", body=_body(sent)))
        if not steps:
            raise Unprocessable("the wrap-up asked for nothing to do", code="wrap_up_empty")
        return await self._wrapped(
            visit, data, idempotency_key, draft.summary, steps, locale, business
        )

    async def _textable(self, business: Business, client: Client) -> bool:
        return (
            business.sms_number is not None
            and client_number(client) is not None
            and not await texts_stopped(self.db, self.biz, client.id)
        )

    async def _wrapped_before(self, data: WrapUpIn, key: str) -> ConversationOut | None:
        """The conversation a retry of the same wrap-up made the first time."""
        prior = await replay(self.db, self.biz, WRAP_UP_SCOPE, key, data)
        await self.db.commit()
        if prior is None:
            return None
        return await self.get(str(prior["conversation_id"]))

    async def _assert_unstarted(self, booking_id: str) -> None:
        """Refuses while an open card for the visit has a step that ran, so none runs twice."""
        found = await self.db.scalars(
            scoped(Proposal, self.biz).where(
                Proposal.subject_type == "booking",
                Proposal.subject_id == booking_id,
                Proposal.status == "open",
            )
        )
        if any(started(steps_of(proposal)) for proposal in found):
            raise Conflict(
                "an earlier wrap-up of this visit has a step that ran", code="wrap_up_started"
            )

    async def _checked_in(self, booking_id: str) -> _Visit:
        """The visit, once checked in, for owners, admins and the member doing it."""
        booking = await self.db.scalar(
            scoped(Booking, self.biz, soft_delete=True).where(Booking.id == booking_id)
        )
        if booking is None:
            raise NotFound("booking not found")
        assert_can_act_as(self.principal, booking.staff_id)
        if booking.checked_in_at is None or booking.status in _UNVISITED:
            raise Conflict(
                "a visit is wrapped up once it's checked in", code="visit_not_checked_in"
            )
        service = await self.db.scalar(
            scoped(Item, self.biz)
            .join(Slot, Slot.item_id == Item.id)
            .where(Slot.id == booking.slot_id)
        )
        client = await self.db.scalar(
            scoped(Client, self.biz, soft_delete=True).where(Client.id == booking.client_id)
        )
        if service is None or client is None:
            raise NotFound("booking not found")
        subject = (
            await self.db.scalar(
                scoped(Subject, self.biz, soft_delete=True)
                .with_only_columns(Subject.name)
                .where(Subject.id == booking.subject_id)
            )
            if booking.subject_id is not None
            else None
        )
        return _Visit(booking=booking, service=service, client=client, subject=subject)

    async def _read_wrap_up(self, business: Business, transcript: str, deadline: float) -> _WrapUp:
        """The model's reading of the transcript, from at most two tries that fit the schema."""
        for attempt in range(2):
            generated = await self._fast(
                business, wrap_up_prompt(), transcript, deadline, WRAP_UP_SCHEMA
            )
            try:
                return _WrapUp.model_validate_json(generated.text)
            except ValidationError:
                _log.warning(
                    "wrap-up reading was not valid", extra={"business": self.biz, "try": attempt}
                )
        raise ModelUnavailable("the wrap-up could not be read")

    async def _wrap_up_message(
        self, business: Business, facts: Sequence[str], transcript: str, deadline: float
    ) -> str | None:
        """The text to the client, whose figures and dates all come from the facts or the member."""
        content = "\n".join(
            ["facts:", *(f"- {fact}" for fact in facts), "", "what the member said:", transcript]
        )
        known = [*facts, transcript]
        for attempt in range(2):
            draft = (
                await self._fast(business, wrap_up_message_prompt(), content, deadline)
            ).text.strip()
            wrong = unsupported(draft, known)
            if draft and not wrong and len(draft) <= MESSAGE_CHARS:
                return draft
            _log.warning(
                "wrap-up message failed its facts check",
                extra={"business": self.biz, "try": attempt, "unsupported": len(wrong)},
            )
        return None

    async def _fast(
        self,
        business: Business,
        system: str,
        content: str,
        deadline: float,
        output_schema: JsonObject | None = None,
    ) -> Generated:
        model = self.chat.model
        if model is None:
            raise ModelUnavailable("no language model is configured")
        await assert_spend_left(self.chat.spend, self.biz, business.plan, business.timezone)
        # no transaction stays open while the model writes
        await self.db.commit()
        request = Generation(
            tier="fast",
            system=system,
            turns=(Turn(role="user", parts=(Text(content),)),),
            output_schema=output_schema,
            max_tokens=WRAP_UP_TOKENS,
            deadline=deadline,
        )
        return await generate_counted(
            model,
            request,
            store=self.chat.spend,
            business_id=self.biz,
            timezone=business.timezone,
            ends=deadline,
        )

    async def _products(self, asked: Sequence[_Product]) -> list[tuple[Item, int]]:
        """Each product named, matched to the catalog; a name that matches none is refused."""
        named = [product for product in asked if product.name.strip()]
        if not named:
            return []
        catalog = await self.db.scalars(
            scoped(Item, self.biz)
            .where(Item.kind == "product", Item.active.is_(True))
            .order_by(Item.name, Item.id)
        )
        items = catalog.all()
        found: list[tuple[Item, int]] = []
        for product in named:
            item = match_product(product.name, items)
            if item is None:
                raise Unprocessable(
                    f"no catalog product matches {product.name[:100]!r}",
                    code="wrap_up_unknown_item",
                )
            found.append((item, product.quantity))
        return found

    async def _next_visit(self, visit: _Visit, days: int, tz: ZoneInfo) -> datetime:
        """The open time nearest the visit's time of day, on the day asked for or soon after."""
        booking = visit.booking
        if booking.staff_id is None or visit.service.kind != "service":
            raise Conflict("this visit can't be booked again", code="wrap_up_no_open_time")
        local = booking.starts_at.astimezone(tz)
        wanted = local.date() + timedelta(days=days)
        bookings = BookingService(self.db, self.principal, self.chat.gateway)
        now = clock.now()
        for offset in range(REBOOK_SEARCH_DAYS + 1):
            day = wanted + timedelta(days=offset)
            opens = await bookings.open_times(visit.service.id, day, booking.staff_id)
            starts = [start for _, _, start in opens if start > now]
            if starts:
                target = datetime.combine(day, local.timetz().replace(tzinfo=None), tzinfo=tz)
                return min(starts, key=lambda start: (abs(start - target), start))
        raise Conflict("no open time near the day asked for", code="wrap_up_no_open_time")

    async def _wrapped(
        self,
        visit: _Visit,
        data: WrapUpIn,
        key: str,
        summary: str,
        steps: Sequence[ProposalStep],
        locale: str,
        business: Business,
    ) -> ConversationOut:
        """A new conversation holding the transcript and its card, as if asked in the chat."""
        booking = visit.booking
        conversation_id = new_id("conversation")
        proposal_id = new_id("proposal")
        linked: JsonObject = {
            "type": "booking",
            "id": booking.id,
            "client": visit.client.name,
            "starts": format_day_and_time(locale, booking.starts_at, business.timezone),
        }
        turns: list[Json] = [
            {
                "kind": "question",
                "text": data.transcript,
                "at": clock.now().isoformat(),
                "record": {"type": "booking", "id": booking.id},
                "linked": linked,
            },
            {
                "kind": "model",
                "parts": [{"text": summary[:WRAP_UP_SUMMARY_CHARS], "provider": None}],
                "proposal": proposal_id,
                "pending": [],
            },
            {"kind": "done", "status": "awaiting_approval"},
        ]
        try:
            async with transaction(self.db):
                # the earlier card may have been approved while this one was drafting
                await self._assert_unstarted(booking.id)
                self.db.add(
                    Conversation(
                        id=conversation_id,
                        business_id=self.biz,
                        user_id=self.principal.user_id,
                        turns=turns,
                    )
                )
                await self.db.flush()
                self.db.add(
                    Proposal(
                        id=proposal_id,
                        business_id=self.biz,
                        subject_type="booking",
                        subject_id=booking.id,
                        conversation_id=conversation_id,
                        status="open",
                        steps=[step.model_dump() for step in steps],
                    )
                )
                remember(
                    self.db,
                    self.biz,
                    WRAP_UP_SCOPE,
                    key,
                    data,
                    {"conversation_id": conversation_id},
                )
                await self.db.flush()
        except IntegrityError as exc:
            # a retry sent while this one was still drafting saved its card first
            prior = await self._wrapped_before(data, key) if lost_key_race(exc) else None
            if prior is None:
                raise
            return prior
        return await self.get(conversation_id)

    async def _own(self, conversation_id: str) -> Conversation:
        conversation = await self.db.scalar(
            scoped(Conversation, self.biz).where(
                Conversation.id == conversation_id,
                Conversation.user_id == self.principal.user_id,
            )
        )
        if conversation is None:
            raise NotFound("conversation not found", code="conversation_not_found")
        return conversation

    async def _status(
        self, conversation_id: str, entries: Sequence[JsonObject]
    ) -> ConversationStatus | None:
        """How the last turn ended; one with no ending and no running loop died with its process."""
        if not entries:
            return None
        last = entries[-1]
        if last.get("kind") == "done":
            try:
                return _TURN_STATUS.validate_python(last.get("status"))
            except ValidationError:
                return "failed"
        return "running" if await self.chat.turns.running(conversation_id) else "failed"

    async def _resumed(
        self, conversation_id: str, entries: Sequence[JsonObject], proposal_id: str
    ) -> JsonObject:
        """The card's outcome, for the model to continue from once the person has decided."""
        proposal = await self.db.scalar(
            scoped(Proposal, self.biz).where(
                Proposal.id == proposal_id, Proposal.conversation_id == conversation_id
            )
        )
        if proposal is None:
            raise NotFound("proposal not found", code="proposal_not_found")
        content = _outcome(proposal)
        if content is None:
            raise Conflict("the card is still waiting for a decision", code="proposal_open")
        if _sent(entries, proposal_id, content):
            raise Conflict("this card's outcome was already sent", code="proposal_resumed")
        return {"kind": "resume", "proposal_id": proposal_id, "content": content}

    async def _decided(
        self, conversation_id: str, entries: Sequence[JsonObject], skip: str | None
    ) -> list[JsonObject]:
        """Outcomes of cards the model hasn't heard, since the app's resume can be lost."""
        carded = [
            proposal_id
            for entry in entries
            if entry.get("kind") == "model"
            and (proposal_id := _str(entry.get("proposal"))) is not None
            and proposal_id != skip
        ]
        if not carded:
            return []
        found = await self.db.scalars(
            scoped(Proposal, self.biz).where(
                Proposal.id.in_(carded), Proposal.conversation_id == conversation_id
            )
        )
        proposals = {proposal.id: proposal for proposal in found}
        caught_up: list[JsonObject] = []
        for proposal_id in dict.fromkeys(carded):
            proposal = proposals.get(proposal_id)
            if proposal is not None:
                content = _outcome(proposal)
            # an expired card is deleted, and a decided one is pruned after the model heard it
            elif any(
                e.get("kind") == "resume" and e.get("proposal_id") == proposal_id for e in entries
            ):
                content = None
            else:
                content = _GONE
            if content is not None and not _sent(entries, proposal_id, content):
                caught_up.append({"kind": "resume", "proposal_id": proposal_id, "content": content})
        return caught_up

    async def _setting(self, business: Business) -> _Setting:
        user = await self.db.get(User, self.principal.user_id)
        locale = locale_for(business=business)
        now = clock.now()
        today = clock.today(zone(business.timezone))
        context: JsonObject = {
            "business": {"name": business.name, "time_zone": business.timezone},
            "person": {
                "name": user.name if user is not None else None,
                "role": self.principal.role,
            },
            "today": {
                "date": today.isoformat(),
                "weekday": today.strftime("%A"),
                "now": format_day_and_time(locale, now, business.timezone),
            },
        }
        return _Setting(plan=business.plan, timezone=business.timezone, context=context)

    async def _turn(
        self,
        conversation_id: str,
        openings: Sequence[JsonObject],
        setting: _Setting,
        queue: "asyncio.Queue[TurnEvent | None]",
        token: str,
    ) -> None:
        status: TurnStatus = "failed"
        tally, started = _Tally(), time.monotonic()
        try:
            status = await self._loop(
                conversation_id, openings, setting, queue.put_nowait, token, tally
            )
        except SpendLimitReached:
            status = "spend_limit"
        except ModelUnavailable as error:
            _log.warning("assistant turn failed", extra={"business": self.biz, "code": error.code})
        except _Gone:
            _log.info("assistant conversation deleted during its turn")
        except Exception:
            _log.exception("assistant turn failed", extra={"business": self.biz})
        finally:
            try:
                await self._append(conversation_id, [{"kind": "done", "status": status}])
            except _Gone:
                pass
            except Exception:
                _log.exception("assistant turn could not record its end")
            await self.chat.turns.end(conversation_id, token)
            _log.info(
                "assistant turn",
                extra={
                    "business": self.biz,
                    "status": status,
                    "rounds": tally.rounds,
                    "duration_ms": round((time.monotonic() - started) * 1000, 1),
                },
            )
            queue.put_nowait(DoneEvent(conversation_id=conversation_id, status=status))
            queue.put_nowait(None)

    async def _loop(
        self,
        conversation_id: str,
        openings: Sequence[JsonObject],
        setting: _Setting,
        emit: Callable[[TurnEvent], None],
        token: str,
        tally: _Tally,
    ) -> TurnStatus:
        chat = self.chat
        deadline = time.monotonic() + TURN_SECONDS
        await self._append(conversation_id, openings)
        entries, memories = await self._history(conversation_id)
        await self._summarise(conversation_id, entries, setting, deadline)
        loaded: list[str] = []
        used = 0
        for _ in range(MAX_ROUNDS):
            # the lock then lapses only when the process running the turn dies
            await chat.turns.renew(conversation_id, token, TURN_LOCK_SECONDS)
            if await chat.turns.stopping(conversation_id):
                return "stopped"
            if time.monotonic() >= deadline or used >= TURN_TOKENS:
                return "round_limit"
            await assert_spend_left(chat.spend, self.biz, setting.plan, setting.timezone)
            tally.rounds += 1
            request = Generation(
                tier="chat",
                system=system_text(setting.context, memories, entries),
                turns=tuple(context_turns(entries)),
                tools=self._specs(loaded),
                max_tokens=CHAT_TOKENS,
                deadline=deadline,
            )
            generated = await self._generate(
                conversation_id, request, emit, deadline, setting.timezone
            )
            if isinstance(generated, str):
                return generated
            used += generated.usage.input + generated.usage.output + generated.usage.thinking
            calls = generated.calls
            answer: JsonObject = {
                "kind": "model",
                "parts": [_part_json(p) for p in generated.parts],
            }
            if not calls:
                # a blocked answer has no parts, and a model turn without any fails every later call
                if _spoken(answer):
                    await self._append(conversation_id, [answer])
                    entries.append(answer)
                return _ended(generated.stop)
            reads = [call for call in calls if not self._writes(call.name)]
            writes = [call for call in calls if self._writes(call.name)]
            for call in reads:
                emit(ToolStartedEvent(call_id=call.id, name=call.name))
            outcomes = await asyncio.gather(
                *(self._read(conversation_id, c, deadline) for c in reads)
            )
            stopped = any(outcome is None for outcome in outcomes)
            results: list[Json] = []
            for call, outcome in zip(reads, outcomes, strict=True):
                finished = outcome or ToolOutcome(content={"status": "stopped"}, refused=True)
                results.append(_result_json(call, finished))
                loaded.extend(finished.loaded)
                emit(_finished(call, finished))
            proposal_id: str | None = None
            offered: list[str] = []
            if writes:
                proposed, offered = await self._propose(
                    conversation_id, writes, entries, setting, deadline
                )
                proposal_id = proposed.proposal_id
                if proposal_id is None:
                    for call in writes:
                        results.append(_result_json(call, proposed))
                        emit(_finished(call, proposed))
                else:
                    answer["proposal"] = proposal_id
                    answer["pending"] = [call.id for call in writes]
            saved: list[JsonObject] = [answer]
            if results:
                saved.append({"kind": "results", "parts": results, "offered": [*offered]})
            await self._append(conversation_id, saved)
            entries.extend(saved)
            if proposal_id is not None:
                emit(ProposalEvent(proposal=await self._proposal(proposal_id)))
                return "stopped" if stopped else "awaiting_approval"
            if stopped:
                return "stopped"
        return "round_limit"

    async def _generate(
        self,
        conversation_id: str,
        request: Generation,
        emit: Callable[[TurnEvent], None],
        deadline: float,
        timezone: str,
    ) -> Generated | TurnStatus:
        """One model call, streamed as it comes; a stop or the turn's deadline cancels it."""
        model = self.chat.model
        if model is None:
            raise ModelUnavailable("no language model is configured")
        parts: list[Part] = []
        endings: list[Chunk] = []

        async def consume() -> None:
            async for chunk in model.stream(request):
                for part in chunk.parts:
                    if isinstance(part, Text) and part.text:
                        emit(TextEvent(text=part.text))
                parts.extend(chunk.parts)
                if chunk.stop is not None:
                    endings.append(chunk)

        task = asyncio.create_task(consume())
        cut: TurnStatus | None = None
        try:
            while not task.done():
                left = deadline - time.monotonic()
                if left <= 0:
                    cut = "round_limit"
                    break
                await asyncio.wait({task}, timeout=min(_STOP_POLL_SECONDS, left))
                if not task.done() and await self.chat.turns.stopping(conversation_id):
                    cut = "stopped"
                    break
        finally:
            if not task.done():
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
        # a call cut off reports no usage, though Vertex bills what it read and wrote
        if cut is not None:
            await record_spend(self.chat.spend, self.biz, estimated_usage(request, parts), timezone)
            return cut
        try:
            task.result()
        except ModelUnavailable:
            if parts:
                usage = estimated_usage(request, parts)
                await record_spend(self.chat.spend, self.biz, usage, timezone)
            raise
        ending = endings[-1] if endings else None
        usage = ending.usage if ending is not None else None
        if usage is not None:
            await record_spend(self.chat.spend, self.biz, usage, timezone)
        return Generated(
            parts=tuple(parts),
            stop=ending.stop if ending is not None and ending.stop is not None else "other",
            usage=usage or Usage(model=""),
        )

    def _writes(self, name: str) -> bool:
        tool = self.chat.registry.tools.get(name)
        return tool is not None and tool.label in WRITES

    def _specs(self, loaded: Sequence[str]) -> tuple[Tool, ...]:
        tools = self.chat.registry.core()
        names = {tool.name for tool in tools}
        for name in loaded:
            tool = self.chat.registry.tools.get(name)
            if tool is not None and name not in names:
                tools.append(tool)
                names.add(name)
        return tuple(tool.spec for tool in tools)

    def _tools(self, db: AsyncSession) -> AssistantTools:
        chat = self.chat
        return AssistantTools(db, self.principal, chat.registry, chat.caller, chat.gateway)

    async def _read(
        self, conversation_id: str, call: ToolCall, deadline: float
    ) -> ToolOutcome | None:
        """A read on a session of its own, so the reads of one answer run side by side."""
        if await self.chat.turns.stopping(conversation_id):
            return None

        async def run() -> ToolOutcome:
            async with self.chat.sessions() as db:
                return await self._tools(db).run(call.name, call.arguments, conversation_id)

        try:
            return await asyncio.wait_for(run(), max(deadline - time.monotonic(), 0))
        except TimeoutError:
            content: JsonObject = {"error": "timed_out", "message": "the read ran past the turn"}
            return ToolOutcome(content=content, refused=True)

    async def _propose(
        self,
        conversation_id: str,
        writes: Sequence[ToolCall],
        entries: Sequence[JsonObject],
        setting: _Setting,
        deadline: float,
    ) -> tuple[ToolOutcome, list[str]]:
        """A card for the calls once the request check passes them, else the changes it refused."""
        calls = [(call.name, call.arguments) for call in writes]
        async with self.chat.sessions() as db:
            changes = await self._tools(db).changes(conversation_id, calls)
        if isinstance(changes, ToolOutcome):
            return changes, []
        refusal = await self._requested(entries, changes, setting, deadline)
        if refusal is not None:
            offered = changes if refusal.content.get("error") == "not_requested" else []
            return refusal, offered
        async with self.chat.sessions() as db:
            return await self._tools(db).propose(conversation_id, calls), []

    async def _requested(
        self,
        entries: Sequence[JsonObject],
        changes: Sequence[str],
        setting: _Setting,
        deadline: float,
    ) -> ToolOutcome | None:
        """None when the person's own words ask for the changes; a refusal for the model if not."""
        said = [
            _text(entry)[:REQUEST_MESSAGE_CHARS]
            for entry in entries
            if entry.get("kind") == "question"
        ][-REQUEST_MESSAGES:]
        offered, question = _offered(entries)
        # the person's words and the app's descriptions; the assistant's question only for a yes
        request: JsonObject = {
            "person_said": [*said],
            "changes": [*changes],
            "offered": [*offered],
            "assistant_asked": question,
        }
        ends = min(deadline, time.monotonic() + REQUEST_CHECK_SECONDS)
        check = Generation(
            tier="fast",
            system=request_check_prompt(),
            turns=(Turn(role="user", parts=(Text(_dumped(request)),)),),
            output_schema=REQUEST_CHECK_SCHEMA,
            max_tokens=REQUEST_CHECK_TOKENS,
            deadline=ends,
        )
        try:
            model = self.chat.model
            if model is None:
                raise ModelUnavailable("no language model is configured")
            await assert_spend_left(self.chat.spend, self.biz, setting.plan, setting.timezone)
            generated = await generate_counted(
                model,
                check,
                store=self.chat.spend,
                business_id=self.biz,
                timezone=setting.timezone,
                ends=ends,
            )
            asked = _Asked.model_validate_json(generated.text).asked
        except (ModelUnavailable, SpendLimitReached, ValidationError) as error:
            _log.warning(
                "request check failed", extra={"business": self.biz, "error": type(error).__name__}
            )
            unchecked: JsonObject = {
                "error": "request_unchecked",
                "message": "the change couldn't be checked against what the person asked; "
                "tell them so and that they can try again",
            }
            return ToolOutcome(content=unchecked, refused=True)
        if asked:
            return None
        refused: JsonObject = {
            "error": "not_requested",
            "message": "the person hasn't asked for this change; ask them first whether they "
            "want it, naming the client or record it's for, and prepare it only once they say so",
        }
        return ToolOutcome(content=refused, refused=True)

    async def _proposal(self, proposal_id: str) -> ProposalOut:
        async with self.chat.sessions() as db:
            proposal = await db.scalar(scoped(Proposal, self.biz).where(Proposal.id == proposal_id))
            if proposal is None:
                raise _Gone()
            return await ProposalService(db, self.principal, self.chat.locks).out(proposal)

    async def _append(self, conversation_id: str, entries: Sequence[JsonObject]) -> None:
        """Adds to the conversation's turns, never rewriting them, on a short session."""
        added: list[Json] = [*entries]
        async with self.chat.sessions() as db, transaction(db):
            saved = await db.execute(
                scoped_update(Conversation, self.biz)
                .where(Conversation.id == conversation_id)
                .values(turns=Conversation.turns.op("||")(literal(added, JSONB)))
                .returning(Conversation.id)
            )
            if saved.first() is None:
                raise _Gone()

    async def _history(self, conversation_id: str) -> tuple[list[JsonObject], JsonObject]:
        """The conversation's turns and the memories the person may read."""
        async with self.chat.sessions() as db:
            turns = await db.scalar(
                scoped(Conversation, self.biz)
                .with_only_columns(Conversation.turns)
                .where(Conversation.id == conversation_id)
            )
            if turns is None:
                raise _Gone()
            notes = await db.execute(
                scoped(Note, self.biz)
                .with_only_columns(Note.id, Note.parent_type, Note.body)
                .where(
                    or_(
                        and_(Note.parent_type == "business", Note.parent_id == self.biz),
                        and_(
                            Note.parent_type == "user",
                            Note.parent_id == self.principal.user_id,
                        ),
                    )
                )
                .order_by(Note.created_at, Note.id)
            )
            business: list[Json] = []
            personal: list[Json] = []
            for note_id, parent_type, body in notes.tuples():
                (business if parent_type == "business" else personal).append(
                    {"id": note_id, "text": body}
                )
        return _entries(turns), {"business": business, "personal": personal}

    async def _summarise(
        self, conversation_id: str, entries: list[JsonObject], setting: _Setting, deadline: float
    ) -> None:
        """Past about 80,000 tokens, turns before the last six questions become one summary."""
        covers, earlier = _summary(entries)
        live = entries[covers:]
        if len(_dumped(live)) <= SUMMARY_CHARS:
            return
        questions = [
            i for i, e in enumerate(entries) if i >= covers and e.get("kind") == "question"
        ]
        if len(questions) <= KEPT_QUESTIONS:
            return
        cut = questions[-KEPT_QUESTIONS]
        older = [e for e in entries[covers:cut] if e.get("kind") in _SPOKEN]
        model = self.chat.model
        if model is None:
            return
        await assert_spend_left(self.chat.spend, self.biz, setting.plan, setting.timezone)
        previous = earlier.get("text") if earlier else None
        transcript: JsonObject = {"summary_so_far": previous, "turns": [*older]}
        request = Generation(
            tier="fast",
            system=summary_prompt(),
            turns=(Turn(role="user", parts=(Text(_dumped(transcript)),)),),
            max_tokens=SUMMARY_TOKENS,
            deadline=deadline,
        )
        try:
            generated = await generate_counted(
                model,
                request,
                store=self.chat.spend,
                business_id=self.biz,
                timezone=setting.timezone,
                ends=deadline,
            )
        except ModelUnavailable:
            _log.warning("assistant could not summarise a conversation")
            return
        kept = earlier.get("records") if earlier else None
        records = {*_RECORD_ID.findall(_dumped(older)), *(_strings(kept))}
        summary: JsonObject = {
            "kind": "summary",
            "text": generated.text,
            "records": sorted(records),
            "covers": cut,
        }
        await self._append(conversation_id, [summary])
        entries.append(summary)


async def _drained(queue: "asyncio.Queue[TurnEvent | None]") -> AsyncGenerator[TurnEvent]:
    while (event := await queue.get()) is not None:
        yield event


@cache
def chat_prompt() -> str:
    return CHAT_FILE.read_text().strip()


@cache
def request_check_prompt() -> str:
    return REQUEST_CHECK_FILE.read_text().strip()


@cache
def summary_prompt() -> str:
    return SUMMARY_FILE.read_text().strip()


@cache
def wrap_up_prompt() -> str:
    return WRAP_UP_FILE.read_text().strip()


@cache
def wrap_up_message_prompt() -> str:
    return WRAP_UP_MESSAGE_FILE.read_text().strip()


def match_product(spoken: str, items: Sequence[Item]) -> Item | None:
    """The product a spoken name means: the longest name inside it, else the one name holding it."""
    said = _spoken_words(spoken)
    if not said:
        return None
    named = [(item, _spoken_words(_PARENTHESISED.sub(" ", item.name))) for item in items]
    inside = [(len(words), item) for item, words in named if words and _within(words, said)]
    if inside:
        longest = max(length for length, _ in inside)
        best = [item for length, item in inside if length == longest]
        return best[0] if len(best) == 1 else None
    holding = [item for item, words in named if _within(said, words)]
    return holding[0] if len(holding) == 1 else None


def _spoken_words(text: str) -> list[str]:
    """Lowercase words with "&" read as "and" and a plural s dropped, as speech names things."""
    words = _SPOKEN_WORD.findall(text.casefold().replace("&", " and "))
    return [w[:-1] if len(w) > 3 and w.endswith("s") and not w.endswith("ss") else w for w in words]


def _within(part: Sequence[str], whole: Sequence[str]) -> bool:
    size = len(part)
    return any(list(whole[i : i + size]) == list(part) for i in range(len(whole) - size + 1))


def _body(model: BaseModel) -> dict[str, object]:
    return model.model_dump(mode="json", exclude_unset=True)


def system_text(context: JsonObject, memories: JsonObject, entries: Sequence[JsonObject]) -> str:
    """The prompt, then what changes least: the business and person, memories, the summary."""
    _, earlier = _summary(entries)
    described: JsonObject = {**context, "memories": memories}
    if earlier is not None:
        described["earlier"] = {
            "summary": earlier.get("text"),
            "records": earlier.get("records", []),
        }
    return f"{chat_prompt()}\n\n{json.dumps(described, ensure_ascii=False, indent=1)}"


def context_turns(entries: Sequence[JsonObject]) -> list[Turn]:
    """The turns the model reads: those after the summary, older tool results cut past 40,000."""
    covers, _ = _summary(entries)
    live = [entry for entry in entries[covers:] if entry.get("kind") in _SPOKEN]
    if len(_dumped(live)) <= SHORTEN_CHARS:
        return _rendered(live, 0)
    asked = [i for i, entry in enumerate(live) if entry.get("kind") == "question"]
    return _rendered(live, asked[-1] if asked else 0)


def _rendered(live: Sequence[JsonObject], shorten_before: int) -> list[Turn]:
    turns: list[Turn] = []
    pending: list[tuple[str, str]] = []
    pending_for: str | None = None
    for index, entry in enumerate(live):
        kind = entry.get("kind")
        if kind == "question":
            if pending:
                waiting: JsonObject = {"status": "awaiting_approval", "proposal_id": pending_for}
                turns.append(_results_turn(pending, waiting))
                pending = []
            parts: list[Part] = [Text(_text(entry))]
            linked = entry.get("linked")
            if isinstance(linked, dict):
                parts.append(Text(json.dumps({"opened_from": linked}, ensure_ascii=False)))
            turns.append(Turn(role="user", parts=tuple(parts)))
        elif kind == "model":
            spoken = _spoken(entry)
            if spoken:
                turns.append(Turn(role="model", parts=tuple(_part(p) for p in spoken)))
            waiting_ids = set(_strings(entry.get("pending")))
            pending = [
                (call.id, call.name)
                for p in spoken
                if isinstance(call := _part(p), ToolCall) and call.id in waiting_ids
            ]
            pending_for = _str(entry.get("proposal"))
        elif kind == "results":
            turns.append(
                Turn(
                    role="user",
                    parts=tuple(
                        ToolResult(
                            call_id=_str(p.get("call_id")) or "",
                            name=_str(p.get("name")) or "",
                            content=_shortened(_schema(p.get("content")))
                            if index < shorten_before
                            else _schema(p.get("content")),
                        )
                        for p in _parts(entry)
                    ),
                )
            )
        elif kind == "resume":
            content = _schema(entry.get("content"))
            if pending and entry.get("proposal_id") == pending_for:
                turns.append(_results_turn(pending, content))
                pending = []
            else:
                said = {"proposal_id": entry.get("proposal_id"), **content}
                turns.append(Turn(role="user", parts=(Text(json.dumps(said)),)))
    return _merged(turns)


def _offered(entries: Sequence[JsonObject]) -> tuple[list[str], str | None]:
    """Changes refused in the turn the latest message answers whose names its question shows."""
    asked = [index for index, entry in enumerate(entries) if entry.get("kind") == "question"]
    if not asked or any("proposal" in entry for entry in entries[asked[-1] :]):
        return [], None
    since = asked[-2] + 1 if len(asked) > 1 else 0
    answered = entries[since : asked[-1]]
    refused = [
        change
        for entry in answered
        if entry.get("kind") == "results"
        for change in _strings(entry.get("offered"))
    ]
    spoken = [entry for entry in answered if entry.get("kind") in ("model", "results")]
    # the model's answer after the refusal is the question the person's message replies to
    if not refused or not spoken or spoken[-1].get("kind") != "model":
        return [], None
    question = " ".join(_text(part) for part in _parts(spoken[-1])).strip()
    words = set(_SPOKEN_WORD.findall(question.casefold()))
    # a yes agrees to what the person was asked, so whose each change is must be in the question
    kept = [
        change for change in refused if all(_first_word(name) in words for name in _whose(change))
    ]
    return (kept, question[:REQUEST_MESSAGE_CHARS]) if kept else ([], None)


def _whose(change: str) -> list[str]:
    """The clients a change is for, or every name it quotes when it has none."""
    described = change.partition(". ")[2]
    quoted = _CLIENT_NAME.findall(described) or _STORED_NAME.findall(described)
    return [str(json.loads(found)) for found in quoted]


def _first_word(name: str) -> str:
    return next(iter(_SPOKEN_WORD.findall(name.casefold())), "")


def _results_turn(calls: Sequence[tuple[str, str]], content: JsonObject) -> Turn:
    return Turn(
        role="user",
        parts=tuple(ToolResult(call_id=i, name=name, content=content) for i, name in calls),
    )


def _merged(turns: Sequence[Turn]) -> list[Turn]:
    """Neighbouring turns of one role as one, since Gemini wants the roles to alternate."""
    merged: list[Turn] = []
    for turn in turns:
        if merged and merged[-1].role == turn.role:
            merged[-1] = Turn(role=turn.role, parts=(*merged[-1].parts, *turn.parts))
        else:
            merged.append(turn)
    return merged


def _summary(entries: Sequence[JsonObject]) -> tuple[int, JsonObject | None]:
    for entry in reversed(entries):
        if entry.get("kind") == "summary":
            covers = entry.get("covers")
            return (covers if isinstance(covers, int) else 0), entry
    return 0, None


def _shortened(content: JsonObject) -> JsonObject:
    line = _dumped(content)
    if len(line) <= _SHORT_RESULT_CHARS:
        return content
    return {"shortened": line[:_SHORT_RESULT_CHARS]}


def _part_json(part: Part) -> JsonObject:
    if isinstance(part, Text):
        return {"text": part.text, "provider": part.provider}
    if isinstance(part, ToolCall):
        call: JsonObject = {"id": part.id, "name": part.name, "arguments": part.arguments}
        return {"call": call, "provider": part.provider}
    result: JsonObject = {"call_id": part.call_id, "name": part.name, "content": part.content}
    return {"result": result, "provider": part.provider}


def _part(stored: JsonObject) -> Part:
    provider = _str(stored.get("provider"))
    call = stored.get("call")
    if isinstance(call, dict):
        return ToolCall(
            id=_str(call.get("id")) or "",
            name=_str(call.get("name")) or "",
            arguments=_schema(call.get("arguments")),
            provider=provider,
        )
    return Text(_text(stored), provider)


def _result_json(call: ToolCall, outcome: ToolOutcome) -> JsonObject:
    error = outcome.content.get("error") if outcome.refused else None
    return {
        "call_id": call.id,
        "name": call.name,
        "content": outcome.content,
        "refused": outcome.refused,
        "error": error if isinstance(error, str) else None,
        "record": outcome.record,
    }


def _finished(call: ToolCall, outcome: ToolOutcome) -> ToolFinishedEvent:
    item = _tool_item(_result_json(call, outcome))
    return ToolFinishedEvent(
        call_id=item.call_id,
        name=item.name,
        refused=item.refused,
        error=item.error,
        record=item.record,
    )


def _tool_item(stored: JsonObject) -> ToolItem:
    error = stored.get("error")
    return ToolItem(
        call_id=_str(stored.get("call_id")) or "",
        name=_str(stored.get("name")) or "",
        refused=stored.get("refused") is True,
        error=error if isinstance(error, str) else None,
        record=_link(stored.get("record")),
    )


def _link(value: object) -> RecordLink | None:
    if not isinstance(value, dict):
        return None
    try:
        return RecordLink.model_validate(value)
    except ValidationError:
        return None


def _ended(stop: StopReason) -> TurnStatus:
    if stop == "stop":
        return "answered"
    return "round_limit" if stop == "max_tokens" else "failed"


def _outcome(proposal: Proposal) -> JsonObject | None:
    """What came of a card, as the model reads it; None while it waits or a step still runs."""
    steps = [ProposalStep.model_validate(step) for step in proposal.steps]
    results: list[Json] = [{"route": step.route, "result": _json(step.result)} for step in steps]
    if proposal.status == "approved":
        return {"status": "approved", "steps": results}
    if proposal.status == "dismissed" and all(step.result is None for step in steps):
        return {"status": "dismissed", "note": "the person dismissed this change"}
    if proposal.status == "dismissed":
        return {
            "status": "dismissed",
            "steps": results,
            "note": "the person dismissed the rest of this change after some steps ran; a step "
            "whose result has a status under 400 happened, and a running one may have",
        }
    # a step cut off by its time limit may have finished, so it isn't reported as failed
    if any(step.result is not None and step.result.get("running") is True for step in steps):
        return None
    if any(step.result is not None and not _step_succeeded(step.result) for step in steps):
        return {"status": "failed", "steps": results}
    return None


def _sent(entries: Sequence[JsonObject], proposal_id: str, content: JsonObject) -> bool:
    """Whether the model has this outcome; a failed card approved again has a new one to hear."""
    return any(
        e.get("kind") == "resume"
        and e.get("proposal_id") == proposal_id
        and _schema(e.get("content")).get("status") == content["status"]
        for e in entries
    )


def _step_succeeded(result: Mapping[str, object]) -> bool:
    status = result.get("status")
    return isinstance(status, int) and status < 400


def _title(entries: Sequence[JsonObject]) -> str | None:
    first = next((e for e in entries if e.get("kind") == "question"), None)
    return _text(first)[:TITLE_CHARS] if first is not None else None


def _entries(turns: object) -> list[JsonObject]:
    return [_schema(entry) for entry in turns] if isinstance(turns, list) else []


def _parts(entry: JsonObject) -> list[JsonObject]:
    parts = entry.get("parts")
    return [_schema(part) for part in parts] if isinstance(parts, list) else []


def _spoken(entry: JsonObject) -> list[JsonObject]:
    """A model entry's parts that say something: a call, text or a thought signature."""
    return [p for p in _parts(entry) if "call" in p or _text(p) or p.get("provider")]


def _text(entry: JsonObject) -> str:
    return _str(entry.get("text")) or ""


def _str(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _strings(value: object) -> list[str]:
    return [item for item in value if isinstance(item, str)] if isinstance(value, list) else []


def _dumped(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, default=str)
