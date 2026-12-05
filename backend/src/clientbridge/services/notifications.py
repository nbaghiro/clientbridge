import logging
from collections.abc import Awaitable, Callable, Collection
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from enum import Enum
from itertools import batched
from typing import Literal
from urllib.parse import urlencode

from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from clientbridge.core import clock
from clientbridge.core.config import get_settings
from clientbridge.core.deps import Principal, is_manager
from clientbridge.core.email_layout import Action, EmailView, inline_images, render_html
from clientbridge.core.errors import AppError
from clientbridge.core.ids import new_id
from clientbridge.core.locale import (
    currency_for,
    format_day_and_time,
    format_money,
    format_number,
    format_time,
    locale_for,
    message,
    plural,
)
from clientbridge.core.phones import e164
from clientbridge.core.ratelimit import allow_action, auth_email_limiter, release_action
from clientbridge.core.scoping import scoped
from clientbridge.integrations.expo import PUSH_BATCH, Push, PushSender
from clientbridge.integrations.resend import Email, EmailSender
from clientbridge.integrations.twilio import Sms, SmsSender
from clientbridge.models.billing import Estimate, Invoice, Order
from clientbridge.models.business import Business, Staff, User
from clientbridge.models.catalog import GiftCard, Item, Subscription
from clientbridge.models.clients import Client
from clientbridge.models.documents import Contract, FormResponse, Signature
from clientbridge.models.messaging import Message, Thread
from clientbridge.models.payments import Payment, PayMethod
from clientbridge.models.platform import Device, DevicePlatform, NotificationRead
from clientbridge.models.reviews import ReviewRequest
from clientbridge.models.scheduling import Booking, Slot
from clientbridge.schemas.auth import AuthEmailIn
from clientbridge.schemas.deliveries import SmsDelivery
from clientbridge.schemas.forms import FormDefinition
from clientbridge.schemas.notifications import READ_KEPT
from clientbridge.services import ledger
from clientbridge.services.business import staff_names
from clientbridge.services.consents import number_stopped, texts_stopped
from clientbridge.services.deliveries import DeliveryQueue, QueuedEmail, QueuedPush, QueuedSms
from clientbridge.services.lines import LineParent, fetch_lines, issued_at
from clientbridge.services.tax import issued_tax

_log = logging.getLogger(__name__)
_PREVIEW_CHARS = 120

SeriesNotice = Literal["booked", "moved", "canceled"]


class Outcome(Enum):
    """Whether a notice reached the client; a job retries only a failed one."""

    DELIVERED = "delivered"
    FAILED = "failed"
    SKIPPED = "skipped"


@dataclass(frozen=True)
class Notice:
    """Mail to a business's people or from Clientbridge: its subject, plain text and design."""

    subject: str
    body: str
    view: EmailView


def _view(
    eyebrow: str,
    heading: str,
    *paragraphs: str,
    action: Action | None = None,
    code: str | None = None,
    note: str | None = None,
) -> EmailView:
    return EmailView(
        eyebrow=eyebrow,
        heading=heading,
        paragraphs=paragraphs,
        action=action,
        code=code,
        note=note,
    )


def _action(label: str, link: str | None) -> Action | None:
    return Action(label=label, url=link) if link else None


def _lang(locale: str) -> str:
    return locale.replace("_", "-")


def email_html(view: EmailView, locale: str, *, site: str | None = None) -> str:
    preheader = view.paragraphs[0] if view.paragraphs else view.heading
    return render_html(view, preheader=preheader, lang=_lang(locale), site=site)


def business_email(business: Business, to: str, notice: Notice) -> Email:
    """Mail to a business's own people (alerts, invites): tagged with the tenant, no reply-to."""
    locale = locale_for(business=business)
    footer = (
        message(locale, "email.footer.team", business=business.name),
        message(locale, "email.footer.company"),
    )
    html = email_html(replace(notice.view, footer=footer), locale)
    return Email(
        to=to,
        subject=notice.subject,
        body=notice.body,
        html=html,
        images=inline_images(html),
        tags={"business": business.id},
    )


def account_email(to: str, notice: Notice, *, locale: str) -> Email:
    """Mail from Clientbridge itself to an address, before or outside any business."""
    footer = (
        message(locale, "email.footer.account"),
        message(locale, "email.footer.company"),
    )
    html = email_html(replace(notice.view, footer=footer), locale)
    return Email(
        to=to,
        subject=notice.subject,
        body=notice.body,
        html=html,
        images=inline_images(html),
    )


def returning_code(locale: str, code: str, minutes: int) -> str:
    return plural(locale, "returning_code.body", minutes, code=code)


def staff_invite(locale: str, business_name: str, link: str) -> Notice:
    return Notice(
        message(locale, "staff_invite.subject"),
        message(locale, "staff_invite.body", link=link),
        _view(
            message(locale, "email.kind.team"),
            message(locale, "staff_invite.heading", business=business_name),
            message(locale, "staff_invite.lead", business=business_name),
            action=Action(message(locale, "staff_invite.action"), link),
        ),
    )


def waitlist_message(locale: str, link: str, *, already: bool = False) -> Notice:
    """The email a waitlist sign-up gets from the site's server: welcome, or already on the list."""
    if already:
        subject = message(locale, "waitlist_again.subject")
        heading = message(locale, "waitlist_again.heading")
        body = message(locale, "waitlist_again.body")
    else:
        subject = message(locale, "waitlist.subject")
        heading = message(locale, "waitlist.heading")
        body = message(locale, "waitlist.body")
    more = message(locale, "waitlist.more")
    return Notice(
        subject,
        message(locale, "waitlist.text", body=body, more=more, link=link),
        EmailView(
            eyebrow=message(locale, "email.kind.waitlist"),
            heading=heading,
            paragraphs=(body, more),
            action=Action(message(locale, "waitlist.action"), link),
            footer=(message(locale, "waitlist.footer"), message(locale, "email.footer.company")),
        ),
    )


def _code_notice(
    locale: str, kind: str, subject: str, body: str, heading: str, lead: str, note: str, code: str
) -> Notice:
    return Notice(subject, body, _view(kind, heading, lead, code=code, note=note))


def auth_email_message(locale: str, email: AuthEmailIn) -> Notice:
    code, minutes = email.code or "", email.expires_in_minutes or 0
    account = message(locale, "email.kind.account")
    match email.template_type:
        case "verification_code_valid":
            body = plural(locale, "verification_code.body", minutes, code=code)
            if email.link:
                body += "\n\n" + message(locale, "verification_code.link", link=email.link)
            return Notice(
                message(locale, "verification_code.subject"),
                body,
                _view(
                    account,
                    message(locale, "verification_code.heading"),
                    plural(locale, "verification_code.lead", minutes),
                    code=code,
                    action=_action(message(locale, "verification_code.action"), email.link),
                    note=message(locale, "verification_code.note"),
                ),
            )
        case "verification_code_invalid":
            body = message(locale, "verification_unknown.body")
            return Notice(
                message(locale, "verification_unknown.subject"),
                body,
                _view(account, message(locale, "verification_unknown.heading"), body),
            )
        case "recovery_code_valid":
            return _code_notice(
                locale,
                account,
                message(locale, "recovery_code.subject"),
                plural(locale, "recovery_code.body", minutes, code=code),
                message(locale, "recovery_code.heading"),
                plural(locale, "recovery_code.lead", minutes),
                message(locale, "recovery_code.note"),
                code,
            )
        case "recovery_code_invalid":
            body = message(locale, "recovery_unknown.body")
            return Notice(
                message(locale, "recovery_unknown.subject"),
                body,
                _view(account, message(locale, "recovery_unknown.heading"), body),
            )
        case "login_code_valid":
            return _code_notice(
                locale,
                account,
                message(locale, "login_code.subject"),
                plural(locale, "login_code.body", minutes, code=code),
                message(locale, "login_code.heading"),
                plural(locale, "login_code.lead", minutes),
                message(locale, "login_code.note"),
                code,
            )
        case "registration_code_valid":
            return _code_notice(
                locale,
                account,
                message(locale, "registration_code.subject"),
                plural(locale, "registration_code.body", minutes, code=code),
                message(locale, "registration_code.heading"),
                plural(locale, "registration_code.lead", minutes),
                message(locale, "registration_code.note"),
                code,
            )


_DOTLESS_DOMAINS = frozenset({"gmail.com", "googlemail.com"})


