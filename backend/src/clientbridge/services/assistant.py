"""The assistant's tools: every /v1 route labelled, the reads, finding tools and linking records."""

import json
import re
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from functools import cache
from pathlib import Path
from typing import Literal
from urllib.parse import quote, urlencode

from fastapi import APIRouter
from fastapi.routing import APIRoute
from pydantic import BaseModel, TypeAdapter, ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.config import get_settings
from clientbridge.core.db import transaction
from clientbridge.core.deps import Principal, assert_role, is_manager
from clientbridge.core.errors import AppError, NotFound
from clientbridge.core.ids import new_id
from clientbridge.core.locale import currency_for, format_day_and_time, format_money, locale_for
from clientbridge.core.scoping import scoped
from clientbridge.core.zones import zone
from clientbridge.integrations.llm import Json, JsonObject, Tool, assistant_offered
from clientbridge.integrations.stripe import PaymentGateway
from clientbridge.models.assistant import Conversation, Proposal, ProposalSubject
from clientbridge.models.billing import Invoice
from clientbridge.models.business import Business, Staff
from clientbridge.models.clients import Client
from clientbridge.models.messaging import Thread
from clientbridge.models.payments import Payment
from clientbridge.models.scheduling import Booking
from clientbridge.schemas.assistant import (
    BookingsQuery,
    CatalogQuery,
    ClientsQuery,
    InvoicesQuery,
    OpenTimesQuery,
    RecordQuery,
    Remember,
    ThreadsQuery,
    ToolArguments,
    ToolsQuery,
)
from clientbridge.schemas.proposals import ProposalStep
from clientbridge.services.billing import BillingService
from clientbridge.services.bookings import BookingService, local_day
from clientbridge.services.catalog import CatalogService
from clientbridge.services.clients import ClientService
from clientbridge.services.messaging import MessageService
from clientbridge.services.proposals import RouteCaller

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
TOOLS_FILE = Path(__file__).resolve().parents[1] / "prompts" / "tools.md"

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

# own, account, card-entry, pay and outside-content routes, and changes without an Idempotency-Key
EXCLUDED_ROUTES = frozenset(
    {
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


async def offered_businesses(db: AsyncSession, user_id: str) -> list[str]:
    """The person's businesses where the assistant is offered; the apps show it only there."""
    if not get_settings().assistant_provider:
        return []
    memberships = await db.scalars(
        select(Staff.business_id)
        .where(Staff.user_id == user_id, Staff.status == "active")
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
    query_params: tuple[str, ...] = ()
    body: type[BaseModel] | None = None
    if method == "GET":
        query_params = tuple(param.alias for param in route.dependant.query_params)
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
    elif route.body_field is not None:
        model = route.body_field.field_info.annotation
        if not isinstance(model, type) or not issubclass(model, BaseModel):
            raise UnportableSchema(f"{method} {path} takes a body that isn't one model")
        schema = portable(_schema(model.model_json_schema()))
        fields = _schema(schema.get("properties"))
        if set(fields) & set(properties):
            raise UnportableSchema(f"{method} {path} has a body field named like a path part")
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
        _known(tool, arguments)
        parts = {param: _path_part(arguments, param) for param in tool.path_params}
        fields = {k: v for k, v in arguments.items() if k not in parts}
        body: dict[str, object] = {}
        if tool.body is not None:
            try:
                checked = tool.body.model_validate(fields)
            except ValidationError as error:
                raise ToolRefused(_invalid(error)) from error
            body = checked.model_dump(mode="json", exclude_unset=True)
        method, _, path = tool.route.partition(" ")
        for param, value in parts.items():
            path = path.replace(f"{{{param}}}", quote(value, safe=""))
        subject = _subject(parts, body)
        if subject is not None:
            await self.record(*subject)
        return ProposalStep(route=f"{method} {path}", body=body), subject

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

    async def business(self) -> Business:
        if self._business is None:
            self._business = await self.db.get(Business, self.biz)
            if self._business is None:
                raise NotFound("business not found")
        return self._business

    def _remember(self, memory: Remember) -> ProposalStep:
        """Staff keep personal memories only, since owners and admins edit the business's."""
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
        return ToolOutcome(content=capped(await reads[tool.name](arguments)))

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
    if value is None or isinstance(value, (str, int, float, bool)):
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


def _refusal(error: AppError) -> JsonObject:
    return {"error": error.code, "status": error.status_code, "message": error.message}
