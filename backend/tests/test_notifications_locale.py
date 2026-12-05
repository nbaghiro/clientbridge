import inspect
import math
import re
from collections.abc import Callable
from datetime import UTC, datetime
from decimal import Decimal
from typing import get_args

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core.config import get_settings
from clientbridge.core.locale import (
    PSEUDO_LOCALE,
    SOURCE_LOCALE,
    currency_for,
    format_day_and_time,
    format_money,
    format_number,
    format_percent,
    format_time,
    locale_for,
    message,
    plural,
    pseudo,
)
from clientbridge.models.business import Business
from clientbridge.models.catalog import Item
from clientbridge.models.clients import Client
from clientbridge.schemas.auth import AuthEmailIn, AuthEmailType
from clientbridge.services import notifications as n
from tests.conftest import FakeEmailSender, FakeSmsSender

BIZ = "bz_birchbark"
NAME = "Birchbark"
LINK = "https://pay.test/i/tok"
ADDRESS = "12 Main St, Victoria, BC"
CONTACT = "hi@birchbark.example"
INPUTS = [
    *(LINK, NAME, "123456", "CODE", "Intake", "Waiver", "Too far", "REF-1", "pay@x.ca"),
    *("CN-1", "GC-1", "GST", "Shampoo", "Sale", "STOP", "Agility", ADDRESS, CONTACT),
]
MOMENT = datetime(2026, 10, 9, 21, 30, tzinfo=UTC)

Rendered = n.Notice | str
Render = Callable[[str], Rendered | tuple[Rendered, ...]]