def _mailbox(address: str) -> str:
    """One form for the spellings that reach the same inbox, for counting only, never sending."""
    local, _, domain = address.strip().lower().rpartition("@")
    local = local.split("+", 1)[0]
    if domain in _DOTLESS_DOMAINS:
        local = local.replace(".", "")
    return f"{local}@{domain}"


async def send_auth_email(email_sender: EmailSender, email: AuthEmailIn) -> None:
    """Words and sends an email the auth service handed over; a failure lets it retry."""
    # counted per template, so asking for one kind of email can't block another
    key = f"{email.template_type}:{_mailbox(email.to)}"
    try:
        allowed = await allow_action(key, "auth-email", auth_email_limiter)
    except AppError:
        allowed = True  # a Redis outage must not stop sign-ups and password resets
    if not allowed:
        # answered as sent, since a retry would only wait out the limit and mail a stale code
        _log.warning("auth email dropped: over the hourly limit for %s", email.template_type)
        return
    locale = locale_for()
    try:
        await email_sender.send(
            account_email(email.to, auth_email_message(locale, email), locale=locale)
        )
    except Exception:
        # the auth service retries, and an outage's retries mustn't use up the address's limit
        await release_action(key, "auth-email", auth_email_limiter)
        raise


def invite_link(token: str) -> str:
    """Where an invitee signs up or in, then joins the team."""
    return f"{get_settings().web_base_url}/accept-invite?token={token}"


def plan_link(query: str = "") -> str:
    """The owner's plan page in the web app."""
    return f"{get_settings().web_base_url}/setup/security{query}#plan"


def clients_link() -> str:
    """The client list in the web app, where each client's memberships are managed."""
    return f"{get_settings().web_base_url}/clients"


def pay_link(token: str) -> str:
    """The client's link to pay an invoice: one host for every business."""
    return f"{get_settings().pay_base_url}/i/{token}"


def estimate_link(token: str) -> str:
    """The client's link to read and answer an estimate, on the same host as pay links."""
    return f"{get_settings().pay_base_url}/e/{token}"


def receipt_link(token: str, visit_id: str | None = None) -> str:
    """The client's receipt for a desk sale, or for one visit on it, on the pay links' host."""
    link = f"{get_settings().pay_base_url}/r/{token}"
    return link if visit_id is None else f"{link}?{urlencode({'visit': visit_id})}"


def order_link(token: str) -> str:
    """The client's page for an online order's status, on the shop host it was placed on."""
    return f"{get_settings().shop_base_url}/order/{token}"


def receipt_message(
    locale: str,
    business_name: str,
    amount: str,
    itemised: tuple[str, ...],
    *,
    pickup: bool = False,
    order: str | None = None,
) -> tuple[str, str]:
    """(text, push) for a payment receipt with its itemised details."""
    lead = message(locale, "receipt.body", amount=amount, business=business_name)
    pickup_line = receipt_pickup_line(locale, business_name) if pickup else None
    extra = [line for line in (pickup_line, order) if line]
    lines = [*itemised, *extra]
    text = lead + ("\n\n" + "\n".join(lines) if lines else "")
    return text, message(locale, "receipt.push", amount=amount)


def receipt_pickup_line(locale: str, business_name: str) -> str:
    return message(locale, "pickup.body", business=business_name)


def online_order_alert_message(locale: str, amount: str) -> Notice:
    """The owner's email for a paid online order."""
    subject = message(locale, "online_order.subject", amount=amount)
    body = message(locale, "online_order.body", amount=amount)
    return Notice(
        subject,
        body,
        _view(message(locale, "email.kind.order"), message(locale, "online_order.heading"), body),
    )


def sale_receipt_message(locale: str, business_name: str, number: int | None, link: str) -> str:
    if number is None:
        return message(locale, "sale_receipt.body", business=business_name, link=link)
    return message(
        locale, "sale_receipt.body_numbered", business=business_name, number=number, link=link
    )


def _order_text(body: str, link: str | None) -> str:
    return body + (f"\n{link}" if link else "")


def order_ready_message(locale: str, business_name: str, link: str | None = None) -> str:
    return _order_text(message(locale, "order_ready.body", business=business_name), link)


def order_reminder_message(locale: str, business_name: str, link: str | None = None) -> str:
    return _order_text(message(locale, "order_reminder.body", business=business_name), link)


def receipt_detail_lines(
    locale: str,
    lines: list[tuple[str, str, str]],
    subtotal: str,
    taxes: list[tuple[str, str]],
    total: str,
    tip: str | None = None,
) -> tuple[str, ...]:
    text = [
        message(locale, "receipt.line", item=name, quantity=quantity, amount=amount)
        for name, quantity, amount in lines
    ]
    text.append(message(locale, "receipt.subtotal", amount=subtotal))
    text.extend(message(locale, "receipt.tax", tax=code, amount=amount) for code, amount in taxes)
    if tip is not None:
        text.append(message(locale, "receipt.tip", amount=tip))
    text.append(message(locale, "receipt.total", amount=total))
    return tuple(text)


def inbound_message_alert_text(locale: str, client_name: str, body: str) -> str:
    return message(locale, "inbound_message.push", client=client_name, body=body)


def inbound_message_text(locale: str, body: str, attachments: int) -> str:
    """A client's words, naming any pictures or files the inbox can't show."""
    if attachments == 0:
        return body
    note = plural(locale, "inbound_message.attachments", attachments)
    if not body.strip():
        return note
    return message(locale, "inbound_message.with_attachments", body=body, note=note)


def booking_new_alert_text(locale: str, client_name: str, service: str, when: str) -> str:
    return message(locale, "booking_new.push", client=client_name, service=service, when=when)


def booking_request_alert_text(locale: str, client_name: str, service: str, when: str) -> str:
    return message(locale, "booking_request.push", client=client_name, service=service, when=when)


def booking_moved_alert_text(locale: str, client_name: str, when: str) -> str:
    return message(locale, "booking_moved.push", client=client_name, when=when)


def booking_canceled_alert_text(
    locale: str, client_name: str, service: str, when: str, days: int
) -> str:
    return plural(
        locale, "booking_canceled.push", days, client=client_name, service=service, when=when
    )


def online_order_alert_text(locale: str) -> str:
    """Staff push body for a paid online order, without the prices its packers don't see."""
    return message(locale, "online_order.push")


def dispute_alert_text(locale: str, amount: str) -> str:
    """Staff push body when a charge is disputed: the owner must respond in Stripe."""
    return message(locale, "dispute.push", amount=amount)


def refund_failed_alert_text(locale: str, amount: str) -> str:
    """Staff push body when a refund bounced or was canceled, so the money still has to go back."""
    return message(locale, "refund.failed_push", amount=amount)


def refund_disputed_alert_text(locale: str, amount: str) -> str:
    """Staff push body when Stripe canceled a refund because the client disputed the payment."""
    return message(locale, "refund.disputed_push", amount=amount)


def dispute_inquiry_alert_text(locale: str, amount: str) -> str:
    """Staff push body when a client's bank asks about a charge before any chargeback."""
    return message(locale, "dispute.inquiry_push", amount=amount)


def refunds_link() -> str:
    """Payments > Refunds in the web app, where refunds and disputes are handled."""
    return f"{get_settings().web_base_url}/payments/refunds"


def disputes_link() -> str:
    """The Disputes tab of Payments > Refunds in the web app."""
    return f"{get_settings().web_base_url}/payments/refunds?view=disputes"


def _money_alert(
    locale: str, subject: str, heading: str, lead: str, how: str, action: str, link: str
) -> Notice:
    return Notice(
        subject,
        message(locale, "money_alert.body", lead=lead, how=how, link=link),
        _view(
            message(locale, "email.kind.payment"),
            heading,
            lead,
            how,
            action=Action(action, link),
        ),
    )


def dispute_email(locale: str, amount: str, respond_by: str | None, link: str) -> Notice:
    """Owner mail when a charge is disputed, with the date the evidence is due."""
    return _money_alert(
        locale,
        message(locale, "dispute_email.subject", amount=amount),
        message(locale, "dispute_email.heading"),
        message(locale, "dispute_email.lead", amount=amount),
        message(locale, "dispute_email.due", when=respond_by)
        if respond_by
        else message(locale, "dispute_email.how"),
        message(locale, "dispute_email.action"),
        link,
    )


def dispute_inquiry_email(locale: str, amount: str, respond_by: str | None, link: str) -> Notice:
    """Owner mail when a client's bank asks about a charge before any chargeback."""
    return _money_alert(
        locale,
        message(locale, "dispute_inquiry_email.subject", amount=amount),
        message(locale, "dispute_inquiry_email.heading"),
        message(locale, "dispute_inquiry_email.lead", amount=amount),
        message(locale, "dispute_inquiry_email.due", when=respond_by)
        if respond_by
        else message(locale, "dispute_inquiry_email.how"),
        message(locale, "dispute_email.action"),
        link,
    )


def refund_failed_email(locale: str, amount: str, link: str) -> Notice:
    """Owner mail when a refund bounced or was canceled, so the client still has to be paid."""
    return _money_alert(
        locale,
        message(locale, "refund_failed_email.subject", amount=amount),
        message(locale, "refund_failed_email.heading"),
        message(locale, "refund_failed_email.lead", amount=amount),
        message(locale, "refund_failed_email.how"),
        message(locale, "refund_failed_email.action"),
        link,
    )


def refund_disputed_email(locale: str, amount: str, link: str) -> Notice:
    """Owner mail when a dispute canceled a refund, so the money must not go back another way."""
    return _money_alert(
        locale,
        message(locale, "refund_disputed_email.subject", amount=amount),
        message(locale, "refund_disputed_email.heading"),
        message(locale, "refund_disputed_email.lead", amount=amount),
        message(locale, "refund_disputed_email.how"),
        message(locale, "dispute_email.action"),
        link,
    )


def invoice_sent_message(
    locale: str, number: int | None, amount: str | None, business_name: str, link: str
) -> str:
    """The invoice's balance to pay, or that nothing is left when a deposit settled it."""
    if amount is None:
        return message(locale, "invoice_sent.paid", number=str(number), business=business_name)
    values = {"number": str(number), "amount": amount, "business": business_name}
    if link:
        return message(locale, "invoice_sent.body_link", link=link, **values)
    return message(locale, "invoice_sent.body", **values)


def invoice_overdue_message(
    locale: str, number: int | None, amount: str, business_name: str, link: str
) -> str:
    values = {"number": str(number), "amount": amount, "business": business_name}
    if link:
        return message(locale, "invoice_overdue.body_link", link=link, **values)
    return message(locale, "invoice_overdue.body", **values)


def invoice_reminder_message(
    locale: str, number: int | None, amount: str, business_name: str, link: str
) -> str:
    values = {"number": str(number), "amount": amount, "business": business_name}
    if link:
        return message(locale, "invoice_reminder.body_link", link=link, **values)
    return message(locale, "invoice_reminder.body", **values)


def estimate_sent_message(
    locale: str, number: int | None, amount: str, business_name: str, link: str
) -> str:
    values = {"number": str(number), "amount": amount, "business": business_name}
    if link:
        return message(locale, "estimate_sent.body_link", link=link, **values)
    return message(locale, "estimate_sent.body", **values)


def estimate_accepted_message(locale: str, number: int | None) -> Notice:
    subject = message(locale, "estimate_accepted.subject", number=str(number))
    body = message(locale, "estimate_accepted.body", number=str(number))
    return Notice(subject, body, _view(message(locale, "email.kind.estimate"), subject, body))


def estimate_declined_message(locale: str, number: int | None, reason: str | None) -> Notice:
    body = (
        message(locale, "estimate_declined.body_reason", number=str(number), reason=reason)
        if reason
        else message(locale, "estimate_declined.body", number=str(number))
    )
    subject = message(locale, "estimate_declined.subject", number=str(number))
    return Notice(subject, body, _view(message(locale, "email.kind.estimate"), subject, body))


def payment_failed_message(locale: str, amount: str, business_name: str, link: str = "") -> str:
    if link:
        return message(
            locale, "payment_failed.body_link", amount=amount, business=business_name, link=link
        )
    return message(locale, "payment_failed.body", amount=amount, business=business_name)


def payment_method_name(locale: str, method: PayMethod) -> str:
    match method:
        case "card":
            return message(locale, "payment_method.card")
        case "etransfer":
            return message(locale, "payment_method.etransfer")
        case "bank_eft":
            return message(locale, "payment_method.bank_eft")
        case "cash":
            return message(locale, "payment_method.cash")
        case "cheque":
            return message(locale, "payment_method.cheque")
        case "other":
            return message(locale, "payment_method.other")


def refund_message(locale: str, amount: str, business_name: str, credit_note: str | None) -> str:
    if credit_note:
        return message(
            locale,
            "refund.body_credit_note",
            amount=amount,
            business=business_name,
            credit_note=credit_note,
        )
    return message(locale, "refund.body", amount=amount, business=business_name)


def refund_failed_message(locale: str, amount: str, business_name: str) -> str:
    return message(locale, "refund_failed.body", amount=amount, business=business_name)


def subscription_past_due_message(locale: str, business_name: str) -> str:
    return message(locale, "subscription_past_due.body", business=business_name)


def subscription_canceled_message(locale: str, business_name: str) -> str:
    return message(locale, "subscription_canceled.body", business=business_name)


def trial_ending_message(
    locale: str, business_name: str, when: str, link: str, *, last_day: bool
) -> Notice:
    values = {"business": business_name, "when": when, "link": link}
    plan = message(locale, "email.kind.plan")
    action = Action(message(locale, "trial.action"), link)
    if last_day:
        return Notice(
            message(locale, "trial_last_day.subject"),
            message(locale, "trial_last_day.body", **values),
            _view(
                plan,
                message(locale, "trial_last_day.heading"),
                message(locale, "trial_last_day.lead", business=business_name, when=when),
                action=action,
            ),
        )
    return Notice(
        message(locale, "trial_ending.subject"),
        message(locale, "trial_ending.body", **values),
        _view(
            plan,
            message(locale, "trial_ending.heading"),
            message(locale, "trial_ending.lead", business=business_name, when=when),
            action=action,
        ),
    )


def plan_lapsed_memberships_message(
    locale: str, business_name: str, count: int, link: str
) -> Notice:
    lead = plural(locale, "plan_lapsed_memberships.lead", count, business=business_name)
    how = message(locale, "plan_lapsed_memberships.how")
    return Notice(
        message(locale, "plan_lapsed_memberships.subject"),
        message(locale, "plan_lapsed_memberships.body", lead=lead, how=how, link=link),
        _view(
            message(locale, "email.kind.plan"),
            message(locale, "plan_lapsed_memberships.heading"),
            lead,
            how,
            action=Action(message(locale, "plan_lapsed_memberships.action"), link),
        ),
    )


async def _owner_address(db: AsyncSession, business: Business) -> str | None:
    """The business's billing email, else the earliest active owner's sign-in email."""
    if business.billing_email:
        return business.billing_email
    owner = await db.scalar(
        scoped(Staff, business.id)
        .with_only_columns(Staff.user_id)
        .where(Staff.role == "owner", Staff.status == "active")
        .order_by(Staff.created_at)
        .limit(1)
    )
    user = await db.get(User, owner) if owner is not None else None
    return user.email if user is not None else None


def gift_card_issued_message(locale: str, business_name: str, amount: str, code: str) -> str:
    return message(
        locale, "gift_card_issued.body", amount=amount, business=business_name, code=code
    )


def booking_reminder_message(locale: str, business_name: str, when: str, link: str | None) -> str:
    if link:
        return message(
            locale, "booking_reminder.body_link", business=business_name, when=when, link=link
        )
    return message(locale, "booking_reminder.body", business=business_name, when=when)


def booking_confirmed_message(
    locale: str, business_name: str, when: str, link: str | None, deposit: str | None = None
) -> str:
    if deposit is not None and link:
        values = {"business": business_name, "when": when, "amount": deposit, "link": link}
        return message(locale, "booking_confirmed.body_deposit", **values)
    if link:
        return message(
            locale, "booking_confirmed.body_link", business=business_name, when=when, link=link
        )
    return message(locale, "booking_confirmed.body", business=business_name, when=when)


def booking_rescheduled_message(
    locale: str, business_name: str, when: str, link: str | None = None
) -> str:
    if link:
        return message(
            locale, "booking_rescheduled.body_link", business=business_name, when=when, link=link
        )
    return message(locale, "booking_rescheduled.body", business=business_name, when=when)