def _builders() -> dict[str, Render]:
    def when(locale: str) -> str:
        return format_day_and_time(locale, MOMENT, "America/Vancouver")

    def whens(locale: str) -> str:
        return message(locale, "series.separator").join([when(locale), when(locale)])

    def amount(locale: str) -> str:
        return format_money(locale, 123456, "CAD")

    def auth_email(locale: str, template_type: AuthEmailType) -> n.Notice:
        email = AuthEmailIn(
            template_type=template_type, to="a@x.ca", code="123456", expires_in_minutes=15
        )
        if template_type == "verification_code_valid":
            email.link = LINK
        return n.auth_email_message(locale, email)

    return {
        "returning_code": lambda c: n.returning_code(c, "123456", 10),
        "staff_invite": lambda c: n.staff_invite(c, NAME, LINK),
        "waitlist_message": lambda c: (
            n.waitlist_message(c, LINK),
            n.waitlist_message(c, LINK, already=True),
        ),
        "auth_email_message": lambda c: tuple(
            auth_email(c, kind) for kind in get_args(AuthEmailType)
        ),
        "receipt_message": lambda c: n.receipt_message(
            c,
            NAME,
            amount(c),
            n.receipt_detail_lines(c, [("Shampoo", "1", amount(c))], amount(c), [], amount(c)),
            pickup=True,
            order=LINK,
        ),
        "receipt_pickup_line": lambda c: n.receipt_pickup_line(c, NAME),
        "online_order_alert_text": n.online_order_alert_text,
        "online_order_alert_message": lambda c: n.online_order_alert_message(c, amount(c)),
        "sale_receipt_message": lambda c: (
            n.sale_receipt_message(c, NAME, 42, LINK),
            n.sale_receipt_message(c, NAME, None, LINK),
        ),
        "order_ready_message": lambda c: n.order_ready_message(c, NAME, LINK),
        "order_reminder_message": lambda c: n.order_reminder_message(c, NAME),
        "receipt_detail_lines": lambda c: n.receipt_detail_lines(
            c,
            [("Shampoo", format_number(c, 2), amount(c))],
            amount(c),
            [("GST", amount(c))],
            amount(c),
        ),
        "dispute_alert_text": lambda c: n.dispute_alert_text(c, amount(c)),
        "dispute_inquiry_alert_text": lambda c: n.dispute_inquiry_alert_text(c, amount(c)),
        "refund_failed_alert_text": lambda c: n.refund_failed_alert_text(c, amount(c)),
        "refund_disputed_alert_text": lambda c: n.refund_disputed_alert_text(c, amount(c)),
        "dispute_email": lambda c: (
            n.dispute_email(c, amount(c), when(c), LINK),
            n.dispute_email(c, amount(c), None, LINK),
        ),
        "dispute_inquiry_email": lambda c: (
            n.dispute_inquiry_email(c, amount(c), when(c), LINK),
            n.dispute_inquiry_email(c, amount(c), None, LINK),
        ),
        "refund_failed_email": lambda c: n.refund_failed_email(c, amount(c), LINK),
        "refund_disputed_email": lambda c: n.refund_disputed_email(c, amount(c), LINK),
        "invoice_sent_message": lambda c: (
            n.invoice_sent_message(c, 1001, amount(c), NAME, LINK),
            n.invoice_sent_message(c, 1001, amount(c), NAME, ""),
            n.invoice_sent_message(c, 1001, None, NAME, LINK),
        ),
        "invoice_overdue_message": lambda c: (
            n.invoice_overdue_message(c, 1001, amount(c), NAME, LINK),
            n.invoice_overdue_message(c, 1001, amount(c), NAME, ""),
        ),
        "invoice_reminder_message": lambda c: (
            n.invoice_reminder_message(c, 1001, amount(c), NAME, LINK),
            n.invoice_reminder_message(c, 1001, amount(c), NAME, ""),
        ),
        "estimate_sent_message": lambda c: (
            n.estimate_sent_message(c, 7, amount(c), NAME, LINK),
            n.estimate_sent_message(c, 7, amount(c), NAME, ""),
        ),
        "estimate_accepted_message": lambda c: n.estimate_accepted_message(c, 7),
        "estimate_declined_message": lambda c: (
            n.estimate_declined_message(c, 7, "Too far"),
            n.estimate_declined_message(c, 7, None),
        ),
        "payment_failed_message": lambda c: (
            n.payment_failed_message(c, amount(c), NAME, LINK),
            n.payment_failed_message(c, amount(c), NAME),
        ),
        "payment_method_name": lambda c: tuple(
            n.payment_method_name(c, method)
            for method in ("card", "etransfer", "bank_eft", "cash", "cheque", "other")
        ),
        "refund_failed_message": lambda c: n.refund_failed_message(c, amount(c), NAME),
        "refund_message": lambda c: (
            n.refund_message(c, amount(c), NAME, "CN-1"),
            n.refund_message(c, amount(c), NAME, None),
        ),
        "subscription_past_due_message": lambda c: n.subscription_past_due_message(c, NAME),
        "subscription_canceled_message": lambda c: n.subscription_canceled_message(c, NAME),
        "trial_ending_message": lambda c: (
            n.trial_ending_message(c, NAME, when(c), LINK, last_day=False),
            n.trial_ending_message(c, NAME, when(c), LINK, last_day=True),
        ),
        "plan_lapsed_memberships_message": lambda c: (
            n.plan_lapsed_memberships_message(c, NAME, 1, LINK),
            n.plan_lapsed_memberships_message(c, NAME, 3, LINK),
        ),
        "gift_card_issued_message": lambda c: n.gift_card_issued_message(
            c, NAME, amount(c), "GC-1"
        ),
        "booking_reminder_message": lambda c: (
            n.booking_reminder_message(c, NAME, when(c), LINK),
            n.booking_reminder_message(c, NAME, when(c), None),
        ),
        "booking_confirmed_message": lambda c: (
            n.booking_confirmed_message(c, NAME, when(c), LINK),
            n.booking_confirmed_message(c, NAME, when(c), None),
            n.booking_confirmed_message(c, NAME, when(c), LINK, amount(c)),
        ),
        "booking_rescheduled_message": lambda c: (
            n.booking_rescheduled_message(c, NAME, when(c), LINK),
            n.booking_rescheduled_message(c, NAME, when(c)),
        ),
        "booking_canceled_message": lambda c: n.booking_canceled_message(c, NAME, when(c)),
        "booking_reassigned_message": lambda c: (
            n.booking_reassigned_message(c, NAME, [when(c)], NAME),
            n.booking_reassigned_message(c, NAME, [when(c), when(c)], NAME),
        ),
        "booking_departed_message": lambda c: (
            n.booking_departed_message(c, NAME, NAME, format_time(c, MOMENT, "America/Vancouver")),
            n.booking_departed_message(c, NAME, NAME, None),
        ),
        "booking_requested_message": lambda c: (
            n.booking_requested_message(c, NAME, when(c), LINK),
            n.booking_requested_message(c, NAME, when(c)),
        ),
        "booking_declined_message": lambda c: (
            n.booking_declined_message(c, NAME, when(c), amount(c)),
            n.booking_declined_message(c, NAME, when(c), None),
        ),
        "booking_released_message": lambda c: n.booking_released_message(c, NAME, when(c)),
        "seat_opened_message": lambda c: (
            n.seat_opened_message(c, NAME, "Agility", when(c), LINK),
            n.seat_opened_message(c, NAME, "Agility", when(c), None),
        ),
        "waitlist_joined_message": lambda c: (
            n.waitlist_joined_message(c, NAME, "Agility", when(c), LINK),
            n.waitlist_joined_message(c, NAME, "Agility", when(c), None),
        ),
        "waitlist_closed_message": lambda c: n.waitlist_closed_message(c, NAME, "Agility", when(c)),
        "series_booked_message": lambda c: n.series_booked_message(c, NAME, whens(c)),
        "series_moved_message": lambda c: n.series_moved_message(c, NAME, whens(c)),
        "series_canceled_message": lambda c: n.series_canceled_message(c, NAME, whens(c)),
        "form_sent_message": lambda c: n.form_sent_message(c, NAME, "Intake", LINK),
        "contract_sent_message": lambda c: n.contract_sent_message(c, NAME, "Waiver", LINK),
        "review_requested_message": lambda c: n.review_requested_message(c, NAME, LINK),
        "pad_link_message": lambda c: n.pad_link_message(c, NAME, LINK),
        "inbound_message_text": lambda c: n.inbound_message_text(c, "Sale", 2),
        "inbound_message_alert_text": lambda c: n.inbound_message_alert_text(c, NAME, "Sale"),
        "booking_new_alert_text": lambda c: n.booking_new_alert_text(c, NAME, "Sale", when(c)),
        "booking_request_alert_text": lambda c: n.booking_request_alert_text(
            c, NAME, "Sale", when(c)
        ),
        "booking_canceled_alert_text": lambda c: (
            n.booking_canceled_alert_text(c, NAME, "Sale", when(c), 1)
            + n.booking_canceled_alert_text(c, NAME, "Sale", when(c), 3)
        ),
        "booking_moved_alert_text": lambda c: n.booking_moved_alert_text(c, NAME, when(c)),
        "visit_note_body": lambda c: n.visit_note_body(c, "Sale", LINK),
        "broadcast_text": lambda c: n.broadcast_text(c, NAME, "Sale"),
    }