def booking_canceled_message(locale: str, business_name: str, when: str) -> str:
    return message(locale, "booking_canceled.body", business=business_name, when=when)


def booking_reassigned_message(
    locale: str, business_name: str, whens: list[str], member: str
) -> str:
    if len(whens) == 1:
        return message(
            locale, "booking_reassigned.body", business=business_name, when=whens[0], member=member
        )
    return message(
        locale,
        "visits_reassigned.body",
        business=business_name,
        whens=message(locale, "series.separator").join(whens),
        member=member,
    )


def booking_departed_message(
    locale: str, business_name: str, member: str, arrival: str | None
) -> str:
    if arrival is not None:
        return message(
            locale, "booking_departed.body", member=member, business=business_name, time=arrival
        )
    return message(locale, "booking_departed.body_now", member=member, business=business_name)


def booking_requested_message(
    locale: str, business_name: str, when: str, link: str | None = None
) -> str:
    if link:
        return message(
            locale, "booking_requested.body_link", business=business_name, when=when, link=link
        )
    return message(locale, "booking_requested.body", business=business_name, when=when)


def _by_name(build: Callable[[str, str, str], str]) -> Callable[[str, Business, str], str]:
    return lambda locale, business, when: build(locale, business.name, when)


def booking_declined_message(locale: str, business_name: str, when: str, refund: str | None) -> str:
    if refund is not None:
        return message(
            locale, "booking_declined.body_refund", business=business_name, when=when, amount=refund
        )
    return message(locale, "booking_declined.body", business=business_name, when=when)


def booking_released_message(locale: str, business_name: str, when: str) -> str:
    return message(locale, "booking_released.body", business=business_name, when=when)


def seat_opened_message(
    locale: str, business_name: str, class_name: str, when: str, link: str | None
) -> str:
    names = {"business": business_name, "name": class_name, "when": when}
    if link:
        return message(locale, "seat_opened.body_link", **names, link=link)
    return message(locale, "seat_opened.body", **names)


def waitlist_joined_message(
    locale: str, business_name: str, class_name: str, when: str, link: str | None
) -> str:
    names = {"business": business_name, "name": class_name, "when": when}
    if link:
        return message(locale, "waitlist_joined.body_link", **names, link=link)
    return message(locale, "waitlist_joined.body", **names)


def waitlist_closed_message(locale: str, business_name: str, class_name: str, when: str) -> str:
    return message(
        locale, "waitlist_closed.body", business=business_name, name=class_name, when=when
    )


def series_booked_message(locale: str, business_name: str, whens: str) -> str:
    return message(locale, "series_booked.body", business=business_name, whens=whens)


def series_moved_message(locale: str, business_name: str, whens: str) -> str:
    return message(locale, "series_moved.body", business=business_name, whens=whens)


def series_canceled_message(locale: str, business_name: str, whens: str) -> str:
    return message(locale, "series_canceled.body", business=business_name, whens=whens)


def form_sent_message(locale: str, business_name: str, form_name: str, link: str) -> str:
    return message(locale, "form_sent.body", link=link, business=business_name, form=form_name)


def contract_sent_message(locale: str, business_name: str, contract_name: str, link: str) -> str:
    return message(
        locale, "contract_sent.body", link=link, business=business_name, contract=contract_name
    )


def pad_link_message(locale: str, business_name: str, link: str) -> str:
    return message(locale, "pad_link.body", business=business_name, link=link)


def review_requested_message(locale: str, business_name: str, link: str) -> str:
    return message(locale, "review_requested.body", business=business_name, link=link)


def visit_note_body(locale: str, note: str, link: str) -> str:
    """A note on how a visit went, with the client's link to the visit and its photos."""
    return message(locale, "visit_note.body", note=note, link=link)


def visit_link(booking: Booking) -> str | None:
    if booking.manage_token is None:
        return None
    return f"{get_settings().book_base_url}/m/{booking.manage_token}"


def broadcast_text(locale: str, business_name: str, body: str) -> str:
    """A broadcast as the client receives it, with the identification and opt-out CASL requires."""
    return message(locale, "broadcast.sms", business=business_name, body=body, keyword="STOP")


def _when(locale: str, business: Business, slot: Slot) -> str:
    return format_day_and_time(locale, slot.starts_at, business.timezone)


async def reminder_message(db: AsyncSession, booking: Booking) -> str | None:
    """The reminder a visit gets, word for word, as the job would send it."""
    slot = await db.get(Slot, booking.slot_id)
    business = await db.get(Business, booking.business_id)
    if slot is None or business is None:
        return None
    locale = locale_for(business=business)
    when = _when(locale, business, slot)
    return booking_reminder_message(locale, business.name, when, _manage_link(business, booking))


def _deposit_request(locale: str, business: Business, booking: Booking) -> tuple[str, str] | None:
    """A staff-made booking's unpaid deposit and the manage link that takes it, when cards work."""
    if (
        booking.source != "manual"
        or booking.status not in ("pending", "confirmed")
        or booking.deposit_status != "pending"
        or booking.deposit_amount_cents <= 0
        or booking.manage_token is None
        or not business.stripe_charges_enabled
        or business.stripe_account_id is None
    ):
        return None
    amount = format_money(locale, booking.deposit_amount_cents, currency_for(business))
    return amount, f"{get_settings().book_base_url}/m/{booking.manage_token}"


def _manage_link(business: Business, booking: Booking) -> str | None:
    """The client's manage link, when the business lets clients change bookings online."""
    if booking.manage_token is None or business.booking_policy.get("self_service") is False:
        return None
    return f"{get_settings().book_base_url}/m/{booking.manage_token}"


async def _visits_by_client(
    db: AsyncSession, booking_ids: list[str], *, by_member: bool = True
) -> list[tuple[str, str, list[tuple[Booking, Slot]]]]:
    """Visits grouped by client (and member), each group in time order."""
    if not booking_ids:
        return []
    rows = await db.execute(
        select(Booking, Slot)
        .join(Slot, Slot.id == Booking.slot_id)
        .where(Booking.id.in_(booking_ids))
        .order_by(Slot.starts_at, Booking.id)
    )
    groups: dict[tuple[str, str], list[tuple[Booking, Slot]]] = {}
    for booking, slot in rows.tuples():
        key = (booking.client_id, slot.staff_id if by_member else "")
        groups.setdefault(key, []).append((booking, slot))
    return [(client, member, visits) for (client, member), visits in groups.items()]


async def _enrolment_members(db: AsyncSession, booking: Booking) -> set[str]:
    """Who teaches a program enrolment's days; empty for any other visit."""
    from clientbridge.services.bookings import enrolment, is_program_day  # deferred: imports this

    slot = await db.get(Slot, booking.slot_id)
    if slot is None or slot.recurrence_id is None or not await is_program_day(db, slot):
        return set()
    days = await enrolment(
        db, booking.business_id, slot.recurrence_id, booking.client_id, booking.subject_id
    )
    return {day.staff_id for day in days if day.staff_id is not None}


class Notifier:
    """Sends every event to its channels; one channel failing never blocks the others."""

    def __init__(
        self,
        email: EmailSender,
        sms: SmsSender,
        push: PushSender,
        *,
        raise_errors: bool = False,
        queue: DeliveryQueue | None = None,
    ) -> None:
        self.raise_errors = raise_errors
        self.email = email
        self.sms = sms
        self.push = push
        self.queue = queue

    async def on_payment_succeeded(self, db: AsyncSession, payment_id: str) -> None:
        """A receipt text to the client and a push to the managers, or to all staff for an order."""
        payment = await db.get(Payment, payment_id)
        if payment is None or payment.kind == "refund":
            return
        business = await db.get(Business, payment.business_id)
        if business is None:
            return
        locale = locale_for(business=business)
        amount = format_money(locale, payment.amount_cents, payment.currency)
        itemised = (
            *await self._itemised(db, locale, payment),
            *await self._invoice_settlement(db, locale, payment),
        )
        order = await db.get(Order, payment.order_id) if payment.order_id else None
        online = order is not None and order.source == "online"
        status = order_link(order.status_token) if online and order and order.status_token else None
        notice, push_body = receipt_message(
            locale, business.name, amount, itemised, pickup=online, order=status
        )
        if online:
            alert = online_order_alert_message(locale, amount)
            if business.billing_email:
                await self._safe(
                    self.email.send(business_email(business, business.billing_email, alert))
                )
        if payment.client_id is not None:
            receipt = order.id if online and order else None
            await self._to_client(db, payment.client_id, notice, receipt_of=receipt)
        elif order is not None:
            await self._to_contact(db, order.receipt_phone, notice, business=business)
        if online and order is not None:
            data = {"type": "order", "order_id": order.id}
            await self._alert_staff(db, business, online_order_alert_text(locale), data)
        else:
            data = {"type": "payment", "payment_id": payment_id}
            await self._alert_staff(db, business, push_body, data, managers=True)
        if payment.kind == "deposit" and payment.booking_id is not None:
            booking = await db.get(Booking, payment.booking_id)
            # staff hear of an online booking, or a request to answer, once its deposit lands
            if (
                booking is not None
                and booking.source == "online"
                and booking.status in ("pending", "confirmed")
            ):
                await self.on_booked_online(db, booking.id)

    async def on_order_ready(self, db: AsyncSession, order_id: str) -> None:
        order = await db.get(Order, order_id)
        if order is None or order.client_id is None or not order.notify_sms:
            return
        business = await db.get(Business, order.business_id)
        if business is None:
            return
        notice = order_ready_message(
            locale_for(business=business),
            business.name,
            order_link(order.status_token) if order.status_token else None,
        )
        await self._to_client(db, order.client_id, notice)

    async def on_order_reminder(self, db: AsyncSession, order_id: str) -> None:
        order = await db.get(Order, order_id)
        if order is None or order.client_id is None or not order.notify_sms:
            return
        business = await db.get(Business, order.business_id)
        if business is None:
            return
        notice = order_reminder_message(
            locale_for(business=business),
            business.name,
            order_link(order.status_token) if order.status_token else None,
        )
        await self._to_client(db, order.client_id, notice)

    async def on_order_receipt(self, db: AsyncSession, order_id: str) -> None:
        """The receipt link, texted to the number the desk entered."""
        order = await db.get(Order, order_id)
        if order is None or order.receipt_token is None:
            return
        business = await db.get(Business, order.business_id)
        if business is None:
            return
        notice = sale_receipt_message(
            locale_for(business=business),
            business.name,
            order.number,
            receipt_link(order.receipt_token),
        )
        await self._to_contact(db, order.receipt_phone, notice, business=business)

    async def on_invoice_sent(self, db: AsyncSession, invoice_id: str) -> None:
        invoice = await db.get(Invoice, invoice_id)
        if invoice is None:
            return
        business = await db.get(Business, invoice.business_id)
        if business is None:
            return
        locale = locale_for(business=business)
        balance = await ledger.balance_once_sent(db, invoice)
        amount = format_money(locale, balance, invoice.currency) if balance > 0 else None
        link = pay_link(invoice.pay_token) if invoice.pay_token else ""
        notice = invoice_sent_message(locale, invoice.number, amount, business.name, link)
        await self._to_client(db, invoice.client_id, notice)

    async def on_invoice_overdue(self, db: AsyncSession, invoice_id: str) -> Outcome:
        invoice = await db.get(Invoice, invoice_id)
        if invoice is None:
            return Outcome.SKIPPED
        business = await db.get(Business, invoice.business_id)
        if business is None:
            return Outcome.SKIPPED
        locale = locale_for(business=business)
        amount = format_money(locale, await ledger.invoice_balance(db, invoice), invoice.currency)
        link = pay_link(invoice.pay_token) if invoice.pay_token else ""
        notice = invoice_overdue_message(locale, invoice.number, amount, business.name, link)
        return await self._to_client(db, invoice.client_id, notice)

    async def on_invoice_reminder(self, db: AsyncSession, invoice_id: str) -> Outcome:
        """A nudge sent by hand: the overdue wording once the due date has passed."""
        invoice = await db.get(Invoice, invoice_id)
        if invoice is None:
            return Outcome.SKIPPED
        business = await db.get(Business, invoice.business_id)
        if business is None:
            return Outcome.SKIPPED
        locale = locale_for(business=business)
        amount = format_money(locale, await ledger.invoice_balance(db, invoice), invoice.currency)
        link = pay_link(invoice.pay_token) if invoice.pay_token else ""
        overdue = invoice.due_at is not None and invoice.due_at < clock.now()
        build = invoice_overdue_message if overdue else invoice_reminder_message
        notice = build(locale, invoice.number, amount, business.name, link)
        return await self._to_client(db, invoice.client_id, notice)

    async def on_estimate_sent(self, db: AsyncSession, estimate_id: str) -> None:
        estimate = await db.get(Estimate, estimate_id)
        if estimate is None:
            return
        business = await db.get(Business, estimate.business_id)
        if business is None:
            return
        locale = locale_for(business=business)
        amount = format_money(locale, estimate.total_cents, currency_for(business))
        link = estimate_link(estimate.view_token) if estimate.view_token else ""
        notice = estimate_sent_message(locale, estimate.number, amount, business.name, link)
        await self._to_client(db, estimate.client_id, notice)

    async def on_estimate_accepted(self, db: AsyncSession, estimate_id: str) -> None:
        """Alert the provider (their billing email) that a client accepted an estimate."""
        estimate = await db.get(Estimate, estimate_id)
        if estimate is None:
            return
        business = await db.get(Business, estimate.business_id)
        if business is None or not business.billing_email:
            return
        notice = estimate_accepted_message(locale_for(business=business), estimate.number)
        await self._safe(self.email.send(business_email(business, business.billing_email, notice)))

    async def on_estimate_declined(self, db: AsyncSession, estimate_id: str) -> None:
        """Alert the provider (their billing email) that a client declined an estimate."""
        estimate = await db.get(Estimate, estimate_id)
        if estimate is None:
            return
        business = await db.get(Business, estimate.business_id)
        if business is None or not business.billing_email:
            return
        notice = estimate_declined_message(
            locale_for(business=business), estimate.number, estimate.decline_reason
        )
        await self._safe(self.email.send(business_email(business, business.billing_email, notice)))

    async def on_trial_ending(self, db: AsyncSession, business_id: str, *, last_day: bool) -> None:
        """Remind the owner (their billing email, else their sign-in) that the trial is ending."""
        business = await db.get(Business, business_id)
        if business is None:
            return
        to = await _owner_address(db, business)
        if not to:
            return
        locale = locale_for(business=business)
        when = format_day_and_time(locale, business.trial_ends_at, business.timezone)
        notice = trial_ending_message(locale, business.name, when, plan_link(), last_day=last_day)
        await self._safe(self.email.send(business_email(business, to, notice)))

    async def on_plan_lapsed_with_memberships(
        self, db: AsyncSession, business_id: str, count: int
    ) -> None:
        """Tell the owner the plan ended while client memberships still charge."""
        business = await db.get(Business, business_id)
        if business is None:
            return
        to = await _owner_address(db, business)
        if not to:
            return
        notice = plan_lapsed_memberships_message(
            locale_for(business=business), business.name, count, clients_link()
        )
        await self._safe(self.email.send(business_email(business, to, notice)))

    async def on_refund(self, db: AsyncSession, refund_payment_id: str) -> None:
        payment = await db.get(Payment, refund_payment_id)
        if payment is None or not payment.refund_notify or payment.status != "succeeded":
            return
        business = await db.get(Business, payment.business_id)
        if business is None:
            return
        locale = locale_for(business=business)
        amount = format_money(locale, payment.amount_cents, payment.currency)
        notice = refund_message(locale, amount, business.name, payment.credit_note)
        await self._to_client(db, payment.client_id, notice)

    async def on_refund_failed(
        self,
        db: AsyncSession,
        refund_payment_id: str,
        *,
        client_told: bool = True,
        disputed: bool = False,
    ) -> None:
        """Alert staff a refund didn't go through, and a told client unless their dispute did it."""
        payment = await db.get(Payment, refund_payment_id)
        if payment is None or payment.status == "succeeded":
            return
        business = await db.get(Business, payment.business_id)
        if business is None:
            return
        locale = locale_for(business=business)
        amount = format_money(locale, payment.amount_cents, payment.currency)
        target = payment.parent_payment_id or payment.id
        if disputed:
            await self._alert_staff(
                db,
                business,
                refund_disputed_alert_text(locale, amount),
                {"type": "dispute", "payment_id": target},
                refund_disputed_email(locale, amount, disputes_link()),
            )
        else:
            await self._alert_staff(
                db,
                business,
                refund_failed_alert_text(locale, amount),
                {"type": "payment", "payment_id": target},
                refund_failed_email(locale, amount, refunds_link()),
            )
        if client_told and not disputed and payment.refund_notify:
            notice = refund_failed_message(locale, amount, business.name)
            await self._to_client(db, payment.client_id, notice)

    async def on_payment_failed(self, db: AsyncSession, payment_id: str) -> None:
        """Tell the client a one-off charge failed, unless they are at the desk to try again."""
        payment = await db.get(Payment, payment_id)
        if payment is None or await _taken_at_desk(db, payment):
            return
        business = await db.get(Business, payment.business_id)
        if business is None:
            return
        locale = locale_for(business=business)
        amount = format_money(locale, payment.amount_cents, payment.currency)
        invoice = await db.get(Invoice, payment.invoice_id) if payment.invoice_id else None
        owing = invoice is not None and await ledger.invoice_balance(db, invoice) > 0
        link = pay_link(invoice.pay_token) if owing and invoice and invoice.pay_token else ""
        notice = payment_failed_message(locale, amount, business.name, link)
        await self._to_client(db, payment.client_id, notice)

    async def on_payment_disputed(self, db: AsyncSession, payment_id: str) -> None:
        """Alert the owners that a charge was disputed and when their evidence is due."""
        await self._dispute_alert(db, payment_id, inquiry=False)

    async def on_dispute_inquiry(self, db: AsyncSession, payment_id: str) -> None:
        """Alert the owners that a client's bank asked about a charge, before any chargeback."""
        await self._dispute_alert(db, payment_id, inquiry=True)

    async def _dispute_alert(self, db: AsyncSession, payment_id: str, *, inquiry: bool) -> None:
        payment = await db.get(Payment, payment_id)
        if payment is None:
            return
        business = await db.get(Business, payment.business_id)
        if business is None:
            return
        locale = locale_for(business=business)
        amount = format_money(locale, payment.amount_cents, payment.currency)
        due = payment.dispute_respond_by
        when = format_day_and_time(locale, due, business.timezone) if due else None
        if inquiry:
            push, mail = (
                dispute_inquiry_alert_text(locale, amount),
                dispute_inquiry_email(locale, amount, when, disputes_link()),
            )
        else:
            push, mail = (
                dispute_alert_text(locale, amount),
                dispute_email(locale, amount, when, disputes_link()),
            )
        await self._alert_staff(
            db, business, push, {"type": "dispute", "payment_id": payment.id}, mail
        )

    async def on_inbound_message(self, db: AsyncSession, message_id: str) -> None:
        """Alert the business's staff devices to a client's text or Connect message."""
        received = await db.get(Message, message_id)
        if received is None or received.direction != "in":
            return
        thread = await db.get(Thread, received.thread_id)
        business = await db.get(Business, received.business_id)
        if thread is None or business is None:
            return
        client = await db.get(Client, thread.client_id)
        preview = " ".join((received.body or "").split())
        if len(preview) > _PREVIEW_CHARS:
            preview = preview[: _PREVIEW_CHARS - 1].rstrip() + "…"
        body = inbound_message_alert_text(
            locale_for(business=business), client.name if client is not None else "", preview
        )
        data = {"type": "message", "thread_id": thread.id, "client_id": thread.client_id}
        await self._alert_staff(db, business, body, data)

    async def on_subscription_past_due(self, db: AsyncSession, subscription_id: str) -> None:
        sub = await db.get(Subscription, subscription_id)
        if sub is None:
            return
        business = await db.get(Business, sub.business_id)
        if business is None:
            return
        notice = subscription_past_due_message(locale_for(business=business), business.name)
        await self._to_client(db, sub.client_id, notice)

    async def on_subscription_canceled(self, db: AsyncSession, subscription_id: str) -> None:
        sub = await db.get(Subscription, subscription_id)
        if sub is None:
            return
        business = await db.get(Business, sub.business_id)
        if business is None:
            return
        notice = subscription_canceled_message(locale_for(business=business), business.name)
        await self._to_client(db, sub.client_id, notice)

    async def on_gift_card_issued(self, db: AsyncSession, gift_card_id: str) -> None:
        """Send a gift card's code to its recipient once the purchase settles."""
        card = await db.get(GiftCard, gift_card_id)
        if card is None or not card.recipient:
            return
        business = await db.get(Business, card.business_id)
        payment = await db.get(Payment, card.payment_id) if card.payment_id else None
        if business is None or payment is None:
            return
        locale = locale_for(business=business)
        amount = format_money(locale, card.initial_cents, payment.currency)
        notice = gift_card_issued_message(locale, business.name, amount, card.code)
        await self._to_contact(db, card.recipient, notice, business=business)

    async def on_booking_reminder(self, db: AsyncSession, booking_id: str) -> Outcome:
        booking = await db.get(Booking, booking_id)
        if booking is None:
            return Outcome.SKIPPED
        notice = await reminder_message(db, booking)
        if notice is None:
            return Outcome.SKIPPED
        return await self._to_client(db, booking.client_id, notice)

    async def on_booking_confirmed(self, db: AsyncSession, booking_id: str) -> None:
        booking = await db.get(Booking, booking_id)
        if booking is None:
            return
        slot = await db.get(Slot, booking.slot_id)
        business = await db.get(Business, booking.business_id)
        if slot is None or business is None:
            return
        locale = locale_for(business=business)
        when = _when(locale, business, slot)
        deposit = _deposit_request(locale, business, booking)
        notice = (
            booking_confirmed_message(locale, business.name, when, deposit[1], deposit[0])
            if deposit is not None
            else booking_confirmed_message(
                locale, business.name, when, _manage_link(business, booking)
            )
        )
        await self._to_client(db, booking.client_id, notice)

    async def on_booking_departed(self, db: AsyncSession, booking_id: str) -> None:
        """Text the client that their member is on the way, with the arrival time still ahead."""
        booking = await db.get(Booking, booking_id)
        if booking is None or booking.staff_id is None:
            return
        slot = await db.get(Slot, booking.slot_id)
        business = await db.get(Business, booking.business_id)
        if slot is None or business is None:
            return
        locale = locale_for(business=business)
        name = (await staff_names(db, business.id, [booking.staff_id])).get(booking.staff_id)
        member = name.split()[0] if name else message(locale, "booking_departed.someone")
        ahead = slot.starts_at > clock.now()
        arrival = format_time(locale, slot.starts_at, business.timezone) if ahead else None
        notice = booking_departed_message(locale, business.name, member, arrival)
        await self._to_client(db, booking.client_id, notice)

    async def on_booking_rescheduled(self, db: AsyncSession, booking_id: str) -> None:
        await self._linked_notice(db, booking_id, booking_rescheduled_message)

    async def on_booking_moved(self, db: AsyncSession, booking_id: str) -> None:
        """Alert the visit's member and the managers that the client moved it from their link."""
        await self._visit_alert(
            db,
            booking_id,
            lambda locale, client, _, when: booking_moved_alert_text(locale, client, when),
        )

    async def on_booked_online(self, db: AsyncSession, booking_id: str) -> None:
        """Alert the managers and whoever does the visit, or any program day, that it was booked."""
        booking = await db.get(Booking, booking_id)
        if booking is None:
            return
        asked = booking.status == "pending"
        text = booking_request_alert_text if asked else booking_new_alert_text
        members = await _enrolment_members(db, booking)
        await self._visit_alert(db, booking_id, text, members=members)

    async def on_canceled_online(self, db: AsyncSession, booking_ids: list[str]) -> None:
        """Alert the managers and whoever did the visits that the client canceled them."""
        for _, _, rows in await _visits_by_client(db, booking_ids, by_member=False):

            def build(
                locale: str, client: str, service: str, when: str, days: int = len(rows)
            ) -> str:
                return booking_canceled_alert_text(locale, client, service, when, days)

            members = {slot.staff_id for _, slot in rows}
            await self._visit_alert(
                db, rows[0][0].id, build, kind="booking_canceled", members=members
            )

    async def _visit_alert(
        self,
        db: AsyncSession,
        booking_id: str,
        build: Callable[[str, str, str, str], str],
        *,
        kind: Literal["booking", "booking_canceled"] = "booking",
        members: Collection[str] = (),
    ) -> None:
        booking = await db.get(Booking, booking_id)
        if booking is None:
            return
        slot = await db.get(Slot, booking.slot_id)
        business = await db.get(Business, booking.business_id)
        if slot is None or business is None:
            return
        client = await db.get(Client, booking.client_id)
        item = await db.get(Item, slot.item_id)
        locale = locale_for(business=business)
        body = build(
            locale,
            client.name if client is not None else "",
            item.name if item is not None else "",
            _when(locale, business, slot),
        )
        data = {"type": kind, "booking_id": booking.id}
        await self._alert_staff(db, business, body, data, members=members or {slot.staff_id})

    async def on_booking_canceled(self, db: AsyncSession, booking_id: str) -> None:
        await self._visit_notice(db, booking_id, _by_name(booking_canceled_message))

    async def on_booking_requested(self, db: AsyncSession, booking_id: str) -> None:
        await self._linked_notice(db, booking_id, booking_requested_message)

    async def on_booking_declined(
        self, db: AsyncSession, booking_id: str, refunded_cents: int
    ) -> None:
        def build(locale: str, business: Business, when: str) -> str:
            refund = (
                format_money(locale, refunded_cents, currency_for(business))
                if refunded_cents > 0
                else None
            )
            return booking_declined_message(locale, business.name, when, refund)

        await self._visit_notice(db, booking_id, build)

    async def on_booking_released(self, db: AsyncSession, booking_id: str) -> None:
        await self._visit_notice(db, booking_id, _by_name(booking_released_message))

    async def on_seat_opened(self, db: AsyncSession, booking_id: str) -> None:
        await self._class_notice(db, booking_id, seat_opened_message)

    async def on_waitlist_joined(self, db: AsyncSession, booking_id: str) -> None:
        await self._class_notice(db, booking_id, waitlist_joined_message)

    async def on_waitlist_closed(self, db: AsyncSession, booking_id: str) -> None:
        await self._class_notice(
            db,
            booking_id,
            lambda locale, business, name, when, _: waitlist_closed_message(
                locale, business, name, when
            ),
        )

    async def _class_notice(
        self,
        db: AsyncSession,
        booking_id: str,
        build: Callable[[str, str, str, str, str | None], str],
    ) -> None:
        """A notice naming the class and its session, with the manage link when there is one."""
        booking = await db.get(Booking, booking_id)
        if booking is None:
            return
        slot = await db.get(Slot, booking.slot_id)
        business = await db.get(Business, booking.business_id)
        item = await db.get(Item, slot.item_id) if slot is not None else None
        if slot is None or business is None or item is None:
            return
        locale = locale_for(business=business)
        when = _when(locale, business, slot)
        notice = build(locale, business.name, item.name, when, _manage_link(business, booking))
        await self._to_client(db, booking.client_id, notice)

    async def _visit_notice(
        self, db: AsyncSession, booking_id: str, build: Callable[[str, Business, str], str]
    ) -> None:
        booking = await db.get(Booking, booking_id)
        if booking is None:
            return
        slot = await db.get(Slot, booking.slot_id)
        business = await db.get(Business, booking.business_id)
        if slot is None or business is None:
            return
        locale = locale_for(business=business)
        notice = build(locale, business, _when(locale, business, slot))
        await self._to_client(db, booking.client_id, notice)

    async def _linked_notice(
        self,
        db: AsyncSession,
        booking_id: str,
        build: Callable[[str, str, str, str | None], str],
    ) -> None:
        """A visit notice that ends with the client's manage link, when they may use one."""
        booking = await db.get(Booking, booking_id)
        if booking is None:
            return
        await self._visit_notice(
            db,
            booking_id,
            lambda locale, business, when: build(
                locale, business.name, when, _manage_link(business, booking)
            ),
        )

    async def on_series_booked(
        self, db: AsyncSession, booking_ids: list[str], kind: SeriesNotice
    ) -> None:
        """One message for many visits of a series, listing each date."""
        if not booking_ids:
            return
        rows = (
            await db.execute(
                select(Booking, Slot)
                .join(Slot, Slot.id == Booking.slot_id)
                .where(Booking.id.in_(booking_ids))
                .order_by(Slot.starts_at)
            )
        ).all()
        if not rows:
            return
        first = rows[0][0]
        business = await db.get(Business, first.business_id)
        if business is None:
            return
        locale = locale_for(business=business)
        whens = message(locale, "series.separator").join(
            _when(locale, business, slot) for _, slot in rows
        )
        build = {
            "booked": series_booked_message,
            "moved": series_moved_message,
            "canceled": series_canceled_message,
        }[kind]
        notice = build(locale, business.name, whens)
        await self._to_client(db, first.client_id, notice)

    async def on_visits_reassigned(self, db: AsyncSession, booking_ids: list[str]) -> None:
        """One message per client and new member, naming who now does the visits."""
        for client_id, staff_id, rows in await _visits_by_client(db, booking_ids):
            business = await db.get(Business, rows[0][0].business_id)
            member = await db.get(Staff, staff_id)
            if business is None or member is None:
                continue
            name = (await staff_names(db, business.id, [member.id])).get(member.id)
            locale = locale_for(business=business)
            notice = booking_reassigned_message(
                locale,
                business.name,
                [_when(locale, business, slot) for _, slot in rows],
                name or member.title or message(locale, "staff.someone"),
            )
            await self._to_client(db, client_id, notice)

    async def on_visits_canceled(self, db: AsyncSession, booking_ids: list[str]) -> None:
        """One notice per client: the single-visit notice, or a list when they had several."""
        for _, _, rows in await _visits_by_client(db, booking_ids, by_member=False):
            if len(rows) == 1:
                await self.on_booking_canceled(db, rows[0][0].id)
            else:
                await self.on_series_booked(db, [b.id for b, _ in rows], "canceled")

    async def on_review_requested(
        self, db: AsyncSession, review_id: str, link: str | None = None
    ) -> None:
        review = await db.get(ReviewRequest, review_id)
        if review is None:
            return
        business = await db.get(Business, review.business_id)
        if business is None:
            return
        if link is None:
            from clientbridge.services.reviews import google_invitation_url

            link = await google_invitation_url(db, business.id)
        if link is None:
            return
        await self.invite_review(db, business, review.client_id, link)

    async def invite_review(
        self, db: AsyncSession, business: Business, client_id: str, link: str
    ) -> Outcome:
        notice = review_requested_message(locale_for(business=business), business.name, link)
        return await self._to_client(db, client_id, notice)

    async def on_pad_link(self, db: AsyncSession, client_id: str, link: str) -> Outcome:
        client = await db.get(Client, client_id)
        business = await db.get(Business, client.business_id) if client is not None else None
        if business is None:
            return Outcome.SKIPPED
        notice = pad_link_message(locale_for(business=business), business.name, link)
        return await self._to_client(db, client_id, notice)

    async def deliver(self, db: AsyncSession, client_id: str, notice: str) -> Outcome:
        return await self._to_client(db, client_id, notice)

    async def on_form_sent(self, db: AsyncSession, form_response_id: str) -> Outcome:
        response = await db.get(FormResponse, form_response_id)
        if response is None:
            return Outcome.SKIPPED
        business = await db.get(Business, response.business_id)
        if business is None:
            return Outcome.SKIPPED
        link = f"{get_settings().book_base_url}/form/{response.token}"
        notice = form_sent_message(
            locale_for(business=business),
            business.name,
            FormDefinition.model_validate(response.definition).name,
            link,
        )
        return await self._to_client(db, response.client_id, notice)

    async def on_contract_sent(self, db: AsyncSession, signature_id: str) -> None:
        signature = await db.get(Signature, signature_id)
        if signature is None:
            return
        contract = await db.get(Contract, signature.contract_id)
        business = await db.get(Business, signature.business_id)
        if contract is None or business is None:
            return
        link = f"{get_settings().book_base_url}/contract/{signature.token}"
        notice = contract_sent_message(
            locale_for(business=business), business.name, contract.name, link
        )
        await self._to_client(db, signature.client_id, notice)

    async def _invoice_settlement(
        self, db: AsyncSession, locale: str, payment: Payment
    ) -> tuple[str, ...]:
        """How an invoice payment was made, and what the invoice still owes after it."""
        invoice = await db.get(Invoice, payment.invoice_id) if payment.invoice_id else None
        if invoice is None:
            return ()
        method = payment_method_name(locale, payment.method)
        lines = [message(locale, "receipt.paid_by", method=method)]
        balance = await ledger.invoice_balance(db, invoice)
        if balance > 0:
            amount = format_money(locale, balance, payment.currency)
            lines.append(message(locale, "receipt.balance", amount=amount))
        return tuple(lines)

    async def _itemised(self, db: AsyncSession, locale: str, payment: Payment) -> tuple[str, ...]:
        parent: tuple[LineParent, str] | None = (
            ("order", payment.order_id)
            if payment.order_id
            else ("invoice", payment.invoice_id)
            if payment.invoice_id
            else None
        )
        if parent is None:
            return ()
        lines = await fetch_lines(db, payment.business_id, *parent)
        document = (
            await db.get(Order, parent[1])
            if parent[0] == "order"
            else await db.get(Invoice, parent[1])
        )
        if not lines or document is None:
            return ()
        tax = await issued_tax(db, payment.business_id, lines, issued_at(document))
        tips = await ledger.document_tips(db, payment.business_id, parent)
        cur = payment.currency
        return receipt_detail_lines(
            locale,
            [
                (
                    ln.description,
                    format_number(locale, ln.quantity),
                    format_money(locale, ln.amount_cents, cur),
                )
                for ln in lines
            ],
            format_money(locale, tax.subtotal_cents, cur),
            [
                (code, format_money(locale, cents, cur))
                for code, cents in sorted(tax.by_jurisdiction.items())
            ],
            format_money(locale, tax.total_cents + tips, cur),
            format_money(locale, tips, cur) if tips else None,
        )

    async def _to_contact(
        self, db: AsyncSession, phone: str | None, notice: str, *, business: Business
    ) -> None:
        """A text to a number typed in for a sale or a gift, unless that number replied STOP."""
        number = e164(phone) if phone else None
        if number and not await number_stopped(db, business.id, number):
            await self._safe(
                self.sms.send(Sms(to=number, body=notice, from_number=business.sms_number))
            )

    async def _to_client(
        self,
        db: AsyncSession,
        client_id: str | None,
        notice: str,
        *,
        receipt_of: str | None = None,
    ) -> Outcome:
        """A text to a client, unless they have no mobile number or replied STOP."""
        if client_id is None:
            return Outcome.SKIPPED
        client = await db.get(Client, client_id)
        if client is None:
            return Outcome.SKIPPED
        number = e164(client.phone) if client.phone else None
        if number is None or await texts_stopped(db, client.business_id, client.id):
            return Outcome.SKIPPED
        business = await db.get(Business, client.business_id)
        sms = Sms(to=number, body=notice, from_number=business.sms_number if business else None)
        # a queued receipt records on its order where it went once the text is actually sent
        sending = (
            self.queue.add(SmsDelivery(message=sms, order_id=receipt_of))
            if receipt_of is not None and self.queue is not None
            else self.sms.send(sms)
        )
        return Outcome.DELIVERED if await self._safe(sending) else Outcome.FAILED

    async def _alert_staff(
        self,
        db: AsyncSession,
        business: Business,
        body: str,
        data: dict[str, str],
        mail: Notice | None = None,
        *,
        managers: bool = False,
        members: Collection[str] = (),
    ) -> None:
        """Push to staff phones; a money alert, with mail, also goes to the owner's address."""
        team = (
            await db.execute(
                scoped(Staff, business.id)
                .with_only_columns(Staff.id, Staff.user_id, Staff.role)
                .where(Staff.status == "active")
            )
        ).all()
        # a visit's alert reaches whoever leads it and the managers, who can all see the visit
        everyone = not managers and mail is None and not members
        users = [
            user_id
            for staff_id, user_id, role in team
            if is_manager(role) or everyone or staff_id in members
        ]
        # a phone is its person's, whichever of their businesses the app has open
        tokens = await db.scalars(
            select(Device.token).where(Device.user_id.in_(users)).order_by(Device.id)
        )
        about = {**data, "business_id": business.id}
        for batch in batched(tokens, PUSH_BATCH):
            await self._safe(
                self.push.send(Push(tokens=list(batch), title=business.name, body=body, data=about))
            )
        if mail is None:
            return
        to = await _owner_address(db, business)
        if to:
            await self._safe(self.email.send(business_email(business, to, mail)))

    async def _safe(self, awaitable: Awaitable[object]) -> bool:
        try:
            await awaitable
        except Exception:
            if self.raise_errors:
                raise
            _log.exception("outreach channel send failed")
            return False
        return True