def _texts(rendered: Rendered | tuple[Rendered, ...]) -> list[str]:
    """Every piece of copy a builder produced: subject, text and each part of the email's design."""
    if isinstance(rendered, tuple):
        return [text for part in rendered for text in _texts(part)]
    if isinstance(rendered, str):
        return [rendered]
    view = rendered.view
    action = [view.action.label] if view.action else []
    footer = list(view.footer)
    note = [view.note] if view.note else []
    copy = [view.eyebrow, view.heading, *view.paragraphs, *action, *note, *footer]
    # a staff message or broadcast carries the business's own words, which are data and not copy
    return [text for text in (rendered.subject, rendered.body, *copy) if text not in INPUTS]


def test_every_builder_is_rendered_here() -> None:
    builders = {
        name
        for name, fn in inspect.getmembers(n, inspect.isfunction)
        if fn.__module__ == n.__name__
        and next(iter(inspect.signature(fn).parameters), "") == "locale"
    }
    assert {name for name in builders if not name.startswith("_")} == set(_builders())


def test_every_builder_renders_only_pseudo_text_in_en_xa() -> None:
    for name, render in _builders().items():
        for text in _texts(render(PSEUDO_LOCALE)):
            assert "[" in text and "]" in text, name
            leftover = text
            for value in INPUTS:
                leftover = leftover.replace(value, "")
            assert re.search(r"[A-Za-z]", leftover) is None, (name, text)


def test_english_builders_render_complete_text() -> None:
    for name, render in _builders().items():
        for text in _texts(render(SOURCE_LOCALE)):
            assert "[" not in text and "{" not in text and "~" not in text, (name, text)
            # a time such as "4:59 p.m." ending a sentence must not take a second period
            assert re.search(r"(?<!\.)\.\.(?!\.)", text) is None, (name, text)


def test_sms_opt_out_keeps_the_carrier_keyword() -> None:
    assert n.broadcast_text(SOURCE_LOCALE, NAME, "Sale") == "Birchbark: Sale Reply STOP to opt out."
    pseudo_sms = n.broadcast_text(PSEUDO_LOCALE, NAME, "Sale")
    assert " STOP " in pseudo_sms