class DeviceService:
    """Registers the caller's push token, upserted by token, for every team they are on."""

    def __init__(self, db: AsyncSession, principal: Principal) -> None:
        self.db = db
        self.principal = principal

    async def register(self, token: str, platform: DevicePlatform) -> None:
        existing = (
            await self.db.execute(select(Device).where(Device.token == token))
        ).scalar_one_or_none()
        if existing is not None:
            existing.user_id = self.principal.user_id
            existing.business_id = self.principal.business_id
            existing.platform = platform
            existing.updated_at = clock.now()
        else:
            self.db.add(
                Device(
                    id=new_id("device"),
                    business_id=self.principal.business_id,
                    user_id=self.principal.user_id,
                    token=token,
                    platform=platform,
                    updated_at=clock.now(),
                )
            )
        try:
            await self.db.commit()
        except IntegrityError:
            await self.db.rollback()  # a concurrent register of the same token won — already done

    async def unregister(self, token: str) -> None:
        """Forget the caller's push token, as on sign-out; another user's token is left alone."""
        device = (
            await self.db.execute(
                select(Device).where(
                    Device.token == token, Device.user_id == self.principal.user_id
                )
            )
        ).scalar_one_or_none()
        if device is not None:
            await self.db.delete(device)
            await self.db.commit()


async def forget_devices(db: AsyncSession, identity_id: str) -> None:
    """Drop every phone of a person whose password changed; the app in use registers again."""
    person = select(User.id).where(User.identity_id == identity_id).scalar_subquery()
    await db.execute(delete(Device).where(Device.user_id == person))
    await db.commit()


class NotificationReadService:
    """What the caller has read in the bell, so their other devices show it read too."""

    def __init__(self, db: AsyncSession, principal: Principal) -> None:
        self.db = db
        self.principal = principal

    async def mark(self, ids: list[str], seen_at: datetime | None) -> None:
        """Add to the caller's marks, which only move forward, so a repeated call is safe."""
        principal = self.principal
        await self.db.execute(
            insert(NotificationRead)
            .values(
                id=new_id("notification_read"),
                business_id=principal.business_id,
                staff_id=principal.staff_id,
            )
            .on_conflict_do_nothing(index_elements=[NotificationRead.staff_id])
        )
        row = (
            await self.db.execute(
                scoped(NotificationRead, principal.business_id)
                .where(NotificationRead.staff_id == principal.staff_id)
                .with_for_update()
            )
        ).scalar_one()
        # a device's clock can run ahead, and nothing still to come has been read
        seen = min(seen_at, clock.now()) if seen_at is not None else None
        if seen is not None and (row.seen_at is None or seen > row.seen_at):
            row.seen_at = seen
        merged = list(dict.fromkeys([*ids, *row.read_ids]))[:READ_KEPT]
        if merged != row.read_ids:
            row.read_ids = merged
        await self.db.commit()


_DEVICE_TTL = timedelta(days=60)


async def run_prune_devices(db: AsyncSession, now: datetime) -> int:
    """Drop push tokens not seen in 60 days."""
    devices = (
        (await db.execute(select(Device).where(Device.updated_at < now - _DEVICE_TTL)))
        .scalars()
        .all()
    )
    for device in devices:
        await db.delete(device)
    await db.commit()
    return len(devices)


async def _taken_at_desk(db: AsyncSession, payment: Payment) -> bool:
    """A card declined at the desk, which saw it; a bank debit taken there fails days later."""
    if payment.method != "card":
        return False
    if payment.order_id is not None:
        order = await db.get(Order, payment.order_id)
        return order is not None and order.source == "pos"
    from clientbridge.services import entitlements  # deferred: entitlements imports this module

    return await entitlements.buys_entitlement(db, payment)


def queued_notifier(db: AsyncSession, business_id: str | None, key: str) -> Notifier:
    """A notifier that queues its messages under the delivery key instead of sending them."""
    queue = DeliveryQueue(db, key, business_id)
    return Notifier(
        QueuedEmail(queue), QueuedSms(queue), QueuedPush(queue), raise_errors=True, queue=queue
    )