def test_pseudo_keeps_placeholders_and_grows_the_text() -> None:
    source = "Hello {name}, you owe {amount}"
    out = pseudo(source)
    assert out.startswith("[") and out.endswith("]")
    assert "{name}" in out and "{amount}" in out
    assert out.count("~") == math.ceil(len("Hello , you owe ") * 0.35)
    assert re.search(r"[A-Za-z]", out.replace("{name}", "").replace("{amount}", "")) is None


def test_plural_follows_the_count() -> None:
    one = plural(SOURCE_LOCALE, "returning_code.body", 1, code="1")
    many = plural(SOURCE_LOCALE, "returning_code.body", 10, code="1")
    assert "expires in 1 minute." in one and "expires in 10 minutes." in many


def test_a_plurals_count_is_formatted_as_a_number() -> None:
    days = plural(SOURCE_LOCALE, "booking_canceled.push", 1200, client="A", service="B", when="C")
    assert days == "Canceled online by A: B, 1,200 days from C"


@pytest.mark.parametrize(
    ("cents", "currency", "expected"),
    [
        (4800, "CAD", "$48.00"),
        (4800, "cad", "$48.00"),
        (123456789, "CAD", "$1,234,567.89"),
        (-1250, "CAD", "-$12.50"),
        (5, "CAD", "$0.05"),
        (4800, "USD", "US$48.00"),
    ],
)
def test_money_uses_the_amount_currency(cents: int, currency: str, expected: str) -> None:
    assert format_money(SOURCE_LOCALE, cents, currency) == expected


@pytest.mark.parametrize(
    ("moment", "zone", "expected"),
    [
        (MOMENT, "America/Vancouver", "Friday, October 9 at 2:30 p.m."),
        (MOMENT, "America/Halifax", "Friday, October 9 at 6:30 p.m."),
        (MOMENT, "Asia/Tokyo", "Saturday, October 10 at 6:30 a.m."),
        (
            datetime(2027, 1, 4, 17, 5, tzinfo=UTC),
            "America/Toronto",
            "Monday, January 4 at 12:05 p.m.",
        ),
    ],
)
def test_dates_render_in_the_business_zone(moment: datetime, zone: str, expected: str) -> None:
    assert format_day_and_time(SOURCE_LOCALE, moment, zone) == expected


def test_times_render_on_the_business_clock() -> None:
    assert format_time(SOURCE_LOCALE, MOMENT, "America/Vancouver") == "2:30 p.m."
    assert format_time(SOURCE_LOCALE, MOMENT, "Asia/Tokyo") == "6:30 a.m."


def test_numbers_and_percentages() -> None:
    assert format_number(SOURCE_LOCALE, Decimal("2.000")) == "2"
    assert format_number(SOURCE_LOCALE, Decimal("1.50")) == "1.5"
    assert format_number(SOURCE_LOCALE, 1234.5) == "1,234.5"
    assert format_percent(SOURCE_LOCALE, Decimal("0.05")) == "5%"
    assert format_percent(PSEUDO_LOCALE, Decimal("0.13")) == "13%"


def test_locale_is_en_ca_unless_the_pseudo_switch_is_on(monkeypatch: pytest.MonkeyPatch) -> None:
    assert locale_for() == SOURCE_LOCALE
    monkeypatch.setattr(get_settings(), "pseudo_locale", True)
    assert locale_for() == PSEUDO_LOCALE


async def test_estimate_currency_comes_from_the_business_country(db: AsyncSession) -> None:
    business = await db.get(Business, BIZ)
    assert business is not None
    assert currency_for(business) == "CAD"


async def test_pseudo_switch_reaches_sent_notifications(
    as_owner: httpx.AsyncClient,
    db: AsyncSession,
    email: FakeEmailSender,
    sms: FakeSmsSender,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(get_settings(), "pseudo_locale", True)
    business = await db.get(Business, BIZ)
    client = (await db.execute(select(Client).where(Client.business_id == BIZ))).scalars().first()
    item_id = (
        await db.execute(
            select(Item.id)
            .where(Item.business_id == BIZ, Item.duration_min.isnot(None), Item.active.is_(True))
            .limit(1)
        )
    ).scalar_one()
    assert business is not None and client is not None
    client.phone = "+16045550288"
    await db.flush()
    res = await as_owner.post(
        "/v1/bookings",
        json={
            "client_id": client.id,
            "item_id": item_id,
            "staff_id": "st_owner",
            "starts_at": "2027-05-01T17:00:00Z",
        },
    )
    assert res.status_code == 201, res.text
    assert email.sent == []
    sent = next(m for m in sms.sent if m.to == "+16045550288")
    assert "[" in sent.body and "]" in sent.body
